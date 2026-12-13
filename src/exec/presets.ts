/**
 * 专家 → DSH 的 agent preset。一个 preset 就是一位专家在这条线上的"装配"：
 * 岗位提示词、读写权限对应的工具、选装的技能。
 *
 * 只读靠装配保证，不靠沙箱档位：只读专家的工具表里根本没有写文件和跑命令的工具。
 * 这一层是纯函数，不碰宿主。
 */
import type { DomainBundle, LoadedExpert } from '../loop/domain.ts'

/** preset 的一行插件。宿主没有给这几项发类型声明，按安装包里的写法自己声明形状。 */
export interface PresetPluginRow {
  readonly id?: string
  readonly name: string
  readonly disabled?: boolean
  readonly config?: unknown
  readonly group?: true
}

export interface PresetDefinition {
  readonly id: string
  readonly name?: string
  readonly description?: string
  readonly plugins: readonly PresetPluginRow[]
}

export interface PresetOptions {
  /** 这位专家选装技能的目录（里面每个子目录是一个技能）。没选任何技能就不传。 */
  readonly skillDir?: string
  readonly platform?: NodeJS.Platform
}

/** preset 的 id 只能用小写字母、数字和连字符。 */
export function presetIdFor(domainName: string, expertId: string): string {
  return `zn-loop-${domainName}-${expertId}`
}

export function expertPreset(domain: DomainBundle, expert: LoadedExpert, options: PresetOptions): PresetDefinition {
  const writable = expert.def.access === 'write'
  const windows = (options.platform ?? process.platform) === 'win32'
  const rows: PresetPluginRow[] = [
    // 岗位提示词接在内置人设前面：专家既有通用的工作能力，又有自己的角色
    { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: expert.agentsMd } },
    // 读工作目录里的 AGENTS.md 链：域的规则和专家自己目录下的说明都从这里进来
    { id: 'agent-instructions', name: '@deepseek-ai/dsh-agent-instructions', config: { maxBytes: 65536 } },
    { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs', config: { read: true, readImage: true, write: writable, edit: writable, applyPatch: false } },
    { id: 'tool-fs-search', name: '@deepseek-ai/dsh-tool-fs-search' },
  ]
  if (options.skillDir !== undefined) {
    // 只装这位专家选的技能：默认技能根一概不看
    rows.push(
      { id: 'skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem', config: { includeDefaultRoots: false, customSkillDirs: [options.skillDir] } },
      { id: 'tool-skill', name: '@deepseek-ai/dsh-tool-skill' },
    )
  }
  if (writable) {
    rows.push(
      { id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash', disabled: windows },
      { id: 'tool-pwsh', name: '@deepseek-ai/dsh-tool-pwsh', disabled: !windows },
    )
  }
  return {
    id: presetIdFor(domain.def.name, expert.def.id),
    name: expert.def.name,
    ...(expert.def.summary === '' ? {} : { description: expert.def.summary }),
    plugins: rows,
  }
}
