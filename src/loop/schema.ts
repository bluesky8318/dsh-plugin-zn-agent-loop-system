/**
 * 契约：知识库里的四份定义文件（domain.json、expert.json、team.json、loops/*.yaml）
 * 用 zod 校验并补默认值。这里是插件与知识库之间唯一的接缝：
 * 知识库改了结构，先在这里过不了。
 */
import { z } from 'zod'

/** 标识符：小写字母、数字、连字符。 */
export const idSchema = z.string().regex(/^[a-z0-9][a-z0-9-]*$/, '只能用小写字母、数字和连字符')

// ---------- 域 ----------

export const projectDefSchema = z.object({
  id: idSchema,
  /** 相对域根目录的路径。业务项目挂在这里，不进知识库仓库。 */
  path: z.string().min(1),
  repo: z.string().optional(),
  summary: z.string().default(''),
})
export type ProjectDef = z.infer<typeof projectDefSchema>

export const domainDefSchema = z.object({
  name: idSchema,
  title: z.string().min(1),
  summary: z.string().default(''),
  /** L0 公共底座的技能目录，相对域根目录。 */
  l0: z.object({ skills: z.string().min(1) }),
  projects: z.array(projectDefSchema).default([]),
})
export type DomainDef = z.infer<typeof domainDefSchema>

// ---------- 专家与专家团 ----------

/**
 * 访问级别只有两档：
 * - read：只装配读和搜的工具，产出以结构化结果返回，由插件落盘；
 * - write：可写工作区、可跑命令。
 */
export const accessSchema = z.enum(['read', 'write'])
export type Access = z.infer<typeof accessSchema>

export const expertDefSchema = z.object({
  id: idSchema,
  name: z.string().min(1),
  /** 一句话角色说明。团长按它判断该派谁。 */
  summary: z.string().default(''),
  access: accessSchema.default('read'),
  /** 选装的技能：l0 是公共底座，l1 是本域技能。不写就是不装。 */
  skills: z
    .object({
      l0: z.array(idSchema).default([]),
      l1: z.array(idSchema).default([]),
    })
    .default({ l0: [], l1: [] }),
  model: z.object({ reasoningEffort: z.string().min(1).optional() }).optional(),
})
export type ExpertDef = z.infer<typeof expertDefSchema>

export const teamDefSchema = z.object({
  id: idSchema,
  name: z.string().min(1),
  summary: z.string().default(''),
  /** 机器人在会话里的名字：用户 @ 它来发起交付。 */
  bot: z.object({ mention: z.string().min(1) }),
  /** 子专家（experts/ 下的专家 id）。团长的定义在团队目录的 leader/ 里。 */
  members: z.array(idSchema).min(1),
})
export type TeamDef = z.infer<typeof teamDefSchema>

// ---------- Loop ----------

export const entryIdSchema = z.enum(['manual', 'im', 'scheduled', 'webhook'])
export type EntryId = z.infer<typeof entryIdSchema>

export const entryDefSchema = z.object({
  id: entryIdSchema,
  title: z.string().min(1),
  enabled: z.boolean().default(false),
  note: z.string().optional(),
})
export type EntryDef = z.infer<typeof entryDefSchema>

export const stageDefSchema = z.object({
  id: idSchema,
  title: z.string().min(1),
})
export type StageDef = z.infer<typeof stageDefSchema>

export const lineDefSchema = z.object({
  id: idSchema,
  title: z.string().min(1),
  /** 这条线由哪个专家团执行；用了团长或子专家的线必须声明。 */
  team: idSchema.optional(),
})
export type LineDef = z.infer<typeof lineDefSchema>

export const systemStepSchema = z.enum(['create-work-item', 'run-tests', 'ship', 'publish', 'measure'])
export type SystemStep = z.infer<typeof systemStepSchema>

/** 执行者的完整写法。 */
export const executorSchema = z.union([
  z.object({ expert: idSchema }),
  z.object({ leader: z.literal(true) }),
  z.object({ member: z.array(idSchema).min(1) }),
  z.object({ system: systemStepSchema }),
])
export type Executor = z.infer<typeof executorSchema>

/**
 * YAML 里的执行者可以简写成一个字符串，解析时先规范成完整写法：
 * `discoverer` 单专家、`leader` 团长、`system:ship` 系统工序。
 */
export function normalizeExecutor(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw
  if (raw === 'leader') return { leader: true }
  if (raw.startsWith('system:')) return { system: raw.slice('system:'.length) }
  return { expert: raw }
}

export const executorFieldSchema = z.preprocess(normalizeExecutor, executorSchema)

