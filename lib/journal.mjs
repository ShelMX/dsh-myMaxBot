import { mkdir, open, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import crypto from 'node:crypto'
import path from 'node:path'

/**
 * Журнал обработки апдейтов: `<dir>/<mid>.json`.
 *
 * Заявка (`claim`) — `open(..., 'wx')`, атомарная и неделимая: файл достаётся
 * ровно одному экземпляру. Стадии только вперёд:
 *   received → ack → thread → answered | failed | skipped
 *
 * `skipped` — сообщение пропущено намеренно (например, `gap` после паузы):
 * терминальная стадия, второй ход не начинается, восстановление её не видит.
 *
 * `received` — сообщение замечено, ход ещё не начинался: после падения его
 * можно безопасно доработать (второго хода не было). `ack`/`thread` — ход уже
 * создан/начался: после падения можно только поправить квитанцию, новый ход
 * запрещён. `answered`/`failed` — терминальные.
 */

export const JOURNAL_STAGES = ['received', 'ack', 'thread', 'answered', 'failed', 'skipped']
const RANK = { received: 0, ack: 1, thread: 2, answered: 3, failed: 4, skipped: 4 }
const TERMINAL = new Set(['answered', 'failed', 'skipped'])
export const DEFAULT_STALE_MS = 40_000
export const DEFAULT_MAX_ATTEMPTS = 3
export const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
export const DEFAULT_MAX_FILES = 5000

export class JournalUnavailable extends Error {
  constructor(message, options = {}) {
    super(message, options)
    this.name = 'JournalUnavailable'
    this.code = 'JOURNAL_UNWRITABLE'
  }
}

function keyOf(mid) {
  const clean = String(mid ?? '')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .slice(0, 120)
  return clean || `anon_${crypto.createHash('sha1').update(String(mid ?? '')).digest('hex').slice(0, 16)}`
}

export function createJournal({
  dir,
  now = Date.now,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  maxAgeMs = DEFAULT_MAX_AGE_MS,
  maxFiles = DEFAULT_MAX_FILES,
} = {}) {
  if (!dir) throw new Error('createJournal: не передан dir')

  const fileOf = (key) => path.join(dir, `${key}.json`)

  async function writeAtomic(file, record) {
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
    try {
      await writeFile(tmp, JSON.stringify(record))
      await rename(tmp, file)
    } catch (error) {
      try {
        await unlink(tmp)
      } catch {
        // временного файла могло не быть
      }
      throw new JournalUnavailable(`журнал не пишется: ${error?.code ?? error}`, { cause: error })
    }
  }

  async function read(keyOrMid) {
    try {
      const raw = await readFile(fileOf(keyOf(keyOrMid)), 'utf8')
      const record = JSON.parse(raw)
      return record && typeof record === 'object' ? record : null
    } catch {
      return null
    }
  }

  /**
   * Заявка на mid. Возвращает `{won, record}`; `won:false` — уже занято,
   * второй ход не начинать. Ошибка диска — JournalUnavailable (fail-closed).
   */
  async function claim(mid, { update, pid = process.pid, chatId } = {}) {
    const key = keyOf(mid)
    const file = fileOf(key)
    try {
      await mkdir(dir, { recursive: true })
    } catch (error) {
      throw new JournalUnavailable(`каталог журнала не создаётся: ${error?.code ?? error}`, { cause: error })
    }
    const at = now()
    const record = {
      v: 1,
      mid: String(mid),
      stage: 'received',
      attempts: 1,
      pid,
      at,
      ...(chatId !== undefined ? { chatId } : {}),
      ...(update !== undefined ? { update } : {}),
    }
    let handle
    try {
      handle = await open(file, 'wx')
    } catch (error) {
      if (error?.code === 'EEXIST') {
        const existing = await read(key)
        return { won: false, record: existing, key }
      }
      throw new JournalUnavailable(`заявка не пишется: ${error?.code ?? error}`, { cause: error })
    }
    try {
      await handle.writeFile(JSON.stringify(record))
    } catch (error) {
      await handle.close().catch(() => {})
      await unlink(file).catch(() => {})
      throw new JournalUnavailable(`заявка не дописана: ${error?.code ?? error}`, { cause: error })
    } finally {
      await handle.close().catch(() => {})
    }
    return { won: true, record, key }
  }

  /**
   * Перевести в следующую стадию. Назад нельзя; из терминальной — нельзя.
   * `patch` дописывает поля (ackMid, sessionId, reason) и не даёт им потеряться.
   */
  async function stage(mid, next, patch = {}) {
    if (!JOURNAL_STAGES.includes(next)) throw new Error(`journal: неизвестная стадия ${next}`)
    const key = keyOf(mid)
    const record = await read(key)
    if (!record) return { ok: false, reason: 'missing', record: null }
    if (TERMINAL.has(record.stage)) return { ok: false, reason: 'terminal', record }
    const current = RANK[record.stage] ?? 0
    if (RANK[next] < current) return { ok: false, reason: 'backwards', record }
    const updated = { ...record, ...patch, stage: next, at: now() }
    await writeAtomic(fileOf(key), updated)
    return { ok: true, record: updated }
  }

  /** Ещё одна попытка: только для не терминальных записей. */
  async function bumpAttempt(mid, patch = {}) {
    const key = keyOf(mid)
    const record = await read(key)
    if (!record || TERMINAL.has(record.stage)) return null
    const updated = { ...record, ...patch, attempts: (Number(record.attempts) || 1) + 1, at: now() }
    await writeAtomic(fileOf(key), updated)
    return updated
  }

  /**
   * Кандидаты восстановления: `received` — доработать (retry), `ack`/`thread` —
   * только квитанция (recover), исчерпавшие attempts — закрыть (giveup).
   * Терминальные и свежие не попадают.
   */
  async function resumeCandidates(at = now(), { staleMs = DEFAULT_STALE_MS } = {}) {
    let names
    try {
      names = await readdir(dir)
    } catch (error) {
      if (error?.code === 'ENOENT') return []
      throw new JournalUnavailable(`журнал не читается: ${error?.code ?? error}`, { cause: error })
    }
    const candidates = []
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const record = await read(name.slice(0, -'.json'.length))
      if (!record || !JOURNAL_STAGES.includes(record.stage)) continue
      if (TERMINAL.has(record.stage)) continue
      if (at - Number(record.at ?? 0) < staleMs) continue
      const attempts = Number(record.attempts) || 1
      let action
      if (attempts >= maxAttempts) action = 'giveup'
      else if (record.stage === 'received') action = 'retry'
      else action = 'recover'
      candidates.push({ mid: record.mid, key: name.slice(0, -'.json'.length), action, record })
    }
    candidates.sort((a, b) => Number(a.record.at) - Number(b.record.at))
    return candidates
  }

  /** Удалить старые записи и лишние сверх лимита. */
  async function prune(at = now(), { ageMs = maxAgeMs, limit = maxFiles } = {}) {
    let names
    try {
      names = (await readdir(dir)).filter((name) => name.endsWith('.json'))
    } catch (error) {
      if (error?.code === 'ENOENT') return { removed: [] }
      throw new JournalUnavailable(`журнал не читается: ${error?.code ?? error}`, { cause: error })
    }
    const records = []
    for (const name of names) {
      const record = await read(name.slice(0, -'.json'.length))
      if (!record) {
        records.push({ name, at: 0, broken: true })
        continue
      }
      records.push({ name, at: Number(record.at ?? 0) })
    }
    records.sort((a, b) => a.at - b.at)
    const removed = []
    const keep = []
    for (const item of records) {
      if (at - item.at > ageMs || records.length - removed.length > limit) removed.push(item.name)
      else keep.push(item.name)
    }
    // Второй проход не нужен: сортировка по at уже оставила самые свежие.
    for (const name of removed) {
      try {
        await unlink(path.join(dir, name))
      } catch (error) {
        if (error?.code !== 'ENOENT') throw new JournalUnavailable(`журнал не чистится: ${error?.code ?? error}`, { cause: error })
      }
    }
    return { removed }
  }

  return {
    dir,
    claim,
    read,
    stage,
    bumpAttempt,
    resumeCandidates,
    prune,
    keyOf,
  }
}
