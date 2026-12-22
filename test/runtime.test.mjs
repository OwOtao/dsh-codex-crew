import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { apply } from '../index.js'
import { resolveConfig } from '../src/config.js'
import { callTool, makeFakeCtx, okResult, scriptedRunner, tempDir } from './helpers/fake-host.mjs'

function boot({ script = [], omit = [], session = 'session-test' } = {}) {
  const dir = tempDir()
  const fake = makeFakeCtx({ sessionId: session, cwd: dir, omit })
  const { runner, calls } = scriptedRunner(script)
  const config = resolveConfig({ dataDir: path.join(dir, 'data'), idleTimeoutMinutes: 5, maxDurationMinutes: 30 })
  // Import the factory directly so the deterministic runner can be injected.
  return import('../src/runtime.js').then(({ createRuntime }) => {
    return import('../src/compat.js').then(({ createHostAdapter }) => {
      const runtime = createRuntime({ config, host: createHostAdapter(fake.ctx), runner })
      runtime.mount()
      return { dir, ...fake, calls, config, runtime }
    })
  })
}

const exec = (session = 'session-test') => ({ signal: new AbortController().signal, agent: { id: session } })

test('apply registers five tools and the guidance hint; defaults are valid', () => {
  const dir = tempDir()
  const { ctx, registered, guidance } = makeFakeCtx({ cwd: dir })
  apply(ctx, { dataDir: path.join(dir, 'data') })
  assert.deepEqual([...registered.keys()], ['codex_plan', 'codex_dispatch', 'codex_review', 'codex_status', 'codex_doctor'])
  for (const tool of registered.values()) {
    assert.equal(typeof tool.description, 'string')
    assert.ok(tool.description.length > 30)
    assert.equal(tool.parameters.type, 'object')
    assert.equal(typeof tool.execute, 'function')
    assert.equal(typeof tool.output.render, 'function')
    const rendered = tool.output.render({}, { ok: true })
    assert.deepEqual(rendered, [{ type: 'text', text: JSON.stringify({ ok: true }, null, 2) }])
  }
  assert.equal(guidance.length, 1)
  assert.equal(guidance[0].name, 'codex-crew-guidance')
  assert.match(guidance[0].text, /codex_plan/)
  // codex_dispatch must not advertise a host-enforced timeout
  assert.equal(registered.get('codex_dispatch').timeoutMs, undefined)
})

test('apply survives a host without optional services', () => {
  const dir = tempDir()
  const { ctx, registered, guidance } = makeFakeCtx({ cwd: dir, omit: ['systemPrompt'] })
  apply(ctx, { dataDir: path.join(dir, 'data') })
  assert.equal(registered.size, 5)
  assert.equal(guidance.length, 0)
})

test('full workflow: plan → dispatch → manager review all criteria → pass', async () => {
  const h = await boot({ script: [okResult('tid-1', 'Created hello.txt; ran check OK', { changedFiles: ['hello.txt'] })] })
  const plan = await callTool(h.registered, 'codex_plan', {
    goal: 'Ship a greeting file',
    tasks: [{ title: 'Create hello.txt', brief: 'Write hello.txt with the word hi', acceptance: ['hello.txt exists', 'contains hi'] }],
  }, exec())
  assert.equal(plan.ok, true, plan.error)
  assert.equal(plan.board.tasks[0].status, 'ready')
  assert.equal(plan.cwd, h.dir)
  const missionId = plan.mission_id

  const d = await callTool(h.registered, 'codex_dispatch', { task_id: 'T1' }, exec())
  assert.equal(d.ok, true, d.error)
  assert.equal(d.status, 'delivered')
  assert.equal(d.mode, 'initial')
  assert.equal(d.thread_id, 'tid-1')
  assert.match(d.final_message, /Created hello.txt/)
  assert.deepEqual(d.changed_files, ['hello.txt'])
  assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0].run.mode, 'initial')
  assert.match(h.calls[0].prompt, /Ship a greeting file/)
  assert.match(h.calls[0].prompt, /hello\.txt exists/)
  assert.equal(h.guidance.length, 1)

  // not done until reviewed: dispatch again is blocked, and no other task may start
  const blocked = await callTool(h.registered, 'codex_dispatch', { task_id: 'T1' }, exec())
  assert.equal(blocked.ok, false)
  assert.match(blocked.error, /等待 manager 审核/)

  const r = await callTool(h.registered, 'codex_review', {
    task_id: 'T1', verdict: 'pass', score: 92, summary: 'Verified file content and check output',
    criteria: [{ criterion: 'hello.txt exists', passed: true, evidence: 'read hello.txt' }, { criterion: 'contains hi', passed: true, evidence: 'line 1' }],
  }, exec())
  assert.equal(r.ok, true, r.error)
  assert.equal(r.status, 'accepted')
  const board = await callTool(h.registered, 'codex_status', {}, exec())
  assert.equal(board.progress, '1/1 个任务已验收通过')
  assert.equal(board.tasks[0].lastReview.verdict, 'pass')
})

