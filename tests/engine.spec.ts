/**
 * 引擎单测：用假执行器把一条缩过版的线从头走到尾，
 * 重点看三样东西——闸门停得住、返修回得去、确认不过放不了行。
 */
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { rollupStages } from '../src/loop/index.ts'
import { loopView } from '../src/loop/view.ts'
import { previousFailure, type ReworkReason } from '../src/exec/prompt.ts'
import { DEFAULTS, EVIDENCE_REPORT, LOOP_YAML, ROOT, createHarness, domainFiles, loadFixture, ok, stepOf, type Harness } from './helpers.ts'

const DOMAIN = 'list-page'
type Run = Awaited<ReturnType<Harness['settle']>>

async function decide(h: Harness, gateId: string, decision: 'approve' | 'reject', comment?: string): Promise<void> {
  await h.engine.decide({ domain: DOMAIN, runId: 'RUN-0001', gateId, decision, ...(comment === undefined ? {} : { comment }), by: '评审人' })
}

interface LaunchOptions {
  /** 上线前先做准备，比如给某道工序换执行者。 */
  setup?: (h: Harness) => void
  loop?: string
  abortGraceMs?: number
  missing?: readonly string[]
  files?: Map<string, string>
}

/** 建好流水线，让一件工件从手动入口上线，等它停在第一道闸门（或终点）。 */
async function launched(options: LaunchOptions = {}): Promise<Harness> {
  const h = await createHarness({
    ...(options.loop === undefined ? {} : { loop: options.loop }),
    ...(options.abortGraceMs === undefined ? {} : { abortGraceMs: options.abortGraceMs }),
    ...(options.missing === undefined ? {} : { missing: options.missing }),
    ...(options.files === undefined ? {} : { files: options.files }),
  })
  options.setup?.(h)
  await h.start()
  await h.settle()
  return h
}

/** 依次批准闸门，停在下一道闸门前。 */
async function arrive(h: Harness, ...approve: string[]): Promise<Run> {
  for (const gate of approve) {
    await decide(h, gate, 'approve')
    await h.settle()
  }
  return h.settle()
}

const historyOf = (run: Run, step: string): string[] => stepOf(run, step).history.map((item) => item.outcome)
const detailOf = (run: Run, step: string): string => stepOf(run, step).history[0]?.detail ?? ''
const checksOf = (run: Run, step: string): { check: string; passed: boolean; detail: string }[] => {
  const confirm = stepOf(run, step).confirm
  return confirm?.kind === 'auto' ? [...confirm.checks] : []
}
const loopOf = (h: Harness) => h.domain.loops.get('hotl-e2e')!
const eventTypes = (h: Harness): string[] => h.events()

