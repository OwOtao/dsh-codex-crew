/**
 * ─────────────────────────────────────────────────────────────────────────────
 * DSH HOST ADAPTER — the ONLY file in this plugin that touches DSH internals.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * Everything below was written against DeepSeek Harness 0.3.0-rc.4 and is
 * intentionally tiny: four public service members plus three Cordis context
 * primitives. When a DSH upgrade changes a service, this file (and usually one
 * row of HOST_SURFACE) is the only production code you need to touch.
 *
 * Public surface used (verified via cordis_inspect on 0.3.0-rc.4):
 *   ctx.get(service)                 Cordis service lookup, returns undefined when absent
 *   ctx.effect(() => disposer)       Cordis lifecycle ownership
 *   ctx.on('dispose', fn)            Cordis teardown event
 *   ctx.tools.register(tool)         returns the exact disposer (ToolDefinition)
 *   ctx.systemPrompt.context({name, order, text})  optional dynamic runtime hint
 *   ctx.sessions.get(sessionId)      Session | undefined
 *   ctx.workingDirectory.get(session) -> absolute cwd (string)
 *
 * If a member disappears, `probeHost()` reports it as missing and the runtime
 * degrades along the `impact` path instead of throwing at load time — except
 * `tools.register`, which is required for the plugin to do anything at all.
 */

export const TESTED_DSH_VERSION = '0.3.0-rc.4'

export const HOST_SURFACE = Object.freeze([
  {
    service: 'tools',
    required: true,
    members: ['register'],
    purpose: '注册 codex_* 工具',
    impact: '缺少 tools.register 时插件无法提供任何能力（加载时给出明确报错）',
  },
  {
    service: 'systemPrompt',
    required: false,
    members: ['context'],
    purpose: '注入简短的 Codex Crew 工作流提示',
    impact: '不注入流程提示；五个工具的描述本身仍完整可用',
  },
  {
    service: 'sessions',
    required: false,
    members: ['get'],
    purpose: '按 SessionId 取回会话对象，用于读取会话工作目录',
    impact: '无法解析会话工作目录，退回 workingDirectory、process.cwd() 或配置的 cwd',
  },
  {
    service: 'workingDirectory',
    required: false,
    members: ['get'],
    purpose: '读取当前会话已提交的工作目录作为 Codex 的 cwd',
    impact: '同上：退回 process.cwd() 或配置的 cwd',
  },
])

/** Cordis primitives the adapter relies on, in addition to the services above. */
export const HOST_CORE_MEMBERS = Object.freeze(['get', 'effect', 'on'])

function safeGet(ctx, key) {
  try {
    if (ctx && typeof ctx.get === 'function') return ctx.get(key)
    return ctx ? ctx[key] : undefined
  } catch {
    return undefined
  }
}

function callerPath() {
  const stack = new Error('probe').stack ?? ''
  const lines = stack.split('\n').slice(2)
  return lines.map((line) => line.trim()).join(' | ')
}

/**
 * Read-only capability report. Pure observation: never calls a host method that
 * mutates state and never throws for a missing service.
 */
export function probeHost(ctx) {
  const checks = []
  let missingRequired = false
  let degraded = false

  for (const item of HOST_SURFACE) {
    const svc = safeGet(ctx, item.service)
    const present = svc !== undefined && svc !== null
    const members = {}
    for (const member of item.members) {
      members[member] = present && typeof svc[member] === 'function'
    }
    const missing = Object.keys(members).filter((m) => !members[m])
    if (missing.length > 0) {
      if (item.required) missingRequired = true
      else degraded = true
    }
    checks.push({
      service: item.service,
      required: item.required,
      present,
      members,
      missing,
      status: missing.length === 0 ? 'ok' : present ? 'partial' : 'absent',
      purpose: item.purpose,
      impact: missing.length === 0 ? null : item.impact,
    })
  }

  const core = {}
  for (const member of HOST_CORE_MEMBERS) core[member] = !!ctx && typeof ctx[member] === 'function'
  const missingCore = Object.keys(core).filter((m) => !core[m])
  if (missingCore.length > 0) degraded = true

  return {
    testedDshVersion: TESTED_DSH_VERSION,
    pluginApiVersion: 1,
    status: missingRequired ? 'incompatible' : degraded || missingCore.length > 0 ? 'degraded' : 'ok',
    core,
    missingCore,
    services: checks,
  }
}

function tryCall(ctx, fn, fallback) {
  try {
    const value = fn()
    return value === undefined ? fallback : value
  } catch {
    return fallback
  }
}

