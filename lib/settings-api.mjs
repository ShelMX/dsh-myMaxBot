/**
 * HTTP-маршруты страницы настроек: `/plugin/maxbot/api/*`.
 *
 * Маршруты — тонкий слой над конфигом и коннектором:
 *   - GET  /settings     — сохранённые и эффективные значения + подсказки;
 *   - PUT  /settings     — частичная запись через `configEditor.edit`;
 *   - GET  /connections  — подключения `max-bots` из conn-api без секретов;
 *   - POST /check        — `get_me` выбранного подключения (ничего не пишет);
 *   - GET  /health       — диагностика без секретов.
 *
 * Здесь нет чтения `cordis.patch.yml`: профиль правит только `configEditor`.
 * Токен читается на сервере и не попадает ни в ответ, ни в текст ошибки.
 */

import { existsSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import {
  effectiveOf,
  expandHome,
  explicitOf,
  hintsOf,
  mergeSettings,
  revisionOf,
  settingsOf,
  validateSettings,
  visibleDefaults,
} from './config.mjs'

/** Префикс маршрутов (совпадает с `PREFIX`/`API` плагина). */
export const API_PATH = '/plugin/maxbot/api'

const ROUTES = {
  settings: `${API_PATH}/settings`,
  connections: `${API_PATH}/connections`,
  check: `${API_PATH}/check`,
  health: `${API_PATH}/health`,
  workspaces: `${API_PATH}/workspaces`,
}

const MAX_BODY = 32 * 1024
const CONNECTIONS_TIMEOUT_MS = 5_000
const CHECK_TIMEOUT_MS = 15_000
const CHECK_CAP_MS = 20_000

const HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
}

/** Ответ-ошибка в едином виде: клиент локализует `code`, `message` — fallback. */
function fail(status, code, message, extra) {
  return {
    status,
    headers: HEADERS,
    body: { ok: false, error: { code, ...(extra ?? {}), message: String(message ?? code) } },
  }
}

function ok(body) {
  return { status: 200, headers: HEADERS, body: { ok: true, ...body } }
}

function isLoopbackHost(host) {
  const name = String(host).replace(/:\d+$/, '').replace(/^\[|\]$/g, '')
  return name === '127.0.0.1' || name === '::1' || name === 'localhost'
}

/** Секрет не должен всплыть в тексте ошибки даже случайно. */
function cleanText(value, token, limit = 300) {
  let text = String(value ?? '')
  if (token) text = text.split(token).join('[redacted]')
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ').trim()
  return text.slice(0, limit)
}

function isTimeoutError(error) {
  return error?.name === 'TimeoutError' || error?.name === 'AbortError' || /timed? ?out/i.test(String(error?.message ?? ''))
}

function timeoutSignal(ms) {
  return typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(ms) : undefined
}

async function readTokenFile(file) {
  const limit = 8 * 1024
  const info = statSync(file)
  if (!info.isFile() || info.size > limit) throw Object.assign(new Error('token file unusable'), { code: 'token-file' })
  return readFile(file, 'utf8').then(text => text.trim())
}

function tokenConfigured(file) {
  try {
    return Boolean(file) && statSync(expandHome(file)).isFile()
  } catch {
    return false
  }
}

function isDirectory(file) {
  try {
    return statSync(expandHome(file)).isDirectory()
  } catch {
    return false
  }
}

/** Значение подключения в каноническом виде `max-bots:<label>`. */
function canonicalConnection(value, connections) {
  const saved = String(value ?? '').trim()
  const hit = connections.find(item => item.id === saved || item.label === saved || `${item.provider}:${item.label}` === saved)
  return hit ? `${hit.provider}:${hit.label}` : saved
}

