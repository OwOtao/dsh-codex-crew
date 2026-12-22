/**
 * Test doubles. Not part of the published runtime: `files` in package.json
 * excludes test/, and nothing under src/ imports this directory.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export function tempDir(prefix = 'codex-crew-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

/** Minimal stand-in for the DSH/Cordis context, shaped like 0.3.0-rc.4. */
export function makeFakeCtx({ sessionId = 'session-test', cwd = process.cwd(), omit = [] } = {}) {
  const registered = new Map()
  const guidance = []
  const events = new Map()
  const cleanups = []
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
        return () => {
          const i = guidance.indexOf(input)
          if (i >= 0) guidance.splice(i, 1)
        }
      },
    },
    workingDirectory: { get: (session) => session.cwd },
    sessions: { get: (id) => (id === sessionId ? { id, cwd, header: { cwd } } : undefined) },
  }
  for (const key of omit) delete services[key]

  const ctx = {}
  if (!omit.includes('get')) ctx.get = (key) => services[key]
  if (!omit.includes('effect')) {
    ctx.effect = (fn) => {
      const dispose = fn()
      return dispose
    }
  }
  if (!omit.includes('on')) {
    ctx.on = (event, fn) => {
      if (!events.has(event)) events.set(event, [])
      events.get(event).push(fn)
      return () => {}
    }
  }
  if (omit.includes('tools')) {
    ctx.get = (key) => (key === 'tools' ? undefined : services[key])
  }

  return {
    ctx,
    registered,
    guidance,
    events,
    cleanups,
    emit(event) {
      for (const fn of events.get(event) ?? []) fn()
    },
    dispose() {
      for (const fn of cleanups) fn()
      for (const fn of [...(events.get('dispose') ?? [])]) fn()
    },
  }
}

export function callTool(registered, name, args, exec = { signal: new AbortController().signal, agent: { id: 'session-test' } }) {
  const tool = registered.get(name)
  if (!tool) throw new Error(`tool not registered: ${name}`)
  return tool.execute(args, exec)
}

/** Deterministic fake Codex runner; `script` is an array of result factories. */
export function scriptedRunner(script) {
  const calls = []
  let i = 0
  return {
    calls,
    runner: {
      async runCodex(options) {
        calls.push(options)
        const step = script[i++]
        if (!step) throw new Error('fake runner: script exhausted')
        return typeof step === 'function' ? step(options) : step
      },
      async probeCodexVersion() {
        return { available: true, version: 'codex-cli fake 9.9.9', error: null }
      },
      async collectGitEvidence() {
        return { vcs: 'none' }
      },
    },
  }
}

export function okResult(threadId, finalMessage, extra = {}) {
  return {
    ok: true,
    exitCode: 0,
    exitSignal: null,
    reason: 'completed',
    error: null,
    threadId,
    finalMessage,
    usage: { input_tokens: 10, output_tokens: 2 },
    events: [{ kind: 'message', text: finalMessage.slice(0, 60) }],
    eventCount: 4,
    notices: [],
    changedFiles: [],
    durationMs: 5,
    ...extra,
  }
}
