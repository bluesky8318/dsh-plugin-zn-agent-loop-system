/**
 * 专家装配里每一行的配置，都要过对应内置插件自己的配置校验。
 * 校验规则直接取自这些内置包（开发依赖，版本对着实测过的 DSH 版本）：
 * 宿主装一位专家的装配时走的就是这套规则，少了必填项、类型不对，这位专家就起不来。
 */
import { Config as AgentInstructions } from '@deepseek-ai/dsh-agent-instructions'
import { Config as Persona } from '@deepseek-ai/dsh-persona'
import { Config as SkillFilesystem } from '@deepseek-ai/dsh-skill-filesystem'
import { Config as Bash } from '@deepseek-ai/dsh-tool-bash'
import { Config as Fs } from '@deepseek-ai/dsh-tool-fs'
import { Config as FsSearch } from '@deepseek-ai/dsh-tool-fs-search'
import { Config as Pwsh } from '@deepseek-ai/dsh-tool-pwsh'
import { Config as SkillTool } from '@deepseek-ai/dsh-tool-skill'
import { describe, expect, it } from 'vitest'
import { expertPreset } from '../src/exec/presets.ts'
import { loadFixture } from './helpers.ts'

/**
 * 这些校验的入参类型是各插件自己的配置；这里要喂的是装配里原样的配置对象，所以把入参类型擦掉。
 * 调用即校验：过了返回补上默认值的配置，不过就抛错。
 */
const check = (validate: (value: never) => unknown): ((value: unknown) => unknown) => (value: unknown) => validate(value as never)

/** 装配里用到的内置插件 → 它自己的配置校验。装配新加一行，这里要跟着登记，测试才会盯着。 */
const CONFIGS = {
  '@deepseek-ai/dsh-persona': check(Persona),
  '@deepseek-ai/dsh-agent-instructions': check(AgentInstructions),
  '@deepseek-ai/dsh-tool-fs': check(Fs),
  '@deepseek-ai/dsh-tool-fs-search': check(FsSearch),
  '@deepseek-ai/dsh-skill-filesystem': check(SkillFilesystem),
  '@deepseek-ai/dsh-tool-skill': check(SkillTool),
  '@deepseek-ai/dsh-tool-bash': check(Bash),
  '@deepseek-ai/dsh-tool-pwsh': check(Pwsh),
} satisfies Record<string, (value: unknown) => unknown>

describe('专家装配的配置', () => {
  it('每位专家、每个平台、带不带技能，装配里每一行都过内置插件的配置校验', async () => {
    const domain = await loadFixture()
    const everyone = [...domain.experts.values(), ...[...domain.teams.values()].map((team) => team.leader)]
    expect(everyone.map((expert) => expert.def.id).sort()).toEqual(['developer', 'discoverer', 'investigator', 'planner', 'qa', 'team-delivery', 'verifier'])

    const presets = everyone.flatMap((expert) =>
      (['darwin', 'win32', 'linux'] as const).flatMap((platform) =>
        [undefined, '/skills/zn-loop'].map((skillDir) => expertPreset(domain, expert, { platform, ...(skillDir === undefined ? {} : { skillDir }) })),
      ),
    )
    const rows = presets.flatMap((preset) => preset.plugins)
    // 登记表和装配对得上：装配里没有没人盯的行，登记表里也没有白登记的
    expect(new Set(rows.map((row) => row.name))).toEqual(new Set(Object.keys(CONFIGS)))

    for (const row of rows) {
      const validate: ((value: unknown) => unknown) | undefined = CONFIGS[row.name as keyof typeof CONFIGS]
      if (validate === undefined) throw new Error(`装配里的 ${row.name} 没有登记配置校验`)
      expect(() => validate(row.config ?? {}), `${row.name} 的配置`).not.toThrow()
    }
  })

  it('校验是动真格的：少了必填项、类型不对，过不了', () => {
    // 文件搜索的抽样开关在宿主里是必填的：装配里漏了它，每位专家都起不来
    expect(() => CONFIGS['@deepseek-ai/dsh-tool-fs-search']({})).toThrow(/sampleOverCapGlobResults missing required value/)
    expect(() => CONFIGS['@deepseek-ai/dsh-tool-fs-search']({ sampleOverCapGlobResults: false })).not.toThrow()
    // 岗位提示词必填
    expect(() => CONFIGS['@deepseek-ai/dsh-persona']({})).toThrow(/prefix missing required value/)
    // 工作区说明的字节上限必填
    expect(() => CONFIGS['@deepseek-ai/dsh-agent-instructions']({})).toThrow(/maxBytes missing required value/)
    // 类型不对
    expect(() => CONFIGS['@deepseek-ai/dsh-tool-fs']({ write: 'yes' })).toThrow(/write expected boolean but got yes/)
  })
})
