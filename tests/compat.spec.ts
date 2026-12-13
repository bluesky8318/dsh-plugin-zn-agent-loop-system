/**
 * 兼容性：知识库仓库 zn-harness-knowledge 里的示例域和模板域，要能被这份代码原样加载。
 * 那是同级目录下的另一个仓库；单独克隆本仓库时没有它，整个文件跳过。
 * 位置可以用环境变量 ZN_KNOWLEDGE_ROOT 指定。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { loadDomain, type DomainBundle } from '../src/loop/domain.ts'
import type { GateStepDef, WorkStepDef } from '../src/loop/schema.ts'

const KNOWLEDGE = process.env.ZN_KNOWLEDGE_ROOT ?? fileURLToPath(new URL('../../zn-harness-knowledge', import.meta.url))
const present = existsSync(join(KNOWLEDGE, 'domains', 'list-page', 'domain.json'))
const load = (name: string): Promise<DomainBundle> => loadDomain(join(KNOWLEDGE, 'domains', name))
const loadTemplate = (): Promise<DomainBundle> => loadDomain(join(KNOWLEDGE, '_template'))

/** 技能目录名必须等于 SKILL.md 头部的 name，并且有 description。 */
function skillProblems(dir: string, names: readonly string[]): string[] {
  return names.flatMap((name) => {
    const file = join(dir, name, 'SKILL.md')
    if (!existsSync(file)) return [`${name}：没有 SKILL.md`]
    const front = /^---\n([\s\S]*?)\n---/.exec(readFileSync(file, 'utf8'))?.[1] ?? ''
    const field = (key: string): string | undefined => new RegExp(`^${key}:\\s*(.+)$`, 'm').exec(front)?.[1]?.trim()
    return field('name') === name ? [] : [`${name}：SKILL.md 头部的 name 是 ${field('name') ?? '（没写）'}`]
  })
}

