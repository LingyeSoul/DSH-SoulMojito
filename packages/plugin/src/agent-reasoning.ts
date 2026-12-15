/**
 * 无工具推理组合（DSH 0.2.1+ 的 spawn 子代理隔离面）。
 *
 * 0.2.0 宿主用 per-spawn `toolFilter` 清空子代理工具；0.2.1 的
 * `startActivation` 公开请求删除了该字段，官方替代是「独立 agent preset
 * 统一设置角色和工具」。本模块只做一件事：在 preset 挂载域用
 * `restrict({ allow: [] })` 拒绝全部继承工具，使 `agent-reasoning` 组合下的
 * 子代理在模型可见面与执行面都没有工具。
 *
 * `allow: []` 是空允许集：它与工具注册先后无关，之后新增的全局工具也会被
 * 同一张 mask 挡住，因此不再需要 `schemas()` 枚举 + `tools/change` 去抖重扫
 * （DSH 0.3.0 已移除 `schemas()`）。disposer 挂在 ctx.effect 上，宿主卸载时
 * 自动摘除 mask。
 */

export const name = 'dsh-soulmojito/reasoning'

export const inject = ['tools']

export interface ReasoningContextLike {
  tools?: {
    restrict?: (filter: { allow: string[] }) => unknown
  }
  effect?: (factory: () => unknown, label?: string) => unknown
  logger?: { warn?: (message: string) => void }
}

export function apply(ctx: ReasoningContextLike): void {
  const tools = ctx.tools
  if (typeof tools?.restrict !== 'function') return

  const restrictAll = (): unknown => {
    try {
      return tools.restrict?.({ allow: [] })
    } catch (error) {
      // Registry refusal is a configuration error (host tool-name drift); keep
      // the failure visible instead of silently degrading the no-tools preset.
      ctx.logger?.warn?.(`dsh-soulmojito/reasoning: tools.restrict({ allow: [] }) failed: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  }

  if (typeof ctx.effect === 'function') ctx.effect(restrictAll, 'dsh-soulmojito:reasoning-no-tools')
  else restrictAll()
}
