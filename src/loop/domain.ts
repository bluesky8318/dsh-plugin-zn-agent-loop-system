/**
 * 域的加载：把一个域目录里的定义文件读成内存里的 DomainBundle。
 * 读文件经过一个很小的 IO 口，测试里可以换成内存实现。
 */
import { readFile, readdir, stat } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import type { z } from 'zod'
import { schemaViolations, type JsonSchema } from './json-schema.ts'
import {
  domainDefSchema,
  expertDefSchema,
  describeIssue,
  formatIssues,
  loopDefSchema,
  teamDefSchema,
  type DomainDef,
  type ExpertDef,
  type LoopDef,
  type TeamDef,
} from './schema.ts'

/** 专家或团长：定义加岗位提示词。 */
export interface LoadedExpert {
  readonly def: ExpertDef
  /** 定义文件所在目录（绝对路径）。 */
  readonly dir: string
  /** AGENTS.md 全文，进 preset 的人设。 */
  readonly agentsMd: string
}

/** 专家团：交付 Agent。团长不在 members 里，有独立定义。 */
export interface LoadedTeam {
  readonly def: TeamDef
  readonly dir: string
  readonly leader: LoadedExpert
}

export interface LoadedProject {
  readonly id: string
  /** 相对域根目录的路径。 */
  readonly path: string
  readonly dir: string
  /** 业务代码仓是否已经挂上。 */
  readonly present: boolean
}

export interface DomainBundle {
  readonly root: string
  readonly def: DomainDef
  readonly experts: ReadonlyMap<string, LoadedExpert>
  readonly teams: ReadonlyMap<string, LoadedTeam>
  readonly loops: ReadonlyMap<string, LoopDef>
  readonly schemas: ReadonlyMap<string, JsonSchema>
  /** L0 公共底座的技能目录（绝对路径）。 */
  readonly l0SkillsDir: string
  readonly projects: readonly LoadedProject[]
  /** 运行状态目录（绝对路径），不进知识库仓库。 */
  readonly runsDir: string
}

/** 域定义有误时抛出，消息是可以直接给人看的。 */
export class DomainError extends Error {}

export interface DomainIo {
  readFile(path: string): Promise<string>
  /** 列出目录下的一级文件名；目录不存在时返回空数组。 */
  listFiles(path: string): Promise<string[]>
  /** 列出目录下的一级子目录名；目录不存在时返回空数组。 */
  listDirs(path: string): Promise<string[]>
  exists(path: string): Promise<boolean>
}

const nodeIo: DomainIo = {
  readFile: (path) => readFile(path, 'utf8'),
  listFiles: async (path) => listEntries(path, false),
  listDirs: async (path) => listEntries(path, true),
  exists: async (path) => {
    try {
      return (await stat(path)).isFile()
    } catch {
      return false
    }
  },
}

async function listEntries(path: string, directories: boolean): Promise<string[]> {
  try {
    const entries = await readdir(path, { withFileTypes: true })
    return entries.filter((entry) => (directories ? entry.isDirectory() : entry.isFile())).map((entry) => entry.name)
  } catch {
    return []
  }
}

async function readJson(io: DomainIo, path: string, what: string): Promise<unknown> {
  let text: string
  try {
    text = await io.readFile(path)
  } catch {
    throw new DomainError(`读不到${what}：${path}`)
  }
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new DomainError(`${what}不是合法的 JSON（${path}）：${error instanceof Error ? error.message : String(error)}`)
  }
}

async function readAgentsMd(io: DomainIo, dir: string, who: string): Promise<string> {
  const path = join(dir, 'AGENTS.md')
  const text = await io.readFile(path).catch(() => undefined)
  if (text === undefined || text.trim() === '') throw new DomainError(`${who}缺少岗位提示词：${path}`)
  return text
}