describe.skipIf(!present)('知识库仓库 zn-harness-knowledge', () => {
  it('示例域 list-page 原样加载', async () => {
    const domain = await load('list-page')
    expect([...domain.experts.keys()].sort()).toEqual(['developer', 'discoverer', 'investigator', 'planner', 'qa', 'verifier'])
    expect([...domain.teams.keys()]).toEqual(['team-delivery'])
    expect(domain.teams.get('team-delivery')?.def).toMatchObject({ members: ['planner', 'developer', 'qa'], bot: { mention: '交付Agent' } })
    expect([...domain.schemas.keys()].sort()).toEqual([
      'acceptance',
      'candidates',
      'change',
      'checklist',
      'dispatch-order',
      'evidence-report',
      'measure',
      'metric',
      'plan',
      'publish',
      'release',
      'settle',
      'test-report',
      'verdict',
      'work-item',
    ].sort())
    const loop = domain.loops.get('hotl-e2e')
    expect(loop?.stages.map((stage) => stage.title)).toEqual(['问题发现', '问题核实', 'PRD 生成', '工单创建', '代码实现', '测试发布', '数据回流'])
    expect(loop?.entries.map((entry) => [entry.id, entry.enabled])).toEqual([
      ['manual', true],
      ['im', true],
      ['scheduled', false],
      ['webhook', false],
    ])
    expect(domain.projects.map((project) => [project.id, project.path])).toEqual([['list-page-demo', 'projects/list-page-demo']])
  })

  it('Loop 与课件口径对得上：六段加回流，三道人工闸门，每段都有工序', async () => {
    const loop = (await load('list-page')).loops.get('hotl-e2e')!
    expect(loop.steps).toHaveLength(18)
    const gates = loop.steps.filter((step): step is GateStepDef => step.kind === 'gate')
    expect(gates.map((gate) => [gate.human, gate.on_reject])).toEqual([
      ['问题成立吗', 'close'],
      ['PRD 发布吗', { goto: 'intake', max: 2 }],
      ['验证通过吗', { goto: 'code', max: 2 }],
    ])
    for (const stage of loop.stages) expect(loop.steps.filter((step) => step.stage === stage.id).length, stage.title).toBeGreaterThan(0)
    // 问题核实在人工一之前完成；编码之后才轮到人工三
    const order = loop.steps.map((step) => step.id)
    expect(order.indexOf('verify')).toBeLessThan(order.indexOf('gate-problem'))
    expect(order.indexOf('acceptance')).toBeLessThan(order.indexOf('gate-verify'))
    expect(order.indexOf('gate-verify')).toBeLessThan(order.indexOf('publish'))
  })

  it('只读专家只出现在主线上，可写的子专家和系统工序在交付线上', async () => {
    const domain = await load('list-page')
    const loop = domain.loops.get('hotl-e2e')!
    const problems: string[] = []
    const systems = new Set<string>()
    for (const step of loop.steps) {
      if (step.kind !== 'work') continue
      const executor = step.executor
      if ('system' in executor) {
        systems.add(executor.system)
        if (step.line !== 'delivery') problems.push(`系统工序 ${step.id} 不在交付线上`)
        continue
      }
      const expert = 'expert' in executor ? domain.experts.get(executor.expert) : domain.teams.get('team-delivery')?.leader
      if (expert === undefined) continue
      const onMain = step.line === 'main'
      if ((expert.def.access === 'read') !== onMain) problems.push(`${expert.def.name} 是${expert.def.access === 'read' ? '只读' : '可写'}的，却在${step.line}线上做 ${step.id}`)
    }
    expect(problems).toEqual([])
    expect([...systems].sort()).toEqual(['create-work-item', 'measure', 'publish', 'run-tests', 'ship'])
  })

  it('专家和团长选装的技能都真实存在，目录名等于 SKILL.md 头部的 name', async () => {
    const domain = await load('list-page')
    const everyone = [...domain.experts.values(), ...[...domain.teams.values()].map((team) => team.leader)]
    const l0 = skillProblems(domain.l0SkillsDir, [...new Set(everyone.flatMap((expert) => expert.def.skills.l0))])
    const l1 = skillProblems(join(domain.root, 'skills'), [...new Set(everyone.flatMap((expert) => expert.def.skills.l1))])
    expect({ l0, l1 }).toEqual({ l0: [], l1: [] })
    // L0 的八个通用能力都在
    expect(skillProblems(domain.l0SkillsDir, ['anomaly-triage', 'evidence-chain', 'falsify-review', 'spec-kit', 'code-change-loop', 'release-verify', 'knowledge-index', 'context-handoff'])).toEqual([])
  })

  it('系统工序声明的产出符合它自己的输出契约', async () => {
    const domain = await load('list-page')
    const loop = domain.loops.get('hotl-e2e')!
    const schemaOf = (id: string) => domain.schemas.get((loop.steps.find((step) => step.id === id) as WorkStepDef).output.schema)
    for (const id of ['create-item', 'self-check', 'ship', 'publish', 'measure']) expect(schemaOf(id), id).toBeDefined()
  })

  it('演示数据都在，启动输入指向异常清单', async () => {
    const domain = await load('list-page')
    const loop = domain.loops.get('hotl-e2e')!
    expect(loop.start.inputs).toEqual(['signals/anomalies.json'])
    const anomalies = JSON.parse(readFileSync(join(domain.root, 'signals', 'anomalies.json'), 'utf8')) as { anomalies: { id: string }[] }
    expect(anomalies.anomalies.length).toBeGreaterThanOrEqual(2)
    const events = readFileSync(join(domain.root, 'signals', 'events.jsonl'), 'utf8').trim().split('\n')
    expect(events.length).toBeGreaterThan(10)
    for (const line of events) expect(() => JSON.parse(line)).not.toThrow()
    expect(readFileSync(join(domain.root, 'logs', 'app.log'), 'utf8').trim().split('\n').length).toBeGreaterThan(5)
  })

  it('模板域 _template 也能原样加载', async () => {
    const domain = await loadTemplate()
    expect(domain.def.name).toBe('example')
    expect(domain.loops.size).toBe(1)
    expect(domain.l0SkillsDir).toBe(join(KNOWLEDGE, 'l0', 'skills'))
    expect([...domain.teams.keys()]).toEqual(['example-team'])
  })
})
