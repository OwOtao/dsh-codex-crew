import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { resolveConfig, DEFAULTS, resolveDataDir } from '../src/config.js'
import { probeHost, HOST_SURFACE } from '../src/compat.js'
import { makeFakeCtx } from './helpers/fake-host.mjs'

test('resolveConfig fills defaults and ignores junk', () => {
  const c = resolveConfig(undefined)
  assert.deepEqual(c, { ...DEFAULTS })
  const d = resolveConfig({ sandbox: 'root-shell', idleTimeoutMinutes: 'oops', maxEvents: 1e9 })
  assert.equal(d.sandbox, DEFAULTS.sandbox)
  assert.equal(d.idleTimeoutMinutes, DEFAULTS.idleTimeoutMinutes)
  assert.equal(d.maxEvents, 1000)
})

test('resolveConfig clamps timeouts and keeps idle <= maxDuration', () => {
  const c = resolveConfig({ idleTimeoutMinutes: 30, maxDurationMinutes: 5 })
  assert.equal(c.idleTimeoutMinutes, 30)
  assert.equal(c.maxDurationMinutes, 30)
  assert.equal(resolveConfig({ idleTimeoutMinutes: 999 }).idleTimeoutMinutes, 240)
  assert.equal(resolveConfig({ model: '  gpt-x  ' }).model, 'gpt-x')
  assert.equal(resolveConfig({ guidance: false }).guidance, false)
})

test('resolveDataDir prefers config, then DSH_HOME, then profile dir, then ~/.dsh', () => {
  const noDrive = (p) => path.normalize(p).replace(/^[A-Za-z]:/, '')
  assert.equal(resolveDataDir({ dataDir: '/x/y' }), '/x/y')
  // DSH_HOME wins when the host exports it
  assert.equal(noDrive(resolveDataDir({ dataDir: '' }, { DSH_HOME: '/home/u/.dsh' }, '/ignored')), path.join('/home/u/.dsh', 'codex-crew'))
  // Desktop host: DSH_PROFILE_DIR is <home>/profiles/<name>
  assert.equal(noDrive(resolveDataDir({ dataDir: '' }, { DSH_PROFILE_DIR: '/home/u/.dsh/profiles/desktop' }, '/ignored')), path.join('/home/u/.dsh', 'codex-crew'))
  // neither env var: ~/.dsh/codex-crew (regression: once resolved to ~/codex-crew)
  assert.equal(resolveDataDir({ dataDir: '' }, {}, '/home/u'), path.join('/home/u', '.dsh', 'codex-crew'))
  assert.ok(resolveDataDir({ dataDir: '' }, {}, '/home/u').includes('.dsh'))
})

test('probeHost reports ok for the 0.3.0-rc.4-shaped context', () => {
  const { ctx } = makeFakeCtx()
  const report = probeHost(ctx)
  assert.equal(report.status, 'ok')
  assert.equal(report.missingCore.length, 0)
  assert.equal(report.services.length, HOST_SURFACE.length)
  assert.ok(report.services.every((s) => s.status === 'ok'))
})

test('probeHost degrades gracefully when optional services disappear', () => {
  const { ctx } = makeFakeCtx({ omit: ['systemPrompt'] })
  const report = probeHost(ctx)
  assert.equal(report.status, 'degraded')
  const sp = report.services.find((s) => s.service === 'systemPrompt')
  assert.equal(sp.status, 'absent')
  assert.deepEqual(sp.missing, ['context'])
  assert.ok(sp.impact.length > 0)
})

test('probeHost flags a partial service (member renamed)', () => {
  const { ctx } = makeFakeCtx()
  ctx.get('workingDirectory').get = undefined
  const report = probeHost(ctx)
  assert.equal(report.status, 'degraded')
  assert.equal(report.services.find((s) => s.service === 'workingDirectory').status, 'partial')
})

test('probeHost reports incompatible when tools.register is missing', () => {
  const { ctx } = makeFakeCtx({ omit: ['tools'] })
  const report = probeHost(ctx)
  assert.equal(report.status, 'incompatible')
  assert.equal(report.services.find((s) => s.service === 'tools').status, 'absent')
})
