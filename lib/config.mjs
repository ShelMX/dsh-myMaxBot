/**
 * Конфиг бота: defaults, чтение (`settingsOf`), валидация записи с формы
 * и права `owner`/`allowlist`.
 *
 * Здесь нет сети и нет обращения к профилю: модуль можно проверять на чистых
 * объектах. Профиль и `cordis.patch.yml` правит только `configEditor` (см.
 * `lib/settings-api.mjs`), поэтому валидация обязана быть полной — схемы
 * `export const Config` у плагина нет.
 */

import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'

/** Типы транспорта: `auto` — сегодняшняя проба, `mcp`/`direct` — явный выбор. */
export const TRANSPORTS = ['auto', 'mcp', 'direct']

/** Пределы полей формы (Host — истина; клиент повторяет их для подсказок). */
export const LIMITS = {
  urlLength: 2048,
  pathLength: 1024,
  connectionLength: 128,
  threadMaskLength: 200,
  workspaceIdLength: 128,
  idCount: 200,
  idLength: 32,
  // MAX принимает текст сообщения до 4000 символов (dev.max.ru/docs-api/methods/POST/messages).
  // MCP-таймаут ниже 1 с не имеет смысла: это сетевой запрос к локальному коннектору.
  mcpTimeoutMs: [1_000, 120_000],
  pollTimeout: [1, 90],
  maxChunk: [500, 4000],
}

/** Значения по умолчанию. Пустая строка у новых полей = «не задан». */
export const DEFAULTS = {
  connection: 'LuckAI',
  transport: 'auto',
  apiUrl: 'http://127.0.0.1:8010',
  tokenFile: '~/.dsh/conn/api-token',
  stateDir: '~/.dsh/maxbot',
  mcpUrl: 'http://127.0.0.1:8090/mcp',
  mcpTimeoutMs: 8_000,
  cwd: '~/dsh-test',
  workspaceDir: '',
  threadName: '',
  threadMask: '({messenger}) {bot} - {user}',
  workspaceId: '',
  sessionId: '',
  allowed: '123456789',
  allowlist: '',
  owner: '',
  pollTimeout: 20,
  replyTimeoutMs: 900_000,
  maxChunk: 3500,
}

/** Ключи, которые форма показывает и принимает на запись. */
export const VISIBLE_KEYS = [
  'transport',
  'apiUrl',
  'mcpUrl',
  'mcpTimeoutMs',
  'tokenFile',
  'connection',
  'workspaceDir',
  'workspaceId',
  'threadMask',
  'owner',
  'allowlist',
  'pollTimeout',
  'maxChunk',
]

/** Скрытые/legacy ключи: форма их не трогает и не показывает. */
export const HIDDEN_KEYS = ['stateDir', 'replyTimeoutMs', 'threadName', 'sessionId', 'cwd', 'allowed', 'mcpHidden']

const STRING_KEYS = new Set([
  'connection', 'transport', 'apiUrl', 'tokenFile', 'stateDir', 'mcpUrl',
  'cwd', 'workspaceDir', 'threadName', 'threadMask', 'workspaceId', 'sessionId',
  'allowed', 'allowlist', 'owner',
])
const NUMBER_KEYS = new Set(['mcpTimeoutMs', 'pollTimeout', 'replyTimeoutMs', 'maxChunk'])

/** `~` → домашний каталог; остальное — как есть. */
export function expandHome(value) {
  const text = String(value ?? '')
  return text.replace(/^~(?=$|\/)/, os.homedir())
}

/** Идентификаторы MAX через запятую/пробел/перевод строки; пустое — пустой список. */
export function parseIds(value) {
  const parts = String(value ?? '').split(/[\s,]+/).map(part => part.trim()).filter(Boolean)
  const seen = new Set()
  const out = []
  for (const part of parts) {
    if (seen.has(part)) continue
    seen.add(part)
    out.push(part)
  }
  return out
}

/** Метка подключения без служебного префикса `max-bots:`. */
export function connectionLabel(value) {
  return String(value ?? '').replace(/^max-bots:/, '').trim()
}

/**
 * Эффективные значения: старые поля считаются как раньше, новые добавляются
 * без изменения поведения существующего `{}`.
 *
 * `workspaceDir` (если задан) главнее legacy `cwd`; `~` раскрывается у обоих.
 * `workspaceId` сильнее каталога — это видно по `workspaceIdSet`.
 */
