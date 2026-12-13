/**
 * 把一件工件的状态说成几行人话。会话里的工具、/loop 命令共用。
 */
import type { LoopRun, RunStatus, StepState } from './shared/types.ts'
import type { LoopDef } from './loop/schema.ts'

const STATUS_WORDS: Readonly<Record<RunStatus, string>> = {
  running: '进行中',
  waiting_human: '等人确认',
  done: '已完成',
  closed: '已下线',
  failed: '失败',
  cancelled: '已取消',
}

const titleOf = (loop: LoopDef | undefined, step: StepState): string => loop?.steps.find((item) => item.id === step.id)?.title ?? step.id

/** 一道工序此刻在做什么。 */
export function describeStep(step: StepState, loop: LoopDef | undefined): string | undefined {
  const title = titleOf(loop, step)
  switch (step.status) {
    case 'arrived':
      return `${title}：到件`
    case 'running':
      return `${title}：${step.executorLabel ?? ''}在加工${step.activity === undefined ? '' : `（${step.activity}）`}`
    case 'produced':
      return `${title}：已产出，等确认`
    case 'confirming':
      return `${title}：确认中`
    case 'waiting_human': {
      const gate = loop?.steps.find((item) => item.id === step.id)
      return `${title}：等人确认——${gate?.kind === 'gate' ? gate.human : ''}`
    }
    case 'failed':
      return `${title}：没通过${step.error === undefined ? '' : `（${step.error}）`}`
    case 'rejected':
      return `${title}：被打回`
    default:
      return undefined
  }
}

/** 一件工件的现状：标题一行，正在发生的工序一行，收尾原因一行。 */
export function describeRun(run: LoopRun, loop: LoopDef | undefined): string {
  const lines = [`${run.id}「${run.title}」· ${STATUS_WORDS[run.status]}（入口：${run.entry}）`]
  const current = run.steps.filter((step) => !['pending', 'done', 'skipped'].includes(step.status))
  for (const step of current) {
    const text = describeStep(step, loop)
    if (text !== undefined) lines.push(`- ${text}`)
  }
  const done = run.steps.filter((step) => step.status === 'done').length
  lines.push(`- 已放行 ${done} / ${run.steps.length} 道工序`)
  if (run.status === 'waiting_human') lines.push('在 Loop 工作台点「确认」或「打回」，或者在这里说 /loop approve <意见>、/loop reject <意见>。')
  if (run.closedReason !== undefined) lines.push(`- 原因：${run.closedReason}`)
  return lines.join('\n')
}