/** 读一份专家定义。团长的 id 必须等于它带的专家团 id。 */
async function loadExpert(io: DomainIo, dir: string, expectedId: string, role: '专家' | '团长'): Promise<LoadedExpert> {
  const file = role === '团长' ? 'leader.json' : 'expert.json'
  const raw = await readJson(io, join(dir, file), `${role}定义`)
  const parsed = expertDefSchema.safeParse(raw)
  if (!parsed.success) throw new DomainError(`${role} ${expectedId} 的定义不合法：${formatIssues(parsed.error)}`)
  if (parsed.data.id !== expectedId) {
    const expectation = role === '团长' ? '团长的 id 必须等于它带的专家团 id' : '专家目录名与定义里的 id 必须一致'
    throw new DomainError(`${role}定义不合法（${dir}）：目录对应 ${expectedId}，定义里写的是 ${parsed.data.id}；${expectation}`)
  }
  return { def: parsed.data, dir, agentsMd: await readAgentsMd(io, dir, `${role} ${expectedId} `) }
}

/** 加载一个域。root 是 domain.json 所在的目录。 */
export async function loadDomain(root: string, io: DomainIo = nodeIo): Promise<DomainBundle> {
  const def = domainDefSchema.safeParse(await readJson(io, join(root, 'domain.json'), '域定义'))
  if (!def.success) throw new DomainError(`${root} 的 domain.json 不合法：${formatIssues(def.error)}`)
  const domain = def.data

  // L1 之上的 L2：单专家
  const experts = new Map<string, LoadedExpert>()
  for (const name of await io.listDirs(join(root, 'experts'))) {
    const expert = await loadExpert(io, join(root, 'experts', name), name, '专家')
    experts.set(expert.def.id, expert)
  }
  if (experts.size === 0) throw new DomainError(`${root} 的 experts/ 下没有专家定义`)

  // L2：专家团（交付 Agent）
  const teams = new Map<string, LoadedTeam>()
  for (const name of await io.listDirs(join(root, 'teams'))) {
    const dir = join(root, 'teams', name)
    const parsed = teamDefSchema.safeParse(await readJson(io, join(dir, 'team.json'), '专家团定义'))
    if (!parsed.success) throw new DomainError(`专家团 ${name} 的定义不合法：${formatIssues(parsed.error)}`)
    if (parsed.data.id !== name) throw new DomainError(`专家团目录名是 ${name}，定义里的 id 却是 ${parsed.data.id}，两者必须一致`)
    for (const member of parsed.data.members) {
      if (!experts.has(member)) throw new DomainError(`专家团 ${name} 的子专家 ${member} 在 experts/ 下不存在`)
    }
    const leader = await loadExpert(io, join(dir, 'leader'), parsed.data.id, '团长')
    teams.set(parsed.data.id, { def: parsed.data, dir, leader })
  }

  // 输出契约：必须落在结构化输出支持的范围内
  const schemas = new Map<string, JsonSchema>()
  for (const file of await io.listFiles(join(root, 'schemas'))) {
    if (!file.endsWith('.json')) continue
    const id = file.slice(0, -'.json'.length)
    const schema = await readJson(io, join(root, 'schemas', file), `输出契约 ${id}`)
    const violations = schemaViolations(schema)
    if (violations.length === 0 && (schema as { type?: unknown }).type !== 'object') violations.push('$: 输出契约的根必须是 object')
    if (violations.length > 0) throw new DomainError(`输出契约 ${id} 超出支持的范围：${violations.join('；')}`)
    schemas.set(id, schema as JsonSchema)
  }

  // Loop
  const loops = new Map<string, LoopDef>()
  for (const file of await io.listFiles(join(root, 'loops'))) {
    if (!file.endsWith('.yaml') && !file.endsWith('.yml')) continue
    const path = join(root, 'loops', file)
    let raw: unknown
    try {
      raw = parseYaml(await io.readFile(path))
    } catch (error) {
      throw new DomainError(`loop 定义不是合法的 YAML（${path}）：${error instanceof Error ? error.message : String(error)}`)
    }
    const parsed = loopDefSchema.safeParse(raw)
    if (!parsed.success) throw new DomainError(`loop 定义不合法（${path}）：${describeIssues(parsed.error, raw)}`)
    const loop = parsed.data
    const problems = crossCheck(loop, experts, teams, schemas)
    if (problems.length > 0) throw new DomainError(`loop ${loop.id} 引用有误（${path}）：${problems.join('；')}`)
    loops.set(loop.id, loop)
  }
  if (loops.size === 0) throw new DomainError(`${root} 的 loops/ 下没有 loop 定义`)

  const projects: LoadedProject[] = []
  for (const project of domain.projects) {
    const dir = join(root, project.path)
    projects.push({ id: project.id, path: project.path, dir, present: await io.exists(join(dir, 'package.json')) })
  }

  return {
    root,
    def: domain,
    experts,
    teams,
    loops,
    schemas,
    l0SkillsDir: resolve(root, domain.l0.skills),
    projects,
    runsDir: join(root, '.loop', 'runs'),
  }
}

