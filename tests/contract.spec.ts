/**
 * 契约单测：四份定义文件怎么校验、结构化输出子集、运行状态落盘、工作区读写的本机实现。
 * 这里守住的是插件与知识库之间的接缝——知识库改坏了结构，要在加载阶段就报出来。
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { schemaViolations, validateValue, type JsonSchema } from '../src/loop/json-schema.ts'
import { FileRunStore, loadDomain, nodeWorkspace, type DomainBundle, type LoopDef } from '../src/loop/index.ts'
import { createRun } from '../src/loop/model.ts'
import { normalizeExecutor } from '../src/loop/schema.ts'
import type { LoopRun } from '../src/shared/types.ts'
import { LOOP_YAML, MemoryIo, ROOT, domainFiles, loadFixture } from './helpers.ts'

const load = (files: Map<string, string>): Promise<DomainBundle> => loadDomain(ROOT, new MemoryIo(files))

/** 改一份夹具文件再加载；报错时返回错误消息，没报错返回 undefined。 */
async function loadProblem(edit: (files: Map<string, string>) => void): Promise<string | undefined> {
  const files = domainFiles()
  edit(files)
  try {
    await load(files)
    return undefined
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

const replaceLoop = (from: string, to: string) => (files: Map<string, string>): void => void files.set(join(ROOT, 'loops/hotl-e2e.yaml'), LOOP_YAML.replace(from, to))

describe('loop 定义', () => {
  it('执行者的三种简写', () => {
    expect(normalizeExecutor('discoverer')).toEqual({ expert: 'discoverer' })
    expect(normalizeExecutor('leader')).toEqual({ leader: true })
    expect(normalizeExecutor('system:ship')).toEqual({ system: 'ship' })
    expect(normalizeExecutor({ member: ['planner'] })).toEqual({ member: ['planner'] })
  })

  it('每道工序必须有产出和确认，缺一项不予加载', async () => {
    expect(await loadProblem(replaceLoop('confirm: [output-schema, tests-pass]', ''))).toContain('工序 self-check.confirm: 应为 array，实际是没写')
    expect(await loadProblem(replaceLoop('confirm: [output-schema, tests-pass]', 'confirm: []'))).toContain('工序 self-check.confirm: 数组至少 1 项')
    expect(await loadProblem(replaceLoop('    output: { schema: publish, file: publish.json }\n', ''))).toContain('publish.output')
  })

  it('回退只能往前，id 不能重复，归属的段和线要存在', async () => {
    expect(await loadProblem(replaceLoop('on_reject: close', 'on_reject: { goto: publish }'))).toContain('打回后只能回到它前面的工序')
    expect(await loadProblem(replaceLoop('on_fail: { goto: code, max: 2 }', 'on_fail: { goto: publish }'))).toContain('失败后只能回到它自己或前面的工序')
    expect(await loadProblem(replaceLoop('  - id: publish\n', '  - id: code\n'))).toContain('steps里有重复的 id：code')
    expect(await loadProblem(replaceLoop('    stage: deliver\n    line: delivery\n    title: 接单出派活单', '    stage: nope\n    line: delivery\n    title: 接单出派活单'))).toContain('stage 不存在：nope')
  })

  it('入口默认不开放，一道工序默认最多试三次', async () => {
    const loop = (await load(domainFiles(LOOP_YAML.replace('title: 手动, enabled: true', 'title: 手动')))).loops.get('hotl-e2e')!
    expect(loop.max_attempts).toBe(3)
    expect(loop.entries.find((entry) => entry.id === 'manual')?.enabled).toBe(false)
    expect(loop.entries.find((entry) => entry.id === 'im')?.enabled).toBe(true)
    expect(loop.steps.find((step) => step.id === 'publish')).toMatchObject({ kind: 'work', executor: { system: 'publish' }, inputs: [] })
    expect(loop.steps.find((step) => step.id === 'intake')).toMatchObject({ executor: { leader: true } })
    expect(loop.steps.find((step) => step.id === 'code')).toMatchObject({ executor: { member: ['developer'] } })
  })
})

describe('域加载', () => {
  it('专家目录名与定义里的 id 必须一致', async () => {
    expect(await loadProblem((files) => void files.set(join(ROOT, 'experts/planner/expert.json'), JSON.stringify({ id: 'architect', name: '需求设计' })))).toContain('目录对应 planner，定义里写的是 architect')
  })

  it('团长 id 等于团队 id，子专家必须在 experts/ 下', async () => {
    expect(await loadProblem((files) => void files.set(join(ROOT, 'teams/team-delivery/leader/leader.json'), JSON.stringify({ id: 'boss', name: '交付Agent' })))).toContain('团长的 id 必须等于它带的专家团 id')
    expect(await loadProblem((files) => void files.set(join(ROOT, 'teams/team-delivery/team.json'), JSON.stringify({ id: 'team-delivery', name: '交付Agent', bot: { mention: '交付Agent' }, members: ['planner', 'nobody'] })))).toContain('子专家 nobody 在 experts/ 下不存在')
    expect(await loadProblem((files) => void files.set(join(ROOT, 'teams/team-delivery/team.json'), JSON.stringify({ id: 'delivery', name: '交付Agent', bot: { mention: '交付Agent' }, members: ['planner'] })))).toContain('专家团目录名是 team-delivery，定义里的 id 却是 delivery')
  })

  it('每个专家和团长都要有岗位提示词', async () => {
    expect(await loadProblem((files) => void files.delete(join(ROOT, 'experts/verifier/AGENTS.md')))).toContain('专家 verifier 缺少岗位提示词')
    expect(await loadProblem((files) => void files.set(join(ROOT, 'teams/team-delivery/leader/AGENTS.md'), '  '))).toContain('团长 team-delivery 缺少岗位提示词')
  })

  it('输出契约超出结构化输出的子集：加载时就报', async () => {
    expect(await loadProblem((files) => void files.set(join(ROOT, 'schemas/verdict.json'), JSON.stringify({ type: 'object', anyOf: [] })))).toContain('输出契约 verdict 超出支持的范围：$: 不支持的关键字 anyOf')
    expect(await loadProblem((files) => void files.set(join(ROOT, 'schemas/verdict.json'), JSON.stringify({ type: 'array', items: { type: 'string' } })))).toContain('输出契约的根必须是 object')
    expect(await loadProblem((files) => void files.set(join(ROOT, 'schemas/verdict.json'), '{ 不是 json'))).toContain('不是合法的 JSON')
  })

  it('loop 引用的专家、专家团、输出契约都要存在', async () => {
    expect(await loadProblem(replaceLoop('executor: discoverer', 'executor: nobody'))).toContain('工序 discover 的专家 nobody 在 experts/ 下不存在')
    expect(await loadProblem(replaceLoop('executor: { member: [developer] }', 'executor: { member: [verifier] }'))).toContain('工序 code 的候选专家 verifier 不在专家团 team-delivery 里')
    expect(await loadProblem(replaceLoop('{ id: delivery, title: 交付线, team: team-delivery }', '{ id: delivery, title: 交付线 }'))).toContain('它所在的线 delivery 没有声明存在的专家团')
    expect(await loadProblem((files) => void files.delete(join(ROOT, 'schemas/plan.json')))).toContain('工序 plan 的输出契约 plan 在 schemas/ 下不存在')
  })

  it('业务项目没挂上时也能加载，只是标记为不存在', async () => {
    const files = domainFiles()
    files.delete(join(ROOT, 'projects/list-page-demo/package.json'))
    const domain = await load(files)
    expect(domain.projects).toEqual([{ id: 'list-page-demo', path: 'projects/list-page-demo', dir: join(ROOT, 'projects/list-page-demo'), present: false }])
  })
})

describe('结构化输出子集', () => {
  it('超出子集的关键字和放错位置的关键字都查得出来', () => {
    expect(schemaViolations({ type: 'object', properties: { a: { type: 'string', pattern: '^x' } }, required: ['a'] })).toEqual(['$.properties.a: 不支持的关键字 pattern'])
    expect(schemaViolations({ type: 'object', $ref: '#/x' })).toEqual(['$: 不支持的关键字 $ref'])
    expect(schemaViolations({ type: 'string', items: { type: 'string' } })).toEqual(['$: items 只能用在 array 上'])
    expect(schemaViolations({ type: 'object', enum: ['a'] })).toEqual(['$: enum 只能用在 标量 上'])
    expect(schemaViolations({ type: 'object', properties: { a: { type: 'string' } }, additionalProperties: { type: 'string' } })).toEqual(['$: additionalProperties 只能是布尔值'])
    expect(schemaViolations({ type: 'object', properties: { a: { type: 'string' } }, required: ['b'] })).toEqual(['$.required: b 没有出现在 properties 里'])
    expect(schemaViolations({ type: 'object', properties: { a: { type: 'string', description: '说明', default: 'x' } } })).toEqual([])
  })

  it('按契约校验产出', () => {
    const schema: JsonSchema = {
      type: 'object',
      properties: {
        verdict: { type: 'string', enum: ['confirmed', 'false-positive'] },
        basis: { type: 'array', items: { type: 'string' } },
        score: { type: 'number' },
      },
      required: ['verdict', 'basis'],
      additionalProperties: false,
    }
    expect(validateValue(schema, { verdict: 'confirmed', basis: [] })).toEqual([])
    expect(validateValue(schema, {})).toEqual(['$.verdict: 缺少必填字段', '$.basis: 缺少必填字段'])
    expect(validateValue(schema, { verdict: 'maybe', basis: 'x' })).toEqual(['$.verdict: 取值必须是 "confirmed" / "false-positive"', '$.basis: 应为 array，实际是 string'])
    expect(validateValue(schema, { verdict: 'confirmed', basis: [1], extra: true })).toEqual(['$.basis[0]: 应为 string，实际是 number', '$.extra: 契约里没有这个字段'])
    expect(validateValue(schema, { verdict: 'confirmed', basis: [], score: '9' })).toEqual(['$.score: 应为 number，实际是 string'])
    expect(validateValue(schema, null)).toEqual(['$: 应为 object，实际是 null'])
  })
})

describe('运行状态落盘', () => {
  let dir = ''
  let loop: LoopDef
  const example = (id: string): LoopRun => createRun({ id, loop, domain: 'list-page', entry: 'manual', iteration: 1, title: '示例', now: 1 })

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'zn-loop-'))
    loop = (await loadFixture()).loops.get('hotl-e2e')!
  })
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('运行号递增，并发取号不重号', async () => {
    const store = new FileRunStore(join(dir, 'a'))
    const ids = await Promise.all(Array.from({ length: 20 }, () => store.nextId()))
    expect(new Set(ids).size).toBe(20)
    expect(ids.sort()).toEqual(Array.from({ length: 20 }, (_, index) => `RUN-${String(index + 1).padStart(4, '0')}`))
    expect(await new FileRunStore(join(dir, 'a')).nextId()).toBe('RUN-0021')
  })

  it('存取往返，事件追加成一行一条', async () => {
    const store = new FileRunStore(join(dir, 'b'))
    await store.save(example('RUN-0001'))
    await store.save({ ...example('RUN-0002'), createdAt: 0 })
    expect(await store.load('RUN-0001')).toEqual(example('RUN-0001'))
    expect((await store.list()).map((run) => run.id)).toEqual(['RUN-0002', 'RUN-0001'])
    await store.append({ at: 1, type: 'run.created', runId: 'RUN-0001' })
    await store.append({ at: 2, type: 'step.arrived', runId: 'RUN-0001', stepId: 'discover' })
    expect((await readFile(join(dir, 'b/RUN-0001/events.jsonl'), 'utf8')).trim().split('\n')).toHaveLength(2)
    expect((await readFile(join(dir, 'b/RUN-0001/state.json'), 'utf8')).endsWith('\n')).toBe(true)
  })

  it('拼不出目录之外的路径', async () => {
    const store = new FileRunStore(join(dir, 'c'))
    await store.save(example('RUN-0001'))
    expect(await store.load('../a')).toBeUndefined()
    expect(await store.load('RUN-0001/../../x')).toBeUndefined()
    await expect(store.save(example('../escape'))).rejects.toThrow('运行号不合法')
  })
})

