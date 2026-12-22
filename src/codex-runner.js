/**
 * Codex CLI adapter: argv construction, spawned headless run, JSONL ingestion,
 * idle/total timeouts, abort → process-tree kill, and a tiny `--version` probe.
 *
 * Verified against codex-cli 0.179.0:
 *   codex exec --json --skip-git-repo-check [-m model] -C <cwd> -s <sandbox> -o <file> -
 *   codex exec resume --json --skip-git-repo-check [-m model] -o <file> <thread-id> -
 *
 * The prompt always goes through stdin (`-`), never the command line: no
 * quoting problems, no argv length limits. Resume keeps the thread's original
 * cwd / sandbox, so the child is spawned with `cwd` set to the mission cwd.
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createEventState, ingestJsonLine } from './codex-events.js'

export const CODEX_TESTED_VERSION = '0.179.0'

/**
 * Build the argv for a fresh or resumed non-interactive Codex run.
 * `mode === 'resume'` requires a non-empty `threadId`.
 */
export function buildCodexArgs({ mode = 'initial', threadId = null, cwd, model = '', sandbox = 'workspace-write', lastMessageFile }) {
  if (mode === 'resume' && (typeof threadId !== 'string' || threadId.trim() === '')) {
    throw new Error('resume requires a thread id')
  }
  const args = ['exec']
  if (mode === 'resume') args.push('resume')
  args.push('--json', '--skip-git-repo-check')
  if (model) args.push('-m', model)
  if (mode !== 'resume') {
    // `exec resume` has no -C / -s flags: it inherits cwd + sandbox from the thread.
    args.push('-C', cwd, '-s', sandbox)
  }
  args.push('-o', lastMessageFile)
  if (mode === 'resume') args.push(String(threadId).trim())
  args.push('-')
  return args
}

