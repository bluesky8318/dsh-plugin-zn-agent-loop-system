/**
 * 执行器单测：任务说明怎么拼、专家怎么装配成 preset、系统工序都做了什么、
 * 子代理的结果怎么翻译成工序产出。宿主一律用替身。
 */
import { lstat, mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { LoopRun, StepState } from '../src/shared/types.ts'
import { agentExecutor, assignmentFor, pickExpert } from '../src/exec/agent-executor.ts'
import { createResolver } from '../src/exec/index.ts'
import { buildPrompt, dispatchRoster } from '../src/exec/prompt.ts'
import { expertPreset, presetIdFor, type PresetDefinition } from '../src/exec/presets.ts'
import { DshExpertRunner, activityOf, summarizeArgs, type ChildResult, type HostFaces, type SessionEventLike } from '../src/exec/runner.ts'
import { materializeSkills } from '../src/exec/skills.ts'
import { registerSpecRow, systemExecutor } from '../src/exec/system-steps.ts'
import { loadDomain } from '../src/loop/domain.ts'
import { createRun } from '../src/loop/model.ts'
import type { StepRequest } from '../src/loop/ports.ts'
import type { WorkStepDef } from '../src/loop/schema.ts'
import { LOOP_YAML, MemoryIo, ROOT, domainFiles, loadFixture } from './helpers.ts'

const DOMAIN = 'list-page'

async function fixture(loopYaml = LOOP_YAML) {
  const domain = await loadDomain(ROOT, new MemoryIo(domainFiles(loopYaml)))
  const loop = domain.loops.get('hotl-e2e')!
  const requestFor = (stepId: string, patch: Partial<LoopRun> = {}): StepRequest => {
    const step = loop.steps.find((item) => item.id === stepId)
    if (step?.kind !== 'work') throw new Error(`没有工序 ${stepId}`)
    const run = { ...createRun({ id: 'RUN-0001', loop, domain: DOMAIN, entry: 'manual', iteration: 1, title: '重置按钮点了没反应', now: 1 }), ...patch }
    return { run, step, loop, domain, runDir: join(ROOT, '.loop/runs/RUN-0001'), onActivity: () => undefined, signal: new AbortController().signal }
  }
  return { domain, loop, requestFor }
}

describe('任务说明', () => {
  it('把工序、工件、输入、派活说明和检查项都交代清楚', async () => {
    const { domain, requestFor } = await fixture()
    const world = { exists: async (path: string) => path.endsWith('anomalies.json'), readFile: async () => undefined, writeFile: async () => undefined, run: async () => ({ code: 1, stdout: '', stderr: '' }), changes: async () => [] }
    const investigate = requestFor('investigate', {
      title: '重置按钮点了没反应',
      context: { candidate: { id: 'C1', title: '重置按钮点了没反应' }, target: { metric: 'repeat_click_rate', value: 0.1, how_to_measure: '跑用户行为模拟器' } },
    })
    const prompt = await buildPrompt({
      run: investigate.run,
      step: { ...investigate.step, inputs: ['signals/anomalies.json', 'logs/nope.log'] },
      loop: investigate.loop,
      domain,
      expert: domain.experts.get('investigator')!,
      schema: domain.schemas.get('evidence-report')!,
      workspace: world,
      runDir: investigate.runDir,
    })
    expect(prompt).toContain('# 任务：排查出证据链')
    expect(prompt).toContain('- 运行号（也是这张单的单号）：RUN-0001')
    expect(prompt).toContain('- 候选问题：重置按钮点了没反应（C1）')
    expect(prompt).toContain('- 验收指标：repeat_click_rate 不高于 0.1（怎么量：跑用户行为模拟器）')
    expect(prompt).toContain(`- 域目录（你的工作目录）：${ROOT}`)
    expect(prompt).toContain('- 业务项目 list-page-demo：projects/list-page-demo')
    expect(prompt).toContain('- 运行目录：.loop/runs/RUN-0001')
    expect(prompt).toContain('- signals/anomalies.json\n- logs/nope.log（找不到这个文件）')
    expect(prompt).toContain('这是只读工序：不要新建、修改、删除任何文件')
    expect(prompt).toContain('- 证据门禁：')
    expect(prompt).toContain('"acceptance"')

    // 子专家工序带着团长的派活说明；输入可以指向另一道工序的产出
    const plan = requestFor('plan', { context: { assignments: { plan: { step: 'plan', expert: 'planner', brief: '方案写短一点', done_when: '有 spec.md' } } } })
    const assignment = assignmentFor(plan)
    const planPrompt = await buildPrompt({
      run: plan.run,
      step: { ...plan.step, inputs: ['step:investigate', 'step:nope'] },
      loop: plan.loop,
      domain,
      expert: domain.experts.get('planner')!,
      schema: domain.schemas.get('plan')!,
      workspace: { ...world, exists: async (path: string) => path.endsWith('evidence-report.json') },
      runDir: plan.runDir,
      ...(assignment === undefined ? {} : { assignment }),
    })
    expect(planPrompt).toContain('- 要做什么：方案写短一点')
    expect(planPrompt).toContain('- 做完的标准：有 spec.md')
    expect(planPrompt).toContain('- 工序「排查出证据链」的产出：.loop/runs/RUN-0001/evidence-report.json')
    expect(planPrompt).toContain('- step:nope（没有这道工序）')
    expect(planPrompt).toContain('需要落盘的文件写在域目录里（比如 specs/RUN-0001/）')
  })

  it('重试和返修时，把上一次没通过的原因写进任务说明', async () => {
    const { domain, requestFor } = await fixture()
    const world = { exists: async () => false, readFile: async () => undefined, writeFile: async () => undefined, run: async () => ({ code: 1, stdout: '', stderr: '' }), changes: async () => [] as string[] }
    const request = requestFor('code')
    const withHistory = (id: string, outcome: 'done' | 'failed' | 'rejected', endedAt: number, detail = ''): StepState => ({
      ...request.run.steps.find((step) => step.id === id)!,
      history: [{ attempt: 1, startedAt: endedAt - 1, endedAt, outcome, ...(detail === '' ? {} : { detail }) }],
    })
    const rework = (...history: StepState[]) => ({ ...request.run, steps: request.run.steps.map((step) => history.find((item) => item.id === step.id) ?? step) })
    const promptOf = (run: LoopRun) =>
      buildPrompt({ run, step: request.step, loop: request.loop, domain, expert: domain.experts.get('developer')!, schema: domain.schemas.get('change')!, workspace: world, runDir: request.runDir })

    // 头一回做：没有原因可带
    const first = await promptOf(request.run)
    expect(first).not.toContain('没有通过')
    expect(first).not.toContain('为什么回到这道工序')

    // 后面的自检没过，工件被打回编码：带上自检的原因
    const back = await promptOf(rework(withHistory('code', 'done', 10), withHistory('self-check', 'failed', 20, '确认未通过：测试未通过：not ok 1 重置后应有反馈')))
    expect(back).toContain('## 为什么回到这道工序\n- 后面的工序「自检」没有通过确认：确认未通过：测试未通过：not ok 1 重置后应有反馈')
    expect(back.indexOf('## 为什么回到这道工序')).toBeLessThan(back.indexOf('## 工作现场'))

    // 自己上次没过确认、原样重试
    const retry = await promptOf(rework(withHistory('code', 'failed', 30, '确认未通过：声明的文件不存在：src/x.js（第 1 次）')))
    expect(retry).toContain('## 上一次没有通过\n- 这道工序上次没有通过确认：确认未通过：声明的文件不存在：src/x.js（第 1 次）')

    // 人在验证闸门打了回票：带上人的意见
    const rejected = await promptOf(rework(withHistory('code', 'done', 10), withHistory('self-check', 'done', 20), withHistory('gate-verify', 'rejected', 30, '打回：手工点了一遍还是能连点')))
    expect(rejected).toContain('- 人在闸门「验证通过吗」打了回票：打回：手工点了一遍还是能连点')
  })

  it('团长出派活单时，任务说明里带着团队名册和待派的工序；别的工序不带', async () => {
    const { domain, requestFor } = await fixture()
    const world = { exists: async () => false, readFile: async () => undefined, writeFile: async () => undefined, run: async () => ({ code: 1, stdout: '', stderr: '' }), changes: async () => [] as string[] }
    const intake = requestFor('intake')
    const prompt = await buildPrompt({ run: intake.run, step: intake.step, loop: intake.loop, domain, expert: domain.teams.get('team-delivery')!.leader, schema: domain.schemas.get('dispatch-order')!, workspace: world, runDir: intake.runDir })

    // 名册来自每位子专家的定义：名字、id、角色说明
    const names = ['planner', 'developer', 'qa'].map((id) => domain.experts.get(id)!)
    for (const member of names) expect(prompt).toContain(`- ${member.def.name}（${member.def.id}）：${member.def.summary}`)
    expect(prompt).toContain('## 需要派活的工序')
    // 待派的工序：接单之后每一道由子专家执行的工序，带上工序 id；团长自己的工序和系统工序不在里面
    const later = intake.loop.steps.slice(intake.loop.steps.findIndex((step) => step.id === 'intake') + 1).filter((step) => step.kind === 'work' && 'member' in step.executor)
    expect(later.length).toBeGreaterThan(0)
    for (const step of later) expect(prompt).toContain(`（${step.id}）`)
    expect(prompt.indexOf('## 需要派活的工序')).toBeLessThan(prompt.indexOf('## 交什么'))

    // 其他工序不附带名册
    expect(dispatchRoster({ ...requestFor('plan'), expert: names[0]!, schema: domain.schemas.get('plan')!, workspace: world })).toBeUndefined()
  })
})

describe('专家装配', () => {
  it('只读专家没有写文件和跑命令的工具，可写专家才有', async () => {
    const { domain } = await fixture()
    const read = expertPreset(domain, domain.experts.get('verifier')!, { skillDir: '/skills/verifier', platform: 'darwin' })
    expect(read.id).toBe('zn-loop-list-page-verifier')
    expect(read.name).toBe('核查')
    expect(read.plugins.find((row) => row.id === 'persona')).toMatchObject({ name: '@deepseek-ai/dsh-persona', config: { prefix: '# 核查\n\n你是核查。\n' } })
    expect(read.plugins.find((row) => row.id === 'tool-fs')?.config).toEqual({ read: true, readImage: true, write: false, edit: false, applyPatch: false })
    expect(read.plugins.find((row) => row.id === 'skill-filesystem')?.config).toEqual({ includeDefaultRoots: false, customSkillDirs: ['/skills/verifier'] })
    expect(read.plugins.some((row) => row.id === 'tool-bash' || row.id === 'tool-pwsh')).toBe(false)

    const write = expertPreset(domain, domain.experts.get('developer')!, { platform: 'darwin' })
    expect(write.plugins.find((row) => row.id === 'tool-fs')?.config).toMatchObject({ write: true, edit: true })
    expect(write.plugins.filter((row) => row.id === 'tool-bash' || row.id === 'tool-pwsh').map((row) => row.disabled)).toEqual([false, true])
    expect(write.plugins.some((row) => row.id === 'skill-filesystem')).toBe(false)
    expect(presetIdFor('list-page', 'team-delivery')).toBe('zn-loop-list-page-team-delivery')
  })

  it('技能选装：建符号链接指向技能真身，找不到的技能报出来', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zn-loop-skills-'))
    try {
      const skill = async (name: string, title: string): Promise<void> => {
        await mkdir(join(dir, name), { recursive: true })
        await writeFile(join(dir, name, 'SKILL.md'), `---\nname: ${title}\ndescription: 测试\n---\n# ${title}\n`)
      }
      await skill('l0/evidence-chain', '证据链')
      await skill('l0/falsify-review', '证伪复核')
      await skill('skills/list-page-log-search', '日志检索')
      const base = await loadFixture()
      const verifier = base.experts.get('verifier')!
      const domain = { ...base, root: dir, l0SkillsDir: join(dir, 'l0') }
      const expert = { ...verifier, def: { ...verifier.def, skills: { l0: ['evidence-chain', 'nope'], l1: ['list-page-log-search'] } } }

      const linked = await materializeSkills(domain, expert, join(dir, '.loop/skills'))
      expect(linked).toEqual({ dir: join(dir, '.loop/skills/verifier'), skills: ['evidence-chain', 'list-page-log-search'], missing: ['nope'] })
      expect((await lstat(join(dir, '.loop/skills/verifier/evidence-chain'))).isSymbolicLink()).toBe(true)
      expect(await readFile(join(dir, '.loop/skills/verifier/evidence-chain/SKILL.md'), 'utf8')).toContain('# 证据链')
      expect(await readFile(join(dir, '.loop/skills/verifier/list-page-log-search/SKILL.md'), 'utf8')).toContain('# 日志检索')
      await expect(stat(join(dir, '.loop/skills/verifier/nope'))).rejects.toThrow()

      // 一个技能都没选：不建目录
      expect(await materializeSkills(domain, { ...verifier, def: { ...verifier.def, skills: { l0: [], l1: [] } } }, join(dir, '.loop/skills'))).toEqual({ skills: [], missing: [] })
      await expect(stat(join(dir, '.loop/skills/verifier'))).rejects.toThrow()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('系统工序', () => {
  let dir = ''
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'zn-loop-sys-'))
  })
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('方案索引：一张单一行，重复登记只更新', async () => {
    const files = new Map<string, string>()
    const workspace = fakeWorkspace(files)
    const index = join(dir, 'specs/INDEX.md')
    await registerSpecRow(workspace, index, 'RUN-0001', '重置按钮点了没反应', '已发布', '2026-12-13')
    await registerSpecRow(workspace, index, 'RUN-0002', '标题里有 | 竖线', '已发布', '2026-12-13')
    await registerSpecRow(workspace, index, 'RUN-0001', '重置按钮点了没反应', '已交付', '2026-12-14')
    expect(files.get(index)).toBe(
      ['# 方案索引', '', '一张单一个目录：`specs/<单号>/`。方案由人写，登记由系统做。', '', '| 单号 | 标题 | 状态 | 日期 |', '| --- | --- | --- | --- |', '| RUN-0001 | 重置按钮点了没反应 | 已交付 | 2026-12-14 |', '| RUN-0002 | 标题里有 \\| 竖线 | 已发布 | 2026-12-13 |', ''].join('\n'),
    )
  })

  it('建单：方案文件在才登记，登记在 specs/INDEX.md', async () => {
    const { requestFor } = await fixture()
    const files = new Map<string, string>()
    const workspace = fakeWorkspace(files)
    const create = systemExecutor('create-work-item', { workspace, now: () => Date.UTC(2026, 11, 13) })
    const request = requestFor('publish', { context: {} })
    const step = { ...request.step, executor: { system: 'create-work-item' as const } }
    expect(await create.run({ ...request, step })).toMatchObject({ ok: false, error: '方案文件 specs/RUN-0001/spec.md 还不存在：需求设计要先把方案写出来' })

    files.set(join(ROOT, 'specs/RUN-0001/spec.md'), '# 方案')
    const outcome = await create.run({ ...request, step })
    expect(outcome).toMatchObject({ ok: true, output: { id: 'RUN-0001', title: '重置按钮点了没反应', spec_dir: 'specs/RUN-0001', status: 'published', files: ['specs/RUN-0001/work-item.json', 'specs/INDEX.md'] } })
    expect(files.get(join(ROOT, 'specs/INDEX.md'))).toContain('| RUN-0001 | 重置按钮点了没反应 | 已发布 | 2026-12-13 |')
    expect(JSON.parse(files.get(join(ROOT, 'specs/RUN-0001/work-item.json')) ?? '{}')).toMatchObject({ id: 'RUN-0001', status: 'published', entry: 'manual' })
  })

  it('业务项目没挂上：提示先跑 setup-demo.sh', async () => {
    const files = domainFiles()
    files.delete(join(ROOT, 'projects/list-page-demo/package.json'))
    const domain = await loadDomain(ROOT, new MemoryIo(files))
    const loop = domain.loops.get('hotl-e2e')!
    const run = createRun({ id: 'RUN-0001', loop, domain: DOMAIN, entry: 'manual', iteration: 1, title: 't', now: 1 })
    const step = loop.steps.find((item) => item.id === 'publish')!
    if (step.kind !== 'work') throw new Error('夹具不对')
    const request: StepRequest = { run, step: { ...step, executor: { system: 'publish' } }, loop, domain, runDir: join(ROOT, '.loop/runs/RUN-0001'), onActivity: () => undefined, signal: new AbortController().signal }
    const workspace = fakeWorkspace(new Map<string, string>())
    for (const name of ['run-tests', 'ship', 'publish', 'measure'] as const) {
      expect(await systemExecutor(name, { workspace }).run({ ...request, step: { ...request.step, executor: { system: name } } })).toMatchObject({ ok: false, error: '还没有挂上业务项目：先在域目录里跑 scripts/setup-demo.sh' })
    }
    expect(workspace.commands).toHaveLength(0)
  })

  it('发版：在修复分支上提交，返修后再发版不把修复分支当主干', async () => {
    const { domain, requestFor } = await fixture()
    const files = new Map<string, string>()
    const workspace = fakeWorkspace(files)
    const project = domain.projects[0]!.dir
    const step = { ...requestFor('publish').step, executor: { system: 'ship' as const } }
    const request = requestFor('publish')
    const ship = systemExecutor('ship', { workspace, now: () => Date.UTC(2026, 11, 13) })

    workspace.git.branch = 'main'
    workspace.git.dirty = true
    expect(await ship.run({ ...request, step })).toMatchObject({ ok: true, output: { base: 'main', branch: 'fix/run-0001', commit: 'a1b2c3d', changed: ['src/list-page.js'] } })
    expect(workspace.git.log).toEqual([
      'rev-parse --abbrev-ref HEAD',
      'rev-parse --abbrev-ref HEAD',
      'rev-parse --verify --quiet fix/run-0001',
      'checkout -b fix/run-0001',
      'add -A',
      'commit -m RUN-0001 重置按钮点了没反应',
      'rev-parse --short HEAD',
      'show --name-only --pretty=format: HEAD',
    ])
    expect(JSON.parse(files.get(join(ROOT, 'specs/RUN-0001/release.json')) ?? '{}')).toMatchObject({ id: 'RUN-0001', base: 'main', branch: 'fix/run-0001', commit: 'a1b2c3d', released_at: '2026-12-13T00:00:00.000Z' })

    // 返修后第二次发版：已经在修复分支上，主干从上一次的发版记录里读
    workspace.git.log = []
    expect(await ship.run({ ...request, step })).toMatchObject({ ok: true, output: { base: 'main', branch: 'fix/run-0001' } })
    expect(workspace.git.log.slice(0, 2)).toEqual(['rev-parse --abbrev-ref HEAD', 'add -A'])

    // 没有可提交的改动
    workspace.git.dirty = false
    workspace.git.log = []
    expect(await ship.run({ ...request, step })).toMatchObject({ ok: false, error: '编码工序没有留下可提交的改动，没东西可发版' })
    expect(workspace.commands.every((call) => call.cwd === project)).toBe(true)
  })

  it('发布：合回本地主干，写发布记录；没发过版就发布不了', async () => {
    const { requestFor } = await fixture()
    const files = new Map<string, string>()
    const workspace = fakeWorkspace(files)
    const step = { ...requestFor('publish').step, executor: { system: 'publish' as const } }
    const request = requestFor('publish')
    const publish = systemExecutor('publish', { workspace, now: () => Date.UTC(2026, 11, 13) })
    expect(await publish.run({ ...request, step })).toMatchObject({ ok: false, error: '找不到发版记录 specs/RUN-0001/release.json：先发版' })

    files.set(join(ROOT, 'specs/RUN-0001/release.json'), JSON.stringify({ id: 'RUN-0001', base: 'main', branch: 'fix/run-0001', commit: 'a1b2c3d' }))
    workspace.git.branch = 'fix/run-0001'
    expect(await publish.run({ ...request, step })).toMatchObject({ ok: true, output: { base: 'main', branch: 'fix/run-0001', commit: 'a1b2c3d', files: ['specs/RUN-0001/publish.json', 'specs/INDEX.md'] } })
    expect(workspace.git.log).toEqual(['checkout main', 'merge --no-ff fix/run-0001 -m RUN-0001 重置按钮点了没反应：验证通过，合入 main', 'rev-parse --short HEAD'])
    expect(JSON.parse(files.get(join(ROOT, 'specs/RUN-0001/publish.json')) ?? '{}')).toMatchObject({ base: 'main', branch: 'fix/run-0001', merge_commit: 'a1b2c3d' })
    // 方案索引的状态由系统改：发布即交付
    expect(files.get(join(ROOT, 'specs/INDEX.md'))).toContain('| RUN-0001 | 重置按钮点了没反应 | 已交付 | 2026-12-13 |')
  })

  it('自检和复测：命令在业务项目里跑，复测的指标从留证目录读', async () => {
    const { requestFor } = await fixture()
    const files = new Map<string, string>()
    const workspace = fakeWorkspace(files)
    const target = { metric: 'repeatClickRate', value: 0.1 }
    const request = requestFor('publish', { context: { target } })

    const tests = systemExecutor('run-tests', { workspace })
    workspace.git.dirty = true
    expect(await tests.run({ ...request, step: { ...request.step, executor: { system: 'run-tests' } } })).toMatchObject({ ok: true, output: { passed: true, command: 'npm test', detail: '# tests 12\n# pass 12\n# fail 0' } })
    workspace.git.dirty = false
    expect(await tests.run({ ...request, step: { ...request.step, executor: { system: 'run-tests' }, command: 'npm run test:unit' } })).toMatchObject({ ok: true, output: { passed: false, command: 'npm run test:unit' } })

    const measure = systemExecutor('measure', { workspace })
    const step = { ...request.step, executor: { system: 'measure' as const } }
    expect(await measure.run({ ...request, step, run: { ...request.run, context: {} } })).toMatchObject({ ok: false, error: '证据报告里没有验收指标，不知道复测要量什么' })
    const outcome = await measure.run({ ...request, step })
    expect(outcome).toMatchObject({ ok: true, output: { metric: 'repeatClickRate', value: 0, target: 0.1, evidence_file: 'specs/RUN-0001/evidence/after-publish/metrics.json' } })
    expect(workspace.commands.at(-1)?.args.at(-1)).toContain(`--out '${join(ROOT, 'specs/RUN-0001/evidence/after-publish')}'`)
  })

  it('系统工序自己出错也只算这道工序失败', async () => {
    const { requestFor } = await fixture()
    const files = new Map<string, string>()
    files.set(join(ROOT, 'specs/RUN-0001/spec.md'), '# 方案')
    const workspace = fakeWorkspace(files)
    workspace.crash = new Error('磁盘满了')
    const request = requestFor('publish')
    expect(await systemExecutor('create-work-item', { workspace }).run({ ...request, step: { ...request.step, executor: { system: 'create-work-item' } } })).toMatchObject({ ok: false, error: '系统工序 create-work-item 自己出错了：磁盘满了' })
  })
})

describe('专家执行者', () => {
  it('这道工序交给谁', async () => {
    const { domain, requestFor } = await fixture()
    expect(pickExpert(requestFor('discover'))).toBe(domain.experts.get('discoverer'))
    const leader = requestFor('intake')
    expect(pickExpert(leader)).toBe(domain.teams.get('team-delivery')?.leader)
    const assigned = requestFor('plan', { context: { assignments: { plan: { step: 'plan', expert: 'planner', brief: '出方案' } } } })
    expect(pickExpert(assigned)).toBe(domain.experts.get('planner'))
    expect(pickExpert(requestFor('plan', { context: {} }))).toBeUndefined()
    const wrong = requestFor('plan', { context: { assignments: { plan: { step: 'plan', expert: 'developer', brief: '' } } } })
    expect(pickExpert(wrong)).toBeUndefined()
    expect(assignmentFor(assigned)).toEqual({ step: 'plan', expert: 'planner', brief: '出方案' })
    expect(assignmentFor(leader)).toBeUndefined()
  })

  it('工序翻成任务交给 runner；没派人、没契约都说清楚', async () => {
    const { requestFor } = await fixture()
    const calls: unknown[] = []
    const runner = { run: async (task: unknown) => (calls.push(task), { ok: true, output: { verdict: 'confirmed' }, sessionId: 'child-1' }) }
    const executor = agentExecutor({ runner, workspace: fakeWorkspace(new Map<string, string>()) })
    const outcome = await executor.run(requestFor('verify'))
    expect(outcome).toEqual({ ok: true, output: { verdict: 'confirmed' }, sessionId: 'child-1' })
    expect(calls[0]).toMatchObject({ label: 'RUN-0001 · 核查三态', presetId: 'zn-loop-list-page-verifier', cwd: ROOT, transcriptFile: join(ROOT, '.loop/runs/RUN-0001/verify.transcript.md') })
    expect((calls[0] as { prompt: string }).prompt).toContain('# 任务：核查三态')

    expect(await executor.run(requestFor('plan', { context: {} }))).toMatchObject({ ok: false, error: '这道工序没有对应的专家：团长的派活单里没派，或派的人不在候选里' })
  })

  it('子代理的四种收场', async () => {
    const files = new Map<string, string>()
    const cases: [ChildResult, Record<string, unknown>][] = [
      [{ output: [], structured: { verdict: 'confirmed' }, stopReason: 'completed' }, { ok: true, output: { verdict: 'confirmed' } }],
      [{ output: [{ type: 'text', text: '我觉得可以' }], stopReason: 'completed' }, { ok: false, error: '专家没有按契约交回结构化产出', text: '我觉得可以' }],
      [{ output: [], stopReason: 'error', diagnostic: 'preset not found' }, { ok: false, error: '专家没有跑起来：preset not found' }],
      [{ output: [], stopReason: 'aborted' }, { ok: false, error: '专家被中止' }],
    ]
    for (const [result, expected] of cases) {
      const host = new FakeHost()
      const runner = new DshExpertRunner(host, { workspace: fakeWorkspace(files) })
      const pending = runner.run({ label: 'RUN-0001 · 核查', presetId: 'p', cwd: ROOT, prompt: '任务', signal: new AbortController().signal, onActivity: () => undefined })
      await host.started
      host.child.resolve(result)
      expect(await pending).toEqual({ ...expected, sessionId: host.child.input.childId })
      expect(host.child.disposed).toBe(true)
      expect(host.createdRoots).toEqual([ROOT])
    }
  })

  it('实时汇报和对话记录来自子会话的事件', async () => {
    const files = new Map<string, string>()
    const host = new FakeHost()
    const workspace = fakeWorkspace(files)
    const activities: string[] = []
    const runner = new DshExpertRunner(host, { workspace, now: () => Date.UTC(2026, 11, 13, 1, 2, 3) })
    const pending = runner.run({ label: 'RUN-0001 · 排查', presetId: 'p', cwd: ROOT, prompt: '查日志', signal: new AbortController().signal, onActivity: (text) => void activities.push(text), transcriptFile: join(ROOT, '.loop/runs/RUN-0001/investigate.transcript.md') })
    await host.started
    host.emit('别的会话', { type: 'tool/call', data: { name: 'read', arguments: '{"path":"nope"}' } })
    host.emit(host.child.input.childId, { type: 'step/start', data: { step: 1 } })
    host.emit(host.child.input.childId, { type: 'tool/call', data: { name: 'read', arguments: JSON.stringify({ path: 'logs/app.log' }) } })
    host.emit(host.child.input.childId, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: ' 连点出现\n在 重置之后 ' }] } } })
    host.emit(host.child.input.childId, { type: 'tool/result', data: { error: { code: 'ENOENT' } } })
    host.child.resolve({ output: [], structured: {}, stopReason: 'completed' })
    await pending
    expect(activities).toEqual(['思考中（第 1 步）', '调用 read：logs/app.log', '回复：连点出现 在 重置之后'])
    const transcript = files.get(join(ROOT, '.loop/runs/RUN-0001/investigate.transcript.md')) ?? ''
    expect(transcript).toContain(`- 子会话：${host.child.input.childId}`)
    expect(transcript).toContain('## 任务\n\n查日志')
    expect(transcript.split('\n').filter((line) => line.startsWith('- 01:02:03'))).toEqual(['- 01:02:03 思考中（第 1 步）', '- 01:02:03 调用 read：logs/app.log', '- 01:02:03 回复：连点出现 在 重置之后', '- 01:02:03 工具出错：{"code":"ENOENT"}'])
    expect(host.listeners).toBe(0)
  })

  it('拉不起子代理：错误原样带回，对话记录照样落盘', async () => {
    const files = new Map<string, string>()
    const host = new FakeHost()
    host.failStart = new Error('UNAUTHORIZED')
    const runner = new DshExpertRunner(host, { workspace: fakeWorkspace(files) })
    await expect(
      runner.run({ label: 'RUN-0001 · 排查', presetId: 'p', cwd: ROOT, prompt: '查日志', signal: new AbortController().signal, onActivity: () => undefined, transcriptFile: join(ROOT, '.loop/runs/x.md') }),
    ).rejects.toThrow('UNAUTHORIZED')
    expect(files.get(join(ROOT, '.loop/runs/x.md'))).toContain('（没有记录到过程）')
    expect(host.listeners).toBe(0)
  })

  it('装配表：系统工序给系统执行者，其余给专家', async () => {
    const { loop, domain } = await fixture()
    const work = (id: string): WorkStepDef => {
      const step = loop.steps.find((item) => item.id === id)
      if (step?.kind !== 'work') throw new Error(`没有工序 ${id}`)
      return step
    }
    const resolver = createResolver({ runner: { run: async () => ({ ok: true, output: {} }) }, workspace: fakeWorkspace(new Map()) })
    const agent = resolver(work('code'), domain)
    expect(resolver(work('self-check'), domain)).toBeDefined()
    expect(resolver(work('self-check'), domain)).not.toBe(agent)
    expect(resolver(work('self-check'), domain)).toBe(resolver(work('self-check'), domain))
    expect(resolver(work('publish'), domain)).not.toBe(resolver(work('self-check'), domain))
    expect(resolver(work('intake'), domain)).toBe(agent)
    expect(resolver(work('discover'), domain)).toBe(agent)
  })

  it('一行字的提炼', () => {
    expect(summarizeArgs(JSON.stringify({ command: 'grep reset logs/app.log', timeout: 5 }))).toBe('grep reset logs/app.log')
    expect(summarizeArgs('not json')).toBe('not json')
    expect(summarizeArgs(JSON.stringify({ a: 1 }))).toBe('{"a":1}')
    expect(activityOf({ type: 'assistant/message', data: { message: { content: [{ type: 'tool-call' }] } } })).toBeUndefined()
    expect(activityOf({ type: 'turn/end', data: {} })).toBeUndefined()
  })
})

