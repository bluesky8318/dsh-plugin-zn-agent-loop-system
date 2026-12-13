/**
 * 宿主侧单测：HTTP 接口的口径、域的发现与加载、状态描述。
 * 宿主和引擎都用替身，只看这一层自己的逻辑。
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { describeRun, describeStep } from '../src/describe.ts'
import { DomainRegistry } from '../src/domains.ts'
import { EngineError } from '../src/loop/engine.ts'
import type { LoopDef } from '../src/loop/index.ts'
import { createRun } from '../src/loop/model.ts'
import { GUARD_HEADER, ROUTES, createRoutes, type LoopApi, type RouteRequest, type RouteResponse } from '../src/routes.ts'
import type { LoopRun } from '../src/shared/types.ts'
import { ROOT, domainFiles, loadFixture, stepOf } from './helpers.ts'

function request(body?: unknown, headers: Record<string, string> = { [GUARD_HEADER]: '1' }): RouteRequest {
  const text = JSON.stringify(body ?? {})
  return {
    url: '/api/zn-loop/x',
    method: 'POST',
    headers,
    async *[Symbol.asyncIterator]() {
      yield text
    },
    destroy: () => undefined,
  }
}

interface TestResponse extends RouteResponse {
  status: number
  headers: Record<string, string>
  body: string
  frames: string[]
  close(): void
}

function response(): TestResponse {
  const closers: (() => void)[] = []
  const res: TestResponse = {
    status: 0,
    headers: {},
    body: '',
    frames: [],
    writeHead(code, headers) {
      res.status = code
      res.headers = headers ?? {}
    },
    end(payload) {
      res.body += payload ?? ''
    },
    write(payload) {
      res.frames.push(payload)
      return true
    },
    once(_event, callback) {
      closers.push(callback)
    },
    close() {
      for (const closer of closers) closer()
    },
  }
  return res
}

interface Calls {
  start: unknown[]
  decide: unknown[]
  resume: unknown[][]
  cancel: unknown[][]
  readFile: unknown[][]
}

function fakeApi(overrides: Partial<LoopApi> = {}): { api: LoopApi; calls: Calls; listeners: Set<() => void> } {
  const calls: Calls = { start: [], decide: [], resume: [], cancel: [], readFile: [] }
  const listeners = new Set<() => void>()
  const loop = { steps: [] } as unknown as LoopDef
  const run = (status: LoopRun['status'], id = 'RUN-0001'): LoopRun => ({ ...createRun({ id, loop, domain: 'list-page', entry: 'manual', iteration: 1, title: 't', now: 1 }), status })
  const api: LoopApi = {
    problems: () => ['域 列表页：专家装配没有装起来'],
    domains: () => [{ name: 'list-page', title: '列表页', root: ROOT, loops: [{ id: 'hotl-e2e', name: '端到端交付' }] }],
    defaultDomain: () => 'list-page',
    domainOfSession: async (sessionId) => (sessionId === 's1' ? 'from-session' : 'list-page'),
    runs: async () => [run('running')],
    loopOf: (domain) => (domain === 'none' ? null : ({ id: 'hotl-e2e', name: '端到端交付', summary: '', entries: [], stages: [], lines: [], steps: [] } as never)),
    start: async (input) => {
      calls.start.push(input)
      return run('running')
    },
    decide: async (input) => {
      calls.decide.push(input)
      return run('waiting_human')
    },
    resume: async (...args) => {
      calls.resume.push(args)
      return run('running')
    },
    cancel: async (...args) => {
      calls.cancel.push(args)
      return run('cancelled')
    },
    readFile: async (...args) => {
      calls.readFile.push(args)
      return args[1] === 'specs/x.md' ? { path: 'specs/x.md', name: 'x.md', text: '# x', truncated: false } : undefined
    },
    reload: async () => undefined,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    ...overrides,
  }
  return { api, calls, listeners }
}

async function call(path: string, api: LoopApi, body?: unknown, headers?: Record<string, string>): Promise<TestResponse> {
  const route = createRoutes(api).find((item) => item.path === path)
  if (route === undefined) throw new Error(`没有路由 ${path}`)
  const res = response()
  await route.handler(request(body, headers), res)
  return res
}

describe('HTTP 接口', () => {
  it('没有防误触头、请求体不是 JSON：都不受理', async () => {
    const { api } = fakeApi()
    expect((await call(ROUTES.state, api, {}, {})).status).toBe(403)
    const broken = response()
    const route = createRoutes(api).find((item) => item.path === ROUTES.state)!
    const brokenBody: RouteRequest = { ...request({}), async *[Symbol.asyncIterator]() { yield '{坏掉的' } }
    await route.handler(brokenBody, broken)
    expect(broken.status).toBe(400)
    expect(broken.body).toContain('invalid body')
  })

  it('快照：点名的域优先，其次请求所属会话的域，再不然是默认域', async () => {
    const { api } = fakeApi()
    const named = await call(ROUTES.state, api, { domain: 'a' })
    expect(named.status).toBe(200)
    expect(JSON.parse(named.body)).toMatchObject({ ok: true, state: { problems: ['域 列表页：专家装配没有装起来'], activeDomain: 'a', runs: [{ status: 'running' }] } })
    expect(JSON.parse((await call(ROUTES.state, api, { session: 's1' })).body).state.activeDomain).toBe('from-session')
    expect(JSON.parse((await call(ROUTES.state, api, {})).body).state.activeDomain).toBe('list-page')
    expect(JSON.parse((await call(ROUTES.state, api, { domain: 'none' })).body).state.loop).toBeNull()
  })

  it('上线：参数原样交给引擎；入口不认识、引擎拒绝、引擎出错各回各的状态码', async () => {
    const { api, calls } = fakeApi()
    expect((await call(ROUTES.start, api, { domain: 'list-page', title: '一句话', by: '评审人' })).status).toBe(200)
    expect(calls.start).toEqual([{ domain: 'list-page', entry: 'manual', title: '一句话', entryBy: '评审人' }])
    expect((await call(ROUTES.start, api, { entry: '短信' })).status).toBe(400)

    const refusing = fakeApi({ start: async () => { throw new EngineError('入口「定时」未开放') } })
    const refused = await call(ROUTES.start, refusing.api, { entry: 'scheduled' })
    expect(refused.status).toBe(400)
    expect(JSON.parse(refused.body).error).toBe('入口「定时」未开放')

    const crashing = fakeApi({ start: async () => { throw new Error('磁盘满了') } })
    expect((await call(ROUTES.start, crashing.api, {})).status).toBe(500)
  })

  it('做决定、续推、取消：缺字段回 400，齐了原样交给引擎', async () => {
    const { api, calls } = fakeApi()
    expect((await call(ROUTES.decide, api, { domain: 'list-page', runId: 'RUN-0001', gateId: 'gate-problem', decision: 'maybe' })).status).toBe(400)
    expect((await call(ROUTES.decide, api, { domain: 'list-page', runId: 'RUN-0001', gateId: 'gate-problem', decision: 'reject', comment: '再查查', by: '评审人' })).status).toBe(200)
    expect(calls.decide).toEqual([{ domain: 'list-page', runId: 'RUN-0001', gateId: 'gate-problem', decision: 'reject', comment: '再查查', by: '评审人' }])

    expect((await call(ROUTES.resume, api, {})).status).toBe(400)
    expect(JSON.parse((await call(ROUTES.resume, api, { session: 's1', runId: 'RUN-0001' })).body)).toMatchObject({ ok: true, run: { status: 'running' } })
    expect(calls.resume).toEqual([['from-session', 'RUN-0001']])

    expect((await call(ROUTES.cancel, api, { domain: 'list-page', runId: 'RUN-0001', by: '评审人' })).status).toBe(200)
    expect(calls.cancel).toEqual([['list-page', 'RUN-0001', '评审人']])
  })

  it('读文件：读不到回 404；重新加载后回一帧新快照', async () => {
    const reloaded: string[] = []
    const { api, calls } = fakeApi({ reload: async () => void reloaded.push('reloaded') })
    expect((await call(ROUTES.file, api, { domain: 'list-page', path: '../outside.md' })).status).toBe(404)
    expect(JSON.parse((await call(ROUTES.file, api, { domain: 'list-page', path: 'specs/x.md' })).body)).toEqual({ ok: true, file: { path: 'specs/x.md', name: 'x.md', text: '# x', truncated: false } })
    expect(calls.readFile).toEqual([['list-page', '../outside.md'], ['list-page', 'specs/x.md']])

    const res = await call(ROUTES.reload, api, {})
    expect(reloaded).toEqual(['reloaded'])
    expect(JSON.parse(res.body).state.runs).toHaveLength(1)
  })

  it('事件流：连上先推一帧快照，之后流水线一有变化（合并后）再推，断开就退订', async () => {
    const { api, listeners } = fakeApi()
    const route = createRoutes(api).find((item) => item.path === ROUTES.stream)!
    const res = response()
    const pending = route.handler(request({ domain: 'list-page' }), res)
    await pending
    expect(listeners.size).toBe(1)
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe('text/event-stream; charset=utf-8')
    expect(res.frames).toHaveLength(1)
    expect(JSON.parse(res.frames[0]!.replace(/^data: /, ''))).toMatchObject({ type: 'state', state: { activeDomain: 'list-page' } })

    for (const listener of [...listeners]) listener()
    for (const listener of [...listeners]) listener()
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(res.frames).toHaveLength(2)

    res.close()
    expect(listeners.size).toBe(0)
  })
})

describe('域的发现与加载', () => {
  let dir = ''
  const prepared: string[] = []
  const registry = (roots: string[], defaultName?: string): DomainRegistry =>
    new DomainRegistry({ roots, ...(defaultName === undefined ? {} : { defaultName }), prepare: async (bundle) => (prepared.push(bundle.def.name), ['装配有一条诊断']) })

  /** 把内存夹具写到真实目录。 */
  async function writeFixture(target: string, files: Map<string, string>): Promise<void> {
    for (const [path, content] of files) {
      const file = join(target, path.slice(ROOT.length))
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, content)
    }
  }

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'zn-loop-domains-'))
    await writeFixture(join(dir, 'kb/domains/list-page'), domainFiles())
    await mkdir(join(dir, 'kb/domains/broken'), { recursive: true })
    await writeFile(join(dir, 'kb/domains/broken/domain.json'), '{ 坏掉的')
  })
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('从配置的目录里找域：知识库根目录下一层的 domains 里；坏掉的域记成诊断', async () => {
    const domains = registry([join(dir, 'kb'), '', join(dir, 'nope')])
    await domains.loadAll()
    expect(domains.list().map((entry) => entry.bundle.def.name)).toEqual(['list-page'])
    expect(prepared).toEqual(['list-page'])
    expect(domains.diagnostics()).toHaveLength(2)
    expect(domains.diagnostics()).toContain('域 列表页：装配有一条诊断')
    const broken = domains.diagnostics().find((problem) => problem.includes('没有加载成功')) ?? ''
    expect(broken).toContain(`${join(dir, 'kb/domains/broken')} 没有加载成功：`)
    expect(broken).toContain('域定义不是合法的 JSON')
    expect(domains.get('list-page')?.store).toBeDefined()
  })

  it('配置的目录本身就是域；默认域可以点名', async () => {
    const direct = registry([join(dir, 'kb/domains/list-page')], 'list-page')
    await direct.loadAll()
    expect(direct.list().map((entry) => entry.bundle.root)).toEqual([join(dir, 'kb/domains/list-page')])
    expect(direct.resolve()?.bundle.def.name).toBe('list-page')
    expect(direct.resolve('list-page')?.bundle.def.title).toBe('列表页')
    const unnamed = registry([join(dir, 'kb/domains/list-page')])
    await unnamed.loadAll()
    expect(unnamed.defaultName()).toBe('list-page')
    expect(unnamed.resolve('nope')).toBeUndefined()
  })

  it('从工作目录找域：域目录下面的任意目录往上找；知识库根目录往下看一层', async () => {
    const domains = registry([])
    const deep = await domains.fromCwd(join(dir, 'kb/domains/list-page/experts/verifier'))
    expect(deep?.bundle.def.name).toBe('list-page')
    const root = await domains.fromCwd(join(dir, 'kb'))
    expect(root?.bundle.def.name).toBe('list-page')
    expect(await domains.fromCwd(tmpdir())).toBeUndefined()
    expect(domains.defaultName()).toBe('list-page')
  })

  it('坏掉的域改好之后，重新加载就能加载进来', async () => {
    const domains = registry([join(dir, 'kb')])
    await domains.loadAll()
    expect(domains.list()).toHaveLength(1)
    await writeFile(join(dir, 'kb/domains/broken/domain.json'), JSON.stringify({ name: 'broken', title: '改好的域', l0: { skills: '../../l0/skills' } }))
    // 域里既没有专家也没有 loop：照样加载不进来，但诊断换了说法
    await domains.reload()
    expect(domains.list()).toHaveLength(1)
    expect(domains.diagnostics().at(-1)).toContain('experts/ 下没有专家定义')
    await rm(join(dir, 'kb/domains/broken'), { recursive: true, force: true })
  })
})

