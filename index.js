/**
 * dsh-hindsight-memory — long-term conversation memory for DeepSeek Harness.
 *
 * What it does
 *  1. Lifecycle: probes the local Hindsight server, starts it when it is down
 *     (docker / compose / plain process), waits for health, and stops what it started
 *     on DSH exit unless `service.keep_alive_on_exit` is set.
 *  2. Routing: every workspace maps to a Hindsight bank (`bank.workspace_bank_mapping`
 *     or the `bank.name_template`), so sessions in one directory share one memory.
 *  3. Retain: after each turn the new turns are pushed to the bank asynchronously —
 *     the hook returns immediately, the network work happens off the critical path.
 *  4. Recall: before every model step the user prompt queries the bank, results are
 *     reranked server-side, filtered client-side, and injected as one synthetic user
 *     message right before the model call.
 *  5. Prune: once a session grows past the configured turn count, the oldest region is
 *     folded into a summary through the official compaction engine, which is what
 *     actually saves context tokens.
 *
 * Failure policy: every step is wrapped. If Hindsight is missing, slow, rate-limited or
 * broken, the plugin logs one warning and DSH behaves exactly as it would without it.
 */
import { createRuntime } from './lib/runtime.js'
import { errorMessage } from './lib/log.js'
import { buildConfigSchema, loadSchemastery, plainConfig } from './lib/schema.js'
import { ROUTE_PATH, createRpcHandler, serveRpc } from './lib/rpc.js'
import { resolveDshDefaultLlm } from './lib/host.js'
import { requestReinstall } from './lib/lifecycle.js'
import { retainEnv, setupEnv } from './lib/config.js'
import { syncDotenv, writeDotenvKeys, inlineKeys, readDotenv } from './lib/dotenv.js'
import { decideFollowLlm, followSignature, llmSuspect } from './lib/llmfollow.js'
import { probeLlmUsable } from './lib/host.js'

export const name = 'dsh-hindsight-memory'
/**
 * No hard service dependencies: every hook is optional and every call degrades.
 */
export const inject = []

/**
 * Settings-panel schema, built from the running dsh's own schemastery (see lib/schema.js).
 * Undefined when it cannot be resolved: the plugin then behaves exactly as before.
 */
const z = await loadSchemastery({ log: (m) => { if (process.env.DSH_HINDSIGHT_DEBUG_SCHEMA) console.error('[dsh-hindsight] ' + m) } }).catch(() => null)
if (process.env.DSH_HINDSIGHT_DEBUG_SCHEMA) console.error('[dsh-hindsight] schemastery ' + (z ? 'resolved' : 'NOT resolved') + ' argv1=' + process.argv[1])
export const Config = z ? buildConfigSchema(z) : undefined

/** Recording view of ctx so one runtime generation can be torn down on a live config edit. */
function scopedCtx(ctx) {
  const disposers = []
  const on = (...args) => {
    const off = ctx.on(...args)
    if (typeof off === 'function') disposers.push(off)
    return off
  }
  const inject = (...args) => {
    const fork = ctx.inject(...args)
    if (fork && typeof fork.dispose === 'function') disposers.push(() => fork.dispose())
    return fork
  }
  // A Proxy, not Object.create(): Cordis contexts are reflective proxies themselves and
  // resolve getters against the receiver, which recursed through an inherited `on`.
  const scoped = new Proxy(ctx, {
    get(target, prop) {
      if (prop === 'on') return on
      if (prop === 'inject') return inject
      return Reflect.get(target, prop, target)
    }
  })
  return {
    ctx: scoped,
    dispose() {
      for (const off of disposers.splice(0).reverse()) {
        try { off() } catch { /* already gone */ }
      }
    }
  }
}

function startGeneration(ctx, rawConfig, reason) {
  // Migration: keys saved by older versions sit in dsh's cordis.patch.yml; copy them into the
  // plugin .env (an existing .env key wins). The panel then strips them from the patch.
  let migrated = { written: [], error: '' }
  try { migrated = writeDotenvKeys(inlineKeys(rawConfig), { overwrite: false }) } catch { /* best effort */ }
  const { runtime, config } = createRuntime({ rawConfig, ctx })
  const logger = runtime.logger
  if (migrated.written.length) logger.info(`moved API keys from plugin config into .env: ${migrated.written.join(', ')}`)
  // Every setting lives in the plugin-root .env too: mirror 「记住哪些内容」 on each generation.
  try {
    const r = syncDotenv({ ...retainEnv(config), ...setupEnv(config) })
    if (r.error) logger.warn(`could not write .env: ${r.error}`)
  } catch (e) { logger.warn(`could not write .env: ${errorMessage(e)}`) }
  logger.info(
    `plugin loaded (${reason}; setup=${config.setup} service=${config.service.base_url} mode=${config.service.mode} ` +
      `autostart=${config.service.autostart} recall=${config.recall.enabled} ` +
      `retain=${config.retain.enabled} prune=${config.prune.enabled})`
  )
  // Kill switch: `enabled: false` must not start a server, must not send a single byte of
  // conversation data anywhere, and must not touch model-visible history.
  if (!config.enabled) {
    logger.info('plugin disabled by config (enabled=false); DSH runs with its native context only')
    return { runtime, config, rawConfig, stop: async () => {} }
  }
  const scope = scopedCtx(ctx)
  runtime.attach(scope.ctx)
  // Boot is deliberately NOT awaited: activation must stay fast.
  void (async () => {
    await applyLlmMode(ctx, runtime, config)
    await runtime.boot(reason)
  })()
  return {
    runtime,
    config,
    rawConfig,
    async stop(opts) {
      scope.dispose()
      await runtime.shutdown(opts)
    }
  }
}

