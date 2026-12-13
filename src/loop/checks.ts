/**
 * 系统确认的检查项。全部由插件执行，不依赖模型：
 * 模型说"做完了"不算数，要过这里才算确认。
 */
import { join, relative, resolve } from 'node:path'
import type { CheckRecord } from '../shared/types.ts'
import { resolveInDomain, type DomainBundle } from './domain.ts'
import { validateValue } from './json-schema.ts'
import type { WorkspacePort } from './ports.ts'
import type { CheckName, LoopDef, WorkStepDef } from './schema.ts'

export interface CheckContext {
  readonly run: LoopRunLike
  readonly step: WorkStepDef
  readonly loop: LoopDef
  readonly domain: DomainBundle
  /** 这道工序的结构化产出。 */
  readonly output: unknown
  /** 这道工序期间工作区改动的文件，相对域根目录。 */
  readonly changes: readonly string[]
  readonly workspace: WorkspacePort
}

/** checks 只用到运行的 id，这里收窄一下类型依赖。 */
interface LoopRunLike {
  readonly id: string
}

export interface CheckResult {
  readonly passed: boolean
  /** 结论是"本件关闭"（例如核查判定误报）。 */
  readonly close?: boolean
  readonly detail: string
}

type Check = (ctx: CheckContext) => Promise<CheckResult>

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

function list(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : []
}

/** 相对路径在域里的落点：先按域根目录找，找不到再按各个业务项目目录找。 */
export function pathCandidates(domain: DomainBundle, rel: string): string[] {
  const direct = resolveInDomain(domain.root, rel)
  if (direct === undefined) return []
  return [direct, ...domain.projects.map((project) => resolveInDomain(project.dir, rel)).filter((path): path is string => path !== undefined)]
}

/** 找到一个相对路径在域里的实际位置。 */
export async function locatePath(domain: DomainBundle, workspace: WorkspacePort, rel: string): Promise<string | undefined> {
  for (const path of pathCandidates(domain, rel)) {
    if (await workspace.exists(path)) return path
  }
  return undefined
}

async function locate(ctx: CheckContext, rel: string): Promise<string | undefined> {
  return locatePath(ctx.domain, ctx.workspace, rel)
}

/** 产出里声明的文件：字符串数组，或带 path 字段的对象数组。 */
export function declaredPaths(output: unknown): string[] {
  const record = asRecord(output)
  if (record === undefined) return []
  return list(record.files)
    .map((item) => (typeof item === 'string' ? item : asRecord(item)?.path))
    .filter((item): item is string => typeof item === 'string' && item !== '')
}

/** 证据门禁要求的四项证据，缺任何一项结论降级为"证据不足"。 */
const EVIDENCE_ITEMS: readonly (readonly [string, (report: Record<string, unknown>) => boolean])[] = [
  ['日志原文', (report) => list(report.log_evidence).some((item) => typeof asRecord(item)?.excerpt === 'string' && String(asRecord(item)?.excerpt).trim() !== '')],
  ['代码定位', (report) => typeof asRecord(report.code_location)?.file === 'string' && String(asRecord(report.code_location)?.file).trim() !== ''],
  ['推理过程', (report) => list(report.reasoning).length > 0],
  ['用户影响', (report) => typeof asRecord(report.user_impact)?.description === 'string'],
]

const sameNumber = (a: unknown, b: unknown): boolean =>
  typeof a === 'number' && typeof b === 'number' && Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) < 1e-9

