/**
 * 宿主适配层单测：插件对 DSH 说了什么。宿主用替身，断言的是传给宿主的每一个参数。
 * 这一层是插件和 DSH 的接缝：DSH 升级后接口要是变了，先在这里看出来。
 */
import { describe, expect, it } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { PresetDefinition } from '../src/exec/presets.ts'
import type { SessionEventLike } from '../src/exec/runner.ts'
import { hostFacesFrom, type HostFaceOptions, type HostServices } from '../src/host-faces.ts'
import type { JsonSchema } from '../src/loop/json-schema.ts'

type Creation = Parameters<NonNullable<HostServices['agents']>['create']>[0]
type Activation = Parameters<NonNullable<HostServices['subagents']>['startActivation']>[0]
type Selection = NonNullable<ReturnType<NonNullable<HostFaceOptions['defaultModel']>>>

const CWD = '/knowledge/domains/list-page'
const DEFAULT_MODEL: Selection = { provider: 'deepseek', model: 'v4', reasoningEffort: 'high' as NonNullable<Selection['reasoningEffort']> }
/** DSH 里还没选过默认模型时，宿主给的就是两个空串。 */
const UNSET: Selection = { provider: '', model: '' }

/** 宿主替身：把收到的调用都记下来。 */
interface Fake {
  readonly host: HostServices
  readonly created: Creation[]
  readonly activations: Activation[]
  readonly registered: PresetDefinition[]
  /** 去掉一个服务，模拟没装对应内置插件的 DSH。 */
  without(service: 'agents' | 'agentPresets' | 'subagents'): Fake
  emit(id: string, event: SessionEventLike): void
  disposed(): number
  /** 照入口的写法：默认模型通过一个函数去问宿主。 */
  defaultModel(): Selection
}

function fakeHost(): Fake {
  const created: Creation[] = []
  const activations: Activation[] = []
  const registered: PresetDefinition[] = []
  const listeners = new Set<(session: { readonly id: string }, event: SessionEventLike) => void>()
  let disposed = 0
  const host: HostServices = {
    agents: {
      async create(options) {
        created.push(options)
        return { agent: { id: 'root' } as unknown as Agent, dispose: async () => void (disposed += 1) }
      },
    },
    agentPresets: {
      async register(definition) {
        registered.push(definition)
        return async () => undefined
      },
      async list() {
        return []
      },
    },
    subagents: {
      async startActivation(spec) {
        activations.push(spec)
        const handle = {
          childId: spec.childId,
          name: 'agent-1',
          result: Promise.resolve({ output: [], stopReason: 'completed' }),
          dispose: async () => void (disposed += 1),
        }
        // 宿主这个方法有两个重载（带不带预留的子会话号），替身交得出一个激活句柄就行
        return handle as never
      },
    },
    on(event, handler) {
      if (event !== 'session/event') throw new Error(`测试替身不认识事件 ${event}`)
      listeners.add(handler)
      return () => listeners.delete(handler)
    },
  }
  const fake: Fake = {
    host,
    created,
    activations,
    registered,
    without: (service) => ({ ...fake, host: Object.fromEntries(Object.entries(host).filter(([key]) => key !== service)) as HostServices }),
    emit: (id, event) => {
      for (const listener of listeners) listener({ id }, event)
    },
    disposed: () => disposed,
    defaultModel: () => DEFAULT_MODEL,
  }
  return fake
}

/** 照入口的写法组装：没有另外说明时，默认模型问宿主替身。 */
function faces(fake: Fake, options: { model?: HostFaceOptions['model']; defaultModel?: () => Selection | undefined } = {}): ReturnType<typeof hostFacesFrom> {
  return hostFacesFrom(fake.host, {
    provider: 'spawn',
    ...(options.model === undefined ? {} : { model: options.model }),
    defaultModel: options.defaultModel ?? fake.defaultModel,
  })
}

const schema: JsonSchema = { type: 'object', properties: { verdict: { type: 'string' } }, required: ['verdict'], additionalProperties: false }

describe('根会话', () => {
  it('带着 DSH 的默认模型建：子代理的模型是从根会话身上解析出来的', async () => {
    const fake = fakeHost()

    const root = await faces(fake).createRoot(CWD)
    expect(fake.created).toEqual([
      {
        sessionId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        meta: { cwd: CWD },
        agentOptions: { provider: 'deepseek', model: 'v4', reasoningEffort: 'high' },
      },
    ])
    expect(root.parent).toEqual({ id: 'root' })

    await root.dispose()
    expect(fake.disposed()).toBe(1)
  })

  it('同一个域起两次根会话，会话号各不相同', async () => {
    const fake = fakeHost()
    await faces(fake).createRoot(CWD)
    await faces(fake).createRoot(CWD)
    expect(new Set(fake.created.map((options) => options.sessionId)).size).toBe(2)
  })

  it('插件的设置里填了模型，就不去问默认模型', async () => {
    const fake = fakeHost()
    let asked = 0
    await faces(fake, { model: { provider: 'other', model: 'm-1' }, defaultModel: () => void (asked += 1) }).createRoot(CWD)
    expect(fake.created.map((options) => options.agentOptions)).toEqual([{ provider: 'other', model: 'm-1' }])
    expect(asked).toBe(0)
  })

  it('设置里只填了一半：当作没填，用默认模型', async () => {
    const fake = fakeHost()
    await faces(fake, { model: { provider: 'other', model: '' } }).createRoot(CWD)
    await faces(fake, { model: { provider: '', model: 'm-1' } }).createRoot(CWD)
    expect(fake.created.map((options) => options.agentOptions)).toEqual([
      { provider: 'deepseek', model: 'v4', reasoningEffort: 'high' },
      { provider: 'deepseek', model: 'v4', reasoningEffort: 'high' },
    ])
  })

  it('DSH 里还没选默认模型，或者根本没有这项服务：说清楚怎么办，不去建会话', async () => {
    const notChosen = fakeHost()
    await expect(faces(notChosen, { defaultModel: () => UNSET }).createRoot(CWD)).rejects.toThrow(/不知道给专家用哪个模型.*modelProvider 和 model/)
    expect(notChosen.created).toEqual([])

    const noService = fakeHost()
    await expect(faces(noService, { defaultModel: () => undefined }).createRoot(CWD)).rejects.toThrow(/不知道给专家用哪个模型/)
    expect(noService.created).toEqual([])
  })
})

