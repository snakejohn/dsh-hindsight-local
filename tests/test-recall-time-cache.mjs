// Exercise the same session across similar prompts, including a local midnight.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildRuntime, buildSession, createFakeAgent, createFakeCtx, createFakeClient } from './harness.mjs'
import { parseTimeWindow } from '../lib/timeparse.js'
import { buildRecallRequest, selectSources } from '../lib/recall.js'

const tz = 'Asia/Shanghai'
const now = new Date('2026-11-01T10:00:00+08:00')
const parse = (q) => parseTimeWindow(q, { now, tz })

test('compact periods and hours in Chinese', () => {
  assert.equal(parse('昨晚七点半').label, '2026-10-31 19:30')
  assert.equal(parse('昨晚7:05').label, '2026-10-31 19:05')
  assert.equal(parse('昨晚十二点半').label, '2026-11-01 00:30')
  assert.equal(parse('昨晚一点'), null, 'do not convert an ambiguous overnight hour to the afternoon')
  assert.equal(parse('昨晚').label, '2026-10-31 18:00-24:00')
  assert.equal(parse('昨早').label, '2026-10-31 05:00-12:00')
  assert.equal(parse('昨天晚上七点').label, '2026-10-31 19:00')
  assert.equal(parse('昨天早上七点').label, '2026-10-31 07:00')
  console.log('PASS Chinese morning and evening times across a month boundary')
})

test('send exact UTC bounds to Hindsight instead of relying on its date parser', () => {
  const request = (q) => buildRecallRequest({ recall: { max_query_chars: 2000 } }, q, { now, tz, window: parse(q) })
  assert.deepEqual(request('昨晚七点').temporal_window, {
    start: '2026-10-31T10:00:00.000Z', end: '2026-10-31T12:00:00.000Z'
  })
  assert.deepEqual(request('昨晚').temporal_window, {
    start: '2026-10-31T10:00:00.000Z', end: '2026-10-31T15:59:59.999Z'
  })
  assert.deepEqual(request('昨天').temporal_window, {
    start: '2026-10-30T16:00:00.000Z', end: '2026-10-31T15:59:59.999Z'
  })
  assert.equal('temporal_window' in request('仓库名字是什么'), false)
  console.log('PASS recall supplies an explicit window only for resolved time expressions')
})

test('next midnight does not belong to yesterday', () => {
  const result = { text: '午夜的记录', mentioned_at: '2026-11-01T00:00:00+08:00' }
  for (const q of ['昨天', '昨天晚上']) {
    const { sources } = selectSources([result], { recall: {} }, { window: parse(q) })
    assert.equal(sources[0].inWindow, false)
  }
  console.log('PASS day and period windows exclude the next midnight')
})

function scenario(t, recall = {}) {
  const results = ['07:00', '19:00'].map((time) => ({
    text: '散步 ' + time, mentioned_at: '2026-10-31T' + time + ':00+08:00', scores: { final: 0.9 }
  }))
  const client = createFakeClient({ results })
  const { runtime } = buildRuntime({ fakeClient: client, rawConfig: { time: { timezone: tz }, recall: { top_n: 1, ...recall } } })
  const ctx = createFakeCtx()
  runtime.attach(ctx)
  runtime.now = () => now
  t.after(() => runtime.shutdown())
  const agent = createFakeAgent({ session: buildSession({ id: 'cache-test' }) })
  let turn = 0
  const ask = async (text) => {
    const messages = [{ role: 'user', content: [{ type: 'text', text }] }]
    const decision = await ctx.waterfall('agent/pre-step', { agent, messages, turn: ++turn }, () => ({ kind: 'enter', messages }))
    assert.equal(decision.messages.length, 2)
    return decision.messages[1].content[0].text
  }
  return { runtime, calls: client.calls.recall, ask }
}

test('inject the hour from the cleaned question, not from a stale memory block', async (t) => {
  const { calls, ask } = scenario(t)
  const block = await ask('<memory-context>昨天早上七点</memory-context>昨晚七点散步了吗？')
  assert.match(calls[0].body.query, /时间：2026-10-31 19:00/)
  assert.match(block, /^\[1\] .*19:00 .*★/m)
  assert.doesNotMatch(block, /07:00/)
  console.log('PASS pre-step uses the actual question and injects the evening record')
})

