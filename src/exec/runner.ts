/**
 * 专家执行者：把一道工序交给一位专家（子代理），拿回结构化产出。
 *
 * 这里只认 HostFaces 这几个口；真正连到 DSH 的那一层在 ../host-faces.ts。
 * 启动通道要是走不通，换的是那一层，这一层不动。
 */
import { randomUUID } from 'node:crypto'
import type { JsonSchema } from '../loop/json-schema.ts'
import type { StepOutcome, WorkspacePort } from '../loop/ports.ts'
import type { PresetDefinition } from './presets.ts'

export interface ExpertTask {
  /** 给人看的短标签。 */
  readonly label: string
  readonly presetId: string
  readonly cwd: string
  readonly prompt: string
  readonly outputSchema?: JsonSchema
  readonly reasoningEffort?: string
  readonly signal: AbortSignal
  /** 加工中的实时汇报。 */
  readonly onActivity: (text: string) => void
  /** 对话记录落到这个文件（尽力而为，写不进去不影响工序）。 */
  readonly transcriptFile?: string
}

export interface ChildResult {
  readonly output: readonly { readonly type: string; readonly text?: string }[]
  readonly structured?: unknown
  readonly diagnostic?: string
  readonly stopReason: string
}

/** 宿主事件的形状：只认 type 和 data，其余字段不关心。 */
export interface SessionEventLike {
  readonly type: string
  readonly data?: unknown
}

export interface ChildHandle {
  readonly childId: string
  readonly result: Promise<ChildResult>
  /** 放掉这个子代理；结果已经拿到之后调用。 */
  dispose(): Promise<void>
}

export interface HostFaces {
  /** 起一个空会话的根 Agent，当专家的父级。同一个工作目录共用一个。 */
  createRoot(cwd: string): Promise<{ readonly parent: unknown; dispose(): Promise<void> }>
  /** 把一位专家的装配注册进宿主。 */
  registerPreset(definition: PresetDefinition): Promise<void>
  /** 起一个子代理。 */
  startChild(input: {
    readonly parent: unknown
    readonly cwd: string
    readonly presetId: string
    readonly label: string
    readonly prompt: string
    readonly outputSchema?: JsonSchema
    readonly reasoningEffort?: string
    readonly signal: AbortSignal
    /** 调用方预留的子会话 id：这样子代理一起来之前就能开始听它的事件。 */
    readonly childId: string
  }): Promise<ChildHandle>
  /** 监听所有会话的事件，返回取消监听的函数。 */
  onSessionEvent(handler: (sessionId: string, event: SessionEventLike) => void): () => void
}

export interface ExpertRunner {
  run(task: ExpertTask): Promise<StepOutcome>
}

export interface RunnerOptions {
  readonly workspace: WorkspacePort
  readonly log?: (message: string) => void
  readonly now?: () => number
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

const head = (text: string, max: number): string => {
  const flat = text.replaceAll(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

function textOf(content: unknown): string {
  return (Array.isArray(content) ? content : [])
    .map((block) => asRecord(block))
    .filter((block) => block?.type === 'text')
    .map((block) => String(block?.text ?? ''))
    .join('\n')
}

/** 工具调用的参数只挑要紧的一个字段给人看。 */
export function summarizeArgs(raw: unknown): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(String(raw))
  } catch {
    parsed = undefined
  }
  const record = asRecord(parsed)
  if (record === undefined) return head(String(raw ?? ''), 80)
  for (const key of ['path', 'command', 'pattern', 'query', 'file_path', 'prompt']) {
    if (typeof record[key] === 'string') return head(record[key] as string, 100)
  }
  return head(JSON.stringify(record), 80)
}

/** 一条会话事件变成大盘上的一行字；不值得给人看的返回 undefined。 */
export function activityOf(event: SessionEventLike): string | undefined {
  const data = asRecord(event.data)
  switch (event.type) {
    case 'step/start':
      return `思考中（第 ${String(data?.step ?? '?')} 步）`
    case 'assistant/message': {
      const text = textOf(asRecord(data?.message)?.content)
      return text === '' ? undefined : `回复：${head(text, 120)}`
    }
    case 'tool/call':
      return `调用 ${String(data?.name)}：${summarizeArgs(data?.arguments)}`
    default:
      return undefined
  }
}

const STOP_WORDS: Readonly<Record<string, string>> = {
  aborted: '专家被中止',
  'max-tokens': '专家把输出长度用完了，还没交出结果',
  refusal: '专家拒绝了这道工序',
  error: '专家没有跑起来',
}

export class DshExpertRunner implements ExpertRunner {
  private readonly roots = new Map<string, Promise<{ readonly parent: unknown; dispose(): Promise<void> }>>()

