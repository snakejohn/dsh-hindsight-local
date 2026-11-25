/**
 * Reads from official dsh services (looked up lazily with ctx.get, all optional):
 * - workspaceRegistry: list() -> Workspace { id, path, title, sessionIds }, archivedSessionIds
 *   (packages/workspace/workspace/src/index.ts). Archiving never removes a session from its
 *   workspace's sessionIds, it only adds it to the registry-global archive set.
 * - agentDefaultModel.currentSelection() -> { provider, model } (packages/core/agent-default-model)
 * - llm.listConfigurableProviders() -> { provider, settingsNs, settingsPath, defaultBaseURL,
 *   baseURLEnv, nativeAuth: { env } } (packages/llm/llm/src/types.ts)
 * - settings.describe() for the provider profile's baseURL / apiKeyEnv reference
 * - credentials.resolve(ref) -> { value, source } (packages/credentials/credentials) — the
 *   documented way to read a key by its reference name; nothing reads credential files.
 */
function svc(ctx, name) {
  try { return ctx?.get?.(name) } catch { return undefined }
}

export function listWorkspaces(ctx) {
  const reg = svc(ctx, 'workspaceRegistry')
  if (!reg?.list) return { available: false, workspaces: [] }
  let archived, raw
  try {
    archived = new Set(reg.archivedSessionIds || [])
    raw = reg.list()
  } catch (error) {
    return { available: false, workspaces: [], reason: String(error?.message || error) }
  }
  const workspaces = raw.map((ws) => {
    const ids = [...(ws.sessionIds || [])]
    const active = ids.filter((id) => !archived.has(id))
    return { id: ws.id, path: ws.path, title: ws.title, sessions: active.length, archived: ids.length - active.length, sessionIds: active }
  })
  return { available: true, workspaces }
}

const at = (obj, path) => (path || []).reduce((v, k) => (v == null ? undefined : v[k]), obj)

/** Map a dsh model route onto Hindsight's LLM provider vocabulary. */
export function toHindsightLlm({ provider, model, baseURL }) {
  let base = String(baseURL || '').replace(/\/+$/, '')
  if (/deepseek/i.test(provider) || /api\.deepseek\.com/.test(base)) {
    // dsh's DeepSeek route speaks the Anthropic-compatible `/anthropic` root; Hindsight's
    // `deepseek` provider wants the OpenAI-compatible API root.
    base = base.replace(/\/anthropic$/, '') || 'https://api.deepseek.com'
    return { provider: 'deepseek', base_url: base, model }
  }
  if (/anthropic|claude/i.test(provider)) return { provider: 'anthropic', base_url: base, model }
  if (/ollama/i.test(provider)) return { provider: 'ollama', base_url: base, model }
  return { provider: 'openai', base_url: base, model }
}

/**
 * Resolve dsh's default model into Hindsight LLM settings.
 * @returns {Promise<{ ok: boolean, reason?: string, llm?: object, keyRef?: string, keySource?: string }>}
 */