export function settingsOf(raw) {
  const config = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const own = (key) => Object.hasOwn(config, key)
  const out = { ...DEFAULTS }

  for (const key of Object.keys(DEFAULTS)) {
    const value = config[key]
    if (value === undefined || value === null) continue
    // Пустые строки у `owner`/`allowlist` значимы (явный выбор), у остальных — «нет значения».
    if (value === '' && key !== 'owner' && key !== 'allowlist') continue
    if (NUMBER_KEYS.has(key)) {
      const number = Number(value)
      if (Number.isFinite(number)) out[key] = number
      continue
    }
    if (STRING_KEYS.has(key)) out[key] = String(value)
  }

  const legacyAllowed = parseIds(out.allowed)
  const legacyIds = legacyAllowed.length ? legacyAllowed : parseIds(DEFAULTS.allowed)
  const allowlistIds = parseIds(out.allowlist)

  // `owner`: явный ключ (даже пустой) главнее; без ключа владельцем считается
  // сегодняшний единственный адресат из `allowed` — поведение не меняется.
  let ownerId = ''
  if (own('owner')) ownerId = String(config.owner ?? '').trim()
  else if (legacyIds.length === 1) ownerId = legacyIds[0]

  const writeIds = []
  for (const id of [...(allowlistIds.length ? allowlistIds : legacyIds), ...(ownerId ? [ownerId] : [])]) {
    if (!writeIds.includes(id)) writeIds.push(id)
  }

  const workspaceDirRaw = String(out.workspaceDir ?? '').trim()
  const cwdRaw = String(out.cwd ?? '').trim() || DEFAULTS.cwd
  const effectiveCwd = expandHome(workspaceDirRaw || cwdRaw)
  const connection = String(out.connection ?? DEFAULTS.connection).trim() || DEFAULTS.connection
  const threadName = own('threadName') ? String(config.threadName ?? '').trim() : ''
  const threadMaskRaw = own('threadMask') ? String(config.threadMask ?? '').trim() : ''
  // Миграция: старый `threadName` становится маской, если `threadMask` не задан.
  const threadMask = threadMaskRaw || threadName || DEFAULTS.threadMask
  const workspaceIdRaw = String(out.workspaceId ?? '').trim()

  return {
    ...out,
    connection,
    transport: TRANSPORTS.includes(String(out.transport)) ? String(out.transport) : DEFAULTS.transport,
    // Вниз по коду идёт только эффективный каталог: `mkdir`/`sessionController.create`
    // получают абсолютный путь, а не строку с `~`.
    cwd: effectiveCwd,
    workspaceDir: workspaceDirRaw ? expandHome(workspaceDirRaw) : '',
    workspaceDirEffective: effectiveCwd,
    workspaceId: workspaceIdRaw,
    workspaceIdSet: Boolean(workspaceIdRaw),
    // Явный пустой `workspaceId` (выбор «Ungrouped» в форме) отключает
    // автоопределение по каталогу; отсутствие ключа — прежнее поведение.
    workspaceIdExplicit: own('workspaceId'),
    threadName,
    threadMask,
    threadMaskSource: threadMaskRaw ? 'threadMask' : (threadName ? 'threadName' : 'default'),
    owner: ownerId,
    ownerId,
    allowlist: String(out.allowlist ?? '').trim(),
    allowlistIds,
    allowed: legacyIds,
    writeIds,
    stateDir: expandHome(out.stateDir),
    tokenFile: expandHome(out.tokenFile),
    pollTimeout: Number.isFinite(out.pollTimeout) && out.pollTimeout > 0 ? out.pollTimeout : DEFAULTS.pollTimeout,
    replyTimeoutMs: Number.isFinite(out.replyTimeoutMs) && out.replyTimeoutMs > 0 ? out.replyTimeoutMs : DEFAULTS.replyTimeoutMs,
    maxChunk: Number.isFinite(out.maxChunk) && out.maxChunk >= 500 ? out.maxChunk : DEFAULTS.maxChunk,
    mcpTimeoutMs: Number.isFinite(out.mcpTimeoutMs) && out.mcpTimeoutMs >= 1000 ? out.mcpTimeoutMs : DEFAULTS.mcpTimeoutMs,
  }
}

/** Значения по умолчанию для формы (только видимые ключи). */
export function visibleDefaults() {
  return Object.fromEntries(VISIBLE_KEYS.map(key => [key, DEFAULTS[key]]))
}

