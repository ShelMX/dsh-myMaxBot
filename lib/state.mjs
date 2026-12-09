import { readFile, rename, unlink, writeFile } from 'node:fs/promises'
import crypto from 'node:crypto'

/**
 * state.json — подсказка для опроса, а не источник истины о дублях (это журнал).
 *
 * Требования, из-за которых появился отдельный модуль:
 *   - маркер только растёт (`Math.max`): сервер может вернуть старый маркер,
 *     и запись «назад» заставила бы перечитывать апдейты;
 *   - merge, а не замена: поля, записанные другим экземпляром/старой версией
 *     (`commandsRev`, `model`, `bound`), не должны исчезать;
 *   - писать имеет право только вождь; не-вождь получает `false` и файл
 *     не трогает;
 *   - запись атомарная: tmp + rename;
 *   - битый/склеенный файл читается терпимо: первый целый JSON-объект, иначе
 *     `null` (состояние «неизвестно», а не «сбросить всё»).
 */

/** Максимум маркеров: назад нельзя, null/undefined — не число. */
export function advanceMarker(previous, next) {
  const asMarker = (value) => {
    if (value === null || value === undefined || value === '') return null
    const number = Number(value)
    return Number.isFinite(number) ? number : null
  }
  const prev = asMarker(previous)
  const nxt = asMarker(next)
  if (nxt === null) return prev
  if (prev === null) return nxt
  return Math.max(prev, nxt)
}

/** Первый целый JSON-объект из строки; хвост и мусор игнорируются. */
export function firstJsonObject(raw) {
  const text = String(raw ?? '')
  const start = text.indexOf('{')
  if (start === -1) return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < text.length; index += 1) {
    const char = text[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') inString = true
    else if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) {
        try {
          const value = JSON.parse(text.slice(start, index + 1))
          return value && typeof value === 'object' && !Array.isArray(value) ? value : null
        } catch {
          return null
        }
      }
    }
  }
  return null
}

export function parseState(raw) {
  if (!String(raw ?? '').trim()) return null
  try {
    const value = JSON.parse(raw)
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  } catch {
    // Ниже — терпимый разбор склеенного/обрезанного файла.
  }
  return firstJsonObject(raw)
}

/**
 * @param {object} options
 * @param {string} options.file путь state.json
 * @param {()=>boolean} [options.isLeader] писать может только вождь
 * @param {(error:Error)=>void} [options.onError]
 */
export function createStateStore({ file, isLeader = () => true, onError } = {}) {
  if (!file) throw new Error('createStateStore: не передан file')

  async function readDisk() {
    try {
      return parseState(await readFile(file, 'utf8'))
    } catch (error) {
      if (error?.code === 'ENOENT') return null
      onError?.(error)
      return null
    }
  }

  async function load() {
    return readDisk()
  }

  /**
   * Слить patch с тем, что уже на диске, и записать. Маркер не откатывается.
   * Возвращает `false`, если писать не имеем права или диск не дал.
   */
  async function save(patch = {}) {
    if (!isLeader()) return false
    const current = (await readDisk()) ?? {}
    const merged = { ...current, ...patch }
    if (patch.marker !== undefined || current.marker !== undefined) {
      merged.marker = advanceMarker(current.marker, patch.marker)
    }
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
    try {
      await writeFile(tmp, JSON.stringify(merged))
      await rename(tmp, file)
      return true
    } catch (error) {
      try {
        await unlink(tmp)
      } catch {
        // tmp мог не создаться
      }
      onError?.(error)
      return false
    }
  }

  async function setMarker(marker) {
    return save({ marker })
  }

  return { load, save, setMarker }
}
