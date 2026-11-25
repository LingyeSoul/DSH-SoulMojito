/**
 * 「聊天渠道」面板源检查（提案 0024 §6.1 / §6.3 / §6.4，M5）：三张通道卡与状态灯、
 * 扫码相位轮询与微信验证码、OneBot 端点地址、绑定表（共享会话徽标/改绑/解绑）、自动
 * 绑定设置与两份白名单、运行日志带、行为页与腾讯包一键安装。
 *
 * 读 `client-src/97-ui-im.js` 及其伴随分片（97b 日志 / 97cc 行为 / 97d 扫码）而不是
 * `client/main.js`：后者是构建产物，而 `pnpm run check` 里 vitest 跑在
 * `scripts/build-plugin.mjs` 之前（与 agent-tavern-body-client.spec.ts 同一条理由）。
 * 纯函数（共享徽标判定、白名单解析、日志合并、状态灯、间隔与时间格式化）用 vm 真实
 * 执行，其余是字符串/正则结构断言。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const sourceDir = join(here, '../client-src')
const imSource = readFileSync(join(sourceDir, '97-ui-im.js'), 'utf8')
const logsSource = readFileSync(join(sourceDir, '97b-ui-im-logs.js'), 'utf8')
const behaviorSource = readFileSync(join(sourceDir, '97cc-ui-im-behavior.js'), 'utf8')
const bindSource = readFileSync(join(sourceDir, '97d-ui-im-bind.js'), 'utf8')
const ownerSource = readFileSync(join(sourceDir, '97e-ui-im-owner.js'), 'utf8')
const peersSource = readFileSync(join(sourceDir, '97f-ui-im-peers.js'), 'utf8')
/** 分片在同一 factory 作用域里按清单顺序拼接：vm 里也照这个顺序拼。 */
const imPanelSource = `${imSource}\n${logsSource}\n${behaviorSource}\n${bindSource}\n${ownerSource}\n${peersSource}`
const coreSource = readFileSync(join(sourceDir, '90-panels-core.js'), 'utf8')
const iconSource = readFileSync(join(sourceDir, '30-games-ui.js'), 'utf8')
const stylesSource = readFileSync(join(sourceDir, '95-ui-styles.js'), 'utf8')
const zh = readFileSync(join(sourceDir, '41-i18n-zh.js'), 'utf8')
const en = readFileSync(join(sourceDir, '40-i18n-en.js'), 'utf8')
const manifest = JSON.parse(readFileSync(join(sourceDir, 'manifest.json'), 'utf8')) as { fragments: string[] }

/** 面板的全部 locale 键；含 `t(...)` 模板拼出来的通道/状态/模式族。 */
const IM_I18N_KEYS = [
  'panel.section.im',
  'im.hint.title',
  'im.hint',
  'im.disabled',
  'im.unavailable',
  'im.tabs.label',
  'im.tabs.channels',
  'im.tabs.bindings',
  'im.tabs.behavior',
  'im.tabs.logs',
  'im.channels',
  'im.channel.qq',
  'im.channel.weixin',
  'im.channel.onebot',
  'im.state.unconfigured',
  'im.state.scanning',
  'im.state.starting',
  'im.state.online',
  'im.state.paused',
  'im.state.error',
  'im.state.idle',
  'im.accountsEmpty',
  'im.accountPeers',
  'im.accountRemove',
  'im.accountRemoveConfirm',
  'im.onebotCardHint',
  'im.bindStartQq',
  'im.bindStartWeixin',
  'im.qqRuntimeMissing',
  'im.copy',
  'im.copied',
  'im.bindTitle',
  'im.bindWaiting',
  'im.bindSaving',
  'im.bindQrAlt',
  'im.bindQrLink',
  'im.bindQrPending',
  'im.bindVerify',
  'im.bindVerifyHint',
  'im.bindVerifySubmit',
  'im.bindSubmitting',
  'im.bindFailed',
  'im.bindRetry',
  'im.bindCancel',
  'im.bindDone',
  'im.onebot.title',
  'im.onebot.hint',
  'im.onebot.accountId',
  'im.onebot.token',
  'im.onebot.create',
  'im.onebot.creating',
  'im.onebot.created',
  'im.onebot.ws',
  'im.onebot.wsHint',
  'im.onebot.upstream',
  'im.peers.title',
  'im.peers.hint',
  'im.peers.empty',
  'im.peers.emptyHint',
  'im.peers.session',
  'im.peers.closed',
  'im.peers.boundAt',
  'im.peers.shared',
  'im.peers.sharedHint',
  'im.peers.rebindCurrent',
  'im.peers.noCurrentSession',
  'im.peers.presetApplied',
  'im.peers.presetPending',
  'im.peers.presetFailed',
  'im.peers.unbind',
  'im.peers.unbindConfirm',
  'im.pending.title',
  'im.pending.hint',
  'im.pending.bind',
  'im.pending.lastAt',
  'im.pending.blocked',
  'im.pending.allowlisted',
  'im.owner.label',
  'im.owner.none',
  'im.owner.pick',
  'im.owner.clear',
  'im.owner.setSelf',
  'im.owner.selfName',
  'im.owner.saved',
  'im.owner.globalTitle',
  'im.owner.globalHint',
  'im.owner.globalNone',
  'im.owner.globalPick',
  'im.owner.globalClear',
  'im.owner.globalSaved',
  'im.owner.globalEmpty',
  'im.commands.title',
  'im.commands.hint',
  'im.commands.list',
  'im.scope.private',
  'im.scope.group',
  'im.settings.title',
  'im.settings.hint',
  'im.settings.groupRequireMention',
  'im.settings.groupRequireMentionHint',
  'im.settings.privateAllow',
  'im.settings.groupAllow',
  'im.settings.allowHint',
  'im.settings.saved',
  'im.log.title',
  'im.log.empty',
  'im.log.refresh',
  'im.log.clear',
  'im.log.level',
  'im.log.levelAll',
  'im.log.entries',
  'im.log.installing',
  'im.qqInstall',
  'im.qqInstallDone',
  'im.qqInstallAlready',
  'im.qqInstallBusy',
  'im.qqInstallFailed',
  'im.behavior.title',
  'im.behavior.hint',
  'im.behavior.interval',
  'im.behavior.intervalHint',
  'im.behavior.save',
  'im.behavior.reset',
  'im.behavior.statusTitle',
  'im.behavior.statusEmpty',
  'im.behavior.allowedNow',
  'im.behavior.waiting',
  'im.behavior.nextSendAt',
  'im.behavior.throttleUntil',
  'im.behavior.queueDepth',
  'im.behavior.invalidInterval',
]

type LogEntry = { seq: number; at: string; level: string; text: string }

type PanelPure = {
  imChannelTone: (accounts: Array<{ status?: { state?: string } }>, scanning: boolean) => string
  imChannelReason: (accounts: Array<{ status?: { state?: string; message?: string; reason?: string } }>) => string
  imPeerParts: (key: string) => { channel: string; accountId: string; scope: string; peerId: string } | null
  imSharedSessionIds: (peers: Array<{ sessionId?: string }>) => Set<string>
  imIdList: (text: string) => string[]
  imSessionLabeler: (
    bindings: Record<string, { character?: unknown; chatId?: unknown; title?: unknown }> | undefined,
    sessionsById: Record<string, { title?: unknown; header?: { title?: unknown } }> | undefined,
  ) => (sessionId: string) => string
  imMergeLogEntries: (existing: LogEntry[], incoming: LogEntry[], cap: number) => LogEntry[]
  imLogFilter: (entries: LogEntry[], level: string) => LogEntry[]
  imLogTime: (at: string) => string
  imSendIntervalValue: (settings: { weixinSendIntervalMs?: unknown } | null) => number | null
  imStatusTime: (at: number | string) => string
  imOwnerNameOf: (
    peer: { scope?: string; peerSelfId?: string },
    owner: { id?: string; name?: string } | null,
    t: (key: string, params?: Record<string, unknown>) => string,
  ) => string
  imOwnerOptionsOf: (
    peer: { scope?: string; peerSelfId?: string },
    senders: Array<{ id?: string; name?: string }>,
    t: (key: string, params?: Record<string, unknown>) => string,
  ) => Array<{ id: string; label: string }>
}

/** 在 vm 里执行分片并取回纯函数：顶层只有常量与函数声明，不依赖 React。 */
function loadPanelPure(): PanelPure {
  const context = vm.createContext({
    navigator: { language: 'en-US' },
    location: { origin: 'http://localhost:3000' },
  })
  vm.runInContext(
    `${imPanelSource}
;globalThis.__imPanel = {
  imChannelTone, imChannelReason, imPeerParts, imSharedSessionIds, imIdList,
  imSessionLabeler, imMergeLogEntries, imLogFilter, imLogTime,
  imSendIntervalValue, imStatusTime, imOwnerNameOf, imOwnerOptionsOf,
}`,
    context,
    { filename: '97-ui-im.js' },
  )
  return vm.runInContext('globalThis.__imPanel', context) as PanelPure
}