/** Эффективные значения для формы: то, что человек видит в контролах. */
export function effectiveOf(cfg) {
  return {
    transport: cfg.transport,
    apiUrl: cfg.apiUrl,
    mcpUrl: cfg.mcpUrl,
    mcpTimeoutMs: cfg.mcpTimeoutMs,
    tokenFile: cfg.tokenFile,
    connection: cfg.connection,
    workspaceDir: cfg.workspaceDirEffective,
    workspaceId: cfg.workspaceId,
    threadMask: cfg.threadMask,
    owner: cfg.owner,
    allowlist: (cfg.allowlist || cfg.allowed.join(', ')),
    pollTimeout: cfg.pollTimeout,
    maxChunk: cfg.maxChunk,
  }
}

/** Явные (сохранённые) значения видимых ключей — без маскировки путей. */
export function explicitOf(raw) {
  const config = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const out = {}
  for (const key of VISIBLE_KEYS) if (Object.hasOwn(config, key)) out[key] = config[key]
  return out
}

/** Подсказки формы: откуда взялся каталог, действует ли workspaceId, где токен. */
export function hintsOf(raw, cfg, tokenConfigured) {
  const config = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  return {
    workspaceDirActual: cfg.cwd,
    workspaceDirSource: cfg.workspaceDir ? 'workspaceDir' : (Object.hasOwn(config, 'cwd') ? 'cwd' : 'default'),
    workspaceIdSet: cfg.workspaceIdSet,
    workspaceIdExplicit: cfg.workspaceIdExplicit,
    threadMask: cfg.threadMask,
    threadMaskSource: cfg.threadMaskSource,
    ownerActual: cfg.owner,
    ownerSource: Object.hasOwn(config, 'owner') ? 'owner' : (cfg.allowed.length === 1 ? 'allowed' : 'default'),
    allowlistSource: cfg.allowlist ? 'allowlist' : 'allowed',
    allowlistEffective: cfg.writeIds,
    tokenConfigured: Boolean(tokenConfigured),
    restart: true,
  }
}

/** Ревизия сырого config строки — для обнаружения правки из другого окна. */
export function revisionOf(raw) {
  const config = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const canonical = (value) => {
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
    if (value && typeof value === 'object') {
      return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
    }
    return JSON.stringify(value)
  }
  return `sha256:${cryptoHash(canonical(config))}`
}

function cryptoHash(text) {
  return createHash('sha256').update(text).digest('hex')
}

function fail(field, code, message) {
  return { field, code, message }
}

