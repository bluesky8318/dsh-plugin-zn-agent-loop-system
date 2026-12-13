/**
 * 大盘和会话入口共用的 HTTP 接口（同源相对路径，POST + JSON）：
 *   /api/zn-loop/state    全量快照：域、所有运行件、loop 画线数据
 *   /api/zn-loop/stream   SSE：流水线上每有变化推一帧快照，连上先推一帧
 *   /api/zn-loop/start    上线一件
 *   /api/zn-loop/decide   在闸门上做决定
 *   /api/zn-loop/resume   宿主重启后接着推进
 *   /api/zn-loop/cancel   取消一件
 *   /api/zn-loop/file     读域里的一个文件（产出、对话记录）
 *   /api/zn-loop/reload   重新加载域定义
 * 所有路由要求静态防误触头 `x-zn-loop: 1`。
 */
import { EngineError } from './loop/engine.ts'
import type { EntryId, LoopRun, LoopView, WorkbenchState } from './shared/types.ts'

/** 插件路由防误触头。 */
export const GUARD_HEADER = 'x-zn-loop'

export const ROUTES = {
  state: '/api/zn-loop/state',
  stream: '/api/zn-loop/stream',
  start: '/api/zn-loop/start',
  decide: '/api/zn-loop/decide',
  resume: '/api/zn-loop/resume',
  cancel: '/api/zn-loop/cancel',
  file: '/api/zn-loop/file',
  reload: '/api/zn-loop/reload',
} as const

/** IncomingMessage 的结构面。 */
export interface RouteRequest {
  url?: string
  method?: string
  headers?: Record<string, string | string[] | undefined>
  on?(event: string, cb: () => void): unknown
  destroy?(): unknown
  [Symbol.asyncIterator](): AsyncIterable<string | Uint8Array>
}

/** ServerResponse 的结构面。 */
export interface RouteResponse {
  writeHead(code: number, headers?: Record<string, string>): unknown
  end(payload?: string): unknown
  write(payload: string): boolean | void
  flushHeaders?(): unknown
  once?(event: string, cb: () => void): unknown
  destroyed?: boolean
  writableEnded?: boolean
  headersSent?: boolean
}

export interface LoopRoute {
  readonly path: string
  readonly method: 'POST'
  handler(req: RouteRequest, res: RouteResponse): Promise<void>
}

/** 路由背后要用到的能力，由插件入口提供。 */
export interface LoopApi {
  /** 域定义加载失败的诊断，显示在大盘顶部。 */
  problems(): string[]
  domains(): WorkbenchState['domains']
  defaultDomain(): string | undefined
  /** 某个会话所在的域：从会话工作目录往上找 domain.json。 */
  domainOfSession(sessionId: string): Promise<string | undefined>
  runs(): Promise<LoopRun[]>
  loopOf(domain: string | undefined): LoopView | null
  start(input: StartInput): Promise<LoopRun>
  decide(input: DecideInput): Promise<LoopRun>
  resume(domain: string, runId: string): Promise<LoopRun | undefined>
  cancel(domain: string, runId: string, by?: string): Promise<LoopRun | undefined>
  readFile(domain: string, path: string): Promise<WorkbenchFile | undefined>
  reload(): Promise<void>
  /** 订阅流水线事件，返回取消订阅的函数。 */
  subscribe(listener: () => void): () => void
}

export interface StartInput {
  readonly domain?: string
  readonly entry: EntryId
  readonly title?: string
  readonly entryBy?: string
}

export interface DecideInput {
  readonly domain: string
  readonly runId: string
  readonly gateId: string
  readonly decision: 'approve' | 'reject'
  readonly comment?: string
  readonly by?: string
}

export interface WorkbenchFile {
  readonly path: string
  readonly name: string
  readonly text: string
  readonly truncated: boolean
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))
/** 调用方传错参数（引擎的 EngineError）回 400，其余回 500。 */
const statusOf = (error: unknown): number => (error instanceof EngineError ? 400 : 500)

const ENTRY_IDS: readonly EntryId[] = ['manual', 'im', 'scheduled', 'webhook']

function json(res: RouteResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(payload))
}

const fail = (res: RouteResponse, status: number, error: string): void => void json(res, status, { ok: false, error })

/** 读取并解析 JSON 请求体（带 256KB 上限）。 */
export async function readJsonBody(req: RouteRequest, limit = 256 * 1024): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = []
  let size = 0
  try {
    for await (const chunk of req as unknown as AsyncIterable<string | Uint8Array>) {
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk)
      size += buffer.length
      if (size > limit) {
        req.destroy?.()
        return null
      }
      chunks.push(buffer)
    }
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

