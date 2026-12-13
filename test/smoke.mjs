// 构建产物上的冒烟测试：把插件入口装进一个真实的 cordis 容器，宿主服务用替身顶。
// 容器用真的，是因为"依赖怎么声明、服务怎么取、生命周期怎么挂"是宿主框架的规矩，手写的替身查不出违反规矩的地方。
//
// 覆盖的是构建产物 lib/index.js 的接线：路由、工具、命令的注册；域加载（建技能目录、注册专家装配）；
// 再用同级目录下 zn-harness-knowledge 的示例域，让一件工件从上线走到完成。
// 专家由宿主替身顶替（按工序交出写好的结果）；系统工序是真的：真的跑测试、真的提交和合并、真的复测。
//
// 不覆盖：浏览器半边（lib/client.js，需要真实 DOM 与插槽宿主），以及真实 DSH 里的子代理和权限。
// 单独克隆本仓库时没有 zn-harness-knowledge，走线那一段跳过；位置可用 ZN_KNOWLEDGE_ROOT 指定。
//
// 运行方式：先 `pnpm build`，再 `node test/smoke.mjs`。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { inspect } from 'node:util'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { parse } from 'yaml'
import { apply, Config, inject, name } from '../lib/index.js'

const BASE = '/api/zn-loop'
const KNOWLEDGE = process.env.ZN_KNOWLEDGE_ROOT ?? resolve(dirname(fileURLToPath(import.meta.url)), '../../zn-harness-knowledge')
const hasKnowledge = existsSync(join(KNOWLEDGE, 'domains', 'list-page', 'domain.json'))

// ---------- 冒烟用的业务项目：极简列表页，带一个"重置按钮不置灰"的真缺陷 ----------

const LIST_PAGE = `// 冒烟测试用的极简列表页：只保留"重置按钮该不该置灰"这一处逻辑。
export const DEFAULT_FILTERS = Object.freeze({ keyword: '', category: 'all', status: 'all' })

export function createListPage({ items, view }) {
  let filters = { ...DEFAULT_FILTERS }
  const hasActive = () => Object.keys(DEFAULT_FILTERS).some((name) => filters[name] !== DEFAULT_FILTERS[name])
  function snapshot() {
    return { filters: { ...filters }, reset: { disabled: false }, items: hasActive() ? [] : items }
  }
  return {
    init() { view.render(snapshot()) },
    setFilter(name, value) { filters = { ...filters, [name]: value }; view.render(snapshot()) },
    reset() { filters = { ...DEFAULT_FILTERS }; view.render(snapshot()) },
    getSnapshot: snapshot,
  }
}
`

const LIST_PAGE_TEST = `import assert from 'node:assert/strict'
import test from 'node:test'
import { DEFAULT_FILTERS, createListPage } from '../src/list-page.js'

function makePage() {
  const view = { last: null, render(snapshot) { this.last = snapshot } }
  const page = createListPage({ items: [], view })
  page.init()
  return { page, view }
}

test('按分类筛选', () => {
  const { page, view } = makePage()
  page.setFilter('category', '支付')
  assert.equal(view.last.filters.category, '支付')
})

test('筛选后重置回到默认', () => {
  const { page, view } = makePage()
  page.setFilter('category', '支付')
  page.reset()
  assert.deepEqual(view.last.filters, DEFAULT_FILTERS)
})
`

const RESET_TEST = `import assert from 'node:assert/strict'
import test from 'node:test'
import { createListPage } from '../src/list-page.js'

function makePage() {
  const view = { last: null, render(snapshot) { this.last = snapshot } }
  const page = createListPage({ items: [], view })
  page.init()
  return { page, view }
}

test('没有生效的筛选时，重置按钮置灰', () => {
  const { view } = makePage()
  assert.equal(view.last.reset.disabled, true)
})

test('有生效的筛选时，重置按钮可点', () => {
  const { page, view } = makePage()
  page.setFilter('category', '支付')
  assert.equal(view.last.reset.disabled, false)
})
`