describe('走完整条线', () => {
  it('三道人工闸门各停一次，批准后放行，最后完成', async () => {
    const h = await createHarness()
    const created = await h.start()
    expect(created).toMatchObject({ id: 'RUN-0001', status: 'running', entry: 'manual', iteration: 1, title: '新工件' })

    // 人工一：问题成立吗
    let run = await h.settle()
    expect(run.status).toBe('waiting_human')
    expect(run.steps.map((step) => step.status)).toEqual(['done', 'done', 'done', 'waiting_human', 'pending', 'pending', 'pending', 'pending', 'pending', 'pending', 'pending', 'pending'])
    expect(run.title).toBe('重置按钮点了没反应')
    expect(run.context).toEqual({
      candidate: { id: 'C1', title: '重置按钮点了没反应' },
      target: { metric: 'repeat_click_rate', value: 0.1, how_to_measure: '跑用户行为模拟器' },
    })
    expect(stepOf(run, 'discover')).toMatchObject({ attempts: 1, sessionId: 'session-discover', executorLabel: '问题发现' })
    expect(stepOf(run, 'discover').output?.[0]).toMatchObject({ label: 'candidates.json', path: '.loop/runs/RUN-0001/candidates.json', exists: true })
    expect(stepOf(run, 'investigate').executorLabel).toBe('问题排查')
    expect(stepOf(run, 'gate-problem')).toMatchObject({ attempts: 1, executorLabel: '人工确认' })
    expect(JSON.parse(h.world.files.get(join(ROOT, '.loop/runs/RUN-0001/candidates.json')) ?? 'null')).toMatchObject({ candidates: [{ id: 'C1' }] })
    expect(eventTypes(h).slice(0, 6)).toEqual(['run.created', 'step.arrived', 'step.started', 'step.produced', 'step.confirming', 'step.done'])
    expect(eventTypes(h).at(-1)).toBe('gate.waiting')
    expect(rollupStages(run, loopOf(h).stages, loopOf(h).steps)).toEqual([
      { id: 'discover', title: '问题发现', status: 'done', done: 1, total: 1 },
      { id: 'verify', title: '问题核实', status: 'waiting_human', done: 2, total: 3 },
      { id: 'deliver', title: '交付', status: 'pending', done: 0, total: 8 },
    ])

    // 人工二：PRD 发布吗
    await decide(h, 'gate-problem', 'approve', '日志看了，成立')
    run = await h.settle()
    expect(run.status).toBe('waiting_human')
    expect(stepOf(run, 'gate-problem').status).toBe('done')
    expect(stepOf(run, 'gate-problem').confirm).toMatchObject({ kind: 'human', decision: 'approve', comment: '日志看了，成立', by: '评审人' })
    expect(stepOf(run, 'intake').executorLabel).toBe('交付Agent · 团长')
    expect(stepOf(run, 'baseline').executorLabel).toBe('验收')
    expect(run.context.assignments).toMatchObject({ baseline: { expert: 'qa', done_when: '有 baseline.json' }, plan: { expert: 'planner' }, code: { expert: 'developer' } })
    expect(stepOf(run, 'plan').output).toEqual([
      { label: 'plan.json', path: '.loop/runs/RUN-0001/plan.json', exists: true },
      { label: 'spec.md', path: 'specs/RUN-0001/spec.md', exists: true },
    ])
    expect(stepOf(run, 'gate-plan').status).toBe('waiting_human')

    // 人工三：验证通过吗
    await decide(h, 'gate-plan', 'approve')
    run = await h.settle()
    expect(run.status).toBe('waiting_human')
    expect(stepOf(run, 'self-check').executorLabel).toBe('系统')
    expect(stepOf(run, 'self-check').output?.[0]).toMatchObject({ path: '.loop/runs/RUN-0001/test-report.json' })
    expect(stepOf(run, 'code').output?.[1]).toEqual({ label: 'list-page.js', path: 'projects/list-page-demo/src/list-page.js', exists: true })
    expect(stepOf(run, 'gate-verify').status).toBe('waiting_human')

    await decide(h, 'gate-verify', 'approve')
    run = await h.settle()
    expect(run.status).toBe('done')
    expect(run.steps.every((step) => step.status === 'done')).toBe(true)
    expect(run.endedAt).toBeDefined()
    expect(eventTypes(h).at(-1)).toBe('run.done')
    expect(rollupStages(run, loopOf(h).stages, loopOf(h).steps).every((stage) => stage.status === 'done' && stage.done === stage.total)).toBe(true)
  })

  it('入口来源记在工件上', async () => {
    const h = await createHarness()
    const run = await h.start('im')
    expect(run).toMatchObject({ entry: 'im' })
    expect(h.store.events[0]?.detail).toBe('从「IM」上线')
  })
})

