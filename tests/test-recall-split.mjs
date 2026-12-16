/**
 * Multi-part questions ("迁移脚本放哪？发布脚本是哪个？"): the reranker scores the whole question
 * against each memory, so the part that dominates the wording wins and the other part's memory
 * falls under the score floor. Each part is also recalled on its own and the results merged.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { splitRecallQuery } from '../lib/engmem.js'
import { formatRecallBlock, mergeRecallResponses, recallQueries } from '../lib/recall.js'
import { resolveConfig } from '../lib/config.js'
import { createMock, mockLog } from './mock-hindsight.mjs'

import { isolateProcessEnv } from './isolated-env.mjs'

const root = mkdtempSync(join(tmpdir(), 'hs-recall-it-'))
process.on('exit', () => rmSync(root, { recursive: true, force: true }))
isolateProcessEnv(root)
const { createRuntime } = await import('../lib/runtime.js')
const { buildSession, createFakeAgent, createFakeCtx } = await import('./harness.mjs')

let pass = 0
const ok = (m) => { pass++; console.log('ok -', m) }
const cfg = (over = {}) => resolveConfig({ recall: over }, { env: {} }).config

// --- splitting --------------------------------------------------------------------------------
assert.deepEqual(splitRecallQuery('迁移脚本放在哪个目录？发布脚本是哪个？'), ['迁移脚本放在哪个目录？', '发布脚本是哪个？'])
assert.deepEqual(splitRecallQuery('数据库迁移脚本的位置和文件名格式，以及发布脚本的名字。'), ['数据库迁移脚本的位置和文件名格式', '发布脚本的名字。'])
assert.deepEqual(splitRecallQuery('日志用什么库，多语言文案放哪里？'), ['日志用什么库', '多语言文案放哪里？'])
assert.deepEqual(splitRecallQuery('Where is the CI config? And what is the unit test command?'), ['Where is the CI config?', 'And what is the unit test command?'])
ok('multi-part questions split on ？/；/。, on 「，以及/另外/还有」 and on commas between questions')
assert.deepEqual(splitRecallQuery('如果用 docker 部署，端口用多少？'), [], 'a condition + one question stays whole')
assert.deepEqual(splitRecallQuery('src/a.ts 里的 fooBar 函数是做什么的？'), [], 'paths and dots do not split')
assert.deepEqual(splitRecallQuery('上次说的方案是什么'), [])
assert.deepEqual(splitRecallQuery('好的。'), [])
assert.deepEqual(splitRecallQuery('A 是什么？好。'), [], 'fragments shorter than 4 weight are dropped')
ok('single questions, conditions, paths and short fragments are not split')
assert.deepEqual(splitRecallQuery('前端端口多少？Redis 键前缀是什么？Docker 基础镜像是什么？日志呢？'), ['前端端口多少？', 'Redis 键前缀是什么？', 'Docker 基础镜像是什么？ 日志呢？'])
assert.equal(splitRecallQuery('a是什么？b是什么？c是什么？d是什么？e是什么？', { max: 4 }).length, 4)
ok('at most max_subqueries parts (default 3); the rest is folded into the last part')

// --- queries sent -----------------------------------------------------------------------------
assert.deepEqual(recallQueries(cfg(), '迁移脚本放在哪个目录？发布脚本是哪个？'), ['迁移脚本放在哪个目录？发布脚本是哪个？', '迁移脚本放在哪个目录？', '发布脚本是哪个？'])
assert.deepEqual(recallQueries(cfg(), '上次说的方案是什么'), ['上次说的方案是什么'])
assert.deepEqual(recallQueries(cfg({ split_query: false }), '迁移脚本放在哪个目录？发布脚本是哪个？'), ['迁移脚本放在哪个目录？发布脚本是哪个？'])
// Answer-format scaffolding is removed before splitting (it is not a part of the question).
assert.equal(recallQueries(cfg(), '迁移脚本放在哪个目录？请返回 JSON。').length, 1)
ok('whole question first, then its parts; recall.split_query=false turns it off; format instructions are not parts')

// --- merging ----------------------------------------------------------------------------------
const mig = { id: 'm', text: '数据库迁移脚本放在 db/migrations/', chunk_id: 'c1', scores: { final: 1.09 } }
const relWeak = { id: 'r', text: '发布脚本是 scripts/release.sh', chunk_id: 'c2', scores: { final: 0.145 } }
const relStrong = { ...relWeak, scores: { final: 0.98 } }
const merged = mergeRecallResponses([
  { results: [mig, relWeak], chunks: { c1: { text: '原文 db/migrations/' } } },
  { results: [{ ...mig, scores: { final: 0.99 } }], chunks: {} },
  { results: [relStrong], chunks: { c2: { text: '原文 scripts/release.sh' } } },
  null
])
assert.deepEqual(merged.results.map((x) => [x.id, x.scores.final]), [['m', 1.09], ['r', 0.98]])
assert.deepEqual(Object.keys(merged.chunks).sort(), ['c1', 'c2'])
assert.deepEqual(mergeRecallResponses([{ results: [mig] }]), { results: [mig] }, 'no chunks key when no response had one')
ok('merge keeps one entry per memory with its best score and unions the source chunks; a failed part (null) is skipped')

// The memory the whole question under-scored (0.145 < floor 0.25) is injected after the merge.
const c = cfg()
const whole = formatRecallBlock([mig, relWeak], c, 'b', { chunks: merged.chunks, query: '数据库迁移脚本的位置和文件名格式，以及发布脚本的名字。' })
assert.ok(whole.includes('db/migrations') && !whole.includes('release.sh'))
const both = formatRecallBlock(merged.results, c, 'b', { chunks: merged.chunks, query: '数据库迁移脚本的位置和文件名格式，以及发布脚本的名字。' })
assert.ok(both.includes('db/migrations') && both.includes('scripts/release.sh'))
ok('both memories of a two-part question are injected')

// --- runtime: one /recall per query, in parallel ----------------------------------------------
const server = createMock().listen(0, '127.0.0.1')
await new Promise((r) => server.once('listening', r))
const { runtime } = createRuntime({
  rawConfig: {
    service: { mode: 'attach', base_url: `http://127.0.0.1:${server.address().port}`, autostart: false },
    retain: { state_dir: join(root, 'state'), async: false },
    recall: { cache_ms: 0 },
    prune: { enabled: false },
    backfill: { enabled: false },
    logging: { console: false }
  }
})
assert.equal(await runtime.boot('test'), true)
runtime.attach(createFakeCtx({ services: {} }))
const agent = createFakeAgent({ session: buildSession({ id: 'split', turns: [{ user: '你好', assistant: '你好' }] }) })
const count = () => mockLog.filter((r) => r.url.endsWith('/recall')).length
let before = count()
await runtime.recallFor(agent, '迁移脚本放在哪个目录？发布脚本是哪个？', 1)
const sent = mockLog.filter((r) => r.url.endsWith('/recall')).slice(before).map((r) => r.body.query.replace(/\s+/g, ''))
assert.deepEqual(sent.sort(), ['发布脚本是哪个？', '迁移脚本放在哪个目录？', '迁移脚本放在哪个目录？发布脚本是哪个？'].sort())
before = count()
await runtime.recallFor(agent, '上次说的方案是什么', 2)
assert.equal(count() - before, 1)
ok('runtime sends the whole question and each part; a single question is one call')
await runtime.shutdown?.()
server.close()
console.log(`${pass} pass`)
