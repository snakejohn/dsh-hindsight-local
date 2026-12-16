// 「和 dsh 用同一个」: when dsh's model cannot be used (no key / DeepSeek account sign-in /
// revoked key / no balance / model gone) extraction falls back to SiliconFlow's free model with
// the SiliconFlow key the plugin already holds; without one it stores raw chunks only.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { FALLBACK_LLM, isSiliconflowUrl, probeLlmUsable, resolveDshDefaultLlm, siliconflowKey } from '../lib/host.js'
import { decideFollowLlm, followSignature, llmSuspect } from '../lib/llmfollow.js'
import { resolveConfig } from '../lib/config.js'
import { OpTracker } from '../lib/ops.js'

let pass = 0
const ok = (m) => { pass++; console.log('ok -', m) }
const SF = 'https://api.siliconflow.cn/v1'
const KEY = 'sk-test-siliconflow-0123456789'

// --- the fallback model -----------------------------------------------------------------------
assert.deepEqual(FALLBACK_LLM, { provider: 'openai', base_url: SF, model: 'Qwen/Qwen2.5-7B-Instruct' })
assert.equal(isSiliconflowUrl('https://api.siliconflow.com/v1'), true)
assert.equal(isSiliconflowUrl('https://api.deepseek.com'), false)
assert.equal(isSiliconflowUrl('https://evil.example/siliconflow.cn'), false)
ok('fallback = SiliconFlow Qwen/Qwen2.5-7B-Instruct (free), host check is exact')

// --- where the SiliconFlow key comes from -----------------------------------------------------
{
  const base = { embedding: { provider: 'openai', base_url: SF, api_key: '' }, reranker: { provider: 'siliconflow', base_url: SF, api_key: '' }, llm: { mode: 'follow', base_url: SF, api_key: 'sk-shared-from-embedding-xx' } }
  assert.equal(siliconflowKey(base, { env: {}, dotenv: {} }), null)
  assert.equal(siliconflowKey({ ...base, embedding: { ...base.embedding, api_key: KEY } }, { env: {} }).source, 'embedding')
  assert.equal(siliconflowKey({ ...base, reranker: { ...base.reranker, api_key: KEY } }, { env: {} }).source, 'reranker')
  assert.equal(siliconflowKey(base, { env: {}, dotenv: { HINDSIGHT_API_EMBEDDINGS_OPENAI_API_KEY: KEY } }).key, KEY)
  assert.equal(siliconflowKey(base, { env: {}, dotenv: { HINDSIGHT_API_RERANKER_SILICONFLOW_API_KEY: KEY } }).source, 'reranker')
  assert.equal(siliconflowKey(base, { env: { SILICONFLOW_API_KEY: KEY }, dotenv: {} }).source, 'env')
  // an embedding on another vendor never lends its key to SiliconFlow
  const other = { ...base, embedding: { provider: 'openai', base_url: 'https://api.openai.com/v1', api_key: KEY } }
  assert.equal(siliconflowKey(other, { env: {}, dotenv: { HINDSIGHT_API_EMBEDDINGS_OPENAI_API_KEY: KEY } }), null)
  // masked panel values are not keys
  assert.equal(siliconflowKey({ ...base, embedding: { ...base.embedding, api_key: 'sk-…ab（已设置）' } }, { env: {} }), null)
  ok('SiliconFlow key: embedding/reranker channel, plugin .env, SILICONFLOW_API_KEY; never another vendor or a masked value')
}

