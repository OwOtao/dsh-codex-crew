/**
 * Tiny JSON-file persistence for missions.
 *
 * One file per mission under `<dataDir>/missions/<id>.json`. Writes are atomic
 * (temp file + rename) so a crash can never leave half a JSON document.
 * No DSH service is involved: the format is plain JSON and stable across DSH
 * releases. Unknown fields are preserved on read/write (forward compatible).
 */

import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'

const ID_RE = /^[a-z0-9][a-z0-9-]{2,64}$/i

export function isValidMissionId(id) {
  return typeof id === 'string' && ID_RE.test(id)
}

export function createStore(dataDir, { now = () => Date.now() } = {}) {
  const missionsDir = path.join(dataDir, 'missions')
  fs.mkdirSync(missionsDir, { recursive: true })
  const cache = new Map()

  const fileOf = (id) => path.join(missionsDir, `${id}.json`)

  function newMissionId() {
    const stamp = now().toString(36)
    const rand = randomBytes(3).toString('hex')
    return `m-${stamp}-${rand}`
  }

  function load(id) {
    if (!isValidMissionId(id)) return undefined
    if (cache.has(id)) return cache.get(id)
    try {
      const text = fs.readFileSync(fileOf(id), 'utf8')
      const doc = JSON.parse(text)
      if (!doc || typeof doc !== 'object' || !Array.isArray(doc.tasks)) return undefined
      cache.set(id, doc)
      return doc
    } catch {
      return undefined
    }
  }

  function save(mission) {
    if (!mission || !isValidMissionId(mission.id)) throw new Error('invalid mission id')
    const file = fileOf(mission.id)
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    fs.writeFileSync(tmp, `${JSON.stringify(mission, null, 2)}\n`, 'utf8')
    fs.renameSync(tmp, file)
    cache.set(mission.id, mission)
    return mission
  }

  function list(sessionId = null) {
    const out = []
    let names = []
    try {
      names = fs.readdirSync(missionsDir)
    } catch {
      return out
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const mission = load(name.slice(0, -5))
      if (!mission) continue
      if (sessionId !== null && mission.sessionId !== sessionId) continue
      out.push(mission)
    }
    out.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    return out
  }

  function latest(sessionId) {
    return list(sessionId)[0]
  }

  return { dataDir, missionsDir, newMissionId, load, save, list, latest }
}
