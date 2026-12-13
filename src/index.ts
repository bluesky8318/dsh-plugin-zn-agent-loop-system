/**
 * dsh-plugin-zn-agent-loop-system 宿主半边。
 *
 * 给 DSH 加一条"从问题发现到交付"的端到端流水线：
 * - 知识库里的域定义（experts/、teams/、loops/）决定这条线长什么样、每道工序谁来干；
 * - 引擎按定义推进工件，调度零 LLM；专家作为子代理被拉起干活；
 * - 大盘（浏览器半边）经 /api/zn-loop/* 看状态、在闸门上做决定；
 * - 会话里的 IM 机器人入口：loop_start 等工具和 /loop 命令。
 */
import { basename } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
// 类型引入：把用到的宿主服务声明合并到 Context 上，下面的调用点才过得了编译
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent'
import type { CommandDefinition } from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-commands'
import type { Context, Volatile } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'
import { describeRun } from './describe.ts'
import { DomainRegistry, type DomainEntry } from './domains.ts'
import { createResolver } from './exec/index.ts'
import { expertPreset } from './exec/presets.ts'
import { DshExpertRunner } from './exec/runner.ts'
import { materializeSkills } from './exec/skills.ts'
import { hostFacesFrom } from './host-faces.ts'
import { EngineError, FileRunStore, LoopEngine, loopView, nodeWorkspace, resolveInDomain } from './loop/index.ts'
import { createRoutes, type LoopApi, type LoopRoute, type RouteRequest, type RouteResponse } from './routes.ts'
import type { EntryId, LoopRun } from './shared/types.ts'

/** 插件名（cordis.patch.yml 行 id 必须与此一致）。 */
export const name = 'dsh-plugin-zn-agent-loop-system'

/**
 * 依赖的宿主服务：少一个插件就不会被加载，不会半死不活地跑起来。
 * commands 是可选组合，单独用 ctx.inject 接。
 */
export const inject = ['tools', 'subagents', 'agents', 'agentPresets', 'webServer', 'workingDirectory', 'sessions']

export interface Config {
  /** 额外的域目录。 */
  domainRoots: Volatile<string[]>
  /** 工作台默认显示的域（domain.json 的 name）。 */
  defaultDomain: Volatile<string>
  /** 拉起专家用的子代理后端。 */
  subagentProvider: Volatile<string>
  /** 专家用的模型提供方；留空用 DSH 的默认模型。 */
  modelProvider: Volatile<string>
  /** 专家用的模型 id；留空用 DSH 的默认模型。 */
  model: Volatile<string>
  /** 单道工序的默认时间预算（分钟）。 */
  stepTimeoutMinutes: Volatile<number>
  /** 宿主重启后，被打断的工件要不要自动接着推进。 */
  resumeOnStartup: Volatile<boolean>
  /** 输出诊断日志。 */
  logEvents: Volatile<boolean>
}

// Schema<any> 注解：嵌套在 Schema.array 里的 Schema.object 会把 cosmokit 的 Dict
// 混进推断类型（TS2883 不可移植），而 Schema<Config> 精确注解又与
// exactOptionalPropertyTypes 冲突。照参考插件的做法，插件侧类型由 Config 接口提供。
export const Config: Schema<any> = Schema.object({
  domainRoots: Schema.array(Schema.string()).default([]).volatile(),
  defaultDomain: Schema.string().default('').volatile(),
  subagentProvider: Schema.string().default('spawn').volatile(),
  modelProvider: Schema.string().default('').volatile(),
  model: Schema.string().default('').volatile(),
  stepTimeoutMinutes: Schema.number().default(30).volatile(),
  resumeOnStartup: Schema.boolean().default(false).volatile(),
  logEvents: Schema.boolean().default(false).volatile(),
})

/** 从 IM 入口上线后，最多等这么久看它有没有走到第一道闸门。 */
const FIRST_STOP_WAIT_MS = 60_000
/** 大盘能打开的文件上限，超出截断。 */
const FILE_LIMIT = 512 * 1024

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))
const firstLoopOf = (entry: DomainEntry) => [...entry.bundle.loops.values()][0]

