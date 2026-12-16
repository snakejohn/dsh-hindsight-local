import { join } from 'node:path'

/** Never let an installed plugin's environment reach a write-capable test. */
export function isolatedTestEnv(env, root) {
  const out = {}
  for (const [key, value] of Object.entries(env)) {
    const upper = key.toUpperCase()
    if (/^(DSH_HINDSIGHT_|HINDSIGHT_)/.test(upper) && upper !== 'DSH_HINDSIGHT_SCHEMASTERY') continue
    if (['SILICONFLOW_API_KEY', 'DEEPSEEK_API_KEY', 'TEST_LLM_API_KEY', 'TEST_LLM_BASE_URL', 'OPENAI_API_KEY'].includes(upper)) continue
    out[key] = value
  }
  return {
    ...out,
    DSH_HINDSIGHT_PLUGIN_ROOT: root,
    DSH_HINDSIGHT_ENV_BACKUP: join(root, 'plugin.env'),
    DSH_HINDSIGHT_LOG_DIR: join(root, 'logs'),
    DSH_HINDSIGHT_RETAIN_STATE_DIR: join(root, 'state')
  }
}

export function isolateProcessEnv(root) {
  const env = isolatedTestEnv(process.env, root)
  for (const key of Object.keys(process.env)) if (!Object.hasOwn(env, key)) delete process.env[key]
  Object.assign(process.env, env)
}
