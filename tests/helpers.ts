/**
 * 引擎单测用的替身：内存里的域文件、工作区、运行存储，以及按工序编排的假执行者。
 * 域定义走真实的 loadDomain，所以夹具里的每份文件都按知识库的格式写。
 */
import { join } from 'node:path'
import type { LoopRun } from '../src/shared/types.ts'
import { LoopEngine, loadDomain, type CommandResult, type DomainBundle, type DomainIo, type LoopEvent, type RunStore, type StepOutcome, type StepRequest, type WorkspacePort } from '../src/loop/index.ts'

export const ROOT = '/knowledge/domains/list-page'
export const PROJECT = join(ROOT, 'projects/list-page-demo')

export class MemoryIo implements DomainIo {
  constructor(readonly files: ReadonlyMap<string, string>) {}
  readFile = async (path: string): Promise<string> => {
    const text = this.files.get(path)
    if (text === undefined) throw new Error(`读不到 ${path}`)
    return text
  }
  listFiles = async (path: string): Promise<string[]> => listEntries(this.files, path, false)
  listDirs = async (path: string): Promise<string[]> => listEntries(this.files, path, true)
  exists = async (path: string): Promise<boolean> => this.files.has(path)
}

function listEntries(files: ReadonlyMap<string, string>, dir: string, directories: boolean): string[] {
  const prefix = `${dir}/`
  const names = new Set<string>()
  for (const key of files.keys()) {
    if (!key.startsWith(prefix)) continue
    const rest = key.slice(prefix.length)
    const cut = rest.indexOf('/')
    if (directories ? cut > 0 : cut < 0) names.add(cut < 0 ? rest : rest.slice(0, cut))
  }
  return [...names].sort()
}

export class FakeWorkspace implements WorkspacePort {
  readonly files = new Map<string, string>()
  /** 目录 → 有改动的文件（相对该目录）。 */
  readonly dirty = new Map<string, string[]>()
  readonly commands: { command: string; args: readonly string[]; cwd: string }[] = []
  commandResult: CommandResult = { code: 0, stdout: '', stderr: '' }

  exists = async (path: string): Promise<boolean> => this.files.has(path)
  readFile = async (path: string): Promise<string | undefined> => this.files.get(path)
  writeFile = async (path: string, content: string): Promise<void> => {
    this.files.set(path, content)
  }
  run = async (command: string, args: readonly string[], cwd: string): Promise<CommandResult> => {
    this.commands.push({ command, args, cwd })
    return this.commandResult
  }
  changes = async (root: string): Promise<string[]> => this.dirty.get(root) ?? []
}

export class MemoryStore implements RunStore {
  readonly runs = new Map<string, LoopRun>()
  readonly events: LoopEvent[] = []
  private sequence = 0

  list = async (): Promise<LoopRun[]> => [...this.runs.values()].sort((a, b) => a.createdAt - b.createdAt)
  // 存副本：引擎要是改了原地，测试里立刻能看出来
  load = async (runId: string): Promise<LoopRun | undefined> => structuredClone(this.runs.get(runId))
  save = async (run: LoopRun): Promise<void> => {
    this.runs.set(run.id, structuredClone(run))
  }
  append = async (event: LoopEvent): Promise<void> => {
    this.events.push(event)
  }
  nextId = async (): Promise<string> => {
    this.sequence += 1
    return `RUN-${String(this.sequence).padStart(4, '0')}`
  }
}

export type Handler = (request: StepRequest, world: FakeWorkspace) => StepOutcome | Promise<StepOutcome>

export const ok = (output: unknown, sessionId?: string): StepOutcome => ({ ok: true, output, ...(sessionId === undefined ? {} : { sessionId }) })

const specFile = (request: StepRequest, name: string): string => join(request.domain.root, 'specs', request.run.id, name)

/** 排查工序的默认产出：四项证据齐全，验收指标带目标值。 */
export const EVIDENCE_REPORT = {
  problem: '重置后页面没有变化，用户以为没点到就连点',
  log_evidence: [{ source: 'logs/app.log', excerpt: 'reset.click x3 within 900ms session=s-17' }],
  code_location: { file: 'src/list-page.js', lines: '18-31' },
  reasoning: ['连点只出现在点了重置之后', '按钮没有置灰，也没有提示'],
  user_impact: { description: '约四成点过重置的会话会连点' },
  acceptance: { metric: 'repeat_click_rate', target: 0.1, how_to_measure: '跑用户行为模拟器' },
}