const SIMULATOR = `// 冒烟测试用的极简用户行为模拟器：60 个会话，脚本用户直接操作真实的列表页逻辑。
// 每 4 个会话里有 1 个"习惯性重置"的用户：按钮不置灰就连点 4 次（点满 3 次算连点）；
// 每 2 个会话里有 1 个筛选后点一次重置。所以指标跟着代码走：修之前有连点，修之后没有。
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createListPage } from '../src/list-page.js'

const args = process.argv.slice(2)
const out = args[args.indexOf('--out') + 1] || 'out'
const base = Date.parse('2026-12-01T09:00:00+08:00')
const events = []
const track = (session, action, extra = {}) => events.push({ ts: base + events.length * 1000, session, page: 'list', action, ...extra })

let clicksTotal = 0
let resetSessions = 0
let repeatSessions = 0
for (let index = 1; index <= 60; index += 1) {
  const session = 's-' + index
  const view = { last: null, render(snapshot) { this.last = snapshot } }
  const page = createListPage({ items: [], view })
  page.init()
  track(session, 'page.view')
  let clicks = 0
  if (index % 4 === 0) {
    while (clicks < 4 && !view.last.reset.disabled) {
      page.reset()
      clicks += 1
      track(session, 'reset.click', { hadFilters: false })
    }
  } else if (index % 2 === 1) {
    page.setFilter('category', '支付')
    track(session, 'filter.apply', { name: 'category', value: '支付' })
    page.reset()
    clicks = 1
    track(session, 'reset.click', { hadFilters: true })
  }
  track(session, 'page.leave')
  if (clicks > 0) resetSessions += 1
  if (clicks >= 3) repeatSessions += 1
  clicksTotal += clicks
}

mkdirSync(out, { recursive: true })
writeFileSync(join(out, 'events.jsonl'), events.map((event) => JSON.stringify(event)).join('\\n') + '\\n')
writeFileSync(
  join(out, 'metrics.json'),
  JSON.stringify(
    {
      sessions: 60,
      resetSessions,
      repeatSessions,
      repeatClickRate: resetSessions === 0 ? 0 : Number((repeatSessions / resetSessions).toFixed(4)),
      avgClicksPerResetSession: resetSessions === 0 ? 0 : Number((clicksTotal / resetSessions).toFixed(2)),
    },
    null,
    2,
  ) + '\\n',
)
`

function makeProject(dir) {
  const write = (file, text) => {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), text)
  }
  write('package.json', '{\n  "name": "list-page-demo",\n  "private": true,\n  "type": "module",\n  "scripts": { "test": "node --test", "simulate": "node tools/simulate.js" }\n}\n')
  write('src/list-page.js', LIST_PAGE)
  write('test/list-page.test.js', LIST_PAGE_TEST)
  write('tools/simulate.js', SIMULATOR)
  // 这个临时仓库不认全局的签名和钩子设置，冒烟结果只取决于插件自己的 git 命令
  mkdirSync(join(dir, '.git', 'no-hooks'), { recursive: true })
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' }).toString()
  git('init', '-q', '-b', 'main')
  git('config', 'commit.gpgsign', 'false')
  git('config', 'core.hooksPath', join(dir, '.git', 'no-hooks'))
  git('add', '-A')
  git('-c', 'user.name=冒烟测试', '-c', 'user.email=smoke@zn.local', 'commit', '-q', '-m', 'init')
  return { git }
}

// ---------- 假宿主 ----------

const workspace = hasKnowledge ? mkdtempSync(join(tmpdir(), 'zn-loop-smoke-')) : undefined
const domainDir = workspace === undefined ? undefined : join(workspace, 'knowledge', 'domains', 'list-page')
const projectDir = domainDir === undefined ? undefined : join(domainDir, 'projects', 'list-page-demo')

// 示例域拷一份出来用：走线会往域目录里写东西，不能动知识库仓库本身。
// projects/ 不拷：业务项目由下面的 makeProject 从零造一个极简版，
// 知识库里要是已经挂了真演示项目（setup-demo.sh 拉的），它的测试夹具会和极简版打架。
if (workspace !== undefined) {
  const projectsDir = join(KNOWLEDGE, 'domains', 'list-page', 'projects')
  cpSync(join(KNOWLEDGE, 'l0'), join(workspace, 'knowledge', 'l0'), { recursive: true })
  cpSync(join(KNOWLEDGE, 'domains', 'list-page'), domainDir, {
    recursive: true,
    filter: (source) => source !== projectsDir && !source.startsWith(projectsDir + '/'),
  })
}
const project = projectDir === undefined ? undefined : makeProject(projectDir)

const tools = []
const commands = []
const routes = []
const presets = []
const roots = []
const activations = []

