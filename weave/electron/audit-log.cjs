// Audit log.
//
// Every mutating thing an assistant does through Weave is appended here: who
// asked, when, which domain or path, what happened. The log is plain JSON Lines
// in a user-visible folder so it can be read, grepped, or shipped elsewhere —
// an audit trail that only exists inside the app is not an audit trail.
//
// Deliberately records decisions, not payloads: no file contents, no typed text.
// A log that copies the data it describes becomes a second place to leak it.

const fs = require('node:fs')
const path = require('node:path')

function auditDir() {
  const { app } = require('electron')
  return path.join(app.getPath('documents'), 'Weave', 'audit')
}

function todayFile() {
  const stamp = new Date().toISOString().slice(0, 10)
  return path.join(auditDir(), `audit-${stamp}.jsonl`)
}

/**
 * Append one record.
 *
 * @param {{
 *   action: string,          // e.g. 'capture.run', 'form.fill', 'file.delete'
 *   target?: string,         // path or URL the action touched
 *   outcome: 'ok' | 'denied' | 'failed',
 *   detail?: string,
 *   meta?: object,
 * }} record
 */
function append(record) {
  const entry = {
    at: new Date().toISOString(),
    action: String(record.action ?? 'unknown'),
    target: record.target ? String(record.target).slice(0, 500) : undefined,
    outcome: record.outcome ?? 'ok',
    detail: record.detail ? String(record.detail).slice(0, 300) : undefined,
    meta: record.meta ?? undefined,
    pid: process.pid,
  }

  try {
    fs.mkdirSync(auditDir(), { recursive: true })
    fs.appendFileSync(todayFile(), JSON.stringify(entry) + '\n', 'utf8')
    return { ok: true, entry }
  } catch (error) {
    // Auditing must never break the action it is recording.
    return { ok: false, error: error.message, entry }
  }
}

/** Read the most recent entries, newest last. */
function recent(limit = 50) {
  try {
    const file = todayFile()
    if (!fs.existsSync(file)) return []
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean)
    return lines.slice(-limit).map((line) => {
      try {
        return JSON.parse(line)
      } catch {
        return { at: null, action: 'unparsable', raw: line.slice(0, 120) }
      }
    })
  } catch {
    return []
  }
}

module.exports = { append, recent, auditDir }
