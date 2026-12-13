/**
 * 执行者的装配：引擎问"这道工序谁来干"，这里给出答复。
 * 系统工序由插件亲自执行，零 LLM；其余工序交给专家。
 */
import type { DomainBundle } from '../loop/domain.ts'
import type { StepExecutor, WorkspacePort } from '../loop/ports.ts'
import type { WorkStepDef } from '../loop/schema.ts'
import { agentExecutor } from './agent-executor.ts'
import type { ExpertRunner } from './runner.ts'
import { systemExecutor } from './system-steps.ts'

export interface ExecDeps {
  readonly runner: ExpertRunner
  readonly workspace: WorkspacePort
  readonly now?: () => number
}

export type ExecutorResolver = (step: WorkStepDef, domain: DomainBundle) => StepExecutor | undefined

export function createResolver(deps: ExecDeps): ExecutorResolver {
  const agent = agentExecutor({ runner: deps.runner, workspace: deps.workspace })
  const systems = new Map<string, StepExecutor>()
  return (step) => {
    const executor = step.executor
    if ('system' in executor) {
      let system = systems.get(executor.system)
      if (system === undefined) {
        system = systemExecutor(executor.system, { workspace: deps.workspace, ...(deps.now === undefined ? {} : { now: deps.now }) })
        systems.set(executor.system, system)
      }
      return system
    }
    return agent
  }
}