const text = (body: Record<string, unknown>, key: string): string | undefined => {
  const value = body[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** SSE 一帧最多 120ms 合一次：加工中的事件一来一串，不必一条一帧。 */
const FLUSH_DELAY_MS = 120

export function createRoutes(api: LoopApi): LoopRoute[] {
  async function snapshot(domain: string | undefined): Promise<WorkbenchState> {
    return {
      domains: api.domains(),
      runs: await api.runs(),
      loop: api.loopOf(domain),
      problems: api.problems(),
      ...(domain === undefined ? {} : { activeDomain: domain }),
    }
  }

  /** 要看哪个域：请求里点名了就用它；否则看请求所属会话的工作目录；再不然用默认域。 */
  async function pickDomain(body: Record<string, unknown>): Promise<string | undefined> {
    const named = text(body, 'domain')
    if (named !== undefined) return named
    const session = text(body, 'session')
    return session === undefined ? api.defaultDomain() : api.domainOfSession(session)
  }

  async function handle(req: RouteRequest, res: RouteResponse, run: (body: Record<string, unknown>) => Promise<void>): Promise<void> {
    if (req.headers?.[GUARD_HEADER] !== '1') return fail(res, 403, 'missing plugin header')
    const body = await readJsonBody(req)
    if (body === null) return fail(res, 400, 'invalid body')
    try {
      await run(body)
    } catch (error) {
      fail(res, statusOf(error), messageOf(error))
    }
  }

  const post = (path: string, run: (body: Record<string, unknown>, req: RouteRequest, res: RouteResponse) => Promise<void>): LoopRoute => ({
    path,
    method: 'POST',
    handler: (req, res) => handle(req, res, (body) => run(body, req, res)),
  })

  return [
    post(ROUTES.state, async (body, _req, res) => json(res, 200, { ok: true, state: await snapshot(await pickDomain(body)) })),

    post(ROUTES.stream, async (body, req, res) => {
      const domain = await pickDomain(body)
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
      res.flushHeaders?.()
      let timer: NodeJS.Timeout | undefined
      let stopped = false
      const push = async (): Promise<void> => {
        const state = await snapshot(domain)
        if (stopped) return
        try {
          res.write(`data: ${JSON.stringify({ type: 'state', state })}\n\n`)
        } catch {
          stop()
        }
      }
      const unsubscribe = api.subscribe(() => {
        clearTimeout(timer)
        timer = setTimeout(() => void push(), FLUSH_DELAY_MS)
      })
      const beat = setInterval(() => {
        try {
          res.write(': ping\n\n')
        } catch {
          stop()
        }
      }, 25000)
      beat.unref?.()
      const stop = (): void => {
        stopped = true
        clearInterval(beat)
        clearTimeout(timer)
        unsubscribe()
      }
      // IncomingMessage 的 'close' 可能只代表 POST body 结束，用 aborted + res close 双保险。
      req.on?.('aborted', stop)
      res.once?.('close', stop)
      await push()
    }),

    post(ROUTES.start, async (body, _req, res) => {
      const entry = text(body, 'entry') ?? 'manual'
      if (!(ENTRY_IDS as readonly string[]).includes(entry)) return fail(res, 400, `没有 ${entry} 这个入口`)
      const domain = await pickDomain(body)
      const title = text(body, 'title')
      const by = text(body, 'by')
      json(res, 200, {
        ok: true,
        run: await api.start({
          entry: entry as EntryId,
          ...(domain === undefined ? {} : { domain }),
          ...(title === undefined ? {} : { title }),
          ...(by === undefined ? {} : { entryBy: by }),
        }),
      })
    }),

    post(ROUTES.decide, async (body, _req, res) => {
      const domain = text(body, 'domain')
      const runId = text(body, 'runId')
      const gateId = text(body, 'gateId')
      const decision = text(body, 'decision')
      const comment = text(body, 'comment')
      const by = text(body, 'by')
      if (domain === undefined || runId === undefined || gateId === undefined || (decision !== 'approve' && decision !== 'reject')) return fail(res, 400, '要有 domain、runId、gateId，decision 只能是 approve 或 reject')
      json(res, 200, { ok: true, run: await api.decide({ domain, runId, gateId, decision, ...(comment === undefined ? {} : { comment }), ...(by === undefined ? {} : { by }) }) })
    }),

    post(ROUTES.resume, async (body, _req, res) => {
      const domain = text(body, 'domain') ?? (await pickDomain(body))
      const runId = text(body, 'runId')
      if (domain === undefined || runId === undefined) return fail(res, 400, '要有 domain 和 runId')
      json(res, 200, { ok: true, run: await api.resume(domain, runId) })
    }),

    post(ROUTES.cancel, async (body, _req, res) => {
      const domain = text(body, 'domain') ?? (await pickDomain(body))
      const runId = text(body, 'runId')
      if (domain === undefined || runId === undefined) return fail(res, 400, '要有 domain 和 runId')
      json(res, 200, { ok: true, run: await api.cancel(domain, runId, text(body, 'by')) })
    }),

    post(ROUTES.file, async (body, _req, res) => {
      const domain = text(body, 'domain') ?? (await pickDomain(body))
      const path = text(body, 'path')
      if (domain === undefined || path === undefined) return fail(res, 400, '要有 domain 和 path')
      const file = await api.readFile(domain, path)
      if (file === undefined) return fail(res, 404, `读不到 ${path}`)
      json(res, 200, { ok: true, file })
    }),

    post(ROUTES.reload, async (body, _req, res) => {
      await api.reload()
      json(res, 200, { ok: true, state: await snapshot(await pickDomain(body)) })
    }),
  ]
}

