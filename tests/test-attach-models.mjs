// A separately managed Hindsight has its own models. Old panel settings must neither
// turn the sidebar yellow nor suspend writes when a local LLM relay disappears.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { after, test } from 'node:test'
import { buildSession, createFakeAgent, createFakeClient } from './harness.mjs'
import { createRuntime } from '../lib/runtime.js'
import { sidebarStatus } from '../lib/rpc.js'
import { probeEmbeddingHealth } from '../lib/embhealth.js'

const dir = mkdtempSync(join(tmpdir(), 'hs-attached-'))
after(() => rmSync(dir, { recursive: true, force: true }))
for (const k of Object.keys(process.env)) if (k.startsWith('DSH_HINDSIGHT_')) delete process.env[k]
process.env.DSH_HINDSIGHT_PLUGIN_ROOT = dir
process.env.DSH_HINDSIGHT_ENV_BACKUP = join(dir, 'plugin.env')
const authError = () => new Response('Unauthorized', { status: 401 })

for (const [name, setup, mode] of [
  ['existing', 'existing', 'auto'], ['manual attach', 'manual', 'attach'], ['auto-discovery', 'unset', 'auto']
]) {
  test(name + ': no local-model probes, writes stay enabled', async (t) => {
    const client = createFakeClient()
    client.listBanks = async () => []
    const { runtime, config } = createRuntime({ client, rawConfig: {
      setup, service: { mode }, logging: { console: false },
      embedding: { base_url: 'https://embedding.example/v1', api_key: 'unused' },
      llm: { mode: 'custom', provider: 'openai', base_url: 'http://127.0.0.1:11223/v1' },
      retain: { state_dir: '', async: false }
    } })
    t.after(() => runtime.shutdown())
    const probes = []
    runtime.service.fetchImpl = async (url) => { probes.push(url); return authError() }
    runtime.fetchImpl = async (url) => { probes.push(url); throw new Error('relay stopped') }
    assert.equal(await runtime.boot(), true)
    const status = await sidebarStatus({ runtime, config })
    const ready = await runtime.checkGateway({ force: true })
    const session = buildSession({ turns: [{ user: '我今天下午去湖边看了落日和晚霞。', assistant: '记下了。' }] })
    await runtime.retainAgent(createFakeAgent({ session }))
    assert.deepEqual({ status: status.text, ready, writes: client.calls.retain.length, probes },
      { status: '记忆正常', ready: true, writes: 1, probes: [] })
    console.log('PASS ' + name + ': no unrelated model checks or false write pause')
  })
}

test('managed model: no key on the SiliconFlow preset; keep loopback and real errors', async () => {
  const calls = []
  const probe = (baseUrl, apiKey) => probeEmbeddingHealth({
    provider: 'openai', model: 'test', baseUrl, apiKey,
    fetchImpl: async (url) => { calls.push(url); return authError() }
  })
  const sf = 'https://api.siliconflow.cn/v1'
  for (const key of [undefined, '', '  ']) assert.equal((await probe(sf, key)).skipped, true)
  assert.deepEqual(calls, [])
  assert.equal((await probe(sf, 'invalid-test-key')).status, 401)
  assert.equal((await probe('http://127.0.0.1:11223/v1', '')).status, 401)
  assert.equal(calls.length, 2)
  console.log('PASS keyless preset skipped; configured and keyless local probes still report 401')
})

test('a managed local server remains monitored after reattaching', async (t) => {
  const { runtime, config } = createRuntime({ client: createFakeClient(), rawConfig: {
    setup: 'local', logging: { console: false }, retain: { state_dir: '' },
    embedding: { api_key: 'invalid-test-key' },
    llm: { mode: 'custom', provider: 'openai', base_url: 'http://127.0.0.1:11223/v1' }
  } })
  t.after(() => runtime.shutdown())
  let probes = 0
  runtime.service.fetchImpl = async () => { probes++; return authError() }
  runtime.fetchImpl = async () => { throw new Error('relay stopped') }
  assert.equal(await runtime.boot(), true)
  assert.equal(runtime.service.launchMode, 'attach')
  const status = await sidebarStatus({ runtime, config })
  assert.match(status.reason, /401/)
  assert.equal(probes, 1)
  assert.equal(await runtime.checkGateway({ force: true }), false)
  console.log('PASS kept-alive managed local server still reports embedding and relay failures')
})
