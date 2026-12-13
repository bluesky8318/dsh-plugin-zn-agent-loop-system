/**
 * 引擎依赖的几个口：运行状态的存取、工作区的读写、工序的执行。
 * 引擎本身只认这些接口，不碰 DSH，也不直接碰文件系统。
 */
import type { LoopRun } from '../shared/types.ts'
import type { DomainBundle, LoopDef, WorkStepDef } from './index.ts'

/** 流水线上发生的一件事：追加到运行目录的 events.jsonl，并推给大盘。 */
export interface LoopEvent {
  readonly at: number
  readonly type: string
  readonly runId: string
  readonly stepId?: string
  readonly detail?: string
}

export interface RunStore {
  list(): Promise<LoopRun[]>
  load(runId: string): Promise<LoopRun | undefined>
  save(run: LoopRun): Promise<void>
  append(event: LoopEvent): Promise<void>
  /** 取下一个运行号，形如 RUN-0007。 */
  nextId(): Promise<string>
}

export interface CommandResult {
  readonly code: number
  /** 原样输出，不去首尾空白。 */
  readonly stdout: string
  readonly stderr: string
}

/** 对工作区的全部读写都走这个口，路径一律是绝对路径。 */
export interface WorkspacePort {
  exists(path: string): Promise<boolean>
  readFile(path: string): Promise<string | undefined>
  /** 写文件，上级目录不存在时自动创建。 */
  writeFile(path: string, content: string): Promise<void>
  /** 在 cwd 下跑一条命令，超时按失败处理。 */
  run(command: string, args: readonly string[], cwd: string, timeoutMs?: number): Promise<CommandResult>
  /** 目录里相对上次提交有改动的文件（未跟踪的也算）；不是 git 仓库时返回空数组。 */
  changes(root: string): Promise<string[]>
}

/** 引擎请执行器跑一道工序时给的东西。 */
export interface StepRequest {
  readonly run: LoopRun
  readonly step: WorkStepDef
  readonly loop: LoopDef
  readonly domain: DomainBundle
  /** 本次运行的目录（绝对路径）。 */
  readonly runDir: string
  /** 加工中实时汇报一行字。 */
  readonly onActivity: (text: string) => void
  readonly signal: AbortSignal
}

export interface StepOutcome {
  readonly ok: boolean
  /** 结构化产出；ok 时必须有。 */
  readonly output?: unknown
  /** 执行者回复的原文，出错时放进诊断。 */
  readonly text?: string
  readonly sessionId?: string
  readonly error?: string
}

/** 工序执行者：专家（子代理）、团长，或零 LLM 的系统工序。 */
export interface StepExecutor {
  run(request: StepRequest): Promise<StepOutcome>
}