  constructor(
    private readonly host: HostFaces,
    private readonly options: RunnerOptions,
  ) {}

  /** 把专家的装配注册进宿主。 */
  async register(definitions: readonly PresetDefinition[]): Promise<void> {
    for (const definition of definitions) await this.host.registerPreset(definition)
  }

  /** 插件卸载时调用：放掉当父级的根会话。 */
  async dispose(): Promise<void> {
    const roots = [...this.roots.values()]
    this.roots.clear()
    await Promise.allSettled(roots.map(async (root) => (await root.catch(() => undefined))?.dispose()))
  }

  private rootFor(cwd: string): Promise<{ readonly parent: unknown; dispose(): Promise<void> }> {
    let root = this.roots.get(cwd)
    if (root === undefined) {
      root = this.host.createRoot(cwd)
      root.catch(() => this.roots.delete(cwd))
      this.roots.set(cwd, root)
    }
    return root
  }

  async run(task: ExpertTask): Promise<StepOutcome> {
    const clock = this.options.now ?? Date.now
    const log = this.options.log ?? ((): void => undefined)
    const logLines: string[] = []
    const stamp = (): string => new Date(clock()).toISOString().slice(11, 19)
    const childId = randomUUID()
    // 对话记录比大盘上的一行字记得多：工具出错也记
    const offEvent = this.host.onSessionEvent((sessionId, event) => {
      if (sessionId !== childId) return
      const activity = activityOf(event)
      if (activity !== undefined) {
        logLines.push(`- ${stamp()} ${activity}`)
        task.onActivity(activity)
      }
      if (event.type === 'tool/result' && asRecord(event.data)?.error !== undefined) {
        logLines.push(`- ${stamp()} 工具出错：${head(JSON.stringify(asRecord(event.data)?.error), 160)}`)
      }
    })

    let text = ''
    try {
      const child = await this.host.startChild({
        parent: (await this.rootFor(task.cwd)).parent,
        cwd: task.cwd,
        presetId: task.presetId,
        label: task.label,
        prompt: task.prompt,
        signal: task.signal,
        childId,
        ...(task.outputSchema === undefined ? {} : { outputSchema: task.outputSchema }),
        ...(task.reasoningEffort === undefined ? {} : { reasoningEffort: task.reasoningEffort }),
      })
      let result: ChildResult
      try {
        result = await child.result
      } finally {
        await child.dispose().catch(() => undefined)
      }
      text = textOf(result.output)
      const detail = { ...(text === '' ? {} : { text }), sessionId: childId }
      if (result.stopReason !== 'completed') {
        return { ok: false, error: `${STOP_WORDS[result.stopReason] ?? `专家异常结束（${result.stopReason}）`}${result.diagnostic === undefined ? '' : `：${result.diagnostic}`}`, ...detail }
      }
      if (result.structured === undefined) return { ok: false, error: '专家没有按契约交回结构化产出', ...detail }
      return { ok: true, output: result.structured, ...detail }
    } finally {
      offEvent()
      if (task.transcriptFile !== undefined) {
        const lines = [`# ${task.label}`, '', `- 子会话：${childId}`, '', '## 任务', '', task.prompt, '', '## 过程', '', ...(logLines.length === 0 ? ['（没有记录到过程）'] : logLines)]
        await this.options.workspace.writeFile(task.transcriptFile, `${lines.join('\n')}\n`).catch((error: unknown) => log(`对话记录没写进去：${error instanceof Error ? error.message : String(error)}`))
      }
    }
  }
}