describe('闸门', () => {
  it('第一道闸门打回：本件下线，后面的工序不再跑', async () => {
    const h = await launched()
    const run = await h.engine.decide({ domain: DOMAIN, runId: 'RUN-0001', gateId: 'gate-problem', decision: 'reject', comment: '是测试账号在刷', by: '评审人' })
    expect(run.status).toBe('closed')
    expect(run.closedReason).toContain('打了回票')
    expect(run.closedReason).toContain('是测试账号在刷')
    expect(stepOf(run, 'gate-problem')).toMatchObject({ status: 'rejected', confirm: { decision: 'reject', comment: '是测试账号在刷' } })
    expect(historyOf(run, 'gate-problem')).toEqual(['rejected'])
    expect(stepOf(run, 'intake').status).toBe('skipped')
    expect(h.calls('intake')).toBe(0)
    expect(eventTypes(h).at(-1)).toBe('gate.rejected')
  })

  it('方案闸门打回：回到接单重派；超过次数上限判失败', async () => {
    const h = await launched()
    await arrive(h, 'gate-problem')

    await decide(h, 'gate-plan', 'reject', '方案太粗')
    let run = await h.settle()
    expect(run.status).toBe('waiting_human')
    expect(stepOf(run, 'gate-plan').returns).toBe(1)
    expect(stepOf(run, 'intake').attempts).toBe(1)
    expect(historyOf(run, 'intake')).toEqual(['done', 'done'])
    expect(h.calls('intake')).toBe(2)
    expect(h.store.events.find((event) => event.type === 'gate.rejected')).toMatchObject({ stepId: 'gate-plan', detail: '回到「接单出派活单」（第 1/2 次）' })

    await decide(h, 'gate-plan', 'reject', '还是粗')
    run = await h.settle()
    expect(run.status).toBe('waiting_human')
    expect(h.calls('intake')).toBe(3)

    await decide(h, 'gate-plan', 'reject', '第三次了')
    run = await h.settle()
    expect(run.status).toBe('failed')
    expect(run.closedReason).toContain('被打回 3 次，超过上限 2 次')
    expect(stepOf(run, 'gate-plan').status).toBe('rejected')
    expect(h.calls('intake')).toBe(3)
    expect(stepOf(run, 'publish').status).toBe('skipped')
  })

  it('不在这个闸门上做的决定一律拒绝', async () => {
    const h = await launched()
    await expect(h.engine.decide({ domain: DOMAIN, runId: 'RUN-0001', gateId: 'gate-plan', decision: 'approve' })).rejects.toThrow('不在等待确认')
    await expect(h.engine.decide({ domain: DOMAIN, runId: 'RUN-0001', gateId: 'discover', decision: 'approve' })).rejects.toThrow('不是闸门')
    await expect(h.engine.decide({ domain: DOMAIN, runId: 'RUN-4040', gateId: 'gate-problem', decision: 'approve' })).rejects.toThrow('没有运行')
    await decide(h, 'gate-problem', 'approve')
    await expect(h.engine.decide({ domain: DOMAIN, runId: 'RUN-0001', gateId: 'gate-problem', decision: 'approve' })).rejects.toThrow('不在等待确认')
  })
})