/** 这个域里正在线上的一件；没有就取最近的一件。 */
async function latestRun(entry: DomainEntry): Promise<LoopRun | undefined> {
  const runs = await entry.store.list()
  return runs.findLast((run) => run.status === 'running' || run.status === 'waiting_human') ?? runs.at(-1)
}

export function apply(ctx: Context, config: Config): void {
  const log = (message: string): void => {
    if (config.logEvents.get()) console.log(`[${name}] ${message}`)
  }

  // 宿主服务直读：apply 在 inject 声明的服务全部就绪后才运行，ctx 是长活上下文。
  // 不要经 ctx.inject 回调的 fiber 上下文取服务——回调结束后那个上下文不活跃。
  const webServer = ctx.webServer
  const cwdFace = ctx.workingDirectory

  const runner = new DshExpertRunner(
    hostFacesFrom(ctx, {
      provider: config.subagentProvider.get(),
      model: { provider: config.modelProvider.get(), model: config.model.get() },
      // 默认模型是可选服务：用到时再取，宿主里没有就退回插件设置里的模型
      defaultModel: () => ctx.get('agentDefaultModel')?.currentSelection(),
    }),
    { workspace: nodeWorkspace, log },
  )

  /** 大盘的 SSE 连接：流水线上每有变化就通知一遍。 */
  const listeners = new Set<() => void>()
  const engine = new LoopEngine({
    workspace: nodeWorkspace,
    resolveExecutor: createResolver({ runner, workspace: nodeWorkspace }),
    onEvent: () => {
      for (const listener of [...listeners]) listener()
    },
    stepTimeoutMinutes: config.stepTimeoutMinutes.get(),
  })

  const registry = new DomainRegistry({
    roots: config.domainRoots.get(),
    defaultName: config.defaultDomain.get(),
    async prepare(bundle) {
      const problems: string[] = []
      const experts = [...bundle.experts.values(), ...[...bundle.teams.values()].map((team) => team.leader)]
      for (const expert of experts) {
        const skills = await materializeSkills(bundle, expert, `${bundle.root}/.loop/skills`)
        if (skills.missing.length > 0) problems.push(`专家 ${expert.def.name} 选的技能找不到：${skills.missing.join('、')}`)
        try {
          await runner.register([expertPreset(bundle, expert, skills.dir === undefined ? {} : { skillDir: skills.dir })])
        } catch (error) {
          // 重新加载域时同一个 preset 会重复注册，宿主会拒绝；那不是错。
          if (!messageOf(error).includes('Duplicate agent preset')) problems.push(`专家 ${expert.def.name} 的装配没有注册成功：${messageOf(error)}`)
        }
      }
      // 宿主注册 preset 时不会因为装配失败而报错，要回头看一眼
      for (const preset of await ctx.agentPresets.list()) {
        if (preset.broken !== undefined && preset.id.startsWith(`zn-loop-${bundle.def.name}-`)) problems.push(`专家装配 ${preset.id} 没有装起来：${preset.broken}`)
      }
      engine.attach(bundle, new FileRunStore(bundle.runsDir))
      return problems
    },
  })

  async function resolveEntry(domain?: string): Promise<DomainEntry> {
    const named = domain === undefined || domain === '' ? undefined : registry.get(domain)
    if (named !== undefined) return named
    if (domain !== undefined && domain !== '') throw new EngineError(`没有叫 ${domain} 的域`)
    const fallback = registry.resolve()
    if (fallback !== undefined) return fallback
    throw new EngineError('还没有加载任何域：把知识库里的域目录（或它上面的目录）设为工作区，或在插件设置里填 domainRoots')
  }

  async function startRun(input: { domain?: string; entry: EntryId; title?: string; entryBy?: string }): Promise<{ entry: DomainEntry; run: LoopRun }> {
    const entry = await resolveEntry(input.domain)
    const loop = firstLoopOf(entry)
    if (loop === undefined) throw new EngineError(`域 ${entry.bundle.def.name} 里没有 loop 定义`)
    const run = await engine.start({
      domain: entry.bundle.def.name,
      loopId: loop.id,
      entry: input.entry,
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.entryBy === undefined ? {} : { entryBy: input.entryBy }),
    })
    return { entry, run }
  }

  /** 一个会话所在的域：从会话的工作目录找，找不到用默认域。 */
  async function domainOfCwd(cwd: string | undefined): Promise<string | undefined> {
    if (cwd !== undefined && cwd !== '') {
      const entry = await registry.fromCwd(cwd)
      if (entry !== undefined) return entry.bundle.def.name
    }
    return registry.defaultName()
  }

  const api: LoopApi = {
    problems: () => registry.diagnostics(),
    domains: () =>
      registry.list().map((entry) => ({
        name: entry.bundle.def.name,
        title: entry.bundle.def.title,
        root: entry.bundle.root,
        loops: [...entry.bundle.loops.values()].map((loop) => ({ id: loop.id, name: loop.name })),
      })),
    defaultDomain: () => registry.defaultName(),
    domainOfSession: async (sessionId) => {
      const session = ctx.sessions.get(SessionId(sessionId))
      return domainOfCwd(session === undefined ? undefined : cwdFace.get(session))
    },
    runs: async () => {
      const all = await Promise.all(registry.list().map((entry) => entry.store.list()))
      return all.flat().sort((a, b) => b.createdAt - a.createdAt)
    },
    loopOf: (domain) => {
      const entry = domain === undefined ? registry.resolve() : registry.get(domain)
      const loop = entry === undefined ? undefined : firstLoopOf(entry)
      return entry === undefined || loop === undefined ? null : loopView(loop, entry.bundle)
    },
    start: async (input) => (await startRun(input)).run,
    decide: (input) => engine.decide(input),
    resume: (domain, runId) => engine.resume(domain, runId),
    cancel: (domain, runId, by) => engine.cancel(domain, runId, by),
    readFile: async (domain, path) => {
      const entry = await resolveEntry(domain)
      const file = resolveInDomain(entry.bundle.root, path)
      const text = file === undefined ? undefined : await nodeWorkspace.readFile(file)
      if (file === undefined || text === undefined) return undefined
      return { path, name: basename(file), text: text.length > FILE_LIMIT ? text.slice(0, FILE_LIMIT) : text, truncated: text.length > FILE_LIMIT }
    },
    reload: () => registry.reload(),
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }

  // 启动：先加载配置里的域，再把上次被打断的工件收拾干净
  void registry
    .loadAll()
    .then(() => engine.recoverAll(config.resumeOnStartup.get()))
    .then(() => {
      for (const listener of [...listeners]) listener()
    })
    .catch((error: unknown) => log(`启动时加载域失败：${messageOf(error)}`))

  // ---------- HTTP 路由（大盘用） ----------
  const registerRoute = (route: LoopRoute): void => {
    ctx.effect(
      () => {
        let dispose: (() => void) | undefined
        try {
          // 旧周期遗留的未注销路由会占住路径（register 遇 duplicate 抛错），尽力删掉。
          const purge = (server: unknown): void => {
            for (const key of ['exact', 'prefixes'] as const) {
              const table = (server as Record<string, unknown>)[key]
              if (table instanceof Map) table.delete(route.path)
            }
          }
          purge(webServer)
          dispose = webServer.register({
            kind: 'exact',
            path: route.path,
            handler: (req, res): void => {
              // exact 路由仍会收到其他路径和方法的请求，照参考插件做二次校验。
              if ((req.url ?? '').split('?')[0] !== route.path || req.method !== route.method) {
                res.writeHead(404)
                res.end()
                return
              }
              const request = req as unknown as RouteRequest
              const response = res as unknown as RouteResponse
              void route.handler(request, response).catch((error: unknown) => {
                if (res.headersSent !== true) {
                  res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
                  res.end(JSON.stringify({ ok: false, error: messageOf(error) }))
                }
              })
            },
          })
        } catch (error) {
          log(`路由 ${route.path} 注册失败（可能有旧周期残留路由，需重启应用一次）：${messageOf(error)}`)
        }
        return () => dispose?.()
      },
      `${name}: POST ${route.path}`,
    )
  }
  for (const route of createRoutes(api)) registerRoute(route)

  // ---------- 会话里的 IM 机器人入口 ----------
  const cwdOf = (agent: Agent | undefined): string | undefined => (agent === undefined ? undefined : cwdFace.get(agent.session))

  /** 交付Agent现在的样子：线上那件的现状。 */
  const statusText = async (cwd: string | undefined): Promise<string> => {
    const domainName = await domainOfCwd(cwd)
    const entry = await resolveEntry(domainName)
    const run = await latestRun(entry)
    return run === undefined ? `域 ${entry.bundle.def.title} 里还没有上过线。说 /loop start <一句话标题> 让交付Agent启动。` : describeRun(run, firstLoopOf(entry))
  }

  /** 在线上那件工件当前等人的闸门上做决定。 */
  const decideActive = async (cwd: string | undefined, decision: 'approve' | 'reject', comment: string | undefined, by: string) => {
    const entry = await resolveEntry(await domainOfCwd(cwd))
    const run = await latestRun(entry)
    if (run === undefined || (run.status !== 'running' && run.status !== 'waiting_human')) throw new EngineError('线上没有在跑的工件，没有要确认的闸门')
    const gate = run.steps.find((step) => step.status === 'waiting_human')
    if (gate === undefined) throw new EngineError(`${run.id} 现在没有在等人的闸门`)
    return engine.decide({ domain: entry.bundle.def.name, runId: run.id, gateId: gate.id, decision, by, ...(comment === undefined || comment === '' ? {} : { comment }) })
  }

  /** 从 IM 入口上线，等它走到第一道闸门（最多一分钟），把现状带回来。 */
  const launchFromChat = async (cwd: string | undefined, title: string | undefined, by: string): Promise<{ runId: string; summary: string }> => {
    const domain = await domainOfCwd(cwd)
    const { entry, run } = await startRun({ ...(domain === undefined ? {} : { domain }), entry: 'im', ...(title === undefined ? {} : { title }), entryBy: by })
    const firstStop = new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), FIRST_STOP_WAIT_MS).unref())
    const settled = await Promise.race([engine.settled(entry.bundle.def.name, run.id), firstStop])
    return { runId: run.id, summary: describeRun(settled ?? run, firstLoopOf(entry)) }
  }

  ctx.tools.register(
    defineTool({
      name: 'loop_start',
      description:
        '让"交付Agent"启动一条端到端交付流水线：从问题发现一路走到发布，中间有三处要人确认，确认在 Loop 工作台或用 /loop approve、/loop reject 完成。用户对交付Agent说"启动交付"、"开始"、"跑一遍大 Loop"这类话时调用；只是问进度时不要调用，改用 loop_status。',
      parameters: {
        title: { type: 'string', description: '这件工件的一句话标题。用户没有明确给标题就不要填，由问题发现工序来定。' },
      },
      output: {
        schema: {
          type: 'object',
          properties: { summary: { type: 'string', required: true }, runId: { type: 'string' } },
          additionalProperties: false,
        },
        render: (_args, value) => [{ type: 'text', text: String(value.summary ?? '') }],
      },
      async execute(args, exec) {
        return launchFromChat(cwdOf(exec.agent), args.title, '会话')
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'loop_status',
      description: '查看"交付Agent"那条交付流水线的现状：哪件工件在线上、走到哪道工序、有没有在等人确认。用户问交付进度、流水线状态、大 Loop 跑到哪了的时候调用。',
      parameters: {},
      output: {
        schema: { type: 'object', properties: { summary: { type: 'string', required: true } }, additionalProperties: false },
        render: (_args, value) => [{ type: 'text', text: String(value.summary ?? '') }],
      },
      async execute(_args, exec) {
        return { summary: await statusText(cwdOf(exec.agent)) }
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'loop_decide',
      description: '在交付流水线当前等人确认的地方替用户做决定（通过或打回）。用户看了工作台或你转述的确认点后明确说"确认/通过/同意"或"打回/不同意"时调用，并把用户的原话放进 comment。',
      parameters: {
        decision: { type: 'string', required: true, description: 'approve（通过）或 reject（打回）。' },
        comment: { type: 'string', description: '用户的原话或理由。' },
      },
      output: {
        schema: { type: 'object', properties: { summary: { type: 'string', required: true } }, additionalProperties: false },
        render: (_args, value) => [{ type: 'text', text: String(value.summary ?? '') }],
      },
      async execute(args, exec) {
        const decision = args.decision === 'approve' ? 'approve' : args.decision === 'reject' ? 'reject' : undefined
        if (decision === undefined) throw new Error('decision 只能是 approve 或 reject')
        const run = await decideActive(cwdOf(exec.agent), decision, args.comment, '会话')
        const entry = await resolveEntry(run.domain)
        return { summary: describeRun(run, firstLoopOf(entry)) }
      },
    }),
  )

  // /loop 命令：不经过模型理解的确定性入口。命令服务是可选组合，没组就跳过。
  ctx.inject(['commands'], (commandCtx) => {
    const usage = [
      '用法：',
      '  /loop start <一句话标题>   让交付Agent启动交付',
      '  /loop status               看线上那件的现状',
      '  /loop approve <意见>       在等人的闸门上点通过',
      '  /loop reject <意见>        打回',
      '  /loop resume               宿主重启后接着推进',
      '  /loop cancel               取消线上那件',
    ].join('\n')
    commandCtx.commands.register({
      name: 'loop',
      description: '交付Agent：/loop start 启动交付，/loop status 看进度，/loop approve、/loop reject 在闸门上做决定',
      definitionId: name as NonNullable<CommandDefinition['definitionId']>,
      input: { hint: '[start|status|approve|reject|resume|cancel] [说明]' },
      handler: async ({ rawInput, agent }) => {
        const [verb = 'status', ...rest] = rawInput.trim().split(/\s+/)
        const comment = rest.join(' ')
        const cwd = cwdOf(agent)
        try {
          switch (verb) {
            case 'status':
              return { kind: 'success', text: `${await statusText(cwd)}\n\n${usage}` }
            case 'start': {
              if (comment === '') return { kind: 'error', text: `/loop start 后面要跟一句话标题。\n\n${usage}` }
              return { kind: 'success', text: (await launchFromChat(cwd, comment, '命令')).summary }
            }
            case 'approve':
            case 'reject': {
              const run = await decideActive(cwd, verb, comment, '命令')
              return { kind: 'success', text: `已${verb === 'approve' ? '通过' : '打回'}。\n${describeRun(run, firstLoopOf(await resolveEntry(run.domain)))}` }
            }
            case 'resume': {
              const entry = await resolveEntry(await domainOfCwd(cwd))
              const run = await latestRun(entry)
              if (run === undefined) return { kind: 'error', text: '线上没有可以接着推进的工件。' }
              const resumed = await engine.resume(entry.bundle.def.name, run.id)
              return { kind: 'success', text: describeRun(resumed ?? run, firstLoopOf(entry)) }
            }
            case 'cancel': {
              const entry = await resolveEntry(await domainOfCwd(cwd))
              const run = await latestRun(entry)
              if (run === undefined) return { kind: 'error', text: '线上没有在跑的工件。' }
              return { kind: 'success', text: describeRun((await engine.cancel(entry.bundle.def.name, run.id, '命令')) ?? run, firstLoopOf(entry)) }
            }
            default:
              return { kind: 'error', text: `不认识 /loop ${verb}。\n\n${usage}` }
          }
        } catch (error) {
          return { kind: 'error', text: messageOf(error) }
        }
      },
    })
  })

  ctx.effect(() => () => void runner.dispose(), `${name}: expert runner lifecycle`)
}