function isUrl(value, field, errors) {
  const text = String(value ?? '').trim()
  if (!text) return fail(field, 'invalid', 'адрес не может быть пустым')
  if (text.length > LIMITS.urlLength) return fail(field, 'invalid', 'адрес длиннее 2048 символов')
  if (text.includes('#')) return fail(field, 'invalid', 'адрес не может содержать #')
  let url
  try {
    url = new URL(text)
  } catch {
    return fail(field, 'invalid', 'нужен адрес http(s)://')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return fail(field, 'invalid', 'поддерживается только http(s)')
  if (url.username || url.password) return fail(field, 'invalid', 'логин и пароль в адресе запрещены')
  if (url.port && (Number(url.port) < 1 || Number(url.port) > 65535)) return fail(field, 'invalid', 'порт вне диапазона 1–65535')
  errors.ok = text.replace(/\/+$/, '')
  return null
}

function isPath(value, field, { allowEmpty }) {
  const text = String(value ?? '').trim()
  if (!text) return allowEmpty ? '' : fail(field, 'invalid', 'путь не может быть пустым')
  if (text.length > LIMITS.pathLength) return fail(field, 'invalid', 'путь длиннее 1024 символов')
  if (text.includes('\0')) return fail(field, 'invalid', 'путь не может содержать NUL')
  if (text.startsWith('~/')) return text
  if (!path.isAbsolute(text)) return fail(field, 'invalid', 'нужен абсолютный путь или ~/…')
  return text
}

/**
 * Проверка частичного объекта с формы. Возвращает нормализованные значения
 * только переданных ключей; `null` — «вернуть к дефолту» (удалить ключ).
 *
 * @param {unknown} input — тело PUT.
 * @param {{ isDirectory?: (p: string) => boolean }} [options] — проверка каталога.
 * @returns {{ ok: boolean, values: Record<string, unknown>, errors: Array<{field: string, code: string, message: string}> }}
 */
export function validateSettings(input, options = {}) {
  const isDirectory = options.isDirectory ?? (() => true)
  const errors = []
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, values: {}, errors: [fail('', 'invalid', 'нужен объект настроек')] }
  }
  for (const key of Object.keys(input)) {
    if (!VISIBLE_KEYS.includes(key)) errors.push(fail(key, 'invalid', 'неизвестное поле'))
  }
  if (errors.length) return { ok: false, values: {}, errors }

  const values = {}
  for (const [key, rawValue] of Object.entries(input)) {
    if (rawValue === null) { values[key] = null; continue }
    if (key === 'transport') {
      const value = String(rawValue)
      if (!TRANSPORTS.includes(value)) errors.push(fail(key, 'invalid', 'транспорт: auto, mcp или direct'))
      else values[key] = value
      continue
    }
    if (key === 'apiUrl' || key === 'mcpUrl') {
      const slot = {}
      const error = isUrl(rawValue, key, slot)
      if (error) errors.push(error)
      else values[key] = slot.ok
      continue
    }
    if (key === 'tokenFile') {
      const value = isPath(rawValue, key, { allowEmpty: false })
      if (typeof value === 'object') errors.push(value)
      else values[key] = value
      continue
    }
    if (key === 'workspaceDir') {
      const value = isPath(rawValue, key, { allowEmpty: true })
      if (typeof value === 'object') { errors.push(value); continue }
      const abs = value ? expandHome(value) : ''
      if (abs === '/') { errors.push(fail(key, 'invalid', 'корень файловой системы не годится')); continue }
      if (abs && !isDirectory(abs)) { errors.push(fail(key, 'not-a-directory', 'каталог не найден')); continue }
      values[key] = value
      continue
    }
    if (key === 'connection') {
      const value = String(rawValue ?? '').trim()
      if (!value || value.length > LIMITS.connectionLength || /[\u0000-\u001f]/.test(value)) {
        errors.push(fail(key, 'invalid', 'подключение: строка до 128 символов без управления'))
      } else values[key] = value
      continue
    }
    if (key === 'threadMask') {
      const value = String(rawValue ?? '').trim()
      if (value.length > LIMITS.threadMaskLength || /[\u0000-\u001f]/.test(value)) {
        errors.push(fail(key, 'invalid', 'маска треда: до 200 символов без управления'))
      } else values[key] = value
      continue
    }
    if (key === 'workspaceId') {
      const value = String(rawValue ?? '').trim()
      if (value.length > LIMITS.workspaceIdLength || /[\u0000-\u001f]/.test(value)) {
        errors.push(fail(key, 'invalid', 'воркспейс: строка до 128 символов без управления'))
      } else values[key] = value
      continue
    }
    if (key === 'owner') {
      const value = String(rawValue ?? '').trim()
      if (value && !new RegExp(`^[0-9]{1,${LIMITS.idLength}}$`).test(value)) {
        errors.push(fail(key, 'invalid', 'владелец: один числовой MAX user_id или пусто'))
      } else values[key] = value
      continue
    }
    if (key === 'allowlist') {
      const ids = parseIds(rawValue)
      if (ids.length > LIMITS.idCount) {
        errors.push(fail(key, 'invalid', 'белый список: не больше 200 идентификаторов'))
        continue
      }
      const bad = ids.find(id => !new RegExp(`^[0-9]{1,${LIMITS.idLength}}$`).test(id))
      if (bad) errors.push(fail(key, 'invalid', 'белый список: только числовые MAX user_id'))
      else values[key] = ids.join(',')
      continue
    }
    if (NUMBER_KEYS.has(key) && key !== 'replyTimeoutMs') {
      const number = Number(rawValue)
      const [min, max] = LIMITS[key] ?? [0, Number.MAX_SAFE_INTEGER]
      if (!Number.isInteger(number) || number < min || number > max) {
        errors.push(fail(key, 'invalid', `число вне диапазона ${min}…${max}`))
      } else values[key] = number
      continue
    }
    errors.push(fail(key, 'invalid', 'поле не редактируется'))
  }
  return { ok: errors.length === 0, values, errors }
}

/** Слияние частичной правки: `null` удаляет ключ, остальное пишется как есть. */
export function mergeSettings(current, values) {
  const next = { ...(current && typeof current === 'object' && !Array.isArray(current) ? current : {}) }
  for (const [key, value] of Object.entries(values ?? {})) {
    if (value === null) delete next[key]
    else next[key] = value
  }
  return next
}

/** Админские команды: их пускают только при заданном `owner`. */
export function isAdminCommand(text) {
  const trimmed = String(text ?? '').trim()
  if (/^(approve|deny):/.test(trimmed)) return true
  if (trimmed === '/rethread') return true
  if (trimmed === '/model' || trimmed.startsWith('/model ')) return true
  if (trimmed === '/plan') return true
  return trimmed === '/goal' || trimmed.startsWith('/goal ')
}

