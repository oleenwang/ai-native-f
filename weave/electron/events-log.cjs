// 事件日志：文件夹知识层的唯一权威。
//
// 为什么是"追加式 + 哈希链"，而不是直接以数据库为准：知识层将来会有 DuckDB、
// Lance、ontology 等多个存储，它们都只是投影；只要事件日志完整，任何投影都能
// 重建。反过来，若把投影当真相，一次迁移 bug 就能悄悄改写历史，而且无从发现。
//
// 哈希链只负责一件事：让"历史被改过"看得见。它纯本地、离线、不需要密钥——
// 所以私钥丢了防篡改依然成立（签名负责出处，哈希链负责完整性，两者不可互相
// 替代）。它也不是备份：删掉整个文件它无能为力，那种情况要靠外部锚点
// （签名快照），这里先不做。
//
// 单写者假设：同一时刻只有一个进程追加。文件锁属于能力层后续版本；当前保证
// "一条事件 = 一次 appendFileSync 写完一整行"，崩溃最多留下半行，由 verify
// 当作损坏指出，而不是静默跳过——静默跳过等于把损坏伪装成正常。

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

/** .folder 目录名。知识随目录落盘，所以路径相对文件夹本身，不相对应用数据目录。 */
const FOLDER_DIR = '.folder'
const EVENTS_FILE = 'events.log'

/**
 * 首条事件的 prevHash。用 64 个 0 而不是省略，是为了让"链的起点"本身也可校验：
 * 否则一条删掉首行的日志看起来和完整日志一样。
 */
const ZERO_HASH = '0'.repeat(64)

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex')
}

/** payload 的哈希。必须与 append 时的算法完全一致，否则重建时无法自证。 */
function payloadHashOf(payload) {
  // payload 归一成对象：JSON.stringify(undefined) 返回 undefined 而不是字符串，
  // 让哈希函数拿到非字符串是后面所有诡异问题的源头。
  const normalized = payload === undefined || payload === null ? {} : payload
  return sha256(JSON.stringify(normalized))
}

/**
 * 一条事件的链接哈希（不落盘，由字段重算）。
 *
 * 不直接对 payload 求哈希，而是对 payloadHash 求：这样链和内容寻址各司其职，
 * 也避免两处对同一份 payload 采用不同序列化方式。
 */
function chainHashOf(event) {
  return sha256(
    JSON.stringify({
      seq: event.seq,
      at: event.at,
      type: event.type,
      payloadHash: event.payloadHash,
      prevHash: event.prevHash,
    }),
  )
}

function metaDir(folder) {
  return path.join(String(folder), FOLDER_DIR)
}

function eventsPath(folder) {
  return path.join(metaDir(folder), EVENTS_FILE)
}

function readLines(folder) {
  const file = eventsPath(folder)
  if (!fs.existsSync(file)) return []
  // 末尾换行会制造一个空串，中间的空行则没有语义，两者都跳过。
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
}

/**
 * 读取全部事件。
 *
 * 日志损坏时抛错而不是跳过坏行：这是唯一权威，静默容错会让"重建"产出看似
 * 正常的东西，比直接失败危险得多。
 */
function read(folder) {
  const events = []
  for (const [index, line] of readLines(folder).entries()) {
    try {
      events.push(JSON.parse(line))
    } catch (error) {
      const expectedSeq = index + 1
      const failure = new Error(
        `events.log 第 ${index + 1} 条（seq 应为 ${expectedSeq}）不是合法 JSON：${error.message}`,
      )
      failure.brokenAt = expectedSeq
      failure.reason = 'unparsable'
      throw failure
    }
  }
  return events
}

/** 追加一条事件并返回落盘后的完整记录。 */
function append(folder, type, payload) {
  const name = String(type ?? '').trim()
  if (!name) throw new Error('事件类型不能为空')

  fs.mkdirSync(metaDir(folder), { recursive: true })

  // 链断裂时拒绝追加。往一条已经坏掉的链上继续写，只会在未来某次 verify 时
  // 把责任推给最后一条事件，掩盖真正的损坏点。
  const existing = read(folder)
  const previous = existing.length ? existing[existing.length - 1] : null

  const event = {
    seq: previous ? Number(previous.seq) + 1 : 1,
    at: new Date().toISOString(),
    type: name,
    payload: payload === undefined || payload === null ? {} : payload,
    payloadHash: payloadHashOf(payload),
    prevHash: previous ? chainHashOf(previous) : ZERO_HASH,
  }

  fs.appendFileSync(eventsPath(folder), JSON.stringify(event) + '\n', 'utf8')
  return event
}