/** 每道工序的默认产出：都合法，能一路走到头。 */
export const DEFAULTS: Readonly<Record<string, Handler>> = {
  discover: () => ok({ summary: '埋点里有一类异常', candidates: [{ id: 'C1', title: '重置按钮点了没反应', preliminary: 'likely' }] }, 'session-discover'),
  investigate: () => ok(EVIDENCE_REPORT),
  verify: () => ok({ verdict: 'confirmed', basis: ['日志里同一会话 1 秒内连点 3 次'], new_evidence: [] }),
  intake: () =>
    ok({
      approach: '先留证再改代码',
      assignments: [
        { step: 'baseline', expert: 'qa', brief: '跑模拟器留改前证据', done_when: '有 baseline.json' },
        { step: 'plan', expert: 'planner', brief: '出方案' },
        { step: 'code', expert: 'developer', brief: '按方案改代码' },
      ],
    }),
  baseline: (request, world) => {
    world.files.set(specFile(request, 'evidence/baseline.json'), JSON.stringify({ repeat_click_rate: 0.47 }))
    return ok({ phase: 'baseline', metric: 'repeat_click_rate', value: 0.47, evidence_file: `specs/${request.run.id}/evidence/baseline.json` })
  },
  plan: (request, world) => {
    world.files.set(specFile(request, 'spec.md'), '# 方案')
    return ok({ summary: '没有可重置项时把按钮置灰', files: [`specs/${request.run.id}/spec.md`] })
  },
  code: (request, world) => {
    world.files.set(join(request.domain.projects[0]?.dir ?? PROJECT, 'src/list-page.js'), 'export const fixed = true\n')
    return ok({ summary: '改了重置按钮的置灰逻辑', files: ['src/list-page.js'] })
  },
  'self-check': () => ok({ passed: true, detail: '12 passed' }),
  publish: () => ok({ ref: 'main' }),
}

export const LOOP_YAML = `
id: hotl-e2e
name: 端到端交付
summary: 从问题发现走到发布
entries:
  - { id: manual, title: 手动, enabled: true }
  - { id: im, title: IM, enabled: true }
  - { id: scheduled, title: 定时, enabled: false, note: 这版只有概念入口 }
  - { id: webhook, title: webhook, enabled: false, note: 这版只有概念入口 }
stages:
  - { id: discover, title: 问题发现 }
  - { id: verify, title: 问题核实 }
  - { id: deliver, title: 交付 }
lines:
  - { id: main, title: 主线 }
  - { id: delivery, title: 交付线, team: team-delivery }
steps:
  - id: discover
    kind: work
    stage: discover
    line: main
    title: 异常清单到候选问题
    executor: discoverer
    output: { schema: candidates, file: candidates.json }
    confirm: [output-schema, workspace-unchanged]
  - id: investigate
    kind: work
    stage: verify
    line: main
    title: 排查出证据链
    executor: investigator
    output: { schema: evidence-report, file: evidence-report.json }
    confirm: [output-schema, evidence-gate, workspace-unchanged]
  - id: verify
    kind: work
    stage: verify
    line: main
    title: 核查三态
    executor: verifier
    output: { schema: verdict, file: verdict.json }
    confirm: [output-schema, verdict, verdict-discipline, workspace-unchanged]
  - { id: gate-problem, kind: gate, stage: verify, line: main, title: 人工一, human: 问题成立吗, on_reject: close }
  - id: intake
    kind: work
    stage: deliver
    line: delivery
    title: 接单出派活单
    executor: leader
    output: { schema: dispatch-order, file: dispatch-order.json }
    confirm: [output-schema, dispatch]
  - id: baseline
    kind: work
    stage: deliver
    line: delivery
    title: 改前留证
    executor: { member: [qa] }
    output: { schema: metric, file: baseline.json }
    confirm: [output-schema, metrics-match]
  - id: plan
    kind: work
    stage: deliver
    line: delivery
    title: 方案与任务
    executor: { member: [planner] }
    output: { schema: plan, file: plan.json }
    confirm: [output-schema, files-exist]
  - { id: gate-plan, kind: gate, stage: deliver, line: delivery, title: 人工二, human: PRD 发布吗, on_reject: { goto: intake, max: 2 } }
  - id: code
    kind: work
    stage: deliver
    line: delivery
    title: 编码
    executor: { member: [developer] }
    output: { schema: change, file: change.json }
    confirm: [output-schema, files-exist]
  - id: self-check
    kind: work
    stage: deliver
    line: delivery
    title: 自检
    executor: system:run-tests
    output: { schema: test-report, file: test-report.json }
    confirm: [output-schema, tests-pass]
    on_fail: { goto: code, max: 2 }
  - { id: gate-verify, kind: gate, stage: deliver, line: delivery, title: 人工三, human: 验证通过吗, on_reject: { goto: code, max: 1 } }
  - id: publish
    kind: work
    stage: deliver
    line: delivery
    title: 发布
    executor: system:publish
    output: { schema: publish, file: publish.json }
    confirm: [output-schema]
`

