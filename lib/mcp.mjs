/**
 * MCP-транспорт коннектора: JSON-RPC 2.0 по HTTP.
 *
 * Коннектор требует `x-conn-token` на каждом запросе — тот же токен, что у
 * `/invoke`. Токен читается из файла на каждый запрос (он может смениться),
 * не кэшируется на процесс. Без токена MCP считается недоступным, вызывающий
 * уходит в direct; один `WARN` на серию. Ответ 401/403 — тоже серия с одним
 * `WARN`, а повторная проба — не чаще раза в `retryMs`.
 */

import { readFile } from 'node:fs/promises'

/** Заголовок источника MCP-вызова: страница настроек и бот — один клиент. */
// Origin для коннектора: `max` — это канал MAX (тот же, что у direct-вызовов).
// Значение `max-bot` коннектор не знает (ORIGINS: tool|mcp|max|cli|chat|telegram)
// и пишет `bad_origin` в журнал.
export const MCP_ORIGIN = 'max'

/** Пауза перед повторной пробой MCP после 401/403. */
export const AUTH_RETRY_MS = 60_000

function transportError(message, code, extra) {
  return Object.assign(new Error(message), { code, ...(extra ?? {}) })
}

/**
 * @param {object} options
 * @param {string} options.url — адрес MCP коннектора.
 * @param {string} options.tokenFile — файл токена (уже с раскрытым `~`).
 * @param {number} [options.timeoutMs] — таймаут пробы.
 * @param {string} [options.origin] — значение `x-conn-origin`.
 * @param {Function} [options.fetchImpl] — подмена fetch в тестах.
 * @param {Function} [options.readFileImpl] — подмена чтения токена.
 * @param {{warn?: Function, info?: Function}} [options.logger]
 * @param {() => number} [options.now] — подмена часов.
 * @param {number} [options.retryMs] — пауза перед повтором после 401/403.
 */
export function createMcpTransport(options) {
  const url = options.url
  const tokenFile = options.tokenFile
  const timeoutMs = Number(options.timeoutMs) || 8_000
  const origin = options.origin ?? MCP_ORIGIN
  const mode = options.mode ?? 'auto'
  const fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args))
  const readFileImpl = options.readFileImpl ?? readFile
  const logger = options.logger ?? {}
  const now = options.now ?? (() => Date.now())
  const retryMs = options.retryMs ?? AUTH_RETRY_MS

  let probe = null
  let reason = ''
  let fails = 0
  let tokenWarned = false
  let authWarned = false
  let authStatus = 0
  let retryAt = 0
  let seq = 0

  /**
   * Заголовки запроса. Один `WARN` на серию «токена нет», без падения:
   * отсутствие файла уводит в direct, а не роняет бота.
   */
  async function headers() {
    let token = ''
    try {
      token = (await readFileImpl(tokenFile, 'utf8')).trim()
    } catch {
      token = ''
    }
    if (!token) {
      if (!tokenWarned) {
        tokenWarned = true
        logger.warn?.('mcp: нет токена коннектора — MCP недоступен, иду напрямую')
      }
      return null
    }
    tokenWarned = false
    return {
      'content-type': 'application/json',
      accept: 'application/json',
      'x-conn-token': token,
      'x-conn-origin': origin,
    }
  }

  /** Один `WARN` на серию 401/403: токен не принят, пока не случится успех. */
  function warnAuth(status) {
    if (authWarned) return
    authWarned = true
    logger.warn?.(`mcp: токен не принят (HTTP ${status}) — проверьте tokenFile`)
  }

  function noteAuth(status) {
    probe = null
    reason = 'auth'
    authStatus = status
    retryAt = now() + retryMs
    warnAuth(status)
  }

  /** Жив ли MCP. После 401/403 — не чаще одной пробы в `retryMs`. */
  async function ready() {
    if (probe !== null) return probe
    if (reason === 'auth' && now() < retryAt) return false
    const head = await headers()
    if (!head) {
      probe = null
      reason = 'token'
      return false
    }
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: head,
        body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method: 'tools/list' }),
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (response.ok) {
        probe = true
        reason = 'ok'
        authWarned = false
        retryAt = 0
      } else if (response.status === 401 || response.status === 403) {
        noteAuth(response.status)
      } else {
        probe = false
        reason = 'down'
      }
    } catch {
      probe = false
      reason = 'down'
    }
    logger.info?.(`транспорт: ${probe ? 'mcp' : 'direct'} (${url}, режим ${mode})`)
    return probe === true
  }

  /**
   * `tools/call`. Токен читается заново; заголовки те же, что у пробы.
   * @param {string} tool — имя MCP-инструмента.
   * @param {object} args — аргументы.
   * @param {{timeoutMs?: number, signal?: AbortSignal, deadline?: Function}} [run]
   */
  async function call(tool, args, run = {}) {
    const head = await headers()
    if (!head) throw transportError('mcp: нет токена коннектора', 'mcp-no-token')
    const deadline = typeof run.deadline === 'function'
      ? run.deadline(run.signal, run.timeoutMs ?? timeoutMs)
      : AbortSignal.timeout(run.timeoutMs ?? timeoutMs)
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: head,
      body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method: 'tools/call', params: { name: tool, arguments: args } }),
      signal: deadline,
    })
    const payload = await response.json().catch(() => ({}))
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        noteAuth(response.status)
        throw transportError(`mcp HTTP ${response.status}`, 'mcp-auth', { status: response.status })
      }
      throw transportError(`mcp HTTP ${response.status}`, 'mcp-http', { status: response.status })
    }
    authWarned = false
    probe = true
    reason = 'ok'
    fails = 0
    if (payload?.error) throw transportError(`mcp ${tool}: ${String(payload.error.message ?? '').slice(0, 160)}`, 'mcp-rpc')
    const text = payload?.result?.content?.[0]?.text
    return text ? JSON.parse(text) : {}
  }

  /** Отметить сбой вызова: три подряд отключают MCP до следующей жизни плагина. */
  function noteFailure() {
    fails += 1
    if (fails >= 3) probe = false
    reason = 'down'
  }

  return {
    ready,
    call,
    noteFailure,
    get reason() { return reason },
    get authStatus() { return authStatus },
    get probe() { return probe },
  }
}