/**
 * Собрать обработчик маршрутов.
 *
 * @param {object} deps
 * @param {(raw: unknown) => object} deps.settingsOf — чтение конфига (обычно `settingsOf`).
 * @param {() => object | undefined} deps.getEntry — строка профиля (`ctx.fiber.entry`).
 * @param {() => object | undefined} deps.getEditor — сервис `configEditor`.
 * @param {() => string | undefined} deps.getOrigin — `webServer.getOrigin()`.
 * @param {() => Record<string, unknown>} deps.getRaw — сырой config строки.
 * @param {Function} [deps.fetchImpl] — подмена fetch в тестах.
 * @param {() => number} [deps.now] — подмена часов (троттлинг).
 * @param {(p: string) => boolean} [deps.isDirectory]
 * @param {(p: string) => boolean} [deps.tokenConfigured]
 * @param {(p: string) => Promise<string>} [deps.readTokenFile]
 * @param {string} [deps.version]
 * @param {{warn?: Function, info?: Function}} [deps.logger]
 */
export function createSettingsApi(deps) {
  const settings = deps.settingsOf ?? settingsOf
  const fetchImpl = deps.fetchImpl ?? ((...args) => fetch(...args))
  const now = deps.now ?? (() => Date.now())
  const readToken = deps.readTokenFile ?? readTokenFile
  const tokenReady = deps.tokenConfigured ?? tokenConfigured
  const dirReady = deps.isDirectory ?? isDirectory
  const logger = deps.logger ?? {}
  const state = { lastCheckAt: 0 }

  const rawOf = () => {
    try {
      const raw = deps.getRaw?.()
      return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    } catch {
      return {}
    }
  }

  const entryOf = () => {
    try {
      return deps.getEntry?.()
    } catch {
      return undefined
    }
  }

  const editorOf = () => {
    try {
      return deps.getEditor?.()
    } catch {
      return undefined
    }
  }

  const originOf = () => {
    try {
      return deps.getOrigin?.() ?? undefined
    } catch {
      return undefined
    }
  }

  /** Same-origin fence: Origin обязан совпасть с origin страницы (DNS-rebinding). */
  function fence(request) {
    const headers = request.headers ?? {}
    const host = String(headers.host ?? '')
    const origin = headers.origin === undefined ? undefined : String(headers.origin)
    const mutating = request.method !== 'GET' && request.method !== 'HEAD'
    if (!host) return fail(400, 'host', 'нужен заголовок Host')
    if (origin === 'null') return fail(403, 'unauthorized', 'запрос из чужого контекста')
    if (String(headers['sec-fetch-site'] ?? '').toLowerCase() === 'cross-site') {
      return fail(403, 'unauthorized', 'кросс-сайтовый запрос запрещён')
    }
    const expected = originOf()
    if (expected) {
      if (origin !== undefined && origin !== expected) return fail(403, 'unauthorized', 'Origin не совпадает с приложением')
      if (mutating && origin === undefined) return fail(403, 'unauthorized', 'для записи нужен заголовок Origin')
    }
    if (!isLoopbackHost(host)) {
      if (!origin) return fail(403, 'unauthorized', 'Host не локальный')
      let authority = ''
      try {
        authority = new URL(origin).host
      } catch {
        return fail(403, 'unauthorized', 'Origin не разбирается')
      }
      if (authority !== host) return fail(403, 'unauthorized', 'Host и Origin расходятся')
    }
    return null
  }

  async function getSettings() {
    const raw = rawOf()
    const cfg = settings(raw)
    const editor = editorOf()
    const entry = entryOf()
    const writable = Boolean(editor && typeof editor.edit === 'function' && entry)
    return ok({
      version: deps.version ?? '',
      values: explicitOf(raw),
      effective: effectiveOf(cfg),
      defaults: visibleDefaults(),
      hints: {
        ...hintsOf(raw, cfg, tokenReady(cfg.tokenFile)),
        webServer: true,
        configEditor: Boolean(editor && typeof editor.edit === 'function'),
        entry: Boolean(entry),
        writable,
        reason: writable ? '' : (editor ? 'entry-missing' : 'config-editor'),
      },
      revision: revisionOf(raw),
      restart: true,
    })
  }

  async function saveSettings(body) {
    const editor = editorOf()
    if (!editor || typeof editor.edit !== 'function') {
      return fail(503, 'config-editor', 'профиль не принимает запись конфигурации')
    }
    const entry = entryOf()
    if (!entry) return fail(503, 'entry-missing', 'строка max-bot не найдена в профиле')
    const checked = validateSettings(body, { isDirectory: dirReady })
    if (!checked.ok) {
      const first = checked.errors[0] ?? {}
      return fail(400, first.code ?? 'invalid', first.message ?? 'некорректные настройки', { field: first.field })
    }
    const before = rawOf()
    const beforeCfg = settings(before)
    const proposed = mergeSettings(before, checked.values)
    const proposedCfg = settings(proposed)
    // Новые адресаты белого списка/владельца: для известных журналу chatId
    // создаём тред сразу, остальные получат его при первом сообщении.
    const added = proposedCfg.writeIds.filter(id => !beforeCfg.writeIds.includes(id))
    let threadsCreated = []
    let threadsPending = added.length
    if (added.length && typeof deps.createThreads === 'function') {
      try {
        const outcome = await deps.createThreads({ userIds: added, config: proposed })
        if (Array.isArray(outcome)) {
          threadsCreated = outcome
          threadsPending = Math.max(0, added.length - outcome.length)
        } else {
          threadsCreated = outcome?.created ?? []
          threadsPending = outcome?.pending ?? Math.max(0, added.length - threadsCreated.length)
        }
      } catch (error) {
        logger.warn?.(`[max-bot] settings: треды не созданы: ${cleanText(error?.message ?? error, '', 200)}`)
      }
    }
    try {
      await editor.edit(entry, current => mergeSettings(current, checked.values))
      return ok({
        restart: changedRestart(entry, Object.keys(checked.values)),
        revision: revisionOf(proposed),
        threadsCreated,
        threadsPending,
      })
    } catch (error) {
      const message = String(error?.message ?? error)
      if (/overridden by/i.test(message)) return fail(409, 'override', 'значение перекрыто другим слоем профиля')
      if (/no longer available|changed during reload|not unique/i.test(message)) {
        return fail(409, 'entry-missing', 'строка max-bot недоступна для записи')
      }
      if (/no longer active/i.test(message)) return fail(409, 'inactive', 'строка max-bot не активна')
      logger.warn?.(`[max-bot] settings: запись не прошла: ${cleanText(message, '', 300)}`)
      return fail(500, 'save-failed', 'запись конфигурации не удалась')
    }
  }

  /** Все ли изменённые поля volatile: тогда строка не перезапускается. */
  function changedRestart(entry, keys) {
    const schema = entry?.fiber?.runtime?.Config
    if (!schema) return true
    if (schema.meta?.volatile === true) return false
    return keys.some(key => schema.dict?.[key]?.meta?.volatile !== true)
  }

  async function getConnections() {
    const cfg = settings(rawOf())
    let token
    try {
      token = await readToken(cfg.tokenFile)
    } catch {
      return fail(503, 'token-file', 'файл токена коннектора не найден')
    }
    if (!token) return fail(503, 'token-file', 'файл токена коннектора пуст')
    let response
    try {
      response = await fetchImpl(`${cfg.apiUrl}/connections`, {
        headers: { 'x-conn-token': token, accept: 'application/json' },
        signal: timeoutSignal(CONNECTIONS_TIMEOUT_MS),
      })
    } catch (error) {
      return isTimeoutError(error)
        ? fail(504, 'timeout', 'коннектор не ответил вовремя')
        : fail(502, 'upstream', cleanText(error?.message ?? error, token))
    }
    if (!response.ok) return fail(502, 'upstream', `коннектор ответил HTTP ${response.status}`)
    const payload = await response.json().catch(() => ({}))
    const rows = Array.isArray(payload) ? payload : (Array.isArray(payload.connections) ? payload.connections : [])
    const connections = rows
      .filter(row => String(row?.provider ?? '') === 'max-bots')
      .map(row => ({
        id: String(row?.id ?? ''),
        label: String(row?.label ?? ''),
        provider: String(row?.provider ?? ''),
        status: String(row?.status ?? ''),
      }))
    return ok({
      connections,
      selected: canonicalConnection(cfg.connection, connections),
      saved: cfg.connection,
    })
  }

  async function checkConnection(body) {
    const at = now()
    if (at - state.lastCheckAt < 1000) return fail(429, 'throttled', 'проверка не чаще одного раза в секунду')
    state.lastCheckAt = at
    const cfg = settings(rawOf())
    const connection = String(body?.connection ?? cfg.connection).trim()
    if (!connection || connection.length > 128 || /[\u0000-\u001f]/.test(connection)) {
      return fail(400, 'invalid', 'подключение: строка до 128 символов', { field: 'connection' })
    }
    let token
    try {
      token = await readToken(cfg.tokenFile)
    } catch {
      return fail(503, 'token-file', 'файл токена коннектора не найден')
    }
    if (!token) return fail(503, 'token-file', 'файл токена коннектора пуст')
    const timeout = Math.min(Math.max(Number(cfg.mcpTimeoutMs) || CHECK_TIMEOUT_MS, 1_000), CHECK_CAP_MS)
    const started = now()
    let response
    try {
      response = await fetchImpl(`${cfg.apiUrl}/invoke`, {
        method: 'POST',
        headers: { 'x-conn-token': token, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ connection, op: 'get_me', params: {}, origin: 'max' }),
        signal: timeoutSignal(timeout),
      })
    } catch (error) {
      return isTimeoutError(error)
        ? fail(504, 'timeout', 'коннектор не ответил вовремя')
        : fail(502, 'upstream', cleanText(error?.message ?? error, token))
    }
    const payload = await response.json().catch(() => ({}))
    if (!response.ok) {
      return fail(502, 'upstream', `коннектор ответил HTTP ${response.status}: ${cleanText(payload?.error ?? payload?.text ?? '', token)}`)
    }
    return ok({
      ok: payload?.ok === true,
      text: cleanText(payload?.text ?? payload?.error ?? '', token),
      ms: Math.max(0, now() - started),
    })
  }

  async function health() {
    const cfg = settings(rawOf())
    const editor = editorOf()
    return ok({
      version: deps.version ?? '',
      webServer: true,
      configEditor: Boolean(editor && typeof editor.edit === 'function'),
      entry: Boolean(entryOf()),
      tokenConfigured: tokenReady(cfg.tokenFile),
    })
  }

  async function workspaces() {
    try {
      const rows = await deps.listWorkspaces?.() ?? []
      return ok({
        workspaces: rows.map(row => ({
          id: String(row?.id ?? ''),
          title: String(row?.title ?? row?.name ?? row?.path ?? ''),
          path: String(row?.path ?? ''),
        })),
      })
    } catch (error) {
      return fail(502, 'upstream', cleanText(error?.message ?? error, '', 200))
    }
  }

  async function handle(request) {
    const url = new URL(String(request.url ?? '/'), 'http://127.0.0.1')
    const pathname = url.pathname
    const route = Object.entries(ROUTES).find(([, path]) => path === pathname)
    if (!route) return fail(404, 'not-found', 'маршрут не найден')
    const [name] = route
    const method = String(request.method ?? 'GET').toUpperCase()
    const allowedMethods = name === 'settings' ? ['GET', 'PUT'] : name === 'check' ? ['POST'] : ['GET']
    if (!allowedMethods.includes(method)) {
      return fail(405, 'method', `метод ${method} не поддерживается`, { allow: allowedMethods.join(', ') })
    }
    const fenced = fence({ ...request, method })
    if (fenced) return fenced
    let body = {}
    if (method === 'PUT' || method === 'POST') {
      const contentType = String(request.headers?.['content-type'] ?? '').split(';')[0].trim().toLowerCase()
      if (contentType !== 'application/json') return fail(415, 'content-type', 'нужен content-type application/json')
      const text = typeof request.body === 'string' ? request.body : ''
      if (Buffer.byteLength(text, 'utf8') > MAX_BODY) return fail(413, 'too-large', 'тело запроса больше 32 КиБ')
      try {
        body = text ? JSON.parse(text) : {}
      } catch {
        return fail(400, 'invalid', 'тело не разбирается как JSON')
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return fail(400, 'invalid', 'нужен JSON-объект')
    }
    if (name === 'settings') return method === 'GET' ? getSettings() : saveSettings(body)
    if (name === 'connections') return getConnections()
    if (name === 'check') return checkConnection(body)
    if (name === 'workspaces') return workspaces()
    return health()
  }

  return { handle, routes: Object.values(ROUTES), API_PATH }
}