/** 工作区替身：文件放内存，命令按 sh / git 两种口径应付。 */
function fakeWorkspace(files: Map<string, string>) {
  const workspace = {
    files,
    commands: [] as { command: string; args: readonly string[]; cwd: string }[],
    git: { branch: 'main', branches: new Set(['main']), dirty: false, log: [] as string[], head: 'a1b2c3d' },
    crash: undefined as Error | undefined,
    exists: async (path: string): Promise<boolean> => files.has(path),
    readFile: async (path: string): Promise<string | undefined> => files.get(path),
    writeFile: async (path: string, content: string): Promise<void> => {
      if (workspace.crash !== undefined) throw workspace.crash
      files.set(path, content)
    },
    run: async (command: string, args: readonly string[], cwd: string, _timeout?: number) => {
      if (workspace.crash !== undefined) throw workspace.crash
      // git 记去掉提交人身份之后的真实参数
      const plain = command === 'git' ? args.filter((arg, index) => arg !== '-c' && args[index - 1] !== '-c') : args
      workspace.commands.push({ command, args, cwd })
      if (command === 'git') return workspaceGit(workspace, plain)
      if (command === 'sh') return shell(workspace, plain.at(-1) ?? '', cwd)
      return { code: 127, stdout: '', stderr: '' }
    },
    changes: async () => [] as string[],
  }
  return workspace
}