// --- usability probe against a fake provider ---------------------------------------------------
const seen = []
let reply = [200, '{"choices":[{"message":{"content":"p"}}]}']
const srv = createServer((q, s) => {
  let body = ''
  q.on('data', (c) => { body += c })
  q.on('end', () => { seen.push({ url: q.url, method: q.method, auth: q.headers.authorization, xkey: q.headers['x-api-key'], body: JSON.parse(body || '{}') }); s.writeHead(reply[0], { 'content-type': 'application/json' }); s.end(reply[1]) })
})
await new Promise((r) => srv.listen(0, '127.0.0.1', r))
const url = `http://127.0.0.1:${srv.address().port}/v1`
const llm = { provider: 'deepseek', base_url: url, model: 'deepseek-flash', api_key: 'sk-ds' }
{
  let r = await probeLlmUsable(llm)
  assert.equal(r.ok, true)
  assert.deepEqual([seen[0].method, seen[0].url, seen[0].auth, seen[0].body.model, seen[0].body.max_tokens], ['POST', '/v1/chat/completions', 'Bearer sk-ds', 'deepseek-flash', 8])
  const cases = [
    [[401, '{"error":{"message":"Authentication Fails"}}'], false, 'auth', /密钥无效或已失效/],
    [[403, '{}'], false, 'auth', /密钥/],
    [[402, '{"error":{"message":"Insufficient Balance"}}'], false, 'balance', /余额不足/],
    [[404, '{}'], false, 'model', /deepseek-flash/],
    [[400, '{"error":{"message":"Model Not Exist"}}'], false, 'model', /不可用/],
    [[400, '{"error":{"message":"max_tokens too large"}}'], true],
    [[429, '{}'], true],
    [[503, '{}'], true]
  ]
  for (const [rep, good, kind, re] of cases) {
    reply = rep
    r = await probeLlmUsable(llm)
    assert.equal(r.ok, good, `HTTP ${rep[0]}`)
    if (!good) { assert.equal(r.kind, kind); assert.match(r.reason, re); assert.doesNotMatch(r.reason, /sk-ds/) }
  }
  reply = [200, '{}']
  r = await probeLlmUsable({ provider: 'anthropic', base_url: url.replace(/\/v1$/, ''), model: 'claude-x', api_key: 'sk-ant' })
  assert.deepEqual([r.ok, seen.at(-1).url, seen.at(-1).xkey], [true, '/v1/messages', 'sk-ant'])
  r = await probeLlmUsable({ provider: 'ollama', base_url: 'http://127.0.0.1:1/v1', model: 'q' })
  assert.equal(r.skipped, true)
  // remote network failure: may be a proxy only Hindsight uses -> keep the model
  r = await probeLlmUsable({ ...llm, base_url: 'https://api.deepseek.com' }, { fetchImpl: async () => { throw Object.assign(new Error('x'), { code: 'ENOTFOUND' }) } })
  assert.deepEqual([r.ok, r.skipped], [true, true])
  ok('probe: 401/403 auth, 402 balance, 404/"model not exist" model; 400 other/429/5xx/remote network keep the model; anthropic + skip')
}
const deadPort = await new Promise((res) => { const s2 = createServer(); s2.listen(0, '127.0.0.1', () => { const p = s2.address().port; s2.close(() => res(p)) }) })
{
  const r = await probeLlmUsable({ ...llm, base_url: `http://127.0.0.1:${deadPort}/v1` }, { timeoutMs: 2000 })
  assert.deepEqual([r.ok, r.kind], [false, 'unreachable'])
  ok('probe: a dead loopback relay is unusable')
}

// --- dsh resolution (fake services) -----------------------------------------------------------
function fakeCtx({ provider = 'deepseek-official', model = 'deepseek-flash', apiKeyEnv = 'DEEPSEEK_API_KEY', value = 'sk-ds', baseURL = '' } = {}) {
  const services = {
    agentDefaultModel: { currentSelection: () => (provider ? { provider, model } : null) },
    llm: { listConfigurableProviders: () => [{ provider, settingsNs: 'llm-deepseek', settingsPath: [] }] },
    settings: { describe: () => [{ ns: 'llm-deepseek', value: { apiKeyEnv, ...(baseURL ? { baseURL } : {}) } }] },
    credentials: { resolve: async (ref) => (ref === apiKeyEnv && value ? { value, source: 'store' } : undefined) }
  }
  return { get: (n) => services[n] }
}
{
  let r = await resolveDshDefaultLlm(fakeCtx(), { env: {} })
  assert.deepEqual([r.ok, r.llm.provider, r.llm.base_url, r.llm.model, r.keyRef], [true, 'deepseek', 'https://api.deepseek.com', 'deepseek-flash', 'DEEPSEEK_API_KEY'])
  r = await resolveDshDefaultLlm(fakeCtx({ baseURL: 'https://api.deepseek.com/anthropic' }), { env: {} })
  assert.equal(r.llm.base_url, 'https://api.deepseek.com')
  r = await resolveDshDefaultLlm(fakeCtx({ value: '' }), { env: {} })
  assert.deepEqual([r.ok, r.kind], [false, 'nokey'])
  assert.match(r.reason, /dsh 里没有设置 DEEPSEEK_API_KEY/)
  r = await resolveDshDefaultLlm(fakeCtx({ provider: 'deepseek-account' }), { env: {} })
  assert.deepEqual([r.ok, r.kind, r.llm.provider], [false, 'account', 'deepseek'])
  assert.match(r.reason, /DeepSeek 账号登录/)
  r = await resolveDshDefaultLlm(fakeCtx({ provider: '' }), { env: {} })
  assert.deepEqual([r.ok, r.kind], [false, 'none'])
  ok('dsh resolution: API-key route, /anthropic root mapped, missing key, DeepSeek account sign-in, no default model (Chinese reasons)')
}

