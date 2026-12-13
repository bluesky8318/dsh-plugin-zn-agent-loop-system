/**
 * 把 DSH 的服务包成 HostFaces。整个插件只有这一个文件直接碰宿主的
 * agents / agentPresets / subagents。
 *
 * 这几项的接口是从安装包里的源码和类型声明读出来的，没在运行中的宿主里验证过，
 * 所以每一处都把失败说成人话，出问题时在大盘上看得见。
 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm/brand'
import { SessionId } from '@deepseek-ai/dsh-session'
import { assertObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import type { ChildHandle, ChildResult, HostFaces, SessionEventLike } from './exec/runner.ts'
import type { PresetDefinition } from './exec/presets.ts'

/** 宿主里根 Agent 的形状：只需要能当子代理的父级，以及能被放掉。 */
interface RootHandle {
  readonly parent: unknown
  dispose(): Promise<void>
}

interface PresetRow {
  readonly id?: string
  readonly name: string
  readonly disabled?: boolean
  readonly config?: unknown
}

/**
 * 宿主服务的结构化类型。安装包没有给 agentPresets 发类型声明，
 * agents / subagents 的完整类型又带着宿主内部的泛型，照参考插件的做法只声明用到的形状。
 */
export interface HostServices {
  /** 会话的工作目录。 */
  readonly workingDirectory?: { get(session: unknown): string | undefined }
  readonly agents?: {
    create(options: { sessionId: ReturnType<typeof SessionId>; meta?: { cwd?: string } }): Promise<{ agent: unknown; dispose(): Promise<void> }>
  }
  readonly agentPresets?: {
    register(definition: { id: string; name?: string; description?: string; plugins: PresetRow[] }): Promise<() => Promise<void>>
    list(): Promise<{ id: string; broken?: string }[]>
  }
  readonly subagents?: {
    startActivation(spec: Record<string, unknown>): Promise<{ childId: string; result: Promise<unknown>; dispose(): Promise<void> }>
  }
  on(event: 'session/event', handler: (session: { id: string }, event: SessionEventLike) => void): () => void
}

const missing = (service: string): Error => new Error(`宿主里没有 ${service} 服务：需要 DSH 0.2.2 或更新的版本，并且启用了子代理相关的内置插件`)

export function hostFacesFrom(host: HostServices, options: { provider: string }): HostFaces {
  return {
    async createRoot(cwd: string): Promise<RootHandle> {
      if (host.agents === undefined) throw missing('agents')
      const handle = await host.agents.create({ sessionId: SessionId(randomUUID()), meta: { cwd } })
      return { parent: handle.agent, dispose: () => handle.dispose() }
    },

    async registerPreset(definition: PresetDefinition): Promise<void> {
      if (host.agentPresets === undefined) throw missing('agentPresets')
      await host.agentPresets.register({
        id: definition.id,
        ...(definition.name === undefined ? {} : { name: definition.name }),
        ...(definition.description === undefined ? {} : { description: definition.description }),
        plugins: definition.plugins.map((row) => ({
          ...(row.id === undefined ? {} : { id: row.id }),
          name: row.name,
          ...(row.disabled === undefined ? {} : { disabled: row.disabled }),
          ...(row.config === undefined ? {} : { config: row.config }),
        })),
      })
    },

    async startChild(input): Promise<ChildHandle> {
      if (host.subagents === undefined) throw missing('subagents')
      if (input.outputSchema !== undefined) assertObjectJsonSchema(input.outputSchema)
      try {
        const activation = await host.subagents.startActivation({
          provider: options.provider,
          label: input.label,
          childId: SessionId(input.childId),
          parent: input.parent,
          cwd: input.cwd,
          agentPreset: input.presetId,
          prompt: [{ type: 'text', text: input.prompt }],
          ...(input.outputSchema === undefined ? {} : { outputSchema: input.outputSchema }),
          ...(input.reasoningEffort === undefined ? {} : { agentOptions: { reasoningEffort: ReasoningEffortId(input.reasoningEffort) } }),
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

/** 插件入口拿到的宿主上下文，只按这里用得到的服务来读。 */
export type HostContext = Context & HostServices
