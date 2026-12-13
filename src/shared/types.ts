/**
 * 宿主半边与客户端共用的类型：运行状态、工序状态、大盘视图。
 * 本文件只有类型，宿主与客户端 bundle 都会引用。
 */

/** 触发入口。 */
export type EntryId = 'manual' | 'im' | 'scheduled' | 'webhook'

/** 一件工件（一次运行）的整体状态。 */
export type RunStatus = 'running' | 'waiting_human' | 'done' | 'closed' | 'failed' | 'cancelled'

/**
 * 工位状态，对应流水线上的五个可见阶段：
 * 到件（arrived）→ 加工（running）→ 产出（produced）→ 确认（confirming / waiting_human）→ 放行（done）。
 */
export type StepStatus =
  | 'pending'
  | 'arrived'
  | 'running'
  | 'produced'
  | 'confirming'
  | 'waiting_human'
  | 'done'
  | 'failed'
  | 'rejected'
  | 'skipped'

/** 顶层段的汇总状态。 */
export type StageStatus = 'pending' | 'active' | 'waiting_human' | 'done' | 'closed' | 'failed'

/** 产出：域内的一个文件。 */
export interface OutputRef {
  readonly label: string
  readonly path: string
  readonly exists: boolean
}

/** 一次系统确认里单项检查的结果。 */
export interface CheckRecord {
  readonly check: string
  readonly passed: boolean
  readonly detail: string
}

/** 确认记录：系统检查，或人工闸门上的决定。 */
export type StepConfirm =
  | { readonly kind: 'auto'; readonly passed: boolean; readonly checks: readonly CheckRecord[] }
  | {
      readonly kind: 'human'
      readonly decision?: 'approve' | 'reject'
      readonly comment?: string
      readonly by?: string
      readonly decidedAt?: number
    }

/** 一次尝试的留痕。 */
export interface AttemptRecord {
  readonly attempt: number
  readonly startedAt: number
  readonly endedAt?: number
  readonly outcome: 'done' | 'failed' | 'rejected' | 'closed' | 'cancelled'
  readonly detail?: string
  readonly sessionId?: string
}

/** 一道工序的运行状态。 */
export interface StepState {
  readonly id: string
  readonly kind: 'work' | 'gate'
  readonly status: StepStatus
  readonly attempts: number
  readonly startedAt?: number
  readonly endedAt?: number
  readonly durationMs?: number
  /** 加工中实时的一行字：谁在做什么。 */
  readonly activity?: string
  /** 执行者：专家名，或系统工序名。 */
  readonly executorLabel?: string
  readonly output?: readonly OutputRef[]
  /** 这道工序期间工作区实际改动的文件。 */
  readonly changedFiles?: readonly string[]
  readonly sessionId?: string
  readonly confirm?: StepConfirm
  readonly error?: string
  /** 从本工序往回跳的次数（返修或重派），用来执行"最多打回几次"。 */
  readonly returns?: number
  readonly history: readonly AttemptRecord[]
}

/** 团长派给某道工序的活。 */
export interface Assignment {
  readonly step: string
  readonly expert: string
  readonly brief: string
  readonly done_when?: string
}

/** 运行过程中在工序之间传递的上下文。 */
export interface RunContext {
  /** 入选的候选问题。 */
  readonly candidate?: { readonly id: string; readonly title: string }
  /** 团长派活单：工序 id → 派活内容。 */
  readonly assignments?: Readonly<Record<string, Assignment>>
  /** 验收指标和它的目标值，来自问题核实阶段的证据报告。 */
  readonly target?: { readonly metric: string; readonly value: number; readonly how_to_measure?: string }
}

/** 一次运行（一件工件走完整条线）。 */
export interface LoopRun {
  readonly version: 1
  readonly id: string
  readonly loopId: string
  readonly domain: string
  /** 工件标题：问题的一句话描述。 */
  readonly title: string
  readonly entry: EntryId
  readonly entryBy?: string
  readonly iteration: number
  readonly status: RunStatus
  readonly createdAt: number
  readonly updatedAt: number
  readonly endedAt?: number
  /** 启动时给的输入。 */
  readonly input?: Readonly<Record<string, unknown>>
  readonly context: RunContext
  readonly steps: readonly StepState[]
  /** 关闭或失败的原因。 */
  readonly closedReason?: string
}

/** 顶层段的汇总。 */
export interface StageRollup {
  readonly id: string
  readonly title: string
  readonly status: StageStatus
  readonly done: number
  readonly total: number
}

/** 大盘快照：一次 SSE 推送或一次 state 请求的载荷。 */
export interface WorkbenchState {
  readonly domains: readonly DomainInfo[]
  readonly runs: readonly LoopRun[]
  /** 大盘正在画的那个域的 loop。 */
  readonly loop: LoopView | null
  /** 域定义加载失败等诊断，显示在大盘顶部。 */
  readonly problems: readonly string[]
  /** 大盘当前选中的域。 */
  readonly activeDomain?: string
}

export interface DomainInfo {
  readonly name: string
  readonly title: string
  readonly root: string
  readonly loops: readonly { readonly id: string; readonly name: string }[]
}

/** 大盘画线需要的 loop 定义子集。 */
export interface LoopView {
  readonly id: string
  readonly name: string
  readonly summary: string
  readonly entries: readonly {
    readonly id: EntryId
    readonly title: string
    readonly enabled: boolean
    readonly note?: string
    readonly mention?: string
  }[]
  readonly stages: readonly { readonly id: string; readonly title: string }[]
  readonly lines: readonly { readonly id: string; readonly title: string; readonly team?: string }[]
  readonly steps: readonly LoopStepView[]
}

export interface LoopStepView {
  readonly id: string
  readonly kind: 'work' | 'gate'
  readonly stage: string
  readonly line: string
  readonly title: string
  readonly brief?: string
  readonly human?: string
  readonly executorLabel: string
}
