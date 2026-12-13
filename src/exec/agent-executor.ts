/**
 * 专家执行者：引擎说"这道工序交给某位专家"，这里把工序翻译成给专家的任务，
 * 交给 ExpertRunner 去起子代理。
 */
import { join } from 'node:path'
import type { Assignment } from '../shared/types.ts'
import type { LoadedExpert } from '../loop/domain.ts'
import type { StepExecutor, StepOutcome, StepRequest, WorkspacePort } from '../loop/ports.ts'
import { buildPrompt } from './prompt.ts'
import { presetIdFor } from './presets.ts'
import type { ExpertRunner } from './runner.ts'

export interface AgentExecutorDeps {
  readonly runner: ExpertRunner
  readonly workspace: WorkspacePort
}

/** 这道工序该交给谁。子专家工序看团长的派活单，派的人必须在候选里。 */
export function pickExpert(request: StepRequest): LoadedExpert | undefined {
  const executor = request.step.executor
  if ('system' in executor) return undefined
  if ('expert' in executor) return request.domain.experts.get(executor.expert)
  const teamId = request.loop.lines.find((line) => line.id === request.step.line)?.team
  const team = teamId === undefined ? undefined : request.domain.teams.get(teamId)
  if (team === undefined) return undefined
  if ('leader' in executor) return team.leader
  const assigned = request.run.context.assignments?.[request.step.id]?.expert
  return assigned !== undefined && executor.member.includes(assigned) ? request.domain.experts.get(assigned) : undefined
}

/** 子专家工序带着团长的派活说明；团长和单专家工序没有。 */
export function assignmentFor(request: StepRequest): Assignment | undefined {
  if (!('member' in request.step.executor)) return undefined
  return request.run.context.assignments?.[request.step.id]
}

export function agentExecutor(deps: AgentExecutorDeps): StepExecutor {
  return {
    async run(request): Promise<StepOutcome> {
      const { domain, step } = request
      const expert = pickExpert(request)
      if (expert === undefined) return { ok: false, error: '这道工序没有对应的专家：团长的派活单里没派，或派的人不在候选里' }
      const schema = domain.schemas.get(step.output.schema)
      if (schema === undefined) return { ok: false, error: `找不到输出契约 ${step.output.schema}` }
      const assignment = assignmentFor(request)
      return deps.runner.run({
        label: `${request.run.id} · ${step.title}`,
        presetId: presetIdFor(domain.def.name, expert.def.id),
        cwd: domain.root,
        prompt: await buildPrompt({ run: request.run, step, loop: request.loop, domain, expert, schema, workspace: deps.workspace, runDir: request.runDir, ...(assignment === undefined ? {} : { assignment }) }),
        outputSchema: schema,
        signal: request.signal,
        onActivity: request.onActivity,
        transcriptFile: join(request.runDir, `${step.id}.transcript.md`),
        ...(expert.def.model?.reasoningEffort === undefined ? {} : { reasoningEffort: expert.def.model.reasoningEffort }),
      })
    },
  }
}