const text = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`

/** 一套合法的域文件。想测"定义写错"的情况，先拿它再改。 */
export function domainFiles(loop: string = LOOP_YAML): Map<string, string> {
  const files = new Map<string, string>()
  const put = (rel: string, content: string): void => void files.set(join(ROOT, rel), content)
  put('domain.json', text({ name: 'list-page', title: '列表页', l0: { skills: '../../l0/skills' }, projects: [{ id: 'list-page-demo', path: 'projects/list-page-demo', repo: 'zn-demo-list-page' }] }))
  put('projects/list-page-demo/package.json', text({ name: 'list-page-demo', private: true }))
  put('loops/hotl-e2e.yaml', loop.trimStart())

  const expert = (id: string, name: string, access: 'read' | 'write'): void => {
    put(`experts/${id}/expert.json`, text({ id, name, access }))
    put(`experts/${id}/AGENTS.md`, `# ${name}\n\n你是${name}。\n`)
  }
  expert('discoverer', '问题发现', 'read')
  expert('investigator', '问题排查', 'read')
  expert('verifier', '核查', 'read')
  expert('planner', '需求设计', 'write')
  expert('developer', '需求开发', 'write')
  expert('qa', '验收', 'write')
  put('teams/team-delivery/team.json', text({ id: 'team-delivery', name: '交付Agent', bot: { mention: '交付Agent' }, members: ['planner', 'developer', 'qa'] }))
  put('teams/team-delivery/leader/leader.json', text({ id: 'team-delivery', name: '交付Agent', access: 'write' }))
  put('teams/team-delivery/leader/AGENTS.md', '# 团长\n\n你接单、派活、收口。\n')

  put('schemas/candidates.json', text({ type: 'object', properties: { summary: { type: 'string' }, candidates: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' }, preliminary: { type: 'string', enum: ['likely', 'possible', 'unlikely'] } }, required: ['id', 'title', 'preliminary'] } } }, required: ['candidates'] }))
  put('schemas/verdict.json', text({ type: 'object', properties: { verdict: { type: 'string', enum: ['confirmed', 'false-positive', 'evidence-insufficient'] }, basis: { type: 'array', items: { type: 'string' } }, new_evidence: { type: 'array', items: { type: 'string' } } }, required: ['verdict'] }))
  put(
    'schemas/evidence-report.json',
    text({
      type: 'object',
      properties: {
        problem: { type: 'string' },
        log_evidence: { type: 'array', items: { type: 'object', properties: { source: { type: 'string' }, excerpt: { type: 'string' } }, required: ['excerpt'] } },
        code_location: { type: 'object', properties: { file: { type: 'string' }, lines: { type: 'string' } }, required: ['file'] },
        reasoning: { type: 'array', items: { type: 'string' } },
        user_impact: { type: 'object', properties: { description: { type: 'string' } }, required: ['description'] },
        acceptance: { type: 'object', properties: { metric: { type: 'string' }, target: { type: 'number' }, how_to_measure: { type: 'string' } }, required: ['metric', 'target'] },
      },
      required: ['log_evidence', 'code_location', 'reasoning', 'user_impact', 'acceptance'],
    }),
  )
  put('schemas/dispatch-order.json', text({ type: 'object', properties: { approach: { type: 'string' }, assignments: { type: 'array', items: { type: 'object', properties: { step: { type: 'string' }, expert: { type: 'string' }, brief: { type: 'string' }, done_when: { type: 'string' } }, required: ['step', 'expert', 'brief'] } } }, required: ['assignments'] }))
  put('schemas/metric.json', text({ type: 'object', properties: { phase: { type: 'string' }, metric: { type: 'string' }, value: { type: 'number' }, target: { type: 'number' }, evidence_file: { type: 'string' } }, required: ['metric', 'value', 'evidence_file'] }))
  const filesSchema = { type: 'object', properties: { summary: { type: 'string' }, files: { type: 'array', items: { type: 'string' } } }, required: ['summary', 'files'] }
  put('schemas/plan.json', text(filesSchema))
  put('schemas/change.json', text(filesSchema))
  put('schemas/test-report.json', text({ type: 'object', properties: { passed: { type: 'boolean' }, detail: { type: 'string' } }, required: ['passed'] }))
  put('schemas/publish.json', text({ type: 'object', properties: { ref: { type: 'string' } }, required: ['ref'] }))
  return files
}

export async function loadFixture(loop: string = LOOP_YAML): Promise<DomainBundle> {
  return loadDomain(ROOT, new MemoryIo(domainFiles(loop)))
}

export interface Harness {
  readonly domain: DomainBundle
  readonly world: FakeWorkspace
  readonly store: MemoryStore
  readonly engine: LoopEngine
  /** 给某道工序换一个执行者。 */
  on(step: string, handler: Handler): void
  /** 某道工序被调了几次。 */
  calls(step: string): number
  start(entry?: 'manual' | 'im'): Promise<LoopRun>
  settle(runId?: string): Promise<LoopRun>
  /** 等到某道工序开始加工（用来测加工中发生的事）。 */
  untilRunning(step: string): Promise<StepRequest>
  events(runId?: string): string[]
}

export async function createHarness(options: { loop?: string; abortGraceMs?: number; files?: Map<string, string>; missing?: readonly string[] } = {}): Promise<Harness> {
  const domain = await loadDomain(ROOT, new MemoryIo(options.files ?? domainFiles(options.loop)))
  const world = new FakeWorkspace()
  world.files.set(join(PROJECT, 'src/list-page.js'), 'export const app = () => 1\n')
  const store = new MemoryStore()
  const handlers = new Map<string, Handler>()
  const counts = new Map<string, number>()
  const running = new Map<string, (request: StepRequest) => void>()
  let time = 1_700_000_000_000
  const engine = new LoopEngine({
    workspace: world,
    clock: () => (time += 1000),
    ...(options.abortGraceMs === undefined ? {} : { abortGraceMs: options.abortGraceMs }),
    resolveExecutor: (step) => {
      if (options.missing?.includes(step.id)) return undefined
      const handler = handlers.get(step.id) ?? DEFAULTS[step.id]
      if (handler === undefined) return undefined
      return {
        run: async (request) => {
          counts.set(step.id, (counts.get(step.id) ?? 0) + 1)
          running.get(step.id)?.(request)
          return handler(request, world)
        },
      }
    },
  })
  engine.attach(domain, store)
  return {
    domain,
    world,
    store,
    engine,
    on: (step, handler) => void handlers.set(step, handler),
    calls: (step) => counts.get(step) ?? 0,
    start: (entry = 'manual') => engine.start({ domain: domain.def.name, loopId: 'hotl-e2e', entry }),
    settle: async (runId = 'RUN-0001') => {
      const run = await engine.settled(domain.def.name, runId)
      if (run === undefined) throw new Error(`没有运行 ${runId}`)
      return run
    },
    untilRunning: (step) => new Promise<StepRequest>((resolve) => running.set(step, resolve)),
    events: (runId) => store.events.filter((event) => runId === undefined || event.runId === runId).map((event) => event.type),
  }
}

export const stepOf = (run: LoopRun, step: string): LoopRun['steps'][number] => {
  const state = run.steps.find((item) => item.id === step)
  if (state === undefined) throw new Error(`没有工序 ${step}`)
  return state
}