describe('拉起子代理', () => {
  const task = { cwd: CWD, presetId: 'zn-loop-list-page-verifier', label: '核查 · 问题核实', prompt: '去核查', childId: 'child-1' }

  it('任务、契约、装配、结果去向都交给宿主', async () => {
    const fake = fakeHost()
    const parent = {}
    const signal = new AbortController().signal

    const child = await faces(fake).startChild({ ...task, parent, signal, outputSchema: schema })
    expect(fake.activations).toEqual([
      {
        provider: 'spawn',
        label: '核查 · 问题核实',
        childId: 'child-1',
        parent,
        cwd: CWD,
        agentPreset: 'zn-loop-list-page-verifier',
        prompt: [{ type: 'text', text: '去核查' }],
        outputSchema: schema,
        signal,
        delivery: 'caller',
      },
    ])
    expect(child.childId).toBe('child-1')
    await child.dispose()
    expect(fake.disposed()).toBe(1)
  })

  it('没有契约就不带契约；写了推理力度才带模型选项', async () => {
    const fake = fakeHost()
    const runner = faces(fake)
    const signal = new AbortController().signal

    await runner.startChild({ ...task, parent: {}, signal })
    await runner.startChild({ ...task, childId: 'child-2', parent: {}, signal, reasoningEffort: 'low' })
    expect(fake.activations.map(({ childId, outputSchema, agentOptions }) => ({ childId, outputSchema, agentOptions }))).toEqual([
      { childId: 'child-1', outputSchema: undefined, agentOptions: undefined },
      { childId: 'child-2', outputSchema: undefined, agentOptions: { reasoningEffort: 'low' } },
    ])
    expect('outputSchema' in (fake.activations[0] ?? {})).toBe(false)
    expect('agentOptions' in (fake.activations[0] ?? {})).toBe(false)
  })

  it('契约不是宿主认的那种 JSON Schema：不去拉子代理，直接报出来', async () => {
    const fake = fakeHost()
    const runner = faces(fake)
    const attempt = (outputSchema: JsonSchema): Promise<unknown> =>
      runner.startChild({ ...task, parent: {}, signal: new AbortController().signal, outputSchema })
    await expect(attempt({ type: 'array' })).rejects.toThrow(/schema\.type must be "object"/)
    await expect(attempt({ type: 'object', required: ['verdict'] })).rejects.toThrow(/required names "verdict" which is not in properties/)
    expect(fake.activations).toEqual([])
  })

  it('拉不起来：带上是哪位专家，把宿主的话原样带回', async () => {
    const fake = fakeHost()
    const host: HostServices = {
      ...fake.host,
      subagents: {
        startActivation: async () => {
          throw new Error('subagent startup requires a provider and model; select both before creating a child')
        },
      },
    }
    const runner = hostFacesFrom(host, { provider: 'spawn' })
    await expect(runner.startChild({ ...task, parent: {}, signal: new AbortController().signal })).rejects.toThrow(
      '拉不起子代理（核查 · 问题核实）：subagent startup requires a provider and model; select both before creating a child',
    )
  })
})

describe('宿主里缺服务、装配注册、事件', () => {
  const preset: PresetDefinition = {
    id: 'zn-loop-list-page-verifier',
    name: '核查',
    plugins: [{ id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: '# 核查' } }],
  }
  const task = { cwd: CWD, presetId: preset.id, label: '核查', prompt: '去核查', childId: 'child-1', parent: {}, signal: new AbortController().signal }

  it('缺哪个服务就点名哪个', async () => {
    const fake = fakeHost()
    await expect(faces(fake.without('agents')).createRoot(CWD)).rejects.toThrow(/宿主里没有 agents 服务/)
    await expect(faces(fake.without('agentPresets')).registerPreset(preset)).rejects.toThrow(/宿主里没有 agentPresets 服务/)
    await expect(faces(fake.without('subagents')).startChild(task)).rejects.toThrow(/宿主里没有 subagents 服务/)
  })

  it('装配原样交给宿主；宿主不收（比如重复的 id）就原样报', async () => {
    const fake = fakeHost()
    await faces(fake).registerPreset(preset)
    expect(fake.registered).toEqual([preset])

    const host: HostServices = {
      ...fake.host,
      agentPresets: {
        register: async () => {
          throw new Error(`Duplicate agent preset: ${preset.id}`)
        },
        list: async () => [],
      },
    }
    await expect(hostFacesFrom(host, { provider: 'spawn' }).registerPreset(preset)).rejects.toThrow('Duplicate agent preset: zn-loop-list-page-verifier')
  })

  it('监听所有会话的事件；取消之后不再收到', async () => {
    const fake = fakeHost()
    const seen: [string, string][] = []
    const off = faces(fake).onSessionEvent((sessionId, event) => void seen.push([sessionId, event.type]))

    fake.emit('session-1', { type: 'tool/call', data: { name: 'Read' } })
    off()
    fake.emit('session-1', { type: 'assistant/message' })
    expect(seen).toEqual([['session-1', 'tool/call']])
  })
})
