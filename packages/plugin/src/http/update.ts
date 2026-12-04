import { tavernUpdate } from '../runtime.js'
import { updateChangelog } from '../update/service.js'
import type { PluginContext } from '../host-contract.js'
import { readJson, sendJson, sendRouteNotFound, type HttpRequest, type HttpResponse } from './io.js'

/**
 * `/api/dsh-soulmojito/update` 路由族：
 * - `GET  update`         → 缓存快照，永不打网络。强制检查是带副作用的外部请求，
 *   不能挂在可被跨站 img/导航触发的 GET 上；带了 `?refresh` 的旧客户端仍得 200，
 *   但只拿到缓存与 `refreshIgnored` 提示（不报错，避免旧面板弹错）；
 * - `POST update/check`   → 强制检查远端；
 * - `POST update/install` → 开始安装。默认等安装结束再回；`{ wait: false }`
 *   立刻返回，客户端轮询 `GET update` 读进度（安装本身跑在本进程里，不会因
 *   浏览器断开而中断）。
 */
export async function handleUpdateApi(
  ctx: PluginContext,
  req: HttpRequest,
  res: HttpResponse,
  url: URL,
  route: string,
  method: string,
): Promise<void> {
  const service = tavernUpdate(ctx)
  if (method === 'GET' && route === 'update') {
    // A `refresh` request is never honoured from a GET (any page could drive an
    // outbound check through an <img>). It answers 200 with the cached snapshot
    // plus an explicit hint, so a panel build that predates the split degrades
    // to "shows the last known state" instead of surfacing an error.
    const snapshot = service.snapshot()
    const ignored = url.searchParams.has('refresh')
    return sendJson(res, 200, {
      ok: true,
      update: snapshot,
      changelog: updateChangelog(snapshot),
      ...(ignored ? { refreshIgnored: true, refreshHint: 'use POST update/check to force a check' } : {}),
    })
  }
  if (method === 'POST' && route === 'update/check') {
    const snapshot = await service.check({ force: true })
    return sendJson(res, 200, { ok: true, update: snapshot, changelog: updateChangelog(snapshot) })
  }
  if (method === 'POST' && route === 'update/install') {
    const body = await readJson(req).catch(() => ({}) as Record<string, unknown>)
    const force = body.force === true
    if (body.wait === false) {
      void service.install({ force }).catch(() => {})
      const snapshot = service.snapshot()
      return sendJson(res, 200, { ok: true, started: true, update: snapshot, changelog: updateChangelog(snapshot) })
    }
    const snapshot = await service.install({ force })
    return sendJson(res, 200, { ok: true, update: snapshot, changelog: updateChangelog(snapshot) })
  }
  return sendRouteNotFound(res, method, route)
}