/** 宿主替身：专家按工序交出写好的结果。专家要落盘、要跑命令的，在这里真的做。 */
const EXPERTS = {
  异常清单到候选问题: () => ({
    candidates: [
      {
        id: 'C1',
        title: '列表页重置按钮连点占比偏高',
        source_anomaly: 'A-1202-01',
        preliminary: 'likely',
        evidence: '单会话连点占比 0.4667，超过阈值 0.20',
        reason: '幅度是阈值的两倍多，样本 45 个会话，连续 5 天',
      },
    ],
    skipped: ['A-1202-02：访问量随工单量同步下降', 'A-1202-03：抖动已恢复，与用户操作无关', 'A-1202-04：内部测试账号的单次操作'],
  }),

  排查出证据链: ({ cwd }) => {
    const lines = readFileSync(join(cwd, 'logs', 'app.log'), 'utf8').split('\n').filter((line) => line.includes('[s-002]'))
    return {
      summary: '没有生效的筛选时重置按钮仍然可点，页面毫无变化，用户以为没点上就接着点',
      log_evidence: lines.slice(0, 2).map((line) => ({ source: 'logs/app.log', excerpt: line, note: '同一会话每隔一秒点一次重置' })),
      code_location: { file: 'projects/list-page-demo/src/list-page.js', symbol: 'snapshot' },
      reasoning: [
        '埋点里 s-002 连续 4 次 reset.click，间隔一秒',
        '日志里对应 4 行 reset invoked hadFilters=false',
        '读 snapshot()：reset.disabled 写死为 false',
        '排除了网络和报错：同期没有错误日志',
      ],
      user_impact: { description: '点了重置没有任何反馈，用户会连点', scope: '点过重置的会话里约三分之一' },
      acceptance: { metric: 'repeatClickRate', target: 0.2, how_to_measure: 'npm run simulate -- --seed 42 --sessions 60 --out <留证目录>' },
      open_questions: [],
    }
  },

  核查三态: () => ({
    verdict: 'confirmed',
    checked: [
      { item: '日志原文', result: '在 logs/app.log 里原样找到了 4 行' },
      { item: '代码定位', result: 'snapshot() 就是产生 reset.disabled 的地方' },
      { item: '推理过程', result: '没有跳跃' },
      { item: '用户影响', result: '样本 45 个会话，撑得起结论' },
    ],
    new_evidence: [],
    reason: '逐项都没找到能推翻它的证据',
  }),

  接单出派活单: ({ prompt }) => {
    // 待派的工序从任务说明里读：名册和工序清单是团长派活的依据
    const section = prompt.split('## 需要派活的工序\n')[1]?.split('\n\n')[0] ?? ''
    const who = { plan: 'planner', checklist: 'qa', baseline: 'qa', code: 'developer', acceptance: 'qa' }
    return {
      summary: '重置按钮在没有生效筛选时置灰，用连点占比验收',
      assignments: [...section.matchAll(/^- (.+)（([a-z0-9-]+)）/gm)].map(([, title, id]) => ({
        step: id,
        expert: who[id] ?? 'qa',
        brief: `${title}：按钮没有生效筛选时置灰，验收指标 repeatClickRate 不高于 0.2`,
        done_when: `${title}做完，产出文件都在`,
      })),
    }
  },

  方案与任务: ({ runId, cwd }) => {
    const spec = `specs/${runId}`
    mkdirSync(join(cwd, spec), { recursive: true })
    const write = (file, text) => writeFileSync(join(cwd, spec, file), text)
    write('spec.md', '# 没有生效筛选时把重置按钮置灰\n\n## 背景\n\n用户点了重置，页面毫无变化，于是连点。根因：reset.disabled 写死为 false。\n\n## 目标\n\n没有生效的筛选时，重置按钮置灰。\n\n## 非目标\n\n不改筛选逻辑。\n\n## 方案\n\nreset.disabled 取"是否有生效的筛选"的反值。\n\n## 验收标准\n\nrepeatClickRate 不高于 0.2，用模拟器以种子 42、60 个会话量。\n\n## 风险与回滚\n\n影响面只有这一个按钮；回滚就是还原这一处。\n')
    write('tasks.md', '# 任务清单\n\n- [ ] 改 `src/list-page.js`：reset.disabled 跟随是否有生效的筛选；补两条测试\n')
    return {
      summary: '没有生效筛选时把重置按钮置灰',
      files: [`${spec}/spec.md`, `${spec}/tasks.md`],
      decisions: [{ what: '只改按钮的 disabled', why: '根因就在这一处，改动面最小' }],
      risks: ['置灰后习惯性点重置的用户点不了，但那一下本来就没有效果'],
      open_questions: [],
    }
  },

  验收清单草稿: ({ runId, cwd }) => {
    mkdirSync(join(cwd, `specs/${runId}`), { recursive: true })
    writeFileSync(join(cwd, `specs/${runId}`, 'checklist.md'), '# 验收清单\n\n- K1 全量测试通过（跑命令）\n- K2 repeatClickRate 不高于 0.2（跑命令）\n- K3 置灰后按钮样式正常（人来判断）\n')
    return {
      summary: '三条检查项：测试、指标、样式',
      files: [`specs/${runId}/checklist.md`],
      items: [
        { id: 'K1', title: '全量测试通过', how: 'npm test', kind: 'command' },
        { id: 'K2', title: 'repeatClickRate 不高于 0.2', how: 'npm run simulate -- --seed 42 --sessions 60 --out <留证目录>', kind: 'command' },
        { id: 'K3', title: '置灰后按钮样式正常', how: '打开页面看一眼', kind: 'manual' },
      ],
    }
  },

  改前留证: (job) => measure(job, 'baseline'),

  编码: ({ cwd }) => {
    const file = join(projectDir, 'src', 'list-page.js')
    const before = readFileSync(file, 'utf8')
    assert.ok(before.includes('reset: { disabled: false }'), '极简列表页里应该有那处缺陷')
    writeFileSync(file, before.replace('reset: { disabled: false }', 'reset: { disabled: !hasActive() }'))
    mkdirSync(join(projectDir, 'test'), { recursive: true })
    writeFileSync(join(projectDir, 'test', 'reset.test.js'), RESET_TEST)
    return {
      summary: '没有生效的筛选时把重置按钮置灰，补了两条测试',
      files: ['projects/list-page-demo/src/list-page.js', 'projects/list-page-demo/test/reset.test.js'],
      tests_added: ['没有生效的筛选时，重置按钮置灰', '有生效的筛选时，重置按钮可点'],
      test_command: 'npm test',
      not_done: [],
    }
  },

  改后验收: (job) => {
    const { method: _method, ...report } = measure(job, 'after-code')
    return {
      ...report,
      verdict: report.value <= report.target ? 'pass' : 'fail',
      checklist: [
        { id: 'K1', title: '全量测试通过', passed: true },
        { id: 'K2', title: 'repeatClickRate 不高于 0.2', passed: report.value <= report.target },
      ],
      issues: [],
    }
  },

  沉淀收口: ({ runId, cwd }) => {
    const patch = (file, change) => writeFileSync(join(cwd, file), change(readFileSync(join(cwd, file), 'utf8')))
    mkdirSync(join(cwd, 'knowledge', 'cases'), { recursive: true })
    writeFileSync(
      join(cwd, 'knowledge', 'cases', `${runId}.md`),
      `---\n摘要: 重置按钮在没有生效筛选时不置灰，用户以为没点上就连点。改成按"是否有生效的筛选"置灰，连点占比降到 0。\n来源: chat\n日期: 2026-12\n---\n\n# ${runId}：重置按钮连点\n\n## 问题\n\n## 根因\n\n## 改动\n\n## 验证\n\n## 经验\n`,
    )
    patch('knowledge/INDEX.md', (text) => `${text.trimEnd()}\n| cases/${runId}.md | 交付沉淀：重置按钮在没有生效筛选时置灰 | 2026-12-13 |\n`)
    return {
      summary: '重置按钮置灰，连点占比 0.3333 → 0',
      files: [`knowledge/cases/${runId}.md`, 'knowledge/INDEX.md'],
      lessons: ['按钮点了没效果时要给反馈：置灰，或者给提示'],
    }
  },
}

