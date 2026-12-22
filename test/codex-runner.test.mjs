import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CODEX_TESTED_VERSION,
  buildCodexArgs,
  collectGitEvidence,
  probeCodexVersion,
  quoteWindowsArg,
  runCodex,
} from '../src/codex-runner.js'
import { createEventState, ingestJsonLine, reduceCodexEvent } from '../src/codex-events.js'
import { tempDir } from './helpers/fake-host.mjs'
import fs from 'node:fs'
import path from 'node:path'

const isWindows = process.platform === 'win32'

test('buildCodexArgs: initial run reads prompt from stdin and pins cwd + sandbox', () => {
  const args = buildCodexArgs({ mode: 'initial', cwd: 'C:\\work dir', model: 'gpt-x', sandbox: 'workspace-write', lastMessageFile: 'C:\\tmp\\last.txt' })
  assert.deepEqual(args, ['exec', '--json', '--skip-git-repo-check', '-m', 'gpt-x', '-C', 'C:\\work dir', '-s', 'workspace-write', '-o', 'C:\\tmp\\last.txt', '-'])
})

test('buildCodexArgs: resume targets the thread and omits unsupported -C/-s', () => {
  const args = buildCodexArgs({ mode: 'resume', threadId: '019-thread', cwd: '/w', model: '', sandbox: 'danger-full-access', lastMessageFile: '/tmp/last.txt' })
  assert.deepEqual(args, ['exec', 'resume', '--json', '--skip-git-repo-check', '-o', '/tmp/last.txt', '019-thread', '-'])
  assert.throws(() => buildCodexArgs({ mode: 'resume', threadId: '', cwd: '/w', lastMessageFile: '/x' }))
  assert.equal(CODEX_TESTED_VERSION, '0.179.0')
})

test('quoteWindowsArg quotes spaces and trailing backslashes', () => {
  assert.equal(quoteWindowsArg('plain'), 'plain')
  assert.equal(quoteWindowsArg('C:\\Program Files\\Codex'), '"C:\\Program Files\\Codex"')
  assert.equal(quoteWindowsArg('a b\\'), '"a b\\\\"')
})

test('event reducer: thread id, final message, command timeline, usage, non-fatal notices', () => {
  const s = createEventState()
  const lines = [
    '{"type":"thread.started","thread_id":"01a29be5-6a13"}',
    '{"type":"item.completed","item":{"id":"i0","type":"error","message":"Codex is ignoring 7 unrecognized configuration settings"}}',
    '{"type":"turn.started"}',
    '{"type":"item.completed","item":{"id":"i1","type":"reasoning","text":"thinking"}}',
    '{"type":"item.completed","item":{"id":"i2","type":"command_execution","command":"npm test","exit_code":0}}',
    '{"type":"item.completed","item":{"id":"i3","type":"file_change","changes":[{"path":"src/a.js","kind":"update"}]}}',
    '{"type":"item.completed","item":{"id":"i4","type":"agent_message","text":"Implemented X, tests pass."}}',
    '{"type":"turn.completed","usage":{"input_tokens":100,"output_tokens":20}}',
  ]
  for (const line of lines) assert.equal(ingestJsonLine(s, line), true)
  assert.equal(s.threadId, '01a29be5-6a13')
  assert.equal(s.finalMessage, 'Implemented X, tests pass.')
  assert.deepEqual(s.usage, { input_tokens: 100, output_tokens: 20 })
  assert.equal(s.turnCompleted, true)
  assert.equal(s.turnFailed, false)
  assert.deepEqual(s.changedFiles, ['src/a.js'])
  assert.equal(s.notices.length, 1, 'warning is non-fatal')
  assert.deepEqual(s.timeline.map((e) => e.kind), ['notice', 'command', 'file_change', 'message'])
  assert.match(s.timeline[1].text, /npm test → exit 0/)
})

