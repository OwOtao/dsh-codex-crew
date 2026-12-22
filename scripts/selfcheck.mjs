#!/usr/bin/env node
/**
 * Offline self-check for dsh-codex-crew.
 *
 *   node scripts/selfcheck.mjs            # human-readable report
 *   node scripts/selfcheck.mjs --json     # machine-readable
 *
 * It loads the plugin in a synthetic Cordis-like context (no DSH process, no
 * network, no token spend), validates manifest / patch / locales / icon /
 * registrations, and enforces the maintenance boundary: only src/compat.js may
 * touch the host context. Exit code 1 means something must be fixed.
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import { TESTED_DSH_VERSION, probeHost } from '../src/compat.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const asJson = process.argv.includes('--json')
const results = []
let failed = 0

function check(name, fn) {
  try {
    const detail = fn()
    results.push({ name, ok: true, detail: detail ?? '' })
  } catch (err) {
    failed += 1
    results.push({ name, ok: false, detail: err?.message ?? String(err) })
  }
}

function assert(cond, message) {
  if (!cond) throw new Error(message)
}

const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8')
const exists = (rel) => fs.existsSync(path.join(root, rel))

let pkg
check('manifest: package.json parses and declares a DSH bundle', () => {
  pkg = JSON.parse(read('package.json'))
  assert(pkg.name === 'dsh-codex-crew', 'unexpected package name')
  assert(/^\d+\.\d+\.\d+/.test(pkg.version), 'version missing')
  assert(pkg.type === 'module', 'type must be module')
  assert(typeof pkg.engines?.dsh === 'string' && pkg.engines.dsh.startsWith('^0.3.0'), 'engines.dsh should pin the tested 0.3.0 line')
  assert(pkg.dsh?.bundle?.patch === './cordis.patch.yml', 'dsh.bundle.patch missing')
  for (const exp of ['.', './locale/*.json', './icon', './package.json']) assert(pkg.exports?.[exp], `exports missing ${exp}`)
  for (const rel of ['index.js', 'src', 'cordis.patch.yml', 'locale', 'icon.svg', 'README.md', 'UPGRADE.md']) {
    assert(pkg.files?.includes(rel), `files[] missing ${rel}`)
  }
  return `${pkg.name}@${pkg.version} engines.dsh=${pkg.engines.dsh}`
})

check('patch: inserts a uniquely-named row pointing at this package', () => {
  const text = read('cordis.patch.yml')
  assert(text.includes('- insert:'), 'insert block missing')
  assert(/id:\s*codex-crew\b/.test(text), 'row id codex-crew missing')
  assert(new RegExp(`name:\\s*['"]?${pkg?.name ?? 'dsh-codex-crew'}['"]?`).test(text), 'row name != package name')
  return 'row id=codex-crew'
})

check('locales: en + zh meta.title/description are complete', () => {
  const en = JSON.parse(read('locale/en.json'))
  const zh = JSON.parse(read('locale/zh.json'))
  for (const [lang, doc] of [['en', en], ['zh', zh]]) {
    assert(typeof doc.meta?.title === 'string' && doc.meta.title.length > 3, `${lang} title missing`)
    assert(typeof doc.meta?.description === 'string' && doc.meta.description.length > 40, `${lang} description too short`)
    assert(doc.meta.detail === undefined, `${lang}: meta.detail declared without a detail document`)
  }
  return `${en.meta.title} / ${zh.meta.title}`
})

check('icon: valid self-contained 36x36 SVG within limits', () => {
  const buf = fs.readFileSync(path.join(root, 'icon.svg'))
  assert(buf.length < 256 * 1024, 'icon exceeds 256 KiB')
  const text = buf.toString('utf8')
  assert(text.trimStart().startsWith('<svg'), 'not an svg')
  assert(/viewBox="0 0 36 36"/.test(text), 'viewBox must be 0 0 36 36')
  assert(/width="36"/.test(text) && /height="36"/.test(text), 'icon should be 36x36')
  for (const bad of ['<script', '<foreignObject', '<style', ' onload=', ' onclick=', '<image', '<text']) {
    assert(!text.includes(bad), `icon must not contain ${bad}`)
  }
  return `${buf.length} bytes`
})

function syntheticCtx() {
  const registered = new Map()
  const guidance = []
  const events = []
  const session = { id: 'selfcheck-session', cwd: root, header: { cwd: root } }
  const services = {
    tools: {
      register(tool) {
        if (registered.has(tool.name)) throw new Error(`duplicate tool ${tool.name}`)
        registered.set(tool.name, tool)
        return () => registered.delete(tool.name)
      },
    },
    systemPrompt: {
      context(input) {
        guidance.push(input)
        return () => {}
      },
    },
    sessions: { get: (id) => (id === session.id ? session : undefined) },
    workingDirectory: { get: (s) => s.cwd },
  }
  const ctx = {
    get: (key) => services[key],
    effect(fn) {
      const dispose = fn()
      events.push(dispose)
      return dispose
    },
    on(eventName, fn) {
      if (eventName === 'dispose') events.push(fn)
      return () => {}
    },
  }
  return { ctx, registered, guidance, events }
}

const mod = await import(pathToFileURL(path.join(root, 'index.js')).href)

check('entry: exports name, inject=["tools"], apply()', () => {
  assert(mod.name === 'codex-crew', 'export const name mismatch')
  assert(Array.isArray(mod.inject) && mod.inject.includes('tools'), 'inject must include tools')
  assert(typeof mod.apply === 'function', 'apply missing')
  return `name=${mod.name} inject=${mod.inject.join(',')}`
})

let registeredTools = []
check('registrations: five model tools + runtime hint on a healthy host', () => {
  const fake = syntheticCtx()
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TEMP || process.env.TMPDIR || '/tmp'), 'codex-crew-selfcheck-'))
  mod.apply(fake.ctx, { dataDir: path.join(tmp, 'data') })
  registeredTools = [...fake.registered.keys()]
  for (const name of ['codex_plan', 'codex_dispatch', 'codex_review', 'codex_status', 'codex_doctor']) {
    assert(fake.registered.has(name), `missing tool ${name}`)
  }
  for (const [name, tool] of fake.registered) {
    assert(typeof tool.description === 'string' && tool.description.length > 40, `${name}: weak description`)
    assert(tool.parameters?.type === 'object', `${name}: parameters must be a JSON Schema object`)
    assert(tool.output?.schema?.type === 'object', `${name}: output.schema missing`)
    const rendered = tool.output.render({}, { ok: true })
    assert(Array.isArray(rendered) && rendered[0]?.type === 'text', `${name}: output.render broken`)
  }
  assert(fake.registered.get('codex_dispatch').timeoutMs === undefined, 'dispatch must not declare a host timeout')
  assert(fake.guidance.length === 1 && fake.guidance[0].text.includes('codex_review'), 'workflow hint not registered')
  try {
    fs.rmSync(tmp, { recursive: true, force: true })
  } catch {
    /* temp dir only */
  }
  return registeredTools.join(', ')
})