test('rework resumes the same thread with manager feedback; retry and pass completes', async () => {
  const h = await boot({
    script: [
      okResult('tid-rw', 'Added feature but forgot a test'),
      okResult('tid-rw', 'Added the test; all green'),
      okResult('tid-rw', 'Added the test; all green'),
    ],
  })
  const plan = await callTool(h.registered, 'codex_plan', {
    goal: 'Add feature X',
    tasks: [{ id: 'FEAT', title: 'Implement X', brief: 'Implement X in src/x.js', acceptance: ['X works', 'test for X exists'] }],
  }, exec())
  assert.equal(plan.ok, true)
  await callTool(h.registered, 'codex_dispatch', { task_id: 'FEAT' }, exec())
  const rw = await callTool(h.registered, 'codex_review', {
    task_id: 'FEAT', verdict: 'rework', summary: 'missing test',
    criteria: [{ criterion: 'X works', passed: true, evidence: 'ran demo' }, { criterion: 'test for X exists', passed: false, evidence: 'no test file' }],
    feedback: 'Add a test covering the empty input case',
  }, exec())
  assert.equal(rw.status, 'rework')

  const d2 = await callTool(h.registered, 'codex_dispatch', { task_id: 'FEAT' }, exec())
  assert.equal(d2.mode, 'resume')
  assert.equal(d2.attempt, 2)
  assert.equal(d2.thread_id, 'tid-rw')
  assert.equal(h.calls[1].run.mode, 'resume')
  assert.equal(h.calls[1].run.threadId, 'tid-rw')
  assert.match(h.calls[1].prompt, /Add a test covering the empty input case/)
  assert.match(h.calls[1].prompt, /续接/)
  // The prompt travels through stdin in production; here it is the runner argument.
  assert.match(h.calls[1].prompt, /test for X exists/)
  assert.equal(d2.status, 'delivered')

  const pass = await callTool(h.registered, 'codex_review', { task_id: 'FEAT', verdict: 'pass', summary: 'verified test added' }, exec())
  assert.equal(pass.status, 'accepted')
})

test('dependent task stays pending until prerequisite passes, then unlocks', async () => {
  const h = await boot({ script: [okResult('tA', 'A done'), okResult('tB', 'B done')] })
  const plan = await callTool(h.registered, 'codex_plan', {
    goal: 'Two step build',
    tasks: [
      { id: 'A', title: 'First', brief: 'do A', acceptance: ['A ok'] },
      { id: 'B', title: 'Second', brief: 'do B', acceptance: ['B ok'], deps: ['A'] },
    ],
  }, exec())
  const early = await callTool(h.registered, 'codex_dispatch', { task_id: 'B' }, exec())
  assert.equal(early.ok, false)
  assert.match(early.error, /前置任务尚未验收/)
  await callTool(h.registered, 'codex_dispatch', { task_id: 'A' }, exec())
  // cannot start B while A is merely delivered
  assert.equal((await callTool(h.registered, 'codex_dispatch', { task_id: 'B' }, exec())).ok, false)
  const pass = await callTool(h.registered, 'codex_review', { task_id: 'A', verdict: 'pass', summary: 'good' }, exec())
  assert.deepEqual(pass.unlocked, ['B'])
  const b = await callTool(h.registered, 'codex_dispatch', { task_id: 'B' }, exec())
  assert.equal(b.ok, true)
  assert.equal(b.status, 'delivered')
})

test('only one task may run at a time in a mission; a second dispatch is rejected', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const h = await boot({
    script: [
      async () => { await gate; return okResult('t1', 'first done') },
      okResult('t2', 'second done'),
    ],
  })
  await callTool(h.registered, 'codex_plan', {
    goal: 'g',
    tasks: [
      { id: 'A', title: 'a', brief: 'a', acceptance: ['ok'] },
      { id: 'B', title: 'b', brief: 'b', acceptance: ['ok'] },
    ],
  }, exec())
  const first = callTool(h.registered, 'codex_dispatch', { task_id: 'A' }, exec())
  await new Promise((r) => setTimeout(r, 30))
  const second = await callTool(h.registered, 'codex_dispatch', { task_id: 'B' }, exec())
  assert.equal(second.ok, false)
  assert.match(second.error, /正在执行中/)
  const statusMid = await callTool(h.registered, 'codex_status', {}, exec())
  assert.equal(statusMid.tasks.find((t) => t.id === 'A').status, 'running')
  release()
  const a = await first
  assert.equal(a.ok, true)
  assert.equal(a.status, 'delivered')
})

