/**
 * 系统命令的 PATH 兜底单测。DSH 从 Dock 启动时进程 PATH 往往没有 nvm 的 node/npm，
 * 系统工序要跑 npm，插件把 node 的常见安装点追加到子进程 PATH 的尾部兜底。
 */
import { chmodSync, existsSync, mkdirSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { augmentedPath, nodePathDirs } from '../src/loop/node-ports.ts'

/** 造一个假的 nvm home：几个版本里故意让字典序和版本序不一致（10 排在 2 前面）。 */
async function fakeHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'zn-loop-nvmhome-'))
  for (const version of ['1.0.0', '10.0.0', '2.0.0']) {
    const bin = join(home, '.nvm', 'versions', 'node', version, 'bin')
    mkdirSync(bin, { recursive: true })
    chmodSync(bin, 0o755)
  }
  return home
}

describe('PATH 兜底', () => {
  it('nvm 的多个版本里取最新的那一个的 bin', async () => {
    const home = await fakeHome()
    try {
      expect(nodePathDirs(home)[0]).toBe(join(home, '.nvm', 'versions', 'node', '10.0.0', 'bin'))
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('没有 nvm 就只剩系统目录，且只留真实存在的', async () => {
    const empty = await mkdtemp(join(tmpdir(), 'zn-loop-emptyhome-'))
    try {
      const dirs = nodePathDirs(empty)
      expect(dirs.every((dir) => dir === '/opt/homebrew/bin' || dir === '/usr/local/bin')).toBe(true)
      expect(dirs).toEqual(dirs.filter((dir) => existsSync(dir)))
    } finally {
      await rm(empty, { recursive: true, force: true })
    }
  })

  it('增补只追加在原 PATH 的尾部，已有的目录不重复', async () => {
    const home = await fakeHome()
    try {
      const nvmBin = join(home, '.nvm', 'versions', 'node', '10.0.0', 'bin')
      // 原 PATH 在前且不重复；nvm 的 bin 和系统目录追加在尾部，顺序保持候选的顺序
      const segments = augmentedPath('/usr/bin:/usr/local/bin', home).split(':')
      expect(segments.slice(0, 2)).toEqual(['/usr/bin', '/usr/local/bin'])
      expect(segments.indexOf(nvmBin)).toBeGreaterThan(1)
      expect(new Set(segments).size).toBe(segments.length)
      // 原 PATH 里全都有了：原样返回
      expect(augmentedPath(`/usr/bin:${nvmBin}:/opt/homebrew/bin:/usr/local/bin`, home)).toBe(
        `/usr/bin:${nvmBin}:/opt/homebrew/bin:/usr/local/bin`,
      )
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })
})