/** Cordis `effect` when available, plain call + dispose listener otherwise. */
export function ownEffect(ctx, register) {
  if (typeof ctx.effect === 'function') {
    const owned = ctx.effect(() => {
      const dispose = register()
      return typeof dispose === 'function' ? dispose : () => {}
    })
    return typeof owned === 'function' ? owned : () => {}
  }
  let dispose = () => {}
  try {
    const result = register()
    if (typeof result === 'function') dispose = result
  } catch (err) {
    console.error('[codex-crew] register failed', err)
  }
  if (typeof ctx.on === 'function') {
    try {
      ctx.on('dispose', dispose)
      return dispose
    } catch {
      /* ignore */
    }
  }
  return dispose
}

/**
 * Build the adapter used by the rest of the plugin. Nothing outside this file
 * reads `ctx.*` service members directly.
 */
export function createHostAdapter(ctx) {
  const readSessions = () => safeGet(ctx, 'sessions')
  const readWorkingDirectory = () => safeGet(ctx, 'workingDirectory')
  const readSystemPrompt = () => safeGet(ctx, 'systemPrompt')

  return {
    ctx,
    /** The same read-only capability report, behind the adapter. */
    probe() {
      return probeHost(ctx)
    },

    /** Own one registration with the Cordis lifecycle. */
    effect(register) {
      return ownEffect(ctx, register)
    },

    /** Listen for the plugin scope being disposed (returns true when attached). */
    onDispose(fn) {
      if (typeof ctx.on !== 'function') return false
      try {
        ctx.on('dispose', fn)
        return true
      } catch {
        return false
      }
    },

    /** Session id the tool call belongs to, or 'global' when there is no agent. */
    sessionIdOf(exec) {
      const agent = exec && exec.agent
      const raw = agent && (agent.id ?? (agent.session && agent.session.id))
      return typeof raw === 'string' && raw !== '' ? raw : 'global'
    },

    /** Session header cwd if the session object is reachable; never throws. */
    sessionCwd(sessionId) {
      if (!sessionId || sessionId === 'global') return null
      const sessions = readSessions()
      if (!sessions || typeof sessions.get !== 'function') return null
      const session = tryCall(ctx, () => sessions.get(sessionId), null)
      const header = session && session.header
      return header && typeof header.cwd === 'string' && header.cwd !== '' ? header.cwd : null
    },

    /** Best-effort current working directory of the calling session. */
    resolveCwd(exec) {
      const sessionId = this.sessionIdOf(exec)
      const sessions = readSessions()
      const wd = readWorkingDirectory()
      if (sessions && typeof sessions.get === 'function' && wd && typeof wd.get === 'function') {
        const dir = tryCall(ctx, () => {
          const session = sessions.get(sessionId)
          return session ? wd.get(session) : undefined
        }, undefined)
        if (typeof dir === 'string' && dir !== '') return { cwd: dir, source: 'workingDirectory' }
      }
      const headerCwd = this.sessionCwd(sessionId)
      if (headerCwd) return { cwd: headerCwd, source: 'session.header.cwd' }
      return { cwd: process.cwd(), source: 'process.cwd' }
    },

    /** Register one model-visible tool. Throws when tools.register is unavailable. */
    registerTool(tool) {
      const tools = safeGet(ctx, 'tools')
      if (!tools || typeof tools.register !== 'function') {
        throw new Error(
          `[${'codex-crew'}] 当前 DSH 没有可用的 ctx.tools.register —— 插件与本版本不兼容，请运行 codex_doctor 查看宿主能力报告并参照 UPGRADE.md 修复。`,
        )
      }
      return tools.register(tool)
    },

    /** Register the optional dynamic workflow hint. Returns a disposer (maybe no-op). */
    registerGuidance(hint) {
      const sp = readSystemPrompt()
      if (!sp || typeof sp.context !== 'function') return { registered: false, dispose: () => {} }
      try {
        const dispose = sp.context({ name: 'codex-crew-guidance', order: 210, text: hint })
        return { registered: true, dispose: typeof dispose === 'function' ? dispose : () => {} }
      } catch (err) {
        console.error('[codex-crew] systemPrompt.context registration failed:', err && err.message)
        return { registered: false, dispose: () => {} }
      }
    },

    /** Raw lookups kept here so diagnostics never reach into ctx elsewhere. */
    peek(service) {
      return safeGet(ctx, service)
    },

    versionHint() {
      // Provenance only; not used for any decision. Helps diagnostics attach to
      // the right DSH build when users paste a codex_doctor report.
      const env = process.env
      const info = {}
      for (const key of ['DSH_PROFILE', 'DSH_PROFILE_DIR', 'DSH_INSTALL_DIR', 'DSH_HOME']) {
        if (env[key]) info[key] = env[key]
      }
      return info
    },
  }
}