type RenderNode = { type: unknown; props: Record<string, unknown>; children: unknown[] }
type PanelComponents = Record<string, (props?: Record<string, unknown>) => unknown>

/**
 * 渲染冒烟：hooks 换成一次性桩（useState 返回初值、useEffect 不执行），`h` 把
 * 元素树记成普通对象。目的是让组件体真正跑一遍——拼错的标识符、写错的分支、
 * 未定义的 t 键都会在这里炸，而不是等用户打开面板。
 */
function createPanelRender(options: { characters?: string[]; chatLists?: Record<string, string[]>; initialTab?: string }): PanelComponents {
  const store = {
    bootstrap: { characters: options.characters ?? [], state: { sessionBindings: {} } },
    chatLists: options.chatLists ?? {},
  }
  const sessions = { ids: [], byId: {}, phase: 'ready' }
  const context = vm.createContext({
    React: { Fragment: 'Fragment' },
    h: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): RenderNode => ({ type, props: props ?? {}, children }),
    useState: (init: unknown) => {
      const initial = typeof init === 'function' ? (init as () => unknown)() : init
      return [options.initialTab !== undefined && initial === 'channels' ? options.initialTab : initial, () => {}]
    },
    useEffect: () => {},
    useRef: (init: unknown) => ({ current: init }),
    useTranslate: () => (key: string, params?: Record<string, unknown>) => (
      params === undefined ? key : `${key}(${Object.entries(params).map(([name, value]) => `${name}=${String(value)}`).join(';')})`
    ),
    useTavernStore: () => store,
    useSessions: (selector: (value: typeof sessions) => unknown) => (typeof selector === 'function' ? selector(sessions) : sessions),
    useCurrentSessionId: () => 'session-current',
    Button: 'Button',
    Pill: 'Pill',
    IconTrashOutline16: 'IconTrash',
    Input: 'Input',
    Modal: 'Modal',
    api: () => Promise.resolve({}),
    setInterval: () => 0,
    clearInterval: () => {},
    jsonHeaders: () => ({ 'content-type': 'application/json' }),
    window: { confirm: () => true },
    navigator: {},
    location: { origin: 'http://localhost:3000' },
    API: '/api/dsh-soulmojito',
  })
  vm.runInContext(
    `${imPanelSource}
;globalThis.__imRender = { PanelIm, ImTabs, ImChannelCard, ImBindPanel, ImPeerRow, ImPeersBand, ImSettingsBand, ImOneBotBand, ImLogBand, ImLogRows, ImBehaviorBand, ImAccountOwnerBand, ImOwnerControls }`,
    context,
    { filename: '97-ui-im.js' },
  )
  return vm.runInContext('globalThis.__imRender', context) as PanelComponents
}

function collectNode(tree: unknown): { texts: string[]; attrs: string[]; classNames: string[]; types: string[] } {
  const texts: string[] = []
  const attrs: string[] = []
  const classNames: string[] = []
  const types: string[] = []
  const visit = (node: unknown): void => {
    if (node === null || node === undefined || typeof node === 'boolean') return
    if (typeof node === 'string' || typeof node === 'number') {
      texts.push(String(node))
      return
    }
    if (Array.isArray(node)) {
      for (const child of node) visit(child)
      return
    }
    const entry = node as RenderNode
    if (typeof entry.type !== 'string' && typeof entry.type !== 'function') return
    types.push(typeof entry.type === 'function' ? entry.type.name : entry.type)
    if (typeof entry.props.className === 'string') classNames.push(entry.props.className)
    for (const [key, value] of Object.entries(entry.props)) {
      if (key.startsWith('data-im') || key === 'src' || key === 'href' || key === 'disabled' || key === 'data-tone' || key === 'role' || key === 'aria-selected' || key === 'aria-controls') {
        attrs.push(`${key}=${String(value)}`)
      }
    }
    for (const child of entry.children) visit(child)
  }
  visit(tree)
  return { texts, attrs, classNames, types }
}

/** 按钮的可见文案 + props：按绑定判定按钮时不能依赖 DOM 顺序。 */
function findButtons(tree: unknown): Array<{ label: string; props: Record<string, unknown> }> {
  const found: Array<{ label: string; props: Record<string, unknown> }> = []
  const visit = (node: unknown): void => {
    if (node === null || node === undefined || typeof node === 'boolean') return
    if (typeof node === 'string' || typeof node === 'number') return
    if (Array.isArray(node)) {
      for (const child of node) visit(child)
      return
    }
    const entry = node as RenderNode
    if (entry.type === 'Button') {
      const label = entry.children.filter((child) => typeof child === 'string').join('')
      found.push({ label, props: entry.props })
    }
    for (const child of entry.children) visit(child)
  }
  visit(tree)
  return found
}