/**
 * Extraction LLM for a server this plugin launches (setup=local):
 * - follow (default): dsh's default model via official services (lib/host.js), checked with one
 *   tiny request; when it cannot be used (no key, DeepSeek account sign-in, revoked key, no
 *   balance, model gone) the free SiliconFlow model takes over (lib/llmfollow.js), else raw
 *   chunks only; the panel says which;
 * - custom: the llm.* fields; none: no extraction.
 * An attached server keeps its own LLM settings: nothing can be injected into it.
 */
async function applyLlmMode(ctx, runtime, config) {
  const llm = config.llm
  if (llm.mode === 'none') {
    Object.assign(llm, { provider: 'none', api_key: '' })
    runtime.llmStatus = { mode: 'none', effective: 'none' }
    return
  }
  if (llm.mode !== 'follow') {
    runtime.llmStatus = { mode: 'custom', effective: llm.provider ? `${llm.provider}/${llm.model}` : 'none', fallback: !llm.provider }
    return
  }
  // Only a server this plugin launches uses the result: an attached one (setup=existing, e.g.
  // a headless run per task) skips the network checks.
  const launches = config.setup === 'local' || config.service?.mode === 'local'
  const skip = async () => ({ ok: true, skipped: true })
  const d = await decideFollowLlm(ctx, config, { fetchImpl: runtime.fetchImpl, dotenv: safeReadDotenv(), ...(launches ? {} : { probe: skip, reach: skip }) })
  runtime.followSignature = d.signature
  runtime.llmStatus = d.status
  if (d.llm) Object.assign(llm, d.llm)
  else Object.assign(llm, { provider: '', api_key: '' })
  const s = d.status
  if (!s.fallback) {
    if (s.warning) runtime.logger.warn(`extraction LLM: ${s.warning}`)
  } else if (s.fallbackTo === 'siliconflow') {
    runtime.logger.warn(`extraction LLM: dsh default model unusable (${s.reason}); using SiliconFlow free model ${s.fallbackModel} (key from ${s.fallbackKeySource})`)
  } else {
    runtime.logger.info(`extraction LLM: cannot follow dsh default model (${s.reason})${s.fallbackError ? `; ${s.fallbackError}` : ''}; using "none" (raw chunks only)`)
  }
}

function safeReadDotenv() {
  try { return readDotenv() } catch { return {} }
}

