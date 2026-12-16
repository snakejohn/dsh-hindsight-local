import { promisify } from 'node:util'
import { execFile } from 'node:child_process'
import http from 'node:http'
import assert from 'node:assert/strict'
import { resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createMock, mockLog } from './mock-hindsight.mjs'

// Optional real-host smoke: set DSH_TEST_CLI to @deepseek-ai/dsh/lib/bin.js.
// Requires pnpm on PATH. Both the model and Hindsight are isolated loopback fixtures.
if (!process.env.DSH_TEST_CLI) {
  console.log('SKIP set DSH_TEST_CLI to run the real dsh headless smoke')
  process.exit(0)
}
const exec = promisify(execFile)
const dsh = resolve(process.env.DSH_TEST_CLI)
const plugin = fileURLToPath(new URL('../', import.meta.url))
const root = mkdtempSync(join(tmpdir(), 'dsh-e2e-'))
const cwd = join(root, 'workspace')
mkdirSync(cwd)
mkdirSync(join(root, 'env'))
const logs = []
const seen = []
const model = http.createServer(async (req, res) => {
  let raw = ''
  for await (const c of req) raw += c
  logs.push(req.url)
  if (!req.url.endsWith('/messages')) {
    res.writeHead(401, { 'content-type': 'application/json' })
    return res.end('{"error":"unconfigured endpoint"}')
  }
  const body = JSON.parse(raw)
  const messages = JSON.stringify(body.messages)
  seen.push({
    injected: messages.includes('<memory-context'),
    marker: messages.includes('coral-816'),
    evening: /用户询问的时间段: \d{4}-\d{2}-\d{2} 19:00/.test(messages)
  })
  const reply = '这是一条离线联调的模拟回复，已收到。'
  const events = [
    { type: 'message_start', message: { id: 'msg_' + Date.now(), type: 'message', role: 'assistant', content: [], model: body.model, stop_reason: null, stop_sequence: null, usage: { input_tokens: 80, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: reply } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } },
    { type: 'message_stop' }
  ]
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const event of events) res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n')
  res.end()
})
const serve = async (s) => {
  await new Promise((ok) => s.listen(0, '127.0.0.1', ok))
  return 'http://127.0.0.1:' + s.address().port
}
const legacyTemporalWindow = process.env.DSH_TEST_LEGACY_TEMPORAL_WINDOW === '1'
const hs = createMock({ legacyTemporalWindow })
const base = await serve(hs)
const llm = await serve(model)
// Do not inherit provider keys, credentials, config files or a real DSH profile.
const env = {
  PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, CI: '1',
  HOME: root, USERPROFILE: root, TMPDIR: root, TEMP: root, TMP: root, TZ: 'Asia/Shanghai',
  DSH_HOME: join(root, 'dsh'), DSH_HINDSIGHT_PLUGIN_ROOT: join(root, 'env'),
  DSH_HINDSIGHT_ENV_BACKUP: join(root, 'plugin.env'), DSH_HINDSIGHT_LOG_DIR: join(root, 'logs'),
  DSH_HINDSIGHT_SETUP: 'existing', DSH_HINDSIGHT_BASE_URL: base,
  DSH_HINDSIGHT_RETAIN_ASYNC: 'false',
  DSH_HINDSIGHT_RETAIN_STATE_DIR: join(cwd, 'state'),
  DSH_HINDSIGHT_LOG_FILE: join(cwd, 'plugin.log'), DSH_HINDSIGHT_LOG_LEVEL: 'debug',
  DSH_HINDSIGHT_LLM_MODE: 'custom', DSH_HINDSIGHT_LLM_PROVIDER: 'openai',
  DSH_HINDSIGHT_LLM_BASE_URL: llm + '/unused-llm',
  DSH_HINDSIGHT_EMBEDDING_PROVIDER: 'openai', DSH_HINDSIGHT_EMBEDDING_BASE_URL: llm + '/unused-emb',
  DSH_HINDSIGHT_EMBEDDING_MODEL: 'sample-embedding',
  DSH_HINDSIGHT_EMBEDDING_API_KEY: 'unused-local-dummy',
  DEEPSEEK_API_KEY: 'dummy-for-test-on-loopback-only',
  DEEPSEEK_BASE_URL: llm + '/anthropic',
  DSH_HINDSIGHT_DEBUG_SCHEMA: '1'
}
const patch = join(cwd, 'llm.patch.yml')
writeFileSync(patch, '- id: llm-deepseek\n  config:\n    baseURL: ' + llm + '/anthropic\n')
const run = async (prompt, folder = cwd) => {
  const start = seen.length
  const { stdout, stderr } = await exec(process.execPath, [dsh, 'headless', '--patch', patch, prompt], { env, cwd: folder, timeout: 40000, maxBuffer: 1024 * 1024 })
  assert.match(stderr, /schemastery resolved/)
  assert.match(stdout, /离线联调/)
  // The host may also make auxiliary requests, e.g. to generate a session title.
  const steps = seen.slice(start).filter(s => s.injected)
  assert.equal(steps.length, 1, 'each run receives one memory block at the model boundary')
  return steps[0]
}
try {
  await exec(process.execPath, [dsh, 'plugin', '--profile', 'headless', 'add', plugin, '--offline', '--ignore-scripts'], { env, cwd, timeout: 60000 })
  await run('请记录这个仓库的发布标记是 coral-816，按原文拼写。')
  assert.equal((await run('这个仓库的发布标记是什么？')).marker, true, 'new session sees the stored marker')
  assert.equal((await run('昨晚七点我们讨论的发布标记是什么？')).evening, true, 'evening resolves to 19:00')
  const other = join(root, 'workspace-other')
  mkdirSync(other)
  assert.equal((await run('这个仓库的发布标记是什么？', other)).marker, false, 'second workspace is separate')
  assert.deepEqual(logs.filter(x => !x.endsWith('/messages')), [], 'no unrelated model probes')
  const recalls = mockLog.filter(r => r.url.endsWith('/recall') && /昨晚七点/.test(r.body.query))
  const range = recalls[0].body.temporal_window
  assert.ok(range && Date.parse(range.start) < Date.parse(range.end), 'the first request has a resolved range')
  assert.equal(recalls.length, legacyTemporalWindow ? 2 : 1)
  if (legacyTemporalWindow) {
    const { temporal_window: _window, ...fallback } = recalls[0].body
    assert.deepEqual(recalls[1].body, fallback, 'old servers get one fallback with the original text')
    console.log('PASS real dsh headless: strict legacy server falls back without losing memory')
  }
  const writes = mockLog.filter(r => r.url.endsWith('/memories'))
  assert.equal(writes.length, 4)
  assert.ok(writes.every(r => !JSON.stringify(r.body).includes('<memory-context')))
  console.log('PASS real dsh headless: plugin install, four turns, cross-session recall, 19:00, workspace separation, no unrelated probes')
} finally {
  hs.close()
  model.close()
  rmSync(root, { recursive: true, force: true })
}
