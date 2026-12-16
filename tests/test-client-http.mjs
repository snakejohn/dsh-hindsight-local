/**
 * Unit tests: transport layer (http.js) and the Hindsight client surfaces the reviewer
 * flagged — configurable health/version paths, bank-upsert cache TTL and health status.
 * Run: node tests/test-client-http.mjs
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { HttpError, joinUrl, requestJson } from '../lib/http.js'
import { HindsightClient } from '../lib/client.js'
import { makeLogger } from './harness.mjs'

function listen(handler) {
  return new Promise((resolve) => {
    const server = createServer(handler)
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, base: `http://127.0.0.1:${server.address().port}` })
    })
  })
}

// 1. Timeout is surfaced as an error, not a hang.
{
  const { server, base } = await listen((req, res) => {
    setTimeout(() => res.end('late'), 500)
  })
  try {
    const started = Date.now()
    await assert.rejects(() => requestJson(joinUrl(base, '/slow'), { timeoutMs: 80 }))
    assert.ok(Date.now() - started < 400, 'timeout fires on schedule')
    console.log('PASS request timeout aborts the call')
  } finally {
    server.close()
  }
}

// 2. An abort signal cancels an in-flight request.
{
  const { server, base } = await listen((req, res) => {
    setTimeout(() => res.end('late'), 500)
  })
  try {
    const controller = new AbortController()
    const pending = requestJson(joinUrl(base, '/slow'), { timeoutMs: 5000, signal: controller.signal })
    setTimeout(() => controller.abort(), 50)
    await assert.rejects(pending, /abort/i)
    console.log('PASS abort signal cancels the request')
  } finally {
    server.close()
  }
}

// 3. Non-JSON error bodies still surface status + raw text (no JSON parse crash).
{
  const { server, base } = await listen((req, res) => {
    res.statusCode = 502
    res.end('<html>bad gateway</html>')
  })
  try {
    await assert.rejects(
      () => requestJson(joinUrl(base, '/x'), { timeoutMs: 2000 }),
      (error) => {
        assert.ok(error instanceof HttpError)
        assert.equal(error.status, 502)
        assert.match(error.body, /bad gateway/)
        return true
      }
    )
    console.log('PASS non-JSON error body keeps status and text')
  } finally {
    server.close()
  }
}

// 4. HttpError carries status and body.
{
  const { server, base } = await listen((req, res) => {
    res.statusCode = 404
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ detail: 'Bank not found' }))
  })
  try {
    await assert.rejects(
      () => requestJson(joinUrl(base, '/missing'), { timeoutMs: 2000 }),
      (error) => {
        assert.ok(error instanceof HttpError)
        assert.equal(error.status, 404)
        assert.match(error.body, /Bank not found/)
        return true
      }
    )
    console.log('PASS HttpError exposes status and body text')
  } finally {
    server.close()
  }
}

// 5. health_path / version_path come from config, and only 2xx counts as healthy.
{
  const seen = []
  const { server, base } = await listen((req, res) => {
    seen.push(req.url)
    res.setHeader('content-type', 'application/json')
    if (req.url === '/custom/healthz') return res.end(JSON.stringify({ status: 'healthy' }))
    if (req.url === '/custom/ver') return res.end(JSON.stringify({ api_version: '9.9.9' }))
    res.statusCode = 404
    res.end(JSON.stringify({ detail: 'nope' }))
  })
  try {
    const client = new HindsightClient({
      baseUrl: base,
      healthPath: '/custom/healthz',
      versionPath: '/custom/ver',
      logger: makeLogger('client')
    })
    const health = await client.health()
    assert.equal(health.ok, true)
    assert.deepEqual(seen, ['/custom/healthz'])
    const version = await client.version()
    assert.equal(version.api_version, '9.9.9')
    assert.ok(seen.includes('/custom/ver'))
    console.log('PASS health/version paths follow the configuration')
  } finally {
    server.close()
  }
}

// 6. A 5xx health response is not "ready".
{
  const { server, base } = await listen((req, res) => {
    res.statusCode = 503
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ status: 'starting' }))
  })
  try {
    const client = new HindsightClient({ baseUrl: base, logger: makeLogger('client') })
    const health = await client.health()
    assert.equal(health.ok, false)
    assert.equal(health.status, 503)
    assert.match(health.error, /503/)
    console.log('PASS 5xx health response is treated as not ready')
  } finally {
    server.close()
  }
}

// 7. ensureBank cache expires, so a deleted bank heals without a restart.
{
  let puts = 0
  const { server, base } = await listen((req, res) => {
    if (req.method === 'PUT' && req.url.startsWith('/v1/default/banks/')) {
      puts += 1
      res.statusCode = 200
      res.setHeader('content-type', 'application/json')
      return res.end(JSON.stringify({ bank_id: 'b', created: true }))
    }
    res.statusCode = 404
    res.end('{}')
  })
  try {
    const client = new HindsightClient({ baseUrl: base, ensureCacheMs: 60, logger: makeLogger('client') })
    await client.ensureBank('bank-a')
    await client.ensureBank('bank-a')
    assert.equal(puts, 1, 'a fresh cache hit skips the request')
    await new Promise((resolve) => setTimeout(resolve, 90))
    await client.ensureBank('bank-a')
    assert.equal(puts, 2, 'an expired cache re-issues the idempotent PUT')
    await client.ensureBank('bank-a', { force: true })
    assert.equal(puts, 3, 'force always re-issues')
    console.log('PASS bank upsert cache expires and honours force')
  } finally {
    server.close()
  }
}

// 8. Only a clear rejection of the new field may fall back to text-only recall.
{
  const window = { start: '2026-10-23T22:00:00.000Z', end: '2026-10-24T00:00:00.000Z' }
  const request = { query: '昨早七点？（时间：2026-10-24 07:00）', temporal_window: window, budget: 'mid' }
  const legacy = { detail: [{ loc: ['body', 'temporal_window'], type: 'extra_forbidden' }] }
  const seen = []
  let reject = null
  const { server, base } = await listen(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    seen.push(body)
    res.setHeader('content-type', 'application/json')
    const error = reject?.(body, seen.length, res)
    if (error) {
      res.statusCode = error.status
      return res.end(JSON.stringify(error.body))
    }
    if (!res.headersSent) res.end(JSON.stringify({ results: [{ text: 'local fixture' }] }))
  })
  const client = new HindsightClient({ baseUrl: base })
  try {
    await client.recall('sample', request)
    assert.deepEqual(seen.splice(0), [request], 'current API gets one request with the window')

    for (const [status, errorBody] of [
      [422, legacy],
      [422, { detail: [{ loc: ['body', 'temporal_window'], type: 'value_error.extra' }] }],
      [400, { detail: "Unknown field: 'temporal_window'" }],
      [422, { detail: 'unknown recall fields temporal_window' }]
    ]) {
      reject = (body) => (body.temporal_window ? { status, body: errorBody } : null)
      assert.deepEqual(await client.recall('sample', request), { results: [{ text: 'local fixture' }] })
      assert.deepEqual(seen.splice(0), [request, { query: request.query, budget: request.budget }])
      assert.deepEqual(request.temporal_window, window, 'the original request is unchanged')
    }
    console.log('PASS legacy validation retries once without temporal_window and preserves the query')

    for (const [status, errorBody] of [
      [401, legacy], [429, legacy], [503, legacy],
      [400, { detail: 'invalid temporal_window' }],
      [422, { detail: [{ loc: ['body', 'other'], type: 'extra_forbidden' }] }],
      [422, { detail: [{ loc: ['body', 'temporal_window', 'start'], type: 'datetime_parsing' }] }],
      [422, { detail: [...legacy.detail, { loc: ['body', 'budget'], type: 'enum' }] }]
    ]) {
      reject = () => ({ status, body: errorBody })
      await assert.rejects(client.recall('sample', request), (error) => error instanceof HttpError && error.status === status)
      assert.deepEqual(seen.splice(0), [request], 'unrelated errors must not retry')
    }
    reject = () => ({ status: 422, body: legacy })
    await assert.rejects(client.recall('sample', { query: request.query }), (error) => error.status === 422)
    assert.equal(seen.splice(0).length, 1, 'no fallback when no new field was sent')
    await assert.rejects(client.recall('sample', request), (error) => error.status === 422)
    assert.equal(seen.splice(0).length, 2, 'at most two HTTP calls even if the fallback fails')
    console.log('PASS auth, rate limits, ordinary validation and repeated rejection are not retried')

    reject = (_body, _count, res) => {
      res.setHeader('content-type', 'application/json')
      res.flushHeaders()
      setTimeout(() => res.end('{}'), 250)
    }
    await assert.rejects(client.recall('sample', request, { timeoutMs: 40 }), (error) => error.name === 'TimeoutError')
    assert.equal(seen.splice(0).length, 1, 'timeouts must not retry')
    console.log('PASS a timed out recall does not issue a fallback')

    const controller = new AbortController()
    const pending = client.recall('sample', request, { timeoutMs: 1000, signal: controller.signal })
    setTimeout(() => controller.abort(), 30)
    await assert.rejects(pending, (error) => error.name === 'AbortError')
    assert.ok(seen.length <= 1, 'cancelling does not issue a fallback')
    console.log('PASS cancelling the recall does not issue a fallback')
  } finally {
    server.close()
  }
}

// 9. A second call uses only the remaining time and the same cancellation signal.
{
  const seen = []
  const signal = new AbortController().signal
  const client = new HindsightClient({ baseUrl: 'http://127.0.0.1:0' })
  client.call = async (path, options) => {
    seen.push({ path, ...options })
    if (seen.length === 1) {
      await new Promise(resolve => setTimeout(resolve, 25))
      throw new HttpError(422, 'unknown recall fields temporal_window', path, 'POST')
    }
    return { json: { results: [] } }
  }
  await client.recall('sample', { query: 'fixture', temporal_window: { start: 'fixture', end: 'fixture' } }, { timeoutMs: 1000, signal })
  assert.equal(seen[0].timeoutMs, 1000)
  assert.ok(seen[1].timeoutMs > 0 && seen[1].timeoutMs < 990)
  assert.equal(seen[1].signal, signal)
  assert.equal(seen[1].path, seen[0].path)
  console.log('PASS fallback uses the remaining time budget and original cancellation signal')
}

console.log('\nclient/http tests passed')