describe('工作区读写的本机实现', () => {
  let dir = ''
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'zn-loop-ws-'))
  })
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('写文件自动建上级目录；读不到返回 undefined', async () => {
    const file = join(dir, 'a/b/c.txt')
    await nodeWorkspace.writeFile(file, '内容')
    expect(await nodeWorkspace.exists(file)).toBe(true)
    expect(await nodeWorkspace.readFile(file)).toBe('内容')
    expect(await nodeWorkspace.exists(join(dir, 'a/b'))).toBe(false)
    expect(await nodeWorkspace.readFile(join(dir, 'nope'))).toBeUndefined()
  })

  it('跑命令：拿到输出，超时和找不到命令都按失败处理', async () => {
    expect(await nodeWorkspace.run('echo', ['好了'], dir)).toMatchObject({ code: 0, stdout: '好了\n', stderr: '' })
    expect((await nodeWorkspace.run('sleep', ['5'], dir, 100)).code).toBe(124)
    expect((await nodeWorkspace.run('zn-loop-no-such-command', [], dir)).code).toBe(127)
  })

  it('列出相对上次提交改动的文件；不是 git 仓库时返回空', async () => {
    const repo = join(dir, 'repo')
    await nodeWorkspace.writeFile(join(repo, 'keep.txt'), '留')
    await nodeWorkspace.writeFile(join(repo, 'edit me.txt'), '旧')
    await nodeWorkspace.writeFile(join(repo, 'old name.txt'), '内容')
    const git = (...args: string[]) => nodeWorkspace.run('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], repo)
    expect((await git('status', '--porcelain')).code).not.toBe(0)
    expect(await nodeWorkspace.changes(repo)).toEqual([])
    await git('init', '-q')
    await git('add', '.')
    expect((await git('commit', '-qm', 'init')).code).toBe(0)
    expect(await nodeWorkspace.changes(repo)).toEqual([])

    await writeFile(join(repo, 'edit me.txt'), '新')
    await writeFile(join(repo, '新增 文件.txt'), '未跟踪')
    await git('mv', 'old name.txt', 'new name.txt')
    expect(await nodeWorkspace.changes(repo)).toEqual(['edit me.txt', 'new name.txt', 'old name.txt', '新增 文件.txt'])
  })
})
