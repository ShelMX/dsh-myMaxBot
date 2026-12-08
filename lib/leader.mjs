import { readFile, writeFile, rename, open, unlink } from 'node:fs/promises'

/**
 * Вождь на замке-файле: опрашивает один процесс, остальные ждут.
 *
 * Замок пишется через rename (читатель видит цельный файл), читается терпимо:
 * нечитаемый замок считается чужим и живым. Раньше нечитаемый замок удалялся,
 * из-за этого все окна Desktop становились вождями по очереди и опрашивали
 * MAX одновременно.
 *
 * Если замок записать нельзя (каталог только для чтения), `ensure` возвращает
 * true: одиночный экземпляр не должен вставать из-за замка, который ему не
 * нужен.
 */
export function createLeader({ file, ttl = 15_000, pid = process.pid, alive = isAlive, onTake } = {}) {
  if (!file) throw new Error('createLeader: нужен file')
  let until = 0

  async function readLock() {
    const raw = await readFile(file, 'utf8').catch(() => null)
    if (!raw) return { lock: null, readable: true }
    try {
      return { lock: JSON.parse(raw), readable: true }
    } catch {
      return { lock: null, readable: false }
    }
  }

  function isLeader(lock, now) {
    if (!lock) return false
    const at = Number(lock.at)
    if (!Number.isFinite(at) || now - at > ttl) return false
    const owner = Number(lock.pid)
    if (!Number.isFinite(owner) || owner <= 0) return false
    return alive(owner)
  }

  /** Первая заявка — эксклюзивное создание: гонку решает ядро, не мы. */
  async function claimLock(at) {
    const handle = await open(file, 'wx')
    try {
      await handle.writeFile(JSON.stringify({ pid, at }))
    } finally {
      await handle.close()
    }
  }

  /** Продление своего замка — через rename, читатель видит цельный файл. */
  async function refreshLock(at) {
    const tmp = `${file}.${pid}.tmp`
    await writeFile(tmp, JSON.stringify({ pid, at }))
    await rename(tmp, file)
  }

  async function ensure() {
    const now = Date.now()
    if (until > now) {
      await refreshLock(now).catch(() => {})
      return true
    }
    const { lock, readable } = await readLock()
    if (!readable) return false
    if (isLeader(lock, now)) return false
    if (lock) await unlink(file).catch(() => {})
    try {
      await claimLock(now)
    } catch (error) {
      if (error?.code === 'EEXIST') return false
      // Записать нельзя (каталог только для чтения): одиночному экземпляру
      // замок не нужен, опрос не останавливаем.
      until = now + Math.ceil(ttl / 3)
      return true
    }
    until = now + Math.ceil(ttl / 3)
    onTake?.(pid)
    return true
  }

  async function drop() {
    const { lock, readable } = await readLock()
    if (!readable || !lock) return false
    if (Number(lock.pid) !== pid) return false
    await writeFile(file, JSON.stringify({ pid: 0, at: 0 })).catch(() => {})
    return true
  }

  return { ensure, drop, file }
}

export function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
