/**
 * 工作区读写的本机实现。引擎只认 WorkspacePort，这里是唯一真正碰文件和进程的地方。
 */
import { spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { CommandResult, WorkspacePort } from './ports.ts'

const DEFAULT_TIMEOUT_MS = 120_000
/** 超时的退出码，沿用 coreutils timeout 的约定。 */
const TIMEOUT_CODE = 124

/**
 * 教学机上 node 常见的安装点。DSH 从 Dock 启动时，进程 PATH 往往只有系统四项，
 * nvm 装的 node/npm 不在里面，系统工序（跑测试、跑模拟器）会起不来；
 * 给子进程的 PATH 尾部追加这些目录兜底。只追加不抢先：原 PATH 里有的命令永远优先。
 */
export function nodePathDirs(home: string = homedir()): string[] {
  const dirs: string[] = []
  try {
    const versions = readdirSync(join(home, '.nvm', 'versions', 'node')).filter((name) => /^\d+\.\d+\.\d+$/.test(name))
    const latest = versions.sort((a, b) => {
      const left = a.split('.').map(Number)
      const right = b.split('.').map(Number)
      return (left[0] ?? 0) - (right[0] ?? 0) || (left[1] ?? 0) - (right[1] ?? 0) || (left[2] ?? 0) - (right[2] ?? 0)
    }).at(-1)
    if (latest !== undefined) dirs.push(join(home, '.nvm', 'versions', 'node', latest, 'bin'))
  } catch {
    // 没有 nvm 就算了
  }
  dirs.push('/opt/homebrew/bin', '/usr/local/bin')
  return dirs.filter((dir) => existsSync(dir))
}

/** 给子进程用的 PATH：插件进程的 PATH 在前，node 安装点追加在后，已有的不重复。 */
export function augmentedPath(base: string = process.env.PATH ?? '', home: string = homedir()): string {
  const segments = base.split(':')
  const extra = nodePathDirs(home).filter((dir) => !segments.includes(dir))
  return extra.length === 0 ? base : [...segments, ...extra].join(':')
}

async function runCommand(command: string, args: readonly string[], cwd: string, timeoutMs: number): Promise<CommandResult> {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (code: number): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      // 原样返回，不去首尾空白：git status -z 的第一条记录以空格开头
      resolve({ code, stdout, stderr })
    }
    const child = spawn(command, [...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PATH: augmentedPath() } })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      stderr += `\n命令超时（${Math.round(timeoutMs / 1000)} 秒），已终止`
      finish(TIMEOUT_CODE)
    }, timeoutMs)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
    })
    child.on('error', (error) => {
      stderr += `\n无法启动命令：${error.message}`
      finish(127)
    })
    child.on('close', (code, signal) => finish(code ?? (signal === null ? 1 : 128)))
  })
}

export const nodeWorkspace: WorkspacePort = {
  async exists(path) {
    try {
      return (await stat(path)).isFile()
    } catch {
      return false
    }
  },

  async readFile(path) {
    try {
      return await readFile(path, 'utf8')
    } catch {
      return undefined
    }
  },

  async writeFile(path, content) {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, content)
  },

  run(command, args, cwd, timeoutMs = DEFAULT_TIMEOUT_MS) {
    return runCommand(command, args, cwd, timeoutMs)
  },

  async changes(root) {
    // -z：路径里的空格和中文不加引号；改名记录占两段（原路径、新路径）
    const result = await runCommand('git', ['status', '--porcelain', '-z', '--untracked-files=all'], root, DEFAULT_TIMEOUT_MS)
    if (result.code !== 0) return []
    const fields = result.stdout.split('\0')
    const paths: string[] = []
    for (let index = 0; index < fields.length; index += 1) {
      const field = fields[index]
      if (field === undefined || field === '') continue
      const status = field.slice(0, 2)
      paths.push(field.slice(3))
      if (status[0] === 'R' || status[0] === 'C') {
        index += 1
        const original = fields[index]
        if (original !== undefined) paths.push(original)
      }
    }
    return [...new Set(paths)].sort()
  },
}
