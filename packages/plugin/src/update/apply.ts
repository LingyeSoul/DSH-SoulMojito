/**
 * 更新落地（把远端的 commit 装到当前 profile）。
 *
 * 三条路径按「与 DSH 插件体系的一致性」降序尝试，前一条不可用或失败才走下一条：
 *
 * 1. `cli` — 桌面版自带的 `dsh plugin --profile <p> add <spec>` 命令行
 *    （`DeepSeek Harness.exe --expose-internals <app.asar>/dsh/node_modules/
 *    @deepseek-ai/dsh-desktop-host/lib/cli.js`，与 `resources\runtime\cli\bin\dsh.cmd`
 *    同一条链路）。它直接跑 `pnpm add` 并改 profile 的 `package.json` /
 *    `pnpm-lock.yaml`：本机实测同一 git 依赖可以把 lockfile 的 commit 从
 *    8271f20 原地换成 992d321。桌面版 profile 的依赖就是 git spec，这是唯一
 *    「一次调用就能把 lockfile 指到新 commit」的路径。
 * 2. `plugin-manager` — 宿主 `@deepseek-ai/dsh-plugin-manager` 服务。它跑同一
 *    个 pnpm，但装完靠「manifest 前后 diff」定位目标包：**git 依赖的 manifest
 *    值永远是裸仓库 URL**（pnpm 归一化，commit 只记在 lockfile 里），所以对
 *    已安装的 git 依赖它会抛 `ambiguous-install` 并回滚。因此它排在 CLI 之后，
 *    只在 CLI 不可用（非桌面宿主）时使用——那时若 manifest 值确实变了
 *    （例如从 `link:` 换成 git 源）它就能正常工作。
 * 3. `checkout` — git clone 后把 `packages/plugin` 的发布产物覆盖进已安装目录。
 *    不需要宿主服务、不需要 pnpm；代价是 package.json/lockfile 仍指向旧
 *    commit，下次 pnpm 操作会回退，属于最后兜底（结果里会说明）。
 *
 * 三条路径装完都需要重启 DSH：包替换要新的 JS module generation，宿主
 * plugin-manager 自己的 `application: 'restart-required'` 就是这个语义。
 */
import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative as relativePath } from 'node:path'
import {
  UNKNOWN_FIELD,
  isCommit,
  isKnownVersion,
  pluginInstallSpec,
  repositorySlug,
  shortCommit,
  type TavernLocalBuild,
} from './github.js'
import { envCompat } from '../env-compat.js'

export type TavernInstallStrategy = 'cli' | 'plugin-manager' | 'checkout'
export type TavernInstallApplication = 'applied' | 'restart-required' | 'cancelled' | 'failed' | 'unknown'

export interface TavernInstallOutcome {
  ok: boolean
  strategy: TavernInstallStrategy
  application: TavernInstallApplication
  message: string
  restartRequired: boolean
  /** 安装完成后从磁盘读到的版本/commit（读不到为 unknown）。 */
  installed: TavernLocalBuild
}

export interface PluginManagerLike {
  installBundle(spec: string, options: { requestId: string; enabled: boolean }): Promise<unknown>
}

/** Host context seams used by the update path (Cordis service access is dynamic). */
export interface UpdateHostContext {
  pluginManager?: unknown
  logger?: { info?: (message: string) => void; warn?: (message: string) => void; error?: (message: string) => void }
  get?(name: string): unknown
  on?(event: string, handler: (payload: unknown) => void): unknown
  inject?(deps: readonly string[], callback: (context: UpdateHostContext) => unknown): unknown
  profileContext?: { name?: unknown }
}

export interface TavernInstallRequest {
  ctx: UpdateHostContext
  repository: string
  ref: string
  /** 目标 commit；未知时退回分支 ref。 */
  commit: string
  local: TavernLocalBuild
  /** 当前已安装插件目录（`import.meta.dirname`）。 */
  pluginDir: string
  log: (line: string) => void
  timeoutMs?: number
  /** 已由 watchPluginManager 捕获到的服务实例；缺省时在调用点重新解析。 */
  pluginManager?: PluginManagerLike | null
}

const DEFAULT_INSTALL_TIMEOUT_MS = 10 * 60 * 1000
/**
 * A published entry must be a plain relative POSIX path inside the package.
 * `package.json#files` comes from a freshly cloned repository, so a hostile (or
 * simply broken) manifest could name `../../package.json` and the checkout
 * fallback would then write outside the installed plugin directory.
 */
