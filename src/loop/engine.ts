/**
 * 引擎：按 loop 定义推进一件工件，是整条流水线上唯一决定"下一步做什么"的地方。
 *
 * 三条规矩：
 * 1. 引擎零 LLM。工序顺序、确认、返修、闸门全部按定义和检查结果走，模型只在工序里面干活。
 * 2. 运行状态只存运行目录（state.json + events.jsonl），每次变化先落盘再通知大盘。
 * 3. 状态对象不改原地。推出去的快照不会被后续修改污染。
 *
 * 落盘纪律：推进、人工决定、取消、实时汇报都可能同时碰同一件工件，
 * 所以推进过程中的每次落盘都走 commit()，盘上已经是终态就不再覆盖。
 */
import { basename, relative, resolve } from 'node:path'
import type { Assignment, LoopRun, OutputRef, RunStatus, StepState } from '../shared/types.ts'
import { declaredPaths, locatePath, runChecks } from './checks.ts'
import { resolveInDomain, type DomainBundle } from './domain.ts'
import type { EntryId, LoopDef, WorkStepDef } from './schema.ts'
import { createRun, patchStep, pushHistory, refreshStatus, release, resetRange, stepOf, terminate, withContext } from './model.ts'
import type { LoopEvent, RunStore, StepExecutor, StepOutcome, StepRequest, WorkspacePort } from './ports.ts'

export interface EngineDeps {
  readonly workspace: WorkspacePort
  readonly resolveExecutor: (step: WorkStepDef, domain: DomainBundle) => StepExecutor | undefined
  readonly clock?: () => number
  readonly onEvent?: (event: LoopEvent, run: LoopRun) => void
  /** 单道工序的默认时间预算（分钟）。 */
  readonly stepTimeoutMinutes?: number
  /** 中止信号发出后等执行者收手的毫秒数，默认 5 秒；测试里可以调短。 */
  readonly abortGraceMs?: number
}

/** 调用方传错了参数时抛出，消息可以直接给用户看。 */
export class EngineError extends Error {}

/** 一次运行最多推进这么多次，防止定义写错导致死循环。 */
const MAX_ADVANCES = 1000
/** 中止信号发出后，再给执行者这么多时间收手。 */
const ABORT_GRACE_MS = 5000
/** 上线时用来串行取号的占位键。 */
const INTAKE_KEY = 'intake'

const FINAL: ReadonlySet<RunStatus> = new Set(['done', 'closed', 'failed', 'cancelled'])
/** 只在宿主进程里存活的状态；宿主重启后这些工序要回到待跑。 */
const TRANSIENT: ReadonlySet<string> = new Set(['arrived', 'running', 'produced', 'confirming'])

