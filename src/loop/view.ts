/**
 * 大盘视图：把 loop 定义压成画线需要的子集。
 * 运行状态另走 state.json，这里只管"这条线长什么样"。
 */
import type { EntryId, LoopStepView, LoopView } from '../shared/types.ts'
import type { DomainBundle } from './domain.ts'
import { executorLabel } from './engine.ts'
import type { LoopDef } from './schema.ts'

export function loopView(loop: LoopDef, domain: DomainBundle): LoopView {
  return {
    id: loop.id,
    name: loop.name,
    summary: loop.summary,
    entries: loop.entries.map((entry) => {
      const mention = entry.id === 'im' ? botMention(loop, domain) : undefined
      return {
        id: entry.id,
        title: entry.title,
        enabled: entry.enabled,
        ...(entry.note === undefined ? {} : { note: entry.note }),
        ...(mention === undefined ? {} : { mention }),
      }
    }),
    stages: loop.stages.map((stage) => ({ id: stage.id, title: stage.title })),
    lines: loop.lines.map((line) => {
      const team = line.team === undefined ? undefined : domain.teams.get(line.team)
      return { id: line.id, title: line.title, ...(team === undefined ? {} : { team: team.def.name }) }
    }),
    steps: loop.steps.map(
      (step): LoopStepView => ({
        id: step.id,
        kind: step.kind,
        stage: step.stage,
        line: step.line,
        title: step.title,
        ...(step.brief === undefined ? {} : { brief: step.brief }),
        ...(step.kind === 'gate' ? { human: step.human } : {}),
        executorLabel: step.kind === 'gate' ? '人工确认' : executorLabel(step, loop, domain),
      }),
    ),
  }
}

/** IM 入口在会话里 @ 的机器人名：取这条 loop 里第一个带专家团的线。 */
function botMention(loop: LoopDef, domain: DomainBundle): string | undefined {
  for (const line of loop.lines) {
    const team = line.team === undefined ? undefined : domain.teams.get(line.team)
    if (team !== undefined) return team.def.bot.mention
  }
  return undefined
}

/** 入口在工作台上的说明。定时和 webhook 这版只有概念入口。 */
export const ENTRY_NOTE: Readonly<Record<EntryId, string>> = {
  manual: '在大盘上点「上线一件」',
  im: '在会话里 @机器人，或用 /loop 命令',
  scheduled: '这版只有概念入口：定义里有，不做计时',
  webhook: '这版只有概念入口：定义里有，暂不开放',
}