/** 跑模拟器留证，读回指标。 */
function measure({ runId }, phase) {
  const out = join(domainDir, 'specs', runId, 'evidence', phase)
  execFileSync('npm', ['run', 'simulate', '--', '--seed', '42', '--sessions', '60', '--out', out], { cwd: projectDir, stdio: 'pipe' })
  const metrics = JSON.parse(readFileSync(join(out, 'metrics.json'), 'utf8'))
  return { phase, metric: 'repeatClickRate', value: metrics.repeatClickRate, target: 0.2, evidence_file: `specs/${runId}/evidence/${phase}/metrics.json`, method: 'npm run simulate -- --seed 42 --sessions 60 --out <留证目录>' }
}

const root = new Context()

// 宿主服务的替身
const services = {
  agents: {
    async create({ sessionId, meta, agentOptions }) {
      roots.push({ cwd: meta.cwd, agentOptions })
      return { agent: { id: String(sessionId), cwd: meta.cwd }, dispose: async () => {} }
    },
  },
  // 宿主自己新建会话时用的默认模型。插件没有把它写进 inject（可选服务），要用 ctx.get 才取得到。
  agentDefaultModel: { currentSelection: () => ({ provider: 'smoke-provider', model: 'smoke-model' }) },
  agentPresets: {
    async register(definition) {
      // 照宿主的行为：同一个 id 注册两次会抛错
      if (presets.some((preset) => preset.id === definition.id)) throw new Error(`Duplicate agent preset: ${definition.id}`)
      presets.push(definition)
      return async () => undefined
    },
    async list() {
      return presets.map((preset) => ({ id: preset.id }))
    },
  },
  subagents: {
    async startActivation(spec) {
      const title = spec.label.split(' · ')[1]
      const expert = EXPERTS[title]
      // 先记下再交活：交活时发的事件要能被监听到
      // 照宿主的做法：任务说明是内容块数组，文本在第一块里
      const prompt = spec.prompt.map((block) => (block.type === 'text' ? block.text : '')).join('\n')
      const job = {
        cwd: spec.cwd,
        prompt,
        runId: /运行号（也是这张单的单号）：(\S+)/.exec(prompt)?.[1],
        emit: (event) => root.emit('session/event', { id: spec.childId }, event),
      }
      job.emit({ type: 'step/start', data: { step: 1 } })
      job.emit({ type: 'tool/call', data: { name: 'Read', arguments: JSON.stringify({ path: 'knowledge/INDEX.md' }) } })
      const structured = expert === undefined ? undefined : await expert(job)
      job.emit({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '做完了' }] } } })
      activations.push({ title, presetId: spec.agentPreset, cwd: spec.cwd, prompt, parent: spec.parent, delivery: spec.delivery, schema: spec.outputSchema })
      return {
        childId: String(spec.childId),
        dispose: async () => undefined,
        result: Promise.resolve({
          output: [{ type: 'text', text: expert === undefined ? `冒烟测试里没有「${title}」这道工序的专家替身` : '做完了' }],
          structured,
          stopReason: expert === undefined ? 'error' : 'completed',
        }),
      }
    },
  },
  webServer: {
    register(route) {
      routes.push(route)
      return () => undefined
    },
  },
  workingDirectory: { get: () => domainDir },
  sessions: { get: (id) => ({ id }) },
  tools: {
    register(definition) {
      tools.push(definition)
      return () => undefined
    },
  },
  // 可选服务：本插件用它挂 /loop 命令。
  commands: {
    register(definition) {
      commands.push(definition)
      return () => undefined
    },
  },
}
for (const [service, value] of Object.entries(services)) root.provide(service, value)

