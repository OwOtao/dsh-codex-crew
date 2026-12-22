/**
 * Codex CLI `--json` event reducer.
 *
 * Codex emits one JSON object per stdout line. This reducer is deliberately
 * tolerant: unknown event types and unknown item types are recorded but never
 * throw, non-JSON lines are ignored, and only a non-zero exit / `turn.failed`
 * / our own timeout marks a run as failed. That keeps the plugin working when
 * Codex adds new event kinds; only the handful of stable kinds used below
 * (`thread.started`, `item.completed` → `agent_message`, `turn.completed`,
 * `turn.failed`) matter to the state machine.
 */

export function createEventState() {
  return {
    threadId: null,
    finalMessage: '',
    usage: null,
    turnCompleted: false,
    turnFailed: false,
    failureMessage: null,
    notices: [],
    changedFiles: [],
    timeline: [],
    eventCount: 0,
    unknownTypes: {},
  }
}

function short(text, max) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim()
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

function pushTimeline(state, entry, maxEvents) {
  state.timeline.push(entry)
  const cap = maxEvents > 0 ? maxEvents : 120
  if (state.timeline.length > cap) state.timeline.splice(0, state.timeline.length - cap)
}

function addNotice(state, message, maxEvents) {
  const text = short(message, 400)
  if (!text) return
  if (state.notices.includes(text)) return
  if (state.notices.length < 12) state.notices.push(text)
  pushTimeline(state, { kind: 'notice', text: short(text, 160) }, maxEvents)
}

function handleItem(state, item, maxEvents) {
  if (!item || typeof item !== 'object') return
  switch (item.type) {
    case 'agent_message': {
      const text = typeof item.text === 'string' ? item.text : ''
      if (text) {
        state.finalMessage = text
        pushTimeline(state, { kind: 'message', text: short(text, 240) }, maxEvents)
      }
      break
    }
    case 'reasoning':
      // Reasoning text is internal; do not surface it as a deliverable.
      break
    case 'command_execution': {
      const command = item.command ?? item.command_line ?? ''
      const code = item.exit_code ?? item.exitCode
      const suffix = code === undefined || code === null ? '' : ` → exit ${code}`
      pushTimeline(state, { kind: 'command', text: short(`${command}${suffix}`, 220) }, maxEvents)
      break
    }
    case 'file_change': {
      const changes = Array.isArray(item.changes) ? item.changes : []
      const parts = []
      for (const change of changes) {
        const file = typeof change?.path === 'string' ? change.path : ''
        if (!file) continue
        if (!state.changedFiles.includes(file)) state.changedFiles.push(file)
        parts.push(`${change.kind ? `${change.kind} ` : ''}${file}`)
      }
      if (parts.length > 0) pushTimeline(state, { kind: 'file_change', text: short(parts.join(', '), 240) }, maxEvents)
      break
    }
    case 'mcp_tool_call': {
      const label = [item.server, item.tool].filter(Boolean).join('.') || 'mcp tool call'
      pushTimeline(state, { kind: 'tool', text: short(label, 160) }, maxEvents)
      break
    }
    case 'web_search': {
      pushTimeline(state, { kind: 'web', text: short(item.query ?? 'web search', 160) }, maxEvents)
      break
    }
    case 'todo_list':
      break
    case 'error':
      addNotice(state, item.message ?? 'codex item error', maxEvents)
      break
    default:
      pushTimeline(state, { kind: 'other', text: short(item.type ?? 'unknown item', 80) }, maxEvents)
  }
}

/**
 * Fold one decoded JSON event into `state`. Mutates and returns `state`.
 * `maxEvents` bounds the retained timeline (oldest entries are dropped).
 */
export function reduceCodexEvent(state, event, maxEvents = 120) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return state
  state.eventCount += 1
  const type = typeof event.type === 'string' ? event.type : ''
  switch (type) {
    case 'thread.started':
      if (typeof event.thread_id === 'string' && event.thread_id !== '') state.threadId = event.thread_id
      break
    case 'turn.started':
      break
    case 'item.completed':
      handleItem(state, event.item, maxEvents)
      break
    case 'turn.completed':
      state.turnCompleted = true
      if (event.usage && typeof event.usage === 'object') state.usage = event.usage
      break
    case 'turn.failed': {
      state.turnFailed = true
      const msg = event.error?.message ?? event.message ?? 'Codex turn failed'
      state.failureMessage = typeof msg === 'string' ? msg : JSON.stringify(msg)
      break
    }
    case 'error': {
      const msg = event.message ?? event.error?.message ?? 'Codex error event'
      addNotice(state, typeof msg === 'string' ? msg : JSON.stringify(msg), maxEvents)
      break
    }
    default:
      state.unknownTypes[type || '(untyped)'] = (state.unknownTypes[type || '(untyped)'] ?? 0) + 1
  }
  return state
}

/** Parse one stdout line. Returns true when it was a JSON object we ingested. */
export function ingestJsonLine(state, line, maxEvents = 120) {
  const text = typeof line === 'string' ? line.trim() : ''
  if (!text) return false
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return false
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
  reduceCodexEvent(state, parsed, maxEvents)
  return true
}