function workspaceGit(workspace: ReturnType<typeof fakeWorkspace>, args: readonly string[]) {
  const git = workspace.git
  const [verb, ...rest] = args
  git.log.push(args.join(' '))
  switch (verb) {
    case 'rev-parse':
      if (rest[0] === '--abbrev-ref') return { code: 0, stdout: git.branch, stderr: '' }
      if (rest[0] === '--verify') return git.branches.has(rest[1] ?? '') ? { code: 0, stdout: '', stderr: '' } : { code: 1, stdout: '', stderr: '' }
      return { code: 0, stdout: git.head, stderr: '' }
    case 'checkout': {
      const target = rest[0] === '-b' ? rest[1] : rest[0]
      if (target === undefined) return { code: 1, stdout: '', stderr: '缺分支名' }
      git.branches.add(target)
      git.branch = target
      return { code: 0, stdout: '', stderr: '' }
    }
    case 'commit':
      return git.dirty ? { code: 0, stdout: '', stderr: '[fix/run-0001 abc] 提交' } : { code: 1, stdout: '', stderr: 'nothing to commit' }
    case 'show':
      return { code: 0, stdout: 'src/list-page.js', stderr: '' }
    case 'merge':
      return { code: 0, stdout: 'Merge made', stderr: '' }
    default:
      return { code: 0, stdout: '', stderr: '' }
  }
}