/**
 * 系统确认的检查项，全部由插件执行，不依赖模型：
 * - output-schema        产出符合输出契约
 * - evidence-gate        证据门禁：日志原文、代码定位、推理过程、用户影响缺一即降级
 * - verdict              核查三态：确认存在才放行，误报则关闭本件
 * - verdict-discipline   核查纪律：带新增证据的"确认存在"不算数
 * - dispatch             派活单：每道工序都派给了合法的子专家
 * - files-exist          产出里声明的文件都存在
 * - workspace-unchanged  只读工序结束后，工作区没有改动
 * - metrics-match        产出里声称的指标与留证文件一致
 * - tests-pass           测试通过
 * - check-script         域的 scripts/check.sh 通过
 */
export const checkNameSchema = z.enum([
  'output-schema',
  'evidence-gate',
  'verdict',
  'verdict-discipline',
  'dispatch',
  'files-exist',
  'workspace-unchanged',
  'metrics-match',
  'tests-pass',
  'check-script',
])
export type CheckName = z.infer<typeof checkNameSchema>

/** 每项检查一句人话，任务说明和工位详情里用。 */
export const CHECK_HELP: Readonly<Record<CheckName, string>> = {
  'output-schema': '产出符合输出契约',
  'evidence-gate': '证据门禁：日志原文、代码定位、推理过程、用户影响缺一即降级为证据不足',
  verdict: '核查三态：确认存在才放行，误报则关闭本件，证据不足回到排查',
  'verdict-discipline': '核查纪律：带着新增证据判"确认存在"不算数',
  dispatch: '派活单：后面每道工序都派给了合法的子专家',
  'files-exist': '产出里声明的文件都存在',
  'workspace-unchanged': '只读工序结束后工作区没有改动',
  'metrics-match': '指标达标：产出里的数值与留证文件一致，且不高于目标值',
  'tests-pass': '测试通过',
  'check-script': '域的 scripts/check.sh 通过',
}

/** 失败后怎么办：直接判失败，或回到某道工序返修（最多 max 次）。 */
export const failPolicySchema = z.union([
  z.literal('fail'),
  z.object({ goto: idSchema.optional(), max: z.number().int().min(1).optional() }),
])
export type FailPolicy = z.infer<typeof failPolicySchema>

export const outputContractSchema = z.object({
  /** 输出契约：schemas/<name>.json。 */
  schema: z.string().min(1),
  /** 产出落盘位置，相对运行目录。 */
  file: z.string().min(1),
})
export type OutputContract = z.infer<typeof outputContractSchema>

export const workStepSchema = z.object({
  id: idSchema,
  kind: z.literal('work'),
  stage: idSchema,
  line: idSchema,
  title: z.string().min(1),
  /** 给执行者的工序说明。 */
  brief: z.string().optional(),
  executor: executorFieldSchema,
  /** 系统工序在哪个业务项目里执行（domain.json 里的 projects[].id）；不写就是第一个已挂载的项目。 */
  project: idSchema.optional(),
  /**
   * 系统工序自检和复测实际执行的命令行，在业务项目目录里跑。
   * 自检默认 `npm test`；复测默认跑用户行为模拟器，由它把指标写进 {out}/metrics.json（键名是指标名）。
   * 占位符：{out} 本次留证目录，{spec} 这张单的目录，{run} 单号。
   */
  command: z.string().min(1).optional(),
  /** 输入：域内相对路径，或 step:<工序 id> 指向那道工序的产出。 */
  inputs: z.array(z.string().min(1)).default([]),
  /** 每道工序必须有产出。 */
  output: outputContractSchema,
  /** 每道工序必须有确认，至少一项系统检查。 */
  confirm: z.array(checkNameSchema).min(1),
  on_fail: failPolicySchema.optional(),
  /** 单道工序的时间预算（分钟）。 */
  timeout_minutes: z.number().positive().optional(),
})
export type WorkStepDef = z.infer<typeof workStepSchema>

export const gateStepSchema = z.object({
  id: idSchema,
  kind: z.literal('gate'),
  stage: idSchema,
  line: idSchema,
  title: z.string().min(1),
  /** 给人看的说明：要确认什么、依据是什么。 */
  brief: z.string().optional(),
  /** 决策点的问句，例如"问题成立吗"。 */
  human: z.string().min(1),
  /** 打回后：关闭本件，或回到某道工序（最多 max 次）。 */
  on_reject: z.union([
    z.literal('close'),
    z.object({ goto: idSchema, max: z.number().int().min(1).optional() }),
  ]),
})
export type GateStepDef = z.infer<typeof gateStepSchema>

export const stepDefSchema = z.discriminatedUnion('kind', [workStepSchema, gateStepSchema])
export type StepDef = z.infer<typeof stepDefSchema>

