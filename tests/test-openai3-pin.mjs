// openai 3.x (2026-12) uses httpx2 and breaks Hindsight 1.x at startup: installs pin openai<3.
import assert from 'node:assert/strict'
import { openaiSdkPins } from '../lib/lifecycle.js'
import { explainFailure } from '../lib/deploy.js'
import { planLocal } from '../lib/local.js'
import { resolveConfig } from '../lib/config.js'

assert.deepEqual(openaiSdkPins('hindsight-api-slim[embedded-db]==1.1.0'), ['openai<3'])
assert.deepEqual(openaiSdkPins('hindsight-api==1.3.2'), ['openai<3'])
assert.deepEqual(openaiSdkPins('hindsight-api==2.0.0'), [], 'only Hindsight 1.x is known to break')
assert.deepEqual(openaiSdkPins('hindsight-api==1.1.0', ['--trusted-host', 'x']), ['openai<3'])
assert.deepEqual(openaiSdkPins('hindsight-api==1.1.0', ['openai==2.40.0']), [], "the user's own openai pin wins")
console.log('ok - openai<3 pinned for Hindsight 1.x installs unless the user pinned openai')
const hint = explainFailure("TypeError: Invalid timeout: expected a number, `None`, a tuple or `httpx2.Timeout`, got <class 'httpx.Timeout'>.")
assert.match(hint, /openai 库太新/)
console.log('ok - startup failure explained in Chinese')
console.log('2 pass')
