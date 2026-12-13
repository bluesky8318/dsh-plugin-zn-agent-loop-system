/**
 * 运行状态的构造与小工具。状态对象一律不改原地，每次都产出新对象，
 * 这样推给大盘的快照不需要担心被后续修改。
 */
import type { LoopRun, RunContext, RunStatus, StepState } from '../shared/types.ts'
import type { EntryId, LoopDef } from './schema.ts'

export interface CreateRunInput {
  readonly id: string
  readonly loop: LoopDef
  readonly domain: string
  readonly entry: EntryId
  readonly entryBy?: string
  readonly input?: Readonly<Record<string, unknown>>
  readonly iteration: number
  readonly title: string
  readonly now: number
}

export function createRun(input: CreateRunInput): LoopRun {
  return {
    version: 1,
    id: input.id,
    loopId: input.loop.id,
    domain: input.domain,
    title: input.title,
    entry: input.entry,
    ...(input.entryBy === undefined ? {} : { entryBy: input.entryBy }),
    iteration: input.iteration,
    status: 'running',
    createdAt: input.now,
    updatedAt: input.now,
    ...(input.input === undefined ? {} : { input: input.input }),
    context: {},
    steps: input.loop.steps.map((step) => ({
      id: step.id,
      kind: step.kind,
      status: 'pending',
      attempts: 0,
      history: [],
    })),
  }
}

export function stepOf(run: LoopRun, stepId: string): StepState {
  const step = run.steps.find((item) => item.id === stepId)
  if (step === undefined) throw new Error(`运行 ${run.id} 里没有工序 ${stepId}`)
  return step
}

/** 给一道工序打补丁，并刷新运行的更新时间。补丁可以是一个对象，或一个从旧状态算出新状态的函数。 */
export type StepPatch = Partial<StepState> | ((step: StepState) => StepState)

export function patchStep(run: LoopRun, stepId: string, patch: StepPatch, now: number): LoopRun {
  return {
    ...run,
    updatedAt: now,
    steps: run.steps.map((step) => {
      if (step.id !== stepId) return step
      return typeof patch === 'function' ? patch(step) : { ...step, ...patch }
    }),
  }
}

/** 工序放行：清掉这一轮留下的错误提示和实时汇报。 */
export function release(step: StepState, patch: Partial<StepState>): StepState {
  const { error: _error, activity: _activity, ...rest } = step
  return { ...rest, ...patch }
}

/** 给一道工序的尝试历史追加一条。 */
export function pushHistory(run: LoopRun, stepId: string, record: StepState['history'][number], now: number): LoopRun {
  const step = stepOf(run, stepId)
  return patchStep(run, stepId, { history: [...step.history, record] }, now)
}

/** 工序回到待跑：清掉这一轮的现场，保留历史和被打回次数。 */
export function resetStep(step: StepState): StepState {
  return {
    id: step.id,
    kind: step.kind,
    status: 'pending',
    attempts: 0,
    ...(step.returns === undefined ? {} : { returns: step.returns }),
    history: step.history,
  }
}

/** 把 from 到 to（含两端）之间的工序全部回到待跑。 */
export function resetRange(run: LoopRun, from: string, to: string, now: number): LoopRun {
  const start = run.steps.findIndex((step) => step.id === from)
  const end = run.steps.findIndex((step) => step.id === to)
  if (start < 0 || end < 0 || start > end) throw new Error(`无法回到工序 ${from}：它不在 ${to} 前面`)
  return {
    ...run,
    updatedAt: now,
    status: 'running',
    steps: run.steps.map((step, index) => (index >= start && index <= end ? resetStep(step) : step)),
  }
}

/** 还没轮到的工序标成跳过，用于本件提前结束。 */
export function skipPending(run: LoopRun): LoopRun {
  return { ...run, steps: run.steps.map((step) => (step.status === 'pending' ? { ...step, status: 'skipped' } : step)) }
}

/** 运行进入终态。 */
export function terminate(run: LoopRun, status: Exclude<RunStatus, 'running' | 'waiting_human'>, reason: string | undefined, now: number): LoopRun {
  return {
    ...skipPending(run),
    status,
    updatedAt: now,
    endedAt: now,
    ...(reason === undefined ? {} : { closedReason: reason }),
  }
}

/** 根据各工序状态刷新运行的整体状态（终态不动）。 */
export function refreshStatus(run: LoopRun): LoopRun {
  if (run.status !== 'running' && run.status !== 'waiting_human') return run
  const waiting = run.steps.some((step) => step.status === 'waiting_human')
  const next: RunStatus = waiting ? 'waiting_human' : 'running'
  return next === run.status ? run : { ...run, status: next }
}

/** 往运行上下文里合并一项。 */
export function withContext(run: LoopRun, context: RunContext, now: number): LoopRun {
  return { ...run, updatedAt: now, context: { ...run.context, ...context } }
}

/** 眼下是否轮到某道工序。 */
export function isIdle(run: LoopRun): boolean {
  return run.status !== 'running' && run.status !== 'waiting_human'
}
