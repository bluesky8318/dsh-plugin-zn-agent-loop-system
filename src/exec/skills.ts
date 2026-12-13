/**
 * 专家的技能"选装"：给每位专家建一个目录，里面用符号链接指向它选的技能。
 * 宿主的技能扫描器会跟随符号链接，所以不用复制文件，技能真身只有一份。
 */
import { mkdir, rm, stat, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { DomainBundle, LoadedExpert } from '../loop/domain.ts'

export interface SkillLinks {
  /** 这位专家的技能目录；一个技能都没选时是 undefined。 */
  readonly dir?: string
  readonly skills: string[]
  /** expert.json 里选了、但目录里找不到的技能。 */
  readonly missing: string[]
}

/** 在 root 下给一位专家建技能目录（root/.loop/skills/<专家 id>/）。 */
export async function materializeSkills(domain: DomainBundle, expert: LoadedExpert, root: string): Promise<SkillLinks> {
  const dir = join(root, expert.def.id)
  await rm(dir, { recursive: true, force: true })
  const skills: string[] = []
  const missing: string[] = []
  const wanted = [
    ...expert.def.skills.l0.map((name) => ({ name, source: join(domain.l0SkillsDir, name) })),
    ...expert.def.skills.l1.map((name) => ({ name, source: join(domain.root, 'skills', name) })),
  ]
  if (wanted.length === 0) return { skills, missing }
  await mkdir(dir, { recursive: true })
  for (const { name, source } of wanted) {
    if (!(await isFile(join(source, 'SKILL.md')))) {
      missing.push(name)
      continue
    }
    await symlink(source, join(dir, name), 'dir')
    skills.push(name)
  }
  return { ...(skills.length === 0 ? {} : { dir }), skills, missing }
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}