function assertShippedEntry(entry: string): string {
  const normalized = entry.replace(/^\.\//, '')
  if (normalized === '') {
    throw new Error(`refusing shipped entry '${entry}': empty path after stripping './'`)
  }
  if (entry.includes('\\')) {
    throw new Error(`refusing shipped entry '${entry}': backslashes are not valid separators`)
  }
  if (normalized.startsWith('/')) {
    throw new Error(`refusing shipped entry '${entry}': absolute path`)
  }
  if (/^[A-Za-z]:/.test(normalized)) {
    throw new Error(`refusing shipped entry '${entry}': drive-qualified path`)
  }
  const segments = normalized.split('/')
  for (const segment of segments) {
    if (segment === '..') {
      throw new Error(`refusing shipped entry '${entry}': '..' escapes the plugin directory`)
    }
    if (segment === '' || segment === '.') {
      throw new Error(`refusing shipped entry '${entry}': empty or '.' path segment`)
    }
  }
  return normalized
}

/**
 * checkout 兜底覆盖的发布文件清单：以源目录 package.json 的 `files` 数组为单一
 * 事实来源（外加 package.json 自身——stamp 与版本读取需要）。这里曾是硬编码
 * 清单，提案 0013 新增 card-workbench.mjs 时漏同步，checkout 更新只换四个
 * bundle、把旧 card-workbench.mjs 留在安装目录造成混装；运行时派生后清单
 * 与发布面不再有第二份可漂移的拷贝。
 *
 * The list is attacker-influenced (a cloned manifest), so every entry is
 * validated as a relative in-package path first; see assertShippedEntry.
 */
function shippedEntries(sourceDir: string): string[] {
  const manifest = join(sourceDir, 'package.json')
  if (!existsSync(manifest)) throw new Error('packages/plugin/package.json is missing from the checkout')
  const files = JSON.parse(readFileSync(manifest, 'utf8'))?.files
  if (!Array.isArray(files) || files.length === 0 || !files.every((entry) => typeof entry === 'string')) {
    throw new Error("packages/plugin/package.json has no usable 'files' array")
  }
  return [...new Set(['package.json', ...files].map((entry: string) => assertShippedEntry(entry)))]
}

/**
 * Last line of defence before any write: the destination must sit strictly
 * inside `targetDir`. Checked per file (not just per entry) so a symlinked or
 * surprising `listFiles` result cannot slip out either.
 */
function assertDestinationInside(targetDir: string, to: string, entry: string): void {
  const relative = relativePath(targetDir, to)
  if (relative === '' || relative.startsWith('..') || isAbsolute(relative)) {
    throw new Error(`refusing to write shipped entry '${entry}' outside the plugin directory (resolved '${relative}')`)
  }
}
/** Windows 上杀毒/索引器对刚落盘文件的瞬时锁：有界重试，仍失败才上抛。 */
const FILE_LOCK_RETRY_DELAYS_MS = [20, 50, 100, 200]

/**
 * Unique same-directory temp name. A fixed suffix made two concurrent writers
 * of the same target share one partial file (the fs-atomic collision class).
 */
let atomicTempSequence = 0
function atomicTempPath(target: string): string {
  atomicTempSequence += 1
  return `${target}.${process.pid}.${Date.now()}.${atomicTempSequence}.dsh-soulmojito-partial`
}

function isTransientLockError(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES'
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * 单文件原子替换：先写同目录临时文件再 rename 顶上（libuv 的 rename 在
 * Windows 用 MoveFileEx(REPLACE_EXISTING)，同卷内替换目标目录项，不触碰
 * pnpm store 的硬链接 inode）。与旧「rm 后 copy」相比，目标文件暴露半新
 * 半旧内容的窗口从整个拷贝时长缩到 rename 一瞬；瞬时锁做有界重试。
 */
function replaceFileAtomic(source: string, target: string): void {
  const temp = atomicTempPath(target)
  copyFileSync(source, temp)
  for (let attempt = FILE_LOCK_RETRY_DELAYS_MS.length; ; attempt -= 1) {
    try {
      renameSync(temp, target)
      return
    } catch (error) {
      if (attempt > 0 && isTransientLockError(error)) {
        sleepSync(FILE_LOCK_RETRY_DELAYS_MS[FILE_LOCK_RETRY_DELAYS_MS.length - attempt] ?? 50)
        continue
      }
      rmSync(temp, { force: true })
      throw error
    }
  }
}

/** 同 {@link replaceFileAtomic}，但内容来自内存（client 目录逐文件覆盖、update 缓存落盘共用）。 */
export function writeFileAtomic(target: string, data: string | NodeJS.ArrayBufferView): void {
  const temp = atomicTempPath(target)
  writeFileSync(temp, data)
  for (let attempt = FILE_LOCK_RETRY_DELAYS_MS.length; ; attempt -= 1) {
    try {
      renameSync(temp, target)
      return
    } catch (error) {
      if (attempt > 0 && isTransientLockError(error)) {
        sleepSync(FILE_LOCK_RETRY_DELAYS_MS[FILE_LOCK_RETRY_DELAYS_MS.length - attempt] ?? 50)
        continue
      }
      rmSync(temp, { force: true })
      throw error
    }
  }
}

export async function installUpdate(request: TavernInstallRequest): Promise<TavernInstallOutcome> {
  let pluginManager: PluginManagerLike | null = request.pluginManager ?? null
  const outcome = await runInstallChain(request, [
    { name: 'cli', run: () => installViaCli(request) },
    {
      name: 'plugin-manager',
      run: () => {
        pluginManager ??= resolvePluginManager(request.ctx)
        return pluginManager === null || pluginManager === undefined
          ? Promise.resolve(null)
          : installViaPluginManager(request, pluginManager)
      },
    },
    { name: 'checkout', run: () => installViaCheckout(request) },
  ])
  // 安装成功后把目标 commit 戳进已安装目录的 version.json。这是 restart-required
  // 能否解除的锚点：运行中构建的身份取「模块加载时磁盘上的旁车」（readBuildInfo
  // 旁车优先），而烤进 bundle 的构建期字面量在 dist 随源入库的仓库里恒为父提交
  // ——commit 不可能包含自身 hash。git 源又不携带旁车（仓库 .gitignore 排除），
  // 三条落地路径统一在这里补戳，重启后的 local stamp 才与安装结果对齐。
  if (outcome.ok && isCommit(request.commit)
    && stampInstalledBuild(request.pluginDir, outcome.installed.version, request.commit)) {
    request.log(`stamped version.json (${outcome.installed.version} ${shortCommit(request.commit)})`)
    outcome.installed = readInstalledStamp(request.pluginDir)
  }
  return outcome
}

export interface TavernInstallStrategyEntry {
  name: TavernInstallStrategy
  /** 返回 null 表示这条路径在本宿主不可用，交给下一条。 */
  run: () => Promise<TavernInstallOutcome | null>
}

/**
 * 依次尝试落地路径：`null` = 不可用（换下一条），`ok: false` = 试过但失败
 * （也换下一条，最后一条的失败结果才是最终结果）。抽成独立函数是为了让
 * 「降级链」本身可测，不必真的跑 git/pnpm。
 */
export async function runInstallChain(
  request: TavernInstallRequest,
  entries: readonly TavernInstallStrategyEntry[],
): Promise<TavernInstallOutcome> {
  const attempts: string[] = []
  let last: TavernInstallOutcome | null = null
  for (const entry of entries) {
    const outcome = await entry.run()
    if (outcome === null) {
      attempts.push(`${entry.name}: unavailable`)
      continue
    }
    if (outcome.ok) return outcome
    attempts.push(`${entry.name}: ${outcome.message}`)
    last = outcome
  }
  if (last !== null) {
    request.log(`all package-manager paths failed (${attempts.join('; ')})`)
    return last
  }
  const failed: TavernInstallOutcome = {
    ok: false,
    strategy: entries.at(-1)?.name ?? 'checkout',
    application: 'failed',
    message: `no update path is available in this host (${attempts.join('; ')})`,
    restartRequired: false,
    installed: readInstalledStamp(request.pluginDir),
  }
  return failed
}

/**
 * 解析宿主的 pluginManager 服务。它不是本插件的静态依赖（写进 `inject` 会让
 * 没有该服务的宿主整插件不挂载），因此三个面都试一遍并逐个容错：
 * 动态 inject 的捕获（watchPluginManager）、ctx.get('pluginManager')、ctx.pluginManager。
 */
export function resolvePluginManager(ctx: UpdateHostContext): PluginManagerLike | null {
  for (const read of [
    () => ctx?.pluginManager,
    () => ctx?.get?.('pluginManager'),
  ]) {
    try {
      const service = pluginManagerOf(read())
      if (service !== undefined) return service
    } catch {
      // Cordis 对未声明 inject 的服务属性会抛错，继续试下一个面。
    }
  }
  return null
}

/**
 * 动态注入 pluginManager：服务在 apply 之后才挂载时，回调会在它就绪时触发。
 * 返回 disposer；宿主没有 `inject` 方法（老版本）时返回 noop。
 *
 * 注意 cordis 4 的 `ctx.inject(deps, cb)` 返回的是 Fiber（PromiseLike），不是
 * 函数——`typeof returned === 'function'` 恒 false 会把监听 fiber 永远留在
 * 宿主上。Fiber 的卸载方法是 `.dispose()`，两种形状都兼容。
 */
export function watchPluginManager(ctx: UpdateHostContext | undefined, onReady: (service: PluginManagerLike) => void): () => void {
  if (typeof ctx?.inject !== 'function') return () => {}
  try {
    const returned = ctx.inject(['pluginManager'], (serviceCtx) => {
      try {
        const service = serviceCtx?.pluginManager
        if (service !== undefined && service !== null) onReady(service as PluginManagerLike)
      } catch {
      }
    })
    return () => {
      try {
        if (typeof returned === 'object' && returned !== null && typeof (returned as { dispose?: unknown }).dispose === 'function') {
          (returned as { dispose(): void }).dispose()
        } else if (typeof returned === 'function') {
          (returned as () => void)()
        }
      } catch {
      }
    }
  } catch {
    return () => {}
  }
}

/**
 * 当前 profile 名。宿主进程不设置 `DSH_PROFILE`（那只在 shell 工具的环境快照
 * 里出现），dsh 启动的 profile 会挂 `ctx.profileContext.name`
 * （dsh-app-boot 的 ProfileContext）；两级探测后仍未知则回退 'desktop'。
 */
export function resolveProfileName(ctx: UpdateHostContext): string {
  for (const read of [() => ctx?.profileContext?.name, () => process.env.DSH_PROFILE]) {
    try {
      const value = read()
      if (typeof value === 'string' && value.trim() !== '') return value.trim()
    } catch {
      // Cordis 对未声明 inject 的服务属性会抛错，继续试下一级。
    }
  }
  return 'desktop'
}

/**
 * 桌面版 CLI 入口：宿主进程的 argv[2] 是 runtime 目录
 * （`<app.asar>/dsh`，见 @deepseek-ai/dsh-desktop-host 的 main()），
 * 该目录下有 `@deepseek-ai/dsh-desktop-host/lib/cli.js` 时即可用
 * `DeepSeek Harness.exe --expose-internals <cli.js> plugin ...` 复刻
 * `dsh plugin` 命令行（`resources\runtime\cli\bin\dsh.cmd` 同款）。
 * 非桌面宿主返回 null，交给下一条路径。
 */
export function resolveDesktopCli(
  argv: readonly string[] = process.argv,
  execPath: string = process.execPath,
  exists: (path: string) => boolean = existsSync,
): { command: string, args: string[], env: Record<string, string> } | null {
  const configured = envCompat('DSH_CLI')?.trim()
  if (configured !== undefined && configured !== '') {
    return { command: execPath, args: ['--expose-internals', configured], env: { ELECTRON_RUN_AS_NODE: '1' } }
  }
  const runtimeDir = typeof argv[2] === 'string' ? argv[2].trim() : ''
  if (runtimeDir === '') return null
  const cli = join(runtimeDir, 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js')
  if (!exists(cli)) return null
  return { command: execPath, args: ['--expose-internals', cli], env: { ELECTRON_RUN_AS_NODE: '1' } }
}

export async function installViaCli(request: TavernInstallRequest): Promise<TavernInstallOutcome | null> {
  const cli = resolveDesktopCli()
  if (cli === null) return null
  const profile = resolveProfileName(request.ctx)
  const spec = pluginInstallSpec(request.repository, request.ref, request.commit)
  const args = [...cli.args, 'plugin', '--profile', profile, 'add', spec]
  request.log(`dsh plugin --profile ${profile} add ${spec}`)
  try {
    const result = await runCapture(cli.command, args, {
      env: { ...cli.env },
      timeoutMs: request.timeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS,
      onLine: request.log,
    })
    if (result.code !== 0) throw new Error(`exit ${result.code}`)
    return {
      ok: true,
      strategy: 'cli',
      application: 'restart-required',
      message: 'installed through `dsh plugin`; restart DSH to load the new module generation',
      restartRequired: true,
      installed: readInstalledStamp(request.pluginDir, spec),
    }
  } catch (error) {
    request.log(`dsh plugin failed: ${error instanceof Error ? error.message : String(error)}`)
    return null
  }
}

export async function installViaPluginManager(
  request: TavernInstallRequest,
  pluginManager: PluginManagerLike,
): Promise<TavernInstallOutcome | null> {
  const spec = pluginInstallSpec(request.repository, request.ref, request.commit)
  const requestId = `dsh-soulmojito-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  request.log(`plugin-manager: installBundle ${spec}`)
  const dispose = subscribeInstallEvents(request, requestId)
  try {
    const result = await pluginManager.installBundle(spec, { requestId, enabled: true })
    const record = asRecord(result)
    const application = normalizeApplication(record?.['application'], record)
    const failed = application === 'failed' || application === 'cancelled'
    const detail = failed ? describeFailure(record) : ''
    // git 依赖的 manifest 值永远是裸仓库 URL（commit 只记在 lockfile 里），
    // plugin-manager 的「diff 定位目标包」因此对已安装的 git 源必然歧义并回滚。
    const ambiguous = detail.includes('ambiguous-install')
    return {
      ok: !failed,
      strategy: 'plugin-manager',
      application,
      message: failed
        ? `plugin-manager install failed: ${detail || 'see the profile .plugin-manager logs'}${ambiguous ? ' (git dependency target is ambiguous: the manifest specifier never changes, so `dsh plugin` is the path that works)' : ''}`
        : application === 'restart-required'
          ? 'installed through the DSH plugin manager; restart DSH to load the new module generation'
          : 'installed through the DSH plugin manager; restart DSH to load the new module generation (the host reported "applied" under HMR, but package replacements still need a fresh module generation)',
      // 宿主 HMR 下回报 'applied'，但包替换必须重启进程才加载新 JS generation
      // （dsh-plugin-manager 自述语义）——两种回报都按需重启处理；service 层
      // 再以「磁盘 stamp 是否被内存 stamp 追上」决定过渡态怎么解除。
      restartRequired: !failed,
      installed: readInstalledStamp(request.pluginDir, spec),
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    request.log(`plugin-manager: ${message}`)
    return {
      ok: false,
      strategy: 'plugin-manager',
      application: 'failed',
      message: `plugin-manager install threw: ${message}`,
      restartRequired: false,
      installed: readInstalledStamp(request.pluginDir, spec),
    }
  } finally {
    dispose()
  }
}

/**
 * `plugin-manager/install-log` 的 chunk 只在同一 requestId 下属于本次安装；
 * `install-state` 给出 installing/applying 阶段。事件订阅必须成对释放，
 * 否则重复点「更新」会串台。
 */
function subscribeInstallEvents(request: TavernInstallRequest, requestId: string): () => void {
  const handlers: Array<() => void> = []
  const on = (event: string, handler: (payload: unknown) => void) => {
    try {
      const dispose = request.ctx?.on?.(event, handler)
      if (typeof dispose === 'function') handlers.push(dispose as () => void)
    } catch {
    }
  }
  on('plugin-manager/install-log', (raw) => {
    const chunk = asRecord(raw)
    if (chunk?.['requestId'] !== requestId) return
    const text = typeof chunk['text'] === 'string' ? chunk['text'].trimEnd() : ''
    if (text !== '') request.log(`pnpm ${String(chunk['stream'] ?? 'out')}: ${text}`)
    if (typeof chunk['exitCode'] === 'number') request.log(`pnpm exited with ${chunk['exitCode']}`)
  })
  on('plugin-manager/install-state', (raw) => {
    const state = asRecord(raw)
    if (state?.['requestId'] !== requestId) return
    const attempt = asRecord(state['attempt'])
    request.log(`plugin-manager: ${String(state['phase'] ?? 'working')}${attempt?.['registry'] === undefined ? '' : ` (${String(attempt['registry'])} ${String(attempt['index'])}/${String(attempt['total'])})`}`)
  })
  return () => {
    for (const dispose of handlers.splice(0)) {
      try {
        dispose()
      } catch {
      }
    }
  }
}

function normalizeApplication(application: unknown, result: Record<string, unknown> | undefined): TavernInstallApplication {
  if (application === 'applied' || application === 'restart-required' || application === 'cancelled' || application === 'failed') {
    return application
  }
  if (result?.['error'] !== undefined) return 'failed'
  return 'unknown'
}

function describeFailure(result: Record<string, unknown> | undefined): string {
  const error = asRecord(result?.['error'])
  const code = typeof error?.['code'] === 'string' ? error['code'] : ''
  const message = typeof error?.['message'] === 'string' ? error['message'] : ''
  const packageResult = asRecord(result?.['packageResult'])
  const output = typeof packageResult?.['output'] === 'string' ? packageResult['output'].trim() : ''
  return [code, message, output.split('\n').slice(-4).join(' ')].filter((item) => item !== '').join(' | ')
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function pluginManagerOf(value: unknown): PluginManagerLike | undefined {
  const record = asRecord(value)
  return record !== undefined && typeof record['installBundle'] === 'function'
    ? record as unknown as PluginManagerLike
    : undefined
}

export async function installViaCheckout(request: TavernInstallRequest): Promise<TavernInstallOutcome> {
  const spec = pluginInstallSpec(request.repository, request.ref, request.commit)
  const repository = repositorySlug(request.repository)
  const profile = resolveProfileName(request.ctx)
  const checkout = mkdtempSync(join(tmpdir(), 'dsh-soulmojito-checkout-'))
  try {
    request.log(`fallback: git clone --depth 1 https://github.com/${repository}.git`)
    await mustRun('git', ['clone', '--depth', '1', '--branch', request.ref, `https://github.com/${repository}.git`, checkout], request)
    if (isCommit(request.commit)) {
      const head = (await mustRun('git', ['-C', checkout, 'rev-parse', 'HEAD'], request)).trim()
      if (!head.startsWith(shortCommit(request.commit))) {
        request.log(`checkout ${shortCommit(request.commit)}`)
        await mustRun('git', ['-C', checkout, 'fetch', '--depth', '1', 'origin', request.commit], request)
        await mustRun('git', ['-C', checkout, 'checkout', '--quiet', request.commit], request)
      }
    }
    const source = join(checkout, 'packages', 'plugin')
    if (!existsSync(source)) throw new Error('packages/plugin is missing from the checkout')
    const copied = copyShippedFiles(source, request.pluginDir)
    request.log(`copied ${copied.length} shipped entries into ${request.pluginDir}`)
    return {
      ok: true,
      strategy: 'checkout',
      application: 'restart-required',
      message: 'files replaced from a fresh GitHub checkout; the profile lockfile still pins the previous commit, so run '
        + `\`dsh plugin --profile ${profile} add ${spec}\` to make it durable, then restart DSH`,
      restartRequired: true,
      installed: readInstalledStamp(request.pluginDir, spec),
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    request.log(`checkout fallback failed: ${message}`)
    return {
      ok: false,
      strategy: 'checkout',
      application: 'failed',
      message: `update failed: ${message}. Manual fallback: dsh plugin --profile ${profile} add ${spec}`,
      restartRequired: false,
      installed: readInstalledStamp(request.pluginDir, spec),
    }
  } finally {
    rmSync(checkout, { recursive: true, force: true })
  }
}

async function mustRun(command: string, args: string[], request: TavernInstallRequest): Promise<string> {
  const result = await runCapture(command, args, {
    timeoutMs: request.timeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS,
    onLine: request.log,
  })
  if (result.code !== 0) throw new Error(`${command} ${args.slice(0, 2).join(' ')} exited ${result.code}`)
  return result.output
}

/**
 * 覆盖已安装目录里的发布产物（清单见 shippedEntries）。pnpm 的 hoisted 布局里
 * 的文件可能是 store 的硬链接，直接 copyFile 会改写共享 inode——原子替换只动
 * 目标目录项，store 里的旧内容不受影响。逐文件原子化：任何一步失败，已完成
 * 的文件保持完整。源里缺席的条目（gitignored 的 version.json）跳过，不动
 * 安装目录里安装器落戳的旁车。
 */
export function copyShippedFiles(sourceDir: string, targetDir: string): string[] {
  const copied: string[] = []
  for (const entry of shippedEntries(sourceDir)) {
    const from = join(sourceDir, entry)
    if (!existsSync(from)) continue
    const stat = statSyncSafe(from)
    if (stat === null) continue
    if (!stat.isDirectory()) {
      const to = join(targetDir, entry)
      assertDestinationInside(targetDir, to, entry)
      replaceFileAtomic(from, to)
      copied.push(entry)
      continue
    }
    for (const file of listFiles(from)) {
      const relative = file.slice(from.length + 1)
      const to = join(targetDir, entry, relative)
      assertDestinationInside(targetDir, to, `${entry}/${relative.replaceAll('\\', '/')}`)
      mkdirSync(dirname(to), { recursive: true })
      writeFileAtomic(to, readFileSync(file))
      copied.push(`${entry}/${relative.replaceAll('\\', '/')}`)
    }
  }
  return copied
}

/**
 * 安装成功后把目标 commit 写进已安装目录的 version.json 旁车（见 installUpdate
 * 的落戳说明）。取代旧 checkout 专属的 ensureVersionStamp：那个版本只在旁车
 * 缺失时从拷贝来的 package.json 现写，装到已有陈旧旁车的目录（link: 开发仓库、
 * 老版本 checkout 残留）时不会覆盖——陈旧 stamp 让 readInstalledStamp 读回旧
 * commit，restart-required 要么立即误解除（徽标回弹）要么永远差一拍。
 */
export function stampInstalledBuild(pluginDir: string, version: string, commit: string): boolean {
  if (!isKnownVersion(version) || !isCommit(commit)) return false
  try {
    writeFileAtomic(join(pluginDir, 'version.json'), `${JSON.stringify({ version: version.trim(), commit: shortCommit(commit) }, null, 2)}\n`)
    return true
  } catch {
    return false
  }
}

function listFiles(root: string): string[] {
  const found: string[] = []
  const pending = [root]
  while (pending.length > 0) {
    const current = pending.pop()!
    for (const entry of readdirSyncSafe(current)) {
      const full = join(current, entry)
      const stat = statSyncSafe(full)
      if (stat === null) continue
      if (stat.isDirectory()) pending.push(full)
      else found.push(full)
    }
  }
  return found
}

function readdirSyncSafe(path: string): string[] {
  try {
    return readdirSync(path)
  } catch {
    return []
  }
}

function statSyncSafe(path: string) {
  try {
    return statSync(path)
  } catch {
    return null
  }
}

/** 读已安装目录的版本/commit：version.json 优先（本仓库构建旁车），package.json / spec 兜底。 */
export function readInstalledStamp(pluginDir: string, spec = ''): TavernLocalBuild {
  let version = UNKNOWN_FIELD
  let commit = UNKNOWN_FIELD
  try {
    const generated = JSON.parse(readFileSync(join(pluginDir, 'version.json'), 'utf8'))
    if (typeof generated?.version === 'string' && generated.version.trim() !== '') version = generated.version.trim()
    if (isCommit(generated?.commit)) commit = shortCommit(generated.commit)
  } catch {
  }
  if (version === UNKNOWN_FIELD) {
    try {
      const manifest = JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8'))
      if (typeof manifest?.version === 'string' && manifest.version.trim() !== '') version = manifest.version.trim()
    } catch {
    }
  }
  if (commit === UNKNOWN_FIELD) {
    const pinned = /#([0-9a-f]{7,40})(?:&|$)/.exec(spec)?.[1]
    if (isCommit(pinned)) commit = shortCommit(pinned)
  }
  return { version, commit }
}

interface RunOptions {
  env?: Record<string, string | undefined>
  timeoutMs?: number
  onLine?: (line: string) => void
}

interface RunResult {
  code: number
  output: string
}

/** 流式跑子进程：每行喂给 onLine（进度条），结束时返回退出码与完整输出。 */
function runCapture(command: string, args: string[], options: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...(options.env ?? {}) },
    })
    let output = ''
    const feed = (chunk: Buffer) => {
      const text = chunk.toString('utf8')
      output += text
      if (options.onLine !== undefined) {
        for (const line of text.split('\n')) {
          if (line.trim() !== '') options.onLine(line.trim())
        }
      }
    }
    child.stdout?.on('data', feed)
    child.stderr?.on('data', feed)
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`${command} timed out after ${options.timeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS}ms`))
    }, options.timeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS)
    timer.unref?.()
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? -1, output })
    })
  })
}
