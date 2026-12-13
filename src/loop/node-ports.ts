/**
 * 工作区读写的本机实现。引擎只认 WorkspacePort，这里是唯一真正碰文件和进程的地方。
 */
import { spawn } from 'node:child_process'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { CommandResult, WorkspacePort } from './ports.ts'

const DEFAULT_TIMEOUT_MS = 120_000
/** 超时的退出码，沿用 coreutils timeout 的约定。 */
const TIMEOUT_CODE = 124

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
    const child = spawn(command, [...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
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