describe('状态描述', () => {
  let loop: LoopDef
  beforeAll(async () => {
    loop = (await loadFixture()).loops.get('hotl-e2e')!
  })

  it('一件工件的现状', async () => {
    const base = createRun({ id: 'RUN-0007', loop, domain: 'list-page', entry: 'im', iteration: 7, title: '重置按钮点了没反应', now: 1 })
    const steps = base.steps.map((step, index): LoopRun['steps'][number] => {
      if (index < 2) return { ...step, status: 'done' }
      if (index === 2) return { ...step, status: 'running', executorLabel: '核查', activity: '调用 read：logs/app.log' }
      return step
    })
    expect(describeRun({ ...base, steps }, loop)).toBe(
      ['RUN-0007「重置按钮点了没反应」· 进行中（入口：im）', '- 核查三态：核查在加工（调用 read：logs/app.log）', '- 已放行 2 / 12 道工序'].join('\n'),
    )

    const waiting = base.steps.map((step, index) => (index === 3 ? { ...step, status: 'waiting_human' as const, attempts: 1, history: [] } : index < 3 ? { ...step, status: 'done' as const } : step))
    expect(describeRun({ ...base, status: 'waiting_human', steps: waiting }, loop)).toBe(
      ['RUN-0007「重置按钮点了没反应」· 等人确认（入口：im）', '- 人工一：等人确认——问题成立吗', '- 已放行 3 / 12 道工序', '在 Loop 工作台点「确认」或「打回」，或者在这里说 /loop approve <意见>、/loop reject <意见>。'].join('\n'),
    )

    const failed = base.steps.map((step) => (step.id === 'self-check' ? { ...step, status: 'failed' as const, error: '测试没过' } : step))
    expect(describeRun({ ...base, status: 'failed', steps: failed, closedReason: '自检连续 3 次未通过' }, loop)).toBe(
      ['RUN-0007「重置按钮点了没反应」· 失败（入口：im）', '- 自检：没通过（测试没过）', '- 已放行 0 / 12 道工序', '- 原因：自检连续 3 次未通过'].join('\n'),
    )
    expect(describeStep(stepOf({ ...base, steps: failed }, 'self-check'), undefined)).toBe('self-check：没通过（测试没过）')
    expect(describeStep(stepOf(base, 'publish'), loop)).toBeUndefined()
  })
})
