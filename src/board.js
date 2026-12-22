/**
 * Mission board state machine — pure functions over a plain JSON document.
 *
 * A mission is a goal plus an ordered list of tasks with a dependency DAG and
 * explicit acceptance criteria. Lifecycle of one task:
 *
 *   pending ──(deps accepted)──▶ ready ──dispatch──▶ running ──exit 0──▶ delivered
 *                                                         │                 │
 *                                                         └──fail/timeout──▶ failed ──retry(续接)──▶ running
 *                                                                           │ codex_review
 *                     accepted ◀──pass───────────────────────────────────────┤
 *       (unlocks dependents)                                                  ├──rework─▶ rework ──dispatch(续接)──▶ running
 *                                                                             └──reject─▶ rejected
 *
 * Nothing here knows about Codex, DSH, files or timers: everything is
 * deterministic given `now`, which makes the state machine trivially testable
 * and keeps it stable across DSH releases.
 */

export const STATUS = Object.freeze({
  PENDING: 'pending',
  READY: 'ready',
  RUNNING: 'running',
  DELIVERED: 'delivered',
  REWORK: 'rework',
  ACCEPTED: 'accepted',
  REJECTED: 'rejected',
  FAILED: 'failed',
})

export const VERDICTS = Object.freeze(['pass', 'rework', 'reject'])

export const LIMITS = Object.freeze({
  maxTasks: 64,
  idPattern: /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/,
  maxTitle: 240,
  maxBrief: 24000,
  maxCriteria: 24,
  maxCriterionLength: 800,
})

const isText = (v) => typeof v === 'string' && v.trim() !== ''

function err(message) {
  return { ok: false, error: message }
}

function cleanText(value) {
  return typeof value === 'string' ? value.replace(/\r\n/g, '\n').trim() : ''
}

function normalizeIds(tasks, existingIds) {
  const used = new Set(existingIds)
  let counter = used.size + 1
  const out = []
  for (const raw of tasks) {
    const rawId = isText(raw?.id) ? raw.id.trim() : ''
    if (rawId) {
      if (!LIMITS.idPattern.test(rawId)) {
        return { error: `任务 id「${rawId}」不合法：只允许字母、数字、下划线和连字符，最长 32 个字符` }
      }
      if (used.has(rawId)) return { error: `任务 id「${rawId}」重复` }
      used.add(rawId)
      out.push(rawId)
    } else {
      let candidate = `T${counter}`
      while (used.has(candidate)) candidate = `T${++counter}`
      used.add(candidate)
      out.push(candidate)
      counter += 1
    }
  }
  return { ids: out }
}

/**
 * Validate raw task definitions and turn them into board tasks.
 * `mission` is the mission being extended (or null when creating one).
 */
function buildTasks(rawTasks, mission, now) {
  if (!Array.isArray(rawTasks) || rawTasks.length === 0) {
    return err('tasks 不能为空：至少拆出一个可执行、可验收的任务')
  }
  const existingIds = mission ? mission.tasks.map((t) => t.id) : []
  if (existingIds.length + rawTasks.length > LIMITS.maxTasks) {
    return err(`一个任务板最多 ${LIMITS.maxTasks} 个任务`)
  }
  const { ids, error: idError } = normalizeIds(rawTasks, existingIds)
  if (idError) return err(idError)

  const known = new Set([...existingIds, ...ids])
  const built = []
  for (let i = 0; i < rawTasks.length; i += 1) {
    const raw = rawTasks[i] ?? {}
    const id = ids[i]
    const title = cleanText(raw.title)
    const brief = cleanText(raw.brief)
    if (!title) return err(`任务 ${id} 缺少 title`)
    if (title.length > LIMITS.maxTitle) return err(`任务 ${id} 的 title 超过 ${LIMITS.maxTitle} 字符`)
    if (!brief) return err(`任务 ${id} 缺少 brief：请写明目标、涉及位置、约束与交付物`)
    if (brief.length > LIMITS.maxBrief) return err(`任务 ${id} 的 brief 超过 ${LIMITS.maxBrief} 字符`)

    const acceptanceRaw = raw.acceptance
    if (!Array.isArray(acceptanceRaw) || acceptanceRaw.length === 0) {
      return err(`任务 ${id} 缺少 acceptance：每个任务至少写 1 条可核验的验收标准，manager 审核时逐条核对`)
    }
    if (acceptanceRaw.length > LIMITS.maxCriteria) {
      return err(`任务 ${id} 的 acceptance 超过 ${LIMITS.maxCriteria} 条`)
    }
    const acceptance = []
    for (const item of acceptanceRaw) {
      const text = cleanText(typeof item === 'string' ? item : item?.criterion ?? item?.text)
      if (!text) return err(`任务 ${id} 的 acceptance 中有空条目`)
      if (text.length > LIMITS.maxCriterionLength) {
        return err(`任务 ${id} 的一条验收标准超过 ${LIMITS.maxCriterionLength} 字符`)
      }
      acceptance.push(text)
    }

    const depsRaw = raw.deps ?? []
    if (!Array.isArray(depsRaw)) return err(`任务 ${id} 的 deps 必须是任务 id 数组`)
    const deps = []
    for (const dep of depsRaw) {
      if (typeof dep !== 'string' || !known.has(dep)) {
        return err(`任务 ${id} 依赖了不存在的任务「${String(dep)}」`)
      }
      if (dep === id) return err(`任务 ${id} 不能依赖自身`)
      if (!deps.includes(dep)) deps.push(dep)
    }

    built.push({
      id,
      title,
      brief,
      acceptance,
      deps,
      status: STATUS.PENDING,
      threadId: null,
      attempts: [],
      reviews: [],
      createdAt: now,
      updatedAt: now,
    })
  }

  // Cycle detection over the merged graph (existing + new tasks). Existing
  // tasks can only reference existing tasks; new tasks may reference both.
  const all = [...(mission ? mission.tasks.map((t) => ({ id: t.id, deps: t.deps })) : []), ...built]
  const byId = new Map(all.map((t) => [t.id, t]))
  const color = new Map()
  const visit = (id, trail) => {
    const state = color.get(id)
    if (state === 1) return [...trail, id]
    if (state === 2) return null
    color.set(id, 1)
    for (const dep of byId.get(id)?.deps ?? []) {
      const cycle = visit(dep, [...trail, id])
      if (cycle) return cycle
    }
    color.set(id, 2)
    return null
  }
  for (const task of built) {
    const cycle = visit(task.id, [])
    if (cycle) return err(`任务依赖存在环：${cycle.join(' → ')}`)
  }

  return { ok: true, tasks: built }
}

