/**
 * Runtime wiring: builds the five model tools on top of the pure board, the
 * Codex runner, and the host adapter. This is the only place that glues DSH
 * tool-call context (`exec.agent`, `exec.signal`) to the board.
 */

import fs from 'node:fs'
import path from 'node:path'
import { PLUGIN_NAME, PLUGIN_VERSION, resolveDataDir } from './config.js'
import { createStore, isValidMissionId } from './store.js'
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
} from './board.js'
import { buildResumePrompt, buildInitialPrompt, GUIDANCE_TEXT } from './prompts.js'
import { CODEX_TESTED_VERSION, collectGitEvidence, probeCodexVersion, runCodex } from './codex-runner.js'
import { TESTED_DSH_VERSION } from './compat.js'

const OUTPUT = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
}

const MAX_RETURNED_MESSAGE = 12000

function textOrEmpty(v) {
  return typeof v === 'string' ? v : ''
}

function clip(text, max = MAX_RETURNED_MESSAGE) {
  const s = String(text ?? '')
  if (s.length <= max) return { text: s, truncated: false }
  return { text: `${s.slice(0, max)}\n\n…（已截断，共 ${s.length} 字符；完整内容见任务板数据文件或 codex_status 的任务详情）`, truncated: true }
}

function describeError(err) {
  return err instanceof Error ? err.message : String(err)
}

function resolveCwdOrError(config, host, exec, args) {
  if (config.cwd) return { ok: true, cwd: config.cwd, source: 'config.cwd' }
  if (typeof args?.cwd === 'string' && args.cwd.trim() !== '') {
    return { ok: true, cwd: path.resolve(args.cwd.trim()), source: 'argument.cwd' }
  }
  const resolved = host.resolveCwd(exec)
  return { ok: true, cwd: path.resolve(resolved.cwd), source: resolved.source }
}

function isDirectory(dir) {
  try {
    return fs.statSync(dir).isDirectory()
  } catch {
    return false
  }
}