/**
 * Читает тело запроса с пределом 32 КиБ; ошибка несёт `code: 'too-large'`.
 *
 * Поток не уничтожаем: иначе ответ 413 не доедет (соединение рвётся раньше).
 * Лишние данные вычитываем в `resume()`, чтобы HTTP-обмен завершился штатно.
 */
export async function readRequestBody(req) {
  if (typeof req.body === 'string') return req.body
  return new Promise((resolve, reject) => {
    let size = 0
    let settled = false
    const chunks = []
    const finish = (error, value) => {
      if (settled) return
      settled = true
      if (error) reject(error)
      else resolve(value)
    }
    req.on('data', chunk => {
      if (settled) return
      size += chunk.length
      if (size > MAX_BODY) {
        chunks.length = 0
        req.resume()
        finish(Object.assign(new Error('body too large'), { code: 'too-large' }))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => finish(null, Buffer.concat(chunks).toString('utf8')))
    req.on('error', error => finish(error))
  })
}

/**
 * Адаптер к `webServer.register`: собирает тело и пишет JSON-ответ без
 * исключений наружу (ошибка handler'а не роняет процесс).
 */
export function toHttpHandler(api) {
  return async function handler(req, res) {
    const declared = Number(req.headers?.['content-length'] ?? 0)
    if (Number.isFinite(declared) && declared > MAX_BODY) {
      // Тело не читаем вовсе; досылаем ответ и закрываем запрос без обрыва.
      req.resume()
      res.writeHead(413, HEADERS)
      res.end(JSON.stringify({ ok: false, error: { code: 'too-large', message: 'тело запроса больше 32 КиБ' } }))
      return
    }
    let body = ''
    try {
      body = await readRequestBody(req)
    } catch (error) {
      if (error?.code === 'too-large') {
        res.writeHead(413, HEADERS)
        res.end(JSON.stringify({ ok: false, error: { code: 'too-large', message: 'тело запроса больше 32 КиБ' } }))
        return
      }
      res.writeHead(400, HEADERS)
      res.end(JSON.stringify({ ok: false, error: { code: 'invalid', message: 'тело не прочитано' } }))
      return
    }
    let result
    try {
      result = await api.handle({ method: req.method, url: req.url, headers: req.headers, body })
    } catch (error) {
      result = fail(500, 'internal', 'внутренняя ошибка маршрута')
      loggerSafe(error)
    }
    res.writeHead(result.status, result.headers)
    res.end(JSON.stringify(result.body))
  }
}

function loggerSafe(error) {
  try {
    // Без токенов и путей: одна строка на непредвиденный отказ.
    console.warn(`[max-bot] settings: ${String(error?.message ?? error).slice(0, 200)}`)
  } catch {
    /* журнал не критичен */
  }
}
