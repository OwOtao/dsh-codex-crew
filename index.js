/**
 * dsh-codex-crew — entry point.
 *
 * Thin composition root: resolve config → build the DSH host adapter (the only
 * DSH-coupled module, src/compat.js) → mount the runtime (tools + hint).
 *
 * No dependencies, no build step: this directory is loaded by Node ESM as-is.
 */

import { resolveConfig } from './src/config.js'
import { createHostAdapter } from './src/compat.js'
import { createRuntime } from './src/runtime.js'

export const name = 'codex-crew'
export const inject = ['tools']

export function apply(ctx, rawConfig = {}) {
  const config = resolveConfig(rawConfig)
  const host = createHostAdapter(ctx)
  const runtime = createRuntime({ config, host })
  runtime.mount()
  return runtime
}