export async function resolveDshDefaultLlm(ctx, { env = process.env } = {}) {
  const dm = svc(ctx, 'agentDefaultModel')
  const sel = dm?.currentSelection?.()
  if (!sel?.provider || !sel?.model) return { ok: false, kind: 'none', reason: 'dsh 还没有选默认模型' }
  // dsh's DeepSeek account route signs in with the DeepSeek account (no API key); its
  // credential is released per request by dsh (ctx.deepseekAuth since 0.2.3) and a separate
  // process such as Hindsight cannot use it.
  if (/^deepseek-account$/i.test(sel.provider)) {
    return { ok: false, kind: 'account', reason: 'dsh 用 DeepSeek 账号登录（不是 API Key），记忆服务借用不了', dshProvider: sel.provider,
      llm: { ...toHindsightLlm({ provider: sel.provider, model: sel.model, baseURL: '' }), api_key: '' } }
  }
  const llm = svc(ctx, 'llm')
  const route = llm?.listConfigurableProviders?.().find((p) => p.provider === sel.provider)
  let baseURL = route?.defaultBaseURL || ''
  for (const name of route?.baseURLEnv || []) if (env[name]) { baseURL = env[name]; break }
  let keyRef = route?.nativeAuth?.env?.[0] || ''
  try {
    const desc = svc(ctx, 'settings')?.describe?.({ redactSecrets: true })?.find((d) => d.ns === route?.settingsNs)
    const prof = at(desc?.value, route?.settingsPath)
    if (prof?.baseURL) baseURL = prof.baseURL
    if (typeof prof?.apiKeyEnv === 'string' && prof.apiKeyEnv) keyRef = prof.apiKeyEnv
    else if (typeof prof?.connection?.apiKeyEnv === 'string') keyRef = prof.connection.apiKeyEnv
  } catch { /* settings optional */ }
  const mapped = toHindsightLlm({ provider: sel.provider, model: sel.model, baseURL })
  let apiKey = ''
  let keySource = ''
  if (keyRef) {
    const creds = svc(ctx, 'credentials')
    try {
      const hit = creds?.resolve ? await creds.resolve(keyRef) : (env[keyRef] ? { value: env[keyRef], source: 'env' } : undefined)
      if (hit?.value) { apiKey = hit.value; keySource = String(hit.source || 'credentials') }
    } catch { /* unresolvable reference */ }
  }
  return {
    ok: !!apiKey,
    kind: apiKey ? undefined : 'nokey',
    reason: apiKey ? undefined : (keyRef ? `dsh 里没有设置 ${keyRef}` : 'dsh 的这个模型没有可借用的 API Key'),
    dshProvider: sel.provider,
    keyRef,
    keySource,
    llm: { ...mapped, api_key: apiKey }
  }
}

/**
 * SiliconFlow model the extraction LLM falls back to when dsh's own model cannot be used.
 * Listed as free on https://siliconflow.cn/pricing (checked 2026-11-25: `Qwen2.5-7B-Instruct
 * (Free)`); non-reasoning, 32k context, returns strict JSON fast (~2 s per short extraction).
 * XingChenAGI/Xing4.0-29B is free too but reasons first (57 s, empty content at 300 tokens).
 */
export const FALLBACK_LLM = { provider: 'openai', base_url: 'https://api.siliconflow.cn/v1', model: 'Qwen/Qwen2.5-7B-Instruct' }

const SILICONFLOW_HOST = /(^|\.)siliconflow\.(cn|com)$/i
const hostOf = (u) => { try { return new URL(String(u)).hostname } catch { return '' } }
export const isSiliconflowUrl = (u) => SILICONFLOW_HOST.test(hostOf(u))

/**
 * A SiliconFlow key the plugin already holds: the embedding / reranker / custom LLM channel
 * when it points at SiliconFlow (the default setup uses one SiliconFlow key for both), the
 * Hindsight variables in the plugin .env, then SILICONFLOW_API_KEY from the environment.
 * Never returns where nothing is set; the key value is only handed to the local server.
 * @returns {{ key: string, source: string, base_url: string } | null}
 */
export function siliconflowKey(config = {}, { env = process.env, dotenv = {} } = {}) {
  const real = (v) => typeof v === 'string' && v.trim().length > 8 && !/（已设置）|^sk-x+$/i.test(v) ? v.trim() : ''
  for (const ch of ['embedding', 'reranker', 'llm']) {
    const c = config[ch] || {}
    if (ch === 'llm' && config.llm?.mode === 'follow') continue
    if (isSiliconflowUrl(c.base_url) && real(c.api_key)) return { key: real(c.api_key), source: ch, base_url: String(c.base_url).replace(/\/+$/, '') }
  }
  const emb = config.embedding || {}
  const embVar = `HINDSIGHT_API_EMBEDDINGS_${String(emb.provider || 'openai').toUpperCase()}_API_KEY`
  if (isSiliconflowUrl(emb.base_url) && real(dotenv[embVar])) return { key: real(dotenv[embVar]), source: 'embedding', base_url: String(emb.base_url).replace(/\/+$/, '') }
  if (real(dotenv.HINDSIGHT_API_RERANKER_SILICONFLOW_API_KEY)) return { key: real(dotenv.HINDSIGHT_API_RERANKER_SILICONFLOW_API_KEY), source: 'reranker', base_url: String(dotenv.HINDSIGHT_API_RERANKER_SILICONFLOW_BASE_URL || FALLBACK_LLM.base_url).replace(/\/+$/, '') }
  if (real(env.SILICONFLOW_API_KEY)) return { key: real(env.SILICONFLOW_API_KEY), source: 'env', base_url: FALLBACK_LLM.base_url }
  return null
}

