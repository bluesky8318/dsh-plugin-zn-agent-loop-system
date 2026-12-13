/**
 * 给专家的任务说明。专家只看得到这一段话和它自己的岗位提示词，
 * 所以这道工序要什么、手上有什么、交什么，都得在这里说清楚。
 */
import { join } from 'node:path'
import type { Assignment, LoopRun } from '../shared/types.ts'
import { locatePath } from '../loop/checks.ts'
import type { DomainBundle, LoadedExpert } from '../loop/domain.ts'
import type { JsonSchema } from '../loop/json-schema.ts'
import type { WorkspacePort } from '../loop/ports.ts'
import { CHECK_HELP, type LoopDef, type WorkStepDef } from '../loop/schema.ts'

export interface PromptInput {
  readonly run: LoopRun
  readonly step: WorkStepDef
  readonly loop: LoopDef
  readonly domain: DomainBundle
  readonly expert: LoadedExpert
  readonly schema: JsonSchema
  readonly workspace: WorkspacePort
  /** 本次运行的目录（绝对路径）。 */
  readonly runDir: string
  /** 团长给这道工序的派活说明；子专家工序才有。 */
  readonly assignment?: Assignment
}

const rel = (root: string, path: string): string => path.slice(root.length + 1)

/** 工序的一项输入：域内相对路径，或 step:<工序 id> 指向那道工序的产出。 */
async function describeInput(input: PromptInput, entry: string): Promise<string> {
  const root = input.domain.root
  if (entry.startsWith('step:')) {
    const from = input.loop.steps.find((step) => step.id === entry.slice('step:'.length))
    if (from?.kind !== 'work') return `- ${entry}（没有这道工序）`
    const file = join(input.runDir, from.output.file)
    const path = rel(root, file)
    return (await input.workspace.exists(file)) ? `- 工序「${from.title}」的产出：${path}` : `- 工序「${from.title}」的产出：${path}（还没生成）`
  }
  const located = await locatePath(input.domain, input.workspace, entry)
  return located === undefined ? `- ${entry}（找不到这个文件）` : `- ${rel(root, located)}`
}

/** 工件为什么又轮到这道工序：自己上一次没过确认，或后面的工序没过、把它打了回来。 */
export interface ReworkReason {
  readonly own: boolean
  /** 'failed' 工序没过系统确认；'rejected' 人在闸门上打了回票。 */
  readonly kind: 'failed' | 'rejected'
  readonly title: string
  /** 系统确认给出的原因，或人在闸门上写的意见。 */
  readonly detail: string
}

/**
 * 取这道工序上次放行之后、最近的一次失败。
 * 重试和返修都靠它：专家看不到前面的对话，不带上原因就只能盲改。
 */
export function previousFailure(run: LoopRun, step: WorkStepDef, loop: LoopDef): ReworkReason | undefined {
  const index = loop.steps.findIndex((item) => item.id === step.id)
  const since = run.steps.find((item) => item.id === step.id)?.history.findLast((item) => item.outcome === 'done')?.endedAt ?? -1
  let latest: ReworkReason | undefined
  let latestAt = -1
  loop.steps.slice(Math.max(index, 0)).forEach((def) => {
    const state = run.steps.find((item) => item.id === def.id)
    for (const record of state?.history ?? []) {
      if ((record.outcome !== 'failed' && record.outcome !== 'rejected') || record.endedAt === undefined || record.endedAt <= since) continue
      if (record.endedAt <= latestAt) continue
      latest = {
        own: def.id === step.id,
        kind: record.outcome,
        title: def.kind === 'gate' ? def.human : def.title,
        detail: record.detail ?? '没有给出原因',
      }
      latestAt = record.endedAt
    }
  })
  return latest
}

/** 团长出派活单时，任务说明里附上的东西：团队名册，和后面需要派活的工序。 */
export interface DispatchRoster {
  readonly members: string[]
  readonly steps: string[]
}

/**
 * 派给谁，看的是专家的角色说明（expert.json 的 summary）。
 * 所以名册必须跟着任务说明一起交给团长，而不是写死在团长的岗位提示词里。
 */