describe('返修与重试', () => {
  it('自检不过：回到编码返修，超过上限判失败', async () => {
    const back: (ReworkReason | undefined)[] = []
    const h = await launched({
      setup: (h) => {
        void h.on('self-check', () => ok({ passed: false, detail: '1 failed' }))
        // 编码第二次、第三次被叫回来时，任务说明里带上的是自检没过的原因
        h.on('code', (request, world) => {
          back.push(previousFailure(request.run, request.step, request.loop))
          return DEFAULTS.code?.(request, world) ?? ok({})
        })
      },
    })
    await arrive(h, 'gate-problem', 'gate-plan')

    const run = await h.settle()
    expect(run.status).toBe('failed')
    expect(h.calls('code')).toBe(3)
    expect(h.calls('self-check')).toBe(3)
    expect(h.calls('publish')).toBe(0)
    expect(stepOf(run, 'self-check').returns).toBe(3)
    expect(historyOf(run, 'code')).toEqual(['done', 'done', 'done'])
    expect(run.closedReason).toContain('返回「编码」已达 2 次上限')
    expect(eventTypes(h).filter((type) => type === 'step.rework')).toHaveLength(2)
    expect(eventTypes(h).at(-1)).toBe('run.failed')
    expect(back[0]).toBeUndefined()
    expect(back[1]).toEqual({ own: false, kind: 'failed', title: '自检', detail: '确认未通过：1 failed（第 1 次）' })
    expect(back[2]).toEqual(back[1])
  })

  it('验证闸门打回：回到编码，重走自检', async () => {
    const h = await launched()
    await arrive(h, 'gate-problem', 'gate-plan')
    await decide(h, 'gate-verify', 'reject', '手工点了一遍还是能连点')
    const run = await h.settle()
    expect(run.status).toBe('waiting_human')
    expect(h.calls('code')).toBe(2)
    expect(h.calls('self-check')).toBe(2)
    expect(stepOf(run, 'gate-verify').returns).toBe(1)
  })

  it('检查不过又没有返修规则：重试到上限后判失败', async () => {
    const h = await launched({ setup: (h) => void h.on('verify', () => ok({ verdict: 'evidence-insufficient', basis: [] })) })
    const run = (await h.settle())!
    expect(run.status).toBe('failed')
    expect(h.calls('verify')).toBe(3)
    expect(h.calls('investigate')).toBe(1)
    expect(stepOf(run, 'verify').attempts).toBe(3)
    expect(historyOf(run, 'verify')).toEqual(['failed', 'failed', 'failed'])
    expect(detailOf(run, 'verify')).toContain('核查结论：证据不足')
    expect(run.closedReason).toContain('连续 3 次未通过')
    expect(eventTypes(h).filter((type) => type === 'step.retry')).toHaveLength(2)
    expect(stepOf(run, 'gate-problem').status).toBe('skipped')
  })

  it('执行者抛错也算一次失败', async () => {
    const h = await launched({
      setup: (h) =>
        void h.on('discover', () => {
          throw new Error('模型没有响应')
        }),
    })
    const run = (await h.settle())!
    expect(run.status).toBe('failed')
    expect(h.calls('discover')).toBe(3)
    expect(detailOf(run, 'discover')).toContain('模型没有响应')
  })

  it('没有执行者的工序不重试，直接判失败', async () => {
    const h = await launched({ missing: ['investigate'] })
    const run = (await h.settle())!
    expect(run.status).toBe('failed')
    expect(stepOf(run, 'investigate').attempts).toBe(1)
    expect(detailOf(run, 'investigate')).toContain('没有对应的执行者')
    expect(eventTypes(h).at(-1)).toBe('run.failed')
  })
})

