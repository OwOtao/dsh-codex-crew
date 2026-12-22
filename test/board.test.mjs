import test from 'node:test'
import assert from 'node:assert/strict'
import {
  STATUS,
  appendTasks,
  applyReview,
  beginAttempt,
  boardView,
  completeAttempt,
  createMission,
  dispatchGate,
  findTask,
  taskView,
} from '../src/board.js'

const T0 = 1_700_000_000_000

function make(tasks, goal = 'ship the thing') {
  return createMission({ id: 'm-test-1', sessionId: 's1', cwd: '/repo', goal, tasks, now: T0 })
}

function delivered(mission, taskId, threadId = 'thread-1', at = T0 + 10) {
  const b = beginAttempt(mission, taskId, at)
  assert.equal(b.ok, true, b.error)
  return completeAttempt(mission, taskId, { ok: true, exitCode: 0, reason: 'completed', threadId, finalMessage: 'done' }, at + 5)
}

test('createMission validates goal/tasks and computes initial readiness', () => {
  assert.equal(make([], 'g').ok, false)
  assert.equal(createMission({ id: 'm-x', sessionId: 's', cwd: '/r', goal: '  ', tasks: [{ title: 'a', brief: 'b', acceptance: ['c'] }] }).ok, false)
  assert.equal(make([{ title: 'a', brief: 'b', acceptance: [] }]).ok, false, 'acceptance is mandatory')
  assert.equal(make([{ title: 'a', brief: '', acceptance: ['x'] }]).ok, false)
  const ok = make([
    { title: 'A', brief: 'do A', acceptance: ['A works'] },
    { id: 'B', title: 'B', brief: 'do B', acceptance: ['B works'], deps: ['T1'] },
  ])
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.mission.tasks.map((t) => [t.id, t.status]), [['T1', STATUS.READY], ['B', STATUS.PENDING]])
  assert.equal(ok.mission.cwd, '/repo')
})

test('createMission rejects duplicate ids, unknown deps, self deps and cycles', () => {
  assert.match(make([{ id: 'A', title: 'a', brief: 'b', acceptance: ['c'] }, { id: 'A', title: 'a2', brief: 'b', acceptance: ['c'] }]).error, /重复/)
  assert.match(make([{ id: 'A', title: 'a', brief: 'b', acceptance: ['c'], deps: ['ZZ'] }]).error, /不存在/)
  assert.match(make([{ id: 'A', title: 'a', brief: 'b', acceptance: ['c'], deps: ['A'] }]).error, /自身/)
  const cyc = make([
    { id: 'A', title: 'a', brief: 'b', acceptance: ['c'], deps: ['B'] },
    { id: 'B', title: 'b', brief: 'b', acceptance: ['c'], deps: ['A'] },
  ])
  assert.equal(cyc.ok, false)
  assert.match(cyc.error, /环/)
})

test('dispatch gate: dependencies, delivered, accepted and rejected states', () => {
  const { mission } = make([
    { id: 'A', title: 'a', brief: 'b', acceptance: ['c'] },
    { id: 'B', title: 'b', brief: 'b', acceptance: ['c'], deps: ['A'] },
    { id: 'C', title: 'c', brief: 'b', acceptance: ['c'], deps: ['B'] },
  ])
  assert.equal(dispatchGate(mission, 'A').ok, true)
  assert.match(dispatchGate(mission, 'B').error, /前置任务尚未验收/)
  assert.match(dispatchGate(mission, 'nope').error, /不存在/)
  delivered(mission, 'A')
  assert.equal(findTask(mission, 'A').status, STATUS.DELIVERED)
  assert.match(dispatchGate(mission, 'A').error, /等待 manager 审核/)
  // B is still pending until A is accepted
  assert.equal(dispatchGate(mission, 'B').ok, false)

  const r = applyReview(mission, 'A', { verdict: 'pass', summary: 'looks right', score: 93, criteria: [{ criterion: 'c', passed: true, evidence: 'test output' }] }, T0 + 20)
  assert.equal(r.ok, true)
  assert.equal(r.status, STATUS.ACCEPTED)
  assert.deepEqual(r.unlocked, ['B'])
  assert.equal(dispatchGate(mission, 'B').ok, true)
  assert.match(dispatchGate(mission, 'A').error, /已验收/)
})

test('review rework → dispatch resumes the same thread → delivered → pass', () => {
  const { mission } = make([{ id: 'A', title: 'a', brief: 'b', acceptance: ['c'] }])
  delivered(mission, 'A', 'thread-A')
  const bad = applyReview(mission, 'A', { verdict: 'rework', summary: 'not good enough' }, T0 + 20)
  assert.equal(bad.ok, false, 'rework requires feedback')
  const r = applyReview(mission, 'A', { verdict: 'rework', summary: 'missing test', feedback: 'add a test for the empty case' }, T0 + 20)
  assert.equal(r.status, STATUS.REWORK)
  assert.equal(findTask(mission, 'A').reviews.length, 1)

  const gate = dispatchGate(mission, 'A')
  assert.deepEqual(gate, { ok: true, mode: 'resume' })
  const b = beginAttempt(mission, 'A', T0 + 30)
  assert.equal(b.attempt.mode, 'resume')
  assert.equal(b.attempt.n, 2)
  assert.equal(dispatchGate(mission, 'A').ok, false, 'cannot double dispatch while running')
  completeAttempt(mission, 'A', { ok: true, threadId: 'thread-A', finalMessage: 'fixed', exitCode: 0, reason: 'completed' }, T0 + 40)
  const task = findTask(mission, 'A')
  assert.equal(task.status, STATUS.DELIVERED)
  assert.equal(task.attempts.length, 2)
  assert.deepEqual(task.attempts.map((a) => a.mode), ['initial', 'resume'])
  const p = applyReview(mission, 'A', { verdict: 'pass', summary: 'ok now' }, T0 + 50)
  assert.equal(p.status, STATUS.ACCEPTED)
  assert.equal(task.reviews.length, 2)
  assert.equal(task.reviews[1].score, null)
})