export const loopDefSchema = z
  .object({
    id: idSchema,
    name: z.string().min(1),
    summary: z.string().default(''),
    version: z.literal(1).default(1),
    /** 触发入口：四个概念入口都在，是否可用由 enabled 决定。 */
    entries: z.array(entryDefSchema).default([]),
    /** 顶层段：课堂口径的六段加回流。 */
    stages: z.array(stageDefSchema).min(1),
    /** 线：主线和交付线。 */
    lines: z.array(lineDefSchema).min(1),
    /** 启动时的输入：域内相对路径。 */
    start: z.object({ inputs: z.array(z.string().min(1)).default([]) }).default({ inputs: [] }),
    steps: z.array(stepDefSchema).min(1),
    /** 一道工序最多尝试几次。 */
    max_attempts: z.number().int().min(1).default(3),
  })
  .superRefine((loop, ctx) => {
    const stageIds = new Set(loop.stages.map((stage) => stage.id))
    const lineIds = new Set(loop.lines.map((line) => line.id))
    const stepIndex = new Map(loop.steps.map((step, index) => [step.id, index]))

    const dup = (ids: readonly string[], where: string): void => {
      const seen = new Set<string>()
      for (const id of ids) {
        if (seen.has(id)) ctx.addIssue({ code: 'custom', message: `${where}里有重复的 id：${id}` })
        seen.add(id)
      }
    }
    dup(loop.stages.map((stage) => stage.id), 'stages')
    dup(loop.lines.map((line) => line.id), 'lines')
    dup(loop.steps.map((step) => step.id), 'steps')
    dup(loop.entries.map((entry) => entry.id), 'entries')

    for (const step of loop.steps) {
      if (!stageIds.has(step.stage)) ctx.addIssue({ code: 'custom', message: `工序 ${step.id} 的 stage 不存在：${step.stage}` })
      if (!lineIds.has(step.line)) ctx.addIssue({ code: 'custom', message: `工序 ${step.id} 的 line 不存在：${step.line}` })
      const index = stepIndex.get(step.id) ?? 0
      if (step.kind === 'gate') {
        if (step.on_reject !== 'close' && index <= (stepIndex.get(step.on_reject.goto) ?? -1)) {
          ctx.addIssue({ code: 'custom', message: `闸门 ${step.id} 打回后只能回到它前面的工序` })
        }
      } else if (step.on_fail !== undefined && step.on_fail !== 'fail' && step.on_fail.goto !== undefined) {
        if (index < (stepIndex.get(step.on_fail.goto) ?? -1)) {
          ctx.addIssue({ code: 'custom', message: `工序 ${step.id} 失败后只能回到它自己或前面的工序` })
        }
      }
    }
  })
export type LoopDef = z.infer<typeof loopDefSchema>

/** 执行者是否由模型完成（专家、团长、子专家），而不是系统工序。 */
export function isAgentExecutor(executor: Executor): boolean {
  return !('system' in executor)
}

/** 把 zod 的问题列表拼成一句人话。 */
export function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.length === 0 ? '' : `${issue.path.join('.')}: `
      return `${path}${describeIssue(issue)}`
    })
    .join('；')
}

/**
 * 把 zod 的一条问题翻成人话。只覆盖本文件用到的校验，翻不了的原样返回英文。
 * 不动 zod 的全局语言设置：依赖是装进宿主后解析的，那可能是别人也在用的一份。
 */
export function describeIssue(issue: z.core.$ZodIssue): string {
  const quote = (value: unknown): string => JSON.stringify(value) ?? String(value)
  const subject = (origin: string): string => (origin === 'array' ? '数组' : origin === 'string' ? '长度' : '')
  const unit = (origin: string): string => (origin === 'array' ? ' 项' : origin === 'string' ? ' 个字符' : '')
  switch (issue.code) {
    case 'invalid_type': {
      const input: unknown = issue.input
      const actual = input === undefined ? '没写' : ` ${input === null ? 'null' : Array.isArray(input) ? 'array' : typeof input}`
      return `应为 ${issue.expected}，实际是${actual}`
    }
    case 'too_small':
      return `${subject(issue.origin)}至少 ${issue.minimum}${unit(issue.origin)}`
    case 'too_big':
      return `${subject(issue.origin)}最多 ${issue.maximum}${unit(issue.origin)}`
    case 'invalid_value':
      return `取值只能是 ${issue.values.map(quote).join(' / ')}`
    case 'invalid_union':
      return `不符合任何一种写法：${issue.errors.map((branch) => branch.map(describeIssue).join('，')).join('；或 ')}`
    default:
      return issue.message
  }
}
