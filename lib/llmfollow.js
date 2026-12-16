/**
 * 「和 dsh 用同一个」 (llm.mode=follow): decide which LLM the local Hindsight extracts with.
 *
 * 1. dsh's default model through official services (lib/host.js resolveDshDefaultLlm).
 * 2. One tiny chat request with that model and key (probeLlmUsable): a revoked key (401/403),
 *    no balance (402), a model the API no longer serves (404) or a dead loopback relay make it
 *    unusable. So do a missing key and dsh's DeepSeek *account* sign-in, whose credential only
 *    dsh itself can use.
 * 3. Unusable + llm.fallback=siliconflow (default): the free SiliconFlow model
 *    (FALLBACK_LLM, Qwen/Qwen2.5-7B-Instruct) with the SiliconFlow key the plugin already holds
 *    for embedding/reranking. It is probed too; no key or a failing probe = raw chunks only
 *    (provider none), exactly the pre-0.2 behaviour.
 * Keys are only returned to be injected into the local server's environment (never persisted).
 * @module lib/llmfollow
 */
import { FALLBACK_LLM, isSiliconflowUrl, probeLlmUsable, resolveDshDefaultLlm, siliconflowKey } from './host.js'
import { probeLlmReachable } from './llmprobe.js'

/** Signature of dsh's selection (no network): a change relaunches the local server. */
export function followSignature(r) {
  return r?.llm ? `${r.llm.provider}|${r.llm.base_url}|${r.llm.model}|${r.keyRef}|${r.ok}` : `none|${r?.reason || ''}`
}

/**
 * @param {object} ctx cordis context (services looked up lazily)
 * @param {object} config resolved plugin config (llm.fallback, llm.fallback_model, channel keys)
 * @param {{ fetchImpl?: Function, env?: object, dotenv?: object, resolve?: Function, probe?: Function, reach?: Function }} o
 * @returns {Promise<{ llm: object|null, status: object, signature: string, dsh: object }>}
 *   llm = { provider, base_url, model, api_key } to use, or null for raw chunks only
 */
export async function decideFollowLlm(ctx, config, o = {}) {
  const { fetchImpl = globalThis.fetch, env = process.env, dotenv = {} } = o
  const resolve = o.resolve || resolveDshDefaultLlm
  const probe = o.probe || probeLlmUsable
  const reach = o.reach || probeLlmReachable
  const r = await resolve(ctx).catch((error) => ({ ok: false, kind: 'error', reason: String(error?.message || error) }))
  const signature = followSignature(r)
  const dshModel = r.llm ? { provider: r.llm.provider, base_url: r.llm.base_url, model: r.llm.model } : null
  let problem
  if (r.ok) {
    const u = await probe(r.llm, { fetchImpl }).catch(() => ({ ok: true, skipped: true }))
    if (u.ok) {
      // A loopback relay that is up but refusing under load recovers: warn only.
      const lp = await reach(r.llm.base_url, { fetchImpl }).catch(() => ({ ok: true }))
      return {
        llm: { provider: r.llm.provider, base_url: r.llm.base_url, model: r.llm.model, api_key: r.llm.api_key },
        status: { mode: 'follow', effective: `${r.llm.provider}/${r.llm.model}`, dshProvider: r.dshProvider, keyRef: r.keyRef, keySource: r.keySource, warning: lp.ok ? '' : (lp.reason || '') },
        signature, dsh: r
      }
    }
    problem = { kind: u.kind, reason: u.reason }
  } else {
    problem = { kind: r.kind || 'nokey', reason: r.reason || '' }
  }
  const base = { mode: 'follow', fallback: true, kind: problem.kind, reason: problem.reason, dshProvider: r.dshProvider, keyRef: r.keyRef, suggested: dshModel }
  if (config?.llm?.fallback !== 'none') {
    const sk = siliconflowKey(config, { env, dotenv })
    if (sk) {
      const fb = { provider: FALLBACK_LLM.provider, base_url: isSiliconflowUrl(sk.base_url) ? sk.base_url : FALLBACK_LLM.base_url, model: config?.llm?.fallback_model || FALLBACK_LLM.model, api_key: sk.key }
      const fu = await probe(fb, { fetchImpl }).catch(() => ({ ok: true, skipped: true }))
      if (fu.ok) {
        return { llm: fb, status: { ...base, effective: `${fb.provider}/${fb.model}`, fallbackTo: 'siliconflow', fallbackModel: fb.model, fallbackKeySource: sk.source }, signature, dsh: r }
      }
      return { llm: null, status: { ...base, effective: 'none', fallbackTo: 'none', fallbackError: `硅基流动备用模型 ${fb.model} 也用不了：${fu.reason || ''}` }, signature, dsh: r }
    }
    return { llm: null, status: { ...base, effective: 'none', fallbackTo: 'none', fallbackError: '没有找到硅基流动密钥，无法改用免费模型' }, signature, dsh: r }
  }
  return { llm: null, status: { ...base, effective: 'none', fallbackTo: 'none' }, signature, dsh: r }
}

/** Hindsight operation errors that point at the extraction LLM itself (re-check dsh's model). */
export function llmSuspect(message = '') {
  const m = String(message)
  return /\b40[123]\b|insufficient.?balance|余额不足|token is invalid|invalid.?(api.?)?key|authentication|unauthori[sz]ed|model.{0,40}(not.?(exist|found)|does not exist)/i.test(m) &&
    !/embed|rerank|20015|dimension/i.test(m)
}