describe('系统确认拦得住', () => {
  it('核查判误报：产出有效，本件关闭', async () => {
    const h = await launched({ setup: (h) => void h.on('verify', () => ok({ verdict: 'false-positive', basis: ['连点来自测试账号'] })) })
    const run = (await h.settle())!
    expect(run.status).toBe('closed')
    expect(run.closedReason).toContain('误报')
    expect(stepOf(run, 'verify')).toMatchObject({ status: 'done', confirm: { kind: 'auto', passed: false } })
    expect(historyOf(run, 'verify')).toEqual(['closed'])
    expect(stepOf(run, 'gate-problem').status).toBe('skipped')
    expect(eventTypes(h)).toContain('run.closed')
  })

  it('发现阶段没有值得处理的候选：本件关闭', async () => {
    const empty = await launched({ setup: (h) => void h.on('discover', () => ok({ candidates: [] })) })
    expect((await empty.settle())?.closedReason).toContain('没有找到值得处理的问题')

    const unlikely = await launched({ setup: (h) => void h.on('discover', () => ok({ candidates: [{ id: 'C9', title: '偶发抖动', preliminary: 'unlikely' }] })) })
    const run = (await unlikely.settle())!
    expect(run.status).toBe('closed')
    expect(run.title).toBe('新工件')
  })

  it('只读工序改了工作区：确认不过', async () => {
    const h = await launched({
      setup: (h) =>
        void h.on('discover', (request, world) => {
          world.dirty.set(ROOT, ['specs/手滑.md'])
          return DEFAULTS.discover!(request, world)
        }),
    })
    const run = (await h.settle())!
    expect(run.status).toBe('failed')
    expect(h.calls('discover')).toBe(3)
    expect(stepOf(run, 'discover').changedFiles).toEqual(['specs/手滑.md'])
    // 重试时比的还是头一回到件时的基准：改动的文件还留着，第二次也不能蒙混过关
    expect(historyOf(run, 'discover')).toEqual(['failed', 'failed', 'failed'])
    expect(detailOf(run, 'discover')).toContain('只读工序不得改动工作区')
  })

  it('产出不符合契约：确认不过，每项检查都留痕', async () => {
    const h = await launched({ setup: (h) => void h.on('discover', () => ok({ summary: '没有候选' })) })
    const run = (await h.settle())!
    expect(run.status).toBe('failed')
    expect(detailOf(run, 'discover')).toContain('产出不符合契约 candidates')
    expect(checksOf(run, 'discover').map((check) => check.passed)).toEqual([false, true])
  })

  it('证据门禁：缺证据、或代码定位指不到文件，都不过', async () => {
    const h = await launched({ setup: (h) => void h.on('investigate', () => ok({ ...EVIDENCE_REPORT, log_evidence: [], reasoning: [] })) })
    let run = (await h.settle())!
    expect(run.status).toBe('failed')
    expect(detailOf(run, 'investigate')).toContain('证据不足：缺日志原文、推理过程')

    // 契约没要求"用户影响"时，证据门禁自己兜底
    const files = domainFiles()
    files.set(join(ROOT, 'schemas/evidence-report.json'), JSON.stringify({ type: 'object', properties: { problem: { type: 'string' } }, required: ['problem'] }))
    const loose = await launched({ files, setup: (h) => void h.on('investigate', () => ok({ problem: '连点', reasoning: ['连点出现在重置之后'] })) })
    run = (await loose.settle())!
    expect(detailOf(run, 'investigate')).toContain('证据不足：缺日志原文、代码定位、用户影响')

    const dangling = await launched({ setup: (h) => void h.on('investigate', () => ok({ ...EVIDENCE_REPORT, code_location: { file: 'src/nope.js' } })) })
    run = (await dangling.settle())!
    expect(detailOf(run, 'investigate')).toContain('代码定位指向的文件不存在（src/nope.js）')
  })

  it('证据齐全时放行，放行理由留痕，验收目标值带进上下文', async () => {
    const h = await launched()
    const run = (await h.settle())!
    expect(stepOf(run, 'investigate').status).toBe('done')
    expect(detailOf(run, 'investigate')).toBe('产出符合契约 evidence-report；四项证据齐全，代码定位到 src/list-page.js；只读工序：工作区没有改动')
    expect(run.context.target).toEqual({ metric: 'repeat_click_rate', value: 0.1, how_to_measure: '跑用户行为模拟器' })
  })

  it('核查纪律：带着新增证据判"确认存在"不算数', async () => {
    const h = await launched({ setup: (h) => void h.on('verify', () => ok({ verdict: 'confirmed', basis: [], new_evidence: ['我又查到一条日志'] })) })
    const run = (await h.settle())!
    expect(run.status).toBe('failed')
    expect(detailOf(run, 'verify')).toContain('核查只负责证伪')
  })

  it('派活单漏派或派错人：确认不过', async () => {
    const h = await launched({
      setup: (h) =>
        void h.on('intake', () =>
          ok({
            assignments: [
              { step: 'baseline', expert: 'qa', brief: '留证' },
              { step: 'plan', expert: 'developer', brief: '' },
            ],
          }),
        ),
    })
    await arrive(h, 'gate-problem')
    const run = (await h.settle())!
    expect(run.status).toBe('failed')
    expect(detailOf(run, 'intake')).toContain('没有给工序 code 派活')
    expect(detailOf(run, 'intake')).toContain('工序 plan 派给了 developer，只能派给 planner')
    expect(detailOf(run, 'intake')).toContain('工序 plan 的派活说明是空的')
  })

  it('声明的产出文件不存在：确认不过', async () => {
    const h = await launched({ setup: (h) => void h.on('plan', () => ok({ summary: '方案', files: ['specs/RUN-0001/tasks.md'] })) })
    await arrive(h, 'gate-problem')
    const run = (await h.settle())!
    expect(run.status).toBe('failed')
    expect(detailOf(run, 'plan')).toContain('声明的文件不存在：specs/RUN-0001/tasks.md')
    expect(stepOf(run, 'plan').output?.[1]).toEqual({ label: 'tasks.md', path: 'specs/RUN-0001/tasks.md', exists: false })
  })

  it('指标与留证文件对不上：确认不过', async () => {
    const h = await launched({
      setup: (h) =>
        void h.on('baseline', (_request, world) => {
          world.files.set(join(ROOT, 'specs/RUN-0001/evidence/baseline.json'), JSON.stringify({ repeat_click_rate: 0.47 }))
          return ok({ phase: 'baseline', metric: 'repeat_click_rate', value: 0.2, evidence_file: 'specs/RUN-0001/evidence/baseline.json' })
        }),
    })
    await arrive(h, 'gate-problem')
    const run = (await h.settle())!
    expect(run.status).toBe('failed')
    expect(detailOf(run, 'baseline')).toContain('声称 repeat_click_rate=0.2，留证文件里是 0.47')

    const gone = await launched({ setup: (h) => void h.on('baseline', () => ok({ metric: 'repeat_click_rate', value: 0.2, evidence_file: 'specs/RUN-0001/evidence/baseline.json' })) })
    await arrive(gone, 'gate-problem')
    expect(detailOf((await gone.settle())!, 'baseline')).toContain('留证文件不存在')
  })

  it('指标没达标：数字对得上也不放行', async () => {
    const reports = (verdict: string) =>
      launched({
        setup: (h) =>
          void h.on('baseline', (_request, world) => {
            world.files.set(join(ROOT, 'specs/RUN-0001/evidence/baseline.json'), JSON.stringify({ repeat_click_rate: 0.47 }))
            return ok({ phase: 'baseline', metric: 'repeat_click_rate', value: 0.47, target: 0.1, verdict, evidence_file: 'specs/RUN-0001/evidence/baseline.json' })
          }),
      })
    // 验收方如实判了不达标：不能因为数字对得上就放行
    const honest = await reports('fail')
    await arrive(honest, 'gate-problem')
    const run = (await honest.settle())!
    expect(run.status).toBe('failed')
    expect(detailOf(run, 'baseline')).toContain('确认未通过：指标未达标：repeat_click_rate=0.47，目标是不高于 0.1')

    // 指标没达标却写"通过"：结论与数字矛盾
    const rosy = await reports('pass')
    await arrive(rosy, 'gate-problem')
    expect(detailOf((await rosy.settle())!, 'baseline')).toContain('结论应为 fail，产出写的是 pass')

    // 验收方写下的问题跟着原因一起带走，返修的人看得到
    const noted = await launched({
      setup: (h) =>
        void h.on('baseline', (_request, world) => {
          world.files.set(join(ROOT, 'specs/RUN-0001/evidence/baseline.json'), JSON.stringify({ repeat_click_rate: 0.47 }))
          return ok({ phase: 'baseline', metric: 'repeat_click_rate', value: 0.47, target: 0.1, verdict: 'fail', evidence_file: 'specs/RUN-0001/evidence/baseline.json', issues: ['没有可重置项时按钮仍然可点', '清单第 2 项未过'] })
        }),
    })
    await arrive(noted, 'gate-problem')
    expect(detailOf((await noted.settle())!, 'baseline')).toContain('；验收发现的问题：没有可重置项时按钮仍然可点；清单第 2 项未过')
  })
})