/** Evaluate pending tasks whose dependencies are all accepted. */
export function refreshReadiness(mission) {
  const statusById = new Map(mission.tasks.map((t) => [t.id, t.status]))
  const unlocked = []
  for (const task of mission.tasks) {
    if (task.status !== STATUS.PENDING) continue
    // A task with no dependencies is ready immediately (every() on [] is true).
    if (task.deps.every((dep) => statusById.get(dep) === STATUS.ACCEPTED)) {
      task.status = STATUS.READY
      task.updatedAt = mission.updatedAt
      unlocked.push(task.id)
    }
  }
  return unlocked
}

/** Create a new mission from a goal and a list of raw task definitions. */
export function createMission({ id, sessionId, cwd, goal, tasks, now = Date.now() }) {
  const cleanGoal = cleanText(goal)
  if (!cleanGoal) return err('goal 不能为空：请用一段话写清这次要交付的最终结果')
  const built = buildTasks(tasks, null, now)
  if (!built.ok) return err(built.error)
  const mission = {
    schema: 1,
    id,
    sessionId,
    goal: cleanGoal,
    cwd,
    createdAt: now,
    updatedAt: now,
    tasks: built.tasks,
  }
  refreshReadiness(mission)
  return { ok: true, mission }
}

/** Append more tasks to an existing mission. */
export function appendTasks(mission, rawTasks, now = Date.now()) {
  if (mission.tasks.some((t) => t.status === STATUS.RUNNING)) {
    return err('有任务正在执行中，请等它结束后再向任务板追加任务')
  }
  const built = buildTasks(rawTasks, mission, now)
  if (!built.ok) return err(built.error)
  mission.tasks.push(...built.tasks)
  mission.updatedAt = now
  const unlocked = refreshReadiness(mission)
  return { ok: true, added: built.tasks.map((t) => t.id), unlocked }
}

export function findTask(mission, taskId) {
  return mission.tasks.find((t) => t.id === taskId)
}

/**
 * Whether `codex_dispatch` may start this task right now.
 * Returns a model-readable reason when it may not.
 */