/** `/memory-retain [all|status]` — TUI equivalent of the panel's "retain now" button. */
function registerCommand(ctx, current) {
  const handler = async (invocation) => {
    const arg = String(invocation?.rawInput || '').trim()
    const runtime = current().runtime
    if (arg === 'status') {
      const j = runtime.job
      return { kind: 'success', text: j ? `${j.kind}: ${j.running ? 'running' : 'done'} ${j.done}/${j.total} retained=${j.scanned} skipped=${j.skipped} archived=${j.archived} failed=${j.failed}` : 'no memory job yet' }
    }
    const cwd = invocation?.agent?.session?.header?.cwd
    const filter = arg === 'all' || !cwd ? {} : { workspaces: [cwd] }
    const r = await runtime.runJob('manual', filter)
    if (!r.started) return { kind: 'error', text: `not started: ${r.reason || 'a job is already running'}` }
    return { kind: 'success', text: `memory retain started for ${filter.workspaces ? cwd : 'all unarchived sessions'}; /memory-retain status for progress` }
  }
  ctx.inject(['commands'], (c) => {
    c.effect(() => c.commands.register({ definitionId: 'dsh-hindsight-memory', name: 'memory-retain', description: 'Write unarchived sessions into Hindsight now (all | status)', handler }))
  })
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {object} rawConfig plain config, or a Volatile ref when `Config` is active
 */
export function apply(ctx, rawConfig = {}) {
  const read = () => plainConfig(rawConfig)
  let current = startGeneration(ctx, read(), 'startup')
  let chain = Promise.resolve()

  // Settings-panel edits arrive as volatile updates (no remount): swap the runtime.
  // `restart: true` (panel 「重启服务」): the running server is stopped even with
  // keep_alive_on_exit, so the fresh generation starts it with the new settings.
  const reload = (opts) => {
    const restart = !!opts?.restart
    chain = chain.then(async () => {
      const previous = current
      await previous.stop(restart ? { restart: true } : undefined).catch(() => {})
      current = startGeneration(ctx, read(), 'settings-updated')
    }).catch((error) => current?.runtime?.logger?.warn?.(`reload failed: ${errorMessage(error)}`))
    return chain
  }
  ctx.on('loader/volatile-update', () => { void reload() })

  const getCurrent = () => current
  // Panel channel: an exact owner-only route on dsh's shared /api channel, registered through
  // the official Connection service (`connection.fetch.register`). Connection authenticates
  // the browser and rejects non-owner principals before the request reaches us.
  ctx.inject(['connection'], (c) => {
    try {
      const handler = createRpcHandler({ ctx, current: getCurrent, reload, requestReinstall })
      c.connection.fetch.register({
        path: ROUTE_PATH,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: (request) => serveRpc(handler, request)
      })
      current.runtime.logger.info(`panel channel ${ROUTE_PATH} registered`)
    } catch (error) {
      current.runtime.logger.warn(`panel channel unavailable: ${errorMessage(error)}`)
    }
  })
  try { registerCommand(ctx, getCurrent) } catch { /* no commands service */ }

  // Follow dsh's default model: relaunch the local server when the selection changes, when a
  // model that was unusable works again (re-checked every 10 minutes), or when extraction
  // starts failing with an auth/balance/model error (re-checked at most every 5 minutes).
  let lastRecheck = Date.now()
  let lastSuspect = 0
  const recheckUsable = async (why) => {
    const { runtime, config } = current
    const r = await resolveDshDefaultLlm(ctx).catch(() => null)
    if (!r?.ok) return
    const u = await probeLlmUsable(r.llm, { fetchImpl: runtime.fetchImpl }).catch(() => ({ ok: true }))
    const usingDsh = !runtime.llmStatus?.fallback
    if (u.ok !== usingDsh && config.llm.mode === 'follow') {
      runtime.logger.info(`dsh default model ${u.ok ? 'works again' : `is unusable (${u.reason})`} (${why}): restarting local Hindsight with the ${u.ok ? 'dsh' : 'fallback'} extraction LLM`)
      void reload({ restart: true })
    }
  }
  const attachSuspect = () => {
    const rt = current?.runtime
    if (!rt || rt.onOpFailed) return
    rt.onOpFailed = (op) => {
      const { runtime, config } = current
      if (runtime !== rt || config.setup !== 'local' || config.llm.mode !== 'follow' || rt.llmStatus?.fallback) return
      if (!llmSuspect(op?.error) || Date.now() - lastSuspect < 5 * 60000) return
      lastSuspect = Date.now()
      void recheckUsable('extraction failed')
    }
  }
  const followTimer = setInterval(async () => {
    attachSuspect()
    const { runtime, config } = current
    if (config.setup !== 'local' || config.llm.mode !== 'follow' || runtime.followSignature === undefined) return
    const r = await resolveDshDefaultLlm(ctx).catch(() => null)
    if (!r) return
    if (followSignature(r) !== runtime.followSignature) {
      runtime.logger.info('dsh default model changed: restarting local Hindsight with the new extraction LLM')
      void reload({ restart: true })
      return
    }
    const k = runtime.llmStatus?.kind
    if (runtime.llmStatus?.fallback && r.ok && ['auth', 'balance', 'model', 'unreachable'].includes(k) && Date.now() - lastRecheck > 10 * 60000) {
      lastRecheck = Date.now()
      await recheckUsable('periodic check')
    }
  }, 30000)
  followTimer.unref?.()
  ctx.effect(() => () => clearInterval(followTimer))

  ctx.effect(() => () => chain.then(() => current.stop()))

  const handle = {
    name,
    get runtime() { return current.runtime },
    reload,
    stats: () => ({ ...current.runtime.stats, service: current.runtime.service.state, enabled: current.config.enabled })
  }
  return handle
}

// The loader takes the default export as the plugin runtime, so the named exports must
// also hang off it — otherwise `runtime.Config` is undefined and the settings host
// never lists this namespace.
Object.assign(apply, { Config, inject })
Object.defineProperty(apply, 'name', { value: name })
export default apply

/** Exported for tests and for `scripts/selftest.mjs`. */
export { createRuntime, errorMessage }