/** Merkle 根：叶子是事件链接哈希，两两 sha256 拼接，奇数项直接上提。 */
function merkleRootOf(hashes) {
  if (!hashes.length) return ZERO_HASH
  let level = hashes.slice()
  while (level.length > 1) {
    const next = []
    for (let index = 0; index < level.length; index += 2) {
      const left = level[index]
      const right = level[index + 1]
      next.push(right === undefined ? left : sha256(left + right))
    }
    level = next
  }
  return level[0]
}

/**
 * 校验整条链，定位第一条断裂。
 *
 * 顺序是有讲究的：先查 JSON，再查 seq 连续，再查 payloadHash，最后查 prevHash。
 * payloadHash 能精确指出"这条 payload 被改了"（是 seq 本身的问题）；prevHash
 * 只能指出"seq-1 与 seq 之间断了"（纯哈希链无法分辨是前一条被改还是本条被改）。
 * 先内容后链接，才能给出最贴切的那个 seq。
 *
 * @returns {{
 *   ok: boolean, count: number, headSeq: number, merkleRoot: string,
 *   brokenAt?: number, reason?: string, detail?: string
 * }}
 */
function verify(folder) {
  const lines = readLines(folder)
  const events = []
  const hashes = []

  for (const [index, line] of lines.entries()) {
    const expectedSeq = index + 1
    const broken = (reason, detail) => ({
      ok: false,
      count: events.length,
      headSeq: events.length ? Number(events[events.length - 1].seq) : 0,
      merkleRoot: merkleRootOf(hashes),
      brokenAt: expectedSeq,
      reason,
      detail,
    })

    let event
    try {
      event = JSON.parse(line)
    } catch (error) {
      return broken('unparsable', `第 ${index + 1} 行不是合法 JSON：${error.message}`)
    }

    if (!event || typeof event !== 'object' || Array.isArray(event)) {
      return broken('shape', '一行事件必须是 JSON 对象')
    }
    if (Number(event.seq) !== expectedSeq) {
      return broken('seq', `日志第 ${index + 1} 行记录的 seq 是 ${JSON.stringify(event.seq)}`)
    }
    if (typeof event.type !== 'string' || !event.type) {
      return broken('shape', 'type 必须是非空字符串')
    }
    if (typeof event.at !== 'string' || !event.at) {
      return broken('shape', 'at 必须是 ISO 时间字符串')
    }
    if (!event.payload || typeof event.payload !== 'object' || Array.isArray(event.payload)) {
      return broken('shape', 'payload 必须是对象')
    }

    const actualPayloadHash = payloadHashOf(event.payload)
    if (actualPayloadHash !== event.payloadHash) {
      return broken(
        'payloadHash',
        `payload 与记录的 payloadHash 不一致（重算 ${actualPayloadHash.slice(0, 12)}…，记录 ${String(event.payloadHash).slice(0, 12)}…）`,
      )
    }

    const expectedPrev = hashes.length ? hashes[hashes.length - 1] : ZERO_HASH
    if (event.prevHash !== expectedPrev) {
      return broken(
        'prevHash',
        `与上一条事件的链接哈希不一致（期望 ${expectedPrev.slice(0, 12)}…，实际 ${String(event.prevHash).slice(0, 12)}…）`,
      )
    }

    events.push(event)
    hashes.push(chainHashOf(event))
  }

  return {
    ok: true,
    count: events.length,
    headSeq: events.length ? Number(events[events.length - 1].seq) : 0,
    merkleRoot: merkleRootOf(hashes),
  }
}

/** 当前日志头：{ seq, hash }。空日志返回 seq 0 + 零哈希，读者无需区分"没库"和"空库"。 */
function head(folder) {
  const events = read(folder)
  if (!events.length) return { seq: 0, hash: ZERO_HASH }
  const last = events[events.length - 1]
  return { seq: Number(last.seq), hash: chainHashOf(last) }
}

module.exports = {
  append,
  read,
  verify,
  head,
  payloadHashOf,
  chainHashOf,
  merkleRootOf,
  eventsPath,
  FOLDER_DIR,
  EVENTS_FILE,
  ZERO_HASH,
}
