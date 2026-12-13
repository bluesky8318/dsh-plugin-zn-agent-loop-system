/**
 * 系统工序：零 LLM，全部是确定性的文件操作和命令。
 * 模型说"做完了"不算数，这些工序由插件亲自执行，结果才作数。
 *
 * 约定（知识库里的域要照这个来）：
 * - 一张单一个目录 specs/<单号>/，单号就是运行号；
 * - specs/INDEX.md 是方案索引，一张单一行，系统负责登记；
 * - 业务项目是一个独立的 git 仓库，发版 = 在 fix/<单号> 分支上提交，发布 = 本地合回主干。不碰远端。
 */
import { join } from 'node:path'
import type { StepExecutor, StepOutcome, StepRequest, WorkspacePort } from '../loop/ports.ts'
import type { SystemStep } from '../loop/schema.ts'

export interface SystemStepOptions {
  readonly workspace: WorkspacePort
  readonly now?: () => number
}

const DAY = (milliseconds: number): number => milliseconds * 60_000
/** 提交人和邮箱只用于本地演示仓库，不对应任何人。 */
const GIT_IDENTITY = ['-c', 'user.name=交付Agent', '-c', 'user.email=loop@zn.local']

export interface SystemContext {
  readonly request: StepRequest
  readonly workspace: WorkspacePort
  readonly now: number
  /** 这张单的目录（绝对路径）和域内相对路径。 */
  readonly specDir: string
  readonly specPath: string
  /** 业务项目目录；没挂上时是 undefined。 */
  readonly projectDir: string | undefined
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

const fail = (error: string): StepOutcome => ({ ok: false, error })
const tail = (text: string, lines: number): string =>
  text
    .trim()
    .split('\n')
    .slice(-lines)
    .join('\n')
    .trim()

async function readJson(workspace: WorkspacePort, path: string): Promise<Record<string, unknown> | undefined> {
  const text = await workspace.readFile(path)
  if (text === undefined) return undefined
  try {
    return asRecord(JSON.parse(text))
  } catch {
    return undefined
  }
}

async function contextOf(request: StepRequest, workspace: WorkspacePort, clock: () => number): Promise<SystemContext> {
  const root = request.domain.root
  const wanted = request.step.project
  const project = (wanted === undefined ? request.domain.projects.find((item) => item.present) : request.domain.projects.find((item) => item.id === wanted)) ?? undefined
  return {
    request,
    workspace,
    now: clock(),
    specDir: join(root, 'specs', request.run.id),
    specPath: `specs/${request.run.id}`,
    projectDir: project?.present ? project.dir : undefined,
  }
}

function needProject(ctx: SystemContext): string | undefined {
  if (ctx.projectDir !== undefined) return undefined
  const wanted = ctx.request.step.project
  return wanted === undefined ? '还没有挂上业务项目：先在域目录里跑 scripts/setup-demo.sh' : `业务项目 ${wanted} 还没挂上：先在域目录里跑 scripts/setup-demo.sh`
}

/** 在业务项目目录里执行一条命令行，占位符换成加了引号的实际路径。 */
async function shell(ctx: SystemContext, command: string, outDir: string, timeoutMs: number): Promise<{ code: number; output: string }> {
  const quote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`
  const line = command.replaceAll('{out}', quote(outDir)).replaceAll('{spec}', quote(ctx.specDir)).replaceAll('{run}', quote(ctx.request.run.id))
  const cwd = ctx.projectDir
  if (cwd === undefined) throw new Error('业务项目还没挂上')
  const result = await ctx.workspace.run('sh', ['-c', line], cwd, timeoutMs)
  return { code: result.code, output: `${result.stdout}\n${result.stderr}` }
}

/** 方案索引里登记或更新一张单。文件不存在就按固定表头新建。 */
export async function registerSpecRow(workspace: WorkspacePort, file: string, id: string, title: string, status: string, date: string): Promise<void> {
  const text = await workspace.readFile(file)
  const lines = text === undefined || text.trim() === '' ? ['# 方案索引', '', '一张单一个目录：`specs/<单号>/`。方案由人写，登记由系统做。', '', '| 单号 | 标题 | 状态 | 日期 |', '| --- | --- | --- | --- |'] : text.trimEnd().split('\n')
  const cell = (value: string): string => value.replaceAll('|', '\\|').replaceAll('\n', ' ')
  const row = `| ${cell(id)} | ${cell(title)} | ${cell(status)} | ${cell(date)} |`
  const index = lines.findIndex((line) => line.startsWith(`| ${id} |`))
  if (index < 0) lines.push(row)
  else lines[index] = row
  await workspace.writeFile(file, `${lines.join('\n')}\n`)
}

const day = (now: number): string => new Date(now).toISOString().slice(0, 10)
const stamp = (now: number): string => new Date(now).toISOString()

// ---------- 建单 ----------

async function createWorkItem(ctx: SystemContext): Promise<StepOutcome> {
  const { request, workspace, specDir, specPath } = ctx
  if ((await workspace.readFile(join(specDir, 'spec.md'))) === undefined) {
    return fail(`方案文件 ${specPath}/spec.md 还不存在：需求设计要先把方案写出来`)
  }
  await workspace.writeFile(
    join(specDir, 'work-item.json'),
    `${JSON.stringify({ id: request.run.id, title: request.run.title, status: 'published', entry: request.run.entry, created_at: stamp(ctx.now) }, null, 2)}\n`,
  )
  await registerSpecRow(workspace, join(request.domain.root, 'specs', 'INDEX.md'), request.run.id, request.run.title, '已发布', day(ctx.now))
  return {
    ok: true,
    output: { id: request.run.id, title: request.run.title, spec_dir: specPath, status: 'published', files: [`${specPath}/work-item.json`, 'specs/INDEX.md'] },
  }
}

// ---------- 自检 ----------

async function runTests(ctx: SystemContext): Promise<StepOutcome> {
  const missing = needProject(ctx)
  if (missing !== undefined) return fail(missing)
  const command = ctx.request.step.command ?? 'npm test'
  const result = await shell(ctx, command, ctx.specDir, DAY(10))
  return { ok: true, output: { passed: result.code === 0, command, detail: result.code === 0 ? tail(result.output, 3) : tail(result.output, 15) } }
}

// ---------- 发版 ----------

async function ship(ctx: SystemContext): Promise<StepOutcome> {
  const missing = needProject(ctx)
  if (missing !== undefined) return fail(missing)
  const { request, workspace, specDir, specPath, projectDir } = ctx
  const git = async (...args: string[]): Promise<{ code: number; out: string }> => {
    const result = await workspace.run('git', [...GIT_IDENTITY, ...args], projectDir ?? '', DAY(2))
    return { code: result.code, out: result.stdout.trim() }
  }
  const branch = `fix/${request.run.id.toLowerCase()}`
  const releaseFile = join(specDir, 'release.json')
  // 返修后再次发版：主干分支记在上一次的发版记录里，不能把修复分支自己当成主干
  const previous = await readJson(workspace, releaseFile)
  let base = typeof previous?.base === 'string' ? previous.base : undefined
  if (base === undefined) {
    const head = await git('rev-parse', '--abbrev-ref', 'HEAD')
    if (head.code !== 0) return fail(`业务项目不是 git 仓库，没法发版（${projectDir}）`)
    if (head.out === 'HEAD') return fail('业务项目停在游离的 HEAD 上，先切回一个分支')
    base = head.out
  }
  // 工作区里还没提交的改动跟着切到修复分支
  if ((await git('rev-parse', '--abbrev-ref', 'HEAD')).out !== branch) {
    const exists = await git('rev-parse', '--verify', '--quiet', branch)
    const switched = await git('checkout', ...(exists.code === 0 ? [branch] : ['-b', branch]))
    if (switched.code !== 0) return fail(`切不到修复分支 ${branch}：${tail((await workspace.run('git', ['status', '--short'], projectDir ?? '', DAY(1))).stdout, 8)}`)
  }
  await git('add', '-A')
  const committed = await git('commit', '-m', `${request.run.id} ${request.run.title}`)
  if (committed.code !== 0) return fail('编码工序没有留下可提交的改动，没东西可发版')
  const commit = (await git('rev-parse', '--short', 'HEAD')).out
  const changed = (await git('show', '--name-only', '--pretty=format:', 'HEAD')).out.split('\n').filter((line) => line !== '')
  await workspace.writeFile(join(specDir, 'release.json'), `${JSON.stringify({ id: request.run.id, base, branch, commit, changed, released_at: stamp(ctx.now) }, null, 2)}\n`)
  return { ok: true, output: { base, branch, commit, changed, files: [`${specPath}/release.json`] } }
}

// ---------- 发布 ----------

async function publish(ctx: SystemContext): Promise<StepOutcome> {
  const missing = needProject(ctx)
  if (missing !== undefined) return fail(missing)
  const { request, workspace, specDir, specPath, projectDir } = ctx
  const release = await readJson(workspace, join(specDir, 'release.json'))
  const base = release?.base
  const branch = release?.branch
  if (typeof base !== 'string' || typeof branch !== 'string') return fail(`找不到发版记录 ${specPath}/release.json：先发版`)
  const git = async (...args: string[]): Promise<{ code: number; out: string }> => {
    const result = await workspace.run('git', [...GIT_IDENTITY, ...args], projectDir ?? '', DAY(2))
    return { code: result.code, out: `${result.stdout}\n${result.stderr}`.trim() }
  }
  const checkedOut = await git('checkout', base)
  if (checkedOut.code !== 0) return fail(`切不回主干 ${base}：${tail(checkedOut.out, 6)}`)
  const merged = await git('merge', '--no-ff', branch, '-m', `${request.run.id} ${request.run.title}：验证通过，合入 ${base}`)
  if (merged.code !== 0) return fail(`合并 ${branch} 到 ${base} 失败：${tail(merged.out, 8)}`)
  const commit = (await git('rev-parse', '--short', 'HEAD')).out.trim()
  await workspace.writeFile(join(specDir, 'publish.json'), `${JSON.stringify({ id: request.run.id, base, branch, merge_commit: commit, published_at: stamp(ctx.now) }, null, 2)}\n`)
  // 方案索引由系统维护：发布即交付，状态跟着改，不靠团长手改
  await registerSpecRow(workspace, join(request.domain.root, 'specs', 'INDEX.md'), request.run.id, request.run.title, '已交付', day(ctx.now))
  return { ok: true, output: { base, branch, commit, files: [`${specPath}/publish.json`, 'specs/INDEX.md'] } }
}

// ---------- 发布后复测 ----------

async function measure(ctx: SystemContext): Promise<StepOutcome> {
  const missing = needProject(ctx)
  if (missing !== undefined) return fail(missing)
  const { request, specDir, specPath } = ctx
  const target = request.run.context.target
  if (target === undefined) return fail('证据报告里没有验收指标，不知道复测要量什么')
  const command = request.step.command ?? 'npm run simulate -- --seed 42 --sessions 60 --out {out}'
  // {out} 指到这张单的留证目录，命令要把指标写进 <out>/metrics.json，键名就是指标名
  const outDir = join(specDir, 'evidence', 'after-publish')
  const result = await shell(ctx, command, outDir, DAY(10))
  if (result.code !== 0) return fail(`复测命令没有跑成功：${tail(result.output, 8)}`)
  const metrics = await readJson(ctx.workspace, join(outDir, 'metrics.json'))
  const value = metrics?.[target.metric]
  if (typeof value !== 'number') return fail(`metrics.json 里没有 ${target.metric} 这一项（命令要把指标写进 {out}/metrics.json）`)
  return { ok: true, output: { metric: target.metric, value, target: target.value, verdict: value <= target.value ? 'pass' : 'fail', evidence_file: `${specPath}/evidence/after-publish/metrics.json` } }
}

const IMPLEMENTATIONS: Record<SystemStep, (ctx: SystemContext) => Promise<StepOutcome>> = {
  'create-work-item': createWorkItem,
  'run-tests': runTests,
  ship,
  publish,
  measure,
}

export function systemExecutor(step: SystemStep, options: SystemStepOptions): StepExecutor {
  const clock = options.now ?? Date.now
  return {
    async run(request) {
      try {
        return await IMPLEMENTATIONS[step](await contextOf(request, options.workspace, clock))
      } catch (error) {
        return fail(`系统工序 ${step} 自己出错了：${error instanceof Error ? error.message : String(error)}`)
      }
    },
  }
}