/** Может ли пользователь писать боту. */
export function canWrite(cfg, userId) {
  return (cfg.writeIds ?? []).includes(String(userId))
}

/** Может ли пользователь выполнять админские команды. */
export function canAdmin(cfg, userId) {
  return !cfg.ownerId || cfg.ownerId === String(userId)
}

/** Имя треда по маске: известные плейсхолдеры подставляются, остальные остаются. */
export function threadTitle(mask, { user, userId, bot, messenger = 'MAX' } = {}) {
  const userName = String(user ?? '').trim() || String(userId ?? '').trim()
  const values = { messenger, bot: connectionLabel(bot), user: userName }
  return String(mask ?? DEFAULTS.threadMask).replace(/\{(messenger|bot|user)\}/g, (_match, key) => String(values[key] ?? ''))
}

/**
 * Транспорт одной операции:
 *   - `direct` — MCP не пробуется вовсе;
 *   - `mcp`    — MCP обязателен (падение = ошибка, без тихого отката);
 *   - `auto`   — сегодняшняя проба и откат после сбоев.
 *
 * Скрытые и не-MCP операции всегда идут напрямую: у коннектора для них нет
 * MCP-двойника, и это не выбор режима.
 *
 * @param {object} cfg — результат `settingsOf`.
 * @param {string} op — операция коннектора.
 * @param {string | undefined} tool — имя MCP-инструмента, если есть.
 * @param {string[]} hidden — операции, скрытые из MCP.
 * @returns {{ via: 'mcp' | 'direct', required: boolean }}
 */
export function transportPlan(cfg, op, tool, hidden = []) {
  if (String(cfg?.transport ?? 'auto') === 'direct') return { via: 'direct', required: false }
  if (!tool || hidden.includes(op)) return { via: 'direct', required: false }
  return { via: 'mcp', required: String(cfg?.transport ?? 'auto') === 'mcp' }
}

/**
 * Переполнение контекста модели — единственная ошибка хода, из-за которой
 * плагин имеет право сменить тред. Остальные ошибки (сеть, 500, таймаут)
 * тред не трогают.
 *
 * Ошибка приходит по-разному: `Error: 400 {...}`, объект `payload`/`body`,
 * вложенный `cause`; поэтому собираем текст из нескольких мест, а не смотрим
 * только `message`.
 */
function overflowTexts(error) {
  const texts = []
  const seen = new WeakSet()
  const walk = (value, depth) => {
    if (value === null || value === undefined || depth > 3) return
    if (typeof value === 'string') {
      texts.push(value)
      return
    }
    if (typeof value !== 'object') {
      texts.push(String(value))
      return
    }
    if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) {
      texts.push(value.toString('utf8'))
      return
    }
    if (seen.has(value)) return
    seen.add(value)
    try {
      texts.push(JSON.stringify(value))
    } catch {
      /* циклический объект — обойдём по полям */
    }
    for (const key of ['message', 'error', 'payload', 'body', 'data', 'cause', 'response', 'details']) {
      if (Object.hasOwn(value, key)) walk(value[key], depth + 1)
    }
  }
  walk(error, 0)
  return texts.join('\n')
}

/** true, только если текст похож именно на переполнение контекста. */
export function isContextOverflow(error) {
  const text = overflowTexts(error)
  return /exceed_context_size_error/i.test(text)
    || /exceeds the available context size/i.test(text)
    || /n_prompt_tokens/i.test(text)
}

/** Числа для уведомления; неизвестное — null, уведомление обойдётся без него. */
export function contextOverflowInfo(error) {
  const text = overflowTexts(error)
  const tokens = Number(
    /n_prompt_tokens["']?\s*[:=]\s*(\d+)/i.exec(text)?.[1]
    ?? /request\s*\(\s*(\d+)\s*tokens?\s*\)/i.exec(text)?.[1],
  )
  const window = Number(
    /n_ctx["']?\s*[:=]\s*(\d+)/i.exec(text)?.[1]
    ?? /available context size\s*\(\s*(\d+)\s*tokens?\s*\)/i.exec(text)?.[1],
  )
  return {
    tokens: Number.isFinite(tokens) && tokens > 0 ? tokens : null,
    window: Number.isFinite(window) && window > 0 ? window : null,
  }
}

/** Уведомление в чат: числа, если они есть в ошибке. */
export function contextOverflowNotice(info) {
  const numbers = info?.tokens && info?.window
    ? ` (${info.tokens} токенов при окне ${info.window})`
    : ''
  return `Тред переполнен${numbers} — продолжил в новом треде по маске.`
}