// 配置值以 Volatile 引用的形式出现：{ get(): value }
const config = {
  domainRoots: { get: () => (domainDir === undefined ? [] : [domainDir]) },
  defaultDomain: { get: () => 'list-page' },
  subagentProvider: { get: () => 'smoke' },
  modelProvider: { get: () => '' },
  model: { get: () => '' },
  stepTimeoutMinutes: { get: () => 5 },
  resumeOnStartup: { get: () => false },
  logEvents: { get: () => false },
}

try {
  // 照宿主装载插件的做法：声明了 inject，等服务齐了才运行 apply。装不起来就卡住，所以限时。
  const mounted = root.plugin({ inject, apply }, config)
  await Promise.race([mounted, new Promise((_, reject) => setTimeout(() => reject(new Error('插件没有装起来：声明的宿主服务没凑齐')), 5_000).unref())])
  // /loop 命令是经可选组合挂上去的，比路由晚一步
  for (let wait = 0; commands.length === 0 && wait < 400; wait += 1) await new Promise((done) => setTimeout(done, 5))

  // ---------- 注册 ----------
  assert.equal(name, 'dsh-plugin-zn-agent-loop-system')
  // 配置补丁是装进 DSH 时真正生效的那份：键要和插件认的配置项一一对应，值都要过得了校验
  const bundled = parse(readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8'))[0].insert.find((item) => item.id === name)
  assert.deepEqual(Object.keys(bundled.config).sort(), Object.keys(Config.dict).sort())
  assert.doesNotThrow(() => Config(bundled.config))
  assert.deepEqual(inject, ['tools', 'subagents', 'agents', 'agentPresets', 'webServer', 'workingDirectory', 'sessions'])
  assert.deepEqual(
    routes.map((route) => route.path).sort(),
    ['stream', 'cancel', 'decide', 'file', 'reload', 'resume', 'start', 'state'].map((path) => `${BASE}/${path}`).sort(),
  )
  assert.ok(routes.every((route) => route.kind === 'exact'), '路由按精确路径注册')
  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    ['loop_decide', 'loop_start', 'loop_status'],
  )
  assert.equal(commands.length, 1, '/loop 命令应已注册')
  assert.equal(commands[0].name, 'loop')

  /** 直接调一条路由，带上大盘用的防误触头。 */
  function call(path, body, { guard = true } = {}) {
    const route = routes.find((item) => item.path === path)
    assert.ok(route, `没有路由 ${path}`)
    const payload = JSON.stringify(body)
    const req = { url: path, method: 'POST', headers: guard ? { 'x-zn-loop': '1' } : {}, async *[Symbol.asyncIterator]() { yield payload } }
    return new Promise((resolveCall, reject) => {
      let status
      const chunks = []
      const res = {
        writeHead(code) { status = code },
        write(chunk) { chunks.push(chunk); return true },
        end(chunk) {
          if (chunk !== undefined) chunks.push(chunk)
          const text = chunks.join('')
          resolveCall({ status, text, body: text === '' ? undefined : JSON.parse(text) })
        },
      }
      // 入口注册的 handler 不返回 Promise：出错了它会自己回 500
      Promise.resolve().then(() => route.handler(req, res)).catch(reject)
    })
  }

  const state = async (extra = {}) => (await call(`${BASE}/state`, { domain: 'list-page', ...extra })).body.state

  // 等域加载完（插件启动后异步加载）
  let snapshot
  for (let wait = 0; ; wait += 1) {
    snapshot = await state()
    if (snapshot.domains.length > 0 || wait > 200) break
    await new Promise((done) => setTimeout(done, 25))
  }
  assert.deepEqual(snapshot.problems, [], '域加载不应有诊断')
  assert.equal(snapshot.runs.length, 0)

  if (domainDir === undefined) {
    assert.deepEqual(snapshot.domains, [])
    assert.equal(snapshot.loop, null)
    console.log(`smoke ok（没找到 zn-harness-knowledge，只验了注册；设 ZN_KNOWLEDGE_ROOT 可以走完整条线）`)
  } else {
    assert.deepEqual(snapshot.domains.map((item) => [item.name, item.loops[0].id]), [['list-page', 'hotl-e2e']])
    assert.equal(snapshot.loop.steps.length, 18)
    // 域加载时给每位专家建了技能目录、注册了装配；没有装不起来的
    assert.deepEqual(
      presets.map((preset) => preset.id).sort(),
      ['developer', 'discoverer', 'investigator', 'planner', 'qa', 'team-delivery', 'verifier'].map((id) => `zn-loop-list-page-${id}`).sort(),
    )
    for (const preset of presets) {
      assert.ok(existsSync(join(domainDir, '.loop', 'skills', preset.id.slice('zn-loop-list-page-'.length))), `${preset.id} 应有自己的技能目录`)
      // 宿主装装配时，文件搜索那一行的抽样开关是必填的，漏了这位专家就起不来
      assert.deepEqual(preset.plugins.find((row) => row.name === '@deepseek-ai/dsh-tool-fs-search').config, { sampleOverCapGlobResults: false })
      // 只读专家的装配里没有写文件和跑命令的工具
      const readonly = ['discoverer', 'investigator', 'verifier'].some((id) => preset.id === `zn-loop-list-page-${id}`)
      const names = preset.plugins.map((row) => row.name)
      assert.equal(names.includes('@deepseek-ai/dsh-tool-bash'), !readonly, `${preset.id} 的命令行工具`)
      if (names.includes('@deepseek-ai/dsh-tool-fs')) assert.equal(preset.plugins.find((row) => row.name === '@deepseek-ai/dsh-tool-fs').config.write, !readonly)
    }
    assert.equal(roots.length, 0, '还没有工序开工时不该建根会话')

    /** 等这件工件停在指定的闸门上；中途下线或失败就直接报出来。 */
    async function waitGate(runId, gateId) {
      for (let wait = 0; wait < 600; wait += 1) {
        const run = (await state()).runs.find((item) => item.id === runId)
        assert.ok(run, `状态里没有 ${runId}`)
        if (run.steps.find((step) => step.id === gateId)?.status === 'waiting_human') return run
        if (!['running', 'waiting_human'].includes(run.status)) {
          const stuck = run.steps.filter((step) => !['pending', 'done'].includes(step.status)).map((step) => `${step.id}（${step.status}）${step.error ?? ''}`)
          throw new Error(`${runId} 在到「${gateId}」之前就结束了：${run.status} ${run.closedReason ?? ''}\n${stuck.join('\n')}\n${inspect(run, { depth: 5 })}`)
        }
        await new Promise((done) => setTimeout(done, 50))
      }
      throw new Error(`等不到 ${runId} 停在「${gateId}」\n${inspect(await state(), { depth: 5 })}`)
    }

    const runOf = async (runId) => (await state()).runs.find((item) => item.id === runId)
    const stepOf = (run, id) => run.steps.find((step) => step.id === id)
    const approve = (runId, gateId) => call(`${BASE}/decide`, { domain: 'list-page', runId, gateId, decision: 'approve', by: '冒烟测试' })

    // ---------- 第一件：从手动入口走完整条线 ----------
    const started = await call(`${BASE}/start`, { domain: 'list-page', entry: 'manual' })
    assert.equal(started.status, 200)
    assert.equal(started.body.run.id, 'RUN-0001')
    assert.equal(started.body.run.status, 'running')
    // 上线时点错了入口
    assert.equal((await call(`${BASE}/start`, { domain: 'list-page', entry: 'scheduled' })).status, 400)

    let run = await waitGate('RUN-0001', 'gate-problem')
    assert.equal(run.title, '列表页重置按钮连点占比偏高', '标题来自问题发现的候选')
    assert.deepEqual(run.context.target, { metric: 'repeatClickRate', value: 0.2, how_to_measure: 'npm run simulate -- --seed 42 --sessions 60 --out <留证目录>' })
    assert.equal(stepOf(run, 'discover').executorLabel, '问题发现')

    assert.equal((await call(`${BASE}/decide`, { domain: 'list-page', runId: 'RUN-0001', gateId: 'gate-plan', decision: 'approve' })).status, 400, '不在等的闸门不能批')

    assert.equal((await approve('RUN-0001', 'gate-problem')).status, 200)
    run = await waitGate('RUN-0001', 'gate-plan')
    const expectWho = { plan: 'planner', checklist: 'qa', baseline: 'qa', code: 'developer', acceptance: 'qa' }
    assert.deepEqual(Object.keys(run.context.assignments).sort(), Object.keys(expectWho).sort(), '派活单应覆盖每一道子专家工序')
    for (const [id, who] of Object.entries(expectWho)) {
      assert.equal(run.context.assignments[id].expert, who)
      assert.ok(run.context.assignments[id].brief !== '' && run.context.assignments[id].done_when !== '', `工序 ${id} 的派活说明不应为空`)
    }
    for (const id of ['spec.md', 'tasks.md', 'checklist.md']) assert.ok(existsSync(join(domainDir, 'specs', 'RUN-0001', id)), `${id} 应已落盘`)

    assert.equal((await approve('RUN-0001', 'gate-plan')).status, 200)
    run = await waitGate('RUN-0001', 'gate-verify')
    assert.ok(existsSync(join(domainDir, 'specs', 'RUN-0001', 'work-item.json')), '系统工序应已建单')
    assert.match(readFileSync(join(domainDir, 'specs', 'INDEX.md'), 'utf8'), /\| RUN-0001 \| .+ \| 已发布 \|/)
    assert.deepEqual(
      stepOf(run, 'self-check').confirm.checks.map((check) => [check.check, check.passed]),
      [['output-schema', true], ['tests-pass', true]],
      '自检是真的在业务项目里跑了 npm test',
    )
    assert.equal(stepOf(run, 'baseline').output[0].label, 'baseline.json')
    assert.equal(JSON.parse(readFileSync(join(domainDir, 'specs', 'RUN-0001', 'evidence', 'baseline', 'metrics.json'), 'utf8')).repeatClickRate, 0.3333, '改前有连点')
    assert.equal(JSON.parse(readFileSync(join(domainDir, 'specs', 'RUN-0001', 'evidence', 'after-code', 'metrics.json'), 'utf8')).repeatClickRate, 0, '改后没有连点')
    assert.equal(project.git('rev-parse', '--abbrev-ref', 'HEAD').trim(), 'fix/run-0001', '发版后在修复分支上')
    assert.deepEqual(
      JSON.parse(readFileSync(join(domainDir, 'specs', 'RUN-0001', 'release.json'), 'utf8')).changed,
      ['src/list-page.js', 'test/reset.test.js'],
    )

    // 读文件：域里的产出能打开，越界的不行
    const file = await call(`${BASE}/file`, { domain: 'list-page', path: 'specs/RUN-0001/spec.md' })
    assert.equal(file.status, 200)
    assert.match(file.body.file.text, /重置按钮置灰/)
    assert.equal((await call(`${BASE}/file`, { domain: 'list-page', path: '../outside.md' })).status, 404)

    assert.equal((await approve('RUN-0001', 'gate-verify')).status, 200)
    for (let wait = 0; wait < 400 && !['done', 'failed', 'cancelled'].includes((await runOf('RUN-0001')).status); wait += 1) {
      await new Promise((done) => setTimeout(done, 50))
    }
    run = await runOf('RUN-0001')
    assert.equal(run.status, 'done', run.closedReason)
    assert.equal(run.steps.filter((step) => step.status === 'done').length, 18)
    assert.equal(project.git('rev-parse', '--abbrev-ref', 'HEAD').trim(), 'main', '发布后回到主干')
    assert.match(project.git('log', '--merges', '--oneline').toString(), /RUN-0001/, '主干上应有一次合并')
    assert.equal(project.git('status', '--porcelain').trim(), '', '业务项目的工作区应已干净')
    for (const id of ['publish.json', 'evidence/after-publish/metrics.json']) assert.ok(existsSync(join(domainDir, 'specs', 'RUN-0001', id)), `${id} 应已落盘`)
    assert.equal(JSON.parse(readFileSync(join(domainDir, 'specs', 'RUN-0001', 'evidence', 'after-publish', 'metrics.json'), 'utf8')).repeatClickRate, 0)
    assert.match(readFileSync(join(domainDir, 'specs', 'INDEX.md'), 'utf8'), /\| RUN-0001 \| .+ \| 已交付 \|/)
    assert.ok(existsSync(join(domainDir, 'knowledge', 'cases', 'RUN-0001.md')), '交付沉淀应已写回')
    assert.match(readFileSync(join(domainDir, 'knowledge', 'INDEX.md'), 'utf8'), /cases\/RUN-0001\.md/)
    assert.equal(stepOf(run, 'settle').confirm.checks.at(-1).check, 'check-script')

    // 专家都是带装配、带契约拉起来的，结果只交回给调用方
    assert.deepEqual(
      activations.map((item) => item.title),
      ['异常清单到候选问题', '排查出证据链', '核查三态', '接单出派活单', '方案与任务', '验收清单草稿', '改前留证', '编码', '改后验收', '沉淀收口'],
    )
    assert.equal(new Set(activations.map((item) => item.parent.id)).size, 1, '同一个域的专家共用一个父级')
    // 根会话是带着 DSH 的默认模型建的：子代理的模型是从它身上解析出来的
    assert.deepEqual(
      roots.map((item) => item.agentOptions),
      [{ provider: 'smoke-provider', model: 'smoke-model' }],
    )
    for (const item of activations) {
      assert.equal(item.cwd, domainDir)
      assert.equal(item.delivery, 'caller')
      assert.ok(item.schema.type === 'object', '结构化输出的契约随任务一起交给宿主')
    }
    // 团长的任务说明里带着团队名册和待派的工序；别的专家没有
    for (const line of ['## 你的团队', '- 需求设计（planner）：', '- 需求开发（developer）：', '- 验收（qa）：', '## 需要派活的工序']) {
      assert.ok(activations[3].prompt.includes(line), `团长的任务说明应有：${line}`)
    }
    for (const item of activations.filter((item) => item.title !== '接单出派活单')) assert.equal(item.prompt.includes('## 需要派活的工序'), false)
    assert.match(readFileSync(join(domainDir, '.loop', 'runs', 'RUN-0001', 'investigate.transcript.md'), 'utf8'), /调用 Read：.*knowledge\/INDEX\.md/)

    // ---------- 第二件：会话里的入口。工具上线，命令打回 ----------
    const session = { agent: { session: 'session-1' } }
    const status = await tools.find((tool) => tool.name === 'loop_status').execute({}, session)
    assert.match(status.summary, /RUN-0001「列表页重置按钮连点占比偏高」· 已完成（入口：manual）/)
    const launched = await tools.find((tool) => tool.name === 'loop_start').execute({ title: '再看一遍' }, session)
    assert.equal(launched.runId, 'RUN-0002')
    assert.match(launched.summary, /等人确认——问题成立吗/)
    run = await runOf('RUN-0002')
    assert.equal(run.entry, 'im')
    assert.equal(run.entryBy, '会话')
    assert.equal(run.status, 'waiting_human')

    const usage = await commands[0].handler({ rawInput: 'nope', ...session })
    assert.equal(usage.kind, 'error')
    assert.match(usage.text, /用法：/)
    const rejected = await commands[0].handler({ rawInput: 'reject 这个问题不成立', ...session })
    assert.equal(rejected.kind, 'success')
    run = await runOf('RUN-0002')
    assert.equal(run.status, 'closed')
    assert.match(run.closedReason, /本件下线：这个问题不成立/)
    assert.equal(stepOf(run, 'gate-problem').confirm.by, '命令')

    // ---------- 第三件：工具批闸门，再取消 ----------
    const third = await tools.find((tool) => tool.name === 'loop_start').execute({ title: '第三件' }, session)
    assert.equal(third.runId, 'RUN-0003')
    const decided = await tools.find((tool) => tool.name === 'loop_decide').execute({ decision: 'approve', comment: '日志看了，成立' }, session)
    assert.match(decided.summary, /已放行 4 \/ 18 道工序/)
    const cancelled = await call(`${BASE}/cancel`, { domain: 'list-page', runId: 'RUN-0003', by: '冒烟测试' })
    assert.equal(cancelled.status, 200)
    assert.equal((await runOf('RUN-0003')).status, 'cancelled')

    assert.equal((await call(`${BASE}/state`, {}, { guard: false })).status, 403, '没有防误触头的请求应被拒')

    // 重新加载域：装配重复注册不算错
    const reloaded = await call(`${BASE}/reload`, { domain: 'list-page' })
    assert.equal(reloaded.status, 200)
    assert.deepEqual(reloaded.body.state.problems, [])
    assert.equal(reloaded.body.state.runs.length, 3)

    console.log('smoke ok（注册、域加载、一条完整走线、会话入口、取消、重新加载）')
  }
} finally {
  if (workspace !== undefined) rmSync(workspace, { recursive: true, force: true })
}