/** 应付两条命令：npm test 看当前有没有改动，模拟器把指标写进 --out 目录。 */
function shell(workspace: ReturnType<typeof fakeWorkspace>, line: string, cwd: string) {
  if (line.startsWith('npm test')) return workspace.git.dirty ? { code: 0, stdout: '# tests 12\n# pass 12\n# fail 0', stderr: '' } : { code: 1, stdout: '# tests 12\n# pass 11\n# fail 1', stderr: '' }
  if (line.startsWith('npm run test:unit')) return { code: 1, stdout: 'not ok', stderr: '' }
  const out = /--out '([^']+)'/.exec(line)?.[1]
  if (out !== undefined) {
    workspace.files.set(join(out, 'metrics.json'), JSON.stringify({ repeatClickRate: 0 }))
    return { code: 0, stdout: '', stderr: '' }
  }
  void cwd
  return { code: 1, stdout: '', stderr: '不认识的命令' }
}

/** 宿主替身：只有一个子代理位，结果由测试决定。 */
class FakeHost implements HostFaces {
  readonly presets: PresetDefinition[] = []
  readonly createdRoots: string[] = []
  readonly handlers = new Set<(sessionId: string, event: SessionEventLike) => void>()
  failStart: Error | undefined
  child!: { input: { childId: string }; resolve(result: ChildResult): void; disposed: boolean }
  private markStarted!: () => void
  /** 子代理已经起来。 */
  readonly started: Promise<void> = new Promise((resolve) => {
    this.markStarted = resolve
  })

  createRoot = async (cwd: string) => {
    this.createdRoots.push(cwd)
    return { parent: { id: `root:${cwd}` }, dispose: async () => undefined }
  }
  registerPreset = async (definition: PresetDefinition): Promise<void> => {
    this.presets.push(definition)
  }
  startChild = async (input: { childId: string }): Promise<{ childId: string; result: Promise<ChildResult>; dispose(): Promise<void> }> => {
    if (this.failStart !== undefined) throw this.failStart
    let resolve!: (result: ChildResult) => void
    const result = new Promise<ChildResult>((settle) => {
      resolve = settle
    })
    this.child = { input, resolve, disposed: false }
    this.markStarted()
    return {
      childId: input.childId,
      result,
      dispose: async () => {
        this.child.disposed = true
      },
    }
  }
  onSessionEvent = (handler: (sessionId: string, event: SessionEventLike) => void): (() => void) => {
    this.handlers.add(handler)
    return () => {
      this.handlers.delete(handler)
    }
  }
  emit(sessionId: string, event: SessionEventLike): void {
    for (const handler of [...this.handlers]) handler(sessionId, event)
  }
  get listeners(): number {
    return this.handlers.size
  }
}
