/**
 * Loop 工作台：整条流水线的运行状态、每道工序的数据、人工闸门。
 * 数据只有两个来源：打开时拿一次快照，之后由事件流推全量快照。
 * @module dsh-plugin-zn-agent-loop-system/client/workbench
 */
import React, { useEffect, useState } from 'react'
import type { LoopRun, LoopStepView, LoopView, RunStatus, StepState, WorkbenchState } from '../shared/types.ts'
import { api, type WorkbenchFile } from './api.ts'
import { Belt, STATUS_WORD, Swimlanes, itemIndex } from './belt.tsx'

export interface PageProps {
  readonly t: (key: string) => string
}

/** 宿主给工作台的动作，由 index.ts 在拿到宿主服务后交进来。 */
export interface HostActions {
  /** 打开一个子会话，看专家在里面干了什么。 */
  openSession(sessionId: string): void
}

let hostActions: HostActions | null = null

export function setHostActions(actions: HostActions | null): void {
  hostActions = actions
}

const RUN_WORD: Readonly<Record<RunStatus, string>> = {
  running: '进行中',
  waiting_human: '等人确认',
  done: '已完成',
  closed: '已下线',
  failed: '失败',
  cancelled: '已取消',
}

const ENTRY_WORD: Readonly<Record<LoopView['entries'][number]['id'], string>> = {
  manual: '手动',
  im: 'IM 机器人',
  scheduled: '定时',
  webhook: 'webhook',
}

const FINAL: ReadonlySet<string> = new Set(['done', 'closed', 'failed', 'cancelled'])
/** 只在宿主进程里存活的状态；一件在跑的工件一道都不在其中，说明是被重启打断了。 */
const TRANSIENT: ReadonlySet<string> = new Set(['arrived', 'running', 'produced', 'confirming'])

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))
const pad = (value: number): string => String(value).padStart(2, '0')

function fmtDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, ms)} 毫秒`
  const seconds = Math.round(ms / 1000)
  return seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${pad(seconds % 60)} 秒`
}

function fmtTime(ts: number): string {
  const date = new Date(ts)
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** 现在几点：加工中的工序要显示"已用多久"，每秒走一下。 */
function useClock(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return undefined
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [active])
  return now
}