test('event reducer: unknown events are counted, never throw; garbage lines ignored', () => {
  const s = createEventState()
  assert.equal(ingestJsonLine(s, 'not json at all'), false)
  assert.equal(ingestJsonLine(s, ''), false)
  assert.equal(ingestJsonLine(s, '[1,2,3]'), false)
  reduceCodexEvent(s, { type: 'future.event', payload: 1 })
  reduceCodexEvent(s, { type: 'item.completed', item: { type: 'future_item_kind', data: { a: 1 } } })
  assert.equal(s.unknownTypes['future.event'], 1)
  assert.equal(s.timeline.at(-1).kind, 'other')
  assert.equal(s.finalMessage, '')
})

test('event reducer: turn.failed records the failure message', () => {
  const s = createEventState()
  reduceCodexEvent(s, { type: 'turn.failed', error: { message: 'model unavailable' } })
  assert.equal(s.turnFailed, true)
  assert.equal(s.failureMessage, 'model unavailable')
})

test('event reducer: timeline is bounded by maxEvents', () => {
  const s = createEventState()
  for (let i = 0; i < 20; i++) reduceCodexEvent(s, { type: 'item.completed', item: { type: 'agent_message', text: `m${i}` } }, 5)
  assert.equal(s.timeline.length, 5)
  assert.equal(s.timeline.at(-1).text, 'm19')
  assert.equal(s.finalMessage, 'm19')
})

/**
 * A real executable that behaves like a Codex CLI for runner-level tests:
 * a POSIX shebang script, or a .cmd shim on Windows (same launch path as the
 * real npm-installed codex.cmd).
 */
function fakeCodexCli(dir, body) {
  if (isWindows) {
    const js = path.join(dir, 'fake-codex.mjs')
    fs.writeFileSync(js, body, 'utf8')
    const cmd = path.join(dir, 'fake-codex.cmd')
    fs.writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${js}" %*\r\n`, 'utf8')
    return cmd
  }
  const file = path.join(dir, 'fake-codex.mjs')
  fs.writeFileSync(file, `#!/usr/bin/env node\n${body}`, 'utf8')
  fs.chmodSync(file, 0o755)
  return file
}

test('runCodex (real process): collects JSONL, thread id, and sends a 300 KB prompt through stdin', async () => {
  const dir = tempDir()
  const cli = fakeCodexCli(
    dir,
    [
      'const lines = [',
      '  {type:"thread.started",thread_id:"tid-123"},',
      '  {type:"item.completed",item:{type:"agent_message",text:"hello from fake codex"}},',
      '  {type:"turn.completed",usage:{input_tokens:1,output_tokens:2}},',
      '];',
      'for (const l of lines) process.stdout.write(JSON.stringify(l)+"\\n");',
      'let prompt=""; for await (const c of process.stdin) prompt += c;',
      'if (!prompt.includes("EXPECTED PROMPT")) { console.error("prompt not received"); process.exit(3); }',
      'process.exit(0);',
    ].join('\n'),
  )
  let announced = null
  const r = await runCodex({
    codexPath: cli,
    cwd: dir,
    prompt: 'EXPECTED PROMPT'.padEnd(300000, ' x'),
    onThreadId: (id) => { announced = id },
    idleTimeoutMs: 5000,
    maxDurationMs: 10000,
  })
  assert.equal(r.ok, true, r.error)
  assert.equal(r.exitCode, 0)
  assert.equal(r.threadId, 'tid-123')
  assert.equal(r.finalMessage, 'hello from fake codex')
  assert.equal(announced, 'tid-123')
  assert.deepEqual(r.usage, { input_tokens: 1, output_tokens: 2 })
})

test('runCodex (real process): non-zero exit is failed and keeps stderr tail', async () => {
  const dir = tempDir()
  const cli = fakeCodexCli(dir, 'process.stderr.write("boom: auth missing"); process.exit(2);')
  const r = await runCodex({ codexPath: cli, cwd: dir, prompt: 'x', idleTimeoutMs: 5000, maxDurationMs: 10000 })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'exit')
  assert.equal(r.exitCode, 2)
  assert.match(r.error, /boom: auth missing/)
})

