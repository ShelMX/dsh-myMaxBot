import { execFileSync } from 'node:child_process'

/**
 * Факты о процессе, нужные замку:
 *   - жив ли pid (`kill(pid, 0)`),
 *   - когда процесс реально стартовал (`ps -o lstart=`).
 *
 * `startedAt` в замке — единственный способ отличить «мой процесс» от чужого,
 * которому ядро переиспользовало pid. Держать эту проверку отдельной функцией —
 * чтобы тесты могли подменить её, не запуская `ps`.
 */
export function isAlive(pid) {
  const value = Number(pid)
  if (!Number.isFinite(value) || value <= 0) return false
  try {
    process.kill(value, 0)
    return true
  } catch (error) {
    // EPERM: pid существует, но не мой — значит, живой.
    return error?.code === 'EPERM'
  }
}

/**
 * Начало процесса в epoch-ms. На macOS `ps -o lstart=` печатает
 * `Wed Dec  8 23:22:46 2026`; Date.parse понимает такую форму.
 * null — узнать не удалось (ps недоступен): тогда чужой замок считается живым,
 * пока `at` свежий.
 */
export function processStartTime(pid) {
  const value = Number(pid)
  if (!Number.isFinite(value) || value <= 0) return null
  try {
    const out = execFileSync('ps', ['-p', String(value), '-o', 'lstart='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2_000,
    }).trim()
    if (!out) return null
    const parsed = Date.parse(out)
    return Number.isFinite(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * Тот же ли это процесс, что записан в замке. Допуск 2 с: `ps` печатает
 * время с точностью до секунды, а `startedAt` мог быть снят на миллисекунды
 * позже.
 *
 * true  — pid жив и это тот же процесс;
 * false — pid жив, но стартовал в другое время (переиспользован);
 * null  — проверить нельзя.
 */
export function sameProcess(pid, startedAt, { toleranceMs = 2_000, start = processStartTime } = {}) {
  const expected = Number(startedAt)
  if (!Number.isFinite(expected) || expected <= 0) return null
  const actual = start(Number(pid))
  if (!Number.isFinite(actual)) return null
  return Math.abs(actual - expected) <= toleranceMs
}