const LIST_LABELS: Readonly<Record<string, string>> = { steps: '工序', entries: '入口', stages: '段', lines: '线' }

/** 把 zod 报的路径换成人话：steps.9.confirm 说成"工序 self-check.confirm"。 */
function describeIssues(error: z.ZodError, loop: unknown): string {
  const lists: Record<string, unknown> = typeof loop === 'object' && loop !== null ? (loop as Record<string, unknown>) : {}
  return error.issues
    .map((issue) => {
      const [list, index, ...rest] = issue.path as (string | number)[]
      const label = typeof list === 'string' ? LIST_LABELS[list] : undefined
      const items = typeof list === 'string' ? lists[list] : undefined
      const id = typeof index === 'number' && Array.isArray(items) ? idOf(items[index]) : undefined
      const where = typeof id === 'string' && label !== undefined ? `${label} ${id}${rest.length === 0 ? '' : `.${rest.join('.')}`}` : issue.path.join('.')
      return `${where}: ${describeIssue(issue)}`
    })
    .join('；')
}

function idOf(item: unknown): string | undefined {
  return typeof item === 'object' && item !== null && typeof (item as { id?: unknown }).id === 'string' ? (item as { id: string }).id : undefined
}

/** loop 引用的专家、专家团、输出契约是否都存在。 */
function crossCheck(
  loop: LoopDef,
  experts: ReadonlyMap<string, LoadedExpert>,
  teams: ReadonlyMap<string, LoadedTeam>,
  schemas: ReadonlyMap<string, JsonSchema>,
): string[] {
  const problems: string[] = []
  const lines = new Map(loop.lines.map((line) => [line.id, line]))
  for (const step of loop.steps) {
    if (step.kind === 'gate') continue
    if (!schemas.has(step.output.schema)) problems.push(`工序 ${step.id} 的输出契约 ${step.output.schema} 在 schemas/ 下不存在`)
    const executor = step.executor
    if ('expert' in executor && !experts.has(executor.expert)) {
      problems.push(`工序 ${step.id} 的专家 ${executor.expert} 在 experts/ 下不存在`)
    }
    if ('leader' in executor || 'member' in executor) {
      const teamId = lines.get(step.line)?.team
      const team = teamId === undefined ? undefined : teams.get(teamId)
      if (team === undefined) {
        problems.push(`工序 ${step.id} 用了团长或子专家，但它所在的线 ${step.line} 没有声明存在的专家团`)
      } else if ('member' in executor) {
        for (const candidate of executor.member) {
          if (!team.def.members.includes(candidate)) problems.push(`工序 ${step.id} 的候选专家 ${candidate} 不在专家团 ${team.def.id} 里`)
        }
      }
    }
  }
  return problems
}

/** 判断一个路径是否落在某个目录里（用于限制文件读取范围）。 */
export function insideDir(parent: string, child: string): boolean {
  const base = resolve(parent)
  const target = resolve(child)
  return target === base || target.startsWith(`${base}/`)
}

/** 把域内相对路径解析成绝对路径；不接受绝对路径和向上翻越。 */
export function resolveInDomain(root: string, relative: string): string | undefined {
  if (isAbsolute(relative)) return undefined
  const target = resolve(root, relative)
  return insideDir(root, target) ? target : undefined
}