test('runCodex (real process): turn.failed yields ok=false even with exit 0', async () => {
  const dir = tempDir()
  const cli = fakeCodexCli(dir, 'console.log(JSON.stringify({type:"turn.failed",error:{message:"overloaded"}})); process.exit(0);')
  const r = await runCodex({ codexPath: cli, cwd: dir, prompt: 'x', idleTimeoutMs: 5000, maxDurationMs: 10000 })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'turn-failed')
  assert.match(r.error, /overloaded/)
})

test('runCodex (real process): idle timeout kills the process and reports the reason', async () => {
  const dir = tempDir()
  const cli = fakeCodexCli(dir, 'console.log(JSON.stringify({type:"thread.started",thread_id:"tid-slow"})); process.stdin.resume(); setTimeout(()=>process.exit(0), 30000);')
  const started = Date.now()
  const r = await runCodex({ codexPath: cli, cwd: dir, prompt: 'x', idleTimeoutMs: 500, maxDurationMs: 10000 })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'idle-timeout')
  assert.equal(r.threadId, 'tid-slow', 'thread id survives the timeout for resume')
  assert.ok(Date.now() - started < 9000)
})

test('runCodex (real process): max duration kills an output-spewing process', async () => {
  const dir = tempDir()
  const cli = fakeCodexCli(dir, 'process.stdout.write(JSON.stringify({type:"thread.started",thread_id:"tid-chatty"})+"\\n"); setInterval(()=>process.stdout.write("   \\n"),50);')
  const r = await runCodex({ codexPath: cli, cwd: dir, prompt: 'x', idleTimeoutMs: 5000, maxDurationMs: 700 })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'max-duration')
})

test('runCodex (real process): abort signal kills the process tree promptly', async () => {
  const dir = tempDir()
  const cli = fakeCodexCli(dir, 'console.log(JSON.stringify({type:"thread.started",thread_id:"tid-abort"})); process.stdin.resume(); setTimeout(()=>process.exit(0), 30000);')
  const ac = new AbortController()
  setTimeout(() => ac.abort(), 300)
  const started = Date.now()
  const r = await runCodex({ codexPath: cli, cwd: dir, prompt: 'x', idleTimeoutMs: 5000, maxDurationMs: 10000, signal: ac.signal })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'aborted')
  assert.equal(r.threadId, 'tid-abort')
  assert.ok(Date.now() - started < 9000)
})

test('runCodex (real process): missing executable is reported as a spawn failure', async () => {
  const r = await runCodex({ codexPath: path.join(tempDir(), 'definitely-not-codex'), cwd: tempDir(), prompt: '', idleTimeoutMs: 1000, maxDurationMs: 5000 })
  assert.equal(r.ok, false)
  // POSIX: spawn emits ENOENT (spawn-error). Windows: cmd.exe exits non-zero.
  assert.ok(['spawn-error', 'exit'].includes(r.reason), `unexpected reason ${r.reason}`)
  assert.match(r.error, /ENOENT|not found|无法启动|exit code|退出码/i)
})

test('runCodex: pre-aborted signal never spawns', async () => {
  const ac = new AbortController()
  ac.abort()
  const r = await runCodex({ codexPath: 'definitely-not-codex', args: [], cwd: tempDir(), prompt: 'x', signal: ac.signal })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'aborted')
})

test('probeCodexVersion reads the first version line', async () => {
  const dir = tempDir()
  const cli = fakeCodexCli(dir, 'console.log("codex-cli 9.8.7");')
  const ok = await probeCodexVersion(cli)
  assert.equal(ok.available, true)
  assert.equal(ok.version, 'codex-cli 9.8.7')
  const missing = await probeCodexVersion(path.join(dir, 'nope'))
  assert.equal(missing.available, false)
  assert.ok(missing.error.length > 0)
})

test('collectGitEvidence reports vcs none outside a repository', async () => {
  const evidence = await collectGitEvidence(tempDir())
  assert.deepEqual(evidence, { vcs: 'none' })
})