export function dispatchGate(mission, taskId) {
  const task = findTask(mission, taskId)
  if (!task) return err(`任务「${taskId}」不存在。用 codex_status 查看任务板上的任务 id`)
  const running = mission.tasks.find((t) => t.status === STATUS.RUNNING)
  if (running) {
    return err(
      running.id === task.id
        ? `任务 ${task.id} 正在执行中，请勿重复派发`
        : `任务 ${running.id} 正在执行中：同一任务板同时只允许一个 Codex 运行，避免并发写坏同一工作目录`,
    )
  }
  const statusById = new Map(mission.tasks.map((t) => [t.id, t.status]))
  switch (task.status) {
    case STATUS.PENDING: {
      const unmet = task.deps.filter((d) => statusById.get(d) !== STATUS.ACCEPTED)
      const rejected = unmet.filter((d) => statusById.get(d) === STATUS.REJECTED)
      return err(
        rejected.length > 0
          ? `任务 ${task.id} 的前置任务已被拒绝（${rejected.join(', ')}），无法派发`
          : `任务 ${task.id} 还不能派发：前置任务尚未验收通过（${unmet.join(', ')}）`,
      )
    }
    case STATUS.READY:
    case STATUS.REWORK:
    case STATUS.FAILED:
      return { ok: true, mode: task.threadId ? 'resume' : 'initial' }
    case STATUS.RUNNING:
      return err(`任务 ${task.id} 正在执行中，请勿重复派发`)
    case STATUS.DELIVERED:
      return err(`任务 ${task.id} 已交付，正在等待 manager 审核：请先用 codex_review 给出结论，再决定是否返工`)
    case STATUS.ACCEPTED:
      return err(`任务 ${task.id} 已验收通过，无需再次派发；如需追加工作请用 codex_plan 新建任务`)
    case STATUS.REJECTED:
      return err(`任务 ${task.id} 已被审核拒绝，不再执行；如仍需相关工作请新建任务`)
    default:
      return err(`任务 ${task.id} 状态未知（${String(task.status)}）`)
  }
}

/** Transition a gated task into `running` and append an attempt record. */
export function beginAttempt(mission, taskId, now = Date.now()) {
  const task = findTask(mission, taskId)
  const gate = dispatchGate(mission, taskId)
  if (!gate.ok) return gate
  const attempt = {
    n: task.attempts.length + 1,
    mode: gate.mode,
    status: 'running',
    startedAt: now,
    endedAt: null,
    durationMs: null,
    exitCode: null,
    reason: null,
    error: null,
    summary: '',
    threadId: task.threadId,
    events: [],
    eventCount: 0,
    usage: null,
    evidence: null,
  }
  task.attempts.push(attempt)
  task.status = STATUS.RUNNING
  task.updatedAt = now
  mission.updatedAt = now
  return { ok: true, attempt, task }
}

/**
 * Settle a running attempt. `result.ok` moves the task to `delivered`
 * (awaiting manager review); anything else moves it to `failed`.
 */
export function completeAttempt(mission, taskId, result, now = Date.now()) {
  const task = findTask(mission, taskId)
  if (!task) return err(`任务「${taskId}」不存在`)
  const attempt = task.attempts[task.attempts.length - 1]
  if (!attempt || task.status !== STATUS.RUNNING) return err(`任务 ${taskId} 当前不在运行中`)
  if (result.threadId) task.threadId = result.threadId
  attempt.threadId = task.threadId ?? null
  attempt.status = result.ok ? 'ok' : 'failed'
  attempt.endedAt = now
  attempt.durationMs = Math.max(0, now - attempt.startedAt)
  attempt.exitCode = result.exitCode ?? null
  attempt.reason = result.reason ?? null
  attempt.error = result.error ?? null
  attempt.summary = result.finalMessage ?? ''
  attempt.events = Array.isArray(result.events) ? result.events : []
  attempt.eventCount = result.eventCount ?? attempt.events.length
  attempt.usage = result.usage ?? null
  attempt.evidence = result.evidence ?? null
  task.updatedAt = now
  mission.updatedAt = now
  if (result.ok) {
    task.status = STATUS.DELIVERED
    task.deliveredAt = now
  } else {
    task.status = STATUS.FAILED
  }
  return { ok: true, status: task.status, attempt }
}

function normalizeCriteria(rawCriteria, verdict) {
  if (rawCriteria === undefined || rawCriteria === null) return { ok: true, criteria: undefined }
  if (!Array.isArray(rawCriteria)) return err('criteria 必须是数组：[{criterion, passed, evidence}]')
  const out = []
  for (const raw of rawCriteria) {
    const criterion = cleanText(raw?.criterion ?? raw?.item)
    if (!criterion) return err('criteria 中有条目缺少 criterion 文本')
    if (typeof raw?.passed !== 'boolean') return err(`验收项「${criterion}」的 passed 必须是布尔值`)
    const evidence = cleanText(raw?.evidence)
    if (raw.passed === false && verdict === 'pass') {
      return err(`结论矛盾：验收项「${criterion}」未通过，不能给出 pass。请改为 rework 并写明 feedback`)
    }
    out.push({ criterion, passed: raw.passed, evidence })
  }
  return { ok: true, criteria: out }
}

/**
 * Record the manager's review of a delivered task.
 *   pass   → accepted (dependents become ready)
 *   rework → rework (next codex_dispatch resumes the same Codex thread with feedback)
 *   reject → rejected
 */