interface Attached {
  readonly bundle: DomainBundle
  readonly store: RunStore
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

function list(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : []
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 两次快照之间变动的文件：新增的、消失的都算。 */
function diffChanges(after: Set<string>, before: Set<string>): string[] {
  return [...after, ...before].filter((path) => after.has(path) !== before.has(path)).sort()
}

/** 执行者的显示名，大盘工位上用。 */
export function executorLabel(step: WorkStepDef, loop: LoopDef, domain: DomainBundle): string {
  const executor = step.executor
  if ('system' in executor) return '系统'
  if ('expert' in executor) return domain.experts.get(executor.expert)?.def.name ?? executor.expert
  const teamId = loop.lines.find((line) => line.id === step.line)?.team
  const team = teamId === undefined ? undefined : domain.teams.get(teamId)
  if ('leader' in executor) return team === undefined ? '团长' : `${team.def.name} · 团长`
  const names = executor.member.map((id) => domain.experts.get(id)?.def.name ?? id)
  return names.length === 1 ? (names[0] ?? '') : `子专家（${names.join(' / ')}）`
}

/**
 * 内置输出契约的后处理：把后续工序要用的信息放进运行上下文。
 * 契约名不在下面的就原样通过，引擎不做任何假设。
 */
function applyContract(run: LoopRun, schema: string, output: unknown, now: number): { run: LoopRun; closeReason?: string } {
  const record = asRecord(output)
  if (schema === 'candidates') {
    // 发现阶段的初判只有三档，初判"不太可能"的候选不上线
    const picked = list(record?.candidates).map(asRecord).find((item) => item !== undefined && item.preliminary !== 'unlikely')
    if (picked === undefined) return { run, closeReason: '发现阶段没有找到值得处理的问题，本件下线' }
    const title = typeof picked.title === 'string' && picked.title !== '' ? picked.title : run.title
    return { run: withContext({ ...run, title }, { candidate: { id: String(picked.id ?? run.id), title } }, now) }
  }
  if (schema === 'dispatch-order') {
    const assignments: Record<string, Assignment> = {}
    for (const item of list(record?.assignments).map(asRecord)) {
      if (item === undefined || typeof item.step !== 'string') continue
      assignments[item.step] = {
        step: item.step,
        expert: typeof item.expert === 'string' ? item.expert : '',
        brief: typeof item.brief === 'string' ? item.brief : '',
        ...(typeof item.done_when === 'string' ? { done_when: item.done_when } : {}),
      }
    }
    return { run: withContext(run, { assignments }, now) }
  }
  if (schema === 'evidence-report') {
    const acceptance = asRecord(record?.acceptance)
    const metric = acceptance?.metric
    const value = acceptance?.target
    if (typeof metric !== 'string' || typeof value !== 'number') return { run }
    const how = acceptance?.how_to_measure
    return { run: withContext(run, { target: { metric, value, ...(typeof how === 'string' ? { how_to_measure: how } : {}) } }, now) }
  }
  return { run }
}

/** 被打断的工序回到待跑：保留尝试次数（防止反复重启无限重跑）、历史和被打回次数。 */
function resetTransient(step: StepState): StepState {
  return {
    id: step.id,
    kind: step.kind,
    status: 'pending',
    attempts: step.attempts,
    ...(step.returns === undefined ? {} : { returns: step.returns }),
    history: step.history,
  }
}

/** 超时导致的失败统一说成"超出时间预算"，不把执行者内部的中止字样直接给人看。 */
function describeTimeout(timedOut: boolean, minutes: number, outcome: StepOutcome): StepOutcome {
  if (!timedOut || outcome.ok) return outcome
  return { ...outcome, error: `超出时间预算（${minutes} 分钟），已中止${outcome.error === undefined ? '' : `：${outcome.error}`}` }
}

export class LoopEngine {
  private readonly domains = new Map<string, Attached>()
  private readonly driving = new Map<string, Promise<void>>()
  private readonly controllers = new Map<string, AbortController>()
  private readonly locks = new Map<string, Promise<unknown>>()
  /** 只读检查比对的基准：工序这一轮头一回到件时的工作区改动。只在宿主进程里存活。 */
  private readonly baselines = new Map<string, Set<string>>()

  constructor(private readonly deps: EngineDeps) {}

  private get now(): number {
    return (this.deps.clock ?? Date.now)()
  }

  /** 挂上一个域。插件启动时和域定义变化时调用。 */
  attach(bundle: DomainBundle, store: RunStore): void {
    this.domains.set(bundle.def.name, { bundle, store })
  }

  attached(name: string): Attached | undefined {
    return this.domains.get(name)
  }

  /** 从某个入口让一件工件上线。 */
  async start(input: {
    readonly domain: string
    readonly loopId: string
    readonly entry: EntryId
    readonly entryBy?: string
    readonly title?: string
    readonly input?: Readonly<Record<string, unknown>>
  }): Promise<LoopRun> {
    const attached = this.mustAttach(input.domain)
    const loop = this.mustLoop(attached.bundle, input.loopId)
    const entry = loop.entries.find((item) => item.id === input.entry)
    if (entry === undefined || !entry.enabled) {
      throw new EngineError(`入口「${entry?.title ?? input.entry}」未开放${entry?.note === undefined ? '' : `：${entry.note}`}`)
    }
    // 流水线是单线：同一个域同一时间只放一件工件
    const created = await this.lock(attached, INTAKE_KEY, async () => {
      const existing = await attached.store.list()
      const active = existing.find((run) => !FINAL.has(run.status))
      if (active !== undefined) throw new EngineError(`线上已有工件 ${active.id}（${active.title}），等它走完或先取消`)
      const run = createRun({
        id: await attached.store.nextId(),
        loop,
        domain: input.domain,
        entry: input.entry,
        ...(input.entryBy === undefined ? {} : { entryBy: input.entryBy }),
        ...(input.input === undefined ? {} : { input: input.input }),
        iteration: existing.length + 1,
        title: input.title ?? '新工件',
        now: this.now,
      })
      await attached.store.save(run)
      return run
    })
    this.emit(attached, created, 'run.created', undefined, `从「${entry.title}」上线`)
    this.kick(input.domain, created.id)
    return created
  }

  /** 人在闸门上做决定。 */
  async decide(input: {
    readonly domain: string
    readonly runId: string
    readonly gateId: string
    readonly decision: 'approve' | 'reject'
    readonly comment?: string
    readonly by?: string
  }): Promise<LoopRun> {
    const attached = this.mustAttach(input.domain)
    const decided = await this.lock(attached, input.runId, async () => {
      const current = await attached.store.load(input.runId)
      if (current === undefined) throw new EngineError(`没有运行 ${input.runId}`)
      const loop = this.mustLoop(attached.bundle, current.loopId)
      const gateDef = loop.steps.find((step) => step.id === input.gateId)
      if (gateDef?.kind !== 'gate') throw new EngineError(`${input.gateId} 不是闸门`)
      const gate = stepOf(current, input.gateId)
      if (gate.status !== 'waiting_human' || FINAL.has(current.status)) throw new EngineError(`闸门「${gateDef.human}」当前不在等待确认`)

      const now = this.now
      const comment = input.comment?.trim() ?? ''
      const confirm = {
        kind: 'human' as const,
        decision: input.decision,
        ...(comment === '' ? {} : { comment }),
        ...(input.by === undefined ? {} : { by: input.by }),
        decidedAt: now,
      }
      const attempt = { attempt: gate.attempts, startedAt: gate.startedAt ?? now, endedAt: now }
      const titleOf = (id: string): string => loop.steps.find((step) => step.id === id)?.title ?? id

      if (input.decision === 'approve') {
        let run = patchStep(current, input.gateId, { status: 'done', confirm, endedAt: now, durationMs: now - attempt.startedAt }, now)
        run = pushHistory(run, input.gateId, { ...attempt, outcome: 'done', detail: comment === '' ? '确认通过' : `确认通过：${comment}` }, now)
        run = refreshStatus(run)
        await attached.store.save(run)
        return { run, type: 'gate.approved', detail: comment === '' ? '确认通过' : `确认通过：${comment}`, resume: true }
      }

      const detail = comment === '' ? '打回' : `打回：${comment}`
      const policy = gateDef.on_reject
      if (policy === 'close') {
        let run = patchStep(current, input.gateId, { status: 'rejected', confirm, endedAt: now }, now)
        run = pushHistory(run, input.gateId, { ...attempt, outcome: 'rejected', detail }, now)
        run = terminate(run, 'closed', `人在「${gateDef.human}」打了回票，本件下线${comment === '' ? '' : `：${comment}`}`, now)
        this.forget(attached, run.id)
        await attached.store.save(run)
        return { run, type: 'gate.rejected', detail: '本件下线', resume: false }
      }

      const returns = (gate.returns ?? 0) + 1
      const max = policy.max ?? 2
      if (returns > max) {
        let run = patchStep(current, input.gateId, { status: 'rejected', confirm, endedAt: now, returns }, now)
        run = pushHistory(run, input.gateId, { ...attempt, outcome: 'rejected', detail }, now)
        run = terminate(run, 'failed', `在「${gateDef.human}」被打回 ${returns} 次，超过上限 ${max} 次${comment === '' ? '' : `：${comment}`}`, now)
        this.forget(attached, run.id)
        await attached.store.save(run)
        return { run, type: 'gate.rejected', detail: '打回次数超过上限', resume: false }
      }
      let run = patchStep(current, input.gateId, { returns }, now)
      run = pushHistory(run, input.gateId, { ...attempt, outcome: 'rejected', detail }, now)
      run = this.rewind(attached, run, policy.goto, input.gateId, now)
      await attached.store.save(run)
      return { run, type: 'gate.rejected', detail: `回到「${titleOf(policy.goto)}」（第 ${returns}/${max} 次）`, resume: true }
    })
    this.emit(attached, decided.run, decided.type, input.gateId, decided.detail)
    if (decided.resume) this.kick(input.domain, decided.run.id)
    return decided.run
  }

  /** 取消一件。正在跑的工序会被打断。 */
  async cancel(domain: string, runId: string, by?: string): Promise<LoopRun | undefined> {
    const attached = this.mustAttach(domain)
    return this.lock(attached, runId, async () => {
      const current = await attached.store.load(runId)
      if (current === undefined || FINAL.has(current.status)) return current
      const now = this.now
      const reason = `被${by ?? '人'}取消`
      this.controllers.get(this.key(attached, runId))?.abort()
      const steps = current.steps.map((step): StepState => (TRANSIENT.has(step.status) ? { ...step, status: 'skipped', error: reason, endedAt: now } : step))
      this.forget(attached, runId)
      const run = terminate({ ...current, steps }, 'cancelled', reason, now)
      await attached.store.save(run)
      this.emit(attached, run, 'run.cancelled', undefined, reason)
      return run
    })
  }

  /** 接着推进一件停在半路的工件（比如宿主重启之后）。 */
  async resume(domain: string, runId: string): Promise<LoopRun | undefined> {
    const attached = this.mustAttach(domain)
    const run = await attached.store.load(runId)
    if (run === undefined || FINAL.has(run.status)) return run
    this.kick(domain, runId)
    return run
  }

  /**
   * 宿主重启后调用：被打断的工序回到待跑。
   * resume 为真就接着推进；为假只是把现场收拾干净，等人说"继续"。
   */
  async recoverAll(resume = true): Promise<void> {
    for (const [name, attached] of this.domains) {
      for (const summary of await attached.store.list()) {
        const recovered = await this.lock(attached, summary.id, async () => {
          const run = await attached.store.load(summary.id)
          if (run === undefined) return undefined
          const interrupted = run.steps.filter((step) => TRANSIENT.has(step.status))
          if (interrupted.length === 0) return undefined
          const now = this.now
          let next: LoopRun = { ...run, updatedAt: now, steps: run.steps.map((step) => (TRANSIENT.has(step.status) ? resetTransient(step) : step)) }
          for (const step of interrupted) {
            next = pushHistory(
              next,
              step.id,
              {
                attempt: step.attempts,
                startedAt: step.startedAt ?? now,
                endedAt: now,
                outcome: 'cancelled',
                detail: '宿主重启，工序被打断',
                ...(step.sessionId === undefined ? {} : { sessionId: step.sessionId }),
              },
              now,
            )
          }
          next = refreshStatus(next)
          await attached.store.save(next)
          return next
        })
        if (recovered === undefined) continue
        this.emit(attached, recovered, 'run.recovered', undefined, '宿主重启，从中断处接着推进')
        if (resume && recovered.status === 'running') this.kick(name, recovered.id)
      }
    }
  }

  /** 等这件工件推进到停下来（到闸门、走完或失败）。 */
  async settled(domain: string, runId: string): Promise<LoopRun | undefined> {
    const attached = this.mustAttach(domain)
    for (let guard = 0; guard < 10; guard += 1) {
      const inflight = this.driving.get(this.key(attached, runId))
      if (inflight === undefined) break
      await inflight
    }
    return attached.store.load(runId)
  }

  private mustAttach(domain: string): Attached {
    const attached = this.domains.get(domain)
    if (attached === undefined) throw new EngineError(`没有挂载域 ${domain}`)
    return attached
  }

  private mustLoop(bundle: DomainBundle, loopId: string): LoopDef {
    const loop = bundle.loops.get(loopId)
    if (loop === undefined) throw new EngineError(`域 ${bundle.def.name} 里没有 loop ${loopId}`)
    return loop
  }

  private key(attached: Attached, runId: string): string {
    return `${attached.bundle.root}::${runId}`
  }

  /** 同一件工件的落盘串行进行。 */
  private lock<T>(attached: Attached, runId: string, task: () => Promise<T>): Promise<T> {
    const key = this.key(attached, runId)
    const result = (this.locks.get(key) ?? Promise.resolve()).then(task, task)
    const tail: Promise<unknown> = result.catch(() => undefined).finally(() => {
      if (this.locks.get(key) === tail) this.locks.delete(key)
    })
    this.locks.set(key, tail)
    return result
  }

  /** 落盘。盘上已经是别的终态（比如中途被取消）就不覆盖，返回盘上的那份。 */
  private async commit(attached: Attached, run: LoopRun): Promise<LoopRun> {
    return this.lock(attached, run.id, async () => {
      const disk = await attached.store.load(run.id)
      if (disk !== undefined && FINAL.has(disk.status) && disk.status !== run.status) return disk
      if (FINAL.has(run.status)) this.forget(attached, run.id)
      await attached.store.save(run)
      return run
    })
  }

  /** 让一件工件自己往前走，不等它。 */
  private kick(domain: string, runId: string): void {
    void this.drive(domain, runId)
  }

  /** 同一件工件同一时间只有一个推进在跑。推进自身的错误在这里兜住，不会抛给调用方。 */
  private async drive(domain: string, runId: string): Promise<void> {
    const attached = this.mustAttach(domain)
    const key = this.key(attached, runId)
    try {
      const inflight = this.driving.get(key)
      if (inflight !== undefined) {
        // 上一趟刚在闸门前停下、还没收尾：等它收完，再决定要不要接着推
        await inflight
        if (this.driving.has(key)) return
      }
      const promise = this.driveInner(domain, runId).finally(() => {
        this.driving.delete(key)
      })
      this.driving.set(key, promise)
      await promise
    } catch (error) {
      // 走到这里说明连状态都写不下去了，没有更好的办法，只能留日志
      console.error(`[zn-loop] 推进 ${runId} 时出错：${messageOf(error)}`)
    }
  }

  private async driveInner(domain: string, runId: string): Promise<void> {
    const attached = this.mustAttach(domain)
    const key = this.key(attached, runId)
    let run = await attached.store.load(runId)
    if (run === undefined || FINAL.has(run.status)) return
    const loop = this.mustLoop(attached.bundle, run.loopId)
    const controller = new AbortController()
    this.controllers.set(key, controller)
    try {
      for (let advances = 0; advances < MAX_ADVANCES; advances += 1) {
        if (run.status !== 'running') return
        const stepDef = loop.steps[run.steps.findIndex((step) => step.status === 'pending')]
        if (stepDef === undefined) {
          run = await this.commit(attached, terminate(run, 'done', undefined, this.now))
          if (run.status !== 'done') return
          this.emit(attached, run, 'run.done', undefined, '走完整条线')
          return
        }
        run = await this.commit(attached, patchStep(run, stepDef.id, { status: 'arrived' }, this.now))
        if (FINAL.has(run.status)) return
        this.emit(attached, run, 'step.arrived', stepDef.id, undefined)

        if (stepDef.kind === 'gate') {
          run = await this.commit(attached, refreshStatus(patchStep(run, stepDef.id, { status: 'waiting_human', attempts: stepOf(run, stepDef.id).attempts + 1, startedAt: this.now, executorLabel: '人工确认' }, this.now)))
          if (FINAL.has(run.status)) return
          this.emit(attached, run, 'gate.waiting', stepDef.id, stepDef.human)
          return
        }
        // 只读检查比对的基准：这道工序这一轮头一回到件时的工作区，重试期间保持不变
        const baselineKey = `${this.key(attached, runId)}::${stepDef.id}`
        if (!this.baselines.has(baselineKey)) this.baselines.set(baselineKey, await this.snapshotChanges(attached.bundle))
        const next = await this.runWork(attached, run, stepDef, loop, controller, this.baselines.get(baselineKey) ?? new Set())
        if (next === undefined) return
        run = next
        if (FINAL.has(run.status)) return
      }
      await this.failWhole(attached, run, `推进超过 ${MAX_ADVANCES} 次，疑似 loop 定义有死循环`)
    } catch (error) {
      // 引擎自己出错也不能把工件晾在"运行中"
      await this.failWhole(attached, run, `引擎出错：${messageOf(error)}`)
    } finally {
      this.controllers.delete(key)
    }
  }

  /** 跑一道工序：加工 → 产出 → 确认。返回 undefined 表示中途被取消。 */
  private async runWork(
    attached: Attached,
    current: LoopRun,
    stepDef: WorkStepDef,
    loop: LoopDef,
    controller: AbortController,
    before: Set<string>,
  ): Promise<LoopRun | undefined> {
    const { bundle, store } = attached
    const startedAt = this.now
    const label = executorLabel(stepDef, loop, bundle)
    const runDir = resolve(bundle.runsDir, current.id)
    const outputFile = resolveInDomain(runDir, stepDef.output.file)
    let run = await this.commit(attached, patchStep(current, stepDef.id, { status: 'running', attempts: stepOf(current, stepDef.id).attempts + 1, startedAt, executorLabel: label }, startedAt))
    if (FINAL.has(run.status)) return undefined
    this.emit(attached, run, 'step.started', stepDef.id, `${label}开始加工`)

    const executor = this.deps.resolveExecutor(stepDef, bundle)
    if (executor === undefined) return this.failStep(attached, run, stepDef, loop, '这道工序没有对应的执行者', startedAt, false)
    if (outputFile === undefined) return this.failStep(attached, run, stepDef, loop, `产出路径不合法：${stepDef.output.file}`, startedAt, false)

    const minutes = stepDef.timeout_minutes ?? this.deps.stepTimeoutMinutes ?? 30
    const { outcome, timedOut } = await this.execute(
      executor,
      { run, step: stepDef, loop, domain: bundle, runDir, onActivity: (text) => void this.noteActivity(attached, run.id, stepDef.id, text) },
      minutes * 60_000,
      controller.signal,
    )

    // 加工期间可能被取消，也可能被实时汇报更新过，以盘上的为准
    const latest = await store.load(run.id)
    if (latest === undefined || FINAL.has(latest.status)) return undefined
    run = latest
    if (!outcome.ok) return this.failStep(attached, run, stepDef, loop, describeTimeout(timedOut, minutes, outcome).error ?? '执行失败，且没有给出原因', startedAt, true)

    // 产出：结构化产出由引擎落盘，执行者不碰运行目录
    await this.deps.workspace.writeFile(outputFile, `${JSON.stringify(outcome.output ?? null, null, 2)}\n`)
    const outputs: OutputRef[] = [{ label: basename(outputFile), path: relative(bundle.root, outputFile), exists: true }]
    for (const declared of new Set(declaredPaths(outcome.output))) {
      const located = await locatePath(bundle, this.deps.workspace, declared)
      outputs.push({ label: basename(declared), path: located === undefined ? declared : relative(bundle.root, located), exists: located !== undefined })
    }
    const sessionId = outcome.sessionId
    run = await this.commit(attached, patchStep(run, stepDef.id, { status: 'produced', output: outputs, ...(sessionId === undefined ? {} : { sessionId }) }, this.now))
    if (FINAL.has(run.status)) return undefined
    this.emit(attached, run, 'step.produced', stepDef.id, stepDef.output.schema)

    // 确认：系统检查，不依赖模型
    const changes = diffChanges(await this.snapshotChanges(bundle), before)
    run = await this.commit(attached, patchStep(run, stepDef.id, { status: 'confirming', changedFiles: changes }, this.now))
    if (FINAL.has(run.status)) return undefined
    this.emit(attached, run, 'step.confirming', stepDef.id, undefined)
    const result = await runChecks(stepDef.confirm, { run, step: stepDef, loop, domain: bundle, output: outcome.output, changes, workspace: this.deps.workspace })
    const endedAt = this.now
    const attempt = { attempt: stepOf(run, stepDef.id).attempts, startedAt, endedAt, ...(sessionId === undefined ? {} : { sessionId }) }
    run = patchStep(run, stepDef.id, { confirm: { kind: 'auto', passed: result.passed, checks: result.checks } }, endedAt)

    if (result.close) {
      // 产出本身有效，只是结论是"本件关闭"
      run = pushHistory(patchStep(run, stepDef.id, { status: 'done', endedAt, durationMs: endedAt - startedAt }, endedAt), stepDef.id, { ...attempt, outcome: 'closed', detail: result.detail }, endedAt)
      this.baselines.delete(`${this.key(attached, run.id)}::${stepDef.id}`)
      run = await this.commit(attached, terminate(run, 'closed', `${stepDef.title}：${result.detail}`, endedAt))
      if (run.status !== 'closed') return undefined
      this.emit(attached, run, 'step.done', stepDef.id, result.detail)
      this.emit(attached, run, 'run.closed', stepDef.id, result.detail)
      return run
    }

    if (!result.passed) return this.failStep(attached, run, stepDef, loop, `确认未通过：${result.detail}`, startedAt, true)

    run = pushHistory(patchStep(run, stepDef.id, (step) => release(step, { status: 'done', endedAt, durationMs: endedAt - startedAt }), endedAt), stepDef.id, { ...attempt, outcome: 'done', detail: result.detail }, endedAt)
    this.baselines.delete(`${this.key(attached, run.id)}::${stepDef.id}`)
    const applied = applyContract(run, stepDef.output.schema, outcome.output, endedAt)
    run = await this.commit(attached, applied.closeReason === undefined ? refreshStatus(applied.run) : terminate(applied.run, 'closed', applied.closeReason, endedAt))
    if (FINAL.has(run.status)) {
      if (run.status !== 'closed' || applied.closeReason === undefined) return undefined
      this.emit(attached, run, 'step.done', stepDef.id, result.detail)
      this.emit(attached, run, 'run.closed', stepDef.id, applied.closeReason)
      return run
    }
    this.emit(attached, run, 'step.done', stepDef.id, result.detail)
    return run
  }

  /**
   * 跑执行者。超时或被取消时先发中止信号，执行者迟迟不收手就不再等它。
   * 每次尝试有自己的中止器：上一次超时留下的中止信号不能带进这一次。
   * timedOut 只在超时时为真；被取消不算，那是整件的事。
   */
  private async execute(executor: StepExecutor, request: Omit<StepRequest, 'signal'>, timeoutMs: number, cancelled: AbortSignal): Promise<{ outcome: StepOutcome; timedOut: boolean }> {
    const attempt = new AbortController()
    const follow = (): void => attempt.abort()
    cancelled.addEventListener('abort', follow, { once: true })
    if (cancelled.aborted) attempt.abort()
    let hardStop: NodeJS.Timeout | undefined
    const bail = new Promise<StepOutcome>((settle) => {
      attempt.signal.addEventListener(
        'abort',
        () => {
          hardStop = setTimeout(() => settle({ ok: false, error: '已发中止信号，但执行者没有停下来，不再等它' }), this.deps.abortGraceMs ?? ABORT_GRACE_MS)
        },
        { once: true },
      )
    })
    const timer = setTimeout(() => attempt.abort(), timeoutMs)
    try {
      const outcome = await Promise.race([
        executor.run({ ...request, signal: attempt.signal }).catch((error: unknown): StepOutcome => ({ ok: false, error: messageOf(error) })),
        bail,
      ])
      return { outcome, timedOut: attempt.signal.aborted && !cancelled.aborted }
    } finally {
      clearTimeout(timer)
      cancelled.removeEventListener('abort', follow)
      if (hardStop !== undefined) clearTimeout(hardStop)
    }
  }

  /** 工序失败：按定义重试、返修，或让本件失败。 */
  private async failStep(attached: Attached, current: LoopRun, stepDef: WorkStepDef, loop: LoopDef, message: string, startedAt: number, retryable: boolean): Promise<LoopRun | undefined> {
    const state = stepOf(current, stepDef.id)
    const now = this.now
    const detail = `${message}（第 ${state.attempts} 次）`
    const attempt = { attempt: state.attempts, startedAt, endedAt: now, ...(state.sessionId === undefined ? {} : { sessionId: state.sessionId }) }
    const titleOf = (id: string): string => loop.steps.find((step) => step.id === id)?.title ?? id
    let run = pushHistory(current, stepDef.id, { ...attempt, outcome: 'failed', detail }, now)

    const policy = stepDef.on_fail
    let rework: { goto: string; returns: number; max: number } | undefined
    if (policy !== undefined && policy !== 'fail' && policy.goto !== undefined) {
      const returns = (state.returns ?? 0) + 1
      const max = policy.max ?? 2
      if (returns > max) {
        run = terminate(patchStep(run, stepDef.id, { status: 'failed', error: detail, returns, endedAt: now }, now), 'failed', `${stepDef.title}返回「${titleOf(policy.goto)}」已达 ${max} 次上限：${detail}`, now)
      } else {
        run = this.rewind(attached, patchStep(run, stepDef.id, { returns }, now), policy.goto, stepDef.id, now)
        rework = { goto: policy.goto, returns, max }
      }
    } else if (retryable && state.attempts < loop.max_attempts) {
      run = await this.commit(attached, patchStep(run, stepDef.id, { status: 'pending', error: detail }, now))
      if (FINAL.has(run.status)) return undefined
      this.emit(attached, run, 'step.retry', stepDef.id, detail)
      return run
    } else {
      run = terminate(patchStep(run, stepDef.id, { status: 'failed', error: detail, endedAt: now }, now), 'failed', `${stepDef.title}连续 ${state.attempts} 次未通过：${detail}`, now)
    }

    const before = run.status
    run = await this.commit(attached, run)
    if (run.status !== before) return run // 落盘时发现盘上已是别的终态
    if (rework !== undefined) {
      this.emit(attached, run, 'step.rework', stepDef.id, `回到「${titleOf(rework.goto)}」（第 ${rework.returns}/${rework.max} 次）：${detail}`)
    } else {
      this.emit(attached, run, 'run.failed', stepDef.id, detail)
    }
    return run
  }

  /** 整件失败：还在中间状态的工序一并标成失败。 */
  private async failWhole(attached: Attached, current: LoopRun, reason: string): Promise<void> {
    const now = this.now
    const steps = current.steps.map((step): StepState => (TRANSIENT.has(step.status) ? { ...step, status: 'failed', error: reason, endedAt: now } : step))
    const run = await this.commit(attached, terminate({ ...current, steps }, 'failed', reason, now))
    if (run.status === 'failed') this.emit(attached, run, 'run.failed', undefined, reason)
  }

  /** 加工中的实时汇报：只改一道工序的一行字，工序已经不在加工中就丢弃。 */
  private noteActivity(attached: Attached, runId: string, stepId: string, text: string): Promise<void> {
    return this.lock(attached, runId, async () => {
      const run = await attached.store.load(runId)
      if (run === undefined || run.status !== 'running') return
      const step = run.steps.find((item) => item.id === stepId)
      if (step?.status !== 'running') return
      const next = patchStep(run, stepId, { activity: text }, this.now)
      await attached.store.save(next)
      this.emit(attached, next, 'step.activity', stepId, text)
    })
  }

  /** 这件工件的只读基准全部作废（它已经走到头）。 */
  private forget(attached: Attached, runId: string): void {
    const prefix = `${this.key(attached, runId)}::`
    for (const key of this.baselines.keys()) {
      if (key.startsWith(prefix)) this.baselines.delete(key)
    }
  }

  /** 把 from 到 to 之间的工序回到待跑，它们的只读基准下一轮到件时重新取。 */
  private rewind(attached: Attached, run: LoopRun, from: string, to: string, now: number): LoopRun {
    const start = run.steps.findIndex((step) => step.id === from)
    const end = run.steps.findIndex((step) => step.id === to)
    for (const step of run.steps.slice(Math.min(start, end), Math.max(start, end) + 1)) {
      this.baselines.delete(`${this.key(attached, run.id)}::${step.id}`)
    }
    return resetRange(run, from, to, now)
  }

  /** 工作区当前的改动文件（相对域根目录）：域根目录，加上各个已挂载的业务项目。 */
  private async snapshotChanges(bundle: DomainBundle): Promise<Set<string>> {
    const paths = new Set<string>()
    for (const rel of await this.deps.workspace.changes(bundle.root)) {
      if (!rel.startsWith('.loop/')) paths.add(rel)
    }
    for (const project of bundle.projects) {
      if (!project.present) continue
      const prefix = `${project.path.replace(/\\/g, '/').replace(/\/$/, '')}/`
      for (const rel of await this.deps.workspace.changes(project.dir)) paths.add(prefix + rel)
    }
    return paths
  }

  private emit(attached: Attached, run: LoopRun, type: string, stepId: string | undefined, detail: string | undefined): void {
    const event: LoopEvent = {
      at: this.now,
      type,
      runId: run.id,
      ...(stepId === undefined ? {} : { stepId }),
      ...(detail === undefined ? {} : { detail }),
    }
    void attached.store.append(event).catch(() => undefined)
    this.deps.onEvent?.(event, run)
  }
}