test('a common 400+ character prefix is not a cache hit', async (t) => {
  const { calls, ask } = scenario(t)
  const prefix = '一段相同的项目背景'.repeat(50)
  assert.match(await ask(prefix + '昨天早上七点散步了吗？'), /^\[1\] .*07:00 .*★/m)
  const evening = prefix + '昨天晚上七点散步了吗？'
  assert.match(await ask(evening), /^\[1\] .*19:00 .*★/m)
  assert.match(await ask(evening), /^\[1\] .*19:00 .*★/m)
  assert.equal(calls.length, 2, 'only identical questions should hit')
  await ask(prefix + '昨天晚上七点吃饭了吗？')
  assert.equal(calls.length, 3, 'different questions at the same hour must not collide')
  console.log('PASS long prompts do not collide; exact repeats are cached')
})

test('relative time is re-resolved when the day changes inside the cache TTL', async (t) => {
  const { runtime, calls, ask } = scenario(t)
  runtime.now = () => new Date('2026-10-31T23:59:59+08:00')
  await ask('昨天晚上七点散步了吗？')
  runtime.now = () => new Date('2026-11-01T00:00:01+08:00')
  await ask('昨天晚上七点散步了吗？')
  assert.equal(calls.length, 2)
  assert.match(calls[1].body.query, /时间：2026-10-31 19:00/)
  console.log('PASS local midnight invalidates a relative-time cache hit')
})

test('a long-lived session retains only a bounded set of recent results', async (t) => {
  const { ask, calls } = scenario(t)
  const prompt = (n) => '不同问题的编号 ' + n
  for (let i = 0; i < 65; i++) await ask(prompt(i))
  await ask(prompt(64))
  assert.equal(calls.length, 65)
  await ask(prompt(0))
  assert.equal(calls.length, 66)
  console.log('PASS bounded cache keeps a recent answer and evicts the oldest')
})

test('format directions do not remove the actual question time', async (t) => {
  const { calls, ask } = scenario(t)
  await ask('请总结昨天的内容，输出为 JSON。我们做了什么？')
  assert.deepEqual(calls[0].body.temporal_window, {
    start: '2026-10-30T16:00:00.000Z', end: '2026-10-31T15:59:59.999Z'
  })
  console.log('PASS answer-format cleanup preserves the requested time')
})

test('ambiguous and out-of-range date expressions leave plain recall available', async (t) => {
  const { calls, ask } = scenario(t)
  for (const q of ['一两天前我们聊过什么？', '999999999999999999999天前聊过什么？']) {
    assert.equal(parse(q), null)
    assert.match(await ask(q), /散步/)
    assert.ok(!('temporal_window' in calls.at(-1).body))
  }
  assert.equal(calls.length, 2)
  console.log('PASS unresolved dates still reach normal recall without throwing')
})

test('two timed subqueries keep separate windows and inject both matching records', async (t) => {
  const { calls, ask } = scenario(t, { top_n: 2 })
  const block = await ask('昨天早上七点去哪了？昨晚七点去哪了？')
  const [whole, morning, evening] = calls.map(({ body }) => body.temporal_window)
  assert.equal(calls.length, 3)
  assert.equal(whole, undefined, 'do not choose one conflicting time for the whole question')
  assert.equal(morning.start, '2026-10-30T22:00:00.000Z')
  assert.equal(evening.start, '2026-10-31T10:00:00.000Z')
  assert.match(block, /^\[1\] .*07:00 .*★/m)
  assert.match(block, /^\[2\] .*19:00 .*★/m)
  console.log('PASS multi-part queries use independent windows and both matching records are injected')
})

test('multi-part cache accounts for each time even if splitting is disabled', async (t) => {
  const { runtime, calls, ask } = scenario(t, { top_n: 2, split_query: false })
  const text = '昨晚七点去哪了？今天早上八点去哪了？'
  await ask(text)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].body.temporal_window, undefined)
  runtime.now = () => new Date('2026-11-02T00:00:01+08:00')
  await ask(text)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].body.temporal_window, undefined)
  console.log('PASS multi-window cache is invalidated across midnight without query splitting')
})