export function WorkbenchPage(props: PageProps): React.ReactElement {
  const [state, setState] = useState<WorkbenchState | null>(null)
  const [error, setError] = useState<string | undefined>()
  /** 手选的域；没选就不传，由宿主决定默认域。 */
  const [domain, setDomain] = useState<string | undefined>()
  const [picked, setPicked] = useState<string | undefined>()
  const [stepPick, setStepPick] = useState<string | undefined>()
  const [comment, setComment] = useState('')
  const [notice, setNotice] = useState<{ tone: 'ok' | 'bad'; text: string } | undefined>()
  const [viewer, setViewer] = useState<string | undefined>()
  const [busy, setBusy] = useState(false)
  const now = useClock(state?.runs.some((run) => run.status === 'running') ?? false)

  // 先拿快照，再挂事件流；断了 3 秒后重来
  useEffect(() => {
    const controller = new AbortController()
    void (async () => {
      for (;;) {
        try {
          setState((await api.state(domain)).state)
          setError(undefined)
          await api.openStream(domain, setState, controller.signal)
        } catch (caught) {
          if (!controller.signal.aborted) setError(messageOf(caught))
        }
        if (controller.signal.aborted) return
        await sleep(3000)
      }
    })()
    return () => controller.abort()
  }, [domain])

  const runs = state?.runs ?? []
  const active = runs.find((run) => !FINAL.has(run.status))
  const run = runs.find((item) => item.id === picked) ?? active ?? runs[0]
  const loop = state?.loop ?? null
  const domainName = domain ?? state?.activeDomain

  // 换了一件工件，工位选择跟着回到"正在发生的那道"
  useEffect(() => setStepPick(undefined), [run?.id])

  const gate = run?.status === 'waiting_human' ? run.steps.find((step) => step.status === 'waiting_human') : undefined
  const gateView = gate === undefined ? undefined : loop?.steps.find((step) => step.id === gate.id)
  const step = run === undefined ? undefined : run.steps.find((item) => item.id === stepPick) ?? run.steps[Math.max(0, itemIndex(run))]
  const stepView = step === undefined ? undefined : loop?.steps.find((item) => item.id === step.id)
  const interrupted = run?.status === 'running' && !run.steps.some((item) => TRANSIENT.has(item.status))

  /** 一个动作：期间按钮按下不响应，结果说在大盘上。 */
  const act = (work: () => Promise<string>): void => {
    setBusy(true)
    setNotice(undefined)
    void work()
      .then((text) => setNotice({ tone: 'ok', text }))
      .catch((caught: unknown) => setNotice({ tone: 'bad', text: messageOf(caught) }))
      .finally(() => setBusy(false))
  }
  const needDomain = (): string => {
    if (domainName === undefined) throw new Error('还没有加载任何域：把知识库里的域目录设为工作区，或在插件设置里填 domainRoots')
    return domainName
  }

  return (
    <div className="znloop-root">
      <header className="znloop-bar">
        <h1 className="znloop-title">{props.t('title')}</h1>
        <label className="znloop-domain">
          域
          <select value={domainName ?? ''} disabled={(state?.domains.length ?? 0) < 2} onChange={(event) => setDomain(event.target.value === '' ? undefined : event.target.value)}>
            {(state?.domains ?? []).map((item) => (
              <option key={item.name} value={item.name}>
                {item.title}
              </option>
            ))}
          </select>
        </label>
        <div className="znloop-entries">
          <button type="button" className="znloop-btn znloop-btn-primary" disabled={busy || active !== undefined || state === null} onClick={() => act(async () => `${(await api.start(needDomain())).run.id} 已上线`)} title={active === undefined ? '从手动入口让一件工件上线' : '线上已经有工件，等它走完或先取消'}>
            ▶ 上线一件
          </button>
          {loop?.entries.map((entry) => (
            <EntryChip
              key={entry.id}
              entry={entry}
              onUse={() => {
                void navigator.clipboard?.writeText(`@${entry.mention ?? '机器人'} 启动交付`).catch(() => undefined)
                setNotice({ tone: 'ok', text: `已复制「@${entry.mention ?? '机器人'} 启动交付」：到任意会话里粘贴发送，或者在那里输入 /loop start <一句话标题>` })
              }}
            />
          ))}
          <button type="button" className="znloop-btn" disabled={busy} onClick={() => act(async () => ((await api.reload()).state.problems.length === 0 ? '已重新加载' : '已重新加载，但有诊断，看顶部'))}>
            重新加载
          </button>
        </div>
      </header>

      {error !== undefined && <div className="znloop-problems">连不上宿主半边：{error}（3 秒后重试）</div>}
      {(state?.problems.length ?? 0) > 0 && (
        <div className="znloop-problems">
          {state?.problems.map((problem) => (
            <p key={problem}>⚠ {problem}</p>
          ))}
        </div>
      )}
      {notice !== undefined && <div className={`znloop-notice is-${notice.tone}`}>{notice.text}</div>}

      {state !== null && loop === null && <div className="znloop-empty">没有可画的流水线：域里要有 loops/ 下的 loop 定义。</div>}
      {state !== null && loop !== null && run === undefined && <div className="znloop-empty">线上还没有工件。点「上线一件」开始。</div>}

      {loop !== null && run !== undefined && (
        <div className="znloop-body">
          <aside className="znloop-runs">
            <div className="znloop-runs-head">运行件（{runs.length}）</div>
            {runs.map((item) => (
              <button key={item.id} type="button" className={`znloop-run${item.id === run.id ? ' is-current' : ''}`} onClick={() => setPicked(item.id)} title={item.title}>
                <span className={`znloop-dot znloop-dot-${item.status}`} aria-hidden="true" />
                <span className="znloop-run-id">{item.id}</span>
                <span className="znloop-run-status">{RUN_WORD[item.status]}</span>
              </button>
            ))}
          </aside>

          <main className="znloop-main">
            <div className="znloop-run-head">
              <span className={`znloop-badge znloop-badge-${run.status}`}>{RUN_WORD[run.status]}</span>
              <strong>{run.title}</strong>
              <span className="znloop-run-meta">
                {run.id} · 入口 {ENTRY_WORD[run.entry]}
                {run.entryBy === undefined ? '' : `（${run.entryBy}）`} · {fmtTime(run.createdAt)} 上线
              </span>
              <span className="znloop-run-tools">
                {interrupted && (
                  <button type="button" className="znloop-btn" disabled={busy} onClick={() => act(async () => `${(await api.resume(needDomain(), run.id)).run?.id} 接着推进`)}>
                    接着推进
                  </button>
                )}
                {!FINAL.has(run.status) && (
                  <button type="button" className="znloop-btn znloop-btn-danger" disabled={busy} onClick={() => act(async () => `${(await api.cancel(needDomain(), run.id)).run?.id} 已取消`)}>
                    取消
                  </button>
                )}
              </span>
            </div>
            {run.closedReason !== undefined && <p className="znloop-reason">{run.closedReason}</p>}

            <Belt run={run} loop={loop} selected={step?.id} onSelect={setStepPick} />

            {gate !== undefined && gateView !== undefined && (
              <section className="znloop-gate">
                <div className="znloop-gate-ask">👤 {gateView.human}</div>
                {gateView.brief !== undefined && <p className="znloop-gate-brief">{gateView.brief}</p>}
                <p className="znloop-gate-basis">
                  依据：
                  {run.steps
                    .filter((item) => item.status === 'done' && item.output !== undefined)
                    .slice(-3)
                    .flatMap((item) => item.output ?? [])
                    .filter((file) => file.exists)
                    .map((file) => (
                      <button key={file.path} type="button" className="znloop-link" onClick={() => setViewer(file.path)}>
                        {file.label}
                      </button>
                    ))}
                </p>
                <textarea className="znloop-gate-input" rows={2} placeholder="意见（可以留空）" value={comment} onChange={(event) => setComment(event.target.value)} />
                <div className="znloop-gate-actions">
                  <button
                    type="button"
                    className="znloop-btn znloop-btn-primary"
                    disabled={busy}
                    onClick={() =>
                      act(async () => {
                        await api.decide({ domain: needDomain(), runId: run.id, gateId: gate.id, decision: 'approve', ...(comment.trim() === '' ? {} : { comment: comment.trim() }) })
                        setComment('')
                        return '已确认，工件继续往下走'
                      })
                    }
                  >
                    确认
                  </button>
                  <button
                    type="button"
                    className="znloop-btn znloop-btn-danger"
                    disabled={busy}
                    onClick={() =>
                      act(async () => {
                        await api.decide({ domain: needDomain(), runId: run.id, gateId: gate.id, decision: 'reject', ...(comment.trim() === '' ? {} : { comment: comment.trim() }) })
                        setComment('')
                        return '已打回'
                      })
                    }
                  >
                    打回
                  </button>
                </div>
              </section>
            )}

            <Swimlanes run={run} loop={loop} selected={step?.id} onSelect={setStepPick} />

            {step !== undefined && (
              <StepDetail
                run={run}
                step={step}
                view={stepView}
                now={now}
                onOpen={(path) => setViewer(path)}
                onOpenSession={(sessionId) => (hostActions === null ? setNotice({ tone: 'bad', text: '这个宿主没提供打开会话的能力' }) : hostActions.openSession(sessionId))}
              />
            )}
          </main>
        </div>
      )}

      {viewer !== undefined && domainName !== undefined && <FileViewer domain={domainName} path={viewer} onClose={() => setViewer(undefined)} />}
    </div>
  )
}

