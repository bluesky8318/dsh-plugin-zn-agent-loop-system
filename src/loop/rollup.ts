/**
 * 顶层段的汇总：一道工序归属哪个顶层段写在 loop 定义里，
 * 这里的状态只由它下面各工序的状态推出来，引擎不单独维护。
 */
import type { LoopRun, StageRollup, StageStatus } from '../shared/types.ts'
import type { StageDef, StepDef } from './schema.ts'

export function rollupStages(run: LoopRun, stages: readonly StageDef[], steps: readonly StepDef[]): StageRollup[] {
  return stages.map((stage) => {
    const ids = new Set(steps.filter((step) => step.stage === stage.id).map((step) => step.id))
    const members = run.steps.filter((step) => ids.has(step.id))
    const done = members.filter((step) => step.status === 'done').length
    return {
      id: stage.id,
      title: stage.title,
      status: stageStatus(members.map((step) => step.status), run.status, done === members.length),
      done,
      total: members.length,
    }
  })
}

function stageStatus(statuses: readonly string[], runStatus: string, allDone: boolean): StageStatus {
  if (statuses.length === 0) return 'pending'
  if (statuses.includes('waiting_human')) return 'waiting_human'
  if (statuses.includes('failed')) return 'failed'
  if (allDone) return 'done'
  if (statuses.includes('rejected') || statuses.includes('skipped')) {
    return runStatus === 'closed' || runStatus === 'cancelled' ? 'closed' : 'active'
  }
  if (statuses.some((status) => status === 'arrived' || status === 'running' || status === 'produced' || status === 'confirming')) {
    return 'active'
  }
  return runStatus === 'closed' || runStatus === 'cancelled' ? 'closed' : 'pending'
}