export function dispatchRoster(input: PromptInput): DispatchRoster | undefined {
  const { step, loop, domain } = input
  if (!('leader' in step.executor) || step.output.schema !== 'dispatch-order') return undefined
  const teamId = loop.lines.find((line) => line.id === step.line)?.team
  const team = teamId === undefined ? undefined : domain.teams.get(teamId)
  if (team === undefined) return undefined
  const index = loop.steps.findIndex((item) => item.id === step.id)
  return {
    members: team.def.members.flatMap((id) => {
      const member = domain.experts.get(id)
      return member === undefined ? [] : [`- ${member.def.name}（${member.def.id}）：${member.def.summary}${member.def.access === 'write' ? '' : '；只读'}`]
    }),
    steps: loop.steps
      .slice(index + 1)
      .flatMap((item): string[] => (item.kind !== 'work' || !('member' in item.executor) ? [] : [`- ${item.title}（${item.id}）${item.brief === undefined || item.brief.trim() === '' ? '' : `：${item.brief.trim()}`}`])),
  }
}

export async function buildPrompt(input: PromptInput): Promise<string> {
  const { run, step, expert, domain } = input
  const lines: string[] = [`# 任务：${step.title}`, '']
  if (step.brief !== undefined && step.brief.trim() !== '') lines.push(step.brief.trim(), '')

  lines.push('## 这件工件')
  lines.push(`- 运行号（也是这张单的单号）：${run.id}`)
  lines.push(`- 标题：${run.title}`)
  if (run.context.candidate !== undefined) lines.push(`- 候选问题：${run.context.candidate.title}（${run.context.candidate.id}）`)
  const target = run.context.target
  if (target !== undefined) {
    lines.push(`- 验收指标：${target.metric} 不高于 ${target.value}${target.how_to_measure === undefined ? '' : `（怎么量：${target.how_to_measure}）`}`)
  }
  lines.push('')

  const back = previousFailure(run, step, input.loop)
  if (back !== undefined) {
    lines.push(back.own ? '## 上一次没有通过' : '## 为什么回到这道工序')
    const who = back.kind === 'rejected' ? `人在闸门「${back.title}」打了回票` : back.own ? '这道工序上次没有通过确认' : `后面的工序「${back.title}」没有通过确认`
    lines.push(`- ${who}：${back.detail}`)
    lines.push('- 先弄清原因再动手；这次交的结果要过得了下面列出的检查', '')
  }

  lines.push('## 工作现场')
  lines.push(`- 域目录（你的工作目录）：${domain.root}`)
  for (const project of domain.projects) {
    lines.push(`- 业务项目 ${project.id}：${project.path}${project.present ? '' : '（还没挂上）'}`)
  }
  lines.push(`- 运行目录：${rel(domain.root, input.runDir)}（引擎记账用的，不要往里写东西）`)
  lines.push('')

  if (step.inputs.length > 0) {
    lines.push('## 输入')
    for (const entry of step.inputs) lines.push(await describeInput(input, entry))
    lines.push('')
  }

  if (input.assignment !== undefined) {
    lines.push('## 团长给你的派活说明')
    if (input.assignment.brief !== '') lines.push(`- 要做什么：${input.assignment.brief}`)
    if (input.assignment.done_when !== undefined) lines.push(`- 做完的标准：${input.assignment.done_when}`)
    lines.push('')
  }

  const roster = dispatchRoster(input)
  if (roster !== undefined) {
    lines.push('## 你的团队', ...roster.members, '', '## 需要派活的工序', ...roster.steps, '', '派给谁，看他的岗位说明是不是正是这件事。每道工序都要有一条。', '')
  }

  lines.push('## 交什么', '按下面的输出契约交结构化结果：', '```json', JSON.stringify(input.schema, null, 2), '```')
  if (expert.def.access === 'write') {
    lines.push(`- 需要落盘的文件写在域目录里（比如 specs/${run.id}/），并把它们的域内相对路径填进契约里的 files 字段。`)
  } else {
    lines.push('- 这是只读工序：不要新建、修改、删除任何文件，结论全部放在结构化产出里。')
  }
  lines.push('')

  lines.push('## 放行前会检查什么', ...step.confirm.map((name) => `- ${CHECK_HELP[name]}`), '')
  return lines.join('\n')
}