check('compat: host capability probe reports ok', () => {
  const fake = syntheticCtx()
  const report = probeHost(fake.ctx)
  assert(report.status === 'ok', `unexpected status ${report.status}`)
  return `tested against DSH ${TESTED_DSH_VERSION}, ${report.services.length} services ok`
})

check('maintenance boundary: only src/compat.js touches the host context', () => {
  const offenders = []
  for (const dir of ['src', '.']) {
    const abs = path.join(root, dir)
    for (const name of fs.readdirSync(abs)) {
      if (!name.endsWith('.js')) continue
      const rel = dir === '.' ? name : `src/${name}`
      if (rel === 'src/compat.js') continue
      const text = fs.readFileSync(path.join(abs, name), 'utf8')
      const stripped = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
      if (/\bctx\.[A-Za-z_$]/.test(stripped)) offenders.push(rel)
    }
  }
  assert(offenders.length === 0, `host access outside compat.js: ${offenders.join(', ')}`)
  return '1 adapter file / 0 leaks'
})

let codexInfo = { available: false, version: null }
check('codex cli: probe `codex --version` (advisory)', () => {
  const r = spawnSync(process.env.CODEX_CREW_SELFCHECK_CODEX || 'codex', ['--version'], { encoding: 'utf8', timeout: 15000, shell: process.platform === 'win32' })
  if (r.status === 0 && r.stdout) {
    codexInfo = { available: true, version: r.stdout.trim().split(/\r?\n/)[0] }
    return codexInfo.version
  }
  return 'not found on PATH (advisory only; set codexPath in the plugin config)'
})

const report = { ok: failed === 0, checks: results, codex: codexInfo, tools: registeredTools }
if (asJson) {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
} else {
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? ` — ${r.detail}` : ''}`)
  console.log(failed === 0 ? '\nselfcheck ok' : `\n${failed} check(s) failed`)
}
process.exit(failed === 0 ? 0 : 1)