test('timeout/failure result becomes failed but threadId stays resumable', async () => {
  const h = await boot({
    script: [
      { ok: false, exitCode: null, reason: 'idle-timeout', error: 'Codex 连续无输出超时', threadId: 't-keep', finalMessage: '', events: [], eventCount: 1 },
      okResult('t-keep', 'finished after retry'),
    ],
  })
  await callTool(h.registered, 'codex_plan', { goal: 'g', tasks: [{ id: 'A', title: 'a', brief: 'a', acceptance: ['ok'] }] }, exec())
  const first = await callTool(h.registered, 'codex_dispatch', { task_id: 'A' }, exec())
  assert.equal(first.ok, false)
  assert.equal(first.status, 'failed')
  assert.equal(first.thread_id, 't-keep')
  assert.equal(first.reason, 'idle-timeout')
  const st = await callTool(h.registered, 'codex_status', { task_id: 'A' }, exec())
  assert.equal(st.task.status, 'failed')
  assert.equal(st.task.attempts[0].error, 'Codex 连续无输出超时')
  const retry = await callTool(h.registered, 'codex_dispatch', { task_id: 'A', message: 'continue where you stopped' }, exec())
  assert.equal(retry.ok, true)
  assert.equal(retry.mode, 'resume')
  assert.equal(h.calls[1].run.threadId, 't-keep')
  assert.match(h.calls[1].prompt, /continue where you stopped/)
})

test('resume with message after a plain delivered task is rejected; extra instruction only on allowed states', async () => {
  const h = await boot({ script: [okResult('t', 'done')] })
  await callTool(h.registered, 'codex_plan', { goal: 'g', tasks: [{ id: 'A', title: 'a', brief: 'a', acceptance: ['ok'] }] }, exec())
  await callTool(h.registered, 'codex_dispatch', { task_id: 'A' }, exec())
  const again = await callTool(h.registered, 'codex_dispatch', { task_id: 'A', message: 'more' }, exec())
  assert.equal(again.ok, false)
  assert.match(again.error, /codex_review/)
})

test('review rejects contradictory evidence and missing feedback', async () => {
  const h = await boot({ script: [okResult('t', 'done')] })
  await callTool(h.registered, 'codex_plan', { goal: 'g', tasks: [{ id: 'A', title: 'a', brief: 'a', acceptance: ['ok'] }] }, exec())
  await callTool(h.registered, 'codex_dispatch', { task_id: 'A' }, exec())
  const bad = await callTool(h.registered, 'codex_review', { task_id: 'A', verdict: 'pass', summary: 'ok', criteria: [{ criterion: 'ok', passed: false, evidence: 'missing' }] }, exec())
  assert.equal(bad.ok, false)
  assert.match(bad.error, /结论矛盾/)
  const noFeedback = await callTool(h.registered, 'codex_review', { task_id: 'A', verdict: 'rework', summary: 'redo' }, exec())
  assert.equal(noFeedback.ok, false)
  assert.match(noFeedback.error, /feedback/)
  const st = await callTool(h.registered, 'codex_status', { task_id: 'A' }, exec())
  assert.equal(st.task.status, 'delivered', 'failed review validation leaves the task untouched')
  assert.equal(st.task.reviews.length, 0)
})

test('persistence round-trip: a fresh runtime instance in the same dataDir sees the board', async () => {
  const h = await boot({ script: [okResult('thread-9', 'delivered')] })
  const plan = await callTool(h.registered, 'codex_plan', { goal: 'Persist me', tasks: [{ title: 'a', brief: 'a', acceptance: ['ok'] }] }, exec())
  await callTool(h.registered, 'codex_dispatch', { task_id: 'T1' }, exec())
  const files = fs.readdirSync(path.join(h.dir, 'data', 'missions'))
  assert.deepEqual(files, [`${plan.mission_id}.json`])
  const saved = JSON.parse(fs.readFileSync(path.join(h.dir, 'data', 'missions', files[0]), 'utf8'))
  assert.equal(saved.tasks[0].threadId, 'thread-9')
  assert.equal(saved.tasks[0].status, 'delivered')
  assert.equal(saved.tasks[0].attempts.length, 1)

  // second instance over the same dataDir
  const fake2 = makeFakeCtx({ sessionId: 'session-test', cwd: h.dir })
  const { createRuntime } = await import('../src/runtime.js')
  const { createHostAdapter } = await import('../src/compat.js')
  const { runner } = scriptedRunner([okResult('thread-9', 'after restart')])
  const rt2 = createRuntime({ config: h.config, host: createHostAdapter(fake2.ctx), runner })
  rt2.mount()
  const st = await callTool(fake2.registered, 'codex_status', {}, exec())
  assert.equal(st.mission_id, plan.mission_id)
  assert.equal(st.tasks[0].status, 'delivered')
  assert.equal(st.tasks[0].threadId, 'thread-9')
})

