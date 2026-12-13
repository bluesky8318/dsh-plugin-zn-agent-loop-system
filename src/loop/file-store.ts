/**
 * 运行状态的落盘。每次运行一个目录，都在域的 .loop/runs/ 下（不进知识库仓库）：
 *   <运行号>/state.json     最新状态，原子写
 *   <运行号>/events.jsonl   流水线上发生过的每一件事
 *   <运行号>/<产出文件>      各道工序的结构化产出，引擎负责写
 */
import { appendFile, mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { LoopRun } from '../shared/types.ts'
import type { LoopEvent, RunStore } from './ports.ts'

/** 运行号只会由本存储分配；对外部传进来的运行号先验形状，防止拼出目录之外的路径。 */
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9-]*$/

export class FileRunStore implements RunStore {
  private allocating: Promise<unknown> = Promise.resolve()

  constructor(readonly dir: string) {}

  async list(): Promise<LoopRun[]> {
    const names = await readdir(this.dir).catch(() => [] as string[])
    const runs: LoopRun[] = []
    for (const name of names) {
      const run = await this.load(name)
      if (run !== undefined) runs.push(run)
    }
    return runs.sort((a, b) => a.createdAt - b.createdAt)
  }

  async load(runId: string): Promise<LoopRun | undefined> {
    if (!RUN_ID.test(runId)) return undefined
    try {
      return JSON.parse(await readFile(join(this.dir, runId, 'state.json'), 'utf8')) as LoopRun
    } catch {
      return undefined
    }
  }

  async save(run: LoopRun): Promise<void> {
    if (!RUN_ID.test(run.id)) throw new Error(`运行号不合法：${run.id}`)
    const dir = join(this.dir, run.id)
    await mkdir(dir, { recursive: true })
    const target = join(dir, 'state.json')
    await writeFile(`${target}.tmp`, `${JSON.stringify(run, null, 2)}\n`)
    await rename(`${target}.tmp`, target)
  }

  async append(event: LoopEvent): Promise<void> {
    if (!RUN_ID.test(event.runId)) return
    const dir = join(this.dir, event.runId)
    await mkdir(dir, { recursive: true })
    await appendFile(join(dir, 'events.jsonl'), `${JSON.stringify(event)}\n`)
  }

  async nextId(): Promise<string> {
    // 两个入口同时上线时也各拿各的号
    const next = this.allocating.then(() => this.allocate())
    this.allocating = next.catch(() => undefined)
    return next
  }

  private async allocate(): Promise<string> {
    const file = join(this.dir, '.sequence')
    const current = Number.parseInt(await readFile(file, 'utf8').catch(() => '0'), 10)
    const sequence = Number.isSafeInteger(current) && current > 0 ? current + 1 : 1
    await mkdir(this.dir, { recursive: true })
    await writeFile(file, String(sequence))
    return `RUN-${String(sequence).padStart(4, '0')}`
  }
}