// --- the decision -----------------------------------------------------------------------------
const cfg = (llmOver = {}, embKey = KEY) => ({ embedding: { provider: 'openai', base_url: SF, api_key: embKey }, reranker: { provider: 'siliconflow', base_url: SF, api_key: '' }, llm: { mode: 'follow', fallback: 'siliconflow', fallback_model: '', ...llmOver } })
const dshOk = async () => ({ ok: true, llm: { provider: 'deepseek', base_url: 'https://api.deepseek.com', model: 'deepseek-flash', api_key: 'sk-ds' }, keyRef: 'DEEPSEEK_API_KEY', keySource: 'store', dshProvider: 'deepseek-official' })
const reach = async () => ({ ok: true })
const probes = []
const probeBy = (verdicts) => async (l) => { probes.push(l.model); return verdicts[l.model] || { ok: true } }
{
  let d = await decideFollowLlm({}, cfg(), { resolve: dshOk, probe: probeBy({}), reach, env: {} })
  assert.deepEqual([d.llm.model, d.llm.api_key, d.status.fallback, d.status.effective], ['deepseek-flash', 'sk-ds', undefined, 'deepseek/deepseek-flash'])
  ok('decision: usable dsh model is used as before')

  d = await decideFollowLlm({}, cfg(), { resolve: dshOk, probe: probeBy({ 'deepseek-flash': { ok: false, kind: 'auth', reason: '密钥无效或已失效（HTTP 401）' } }), reach, env: {} })
  assert.deepEqual([d.llm.provider, d.llm.base_url, d.llm.model, d.llm.api_key], ['openai', SF, 'Qwen/Qwen2.5-7B-Instruct', KEY])
  assert.deepEqual([d.status.fallback, d.status.fallbackTo, d.status.kind, d.status.fallbackKeySource, d.status.effective], [true, 'siliconflow', 'auth', 'embedding', 'openai/Qwen/Qwen2.5-7B-Instruct'])
  assert.match(d.status.reason, /401/)
  assert.doesNotMatch(JSON.stringify(d.status), new RegExp(KEY))
  ok('decision: revoked DeepSeek key -> SiliconFlow free model with the embedding key (status never carries the key)')

  for (const kind of ['balance', 'model', 'unreachable']) {
    d = await decideFollowLlm({}, cfg(), { resolve: dshOk, probe: probeBy({ 'deepseek-flash': { ok: false, kind, reason: kind } }), reach, env: {} })
    assert.equal(d.status.fallbackTo, 'siliconflow', kind)
  }
  ok('decision: no balance / model gone / dead relay -> SiliconFlow')

  const account = async () => ({ ok: false, kind: 'account', reason: 'dsh 用 DeepSeek 账号登录', llm: { provider: 'deepseek', base_url: 'https://api.deepseek.com', model: 'deepseek-flash', api_key: '' } })
  d = await decideFollowLlm({}, cfg(), { resolve: account, probe: probeBy({}), reach, env: {} })
  assert.deepEqual([d.llm.model, d.status.kind, d.status.suggested.model], ['Qwen/Qwen2.5-7B-Instruct', 'account', 'deepseek-flash'])
  ok('decision: DeepSeek account sign-in (no API key) -> SiliconFlow')

  d = await decideFollowLlm({}, cfg({ fallback_model: 'THUDM/GLM-4-9B-0414' }), { resolve: account, probe: probeBy({}), reach, env: {} })
  assert.equal(d.llm.model, 'THUDM/GLM-4-9B-0414')
  ok('decision: llm.fallback_model overrides the built-in free model')

  d = await decideFollowLlm({}, cfg({ fallback: 'none' }), { resolve: account, probe: probeBy({}), reach, env: {} })
  assert.deepEqual([d.llm, d.status.effective, d.status.fallbackTo], [null, 'none', 'none'])
  ok('decision: llm.fallback=none keeps the old behaviour (raw chunks only)')

  d = await decideFollowLlm({}, cfg({}, ''), { resolve: account, probe: probeBy({}), reach, env: {}, dotenv: {} })
  assert.deepEqual([d.llm, d.status.effective], [null, 'none'])
  assert.match(d.status.fallbackError, /没有找到硅基流动密钥/)
  ok('decision: no SiliconFlow key anywhere -> raw chunks only, says why')

  d = await decideFollowLlm({}, cfg(), { resolve: account, probe: probeBy({ 'Qwen/Qwen2.5-7B-Instruct': { ok: false, kind: 'auth', reason: '密钥无效或已失效（HTTP 401）' } }), reach, env: {} })
  assert.deepEqual([d.llm, d.status.fallbackTo], [null, 'none'])
  assert.match(d.status.fallbackError, /也用不了/)
  ok('decision: SiliconFlow key rejected too -> raw chunks only')

  const sigA = followSignature(await dshOk())
  assert.equal(sigA, 'deepseek|https://api.deepseek.com|deepseek-flash|DEEPSEEK_API_KEY|true')
  assert.notEqual(sigA, followSignature(await account()))
  ok('selection signature changes with the dsh model')
}