function findTabButtons(tree: unknown): RenderNode[] {
  const found: RenderNode[] = []
  const visit = (node: unknown): void => {
    if (node === null || node === undefined || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return
    if (Array.isArray(node)) {
      for (const child of node) visit(child)
      return
    }
    const entry = node as RenderNode
    if (entry.type === 'button' && entry.props.role === 'tab') found.push(entry)
    for (const child of entry.children) visit(child)
  }
  visit(tree)
  return found
}

/** 按 h 的 type 字符串/组件函数名找元素节点（主人选择器用）。 */
function findNodes(tree: unknown, type: string): RenderNode[] {
  const found: RenderNode[] = []
  const visit = (node: unknown): void => {
    if (node === null || node === undefined || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return
    if (Array.isArray(node)) {
      for (const child of node) visit(child)
      return
    }
    const entry = node as RenderNode
    const name = typeof entry.type === 'function' ? (entry.type as { name?: string }).name : entry.type
    if (name === type) found.push(entry)
    for (const child of entry.children) visit(child)
  }
  visit(tree)
  return found
}

function definitionCount(source: string, key: string): number {
  return source.split(`'${key}':`).length - 1
}

describe('IM channels panel (client-src source check)', () => {
  it('ships the 97-ui-im fragment and its log/behavior/bind/owner/peers companions between the presets and apply fragments', () => {
    const presetsAt = manifest.fragments.indexOf('96-panels-presets.js')
    const imAt = manifest.fragments.indexOf('97-ui-im.js')
    const logsAt = manifest.fragments.indexOf('97b-ui-im-logs.js')
    const behaviorAt = manifest.fragments.indexOf('97cc-ui-im-behavior.js')
    const bindAt = manifest.fragments.indexOf('97d-ui-im-bind.js')
    const ownerAt = manifest.fragments.indexOf('97e-ui-im-owner.js')
    const peersAt = manifest.fragments.indexOf('97f-ui-im-peers.js')
    const applyAt = manifest.fragments.indexOf('98-apply.js')
    expect(presetsAt).toBeGreaterThanOrEqual(0)
    expect(imAt).toBe(presetsAt + 1)
    // 伴随分片与面板共用作用域（imErrorMessage / Button / imBindBusy 等）：
    // 必须紧跟其后、按清单顺序拼接。
    expect(logsAt).toBe(imAt + 1)
    expect(behaviorAt).toBe(logsAt + 1)
    expect(bindAt).toBe(behaviorAt + 1)
    expect(ownerAt).toBe(bindAt + 1)
    expect(peersAt).toBe(ownerAt + 1)
    expect(applyAt).toBe(peersAt + 1)
    // 扫码面板确实搬到了伴随分片：主分片只剩引用，定义只在一处。
    expect(bindSource).toContain('function ImBindPanel(')
    expect(imSource).not.toContain('function ImBindPanel(')
    expect(imSource).toContain('h(ImBindPanel, {')
    // 主人控件在 97e；绑定表/绑定行在 97f：主分片只保留调用点，守住 800 行预算。
    expect(ownerSource).toContain('function ImOwnerControls(')
    expect(ownerSource).toContain('function imOwnerOptionsOf(')
    expect(peersSource).toContain('function ImPeersBand(')
    expect(peersSource).toContain('function ImPeerRow(')
    expect(imSource).not.toContain('function ImOwnerControls(')
    expect(imSource).not.toContain('function ImPeersBand(')
    expect(imSource).not.toContain('function ImPeerRow(')
    expect(peersSource).toContain('h(ImOwnerControls, {')
    expect(imSource).toContain('h(ImPeersBand, {')
  })

  it('registers the im section in the system group with a locale thunk', () => {
    const presetsAt = coreSource.indexOf("{ id: 'presets',")
    const imAt = coreSource.indexOf("{ id: 'im',")
    const scriptsAt = coreSource.indexOf("{ id: 'scripts',")
    expect(imAt).toBeGreaterThan(presetsAt)
    expect(imAt).toBeLessThan(scriptsAt)
    expect(coreSource).toContain("{ id: 'im', group: 'system', icon: IconMessagesOutline16, label: (t) => t('panel.section.im'), component: (host) => h(PanelIm, { useSessions: host.useSessions }) }")
    expect(iconSource).toContain('function IconMessagesOutline16({ size, className })')
  })

  it('carries every panel locale key once in each table', () => {
    for (const key of IM_I18N_KEYS) {
      expect(definitionCount(zh, key), key).toBe(1)
      expect(definitionCount(en, key), key).toBe(1)
    }
  })

  it('only references locale keys it declares', () => {
    const declared = new Set(IM_I18N_KEYS)
    const referenced = new Set(
      [...imPanelSource.matchAll(/t\('(im\.[A-Za-z][\w.]*)'/g)].map((match) => match[1]),
    )
    // 三元里的私聊/群聊键不紧跟 t(' 形态，单独补两条。
    referenced.add('im.scope.private')
    referenced.add('im.scope.group')
    expect(referenced.size).toBeGreaterThan(50)
    for (const key of referenced) expect(declared.has(key), key).toBe(true)
    // 模板拼出来的族必须整族齐备（gate 只检查 zh/en 互为镜像，不检查族完整性）。
    for (const channel of ['qq', 'weixin', 'onebot']) expect(declared.has(`im.channel.${channel}`)).toBe(true)
  })

  it('polls im/bind/status on a 1.5s interval and stops on idle/failed', () => {
    expect(imSource).toContain('const IM_BIND_POLL_MS = 1500')
    // 面板数据（未绑定对端/通道状态）自己刷新，不要求用户关掉再打开。
    expect(imSource).toContain('const IM_VIEW_POLL_MS = 5000')
    expect(imSource).toContain('void loadView(true)')
    expect(imSource).toContain('document.visibilityState === \'hidden\'')
    expect(imSource).toContain('if (seq === viewSeq.current) setView(result)')
    expect(imSource).toContain('if (quiet && viewInFlight.current) return Promise.resolve(null)')
    expect(imSource).toContain('setInterval(() => {')
    expect(imSource).toContain('}, IM_BIND_POLL_MS)')
    expect(imSource).toContain("api('im/bind/status')")
    expect(imSource).toContain('clearInterval(timer)')
    // 轮询只在活动相位里跑：idle/failed 立刻停表，不留孤儿定时器。
    expect(imSource).toContain("const bindRunning = bind !== null")
    expect(imSource).toContain("bind.phase === 'waiting' || bind.phase === 'verify' || bind.phase === 'saving'")
    expect(imSource).toContain('if (!bindRunning) return undefined')
    expect(imSource).toContain("if (status.phase === 'idle') {")
    expect(imSource).toContain('void reloadView()')
  })

  it('loads the runtime log once, then polls every 3s and stops on the first error', () => {
    expect(logsSource).toContain('const IM_LOG_POLL_MS = 3000')
    expect(logsSource).toContain('const IM_LOG_CAP = 300')
    expect(logsSource).toContain("api('im/logs')")
    expect(logsSource).toContain('im/logs?after=')
    expect(logsSource).toContain('setInterval(poll, IM_LOG_POLL_MS)')
    expect(logsSource).toContain('clearInterval(timer)')
    // 出错只报一次并停表：`stopped` 置位后 effect 不再装定时器，只有手动刷新才重启。
    expect(logsSource).toContain('if (disabled || stopped) return undefined')
    expect(logsSource).toContain('setStopped(true)')
    expect(logsSource).not.toContain('setTimeout')
  })

  it('calls every IM management route the server exposes', () => {
    for (const marker of [
      "api('im')",
      "'im/accounts'",
      'im/accounts?channel=',
      "'im/settings'",
      "'im/peers'",
      'im/peers?key=',
      "'im/bind/start'",
      "'im/bind/verify'",
      "'im/bind/cancel'",
      "'im/qq/install'",
      "'im/owner'",
      "'im/owner/global'",
    ]) {
      expect(imSource).toContain(marker)
    }
    // 日志路由在 97b 分片：只认代码里的实参，不看面板渲染位置。
    expect(logsSource).toContain("'im/logs'")
    expect(logsSource).toContain('im/logs?after=')
  })

  it('shows the server message on every failed write instead of swallowing it', () => {
    expect(imSource).toContain('function imErrorMessage(cause)')
    // 每个 .catch 都把服务端 message 交给 setError；分片里不允许空 catch。
    const surfaced = imSource.split('setError(imErrorMessage(').length - 1
    expect(surfaced).toBeGreaterThanOrEqual(8)
    expect(imSource).not.toMatch(/catch\(\s*\(\s*\)\s*=>/)
    expect(imSource).not.toContain('catch(() => {})')
  })

  it('renders the WeChat verification phase and submits the code', () => {
    expect(imSource).toContain("phase === 'verify'")
    expect(imSource).toContain("api('im/bind/verify'")
    expect(imSource).toContain('body: JSON.stringify({ code })')
    // 扫码面板本体在 97d 伴随分片：键与失败分支从那里断言。
    expect(bindSource).toContain("t('im.bindVerify')")
    expect(bindSource).toContain("t('im.bindFailed', { reason: bind.reason || '—' })")
    expect(bindSource).toContain("t('im.bindRetry')")
  })

  it('offers a one-click QQ runtime install instead of a shell command', () => {
    expect(imSource).toContain('qqRuntime.installed === false')
    expect(imSource).toContain("t('im.qqRuntimeMissing')")
    expect(imSource).toContain("api('im/qq/install'")
    expect(imSource).toContain("setBusy('install:qq')")
    expect(imSource).toContain("t('im.qqInstall')")
    expect(imSource).toContain("t('im.qqInstallDone')")
    expect(imSource).toContain("t('im.qqInstallAlready')")
    // 409 = 已有一次安装在进行；400 的原文必须嵌进失败提示，不许吞。
    expect(imSource).toContain("cause?.status === 409")
    expect(imSource).toContain("t('im.qqInstallBusy')")
    expect(imSource).toContain("t('im.qqInstallFailed', { reason: imErrorMessage(cause) })")
    // 面板永不展示 shell 命令：旧命令块与提取函数都必须消失。
    expect(imSource).not.toContain('imQqInstallCommand')
    expect(imSource).not.toContain('pnpm add')
    expect(logsSource).not.toContain('pnpm add')
    // 禁用条件必须同时覆盖「宿主不可用」与「缺运行期包」，缺一条就会把 503 显示成可点按钮。
    expect(imSource).toContain('disabled: disabled || runtimeMissing || imBindBusy(busy)')
  })

  it('keeps one busy key per action so a bind never disables the install button', () => {
    expect(imSource).toContain('function imBindBusy(busy)')
    expect(imSource).toContain('function imPeerBusy(busy)')
    // 旧的全局判定必须彻底消失：留着它任一动作都会锁住整块面板。
    expect(imSource).not.toContain("busy !== ''")
    expect(imSource).toContain("busy === 'install:qq'")
    expect(imSource).toContain("busy === 'account:onebot'")
    expect(imSource).toContain("busy === 'settings'")
    expect(imSource).toContain('busy === `remove:${channel}:${row.accountId}`')

    const components = createPanelRender({})
    const card = (busy: string, runtimeMissing: boolean): unknown => components.ImChannelCard({
      channel: 'qq',
      accounts: [],
      scanning: false,
      runtimeMissing,
      disabled: false,
      busy,
      onBind: () => {},
      onInstall: () => {},
      onRemove: () => {},
    })
    // 扫码在跑：安装按钮照常可点（缺包时唯一能推进的动作就是它）。
    const binding = findButtons(card('bind:qq', true))
    expect(binding.find((entry) => entry.label === 'im.qqInstall')?.props.disabled).toBe(false)
    // 安装在跑：标签变「安装中…」且只有它自己被禁用。
    const installing = findButtons(card('install:qq', true))
    expect(installing.find((entry) => entry.label === 'im.log.installing')?.props.disabled).toBe(true)
    expect(installing.some((entry) => entry.label === 'im.qqInstall')).toBe(false)
    // 扫码动作自身在绑定组里仍然互斥。
    const bindButton = findButtons(card('bind:qq', false)).find((entry) => entry.label === 'im.bindStartQq')
    expect(bindButton?.props.disabled).toBe(true)
  })

  it('shows the reverse WebSocket address after an OneBot account is created', () => {
    expect(imSource).toContain('const wsUrl = `${location.origin}${API}/im/onebot/ws`')
    expect(imSource).toContain("channel: 'onebot'")
    expect(imSource).toContain('secret: { token }')
    expect(imSource).toContain("t('im.onebot.wsHint', { account: endpoint })")
    expect(imSource).toContain("t('im.onebot.created')")
  })

  it('marks shared sessions and wires bind/rebind to the current native session', () => {
    expect(imSource).toContain('function imSharedSessionIds(peers)')
    expect(peersSource).toContain('sharedSessions.has(peer.sessionId)')
    expect(peersSource).toContain("h(Pill, { active: true }, t('im.peers.shared'))")
    expect(imSource).toContain('function imPeerParts(key)')
    expect(imSource).toContain('function imSessionLabeler(bindings, sessionsById)')
    expect(imSource).toContain('const currentSession = useCurrentSessionId(useSessions)')
    expect(imSource).toContain('sessionId: target')
    expect(peersSource).toContain("t('im.peers.rebindCurrent')")
    expect(imSource).toContain("api(`im/peers?key=${encodeURIComponent(peer.key)}`, { method: 'DELETE' })")
    expect(imSource).toContain("t('im.peers.unbindConfirm', { peer: peer.key })")
  })

  it('binds unbound senders to the current session and keeps both allowlists', () => {
    for (const marker of [
      'pendingPeers',
      "t('im.pending.bind')",
      'onBindPending(peer, current)',
      "t('im.pending.blocked')",
      "t('im.pending.allowlisted')",
      'result?.allowlisted',
      'onPatch({ groupRequireMention: event.target.checked })',
      "onBlur: () => onAllowCommit('private')",
      "onBlur: () => onAllowCommit('group')",
      "void saveSettings({ [field]: next })",
      "t('im.peers.noCurrentSession')",
      "t('im.peers.presetApplied')",
      'result?.presetSwitch',
    ]) {
      expect(imPanelSource).toContain(marker)
    }
    // 旧的自动绑定模式已删除：面板不再提交 bindingMode/sourceChat/sharedChat。
    expect(imSource).not.toContain('bindingMode')
    expect(imSource).not.toContain('sourceChat')
    expect(imSource).not.toContain('sharedChat')
  })

  it('keeps the panel styles on existing design tokens', () => {
    const imStyleLines = stylesSource.split('\n').filter((line) => line.includes('dt-im-'))
    expect(imStyleLines.length).toBeGreaterThan(20)
    const rules = imStyleLines.join('\n')
    expect(rules).toContain('var(--dsw-alias-label-tertiary)')
    expect(rules).toContain('.dt-im-light-error{background:var(--dsw-alias-state-error-primary)')
    expect(rules).toContain('.dt-im-allow{display:grid;grid-template-columns:repeat(2,minmax(0,1fr))')
    expect(rules).toContain('.dt-im-tabs{position:sticky;top:0;z-index:2;display:flex')
    expect(rules).toContain('.dt-im-bind-layout{display:grid')
    expect(rules).toContain('.dt-im-bind-copy{display:flex;flex-direction:column;justify-content:flex-start')
    expect(rules).toContain('.dt-im-peer{display:grid')
    expect(rules).toContain('.dt-im-log-head{display:flex')
    expect(rules).toContain('.dt-im-log-row{display:grid')
    // 运行日志带只复用既有 token：列表滚动、级别徽标与正文折行都在同一套色板里。
    expect(rules).toContain('.dt-im-log-list{display:flex')
    expect(rules).toContain('.dt-im-log-badge-error{color:var(--dsw-alias-state-error-primary)}')
    // 新色板一律不许出现：状态灯只复用既有 state token。
    expect(rules).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
  })

  it('keeps IM controls and dense rows usable at tablet and phone widths', () => {
    const tablet = stylesSource.split('@media(max-width:1100px)')[1]?.split('@media(max-width:700px)')[0] ?? ''
    const phone = stylesSource.split('@media(max-width:700px)').at(-1) ?? ''
    expect(tablet).toContain('.dt-im-cards{grid-template-columns:1fr}')
    expect(tablet).toContain('.dt-im-form{grid-template-columns:repeat(2,minmax(0,1fr))}')
    expect(phone).toContain('.dt-im-workspace button,.dt-im-workspace select,.dt-im-workspace input:not([type=checkbox]){min-height:44px}')
    expect(phone).toContain('.dt-im-workspace button{min-inline-size:44px}')
    expect(stylesSource).toMatch(/\.dt-im-tabs\{[^}]*overflow-x:auto/)
    expect(phone).toContain('.dt-im-log-levels{overflow-x:auto')
    expect(phone).toContain('.dt-im-log-row{grid-template-columns:58px 40px minmax(0,1fr)')
    expect(phone).toContain('.dt-im-log-text{grid-column:1/-1}')
    expect(stylesSource).toContain('.dt-im-log-badge{min-width:0;text-transform:uppercase;font-size:11px')
    expect(stylesSource).toContain('.dt-im-behavior-form>button{margin-bottom:24px}')
    expect(phone).toContain('.dt-im-tabs{gap:16px;padding:0 16px')
    expect(stylesSource).toContain('@media(prefers-reduced-motion:reduce)')
  })

  it('derives the channel light from account state, scanning first', () => {
    const panel = loadPanelPure()
    expect(panel.imChannelTone([], false)).toBe('unconfigured')
    expect(panel.imChannelTone([], true)).toBe('scanning')
    expect(panel.imChannelTone([{ status: { state: 'online' } }], false)).toBe('online')
    expect(panel.imChannelTone([{ status: { state: 'online' } }], true)).toBe('scanning')
    expect(panel.imChannelTone([{ status: { state: 'online' } }, { status: { state: 'error', message: 'boom' } }], false)).toBe('error')
    expect(panel.imChannelTone([{ status: { state: 'online' } }, { status: { state: 'paused', reason: 'paused' } }], false)).toBe('paused')
    expect(panel.imChannelTone([{ status: { state: 'starting' } }], false)).toBe('starting')
    expect(panel.imChannelTone([{ status: { state: 'idle' } }], false)).toBe('idle')
    expect(panel.imChannelReason([{ status: { state: 'error', message: 'boom' } }])).toBe('boom')
    expect(panel.imChannelReason([{ status: { state: 'online' } }])).toBe('')
  })

  it('flags the shared-session badge only when a session is bound more than once', () => {
    const panel = loadPanelPure()
    const shared = panel.imSharedSessionIds([
      { sessionId: 'session-a' },
      { sessionId: 'session-b' },
      { sessionId: 'session-a' },
      { sessionId: '' },
      { sessionId: undefined },
    ])
    expect([...shared]).toEqual(['session-a'])
    expect(shared.has('session-b')).toBe(false)
    expect(panel.imSharedSessionIds([{ sessionId: 'session-a' }]).size).toBe(0)
    expect(panel.imSharedSessionIds([]).size).toBe(0)
  })

  it('parses allowlist text into a trimmed, deduped id list', () => {
    const panel = loadPanelPure()
    expect(panel.imIdList(' user-a, user-b,\n user-a ,, user-c ')).toEqual(['user-a', 'user-b', 'user-c'])
    expect(panel.imIdList('')).toEqual([])
    expect(panel.imIdList('   ,\n  ')).toEqual([])
  })

  it('merges log deltas by seq, keeps arrival order and caps the list', () => {
    const panel = loadPanelPure()
    const entry = (seq: number, text: string): LogEntry => ({ seq, at: '2026-10-31T09:05:07.000Z', level: 'info', text })
    const merged = panel.imMergeLogEntries([entry(1, 'a'), entry(2, 'b')], [entry(2, 'b'), entry(3, 'c')], 300)
    expect(merged.map((row) => row.seq)).toEqual([1, 2, 3])
    // 重复 seq 保留先到的那条（轮询重叠窗口不该把旧行换成新对象）。
    expect(merged[1]?.text).toBe('b')
    const capped = panel.imMergeLogEntries([entry(1, 'a'), entry(2, 'b'), entry(3, 'c')], [entry(4, 'd')], 2)
    expect(capped.map((row) => row.seq)).toEqual([3, 4])
    // 纯函数：入参数组不变。
    const existing = [entry(1, 'a')]
    panel.imMergeLogEntries(existing, [entry(2, 'b')], 300)
    expect(existing).toHaveLength(1)
    expect(panel.imMergeLogEntries([], [], 300)).toEqual([])
  })

  it('filters log rows by minimum level and formats the local clock', () => {
    const panel = loadPanelPure()
    const entries: LogEntry[] = [
      { seq: 1, at: '2026-10-31T09:05:07.000Z', level: 'debug', text: 'dedupe dropped' },
      { seq: 2, at: '2026-10-31T09:05:08.000Z', level: 'info', text: 'accepted' },
      { seq: 3, at: '2026-10-31T09:05:09.000Z', level: 'warn', text: 'no reply' },
      { seq: 4, at: '2026-10-31T09:05:10.000Z', level: 'error', text: 'send failed' },
    ]
    expect(panel.imLogFilter(entries, 'all').map((row) => row.seq)).toEqual([1, 2, 3, 4])
    // 默认 info：debug 噪音挡住，warn/error 立刻可见。
    expect(panel.imLogFilter(entries, 'info').map((row) => row.seq)).toEqual([2, 3, 4])
    expect(panel.imLogFilter(entries, 'warn').map((row) => row.seq)).toEqual([3, 4])
    expect(panel.imLogFilter(entries, 'error').map((row) => row.seq)).toEqual([4])
    expect(panel.imLogTime(new Date(2026, 9, 31, 9, 5, 7).toISOString())).toBe('09:05:07')
    expect(panel.imLogTime('not-a-date')).toBe('--:--:--')
  })

  it('labels a bound session by title, Tavern binding, then a short id', () => {
    const panel = loadPanelPure()
    const label = panel.imSessionLabeler(
      {
        'session-title': { title: '我的会话', character: 'Alice', chatId: 'chat.jsonl' },
        'session-tavern': { character: '角色 A', chatId: '2026-10-30 12-00-00.jsonl' },
      },
      { 'session-host': { title: 'Host title' } },
    )
    expect(label('session-title')).toBe('我的会话')
    expect(label('session-tavern')).toBe('角色 A · 2026-10-30 12-00-00')
    expect(label('session-host')).toBe('Host title')
    expect(label('session-1234567890abcdef')).toBe('session-…')
    expect(label('')).toBe('')
  })

  it('composes the task workspace without changing channel content (render smoke)', () => {
    const components = createPanelRender({ characters: ['Alice'], chatLists: { Alice: ['one.jsonl'] } })
    const useSessions = (selector: (value: { ids: string[]; byId: Record<string, unknown>; phase: string }) => unknown) => selector({ ids: [], byId: {}, phase: 'ready' })
    const tree = collectNode(components.PanelIm({ useSessions }))
    expect(tree.classNames).toContain('dt-im-workspace')
    expect(tree.types.filter((type) => type === 'ImChannelCard')).toHaveLength(3)
    expect(tree.types).toContain('ImOneBotBand')
    expect(tree.types).toContain('ImTabs')
    expect(tree.attrs).toContain('data-im-tab-panel=channels')
    expect(stylesSource).toContain('.dt-im-workspace{')
    expect(stylesSource).toContain('.dt-im-tabs{position:sticky')
    expect(stylesSource).toContain('.dt-im-form{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr) auto')
  })

  it('renders only channel setup in the default tab (render smoke)', () => {
    const components = createPanelRender({ characters: ['Alice'], chatLists: { Alice: ['one.jsonl'] } })
    const useSessions = (selector: (value: { ids: string[]; byId: Record<string, unknown>; phase: string }) => unknown) => selector({ ids: [], byId: {}, phase: 'ready' })
    const tree = collectNode(components.PanelIm({ useSessions }))
    expect(tree.texts).toContain('nav.loading')
    expect(tree.texts).toContain('im.hint.title')
    expect(tree.types).toContain('ImTabs')
    expect(tree.texts).toContain('im.channels')
    expect(tree.types.filter((type) => type === 'ImChannelCard')).toHaveLength(3)
    expect(tree.types).toContain('ImOneBotBand')
    expect(tree.types).not.toContain('ImPeersBand')
    expect(tree.types).not.toContain('ImSettingsBand')
    expect(tree.types).not.toContain('ImLogBand')
    expect(tree.attrs).toContain('data-im-tab-panel=channels')
  })

  it('isolates bindings, behavior and logs in their own tab panels (render smoke)', () => {
    const useSessions = (selector: (value: { ids: string[]; byId: Record<string, unknown>; phase: string }) => unknown) => selector({ ids: [], byId: {}, phase: 'ready' })
    const bindings = collectNode(createPanelRender({ initialTab: 'bindings' }).PanelIm({ useSessions }))
    expect(bindings.types).toContain('ImPeersBand')
    expect(bindings.types).toContain('ImSettingsBand')
    expect(bindings.types).not.toContain('ImChannelCard')
    expect(bindings.types).not.toContain('ImOneBotBand')
    expect(bindings.types).not.toContain('ImBehaviorBand')
    expect(bindings.types).not.toContain('ImLogBand')
    expect(bindings.attrs).toContain('data-im-tab-panel=bindings')

    const behavior = collectNode(createPanelRender({ initialTab: 'behavior' }).PanelIm({ useSessions }))
    expect(behavior.types).toContain('ImBehaviorBand')
    expect(behavior.types).not.toContain('ImChannelCard')
    expect(behavior.types).not.toContain('ImPeersBand')
    expect(behavior.types).not.toContain('ImLogBand')
    expect(behavior.attrs).toContain('data-im-tab-panel=behavior')

    const logs = collectNode(createPanelRender({ initialTab: 'logs' }).PanelIm({ useSessions }))
    expect(logs.types).toContain('ImLogBand')
    expect(logs.types).not.toContain('ImChannelCard')
    expect(logs.types).not.toContain('ImOneBotBand')
    expect(logs.types).not.toContain('ImPeersBand')
    expect(logs.types).not.toContain('ImSettingsBand')
    expect(logs.types).not.toContain('ImBehaviorBand')
    expect(logs.attrs).toContain('data-im-tab-panel=logs')
  })

  it('emits the selected tab from the accessible tab navigation (render smoke)', () => {
    const components = createPanelRender({})
    let selected = ''
    const tree = components.ImTabs({ active: 'bindings', onChange: (tab: string) => { selected = tab } }) as RenderNode
    const tabs = findTabButtons(tree)
    const collected = collectNode(tree)
    expect(collected.texts).toContain('im.tabs.channels')
    expect(collected.texts).toContain('im.tabs.bindings')
    expect(collected.texts).toContain('im.tabs.behavior')
    expect(collected.texts).toContain('im.tabs.logs')
    expect(tabs.map((tab) => tab.props['data-im-tab'])).toEqual(['channels', 'bindings', 'behavior', 'logs'])
    expect(tabs.map((tab) => tab.props['aria-selected'])).toEqual([false, true, false, false])
    expect(tabs.every((tab) => tab.props.type === 'button' && typeof tab.props['aria-controls'] === 'string')).toBe(true)
    const behavior = tabs.find((tab) => tab.props['data-im-tab'] === 'behavior')
    expect(behavior).toBeDefined()
    ;(behavior?.props.onClick as () => void)()
    expect(selected).toBe('behavior')
  })

  it('renders channel state, the install button and every bind phase (render smoke)', () => {
    const components = createPanelRender({})
    const card = collectNode(components.ImChannelCard({
      channel: 'qq',
      accounts: [{ channel: 'qq', accountId: '1024', label: 'QQ bot', status: { state: 'error', message: 'gateway dropped' }, peers: 2 }],
      scanning: false,
      runtimeMissing: true,
      disabled: false,
      busy: '',
      onBind: () => {},
      onInstall: () => {},
      onRemove: () => {},
    }))
    expect(card.attrs).toContain('data-im-channel=qq')
    expect(card.attrs).toContain('data-im-tone=error')
    expect(card.texts).toContain('gateway dropped')
    expect(card.texts).toContain('QQ bot')
    // 「最近状态 · N 个对端」是同一行文本，按子串断言。
    expect(card.texts.some((text) => text.includes('im.accountPeers(count=2)'))).toBe(true)
    expect(card.texts).toContain('im.qqRuntimeMissing')
    // 缺运行期包时给的是安装按钮，不是可复制的 shell 命令。
    expect(card.texts).toContain('im.qqInstall')
    // 缺包时扫码按钮必须禁用（安装按钮仍可点）。
    expect(card.attrs).toContain('disabled=true')

    const onebot = collectNode(components.ImOneBotBand({ endpoint: '', busy: '', disabled: false, onCreate: () => {} }))
    expect(onebot.classNames).toContain('dt-settings-band dt-im-onebot')

    const verify = collectNode(components.ImBindPanel({
      bind: { channel: 'weixin', phase: 'verify', prompt: 'digits please' },
      qrFailedFor: '', verifyCode: '', busy: '', onQrFailed: () => {}, onVerifyCode: () => {}, onSubmit: () => {}, onRetry: () => {}, onCancel: () => {},
    }))
    expect(verify.attrs).toContain('data-im-bind-phase=verify')
    expect(verify.texts).toContain('digits please')
    expect(verify.types).toContain('input')

    // 平台给图片地址：直接透传，不要再包一层自绘二维码。
    const waiting = collectNode(components.ImBindPanel({
      bind: { channel: 'qq', phase: 'waiting', url: 'https://example.test/qr.png' },
      qrFailedFor: '', verifyCode: '', busy: '', onQrFailed: () => {}, onVerifyCode: () => {}, onSubmit: () => {}, onRetry: () => {}, onCancel: () => {},
    }))
    expect(waiting.attrs).toContain('src=https://example.test/qr.png')
    expect(waiting.attrs).toContain('href=https://example.test/qr.png')
    expect(waiting.texts).toContain('im.bindQrLink')
    expect(waiting.classNames).toContain('dt-im-bind-layout dt-im-bind-layout-with-qr')
    expect(waiting.classNames).toContain('dt-im-bind-copy')

    // 平台给内容串：用服务端渲染好的 SVG（实机破图就是这条没走通）。
    const rendered = collectNode(components.ImBindPanel({
      bind: { channel: 'weixin', phase: 'waiting', url: 'https://weixin.qq.com/x/abc', qrSvg: 'data:image/svg+xml;base64,AAA' },
      qrFailedFor: '', verifyCode: '', busy: '', onQrFailed: () => {}, onVerifyCode: () => {}, onSubmit: () => {}, onRetry: () => {}, onCancel: () => {},
    }))
    expect(rendered.attrs).toContain('src=data:image/svg+xml;base64,AAA')
    expect(rendered.attrs).toContain('href=https://weixin.qq.com/x/abc')

    const failed = collectNode(components.ImBindPanel({
      bind: { channel: 'qq', phase: 'failed', reason: 'connector exploded' },
      qrFailedFor: '', verifyCode: '', busy: '', onQrFailed: () => {}, onVerifyCode: () => {}, onSubmit: () => {}, onRetry: () => {}, onCancel: () => {},
    }))
    expect(failed.attrs).toContain('data-im-bind-phase=failed')
    expect(failed.texts).toContain('im.bindFailed(reason=connector exploded)')
    expect(failed.texts).toContain('im.bindRetry')
  })

  it('renders log rows with the local clock and the level badge, and the empty state (render smoke)', () => {
    const components = createPanelRender({})
    const rows = collectNode(components.ImLogRows({
      entries: [
        { seq: 7, at: new Date(2026, 9, 31, 9, 5, 7).toISOString(), level: 'info', text: 'accepted an inbound message' },
        { seq: 8, at: new Date(2026, 9, 31, 9, 5, 9).toISOString(), level: 'warn', text: 'no reply was produced' },
        { seq: 9, at: new Date(2026, 9, 31, 9, 5, 11).toISOString(), level: 'error', text: 'sending the reply failed' },
        { seq: 10, at: new Date(2026, 9, 31, 9, 5, 12).toISOString(), level: 'debug', text: 'duplicate dropped' },
      ],
    }))
    expect(rows.attrs).toContain('data-im-log-count=4')
    expect(rows.attrs).toContain('data-im-log-level=warn')
    expect(rows.attrs).toContain('data-im-log-level=error')
    // 级别徽标：warn/error/info 借既有 state 色板，debug 没有对应状态色。
    expect(rows.attrs).toContain('data-tone=warning')
    expect(rows.attrs).toContain('data-tone=error')
    expect(rows.attrs).toContain('data-tone=info')
    expect(rows.attrs).not.toContain('data-tone=undefined')
    expect(rows.texts).toContain('09:05:07')
    expect(rows.texts).toContain('09:05:11')
    expect(rows.texts).toContain('warn')
    expect(rows.texts).toContain('sending the reply failed')
    expect(rows.types.filter((type) => type === 'div')).toHaveLength(5)

    // 默认 info + 空列表：只剩空态文案，级别切换与刷新/清空入口都在。
    const band = collectNode(components.ImLogBand({ disabled: false, onError: () => {} }))
    expect(band.texts).toContain('im.log.title')
    expect(band.texts).toContain('im.log.level')
    expect(band.texts).toContain('im.log.levelAll')
    expect(band.texts).toContain('im.log.empty')
    expect(band.texts).toContain('im.log.refresh')
    expect(band.texts).toContain('im.log.clear')
    expect(band.texts).toContain('im.log.entries(count=0)')
    expect(band.classNames).toContain('dt-im-log-head')
    expect(band.classNames).toContain('dt-im-log-title')
    expect(band.classNames).toContain('dt-im-log-count')
    // 空列表不渲染行容器，只有工具栏与空态。
    expect(band.types).not.toContain('ImLogRows')
    expect(band.types.filter((type) => type === 'button')).toHaveLength(5)
  })

  it('wires the Behavior tab to im/settings and the send-pacing projection', () => {
    expect(imSource).toContain("activeTab === 'behavior'")
    expect(imSource).toContain('view?.sendStatuses ?? []')
    expect(imSource).toContain("onSave: saveSettings")
    expect(imSource).toContain("onError: setError")
    expect(behaviorSource).toContain("t('im.behavior.interval')")
    expect(behaviorSource).toContain('weixinSendIntervalMs: parsed')
    expect(behaviorSource).toContain('weixinSendIntervalMs: null')
    expect(behaviorSource).toContain("'data-im-send-status'")
    expect(behaviorSource).toContain("'data-im-behavior': 'band'")
  })

  it('renders the interval form and the read-only send status rows (render smoke)', () => {
    const components = createPanelRender({})
    const behaviorTree = components.ImBehaviorBand({
      settings: { weixinSendIntervalMs: 2_500 },
      statuses: [
        { channel: 'weixin', accountId: 'wechat-a', allowedNow: true, queueDepth: 0 },
        {
          channel: 'weixin',
          accountId: 'wechat-b',
          allowedNow: false,
          nextSendAt: new Date(2026, 9, 31, 9, 5, 7).getTime(),
          throttleUntil: new Date(2026, 9, 31, 9, 10, 7).getTime(),
          queueDepth: 3,
        },
      ],
      busy: '',
      onSave: () => Promise.resolve(true),
      onError: () => {},
    })
    const behavior = collectNode(behaviorTree)
    expect(behavior.classNames).toContain('dt-im-behavior-workspace')
    expect(behavior.attrs).toContain('data-im-behavior=band')
    expect(behavior.attrs).toContain('data-im-send-status=weixin:wechat-a')
    expect(behavior.attrs).toContain('data-im-send-status=weixin:wechat-b')
    expect(behavior.texts).toContain('im.behavior.title')
    expect(behavior.texts).toContain('im.behavior.allowedNow')
    expect(behavior.texts).toContain('im.behavior.waiting')
    expect(behavior.texts).toContain('im.behavior.statusTitle')
    expect(behavior.texts.some((text) => text.includes('im.behavior.queueDepth(count=3)'))).toBe(true)
    expect(behavior.texts.some((text) => text.includes('im.behavior.nextSendAt(at='))).toBe(true)
    expect(behavior.texts.some((text) => text.includes('im.behavior.throttleUntil(at='))).toBe(true)
    expect(behavior.types).toContain('input')
    const buttons = findButtons(behaviorTree)
    expect(buttons.map((button) => button.label)).toEqual(['im.behavior.save', 'im.behavior.reset'])
    expect(buttons[1]?.props.disabled).toBe(false)

    // 没有在线账号：只说明事实，不编造状态行。
    const emptyTree = components.ImBehaviorBand({
      settings: { groupRequireMention: true },
      statuses: [],
      busy: '',
      onSave: () => Promise.resolve(true),
      onError: () => {},
    })
    const empty = collectNode(emptyTree)
    expect(empty.texts).toContain('im.behavior.statusEmpty')
    expect(empty.attrs).not.toContain('data-im-send-status=undefined:undefined')
    // 间隔清除后「恢复默认」不可点；设置未加载时显示加载态。
    expect(findButtons(emptyTree)[1]?.props.disabled).toBe(true)
    const loading = collectNode(components.ImBehaviorBand({
      settings: null, statuses: [], busy: '', onSave: () => Promise.resolve(true), onError: () => {},
    }))
    expect(loading.texts).toContain('nav.loading')
  })

  it('parses the interval draft and formats status times', () => {
    const panel = loadPanelPure()
    expect(panel.imSendIntervalValue({ weixinSendIntervalMs: 2_500 })).toBe(2_500)
    expect(panel.imSendIntervalValue({})).toBeNull()
    expect(panel.imSendIntervalValue(null)).toBeNull()
    const at = new Date(2026, 9, 31, 9, 5, 7).toISOString()
    expect(panel.imStatusTime(at)).toBe(new Date(at).toLocaleString())
    expect(panel.imStatusTime('not-a-date')).toBe('—')
  })

  it('labels self-owned private peers and lists hashed sender options', () => {
    const panel = loadPanelPure()
    const t = (key: string, params?: Record<string, unknown>): string => (
      params === undefined
        ? key
        : `${key}(${Object.entries(params).map(([name, value]) => `${name}=${String(value)}`).join(';')})`
    )
    const privatePeer = { scope: 'private', peerSelfId: 'snd-self000001' }
    expect(panel.imOwnerNameOf(privatePeer, null, t)).toBe('im.owner.none')
    expect(panel.imOwnerNameOf(privatePeer, { id: 'snd-self000001', name: '' }, t)).toBe('im.owner.selfName')
    expect(panel.imOwnerNameOf(privatePeer, { id: 'snd-other00001', name: '小红' }, t)).toBe('小红')
    expect(panel.imOwnerNameOf(privatePeer, { id: 'snd-other00001', name: '' }, t)).toBe('snd-other00001')

    // 私聊：自哈希重标「设为对端为主人」，重复 id 只出现一次。
    expect(panel.imOwnerOptionsOf(privatePeer, [
      { id: 'snd-self000001', name: '' },
      { id: 'snd-other00001', name: '小红' },
      { id: 'snd-other00001', name: '小红' },
    ], t)).toEqual([
      { id: 'snd-self000001', label: 'im.owner.setSelf' },
      { id: 'snd-other00001', label: '小红' },
    ])
    // 私聊没发过消息：自哈希仍是一个可选项。
    expect(panel.imOwnerOptionsOf(privatePeer, [], t)).toEqual([
      { id: 'snd-self000001', label: 'im.owner.setSelf' },
    ])
    // 群聊没有「对端」选项，只列最近发言人（昵称缺省回退哈希）。
    expect(panel.imOwnerOptionsOf({ scope: 'group' }, [
      { id: 'snd-member0001', name: '小明' },
      { id: 'snd-member0002', name: '' },
    ], t)).toEqual([
      { id: 'snd-member0001', label: '小明' },
      { id: 'snd-member0002', label: 'snd-member0002' },
    ])
  })

  it('separates routing facts, owner controls, and access settings (render smoke)', () => {
    const components = createPanelRender({})
    const peerKey = 'qq:1024:private:synthetic-peer-with-a-deliberately-long-account-identifier'
    const row = components.ImPeerRow({
      peer: { key: peerKey, sessionId: 'session-a', scope: 'private', boundBy: 'manual', createdAt: '2026-10-30T10:00:00.000Z', live: true },
      shared: false,
      owner: null,
      senders: [],
      currentSession: 'session-current',
      sessionLabel: () => 'Alice',
      disabled: false,
      ownerDisabled: false,
      onRebind: () => {},
      onUnbind: () => {},
      onSetOwner: () => {},
    }) as RenderNode
    const regions = findNodes(row, 'div')
    const ownerRegion = regions.find((node) => node.props.className === 'dt-im-peer-owner')
    expect(ownerRegion).toBeDefined()
    expect(collectNode(ownerRegion).texts).toContain('im.owner.label(name=im.owner.none)')
    expect(collectNode(ownerRegion).types).toContain('ImOwnerControls')
    const mainRegion = regions.find((node) => node.props.className === 'dt-im-peer-main')
    expect(collectNode(mainRegion).texts).toContain(peerKey)
    expect(collectNode(mainRegion).texts).not.toContain('im.owner.label(name=im.owner.none)')

    const peers = collectNode(components.ImPeersBand({
      peers: [], pendingPeers: [], owners: {}, senders: {}, sharedSessions: new Set(), currentSession: 'session-current', sessionLabel: () => '', busy: '',
      onRebind: () => {}, onBindPending: () => {}, onUnbind: () => {}, onSetOwner: () => {},
    }))
    expect(peers.classNames).toContain('dt-settings-band dt-im-bindings')
    // 未放行的群在待绑定区标明「绑定会加入白名单」：面板不能让用户以为
    // 绑定后仍需手动填群 id。
    const pendingGroup = collectNode(components.ImPeersBand({
      peers: [],
      pendingPeers: [{
        key: 'qq:1024:group:group-openid',
        alias: 'peer-abcdef0123',
        channel: 'qq',
        accountId: '1024',
        scope: 'group',
        peerId: 'group-openid',
        lastAt: '2026-11-25T00:00:00.000Z',
        senderName: '小明',
        accessAllowed: false,
      }],
      owners: {}, senders: {}, sharedSessions: new Set(), currentSession: 'session-current', sessionLabel: () => '', busy: '',
      onRebind: () => {}, onBindPending: () => {}, onUnbind: () => {}, onSetOwner: () => {},
    }))
    expect(pendingGroup.texts.join('\n')).toContain('im.scope.group')
    expect(pendingGroup.texts).toContain('im.pending.blocked')
    expect(pendingGroup.texts).toContain('im.pending.bind')
    const settings = collectNode(components.ImSettingsBand({
      settings: { groupRequireMention: true, privateAllow: [], groupAllow: [] },
      allowDraft: { private: null, group: null }, busy: '', onPatch: () => {}, onAllowDraft: () => {}, onAllowCommit: () => {},
    }))
    expect(settings.classNames).toContain('dt-settings-band dt-im-access')
  })

  it('renders the shared-session badge and the access form (render smoke)', () => {
    const components = createPanelRender({})
    const row = collectNode(components.ImPeerRow({
      peer: { key: 'qq:1024:private:u1', sessionId: 'session-a', scope: 'private', boundBy: 'manual', createdAt: '2026-10-30T10:00:00.000Z', live: false },
      shared: true,
      owner: null,
      senders: [],
      currentSession: 'session-current',
      sessionLabel: () => 'Alice · ten',
      disabled: false,
      ownerDisabled: false,
      onRebind: () => {},
      onUnbind: () => {},
      onSetOwner: () => {},
    }))
    expect(row.attrs).toContain('data-im-peer=qq:1024:private:u1')
    expect(row.texts).toContain('qq:1024:private:u1')
    expect(row.texts).toContain('im.scope.private')
    expect(row.texts).toContain('im.peers.shared')
    expect(row.texts).toContain('im.peers.session(session=Alice · ten)')
    expect(row.texts).toContain('im.peers.closed')
    expect(row.texts).toContain('im.peers.rebindCurrent')
    expect(row.texts).toContain('im.owner.label(name=im.owner.none)')
    expect(row.types).toContain('ImOwnerControls')
    expect(row.classNames).toContain('dt-im-peer-main')

    const settings = collectNode(components.ImSettingsBand({
      settings: { groupRequireMention: true, privateAllow: ['u1'], groupAllow: [] },
      allowDraft: { private: null, group: null },
      busy: '',
      onPatch: () => {},
      onAllowDraft: () => {},
      onAllowCommit: () => {},
    }))
    expect(settings.texts).toContain('im.settings.groupRequireMention')
    expect(settings.texts).toContain('im.settings.privateAllow')
    expect(settings.texts).toContain('im.settings.groupAllow')
    expect(settings.types.filter((type) => type === 'textarea')).toHaveLength(2)
    expect(settings.classNames).toContain('dt-im-mention')
    // 自动绑定模式字段已删除。
    expect(settings.texts).not.toContain('im.settings.bindingMode')
  })

  it('renders the owner row and picker, and submits hashes or null (render smoke)', () => {
    const components = createPanelRender({})
    const picked: Array<[string, string | null]> = []
    const privatePeer = {
      key: 'qq:1024:private:u1', sessionId: 'session-a', scope: 'private', boundBy: 'manual',
      createdAt: '2026-10-30T10:00:00.000Z', peerSelfId: 'snd-self000001',
    }
    const onSetOwner = (peer: { key: string }, senderId: string | null): void => { picked.push([peer.key, senderId]) }
    const privateRow = components.ImPeerRow({
      peer: privatePeer,
      shared: false,
      owner: { id: 'snd-self000001', name: '' },
      senders: [
        { id: 'snd-self000001', name: '', lastAt: 1_700_000_000_000 },
        { id: 'snd-other00001', name: '小红', lastAt: 1_700_000_001_000 },
      ],
      currentSession: 'session-current',
      sessionLabel: () => 'Alice',
      disabled: false,
      ownerDisabled: false,
      onRebind: () => {},
      onUnbind: () => {},
      onSetOwner,
    })
    // 绑定行给出「主人：<name>」；私聊自哈希显示「对端」标签。
    expect(collectNode(privateRow).texts).toContain('im.owner.label(name=im.owner.selfName)')

    const privateControls = components.ImOwnerControls({
      peer: privatePeer,
      owner: { id: 'snd-self000001', name: '' },
      senders: [
        { id: 'snd-self000001', name: '', lastAt: 1_700_000_000_000 },
        { id: 'snd-other00001', name: '小红', lastAt: 1_700_000_001_000 },
      ],
      disabled: false,
      onSetOwner,
    })
    const privateView = collectNode(privateControls)
    expect(privateView.texts).toContain('im.owner.clear')
    expect(privateView.texts).toContain('im.owner.pick')
    expect(privateView.texts).toContain('im.owner.setSelf')
    expect(privateView.texts).toContain('小红')
    // 选择器选项只来自哈希：原始 peer id 不出现。
    const optionTexts = findNodes(privateControls, 'option').map((node) => node.children.join('')).join('\n')
    expect(optionTexts).not.toContain('u1')
    const select = findNodes(privateControls, 'select').find((node) => node.props['aria-label'] === 'im.owner.pick')
    expect(select).toBeDefined()
    ;(select?.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: 'snd-other00001' } })
    expect(picked).toEqual([['qq:1024:private:u1', 'snd-other00001']])
    const clear = findButtons(privateControls).find((button) => button.label === 'im.owner.clear')
    expect(clear).toBeDefined()
    ;(clear?.props.onClick as () => void)()
    expect(picked).toEqual([
      ['qq:1024:private:u1', 'snd-other00001'],
      ['qq:1024:private:u1', null],
    ])

    // 群聊：没有「对端」选项，只有最近发言人；主人显示昵称。
    const groupPeer = { ...privatePeer, key: 'qq:1024:group:g1', scope: 'group', peerSelfId: undefined }
    const groupRow = components.ImPeerRow({
      peer: groupPeer,
      shared: false,
      owner: { id: 'snd-member0001', name: '小明' },
      senders: [{ id: 'snd-member0001', name: '小明', lastAt: 1_700_000_000_000 }],
      currentSession: 'session-current',
      sessionLabel: () => 'Alice',
      disabled: false,
      ownerDisabled: false,
      onRebind: () => {},
      onUnbind: () => {},
      onSetOwner: () => {},
    })
    expect(collectNode(groupRow).texts).toContain('im.owner.label(name=小明)')
    const groupView = collectNode(components.ImOwnerControls({
      peer: groupPeer,
      owner: null,
      senders: [{ id: 'snd-member0001', name: '小明', lastAt: 1_700_000_000_000 }],
      disabled: false,
      onSetOwner: () => {},
    }))
    expect(groupView.texts).not.toContain('im.owner.setSelf')
    expect(groupView.texts).not.toContain('im.owner.clear')
  })

  it('wires the account-wide owner route and keeps WeChat out of owner UI', () => {
    expect(imSource).toContain("'im/owner/global'")
    expect(imSource).toContain('const accountOwners = view?.accountOwners ?? {}')
    expect(imSource).toContain('const accountSenders = view?.accountSenders ?? {}')
    expect(imSource).toContain('onSetAccountOwner: setAccountOwner')
    expect(behaviorSource).toContain('function ImAccountOwnerBand(')
    expect(behaviorSource).toContain("'data-im-global-owner': 'band'")
    expect(behaviorSource).toContain("filter((account) => account.channel !== 'weixin')")
    expect(behaviorSource).toContain("t('im.commands.list')")
    expect(peersSource).toContain("imPeerParts(peer.key)?.channel !== 'weixin'")
  })

  it('renders the account-wide owner picker and the command help (render smoke)', () => {
    const components = createPanelRender({})
    const picked: Array<[string, string | null]> = []
    const band = components.ImAccountOwnerBand({
      accounts: [
        { channel: 'qq', accountId: '9999', label: 'QQ 机器人' },
        { channel: 'onebot', accountId: '10001' },
        { channel: 'weixin', accountId: 'wx-bot' },
      ],
      accountOwners: { 'onebot:10001': { id: 'snd-owner0001', name: '管理员' } },
      accountSenders: {
        'onebot:10001': [
          { id: 'snd-owner0001', name: '管理员' },
          { id: 'snd-member0001', name: '' },
        ],
      },
      busy: '',
      onSetOwner: (key: string, value: string | null) => { picked.push([key, value]) },
    })
    const view = collectNode(band)
    expect(view.attrs).toContain('data-im-global-owner=band')
    expect(view.attrs).toContain('data-im-global-owner=qq:9999')
    expect(view.attrs).toContain('data-im-global-owner=onebot:10001')
    // 微信账号不出现（既不渲染行，也不暴露账号 id）。
    expect(view.attrs).not.toContain('data-im-global-owner=weixin:wx-bot')
    expect(view.texts.join('\n')).not.toContain('wx-bot')
    expect(view.texts).toContain('im.owner.globalTitle')
    expect(view.texts).toContain('im.owner.globalHint')
    expect(view.texts).toContain('管理员')
    expect(view.texts).toContain('im.commands.title')
    expect(view.texts).toContain('im.commands.list')

    const select = findNodes(band, 'select').find((node) => node.props['aria-label'] === 'im.owner.globalPick')
    expect(select).toBeDefined()
    ;(select?.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: 'snd-member0001' } })
    expect(picked).toEqual([['onebot:10001', 'snd-member0001']])
    const clear = findButtons(band).find((button) => button.label === 'im.owner.globalClear')
    expect(clear).toBeDefined()
    ;(clear?.props.onClick as () => void)()
    expect(picked).toEqual([
      ['onebot:10001', 'snd-member0001'],
      ['onebot:10001', null],
    ])

    // 没有 QQ / OneBot 账号：只说明事实，不渲染任何选择器。
    const emptyBand = components.ImAccountOwnerBand({
      accounts: [{ channel: 'weixin', accountId: 'wx-bot' }],
      accountOwners: {},
      accountSenders: {},
      busy: '',
      onSetOwner: () => {},
    })
    const empty = collectNode(emptyBand)
    expect(empty.texts).toContain('im.owner.globalEmpty')
    expect(findNodes(emptyBand, 'select')).toHaveLength(0)
  })

  it('hides per-peer owner controls for WeChat rows (render smoke)', () => {
    const components = createPanelRender({})
    const peer = {
      key: 'weixin:wx-bot:private:u1',
      sessionId: 'session-wx',
      scope: 'private',
      boundBy: 'manual',
      createdAt: '2026-11-01T00:00:00.000Z',
      peerSelfId: 'snd-self000001',
    }
    const row = {
      peer,
      shared: false,
      owner: { id: 'snd-self000001', name: '' },
      senders: [{ id: 'snd-self000001', name: '', lastAt: 1_700_000_000_000 }],
      currentSession: 'session-current',
      sessionLabel: () => 'wx',
      disabled: false,
      ownerDisabled: false,
      onRebind: () => {},
      onUnbind: () => {},
      onSetOwner: () => {},
    }
    const weixin = collectNode(components.ImPeerRow(row))
    expect(weixin.types).not.toContain('ImOwnerControls')
    expect(weixin.texts.some((text) => text.startsWith('im.owner.label'))).toBe(false)
    expect(weixin.classNames).toContain('dt-im-peer dt-im-peer-ownerless')
    expect(stylesSource).toContain('.dt-im-peer.dt-im-peer-ownerless{grid-template-columns:minmax(0,1fr) auto}')

    const qq = collectNode(components.ImPeerRow({
      ...row,
      peer: { ...peer, key: 'qq:1024:private:u1' },
    }))
    expect(qq.types).toContain('ImOwnerControls')
    expect(qq.texts).toContain('im.owner.label(name=im.owner.selfName)')
    expect(qq.classNames).not.toContain('dt-im-peer dt-im-peer-ownerless')
  })

  it('marker does not match near-miss samples (negative sample)', () => {
    expect("{ id: 'imX',".includes("{ id: 'im',")).toBe(false)
    expect('const IM_BIND_POLL_MSX = 1500'.includes('const IM_BIND_POLL_MS = 1500')).toBe(false)
    expect('const IM_LOG_POLL_MSX = 3000'.includes('const IM_LOG_POLL_MS = 3000')).toBe(false)
    expect("'panel.section.imX':".includes("'panel.section.im':")).toBe(false)
    expect('90'.includes('1500')).toBe(false)
    expect('.dt-im-light-errorX{background'.includes('.dt-im-light-error{background')).toBe(false)
    expect('.dt-im-log-listX{display'.includes('.dt-im-log-list{display')).toBe(false)
  })
})
