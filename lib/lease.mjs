import { open, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import crypto from 'node:crypto'
import { isAlive, processStartTime, sameProcess } from './proc.mjs'

/**
 * Замок-аренда «один опрос на машину».
 *
 * Файл замка — не флаг «я вождь», а запись об аренде:
 *   { v: 2, pid, boot, startedAt, at }
 * `at` обновляет heartbeat (раз в 5 с), `boot` — случайный id процесса.
 * Аренда живёт `ttl` после последнего `at`; после `staleLimit` её можно
 * забрать у живого, но зависшего pid (аварийный выход), не дожидаясь ttl.
 *
 * Политика ошибок (fail-closed): каталог не пишется → `LeaseUnavailable`,
 * цикл опроса не стартует. Режим соло включается только явно (MAXBOT_SOLO=1)
 * в poller.mjs, не здесь: замок не должен молча врать «я вождь».
 */

export const LEASE_VERSION = 2
export const DEFAULT_TTL = 60_000
export const DEFAULT_STALE_LIMIT = 240_000
export const DEFAULT_HEARTBEAT_MS = 5_000

/** Запись замка читается, но занять его нельзя: каталог/файл не пишется. */
export class LeaseUnavailable extends Error {
  constructor(message, options = {}) {
    super(message, options)
    this.name = 'LeaseUnavailable'
    this.code = 'LOCK_UNWRITABLE'
  }
}

/** Случайный id процесса: отличает наш процесс от чужого с тем же pid. */
export function bootId() {
  return crypto.randomBytes(6).toString('hex')
}

function numeric(value) {
  const number = Number(value)
  return Number.isFinite(number) ? number : 0
}

/**
 * @param {object} options
 * @param {string} options.file путь leader.json
 * @param {number} [options.pid] pid арендатора
 * @param {string} [options.boot] boot-id арендатора
 * @param {number} [options.startedAt] начало процесса (epoch ms)
 * @param {number} [options.ttl] сколько аренда жива без heartbeat
 * @param {number} [options.staleLimit] когда можно забрать у живого pid
 * @param {number} [options.heartbeatMs] период heartbeat
 * @param {boolean} [options.heartbeat] выключить таймер (тесты)
 * @param {(pid:number)=>boolean} [options.alive] проверка жизни pid
 * @param {(pid:number, startedAt:number)=>boolean|null} [options.sameProcess] сверка старта
 * @param {()=>number} [options.now] часы
 * @param {(info:object)=>void} [options.onTake]
 * @param {(info:object)=>void} [options.onSteal]
 * @param {(info:object)=>void} [options.onLost]
 * @param {(error:Error)=>void} [options.onError]
 */
export function createLease({
  file,
  pid = process.pid,
  boot = bootId(),
  startedAt = processStartTime(pid) ?? Date.now(),
  ttl = DEFAULT_TTL,
  staleLimit = Math.max(DEFAULT_STALE_LIMIT, ttl * 4),
  heartbeatMs = DEFAULT_HEARTBEAT_MS,
  heartbeat = true,
  alive = isAlive,
  sameProcess: same = sameProcess,
  now = Date.now,
  onTake,
  onSteal,
  onLost,
  onError,
} = {}) {
  if (!file) throw new Error('createLease: не передан file')
  const me = { pid: numeric(pid), boot, startedAt: numeric(startedAt) || now() }

  let held = false
  let lastAt = 0
  let lostNotified = false
  let timer = null
  const lostListeners = new Set()

  const record = (at = now()) => ({ v: LEASE_VERSION, pid: me.pid, boot: me.boot, startedAt: me.startedAt, at })
  const info = (extra = {}) => ({ pid: me.pid, boot: me.boot, startedAt: me.startedAt, file, ...extra })

  async function snapshot() {
    let raw
    try {
      raw = await readFile(file, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return { exists: false, lock: null, corrupt: false }
      throw new LeaseUnavailable(`замок не читается: ${error?.code ?? error?.message ?? error}`, { cause: error })
    }
    if (!raw.trim()) return { exists: true, lock: null, corrupt: true }
    try {
      const lock = JSON.parse(raw)
      if (!lock || typeof lock !== 'object' || Array.isArray(lock)) return { exists: true, lock: null, corrupt: true }
      return { exists: true, lock, corrupt: false }
    } catch {
      return { exists: true, lock: null, corrupt: true }
    }
  }

  /**
   * Битый замок обычно означает «файл только что создан, запись ещё идёт»:
   * даём короткую паузу и перечитываем, прежде чем забирать. Иначе девять
   * процессов на старте сносят замок победителя, и его пачка апдейтов теряется.
   */
  async function stableSnapshot() {
    let snap = await snapshot()
    for (let attempt = 0; attempt < 3 && snap.corrupt; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 40))
      snap = await snapshot()
    }
    return snap
  }

  /** Запись принадлежит этому объекту аренды (тот же pid; boot — при v2). */
  function ownedBy(lock) {
    if (!lock || numeric(lock.pid) !== me.pid) return false
    if (lock.v === undefined) return true // v1: pid — единственный признак
    return numeric(lock.v) < LEASE_VERSION || lock.boot === me.boot
  }

  /**
   * Что делать с чужой записью:
   *   take — pid мёртв/нулевой/битый/аренда просрочена;
   *   wait — pid жив и запись свежая (в т.ч. переиспользованный pid: ждём
   *          staleLimit, чтобы не сорвать чужой ttl).
   */
  function evaluate(lock) {
    const owner = numeric(lock.pid)
    if (owner <= 0) return { take: true, reason: 'pid-zero' }
    if (!alive(owner)) return { take: true, reason: 'pid-dead' }
    const age = now() - numeric(lock.at)
    if (age > staleLimit) return { take: true, reason: 'stale', age }
    const samePid = owner === me.pid
    if (!samePid && lock.v === LEASE_VERSION && numeric(lock.startedAt) > 0) {
      const verdict = same(owner, numeric(lock.startedAt))
      if (verdict === false) return { take: false, reason: 'pid-reused', age, until: numeric(lock.at) + staleLimit }
    }
    if (lock.v !== undefined && numeric(lock.v) > LEASE_VERSION) return { take: false, reason: 'foreign-proto', age }
    return { take: false, reason: 'live', age }
  }

  async function writeRecord(at = now()) {
    const handle = await open(file, 'wx')
    try {
      await handle.writeFile(JSON.stringify(record(at)))
    } finally {
      await handle.close()
    }
  }

  function markHeld(at) {
    held = true
    lastAt = numeric(at) || now()
    lostNotified = false
    startHeartbeat()
  }

  async function verifyOwn() {
    const { lock } = await snapshot()
    return ownedBy(lock)
  }

  async function takeover(reason, previous) {
    // unlink + O_EXCL: ровно один процесс проходит unlink и создаёт файл.
    try {
      await unlink(file)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw new LeaseUnavailable(`замок не снимается: ${error?.code ?? error}`, { cause: error })
    }
    try {
      await writeRecord()
    } catch (error) {
      if (error?.code === 'EEXIST') return false
      throw new LeaseUnavailable(`замок не пишется: ${error?.code ?? error}`, { cause: error })
    }
    if (!(await verifyOwn())) {
      held = false
      return false
    }
    markHeld(now())
    onSteal?.(info({ reason, previous }))
    return true
  }

  function startHeartbeat() {
    if (!heartbeat || timer) return
    timer = setInterval(() => {
      renew().catch((error) => {
        // Не продлили аренду — не имеем права опрашивать: отдаём лидерство.
        onError?.(error)
        lose('renew-failed')
      })
    }, heartbeatMs)
    timer.unref?.()
  }

  function stopHeartbeat() {
    if (timer) clearInterval(timer)
    timer = null
  }

  function lose(reason) {
    const wasHeld = held
    held = false
    lastAt = 0
    stopHeartbeat()
    if (wasHeld && !lostNotified) {
      lostNotified = true
      try {
        onLost?.(info({ reason }))
      } catch {
        // Колбэк не должен ломать замок.
      }
      for (const listener of lostListeners) {
        try {
          listener(info({ reason }))
        } catch {
          // слушатель не должен ломать замок
        }
      }
    }
  }

  /**
   * Продлить аренду. Читаем файл и проверяем, что он всё ещё наш: без этого
   * heartbeat перезаписал бы чужой замок, который уже забрали по staleLimit.
   */
  async function renew() {
    if (!held) return false
    const { lock } = await snapshot()
    if (!ownedBy(lock)) {
      lose('foreign-lock')
      return false
    }
    const at = now()
    const tmp = `${file}.${me.pid}.${boot}.tmp`
    try {
      await writeFile(tmp, JSON.stringify(record(at)))
      await rename(tmp, file)
    } catch (error) {
      try {
        await unlink(tmp)
      } catch {
        // временный файл мог не создаться
      }
      throw new LeaseUnavailable(`heartbeat не пишется: ${error?.code ?? error}`, { cause: error })
    }
    lastAt = at
    return true
  }

  async function ensure() {
    if (held) {
      try {
        return await renew()
      } catch (error) {
        lose('renew-failed')
        throw error
      }
    }
    const snap = await stableSnapshot()
    if (snap.exists && snap.lock && ownedBy(snap.lock)) {
      // Свой замок после перезапуска в том же процессе (или v1 нашего pid):
      // забираем без боя, но тут же переписываем в v2.
      held = true
      markHeld(snap.lock.at)
      try {
        await renew()
      } catch (error) {
        lose('renew-failed')
        throw error
      }
      onTake?.(info({ adopted: true }))
      return true
    }
    if (snap.exists && snap.corrupt) {
      const taken = await takeover('corrupt', null)
      if (taken) onTake?.(info({ stolen: 'corrupt' }))
      return taken
    }
    if (snap.exists && snap.lock) {
      const verdict = evaluate(snap.lock)
      if (!verdict.take) return false
      const taken = await takeover(verdict.reason, snap.lock)
      if (taken) onTake?.(info({ stolen: verdict.reason }))
      return taken
    }
    try {
      await writeRecord()
    } catch (error) {
      if (error?.code === 'EEXIST') return false // гонка: кто-то успел первым
      throw new LeaseUnavailable(`замок не пишется: ${error?.code ?? error}`, { cause: error })
    }
    if (!(await verifyOwn())) {
      held = false
      return false
    }
    markHeld(now())
    onTake?.(info({}))
    return true
  }

  /** Отпустить аренду: pid 0 — следующий вождь берёт сразу, без ожидания ttl. */
  async function drop() {
    stopHeartbeat()
    if (!held) return false
    const { lock } = await snapshot()
    if (!ownedBy(lock)) {
      held = false
      return false
    }
    const at = now()
    try {
      const tmp = `${file}.${me.pid}.${boot}.drop`
      await writeFile(tmp, JSON.stringify({ v: LEASE_VERSION, pid: 0, boot: '', startedAt: 0, at }))
      await rename(tmp, file)
    } catch (error) {
      held = false
      onError?.(error)
      try {
        await unlink(file)
      } catch {
        // файла уже нет — замок свободен
      }
      return false
    }
    held = false
    lastAt = 0
    return true
  }

  function heldAt() {
    return held ? lastAt : 0
  }

  function onLostCallback(callback) {
    lostListeners.add(callback)
    return () => lostListeners.delete(callback)
  }

  return {
    ensure,
    drop,
    heldAt,
    onLost: onLostCallback,
    isHeld: () => held,
    boot: me.boot,
    pid: me.pid,
    startedAt: me.startedAt,
  }
}
