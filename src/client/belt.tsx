/**
 * 流水线：一条传送带，工件从左往右走，每道工序是一个工位。
 * 下钻区把交付线按角色拆成泳道：团长一行、每位子专家一行、系统一行。
 * 动效全部是 CSS 过渡和关键帧（见 styles.ts），并跟随系统"减弱动态效果"。
 * @module dsh-plugin-zn-agent-loop-system/client/belt
 */
import React, { useEffect, useRef, useState } from 'react'
import type { LoopRun, LoopView, StepState, StepStatus } from '../shared/types.ts'

/** 工件正停在这些状态之一的工位上。 */
const ON_STATION: ReadonlySet<StepStatus> = new Set(['arrived', 'running', 'produced', 'confirming', 'waiting_human', 'failed', 'rejected'])

export const STATUS_WORD: Readonly<Record<StepStatus, string>> = {
  pending: '待加工',
  arrived: '到件',
  running: '加工中',
  produced: '已产出',
  confirming: '确认中',
  waiting_human: '等人确认',
  done: '已放行',
  failed: '未通过',
  rejected: '被打回',
  skipped: '已跳过',
}

/** 工件此刻在哪个工位：正在发生的工序；都不在的话取最后放行的那道。 */
export function itemIndex(run: LoopRun): number {
  const active = run.steps.findIndex((step) => ON_STATION.has(step.status))
  return active >= 0 ? active : run.steps.findLastIndex((step) => step.status === 'done')
}

/** 工位格子里的小图标。 */
function markOf(status: StepStatus, kind: StepState['kind']): React.ReactNode {
  switch (status) {
    case 'done':
      return '✓'
    case 'failed':
      return '✕'
    case 'rejected':
      return '↩'
    case 'waiting_human':
      return kind === 'gate' ? '👤' : '？'
    case 'running':
      return <span className="znloop-spinner" aria-hidden="true" />
    case 'produced':
      return '▸'
    case 'confirming':
    case 'arrived':
      return '…'
    default:
      return null
  }
}

const stageStatus = (run: LoopRun, ids: readonly string[]): 'done' | 'active' | 'waiting' | 'idle' => {
  const members = run.steps.filter((step) => ids.includes(step.id))
  if (members.some((step) => step.status === 'waiting_human')) return 'waiting'
  if (members.length > 0 && members.every((step) => step.status === 'done')) return 'done'
  return members.some((step) => ON_STATION.has(step.status)) ? 'active' : 'idle'
}

interface BeltProps {
  readonly run: LoopRun
  readonly loop: LoopView
  readonly selected: string | undefined
  readonly onSelect: (stepId: string) => void
}