// --- extraction errors that point at the LLM ----------------------------------------------------
assert.equal(llmSuspect('ProviderAuthError: Fact extraction rejected by provider authentication: 1 of 1 failed chunks (1 total) got HTTP 401/403'), true)
assert.equal(llmSuspect('openai.APIStatusError: Error code: 402 - Insufficient Balance'), true)
assert.equal(llmSuspect("Error code: 400 - {'error': {'message': 'Model Not Exist'}}"), true)
assert.equal(llmSuspect('The model `deepseek-x` does not exist'), true)
assert.equal(llmSuspect('Embedding request failed: 401 Token is invalid'), false)
assert.equal(llmSuspect('Connection error'), false)
ok('llmSuspect: auth/balance/missing-model extraction errors, not embedding or network ones')

// --- OpTracker reports failures ----------------------------------------------------------------
{
  const failed = []
  const client = { operation: async () => ({ status: 'failed', error_message: 'ProviderAuthError: HTTP 401/403' }), retryOperation: async () => {} }
  const tr = new OpTracker({ client, logger: { info() {}, warn() {}, debug() {} }, onFailed: (op) => failed.push(op.id) })
  tr.add('op-1', { bank: 'b' })
  await tr.poll()
  assert.deepEqual(failed, ['op-1'])
  ok('OpTracker calls onFailed for a failed retain')
}

// --- config: defaults, env, migration of an old config ----------------------------------------
{
  let c = resolveConfig({ llm: { mode: 'follow' } }, { env: {} }).config
  assert.deepEqual([c.llm.fallback, c.llm.fallback_model], ['siliconflow', ''])
  c = resolveConfig({ llm: { mode: 'follow', fallback: 'bogus' } }, { env: {} }).config
  assert.equal(c.llm.fallback, 'siliconflow')
  c = resolveConfig({}, { env: { DSH_HINDSIGHT_LLM_FALLBACK: 'none', DSH_HINDSIGHT_LLM_FALLBACK_MODEL: ' THUDM/GLM-4-9B-0414 ' } }).config
  assert.deepEqual([c.llm.fallback, c.llm.fallback_model], ['none', 'THUDM/GLM-4-9B-0414'])
  // a v0.1.9 patch (no fallback keys) keeps every saved value and gains the default
  c = resolveConfig({ setup: 'local', llm: { mode: 'custom', provider: 'openai', base_url: SF, model: 'XingChenAGI/Xing4.0-29B' } }, { env: {} }).config
  assert.deepEqual([c.llm.mode, c.llm.model, c.llm.fallback], ['custom', 'XingChenAGI/Xing4.0-29B', 'siliconflow'])
  ok('config: fallback defaults to siliconflow, env overrides, old configs migrate untouched')
}

await new Promise((r) => srv.close(r))
console.log(`\n${pass} passed`)