/** 触发入口：可用的能点，只有概念的置灰并说明。 */
function EntryChip({ entry, onUse }: { entry: LoopView['entries'][number]; onUse: () => void }): React.ReactElement | null {
  const label = entry.id === 'im' ? `@${entry.mention ?? '机器人'}` : ENTRY_WORD[entry.id]
  if (!entry.enabled) return <span className="znloop-entry is-concept" title={entry.note ?? '这版只有概念入口'}>{label} ○ 概念</span>
  if (entry.id === 'manual') return null
  return (
    <button type="button" className="znloop-entry is-on" onClick={onUse} title="点一下复制发起语，到会话里粘贴发送">
      {label} ●
    </button>
  )
}

interface StepDetailProps {
  readonly run: LoopRun
  readonly step: StepState
  readonly view: LoopStepView | undefined
  readonly now: number
  readonly onOpen: (path: string) => void
  readonly onOpenSession: (sessionId: string) => void
}

function StepDetail({ run, step, view, now, onOpen, onOpenSession }: StepDetailProps): React.ReactElement {
  const confirm = step.confirm
  const outputs = step.output ?? []
  const transcript = `.loop/runs/${run.id}/${step.id}.transcript.md`
  return (
    <section className="znloop-detail">
      <header className="znloop-detail-head">
        <h2>{view?.title ?? step.id}</h2>
        <span className={`znloop-badge znloop-badge-${step.status}`}>{STATUS_WORD[step.status]}</span>
        {view?.human !== undefined && <span className="znloop-badge znloop-badge-gate">👤 {view.human}</span>}
      </header>
      <dl className="znloop-facts">
        <dt>执行者</dt>
        <dd>{step.executorLabel ?? view?.executorLabel ?? '—'}</dd>
        <dt>尝试</dt>
        <dd>
          第 {step.attempts} 次
          {step.returns === undefined ? '' : ` · 被打回 ${step.returns} 次`}
        </dd>
        <dt>耗时</dt>
        <dd>{step.durationMs !== undefined ? fmtDuration(step.durationMs) : step.startedAt === undefined ? '—' : `已用 ${fmtDuration(now - step.startedAt)}`}</dd>
        {step.sessionId !== undefined && (
          <>
            <dt>子会话</dt>
            <dd>
              <span className="znloop-mono">{step.sessionId.slice(0, 8)}</span>
              <button type="button" className="znloop-link" onClick={() => onOpenSession(step.sessionId ?? '')}>
                打开会话
              </button>
            </dd>
          </>
        )}
      </dl>
      {step.activity !== undefined && <p className="znloop-activity">{step.activity}</p>}
      {step.error !== undefined && <p className="znloop-step-error">{step.error}</p>}
      {view?.brief !== undefined && <p className="znloop-brief">{view.brief}</p>}

      {outputs.length > 0 && (
        <>
          <h3>产出</h3>
          <ul className="znloop-files">
            {outputs.map((file) => (
              <li key={`${file.label}:${file.path}`}>
                <button type="button" className="znloop-link znloop-mono" disabled={!file.exists} onClick={() => onOpen(file.path)} title={file.path}>
                  {file.exists ? '📄' : '⸱'} {file.label}
                </button>
                <span className="znloop-mono znloop-path">{file.path}</span>
              </li>
            ))}
          </ul>
        </>
      )}

      {confirm?.kind === 'auto' && (
        <>
          <h3>系统确认{confirm.passed ? ' · 通过' : ' · 未通过'}</h3>
          <ul className="znloop-checks">
            {confirm.checks.map((check) => (
              <li key={check.check} className={check.passed ? 'is-pass' : 'is-fail'}>
                <span className="znloop-check-mark">{check.passed ? '✓' : '✕'}</span>
                <span className="znloop-check-name">{check.check}</span>
                <span className="znloop-check-detail">{check.detail}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      {confirm?.kind === 'human' && (
        <p className="znloop-brief">
          人在这里{confirm.decision === 'reject' ? '打了回票' : '点了确认'}
          {confirm.comment === undefined ? '' : `：「${confirm.comment}」`}
          {confirm.by === undefined ? '' : `（${confirm.by}）`}
        </p>
      )}

      {step.changedFiles !== undefined && step.changedFiles.length > 0 && (
        <>
          <h3>改动的文件</h3>
          <ul className="znloop-files">
            {step.changedFiles.map((path) => (
              <li key={path}>
                <span className="znloop-mono znloop-path">{path}</span>
              </li>
            ))}
          </ul>
        </>
      )}

      {step.history.length > 0 && (
        <>
          <h3>历史</h3>
          <ol className="znloop-history">
            {step.history.map((item, index) => (
              <li key={index}>
                <span className={`znloop-badge znloop-badge-${item.outcome === 'done' ? 'done' : item.outcome === 'closed' ? 'closed' : item.outcome === 'cancelled' ? 'cancelled' : 'rejected'}`}>{item.outcome}</span>
                <span>
                  第 {item.attempt} 次 · {fmtTime(item.startedAt)}
                  {item.endedAt === undefined ? '' : ` · 用时 ${fmtDuration(item.endedAt - item.startedAt)}`}
                </span>
                {item.detail !== undefined && <span className="znloop-history-detail">{item.detail}</span>}
              </li>
            ))}
          </ol>
        </>
      )}

      {step.kind === 'work' && step.sessionId !== undefined && (
        <button type="button" className="znloop-link" onClick={() => onOpen(transcript)}>
          对话记录（专家在里面做了什么）
        </button>
      )}
    </section>
  )
}

function FileViewer({ domain, path, onClose }: { domain: string; path: string; onClose: () => void }): React.ReactElement {
  const [file, setFile] = useState<WorkbenchFile | undefined>()
  const [error, setError] = useState<string | undefined>()
  useEffect(() => {
    let alive = true
    setFile(undefined)
    setError(undefined)
    void api.file(domain, path).then(
      (result) => {
        if (alive) setFile(result.file)
      },
      (caught: unknown) => {
        if (alive) setError(messageOf(caught))
      },
    )
    return () => {
      alive = false
    }
  }, [domain, path])
  return (
    <div className="znloop-viewer" role="dialog" aria-modal="true" onClick={onClose}>
      <div className="znloop-viewer-body" onClick={(event) => event.stopPropagation()}>
        <header className="znloop-viewer-head">
          <span className="znloop-mono">{path}</span>
          <button type="button" className="znloop-btn" onClick={onClose}>
            关闭
          </button>
        </header>
        <pre className="znloop-viewer-text">{error ?? file?.text ?? '读取中…'}</pre>
        {file?.truncated === true && <p className="znloop-brief">文件太长，只显示前面一部分。</p>}
      </div>
    </div>
  )
}