export function Belt({ run, loop, selected, onSelect }: BeltProps): React.ReactElement {
  const index = itemIndex(run)
  const previous = useRef(index)
  const [backward, setBackward] = useState(false)

  // 打回或返修时工件往回走：倒退这一下闪红
  useEffect(() => {
    if (index < previous.current) {
      setBackward(true)
      const timer = setTimeout(() => setBackward(false), 1600)
      previous.current = index
      return () => clearTimeout(timer)
    }
    previous.current = index
    return undefined
  }, [index])

  return (
    <div className="znloop-line">
      <div className="znloop-stages">
        {loop.stages.map((stage, stageIndex) => {
          const stepViews = loop.steps.filter((step) => step.stage === stage.id)
          return (
            <section key={stage.id} className={`znloop-stage is-${stageStatus(run, stepViews.map((step) => step.id))}`} style={{ flexGrow: stepViews.length }}>
              <header className="znloop-stage-head">
                <span className="znloop-stage-no">{['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧'][stageIndex] ?? `${stageIndex + 1}.`}</span>
                {stage.title}
              </header>
              <div className="znloop-stations">
                {stepViews.map((step) => {
                  const state = run.steps.find((item) => item.id === step.id)
                  const status = state?.status ?? 'pending'
                  const files = state?.output ?? []
                  return (
                    <button
                      key={step.id}
                      type="button"
                      className={`znloop-st znloop-st-${status}${step.kind === 'gate' ? ' znloop-st-gate' : ''}${selected === step.id ? ' is-selected' : ''}`}
                      onClick={() => onSelect(step.id)}
                      title={`${step.title} · ${STATUS_WORD[status]}${state?.executorLabel === undefined ? '' : ` · ${state.executorLabel}`}`}
                    >
                      <span className="znloop-st-box">{markOf(status, step.kind)}</span>
                      <span className="znloop-st-name">{step.title}</span>
                      {status === 'running' && state?.activity !== undefined && <span className="znloop-st-activity">{state.activity}</span>}
                      {status === 'produced' && (
                        <span className="znloop-st-files" aria-hidden="true">
                          {files.slice(0, 3).map((file, fileIndex) => (
                            <i key={`${file.path}-${fileIndex}`} style={{ animationDelay: `${fileIndex * 160}ms` }}>
                              {file.label}
                            </i>
                          ))}
                        </span>
                      )}
                    </button>
                  )
                })}
              </div>
            </section>
          )
        })}
      </div>
      <div className="znloop-belt" aria-hidden="true">
        <div className="znloop-belt-stripes" />
        <div className={`znloop-item${backward ? ' is-backward' : ''}`} style={{ left: `${((index + 0.5) / run.steps.length) * 100}%` }}>
          <span className="znloop-item-name">{run.id}</span>
        </div>
      </div>
    </div>
  )
}

interface SwimlanesProps {
  readonly run: LoopRun
  readonly loop: LoopView
  readonly selected: string | undefined
  readonly onSelect: (stepId: string) => void
}

/** 交付线下钻：按执行者拆成泳道，列是工序顺序，行是角色。 */
export function Swimlanes({ run, loop, selected, onSelect }: SwimlanesProps): React.ReactElement | null {
  const teamLine = loop.lines.find((line) => line.team !== undefined)
  if (teamLine === undefined) return null
  const steps = loop.steps.filter((step) => step.line === teamLine.id)
  const lanes: string[] = []
  for (const step of steps) {
    const label = run.steps.find((item) => item.id === step.id)?.executorLabel ?? step.executorLabel
    if (!lanes.includes(label)) lanes.push(label)
  }
  return (
    <div className="znloop-swim">
      <div className="znloop-swim-title">
        下钻 · {teamLine.title}
        <span className="znloop-swim-team">{teamLine.team}</span>
      </div>
      <div className="znloop-swim-grid" style={{ gridTemplateColumns: `minmax(96px, 148px) repeat(${steps.length}, minmax(44px, 1fr))` }}>
        <div className="znloop-swim-head" />
        {steps.map((step) => (
          <div key={step.id} className={`znloop-swim-col${step.kind === 'gate' ? ' is-gate' : ''}`} title={step.title}>
            {step.title}
          </div>
        ))}
        {lanes.map((lane) => (
          <React.Fragment key={lane}>
            <div className="znloop-swim-lane">{lane}</div>
            {steps.map((step) => {
              const mine = (run.steps.find((item) => item.id === step.id)?.executorLabel ?? step.executorLabel) === lane
              const state = run.steps.find((item) => item.id === step.id)
              if (!mine || state === undefined) return <div key={step.id} className="znloop-swim-cell" />
              return (
                <div key={step.id} className="znloop-swim-cell">
                  <button type="button" className={`znloop-chip znloop-chip-${state.status}${selected === step.id ? ' is-selected' : ''}`} onClick={() => onSelect(step.id)} title={STATUS_WORD[state.status]}>
                    {STATUS_WORD[state.status]}
                    {state.returns !== undefined && state.returns > 0 ? ` · 返${state.returns}` : ''}
                  </button>
                </div>
              )
            })}
          </React.Fragment>
        ))}
      </div>
    </div>
  )
}