describe('入口', () => {
  it('没开放的入口拒绝上线', async () => {
    const h = await createHarness()
    await expect(h.engine.start({ domain: DOMAIN, loopId: 'hotl-e2e', entry: 'scheduled' })).rejects.toThrow('入口「定时」未开放：这版只有概念入口')
    await expect(h.engine.start({ domain: DOMAIN, loopId: 'hotl-e2e', entry: 'webhook' })).rejects.toThrow('未开放')
    await expect(h.engine.start({ domain: DOMAIN, loopId: 'nope', entry: 'manual' })).rejects.toThrow('没有 loop nope')
    await expect(h.engine.start({ domain: 'other', loopId: 'hotl-e2e', entry: 'manual' })).rejects.toThrow('没有挂载域 other')
    expect(h.store.runs.size).toBe(0)
  })

  it('流水线是单线：已有工件在线上时拒绝再上线', async () => {
    const h = await launched()
    await expect(h.start()).rejects.toThrow('线上已有工件 RUN-0001（重置按钮点了没反应）')
    expect(h.store.runs.size).toBe(1)

    await decide(h, 'gate-problem', 'reject')
    const next = await h.start()
    expect(next).toMatchObject({ id: 'RUN-0002', iteration: 2 })
  })
})

describe('加工过程中发生的事', () => {
  it('实时汇报记成一行字；工序放行后迟到的汇报丢弃', async () => {
    let late: ((text: string) => void) | undefined
    const h = await launched({
      setup: (h) =>
        void h.on('discover', async (request, world) => {
          request.onActivity('正在读埋点事件')
          await Promise.resolve()
          request.onActivity('找到一类连点')
          late = request.onActivity
          return DEFAULTS.discover!(request, world)
        }),
    })
    const run = (await h.settle())!
    expect(h.store.events.filter((event) => event.type === 'step.activity').map((event) => event.detail)).toEqual(['正在读埋点事件', '找到一类连点'])
    expect(eventTypes(h).slice(0, 5)).toEqual(['run.created', 'step.arrived', 'step.started', 'step.activity', 'step.activity'])
    expect(stepOf(run, 'discover')).not.toHaveProperty('activity')

    late?.('迟到的汇报')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(h.store.events.some((event) => event.detail === '迟到的汇报')).toBe(false)
    expect(stepOf((await h.settle())!, 'discover').status).toBe('done')
  })

  it('取消：加工中的工序停下，不会被记成一次失败', async () => {
    const h = await createHarness()
    h.on('discover', (request) => new Promise((resolve) => request.signal.addEventListener('abort', () => resolve({ ok: false, error: 'aborted' }), { once: true })))
    void h.start()
    await h.untilRunning('discover')

    const cancelled = await h.engine.cancel(DOMAIN, 'RUN-0001', '评审人')
    expect(cancelled).toMatchObject({ status: 'cancelled', closedReason: '被评审人取消' })
    const run = (await h.settle())!
    expect(run.status).toBe('cancelled')
    expect(stepOf(run, 'discover')).toMatchObject({ status: 'skipped', error: '被评审人取消' })
    expect(stepOf(run, 'discover').history).toEqual([])
    expect(h.calls('investigate')).toBe(0)
    expect(eventTypes(h).at(-1)).toBe('run.cancelled')
    // 取消后流水线空出来，可以再上线
    expect((await h.start()).id).toBe('RUN-0002')
  })

  it('取消发生在确认阶段：旧状态不会把"已取消"盖成"运行中"', async () => {
    const h = await createHarness()
    const changes = h.world.changes
    let rootCalls = 0
    let release: () => void = () => undefined
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let entered: () => void = () => undefined
    const inConfirm = new Promise<void>((resolve) => {
      entered = resolve
    })
    h.world.changes = async (root: string) => {
      // 第二次看域根目录的改动，是加工结束、进入确认之前
      if (root === ROOT && ++rootCalls === 2) {
        entered()
        await held
      }
      return changes(root)
    }
    void h.start()
    await inConfirm

    await h.engine.cancel(DOMAIN, 'RUN-0001')
    release()
    const run = (await h.settle())!
    expect(run.status).toBe('cancelled')
    expect(stepOf(run, 'discover').status).toBe('skipped')
    expect(h.calls('investigate')).toBe(0)
  })

  it('取消已经结束的工件：原样返回', async () => {
    const h = await launched()
    await decide(h, 'gate-problem', 'reject')
    const run = await h.engine.cancel(DOMAIN, 'RUN-0001')
    expect(run?.status).toBe('closed')
    expect(await h.engine.cancel(DOMAIN, 'RUN-4040')).toBeUndefined()
  })

  it('超时：执行者收手就算一次失败，重试到上限判失败', async () => {
    const loop = LOOP_YAML.replace('executor: discoverer', 'executor: discoverer\n    timeout_minutes: 0.001')
    const h = await launched({
      loop,
      setup: (h) => void h.on('discover', (request) => new Promise((resolve) => request.signal.addEventListener('abort', () => resolve({ ok: false, error: 'aborted' }), { once: true }))),
    })
    const run = (await h.settle())!
    expect(run.status).toBe('failed')
    expect(h.calls('discover')).toBe(3)
    expect(detailOf(run, 'discover')).toContain('超出时间预算（0.001 分钟），已中止')
  })

  it('超时：执行者不收手就不再等它', async () => {
    const loop = LOOP_YAML.replace('executor: discoverer', 'executor: discoverer\n    timeout_minutes: 0.001')
    const h = await launched({ loop, abortGraceMs: 20, setup: (h) => void h.on('discover', () => new Promise(() => undefined)) })
    const run = (await h.settle())!
    expect(run.status).toBe('failed')
    expect(h.calls('discover')).toBe(3)
    expect(detailOf(run, 'discover')).toContain('没有停下来')
  })

  it('宿主重启：被打断的工序回到待跑后接着走，尝试次数不清零', async () => {
    const first = await launched()
    // 闸门在盘上停在「加工中」，整件还显示在运行
    const saved = structuredClone(first.store.runs.get('RUN-0001')!)
    const interrupted = { ...saved, status: 'running' as const, steps: saved.steps.map((step, index) => (index === 3 ? { ...step, status: 'running' as const } : step)) }

    const second = await createHarness()
    second.store.runs.set('RUN-0001', structuredClone(interrupted))
    await second.engine.recoverAll()
    const run = (await second.settle())!
    expect(run.status).toBe('waiting_human')
    expect(stepOf(run, 'gate-problem')).toMatchObject({ status: 'waiting_human', attempts: 2 })
    expect(historyOf(run, 'gate-problem')).toEqual(['cancelled'])
    expect(detailOf(run, 'gate-problem')).toContain('宿主重启')
  })
})

describe('大盘视图', () => {
  it('把 loop 定义压成画线需要的子集', async () => {
    const domain = await loadFixture()
    const view = loopView(domain.loops.get('hotl-e2e')!, domain)
    expect(view.entries).toEqual([
      { id: 'manual', title: '手动', enabled: true },
      { id: 'im', title: 'IM', enabled: true, mention: '交付Agent' },
      { id: 'scheduled', title: '定时', enabled: false, note: '这版只有概念入口' },
      { id: 'webhook', title: 'webhook', enabled: false, note: '这版只有概念入口' },
    ])
    expect(view.lines).toEqual([{ id: 'main', title: '主线' }, { id: 'delivery', title: '交付线', team: '交付Agent' }])
    expect(view.steps.find((step) => step.id === 'intake')).toMatchObject({ stage: 'deliver', line: 'delivery', executorLabel: '交付Agent · 团长' })
    expect(view.steps.find((step) => step.id === 'gate-problem')).toMatchObject({ kind: 'gate', human: '问题成立吗', executorLabel: '人工确认' })
    expect(view.stages.map((stage) => stage.title)).toEqual(['问题发现', '问题核实', '交付'])
  })
})
