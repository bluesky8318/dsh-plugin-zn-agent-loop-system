/**
 * 把 DSH 的服务包成 HostFaces。整个插件只有这一个文件直接碰宿主的
 * agents / agentPresets / subagents。
 *
 * 类型直接取自宿主包自己的声明（开发依赖的版本就是对着实测过的 DSH 版本装的）：
 * 宿主的接口变了，`pnpm typecheck` 会报出来，不用等到装进 DSH 才发现。
 * 运行时只从宿主包导入两个东西：SessionId 和 assertObjectJsonSchema，其余都只是类型。
 * 每一处失败都说成人话，出问题时在大盘上看得见。
 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentOptions, ModelSelection } from '@deepseek-ai/dsh-agent'
import type { PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm/types'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subagent'
import { assertObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-tools'
import type { ChildHandle, ChildResult, HostFaces, SessionEventLike } from './exec/runner.ts'

export type { PresetDefinition }

/** hostFacesFrom 用到的宿主能力，取自宿主的真实声明。写成可选，是为了测试可以只给用到的那几个。 */
export interface HostServices {
  readonly agents?: Pick<Context['agents'], 'create'>
  readonly agentPresets?: Pick<Context['agentPresets'], 'register' | 'list'>
  readonly subagents?: Pick<Context['subagents'], 'startActivation'>
  /** 监听所有会话的事件。 */
  on(event: 'session/event', handler: (session: { readonly id: string }, event: SessionEventLike) => void): () => void
}

/** 宿主里根 Agent 的形状：只需要能当子代理的父级，以及能被放掉。 */
export interface RootHandle {
  readonly parent: Agent
  dispose(): Promise<void>
}

export interface HostFaceOptions {
  /** 拉起专家用的子代理后端。 */
  readonly provider: string
  /** 专家用的模型（提供方和模型 id）。两项都填了才生效，否则用 DSH 的默认模型。 */
  readonly model?: { readonly provider: string; readonly model: string }
  /**
   * 取 DSH 的默认模型，新建会话时宿主自己用的就是它。这是一项可选服务：
   * 没写进 inject，所以不能直接读，由入口用 ctx.get 去取；宿主里没有这项服务时返回 undefined。
   */
  readonly defaultModel?: () => ModelSelection | undefined
}

const missing = (service: string): Error => new Error(`宿主里没有 ${service} 服务：需要启用了子代理相关内置插件的 DSH`)

/**
 * 根会话的模型。根会话自己不干活，但子代理的模型是从它身上解析出来的：
 * 宿主启动子代理时要求解析出提供方和模型，解析不出来直接拒绝（MODEL_UNAVAILABLE）。
 * 所以创建根会话时就得带上，和宿主新建会话时的做法一致。
 */
export function rootModelOptions(options: HostFaceOptions): AgentOptions {
  const pinned = options.model
  if (pinned !== undefined && pinned.provider.trim() !== '' && pinned.model.trim() !== '') return { provider: pinned.provider, model: pinned.model }
  const selection = options.defaultModel?.()
  if (selection === undefined || selection.provider === '' || selection.model === '') {
    throw new Error('不知道给专家用哪个模型：DSH 还没有设置默认模型。到 DSH 的设置里选一个默认模型，或者在插件的设置里填上 modelProvider 和 model')
  }
  return { ...selection }
}

export function hostFacesFrom(host: HostServices, options: HostFaceOptions): HostFaces {
  return {
    async createRoot(cwd: string): Promise<RootHandle> {
      if (host.agents === undefined) throw missing('agents')
      const handle = await host.agents.create({
        sessionId: SessionId(randomUUID()),
        meta: { cwd },
        agentOptions: rootModelOptions(options),
      })
      return { parent: handle.agent, dispose: () => handle.dispose() }
    },

    async registerPreset(definition: PresetDefinition): Promise<void> {
      if (host.agentPresets === undefined) throw missing('agentPresets')
      await host.agentPresets.register(definition)
    },

    async startChild(input): Promise<ChildHandle> {
      if (host.subagents === undefined) throw missing('subagents')
      if (input.outputSchema !== undefined) assertObjectJsonSchema(input.outputSchema)
      try {
        const activation = await host.subagents.startActivation({
          provider: options.provider,
          label: input.label,
          childId: SessionId(input.childId),
          parent: input.parent as Agent,
          cwd: input.cwd,
          agentPreset: input.presetId,
          prompt: [{ type: 'text', text: input.prompt }],
          ...(input.outputSchema === undefined ? {} : { outputSchema: input.outputSchema }),
          ...(input.reasoningEffort === undefined ? {} : { agentOptions: { reasoningEffort: input.reasoningEffort as ReasoningEffortId } }),
          signal: input.signal,
          // 结果只交回给调用方，不发到父会话里
          delivery: 'caller',
        })
        return { childId: String(activation.childId), result: activation.result as Promise<ChildResult>, dispose: () => activation.dispose() }
      } catch (error) {
        throw new Error(`拉不起子代理（${input.label}）：${error instanceof Error ? error.message : String(error)}`)
      }
    },

    onSessionEvent(handler): () => void {
      return host.on('session/event', (session, event) => handler(String(session.id), event))
    },
  }
}