/**
 * Can Hindsight actually use this LLM? One tiny chat request (8 output tokens) with the
 * resolved key, the same call extraction makes. Only clear answers count as unusable:
 * 401/403 (key revoked or wrong), 402 (no balance), 404 / "model" 400s (model gone), and a
 * loopback relay that does not answer. Rate limits, 5xx and remote network errors are
 * transient or may be a proxy only Hindsight uses, so they keep the model.
 * @returns {Promise<{ ok: boolean, kind?: 'auth'|'balance'|'model'|'unreachable', reason?: string, status?: number, skipped?: boolean }>}
 */
export async function probeLlmUsable(llm, { fetchImpl = globalThis.fetch, timeoutMs = 20000 } = {}) {
  const provider = String(llm?.provider || '').toLowerCase()
  const base = String(llm?.base_url || '').replace(/\/+$/, '')
  if (!fetchImpl || !llm?.model || !['openai', 'deepseek', 'anthropic'].includes(provider)) return { ok: true, skipped: true }
  const root = base || (provider === 'deepseek' ? 'https://api.deepseek.com' : provider === 'anthropic' ? 'https://api.anthropic.com' : '')
  if (!root) return { ok: true, skipped: true }
  const anthropic = provider === 'anthropic'
  const url = anthropic ? `${root.replace(/\/v1$/, '')}/v1/messages` : `${root}/chat/completions`
  const headers = { 'content-type': 'application/json', accept: 'application/json' }
  if (anthropic) { headers['x-api-key'] = llm.api_key || ''; headers['anthropic-version'] = '2023-06-01' } else headers.authorization = `Bearer ${llm.api_key || ''}`
  const body = { model: llm.model, max_tokens: 8, messages: [{ role: 'user', content: 'ping' }] }
  if (!anthropic) body.temperature = 0
  let res
  try {
    res = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs), redirect: 'error' })
  } catch (error) {
    const code = error?.cause?.code || error?.code || error?.name || 'error'
    let loop = false
    try { loop = /^(localhost|127(?:\.\d{1,3}){3}|\[?::1\]?|0\.0\.0\.0)$/i.test(new URL(url).hostname) } catch { /* bad url */ }
    return loop ? { ok: false, kind: 'unreachable', reason: `模型地址 ${hostOf(url)} 连不上（${code}）` } : { ok: true, skipped: true, reason: `网络不通（${code}）` }
  }
  let text = ''
  try { text = (await res.text()).slice(0, 400) } catch { /* body optional */ }
  const s = res.status
  if (s === 401 || s === 403) return { ok: false, kind: 'auth', status: s, reason: `密钥无效或已失效（HTTP ${s}）` }
  if (s === 402 || /insufficient.?balance|余额不足/i.test(text)) return { ok: false, kind: 'balance', status: s, reason: `账户余额不足（HTTP ${s}）` }
  if (s === 404 || (s === 400 && /model/i.test(text) && /not.?(exist|found|support)|invalid|unknown|不存在/i.test(text))) return { ok: false, kind: 'model', status: s, reason: `模型「${llm.model}」不可用（HTTP ${s}）` }
  return { ok: true, status: s }
}
