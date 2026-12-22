/**
 * Plugin configuration: defaults, validation, and normalization.
 *
 * Keep this file dependency-free. The profile overrides these values from its
 * own cordis.patch.yml under the `codex-crew` row; unknown keys are ignored so
 * an older plugin never crashes on a newer profile (and vice versa).
 */

import path from 'node:path'
import os from 'node:os'

export const PLUGIN_NAME = 'dsh-codex-crew'
export const PLUGIN_VERSION = '0.1.0'

export const SANDBOX_MODES = Object.freeze(['read-only', 'workspace-write', 'danger-full-access'])

export const DEFAULTS = Object.freeze({
  /** Executable name or absolute path of the Codex CLI. */
  codexPath: 'codex',
  /** Optional `-m <model>` passed to Codex. Empty string = Codex's own default. */
  model: '',
  /** Codex sandbox for NEW sessions (resume keeps the thread's original sandbox). */
  sandbox: 'workspace-write',
  /** Kill Codex after this many minutes with no stdout/stderr output. */
  idleTimeoutMinutes: 10,
  /** Hard total wall-clock limit for one Codex run, in minutes. */
  maxDurationMinutes: 120,
  /** How many timeline events are kept per attempt for the manager to inspect. */
  maxEvents: 120,
  /** Override the directory under which Codex runs. Empty = the session's cwd. */
  cwd: '',
  /** Where mission JSON files live. Empty = $DSH_HOME/codex-crew (or ~/.dsh/codex-crew). */
  dataDir: '',
  /** Inject the short workflow hint into the runtime context. */
  guidance: true,
})

function numberIn(value, fallback, min, max) {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

function nonEmptyString(value, fallback) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
}

/**
 * Normalize a raw row config into a complete, bounded config object.
 * Never throws for a malformed value: out-of-range / wrong-typed values fall
 * back to the default, so a profile edit cannot brick the plugin.
 */
export function resolveConfig(raw) {
  const input = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const idle = numberIn(input.idleTimeoutMinutes, DEFAULTS.idleTimeoutMinutes, 0.25, 240)
  const maxDuration = numberIn(input.maxDurationMinutes, DEFAULTS.maxDurationMinutes, 0.5, 480)
  const sandbox = SANDBOX_MODES.includes(input.sandbox) ? input.sandbox : DEFAULTS.sandbox
  return {
    codexPath: nonEmptyString(input.codexPath, DEFAULTS.codexPath),
    model: typeof input.model === 'string' ? input.model.trim() : DEFAULTS.model,
    sandbox,
    idleTimeoutMinutes: idle,
    maxDurationMinutes: Math.max(maxDuration, idle),
    maxEvents: Math.round(numberIn(input.maxEvents, DEFAULTS.maxEvents, 5, 1000)),
    cwd: nonEmptyString(input.cwd, DEFAULTS.cwd),
    dataDir: nonEmptyString(input.dataDir, DEFAULTS.dataDir),
    guidance: input.guidance !== false,
  }
}

/**
 * Where mission files live, in priority order:
 *   1. `config.dataDir`
 *   2. `$DSH_HOME/codex-crew`
 *   3. `<parent of $DSH_PROFILE_DIR>/codex-crew` — profile dir is `<home>/profiles/<name>`
 *   4. `~/.dsh/codex-crew`
 *
 * Note: the DSH Desktop host process does not always export DSH_HOME to its
 * own environment (shell tools get it, the Electron host may not), which is
 * why the profile-dir and homedir fallbacks exist and all land on the same
 * `~/.dsh/codex-crew` on a standard install.
 */
export function resolveDataDir(config, env = process.env, homedir = os.homedir()) {
  if (config && typeof config.dataDir === 'string' && config.dataDir.trim() !== '') return config.dataDir.trim()
  const nonEmpty = (v) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null)
  const dshHome = nonEmpty(env.DSH_HOME)
  const profileDir = nonEmpty(env.DSH_PROFILE_DIR)
  let base
  if (dshHome) base = dshHome
  else if (profileDir) base = path.resolve(profileDir, '..', '..')
  else base = path.join(homedir, '.dsh')
  return path.join(base, 'codex-crew')
}
