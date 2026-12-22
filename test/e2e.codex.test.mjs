import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { apply } from '../index.js'
import { callTool, makeFakeCtx, tempDir } from './helpers/fake-host.mjs'

/**
 * Real Codex CLI end-to-end test. Opt-in because it spends tokens and needs an
 * authenticated `codex` on PATH:
 *
 *   CODEX_CREW_E2E=1 node --test --test-name-pattern "@e2e" test/e2e.codex.test.mjs
 *
 * It exercises exactly the production path: apply() → real runner → real
 * `codex exec` / `codex exec resume`, with a fake Cordis context only for the
 * DSH side (tools registration + session cwd).
 */
const enabled = process.env.CODEX_CREW_E2E === '1'

test('@e2e real Codex: plan → dispatch → manager rework → resume same thread → pass', { skip: !enabled, timeout: 420000 }, async () => {
  const dir = tempDir('codex-crew-e2e-')
  const { ctx, registered, guidance } = makeFakeCtx({ sessionId: 'session-e2e', cwd: dir })
  apply(ctx, {
    dataDir: path.join(dir, '.crew-data'),
    idleTimeoutMinutes: 4,
    maxDurationMinutes: 10,
    sandbox: 'workspace-write',
    maxEvents: 80,
  })
  const exec = (signal) => ({ signal, agent: { id: 'session-e2e' } })
  assert.equal(guidance.length, 1)

  const goal = `E2E ${Date.now()}: create a greeting file and confirm it`
  const plan = await callTool(registered, 'codex_plan', {
    goal,
    tasks: [
      {
        id: 'GREET',
        title: 'Create hello-crew.txt',
        brief:
          'In the current working directory create exactly one file named hello-crew.txt. Its content must be exactly one line: hello crew (no extra lines, no quotes). Do not modify anything else. In your final message confirm the relative path and the exact content you wrote.',
        acceptance: ['hello-crew.txt exists in the working directory', 'its content is exactly "hello crew"'],
      },
    ],
  }, exec(new AbortController().signal))
  assert.equal(plan.ok, true, plan.error)
  assert.equal(plan.cwd, dir)
  const file = path.join(dir, 'hello-crew.txt')

  // 1) First dispatch: new Codex thread, real sandbox workspace-write.
  const first = await callTool(registered, 'codex_dispatch', { task_id: 'GREET' }, exec(new AbortController().signal))
  assert.equal(first.error, null, `codex run error: ${first.error}`)
  assert.equal(first.ok, true, `codex run failed: ${JSON.stringify({ reason: first.reason, error: first.error, notices: first.notices })}`)
  assert.equal(first.mode, 'initial')
  assert.equal(first.status, 'delivered')
  assert.ok(typeof first.thread_id === 'string' && first.thread_id.length > 10, 'thread id captured for resume')
  assert.ok(fs.existsSync(file), 'Codex created the file')
  assert.equal(fs.readFileSync(file, 'utf8').trim(), 'hello crew')

  // 2) Manager review: acceptance technically met, but manager asks for an extra refinement → rework.
  const rework = await callTool(registered, 'codex_review', {
    task_id: 'GREET',
    verdict: 'rework',
    score: 70,
    summary: 'Original acceptance met, but the manager wants a status line added before sign-off.',
    criteria: [
      { criterion: 'hello-crew.txt exists in the working directory', passed: true, evidence: 'read hello-crew.txt' },
      { criterion: 'its content is exactly "hello crew"', passed: true, evidence: 'file content was "hello crew"' },
    ],
    feedback: 'Keep the first line exactly "hello crew". Append a second line whose exact text is: status: reviewed-by-manager. Change nothing else.',
  }, exec(new AbortController().signal))
  assert.equal(rework.ok, true, rework.error)
  assert.equal(rework.status, 'rework')

  // 3) Second dispatch must RESUME the same Codex thread and carry the feedback.
  const second = await callTool(registered, 'codex_dispatch', { task_id: 'GREET' }, exec(new AbortController().signal))
  assert.equal(second.ok, true, `resume failed: ${JSON.stringify({ reason: second.reason, error: second.error })}`)
  assert.equal(second.mode, 'resume')
  assert.equal(second.attempt, 2)
  assert.equal(second.thread_id, first.thread_id, 'resume reused the same Codex thread')
  assert.equal(second.status, 'delivered')
  const lines = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n').trim().split('\n')
  assert.deepEqual(lines, ['hello crew', 'status: reviewed-by-manager'])

  // 4) Manager reviews again with fresh evidence → pass.
  const pass = await callTool(registered, 'codex_review', {
    task_id: 'GREET',
    verdict: 'pass',
    score: 96,
    summary: 'Verified both lines in the file after the resumed fix.',
    criteria: [
      { criterion: 'hello-crew.txt exists in the working directory', passed: true, evidence: 'read hello-crew.txt' },
      { criterion: 'its content is exactly "hello crew"', passed: true, evidence: 'first line exact' },
      { criterion: 'status line follows the manager feedback', passed: true, evidence: 'second line is status: reviewed-by-manager' },
    ],
  }, exec(new AbortController().signal))
  assert.equal(pass.ok, true, pass.error)
  assert.equal(pass.status, 'accepted')

  const status = await callTool(registered, 'codex_status', { task_id: 'GREET' }, exec(new AbortController().signal))
  assert.equal(status.task.threadId, first.thread_id)
  assert.deepEqual(status.task.attempts.map((a) => [a.mode, a.status]), [['initial', 'ok'], ['resume', 'ok']])
  assert.equal(status.task.reviews.length, 2)
  assert.equal(status.task.attempts[1].summary.length > 0, true)

  const doctor = await callTool(registered, 'codex_doctor', {}, exec(new AbortController().signal))
  assert.equal(doctor.host.status, 'ok')
  assert.equal(doctor.codex.available, true)
  assert.match(doctor.codex.version, /codex-cli/i)
})