test('failed attempt keeps threadId and allows resume retry', () => {
  const { mission } = make([{ id: 'A', title: 'a', brief: 'b', acceptance: ['c'] }])
  beginAttempt(mission, 'A', T0)
  completeAttempt(mission, 'A', { ok: false, threadId: 't-fail', reason: 'idle-timeout', error: 'timed out' }, T0 + 1)
  const task = findTask(mission, 'A')
  assert.equal(task.status, STATUS.FAILED)
  assert.equal(task.threadId, 't-fail')
  assert.equal(task.attempts[0].error, 'timed out')
  assert.deepEqual(dispatchGate(mission, 'A'), { ok: true, mode: 'resume' })
})

test('review reject blocks dependents; pass requires consistent criteria', () => {
  const { mission } = make([
    { id: 'A', title: 'a', brief: 'b', acceptance: ['c'] },
    { id: 'B', title: 'b', brief: 'b', acceptance: ['c'], deps: ['A'] },
  ])
  delivered(mission, 'A')
  const inconsistent = applyReview(mission, 'A', { verdict: 'pass', summary: 'fine', criteria: [{ criterion: 'c', passed: false, evidence: 'nope' }] })
  assert.equal(inconsistent.ok, false)
  assert.equal(findTask(mission, 'A').status, STATUS.DELIVERED, 'rejected review does not mutate the task')
  const rej = applyReview(mission, 'A', { verdict: 'reject', summary: 'wrong approach', feedback: 'out of scope' })
  assert.equal(rej.status, STATUS.REJECTED)
  assert.equal(dispatchGate(mission, 'A').ok, false)
  assert.equal(findTask(mission, 'B').status, STATUS.PENDING)
  assert.match(dispatchGate(mission, 'B').error, /已被拒绝/)
  const view = boardView(mission)
  assert.match(view.tasks.find((t) => t.id === 'B').next, /阻塞/)
})

test('reviews only allowed on delivered tasks; score bounds enforced', () => {
  const { mission } = make([{ id: 'A', title: 'a', brief: 'b', acceptance: ['c'] }])
  assert.match(applyReview(mission, 'A', { verdict: 'pass', summary: 'x' }).error, /只有已交付/)
  delivered(mission, 'A')
  assert.equal(applyReview(mission, 'A', { verdict: 'maybe', summary: 'x' }).ok, false)
  assert.equal(applyReview(mission, 'A', { verdict: 'pass', summary: '' }).ok, false)
  assert.equal(applyReview(mission, 'A', { verdict: 'pass', summary: 'ok', score: 101 }).ok, false)
  const ok = applyReview(mission, 'A', { verdict: 'pass', summary: 'ok', score: 88.6 })
  assert.equal(ok.review.score, 89)
})

test('appendTasks adds dependent work and rejects while running', () => {
  const { mission } = make([{ id: 'A', title: 'a', brief: 'b', acceptance: ['c'] }])
  beginAttempt(mission, 'A', T0)
  assert.match(appendTasks(mission, [{ title: 'x', brief: 'b', acceptance: ['c'] }]).error, /正在执行/)
  completeAttempt(mission, 'A', { ok: true, threadId: 't', finalMessage: 'ok' }, T0 + 1)
  applyReview(mission, 'A', { verdict: 'pass', summary: 'ok' }, T0 + 2)
  const appended = appendTasks(mission, [{ id: 'D', title: 'follow-up', brief: 'b', acceptance: ['c'], deps: ['A'] }], T0 + 3)
  assert.equal(appended.ok, true)
  assert.deepEqual(appended.added, ['D'])
  assert.equal(findTask(mission, 'D').status, STATUS.READY)
  assert.equal(appendTasks(mission, [{ id: 'E', title: 'e', brief: 'b', acceptance: ['c'], deps: ['D', 'A'] }], T0 + 4).ok, true)
})

test('taskView and boardView expose review evidence and next steps', () => {
  const { mission } = make([{ id: 'A', title: 'a', brief: 'brief text', acceptance: ['criterion 1'] }])
  delivered(mission, 'A', 'thread-xyz')
  applyReview(mission, 'A', { verdict: 'pass', summary: 'verified', score: 95, criteria: [{ criterion: 'criterion 1', passed: true, evidence: 'file:1' }] }, T0 + 50)
  const detail = taskView(mission, 'A')
  assert.equal(detail.task.acceptance[0], 'criterion 1')
  assert.equal(detail.task.attempts[0].summary, 'done')
  assert.equal(detail.task.reviews[0].criteria[0].evidence, 'file:1')
  assert.equal(taskView(mission, 'missing'), undefined)
  const view = boardView(mission)
  assert.equal(view.progress, '1/1 个任务已验收通过')
  assert.equal(view.tasks[0].lastReview.verdict, 'pass')
  assert.equal(view.tasks[0].lastReview.score, 95)
})