test('tasks left running by a dead host process are recovered as failed and resumable', async () => {
  const h = await boot({ script: [okResult('thread-live', 'done')] })
  const plan = await callTool(h.registered, 'codex_plan', { goal: 'g', tasks: [{ id: 'A', title: 'a', brief: 'a', acceptance: ['ok'] }] }, exec())
  const file = path.join(h.dir, 'data', 'missions', `${plan.mission_id}.json`)
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
  saved.tasks[0].status = 'running'
  saved.tasks[0].threadId = 'thread-from-crash'
  saved.tasks[0].attempts.push({ n: 1, mode: 'initial', status: 'running', startedAt: 1 })
  fs.writeFileSync(file, JSON.stringify(saved))

  const fake2 = makeFakeCtx({ sessionId: 'session-test', cwd: h.dir })
  const { createRuntime } = await import('../src/runtime.js')
  const { createHostAdapter } = await import('../src/compat.js')
  const { runner, calls } = scriptedRunner([okResult('thread-from-crash', 'recovered')])
  const rt2 = createRuntime({ config: h.config, host: createHostAdapter(fake2.ctx), runner })
  rt2.mount()
  const st = await callTool(fake2.registered, 'codex_status', { task_id: 'A' }, exec())
  assert.equal(st.task.status, 'failed')
  assert.equal(st.task.attempts[0].reason, 'interrupted')
  const d = await callTool(fake2.registered, 'codex_dispatch', { task_id: 'A' }, exec())
  assert.equal(d.mode, 'resume')
  assert.equal(calls[0].run.threadId, 'thread-from-crash')
})

test('sessions are isolated: another session cannot see or act on this board', async () => {
  const h = await boot({ script: [] })
  const plan = await callTool(h.registered, 'codex_plan', { goal: 'g', tasks: [{ id: 'A', title: 'a', brief: 'a', acceptance: ['ok'] }] }, exec('session-A'))
  const other = exec('session-B')
  const st = await callTool(h.registered, 'codex_status', {}, other)
  assert.deepEqual(st.missions, [])
  assert.match(st.note, /还没有任务板/)
  const stolen = await callTool(h.registered, 'codex_dispatch', { task_id: 'A', mission_id: plan.mission_id }, other)
  assert.equal(stolen.ok, false)
  assert.match(stolen.error, /另一个会话/)
})

test('plan accepts appends, and rejects cycles / missing acceptance', async () => {
  const h = await boot({ script: [] })
  const first = await callTool(h.registered, 'codex_plan', { goal: 'g', tasks: [{ id: 'A', title: 'a', brief: 'a', acceptance: ['ok'] }] }, exec())
  const appended = await callTool(h.registered, 'codex_plan', { mission_id: first.mission_id, tasks: [{ id: 'B', title: 'b', brief: 'b', acceptance: ['ok'], deps: ['A'] }] }, exec())
  assert.equal(appended.ok, true)
  assert.deepEqual(appended.added_tasks, ['B'])
  assert.equal(appended.board.tasks.length, 2)
  const bad = await callTool(h.registered, 'codex_plan', { goal: 'g2', tasks: [{ title: 'no criteria', brief: 'b' }] }, exec())
  assert.equal(bad.ok, false)
  assert.match(bad.error, /acceptance/)
})

test('codex_doctor reports host capability, codex version and storage', async () => {
  const h = await boot({ script: [] })
  const report = await callTool(h.registered, 'codex_doctor', {}, exec())
  assert.equal(report.ok, true)
  assert.equal(report.host.status, 'ok')
  assert.equal(report.codex.available, true)
  assert.match(report.codex.version, /fake 9\.9\.9/)
  assert.deepEqual(report.toolsRegistered, ['codex_plan', 'codex_dispatch', 'codex_review', 'codex_status', 'codex_doctor'])
  assert.equal(report.storage.missions, 0)
  assert.equal(report.host.testedDshVersion, '0.3.0-rc.4')
  assert.equal(report.plugin.version, '0.1.0')
})