const checks: Record<CheckName, Check> = {
  'output-schema': async (ctx) => {
    const schema = ctx.domain.schemas.get(ctx.step.output.schema)
    if (schema === undefined) return { passed: false, detail: `找不到输出契约 ${ctx.step.output.schema}` }
    const violations = validateValue(schema, ctx.output)
    if (violations.length === 0) return { passed: true, detail: `产出符合契约 ${ctx.step.output.schema}` }
    return { passed: false, detail: `产出不符合契约 ${ctx.step.output.schema}：${violations.slice(0, 5).join('；')}` }
  },

  'evidence-gate': async (ctx) => {
    const report = asRecord(ctx.output)
    if (report === undefined) return { passed: false, detail: '证据不足：产出不是对象' }
    const missing = EVIDENCE_ITEMS.filter(([, holds]) => !holds(report)).map(([name]) => name)
    if (missing.length > 0) return { passed: false, detail: `证据不足：缺${missing.join('、')}` }
    const file = String(asRecord(report.code_location)?.file)
    const located = await locate(ctx, file)
    if (located === undefined) return { passed: false, detail: `证据不足：代码定位指向的文件不存在（${file}）` }
    return { passed: true, detail: `四项证据齐全，代码定位到 ${file}` }
  },

  verdict: async (ctx) => {
    const verdict = asRecord(ctx.output)?.verdict
    if (verdict === 'confirmed') return { passed: true, detail: '核查结论：确认存在，交人判断问题是否成立' }
    if (verdict === 'false-positive') return { passed: false, close: true, detail: '核查结论：误报，本件关闭' }
    if (verdict === 'evidence-insufficient') return { passed: false, detail: '核查结论：证据不足，回到排查补充证据' }
    return { passed: false, detail: '核查没有给出三态结论（确认存在 / 误报 / 证据不足）' }
  },

  'verdict-discipline': async (ctx) => {
    const record = asRecord(ctx.output)
    if (record?.verdict !== 'confirmed') return { passed: true, detail: '未判"确认存在"，不涉及新增证据' }
    if (list(record.new_evidence).length === 0) return { passed: true, detail: '判"确认存在"时没有自带新增证据' }
    return { passed: false, detail: '核查只负责证伪：带着新增证据判"确认存在"不算数，新增证据应交回排查' }
  },

  dispatch: async (ctx) => {
    const record = asRecord(ctx.output)
    const assignments = new Map<string, Record<string, unknown>>()
    for (const item of list(record?.assignments).map(asRecord)) {
      if (item !== undefined && typeof item.step === 'string') assignments.set(item.step, item)
    }
    const index = ctx.loop.steps.findIndex((step) => step.id === ctx.step.id)
    const problems: string[] = []
    for (const step of ctx.loop.steps.slice(index + 1)) {
      if (step.kind !== 'work' || !('member' in step.executor)) continue
      const assignment = assignments.get(step.id)
      if (assignment === undefined) {
        problems.push(`没有给工序 ${step.id} 派活`)
        continue
      }
      const expert = typeof assignment.expert === 'string' ? assignment.expert : ''
      if (!step.executor.member.includes(expert)) problems.push(`工序 ${step.id} 派给了 ${expert || '（空）'}，只能派给 ${step.executor.member.join(' / ')}`)
      if (typeof assignment.brief !== 'string' || assignment.brief.trim() === '') problems.push(`工序 ${step.id} 的派活说明是空的`)
    }
    if (problems.length > 0) return { passed: false, detail: `派活单不完整：${problems.join('；')}` }
    return { passed: true, detail: `派活单覆盖了 ${assignments.size} 道工序` }
  },

  'files-exist': async (ctx) => {
    const paths = declaredPaths(ctx.output)
    if (paths.length === 0) return { passed: false, detail: '产出里没有声明任何文件' }
    const missing: string[] = []
    for (const path of paths) {
      if ((await locate(ctx, path)) === undefined) missing.push(path)
    }
    if (missing.length > 0) return { passed: false, detail: `声明的文件不存在：${missing.join('、')}` }
    return { passed: true, detail: `${paths.length} 个产出文件都在` }
  },

  'workspace-unchanged': async (ctx) => {
    if (ctx.changes.length === 0) return { passed: true, detail: '只读工序：工作区没有改动' }
    return { passed: false, detail: `只读工序不得改动工作区，但改了：${ctx.changes.slice(0, 8).join('、')}` }
  },

  'metrics-match': async (ctx) => {
    const record = asRecord(ctx.output)
    const metric = typeof record?.metric === 'string' ? record.metric : undefined
    const evidenceFile = typeof record?.evidence_file === 'string' ? record.evidence_file : undefined
    if (metric === undefined || evidenceFile === undefined || typeof record?.value !== 'number') {
      return { passed: false, detail: '产出里要有 metric、value、evidence_file 三个字段' }
    }
    const path = await locate(ctx, evidenceFile)
    if (path === undefined) return { passed: false, detail: `留证文件不存在：${evidenceFile}` }
    const evidence = asRecord(JSON.parse((await ctx.workspace.readFile(path)) ?? 'null'))
    if (evidence === undefined) return { passed: false, detail: `留证文件不是 JSON 对象：${evidenceFile}` }
    if (!sameNumber(evidence[metric], record.value)) {
      return { passed: false, detail: `产出里声称 ${metric}=${String(record.value)}，留证文件里是 ${String(evidence[metric])}` }
    }
    if (typeof record?.target === 'number' && typeof record.verdict === 'string') {
      const expected = record.value <= record.target ? 'pass' : 'fail'
      if (record.verdict !== expected) {
        return { passed: false, detail: `${metric}=${String(record.value)}，目标是不高于 ${String(record.target)}，结论应为 ${expected}，产出写的是 ${record.verdict}` }
      }
    }
    // 数字对得上只是第一步：验收方如实判了"不达标"，同样不能放行，交回返修
    // 原因要一路带回给返修的人看：验收方写了发现的问题，就一起带上
    const issues = list(record?.issues).filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    if (record?.verdict === 'fail') {
      return {
        passed: false,
        detail: `指标未达标：${metric}=${String(record.value)}${typeof record.target === 'number' ? `，目标是不高于 ${String(record.target)}` : ''}${issues.length === 0 ? '' : `；验收发现的问题：${issues.join('；')}`}`,
      }
    }
    return { passed: true, detail: `${metric}=${String(record.value)}，与留证文件一致${record?.verdict === 'pass' ? '，达标' : ''}` }
  },

  'tests-pass': async (ctx) => {
    const record = asRecord(ctx.output)
    if (record?.passed === true) return { passed: true, detail: String(record.detail ?? '测试通过') }
    return { passed: false, detail: String(record?.detail ?? '测试未通过') }
  },

  'check-script': async (ctx) => {
    const script = join(ctx.domain.root, 'scripts', 'check.sh')
    if (!(await ctx.workspace.exists(script))) return { passed: false, detail: '域里没有 scripts/check.sh' }
    const result = await ctx.workspace.run('bash', ['scripts/check.sh'], ctx.domain.root, 60_000)
    const tail = `${result.stdout}\n${result.stderr}`.trim().split('\n').slice(-3).join('；')
    if (result.code === 0) return { passed: true, detail: tail === '' ? 'check.sh 通过' : tail }
    return { passed: false, detail: `check.sh 未通过：${tail === '' ? `退出码 ${result.code}` : tail}` }
  },
}

/** 跑完一道工序声明的所有检查项。 */
export async function runChecks(
  names: readonly CheckName[],
  ctx: CheckContext,
): Promise<{ passed: boolean; close: boolean; checks: CheckRecord[]; detail: string }> {
  const records: CheckRecord[] = []
  for (const name of names) {
    let result: CheckResult
    try {
      result = await checks[name](ctx)
    } catch (error) {
      result = { passed: false, detail: `检查项 ${name} 自己出错了：${error instanceof Error ? error.message : String(error)}` }
    }
    records.push({ check: name, passed: result.passed, detail: result.detail })
    if (result.close) {
      return { passed: false, close: true, checks: records, detail: result.detail }
    }
  }
  const firstFailure = records.find((record) => !record.passed)
  // 通过时把每项检查的说明都留下来，工位详情里能看到"凭什么放行"
  return { passed: firstFailure === undefined, close: false, checks: records, detail: firstFailure?.detail ?? records.map((record) => record.detail).join('；') }
}

/** 运行目录里的产出换算成相对域根目录的路径，给大盘上的"产出"用。 */
export function runOutputPath(domain: DomainBundle, outputPath: string): string {
  return relative(domain.root, resolve(outputPath)).split('\\').join('/')
}
