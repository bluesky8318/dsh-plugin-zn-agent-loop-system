/**
 * 域的发现与加载：哪些目录是域，每个域的定义和运行状态放在哪。
 * 一个域 = 一个带 domain.json 的目录（知识库里的 domains/<域名>/）。
 */
import { readdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { DomainError, FileRunStore, loadDomain, nodeWorkspace, type DomainBundle } from './loop/index.ts'

export interface DomainEntry {
  readonly bundle: DomainBundle
  readonly store: FileRunStore
}

export interface RegistryOptions {
  /** 额外的域目录：本身是域，或者下一层（或 domains/ 下一层）是域。 */
  readonly roots: readonly string[]
  /** 默认显示的域（domain.json 的 name）；没有就用第一个加载成功的。 */
  readonly defaultName?: string
  /** 域加载后要做的准备（建技能目录、注册专家装配），返回诊断信息。 */
  prepare(bundle: DomainBundle): Promise<string[]>
}

/** 从工作目录往上找域，最多找这么多层。 */
const MAX_UP = 4

const exists = (path: string): Promise<boolean> => nodeWorkspace.exists(path)

export class DomainRegistry {
  private readonly entries = new Map<string, DomainEntry>()
  private readonly loading = new Map<string, Promise<DomainEntry | undefined>>()
  private problems: string[] = []

  constructor(private readonly options: RegistryOptions) {}

  /** 加载出问题时的诊断，给大盘顶部显示。 */
  diagnostics(): string[] {
    return [...this.problems]
  }

  list(): DomainEntry[] {
    return [...this.entries.values()]
  }

  get(name: string): DomainEntry | undefined {
    return this.entries.get(name)
  }

  defaultName(): string | undefined {
    const wanted = this.options.defaultName
    if (wanted !== undefined && wanted !== '' && this.entries.has(wanted)) return wanted
    return this.entries.keys().next().value as string | undefined
  }

  /** 按名字取域；没给名字就用默认域。 */
  resolve(name?: string): DomainEntry | undefined {
    if (name === undefined || name === '') return this.get(this.defaultName() ?? '')
    return this.get(name)
  }

  /** 把配置的目录里能找到的域都加载进来。 */
  async loadAll(): Promise<void> {
    this.problems = []
    await this.scan(this.options.roots)
  }

  /** 清掉已加载的域，按原样重新加载一遍（域定义改了之后用）。 */
  async reload(): Promise<void> {
    const previous = [...this.entries.values()].map((entry) => entry.bundle.root)
    this.entries.clear()
    this.loading.clear()
    this.problems = []
    for (const dir of previous) await this.load(dir)
    await this.scan(this.options.roots)
  }

  /**
   * 从一个工作目录找域：把域目录（或它下面的任意目录）设为工作区就能被认出来；
   * 工作区是知识库根目录时，往下看一层。找不到就是找不到，不替调用方退回默认域。
   */
  async fromCwd(cwd: string): Promise<DomainEntry | undefined> {
    let dir = resolve(cwd)
    for (let level = 0; level <= MAX_UP; level += 1) {
      if (await exists(join(dir, 'domain.json'))) return this.load(dir)
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
    for (const child of await candidateDirs(resolve(cwd))) {
      const entry = await this.load(child)
      if (entry !== undefined) return entry
    }
    return undefined
  }

  private async scan(roots: readonly string[]): Promise<void> {
    for (const root of roots) {
      if (root.trim() === '') continue
      const dir = resolve(root)
      if (await exists(join(dir, 'domain.json'))) await this.load(dir)
      for (const child of await candidateDirs(dir)) await this.load(child)
    }
  }

  private async load(dir: string): Promise<DomainEntry | undefined> {
    let pending = this.loading.get(dir)
    if (pending === undefined) {
      pending = this.loadUncached(dir)
      this.loading.set(dir, pending)
    }
    return pending
  }

  private async loadUncached(dir: string): Promise<DomainEntry | undefined> {
    try {
      const bundle = await loadDomain(dir)
      const problems = await this.options.prepare(bundle)
      const entry: DomainEntry = { bundle, store: new FileRunStore(bundle.runsDir) }
      this.entries.set(bundle.def.name, entry)
      this.problems.push(...problems.map((problem) => `域 ${bundle.def.title}：${problem}`))
      return entry
    } catch (error) {
      this.loading.delete(dir) // 改好定义后还能再试
      this.problems.push(`${dir} 没有加载成功：${error instanceof DomainError ? error.message : error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  }
}

/** 一个目录下可能放着域的子目录：它的直接子目录，以及 domains 下的子目录。 */
async function candidateDirs(dir: string): Promise<string[]> {
  const found: string[] = []
  for (const parent of [dir, join(dir, 'domains')]) {
    for (const name of await subdirs(parent)) {
      const child = join(parent, name)
      if (await exists(join(child, 'domain.json'))) found.push(child)
    }
  }
  return found
}

async function subdirs(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  } catch {
    return []
  }
}