export function createRuntime({ config, host, runner }) {
  const dataDir = resolveDataDir(config)
  const store = createStore(dataDir)
  // Indirection only exists so tests can substitute a deterministic fake
  // Codex process; production always uses the real runner module.
  const runCodexImpl = runner?.runCodex ?? runCodex
  const probeCodexVersionImpl = runner?.probeCodexVersion ?? probeCodexVersion
  const collectGitEvidenceImpl = runner?.collectGitEvidence ?? collectGitEvidence
  const activeRuns = new Set()
  const shutdown = new AbortController()
  const registeredTools = []
  const mountErrors = []

  const runKey = (missionId, taskId) => `${missionId}:${taskId}`

  /** A persisted `running` task with no live run in this process was orphaned by a host exit. */
  function recoverOrphans(mission) {
    let changed = false
    for (const task of mission.tasks) {
      if (task.status !== STATUS.RUNNING) continue
      if (activeRuns.has(runKey(mission.id, task.id))) continue
      const now = Date.now()
      completeAttempt(
        mission,
        task.id,
        {
          ok: false,
          reason: 'interrupted',
          error: '宿主进程在上次执行期间退出，Codex 进程已不在。已保留 threadId，可再次 codex_dispatch 续接原会话',
        },
        now,
      )
      changed = true
    }
    if (changed) store.save(mission)
    return mission
  }

  function locate(args, sessionId) {
    const wanted = typeof args?.mission_id === 'string' ? args.mission_id.trim() : ''
    if (wanted) {
      if (!isValidMissionId(wanted)) return { error: `mission_id 格式不合法：${wanted}` }
      const mission = store.load(wanted)
      if (!mission) return { error: `找不到任务板「${wanted}」。用 codex_status 查看当前会话的任务板` }
      if (sessionId !== 'global' && mission.sessionId !== sessionId) {
        return { error: `任务板「${wanted}」属于另一个会话，当前会话无权操作` }
      }
      return { mission: recoverOrphans(mission) }
    }
    const mission = store.latest(sessionId)
    if (!mission) return { error: '当前会话还没有任务板：请先用 codex_plan 拆解目标并创建任务' }
    return { mission: recoverOrphans(mission) }
  }

  function missionList(sessionId) {
    return store.list(sessionId).map((m) => ({
      mission_id: m.id,
      goal: m.goal,
      progress: `${m.tasks.filter((t) => t.status === STATUS.ACCEPTED).length}/${m.tasks.length}`,
      updatedAt: m.updatedAt,
    }))
  }

  // ── Tool: codex_plan ──────────────────────────────────────────────────────
  const planTool = {
    name: 'codex_plan',
    description:
      '【Codex Crew · 第 1 步：拆解】把复杂目标拆成可独立委派给 Codex CLI 的任务，或向已有任务板追加任务。' +
      '每个任务必须给出：id（可选，缺省 T1…）、title、brief（自包含任务说明：目标/涉及位置/约束/交付物，Codex 看不到本会话）、acceptance（至少 1 条可核验的验收标准，manager 审核时逐条核对）、deps（可选，前置任务 id 数组，依赖关系必须无环）。' +
      '没有依赖的任务创建后即为 ready；依赖全部验收通过后自动变为 ready。返回 mission_id 与任务板。' +
      '本工具只做规划不执行；随后用 codex_dispatch 委派就绪任务。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        goal: { type: 'string', description: '总体目标：一段话说明要交付的最终结果（新建任务板时必填；追加任务时可省略）' },
        tasks: {
          type: 'array',
          description: '任务列表（1–64 个）',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: '可选任务 id，字母数字下划线连字符，最长 32；缺省自动生成 T1、T2…' },
              title: { type: 'string', description: '短标题' },
              brief: { type: 'string', description: '自包含的任务说明，Codex 只能看到这里写的内容' },
              acceptance: {
                type: 'array',
                items: { type: 'string' },
                description: '可核验的验收标准列表，至少 1 条',
              },
              deps: { type: 'array', items: { type: 'string' }, description: '前置任务 id 列表，可省略' },
            },
            required: ['title', 'brief', 'acceptance'],
          },
        },
        mission_id: { type: 'string', description: '可选：向这个已有任务板追加任务；省略表示新建任务板' },
        cwd: { type: 'string', description: '可选：新建任务板时指定 Codex 工作目录（绝对路径）；缺省用当前会话工作目录' },
      },
      required: ['tasks'],
    },
    output: OUTPUT,
    timeoutMs: 30000,
    async execute(args, exec) {
      try {
        const a = args && typeof args === 'object' ? args : {}
        const sessionId = host.sessionIdOf(exec)
        const now = Date.now()

        if (typeof a.mission_id === 'string' && a.mission_id.trim() !== '') {
          const located = locate(a, sessionId)
          if (located.error) return { ok: false, error: located.error }
          const { mission } = located
          const appended = appendTasks(mission, a.tasks, now)
          if (!appended.ok) return { ok: false, error: appended.error }
          mission.updatedAt = now
          store.save(mission)
          return {
            ok: true,
            mission_id: mission.id,
            added_tasks: appended.added,
            unlocked: appended.unlocked,
            board: boardView(mission),
            next: '用 codex_dispatch 派发状态为 ready 的任务',
          }
        }

        const resolved = resolveCwdOrError(config, host, exec, a)
        if (!isDirectory(resolved.cwd)) {
          return { ok: false, error: `Codex 工作目录不存在或不是目录：${resolved.cwd}（来源 ${resolved.source}）。可用参数 cwd 指定` }
        }
        const created = createMission({
          id: store.newMissionId(),
          sessionId,
          cwd: resolved.cwd,
          goal: a.goal,
          tasks: a.tasks,
          now,
        })
        if (!created.ok) return { ok: false, error: created.error }
        store.save(created.mission)
        return {
          ok: true,
          mission_id: created.mission.id,
          cwd: resolved.cwd,
          cwd_source: resolved.source,
          board: boardView(created.mission),
          next: '用 codex_dispatch 派发状态为 ready 的任务；一次只派发一个',
        }
      } catch (err) {
        return { ok: false, error: `codex_plan 内部错误：${describeError(err)}` }
      }
    },
  }

  // ── Tool: codex_dispatch ──────────────────────────────────────────────────
  const dispatchTool = {
    name: 'codex_dispatch',
    description:
      '【Codex Crew · 第 2 步：委派 / 续接】把任务板上的一个就绪任务派给 Codex CLI（headless：codex exec --json）执行，阻塞等待其结束后返回交付报告、事件摘要、改动文件与 git 证据。' +
      '同一任务再次派发时，若已有 threadId，会自动改为 `codex exec resume <threadId>` 续接原 Codex 会话（保留其上下文），用于：审核 rework 后的返工（自动带上审核 feedback）、失败/超时后的重试，或传 message 追加指令。' +
      '同一任务板同一时间只允许一个任务运行。任务成功结束后进入 delivered（待 manager 审核），不会自动算作完成；必须由 manager 调用 codex_review。' +
      '超时（连续无输出或总时长）与用户取消会终止 Codex 进程树并保留 threadId，可续接。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task_id: { type: 'string', description: '要执行的任务 id' },
        mission_id: { type: 'string', description: '可选：任务板 id；省略表示当前会话最近的任务板' },
        message: { type: 'string', description: '可选：本次执行的补充指令；续接时会与审核 feedback 一起发给 Codex' },
      },
      required: ['task_id'],
    },
    output: OUTPUT,
    async execute(args, exec) {
      let mission
      let taskId
      let resolvedTask
      let attemptNo
      let mode
      try {
        const a = args && typeof args === 'object' ? args : {}
        taskId = typeof a.task_id === 'string' ? a.task_id.trim() : ''
        if (!taskId) return { ok: false, error: 'task_id 必填' }
        const sessionId = host.sessionIdOf(exec)
        const located = locate(a, sessionId)
        if (located.error) return { ok: false, error: located.error }
        mission = located.mission
        const task = findTask(mission, taskId)
        if (!task) return { ok: false, error: `任务「${taskId}」不存在。用 codex_status 查看任务板上的任务 id` }
        resolvedTask = task
        const gate = dispatchGate(mission, taskId)
        if (!gate.ok) return { ok: false, error: gate.error }

        const feedbackBefore =
          task.reviews.length > 0 && task.reviews[task.reviews.length - 1].verdict === 'rework'
            ? task.reviews[task.reviews.length - 1].feedback
            : ''
        const wasRework = task.status === STATUS.REWORK

        const begun = beginAttempt(mission, taskId, Date.now())
        if (!begun.ok) return { ok: false, error: begun.error }
        attemptNo = begun.attempt.n
        mode = begun.attempt.mode
        store.save(mission)

        const prompt =
          mode === 'initial'
            ? buildInitialPrompt({ mission, task, attemptNo })
            : buildResumePrompt({
                mission,
                task,
                attemptNo,
                feedback: feedbackBefore,
                message: textOrEmpty(a.message).trim(),
              })

        const signals = []
        if (exec && exec.signal) signals.push(exec.signal)
        signals.push(shutdown.signal)
        let signal = signals[0]
        if (signals.length > 1 && typeof AbortSignal.any === 'function') signal = AbortSignal.any(signals)

        const key = runKey(mission.id, taskId)
        activeRuns.add(key)
        let result
        try {
          result = await runCodexImpl({
            codexPath: config.codexPath,
            cwd: mission.cwd,
            prompt,
            run: {
              mode,
              threadId: task.threadId,
              model: config.model,
              sandbox: config.sandbox,
            },
            idleTimeoutMs: config.idleTimeoutMinutes * 60_000,
            maxDurationMs: config.maxDurationMinutes * 60_000,
            maxEvents: config.maxEvents,
            signal,
            onThreadId: (threadId) => {
              // Persist as soon as Codex announces the thread so a crash or a
              // timeout can still resume it on the next dispatch.
              const live = findTask(mission, taskId)
              if (live && live.threadId !== threadId) {
                live.threadId = threadId
                live.updatedAt = Date.now()
                mission.updatedAt = Date.now()
                store.save(mission)
              }
            },
          })
        } finally {
          activeRuns.delete(key)
        }

        let evidence = null
        try {
          evidence = await collectGitEvidenceImpl(mission.cwd)
        } catch {
          evidence = null
        }
        result.evidence = evidence

        const completed = completeAttempt(mission, taskId, result, Date.now())
        if (!completed.ok) return { ok: false, error: completed.error }
        store.save(mission)

        const final = clip(textOrEmpty(result.finalMessage))
        const liveTask = findTask(mission, taskId)
        return {
          ok: result.ok === true,
          status: liveTask.status,
          mission_id: mission.id,
          task_id: taskId,
          attempt: attemptNo,
          mode,
          thread_id: liveTask.threadId ?? null,
          exit_code: result.exitCode ?? null,
          reason: result.reason,
          duration_ms: result.durationMs ?? null,
          final_message: final.text,
          final_message_truncated: final.truncated,
          events: Array.isArray(result.events) ? result.events : [],
          event_count: result.eventCount ?? 0,
          notices: Array.isArray(result.notices) ? result.notices : [],
          changed_files: Array.isArray(result.changedFiles) ? result.changedFiles : [],
          usage: result.usage ?? null,
          evidence: evidence ?? null,
          error: result.error ?? null,
          mode_was_rework: wasRework,
          next: result.ok
            ? '任务已交付，等待 manager 审核：请先自己核验实际改动（读文件 / git diff / 运行验证），再调用 codex_review 给出 pass / rework / reject'
            : '任务执行未成功：可修正后用 codex_dispatch 重试；有 thread_id 时会自动续接原会话',
        }
      } catch (err) {
        // Last-resort settlement so a bug never leaves a task stuck in running.
        try {
          if (mission && taskId && resolvedTask) {
            const live = findTask(mission, taskId)
            if (live && live.status === STATUS.RUNNING) {
              completeAttempt(
                mission,
                taskId,
                { ok: false, reason: 'internal-error', error: describeError(err) },
                Date.now(),
              )
              store.save(mission)
            }
          }
        } catch {
          /* ignore */
        }
        return { ok: false, error: `codex_dispatch 内部错误：${describeError(err)}` }
      }
    },
  }

  // ── Tool: codex_review ────────────────────────────────────────────────────
  const reviewTool = {
    name: 'codex_review',
    description:
      '【Codex Crew · 第 3 步：审核验收】主会话 manager 对执行完交付（status=delivered）的任务给出质量审核结论。' +
      '审核必须基于 manager 自己核验的证据（读取改动文件 / git diff / 运行测试），不能只复述 Codex 的交付报告。' +
      '参数：criteria 为逐条验收核对 [{criterion, passed, evidence}]（建议把任务 acceptance 全部逐条列出）；verdict 取值：' +
      'pass=达到验收标准（任务变为 accepted，下游依赖自动解锁）；rework=需返工（必须给具体 feedback，随后用 codex_dispatch 重派同一任务，会续接同一 Codex 会话）；reject=放弃该任务。' +
      'score 为 0–100 的质量分（可选）。每条结论与反馈都会持久化到任务板。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task_id: { type: 'string', description: '被审核的任务 id' },
        verdict: { type: 'string', enum: ['pass', 'rework', 'reject'], description: '审核结论' },
        summary: { type: 'string', description: '总体评价与依据（必填）' },
        score: { type: 'number', description: '可选：0–100 的质量分' },
        criteria: {
          type: 'array',
          description: '逐条验收核对（建议覆盖任务的全部 acceptance）',
          items: {
            type: 'object',
            properties: {
              criterion: { type: 'string', description: '验收标准文本' },
              passed: { type: 'boolean', description: '是否通过' },
              evidence: { type: 'string', description: '核验证据（文件路径/行号/命令结果）' },
            },
            required: ['criterion', 'passed'],
          },
        },
        feedback: { type: 'string', description: '审核反馈；verdict=rework 或 reject 时必填，会续接给 Codex' },
        mission_id: { type: 'string', description: '可选：任务板 id' },
      },
      required: ['task_id', 'verdict', 'summary'],
    },
    output: OUTPUT,
    timeoutMs: 30000,
    async execute(args, exec) {
      try {
        const a = args && typeof args === 'object' ? args : {}
        const taskId = typeof a.task_id === 'string' ? a.task_id.trim() : ''
        if (!taskId) return { ok: false, error: 'task_id 必填' }
        const sessionId = host.sessionIdOf(exec)
        const located = locate(a, sessionId)
        if (located.error) return { ok: false, error: located.error }
        const { mission } = located
        const applied = applyReview(
          mission,
          taskId,
          { verdict: a.verdict, summary: a.summary, score: a.score, criteria: a.criteria, feedback: a.feedback },
          Date.now(),
        )
        if (!applied.ok) return { ok: false, error: applied.error }
        mission.updatedAt = Date.now()
        store.save(mission)
        const task = findTask(mission, taskId)
        let next
        if (applied.status === STATUS.REWORK) {
          next = `用 codex_dispatch 重新派发任务 ${taskId}：会续接同一 Codex 会话并自动带上本次 feedback`
        } else if (applied.status === STATUS.ACCEPTED) {
          const remaining = mission.tasks.filter((t) => t.status !== STATUS.ACCEPTED && t.status !== STATUS.REJECTED)
          next =
            remaining.length === 0
              ? '任务板上的任务都已处理完毕，可以向用户汇报最终结果'
              : `向剩余任务推进：${remaining.map((t) => `${t.id}(${t.status})`).join('、')}`
        } else {
          next = '该任务已拒绝，不再执行；依赖它的任务会保持阻塞，可新建替代任务'
        }
        return {
          ok: true,
          mission_id: mission.id,
          task_id: taskId,
          verdict: applied.review.verdict,
          score: applied.review.score,
          status: applied.status,
          unlocked: applied.unlocked,
          progress: boardView(mission).progress,
          next,
        }
      } catch (err) {
        return { ok: false, error: `codex_review 内部错误：${describeError(err)}` }
      }
    },
  }

  // ── Tool: codex_status ────────────────────────────────────────────────────
  const statusTool = {
    name: 'codex_status',
    description:
      '【Codex Crew · 查看】只读查看当前会话（或 mission_id 指定的）任务的看板：每个任务的 status、依赖、尝试次数、threadId、最近审核结论与下一步建议。' +
      '传 task_id 可看该任务详情：完整 brief、验收标准、每次 attempt（模式 initial/resume、退出原因、事件时间线、用量、改动文件、git 证据）以及全部审核记录。' +
      '不传 mission_id 时取当前会话最近更新的任务板。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        mission_id: { type: 'string', description: '可选：任务板 id；省略用当前会话最近的任务板' },
        task_id: { type: 'string', description: '可选：查看某个任务的详细信息' },
      },
    },
    output: OUTPUT,
    timeoutMs: 15000,
    async execute(args, exec) {
      try {
        const a = args && typeof args === 'object' ? args : {}
        const sessionId = host.sessionIdOf(exec)
        const missions = missionList(sessionId)
        const hasMissionArg = typeof a.mission_id === 'string' && a.mission_id.trim() !== ''
        if (!hasMissionArg && missions.length === 0) {
          return { ok: true, missions: [], note: '当前会话还没有任务板：先用 codex_plan 拆解目标并创建任务' }
        }
        const located = locate(a, sessionId)
        if (located.error) return { ok: false, error: located.error }
        const { mission } = located
        const taskId = typeof a.task_id === 'string' ? a.task_id.trim() : ''
        if (taskId) {
          const detail = taskView(mission, taskId)
          if (!detail) return { ok: false, error: `任务「${taskId}」不在任务板 ${mission.id} 中` }
          return { ok: true, ...detail }
        }
        return { ok: true, ...boardView(mission), missions }
      } catch (err) {
        return { ok: false, error: `codex_status 内部错误：${describeError(err)}` }
      }
    },
  }

  // ── Tool: codex_doctor ────────────────────────────────────────────────────
  const doctorTool = {
    name: 'codex_doctor',
    description:
      '【Codex Crew · 自检 / 升级排查】只读诊断：列出插件依赖的 DSH 宿主服务与成员是否仍存在（本插件仅经 src/compat.js 访问宿主）、Codex CLI 是否可执行及版本、数据目录与任务板数量、当前生效配置。' +
      'DSH 升级后若工具异常或想确认兼容性，先调用它：status=ok 正常；degraded 表示某项可选能力缺失、已降级；incompatible 表示核心宿主 API 已不兼容，请按 UPGRADE.md 修复 src/compat.js。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: OUTPUT,
    timeoutMs: 30000,
    async execute() {
      try {
        const hostReport = host.probe()
        const codex = await probeCodexVersionImpl(config.codexPath)
        let missions = 0
        try {
          missions = store.list().length
        } catch {
          missions = -1
        }
        return {
          ok: hostReport.status !== 'incompatible',
          plugin: {
            name: PLUGIN_NAME,
            version: PLUGIN_VERSION,
            testedDshVersion: TESTED_DSH_VERSION,
            testedCodexVersion: CODEX_TESTED_VERSION,
          },
          host: hostReport,
          codex: { executable: config.codexPath, ...codex },
          storage: { dataDir, missions, activeRuns: activeRuns.size },
          config: {
            sandbox: config.sandbox,
            model: config.model || null,
            idleTimeoutMinutes: config.idleTimeoutMinutes,
            maxDurationMinutes: config.maxDurationMinutes,
            maxEvents: config.maxEvents,
            cwd: config.cwd || null,
            guidance: config.guidance,
          },
          toolsRegistered: registeredTools.slice(),
          mountErrors: mountErrors.slice(),
          env: host.versionHint(),
          hint:
            hostReport.status === 'ok' && codex.available
              ? '宿主 API 与 Codex CLI 均可用'
              : '存在缺失项：见 host.services[].missing / codex.error；升级适配步骤见插件目录 UPGRADE.md',
        }
      } catch (err) {
        return { ok: false, error: `codex_doctor 内部错误：${describeError(err)}` }
      }
    },
  }

  const tools = [planTool, dispatchTool, reviewTool, statusTool, doctorTool]

  return {
    dataDir,
    tools,
    mount() {
      for (const tool of tools) {
        try {
          host.effect(() => host.registerTool(tool))
          registeredTools.push(tool.name)
        } catch (err) {
          mountErrors.push({ tool: tool.name, error: describeError(err) })
          console.error(`[codex-crew] failed to register ${tool.name}:`, err)
        }
      }
      if (config.guidance) {
        try {
          host.effect(() => host.registerGuidance(GUIDANCE_TEXT).dispose)
        } catch (err) {
          mountErrors.push({ hint: 'systemPrompt.context', error: describeError(err) })
        }
      }
      host.onDispose(() => {
        try {
          shutdown.abort()
        } catch {
          /* ignore */
        }
      })
      return this
    },
  }
}