/** Quote one argument for cmd.exe when we have to use a shell (Windows .cmd shims). */
export function quoteWindowsArg(arg) {
  const s = String(arg)
  if (s === '') return '""'
  if (!/[\s"&|<>^()%!,;=]/.test(s)) return s
  return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`
}

/** Kill the child and its descendants (Codex may be reached through a .cmd shim). */
function terminateTree(child) {
  if (!child) return
  if (process.platform === 'win32' && child.pid) {
    // `taskkill /T` walks the live process tree, so the parent cmd.exe must
    // stay alive until it has run. Killing cmd.exe first would orphan the
    // node.exe grandchild, which then keeps our stdout pipe open.
    const root = process.env.SystemRoot || 'C:\\Windows'
    const exe = path.join(root, 'System32', 'taskkill.exe')
    let spawned = false
    try {
      const killer = spawn(exe, ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      })
      killer.on('error', () => {
        try {
          child.kill('SIGKILL')
        } catch {
          /* ignore */
        }
      })
      killer.on('close', () => {
        try {
          child.kill('SIGKILL')
        } catch {
          /* already gone */
        }
      })
      spawned = true
    } catch {
      /* fall through to the direct kill below */
    }
    setTimeout(
      () => {
        try {
          child.kill('SIGKILL')
        } catch {
          /* ignore */
        }
      },
      spawned ? 4000 : 0,
    ).unref?.()
    return
  }
  try {
    child.kill('SIGTERM')
  } catch {
    /* ignore */
  }
  setTimeout(() => {
    try {
      child.kill('SIGKILL')
    } catch {
      /* ignore */
    }
  }, 3000).unref?.()
}

function readFileTail(file) {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

/**
 * Windows CLI tools write stderr in the console code page (CP936/GBK on a
 * Chinese system), while our stdout JSON is UTF-8. Decode accordingly so the
 * error text we hand back to the manager is readable instead of mojibake.
 */
function decodeStderr(buf) {
  if (buf.length === 0) return ''
  const utf8 = buf.toString('utf8')
  if (!utf8.includes('\uFFFD')) return utf8
  try {
    return new TextDecoder('gbk').decode(buf)
  } catch {
    return utf8
  }
}

function withTimeout(exec) {
  return new Promise((resolve) => {
    let done = false
    const finish = (value) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => {
      try {
        exec.kill()
      } catch {
        /* ignore */
      }
      finish({ ok: false, stdout: '', stderr: '', code: null, error: 'timeout' })
    }, 8000)
    timer.unref?.()
    exec.on('error', (err) => finish({ ok: false, stdout: '', stderr: '', code: null, error: err.message }))
    exec.on('close', (code, signal) => finish({ ok: true, code, signal, error: null }))
  })
}

/** Quick stdout capture used for the version probe and git evidence. */
function capture(command, args, options = {}) {
  return new Promise((resolve) => {
    let child
    const opts = { cwd: options.cwd, windowsHide: true, env: options.env ?? process.env }
    try {
      if (process.platform === 'win32') {
        child = spawn([command, ...args].map(quoteWindowsArg).join(' '), { ...opts, shell: true })
      } else {
        child = spawn(command, args, opts)
      }
    } catch (err) {
      resolve({ code: null, stdout: '', stderr: String(err?.message ?? err) })
      return
    }
    const stdout = []
    const stderr = []
    let size = 0
    child.stdout.on('data', (chunk) => {
      if (size < 256 * 1024) {
        stdout.push(chunk)
        size += chunk.length
      }
    })
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 8) stderr.push(chunk)
    })
    child.on('error', (err) => {
      resolve({ code: null, stdout: stdout.join(''), stderr: String(err?.message ?? err) })
    })
    const result = withTimeout(child)
    result.then((out) => {
      resolve({
        code: out.code ?? null,
        stdout: stdout.join('').trim(),
        stderr: (stderr.join('') || out.stderr || out.error || '').trim(),
      })
    })
  })
}

/** `codex --version` → { available, version, error }. Never throws. */
export async function probeCodexVersion(codexPath, env = process.env) {
  const out = await capture(codexPath, ['--version'], { env })
  if (out.code === 0 && out.stdout) {
    const version = out.stdout.split(/\r?\n/)[0].trim()
    return { available: true, version, error: null }
  }
  return {
    available: false,
    version: null,
    error: out.stderr ? out.stderr.split(/\r?\n/).slice(0, 3).join(' ').slice(0, 400) : `exit code ${out.code}`,
  }
}

/** Optional post-run evidence: what git sees in the working directory. */
export async function collectGitEvidence(cwd) {
  if (typeof cwd !== 'string' || cwd === '') return null
  const status = await capture('git', ['-C', cwd, 'status', '--short'], { cwd })
  if (status.code !== 0) return { vcs: 'none' }
  const diff = await capture('git', ['-C', cwd, 'diff', '--stat'], { cwd })
  const branch = await capture('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], { cwd })
  return {
    vcs: 'git',
    branch: branch.code === 0 ? branch.stdout : null,
    status: status.stdout ? status.stdout.split(/\r?\n/).slice(0, 80) : [],
    diffStat: diff.code === 0 ? diff.stdout.split(/\r?\n/).slice(-40).join('\n') : null,
  }
}

/**
 * Run Codex once to completion. Resolves (never rejects) with:
 *   { ok, exitCode, reason, error, threadId, finalMessage, usage, events,
 *     eventCount, notices, changedFiles, durationMs, exitSignal }
 *
 * reason: 'completed' | 'exit' | 'turn-failed' | 'idle-timeout' |
 *         'max-duration' | 'aborted' | 'spawn-error'
 */
export async function runCodex({
  codexPath = 'codex',
  args,
  run,
  cwd,
  prompt,
  idleTimeoutMs = 10 * 60 * 1000,
  maxDurationMs = 120 * 60 * 1000,
  maxEvents = 120,
  signal,
  env = process.env,
  onThreadId,
  onSpawn,
} = {}) {
  const startedAt = Date.now()
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-crew-'))
  const lastMessageFile = path.join(workDir, 'last-message.txt')
  const state = createEventState()
  const result = (extra) => ({
    ok: false,
    exitCode: null,
    exitSignal: null,
    reason: null,
    error: null,
    threadId: state.threadId,
    finalMessage: state.finalMessage,
    usage: state.usage ?? null,
    events: state.timeline,
    eventCount: state.eventCount,
    notices: state.notices,
    changedFiles: state.changedFiles,
    durationMs: Date.now() - startedAt,
    ...extra,
  })

  if (signal?.aborted) {
    safeRemove(workDir)
    return result({ ok: false, reason: 'aborted', error: '执行在启动前已被取消' })
  }

  const spec = run ?? {}
  const argv =
    args ??
    buildCodexArgs({
      mode: spec.mode ?? 'initial',
      threadId: spec.threadId ?? null,
      cwd,
      model: spec.model ?? '',
      sandbox: spec.sandbox ?? 'workspace-write',
      lastMessageFile,
    })

  return await new Promise((resolve) => {
    let child = null
    let settled = false
    let stopReason = null
    let stderrChunks = []
    let stderrBytes = 0
    const stderrText = () => {
      const buf = Buffer.concat(stderrChunks)
      const text = decodeStderr(buf)
      return text.length > 8000 ? text.slice(-8000) : text
    }
    let stdoutRest = ''
    let nonJson = 0
    let lastActivity = Date.now()
    let lastReportedThread = null
    let hardStopTimer = null

    const cleanup = () => {
      clearInterval(watch)
      if (hardStopTimer) clearTimeout(hardStopTimer)
      if (signal) signal.removeEventListener('abort', onAbort)
    }

    const settle = (extra) => {
      if (settled) return
      settled = true
      cleanup()
      // Release any pipe a stray grandchild might still hold.
      try {
        child?.stdout?.destroy()
        child?.stderr?.destroy()
      } catch {
        /* ignore */
      }
      const fileText = state.finalMessage ? '' : readFileTail(lastMessageFile)
      safeRemove(workDir)
      resolve(
        result({
          finalMessage: state.finalMessage || fileText,
          ...extra,
        }),
      )
    }

    const markStopped = (why) => {
      if (stopReason) return
      stopReason = why
      terminateTree(child)
      hardStopTimer = setTimeout(() => {
        settle({
          ok: false,
          exitCode: child?.exitCode ?? null,
          reason: why,
          error: describeStop(why, stderrText()),
        })
      }, 8000)
      hardStopTimer.unref?.()
    }

    const onAbort = () => markStopped('aborted')
    if (signal) signal.addEventListener('abort', onAbort, { once: true })

    const watch = setInterval(() => {
      const now = Date.now()
      if (idleTimeoutMs > 0 && now - lastActivity >= idleTimeoutMs) markStopped('idle-timeout')
      else if (maxDurationMs > 0 && now - startedAt >= maxDurationMs) markStopped('max-duration')
    }, 500)
    watch.unref?.()

    try {
      if (process.platform === 'win32') {
        const line = [codexPath, ...argv].map(quoteWindowsArg).join(' ')
        child = spawn(line, { cwd, env, shell: true, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
      } else {
        child = spawn(codexPath, argv, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
      }
    } catch (err) {
      settle({ ok: false, reason: 'spawn-error', error: `无法启动 Codex：${err?.message ?? err}` })
      return
    }

    try {
      onSpawn?.(child.pid ?? null)
    } catch {
      /* observational only */
    }

    child.on('error', (err) => {
      settle({
        ok: false,
        reason: 'spawn-error',
        error: `无法启动 Codex（${codexPath}）：${err?.message ?? err}。请确认已安装 Codex CLI 并可在 PATH 中找到，或在插件配置中设置 codexPath`,
      })
    })

    child.stdin.on('error', () => {})
    try {
      child.stdin.end(typeof prompt === 'string' ? prompt : '', 'utf8')
    } catch {
      /* the close/error handlers report the real failure */
    }

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      lastActivity = Date.now()
      stdoutRest += chunk
      let index
      while ((index = stdoutRest.indexOf('\n')) >= 0) {
        const line = stdoutRest.slice(0, index).replace(/\r$/, '')
        stdoutRest = stdoutRest.slice(index + 1)
        if (line.trim() === '') continue
        if (!ingestJsonLine(state, line, maxEvents)) nonJson += 1
        if (state.threadId && state.threadId !== lastReportedThread) {
          lastReportedThread = state.threadId
          try {
            onThreadId?.(state.threadId)
          } catch {
            /* persistence callback must never break the run */
          }
        }
      }
    })

    child.stderr.on('data', (chunk) => {
      lastActivity = Date.now()
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      stderrChunks.push(buf)
      stderrBytes += buf.length
      // Keep roughly the last 16 KB; GBK/UTF-8 stay under 2 bytes per unit here.
      while (stderrBytes > 16384 && stderrChunks.length > 1) {
        stderrBytes -= stderrChunks.shift().length
      }
    })

    child.on('close', (code, exitSignal) => {
      if (stdoutRest.trim() !== '') {
        if (!ingestJsonLine(state, stdoutRest, maxEvents)) nonJson += 1
        stdoutRest = ''
      }
      const base = { exitCode: code ?? null, exitSignal: exitSignal ?? null }
      if (stopReason === 'aborted') {
        settle({ ...base, ok: false, reason: 'aborted', error: '执行被取消（用户中止或会话关闭），已终止 Codex 进程树' })
      } else if (stopReason === 'idle-timeout' || stopReason === 'max-duration') {
        settle({ ...base, ok: false, reason: stopReason, error: describeStop(stopReason, stderrText()) })
      } else if (state.turnFailed) {
        settle({ ...base, ok: false, reason: 'turn-failed', error: state.failureMessage ?? 'Codex turn failed' })
      } else if (code !== 0) {
        const tail = stderrText().trim()
        settle({
          ...base,
          ok: false,
          reason: 'exit',
          error: `Codex 退出码 ${String(code)}${tail ? `：${tail.slice(-1200)}` : ''}`,
        })
      } else {
        settle({ ...base, ok: true, reason: 'completed' })
      }
    })
  })
}

function describeStop(reason, stderrTail) {
  const tail = (stderrTail ?? '').trim()
  const detail = tail ? `；stderr 末尾：${tail.slice(-400)}` : ''
  if (reason === 'idle-timeout') return `Codex 连续无输出超过限制，已被终止（已保留 threadId，可再次 codex_dispatch 续接）${detail}`
  if (reason === 'max-duration') return `Codex 运行超过单次总时长上限，已被终止（已保留 threadId，可再次 codex_dispatch 续接）${detail}`
  return `执行被终止：${String(reason)}${detail}`
}

function safeRemove(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    /* temp files only */
  }
}
