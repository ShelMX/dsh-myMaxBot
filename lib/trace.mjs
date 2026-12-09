import { appendFile, mkdir, rename, stat } from 'node:fs/promises'
import path from 'node:path'

/**
 * Трасса доставки: `trace.jsonl`, строки `{ts, mid, pid, boot, event, detail}`.
 *
 * Включается `MAXBOT_TRACE=1`. Пишется только при включённой трассе и никогда
 * не бросает в основной поток: сбой трассы не имеет права уронить доставку.
 * Ротация — 10 МБ × 2 файла (trace.jsonl и trace.jsonl.1).
 */
export const TRACE_MAX_BYTES = 10 * 1024 * 1024

export function createTrace({
  file,
  enabled = false,
  pid = process.pid,
  boot = '',
  now = Date.now,
  maxBytes = TRACE_MAX_BYTES,
  onError,
} = {}) {
  if (!enabled || !file) {
    return { enabled: false, path: file, write() {}, flush: async () => {} }
  }

  let chain = Promise.resolve()
  let size = null

  async function rotateIfNeeded() {
    if (size === null) {
      try {
        size = (await stat(file)).size
      } catch (error) {
        size = error?.code === 'ENOENT' ? 0 : null
        if (size === null) throw error
      }
    }
    if (size < maxBytes) return
    try {
      await rename(file, `${file}.1`)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    size = 0
  }

  async function append(line) {
    await mkdir(path.dirname(file), { recursive: true })
    await rotateIfNeeded()
    await appendFile(file, line)
    size += Buffer.byteLength(line)
  }

  function write(event, detail = {}) {
    const payload = detail && typeof detail === 'object' ? detail : { value: detail }
    const record = {
      ts: new Date(now()).toISOString(),
      mid: payload.mid ?? null,
      pid,
      boot,
      event,
      detail: payload,
    }
    let line
    try {
      line = `${JSON.stringify(record)}\n`
    } catch {
      line = `${JSON.stringify({ ts: record.ts, mid: record.mid, pid, boot, event, detail: { unserializable: true } })}\n`
    }
    chain = chain
      .then(() => append(line))
      .catch((error) => {
        try {
          onError?.(error)
        } catch {
          // обработчик ошибки не должен ломать трассу
        }
      })
    return chain
  }

  return { enabled: true, path: file, write, flush: () => chain }
}