export function applyReview(mission, taskId, input, now = Date.now()) {
  const task = findTask(mission, taskId)
  if (!task) return err(`任务「${taskId}」不存在`)
  if (task.status !== STATUS.DELIVERED) {
    return err(
      `任务 ${task.id} 当前状态是 ${task.status}，只有已交付（delivered）等待审核的任务才能审核。用 codex_status 查看任务板`,
    )
  }
  const verdict = input?.verdict
  if (!VERDICTS.includes(verdict)) return err('verdict 必须是 pass、rework 或 reject')
  const summary = cleanText(input?.summary)
  if (!summary) return err('summary 不能为空：写清 manager 的总体判断与依据')
  const feedback = cleanText(input?.feedback)
  if (verdict === 'rework' && !feedback) {
    return err('verdict=rework 时必须提供 feedback：具体指出哪里不达标、需要怎么改，它会被续接给 Codex')
  }
  if (verdict === 'reject' && !feedback) {
    return err('verdict=reject 时必须提供 feedback：说明拒绝原因，便于追溯')
  }
  let score
  if (input?.score !== undefined && input?.score !== null) {
    if (typeof input.score !== 'number' || !Number.isFinite(input.score) || input.score < 0 || input.score > 100) {
      return err('score 必须是 0–100 的数字')
    }
    score = Math.round(input.score)
  }
  const parsed = normalizeCriteria(input?.criteria, verdict)
  if (!parsed.ok) return err(parsed.error)

  const review = {
    n: task.reviews.length + 1,
    verdict,
    score: score ?? null,
    summary,
    feedback: feedback || '',
    criteria: parsed.criteria ?? null,
    at: now,
    attempt: task.attempts.length,
  }
  task.reviews.push(review)
  task.updatedAt = now
  mission.updatedAt = now
  let unlocked = []
  if (verdict === 'pass') {
    task.status = STATUS.ACCEPTED
    task.acceptedAt = now
    unlocked = refreshReadiness(mission)
  } else if (verdict === 'rework') {
    task.status = STATUS.REWORK
    task.reworkAt = now
  } else {
    task.status = STATUS.REJECTED
    task.rejectedAt = now
  }
  return { ok: true, review, status: task.status, unlocked }
}

function blockedBy(task, statusById) {
  return task.deps.filter((dep) => statusById.get(dep) === STATUS.REJECTED)
}

function nextStep(task, statusById) {
  switch (task.status) {
    case STATUS.PENDING: {
      const rejected = blockedBy(task, statusById)
      if (rejected.length > 0) return `被已拒绝的前置任务阻塞：${rejected.join(', ')}`
      return `等待前置任务验收通过：${task.deps.join(', ')}`
    }
    case STATUS.READY:
      return '可派发：codex_dispatch'
    case STATUS.RUNNING:
      return 'Codex 执行中'
    case STATUS.DELIVERED:
      return '待 manager 审核：核验后调用 codex_review'
    case STATUS.REWORK:
      return '审核要求返工：再次 codex_dispatch 会自动续接同一 Codex 会话并带上审核反馈'
    case STATUS.ACCEPTED:
      return '已验收'
    case STATUS.REJECTED:
      return '已拒绝，不再执行'
    case STATUS.FAILED:
      return '上次执行失败：可用 codex_dispatch 重试（有 threadId 时自动续接原会话）'
    default:
      return String(task.status)
  }
}

/** Compact board for the model: enough to choose the next action. */
export function boardView(mission) {
  const statusById = new Map(mission.tasks.map((t) => [t.id, t.status]))
  const counts = {}
  for (const task of mission.tasks) counts[task.status] = (counts[task.status] ?? 0) + 1
  return {
    mission_id: mission.id,
    goal: mission.goal,
    cwd: mission.cwd,
    progress: `${counts[STATUS.ACCEPTED] ?? 0}/${mission.tasks.length} 个任务已验收通过`,
    counts,
    tasks: mission.tasks.map((task) => {
      const lastReview = task.reviews[task.reviews.length - 1]
      return {
        id: task.id,
        title: task.title,
        status: task.status,
        deps: task.deps,
        next: nextStep(task, statusById),
        attempts: task.attempts.length,
        threadId: task.threadId,
        lastReview: lastReview
          ? { verdict: lastReview.verdict, score: lastReview.score, summary: lastReview.summary }
          : null,
      }
    }),
  }
}

/** Detailed view of one task including attempts, events, and every review. */
export function taskView(mission, taskId) {
  const task = findTask(mission, taskId)
  if (!task) return undefined
  const statusById = new Map(mission.tasks.map((t) => [t.id, t.status]))
  return {
    mission_id: mission.id,
    goal: mission.goal,
    cwd: mission.cwd,
    task: {
      id: task.id,
      title: task.title,
      status: task.status,
      next: nextStep(task, statusById),
      deps: task.deps,
      brief: task.brief,
      acceptance: task.acceptance,
      threadId: task.threadId,
      attempts: task.attempts,
      reviews: task.reviews,
    },
  }
}
