/**
 * MAX-бот: мост между мессенджером MAX и тредом Агента на сервере.
 *
 * Плагин не держит секретов: с MAX он говорит через реестр коннектов
 * (`conn-api` на 127.0.0.1:8010, операция `max-bots.*`), поэтому токен бота
 * остаётся в зашифрованном хранилище, а сюда приходит только результат.
 *
 * Что делает:
 *   - long polling `get_updates`; сообщения из белого списка попадают в один
 *     и тот же тред сервера (сессию DSH), ответ Агента уходит обратно в MAX;
 *   - входящее форматирование MAX (`body.markup`) превращается в markdown;
 *   - слэш-команды `/compress`, `/subagent`, `/plan`, `/goal`, `/help` —
 *     короткие инструкции Агенту в том же треде;
 *   - если тред не поднимается или Агент молчит — бот отвечает «Агент
 *     недоступен» и продолжает опрос (процесс не падает);
 *   - инструмент `max_send_buttons` — сообщение с inline-кнопками.
 *
 * Конфиг проверяется вручную: `export const Config` не объявляется, потому что
 * ядро зовёт `Config['~standard'].validate`, а ручная валидация в `apply`
 * переживает отсутствие каталогов и пустые строки.
 */

import { readFile, readdir, writeFile, mkdir } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import readline from 'node:readline'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { createJournal } from './lib/journal.mjs'
import { createLease } from './lib/lease.mjs'
import { createPoller } from './lib/poller.mjs'
import { advanceMarker, createStateStore } from './lib/state.mjs'
import { createTrace } from './lib/trace.mjs'
import {
  DEFAULTS,
  canAdmin,
  canWrite,
  contextOverflowInfo,
  contextOverflowNotice,
  isAdminCommand,
  isContextOverflow,
  threadTitle,
  transportPlan,
  settingsOf,
  validateSettings,
} from './lib/config.mjs'
import { API_PATH, createSettingsApi, toHttpHandler } from './lib/settings-api.mjs'
import { createMcpTransport } from './lib/mcp.mjs'

/** Версия плагина: одна на package.json, README и стартовую строку лога. */
const VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
})()

export const name = 'max-bot'
export const inject = ['sessionController', 'tools', 'systemPrompt']


/** Конфиг и валидация живут в `lib/config.mjs`; здесь — только использование. */
export { DEFAULTS, settingsOf, validateSettings, isAdminCommand, canWrite, canAdmin }

const HELP = [
  'Я LuckAI — мост в тред Агента на сервере.',
  '',
  'Пишите обычным текстом — сообщение уйдёт Агенту, ответ вернётся сюда.',
  'Можно нажать «/» — MAX покажет команды бота в подсказке.',
  '',
  'Команды:',
  '/model — какая модель отвечает в треде',
  '/model <провайдер/модель> — переключить модель треда',
  '/vision — кто из моделей видит картинки',
  '/compress — попросить Агента сжать контекст треда',
  '/subagent <задача> — запустить субагента под задачу',
  '/plan — включить режим Plan',
  '/goal <цель> — поставить цель',
  '/help — эта памятка',
].join('\n')

/** Команды, объявленные в MAX: MAX показывает их подсказкой при вводе «/». */
const COMMANDS = [
  { name: 'help', description: 'Что умеет бот' },
  { name: 'model', description: 'Модель треда: список или переключение' },
  { name: 'vision', description: 'Кто из моделей видит картинки' },
  { name: 'rethread', description: 'Новый тред бота в воркспейсе' },
  { name: 'compress', description: 'Сжать контекст треда' },
  { name: 'plan', description: 'План по задаче' },
  { name: 'goal', description: 'Поставить долгую цель' },
  { name: 'subagent', description: 'Отдать задачу субагенту' },
]

/** Пределы клавиатуры MAX (docs): 30 рядов, 7 кнопок в ряду, 3 для link/open_app/request_*. */
const KEYBOARD_LIMITS = { rows: 30, perRow: 7, wideTypes: 3 }
const WIDE_BUTTONS = new Set(['link', 'open_app', 'request_geo_location', 'request_contact'])

/** Кнопка инструмента → формат MAX. Типы: callback|message|link|clipboard. */
export function normalizeButtons(rows) {
  if (!Array.isArray(rows) || rows.length === 0) throw new Error('buttons — непустой массив рядов')
  if (rows.length > KEYBOARD_LIMITS.rows) {
    throw new Error(`MAX: не больше ${KEYBOARD_LIMITS.rows} рядов, пришло ${rows.length}`)
  }
  return rows.map((row, index) => {
    if (!Array.isArray(row) || row.length === 0) throw new Error(`ряд ${index + 1} пуст`)
    const wide = row.some(button => WIDE_BUTTONS.has(String(button?.type ?? 'callback')))
    const cap = wide ? KEYBOARD_LIMITS.wideTypes : KEYBOARD_LIMITS.perRow
    if (row.length > cap) {
      throw new Error(`ряд ${index + 1}: ${row.length} кнопок, MAX разрешает ${cap} для типа ${wide ? 'link/open_app/request_*' : 'callback/message/clipboard'}`)
    }
    return row.map((button, position) => {
      const type = String(button?.type ?? 'callback')
      const text = String(button?.text ?? '').trim()
      if (!text) throw new Error(`ряд ${index + 1}, кнопка ${position + 1}: нужен text`)
      if (type === 'link') {
        const url = String(button?.url ?? button?.payload ?? '')
        if (!/^https?:\/\//.test(url)) throw new Error(`ряд ${index + 1}, кнопка ${position + 1}: link требует url`)
        if (url.length > 2048) throw new Error('url длиннее 2048 символов MAX не принимает')
        return { type, text, url }
      }
      if (type === 'message') {
        // Кнопка присылает заранее заданный текст: им может быть готовая команда.
        return { type, text, payload: String(button?.payload ?? text) }
      }
      if (type === 'clipboard') {
        return { type, text, payload: String(button?.payload ?? text) }
      }
      if (type !== 'callback') throw new Error(`неизвестный тип кнопки: ${type}`)
      return { type, text, payload: String(button?.payload ?? text) }
    })
  })
}

/** Файлы, объявленные в событиях хода: `present` и картинки в сообщениях. */
const IMAGE_EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif' }

/** Тип файла по первым байтам: вложения из `~/.dsh/attachments` приходят без расширения. */
export function sniffType(file) {
  try {
    const head = fs.readFileSync(file, { encoding: null, flag: 'r' }).subarray(0, 12)
    if (head[0] === 0x89 && head[1] === 0x50) return { ext: '.png', image: true }
    if (head[0] === 0xff && head[1] === 0xd8) return { ext: '.jpg', image: true }
    if (head[0] === 0x47 && head[1] === 0x49) return { ext: '.gif', image: true }
    if (head.subarray(0, 4).toString() === 'RIFF' && head.subarray(8, 12).toString() === 'WEBP') return { ext: '.webp', image: true }
    if (head.subarray(0, 4).toString() === '%PDF') return { ext: '.pdf', image: false }
  } catch { /* нет доступа — считаем файлом как есть */ }
  return { ext: '', image: false }
}

/** Отпечаток содержимого: одна и та же картинка приходит и как путь, и как attachment-объект. */
export function contentKey(file) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
  } catch {
    return ''
  }
}

/** Готовит файл к отправке: без расширения — копия с правильным (MAX не угадывает тип). */
export function prepareForSend(file, outDir) {
  const { ext, image } = sniffType(file)
  const hasExt = /\.[a-z0-9]{2,5}$/i.test(file)
  if (ext && !hasExt) {
    try {
      fs.mkdirSync(outDir, { recursive: true })
      const target = path.join(outDir, `${path.basename(file).slice(0, 24)}${ext}`)
      fs.copyFileSync(file, target)
      return { file: target, image }
    } catch { /* остаётся как есть */ }
  }
  return { file, image: image || /\.(png|jpe?g|webp|gif|bmp)$/i.test(file) }
}

const PATH_RE = /\/[^\s`'"\)\]]+\.(?:png|jpe?g|webp|gif|bmp|pdf|md|html|txt|csv|json|zip|mp4|mp3|ogg|wav)/gi

/**
 * Вложения финального ответа: то, что агент назвал путём в последнем сообщении хода
 * И отдал через `present`. Промежуточные `present` (найденное по дороге, потом
 * отброшенное) в чат не уходят. Если путей в тексте нет — берём последнюю пачку present.
 */
export function finalAnswerFiles(records, afterSeq = 0, { exists = (file) => fs.existsSync(file) } = {}) {
  const rows = records.filter((record) => Number(record?.seq ?? 0) > afterSeq)
  const presented = new Set()
  let lastPresent = []
  let finalText = ''
  for (const record of rows) {
    const data = record?.data ?? {}
    if (record?.type === 'deliverables/presented') {
      const paths = (data.files ?? []).map((file) => file?.path).filter(Boolean)
      for (const file of paths) presented.add(file)
      if (paths.length) lastPresent = paths
    }
    if (record?.type === 'assistant/message') {
      const content = data.message?.content
      if (!Array.isArray(content)) continue
      const text = content.filter((part) => part?.type === 'text').map((part) => part.text ?? '').join('\n')
      if (text.trim()) finalText = text
    }
  }
  const mentioned = [...new Set(finalText.match(PATH_RE) ?? [])]
    .filter((file) => presented.has(file) && exists(file))
  if (mentioned.length) return mentioned
  return lastPresent.filter(exists)
}

export function pendingMedia(files, sent, agentMedia) {
  const name = (file) => String(file).split('/').pop()
  return (files ?? []).filter((file) => file && !sent?.has(file) && !agentMedia?.has(name(file)))
}

export function filesFromRecords(records, afterSeq) {
  const files = []
  const seen = new Set()
  const add = (file) => {
    if (!file || seen.has(file)) return
    seen.add(file)
    files.push(file)
  }
  for (const record of records ?? []) {
    if (typeof record?.seq === 'number' && record.seq <= afterSeq) continue
    const data = record?.data ?? {}
    if (record?.type === 'tool/call' && /present/i.test(String(data.name ?? ''))) {
      try {
        const args = JSON.parse(String(data.arguments ?? '{}'))
        for (const item of args.files ?? []) add(String(item?.path ?? ''))
      } catch {
        // аргументы не JSON — пропускаем
      }
    }
    for (const part of data?.message?.content ?? []) {
      if (part?.type !== 'image') continue
      const id = String(part?.attachment?.attachmentId ?? '')
      const sha = id.replace(/^sha256:/, '')
      if (!/^[0-9a-f]{64}$/.test(sha)) continue
      add(path.join(os.homedir(), '.dsh', 'attachments', 'v1', 'objects', sha.slice(0, 2), sha))
    }
  }
  return files
}

/**
 * Что агент отправил сам, мимо плагина: текст (`max_send_message`) и файлы
 * (`max_send_media`). Нужно, чтобы бот не дублировал доставку и не присылал
 * второй раз то же вложение.
 */
export function agentSendsFromRecords(records, afterSeq) {
  const media = new Set()
  let text = false
  for (const record of records ?? []) {
    if (typeof record?.seq === 'number' && record.seq <= afterSeq) continue
    if (record?.type !== 'tool/call') continue
    const name = String(record?.data?.name ?? '')
    if (!/max_send_(message|media)/i.test(name)) continue
    let args = {}
    try {
      args = JSON.parse(String(record?.data?.arguments ?? '{}'))
    } catch {
      args = {}
    }
    if (/max_send_message/i.test(name)) text = true
    if (/max_send_media/i.test(name)) {
      let paths = args.paths ?? []
      if (typeof paths === 'string') {
        try {
          paths = JSON.parse(paths)
        } catch {
          paths = [paths]
        }
      }
      for (const file of Array.isArray(paths) ? paths : []) media.add(String(file).split('/').pop())
    }
  }
  return { text, media }
}

/** Операции, у которых есть MCP-двойник: имя операции → имя инструмента `conn-mcp`. */
const MCP_TOOLS = {
  send_message: 'max.send_message',
  edit_message: 'max.edit_message',
  send_media: 'max.send_media',
  get_updates: 'max.get_updates',
  delete_message: 'max.delete_message',
}

/**
 * Правила треда как инструкция, а не как хвост в сообщении человека.
 * Секция системного промпта действует на каждом ходу: её нельзя забыть
 * приклеить, она не исчезает после /compress и не выглядит как слова владельца.
 */
const THREAD_RULES = [
  'Этот тред подключён к мессенджеру MAX мостом dsh-myMaxBot.',
  'Ответ и вложения доставляет плагин: не вызывай connctl и max.send_media сам, не пиши, что ты что-то отправил в мессенджер.',
  'Вложения добавляй инструментом present — плагин приложит их к ответу в MAX.',
].join(' ')

const MARKS = {
  strong: ['**', '**'],
  em: ['*', '*'],
  underline: ['++', '++'],
  strikethrough: ['~~', '~~'],
  mono: ['`', '`'],
}

/** MAX `body.markup` → markdown: Агент должен видеть акценты исходного текста. */
export function markupToMarkdown(text, markup) {
  const source = typeof text === 'string' ? text : ''
  if (!Array.isArray(markup) || markup.length === 0) return source
  const opens = new Map()
  const closes = new Map()
  for (const part of markup) {
    const pair = MARKS[part?.type]
    if (!pair) continue
    const from = Number(part.from)
    const length = Number(part.length)
    if (!Number.isFinite(from) || !Number.isFinite(length) || length <= 0) continue
    if (from < 0 || from + length > source.length) continue
    opens.set(from, (opens.get(from) ?? '') + pair[0])
    closes.set(from + length, (closes.get(from + length) ?? '') + pair[1])
  }
  let out = ''
  for (let index = 0; index <= source.length; index += 1) {
    if (closes.has(index)) out += closes.get(index)
    if (opens.has(index)) out += opens.get(index)
    if (index < source.length) out += source[index]
  }
  return out
}

/** Ответ Aгенту в MAX: API не любит простыни, а рвать посреди слова — тем более. */
export function chunkText(text, limit) {
  const source = typeof text === 'string' ? text : ''
  if (!source.trim()) return []
  if (source.length <= limit) return [source]
  const parts = []
  let rest = source
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n\n', limit)
    if (cut < limit * 0.5) cut = rest.lastIndexOf('\n', limit)
    if (cut < limit * 0.5) cut = rest.lastIndexOf(' ', limit)
    if (cut < limit * 0.5) cut = limit
    parts.push(rest.slice(0, cut))
    rest = rest.slice(cut).replace(/^\n+/, '')
  }
  if (rest.trim()) parts.push(rest)
  return parts
}

export function catalogText(catalog, limit = 18) {
  const groups = catalog?.groups ?? []
  const lines = []
  if (catalog?.default?.provider) {
    lines.push(`Сейчас: ${catalog.default.provider}/${catalog.default.model}`, '')
  }
  let count = 0
  let first = true
  for (const group of groups) {
    if (!first) lines.push('')
    first = false
    lines.push(`${group.name ?? group.id}:`)
    for (const model of group.models ?? []) {
      if (count >= limit) {
        lines.push('… остальные — в интерфейсе DSH')
        break
      }
      count += 1
      lines.push(`• ${group.id}/${model.id}${model.name && model.name !== model.id ? ` — ${model.name}` : ''}`)
    }
  }
  lines.push('', 'Переключить: /model <провайдер>/<модель>')
  return lines.join('\n')
}

export function catalogButtons(catalog, limit = 18) {
  const rows = []
  for (const group of catalog?.groups ?? []) {
    for (const model of group.models ?? []) {
      if (rows.length >= limit) break
      const label = `${group.name ?? group.id} · ${model.name ?? model.id}`.slice(0, 60)
      rows.push([{ type: 'callback', text: label, payload: `/model ${group.id}/${model.id}` }])
    }
  }
  return rows
}

/**
 * Пути — моноширинным: MAX понимает `` `code` `` в markdown, но Агент пишет
 * пути голым текстом. Обёртка не трогает то, что уже в `обратных кавычках`,
 * и оставляет знаки препинания за кавычкой.
 */
export function monospacePaths(text) {
  const chunks = String(text ?? '').split(/(`[^`]*`)/)
  return chunks.map((chunk, index) => {
    if (index % 2 === 1) return chunk
    return chunk.replace(/(?<![\w`])((?:~\/|\/)[\w./@%+-]{2,})/g, (match) => {
      const trail = /[.,;:!?)]+$/.exec(match)?.[0] ?? ''
      const core = trail ? match.slice(0, -trail.length) : match
      return `\`${core}\`${trail}`
    })
  }).join('')
}

export function transformCommand(text) {
  const trimmed = String(text ?? '').trim()
  if (!trimmed) return { kind: 'empty' }
  if (trimmed === '/help' || trimmed === '/start') return { kind: 'help' }
  if (trimmed === '/rethread') return { kind: 'rethread' }
  if (trimmed === '/model') return { kind: 'model-list' }
  if (trimmed === '/vision') return { kind: 'vision' }
  if (trimmed.startsWith('/model ')) {
    const wanted = trimmed.slice('/model'.length).trim()
    const slash = wanted.indexOf('/')
    return slash > 0
      ? { kind: 'model-set', provider: wanted.slice(0, slash), model: wanted.slice(slash + 1) }
      : { kind: 'model-set', ambiguous: wanted }
  }
  if (trimmed === '/compress') {
    return { kind: 'prompt', text: 'Сожми контекст этого треда инструментом compress и ответь одной строкой, что сжато.' }
  }
  if (trimmed === '/plan') {
    return { kind: 'prompt', text: 'Составь короткий план работ по текущей задаче треда: шаги, проверки, риски. Пока только план — ничего не меняй.' }
  }
  if (trimmed.startsWith('/subagent')) {
    const task = trimmed.slice('/subagent'.length).trim()
    return task
      ? { kind: 'prompt', text: `Запусти субагента инструментом subagent для задачи: ${task}. Верни только итог, без пересказа шагов.` }
      : { kind: 'prompt', text: 'Синтаксис: /subagent <задача>' }
  }
  if (trimmed.startsWith('/goal')) {
    const goal = trimmed.slice('/goal'.length).trim()
    return goal
      ? { kind: 'prompt', text: `Поставь цель: ${goal}. Создай её так, чтобы она жила между ходами.` }
      : { kind: 'prompt', text: 'Синтаксис: /goal <цель>' }
  }
  return { kind: 'prompt', text: trimmed }
}

export function lastAssistantText(records) {
  let answer = ''
  for (const record of records ?? []) {
    const event = record?.event ?? record
    if (event?.type !== 'assistant/message') continue
    const blocks = event?.data?.message?.content ?? []
    const text = blocks.filter(block => block?.type === 'text').map(block => block.text).join('\n').trim()
    if (text) answer = text
  }
  return answer
}

/* ------------------------------------------------------------------ */
/* Лента сессии: склеенные zstd-фреймы                                 */
/* ------------------------------------------------------------------ */

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/**
 * Конец zstd-фрейма в `buffer`, начиная с `start` (там должна быть магия).
 * Структура — RFC 8878: magic (4) → Frame_Header_Descriptor (1) →
 * Window_Descriptor (если не Single_Segment) → Dictionary_ID (0/1/2/4) →
 * Frame_Content_Size (0/1/2/4/8) → блоки: 3-байтовый заголовок
 * (last-бит, 2 бита типа, 21 бит размера) + содержимое. Содержимое RLE —
 * один байт вместо `Block_Size`; Raw/Compressed — ровно `Block_Size`.
 * null — структура не сходится (обрезанный или не фрейм вовсе).
 */
function zstdFrameEnd(buffer, start) {
  if (start + 5 > buffer.length) return null
  if (!buffer.subarray(start, start + 4).equals(ZSTD_MAGIC)) return null
  let cursor = start + 5 // магия + Frame_Header_Descriptor
  const descriptor = buffer[start + 4]
  const contentSizeFlag = descriptor >> 6
  const singleSegment = (descriptor >> 5) & 1
  const hasChecksum = ((descriptor >> 2) & 1) === 1
  const dictionaryIdFlag = descriptor & 3
  if (!singleSegment) cursor += 1 // Window_Descriptor
  cursor += [0, 1, 2, 4][dictionaryIdFlag] ?? 0
  const contentSizeBytes = contentSizeFlag === 0
    ? (singleSegment ? 1 : 0)
    : [0, 2, 4, 8][contentSizeFlag]
  cursor += contentSizeBytes
  if (cursor > buffer.length) return null
  for (;;) {
    if (cursor + 3 > buffer.length) return null
    const header = buffer[cursor] | (buffer[cursor + 1] << 8) | (buffer[cursor + 2] << 16)
    cursor += 3
    const last = (header & 1) === 1
    const blockType = (header >> 1) & 3
    const blockSize = header >>> 3
    if (blockType === 3) return null // зарезервированный тип — не фрейм
    cursor += blockType === 1 ? 1 : blockSize // RLE: в блоке один байт
    if (cursor > buffer.length) return null
    if (last) break
  }
  if (hasChecksum) {
    cursor += 4
    if (cursor > buffer.length) return null
  }
  return cursor
}

/**
 * Распаковать ВСЕ zstd-фреймы файла и склеить результат.
 *
 * `zstdDecompressSync` останавливается на первом фрейме: на живом логе DSH
 * (109 фреймов / 257 записей; на большом — 25 027 фреймов) он отдавал одну
 * запись, и `pageEvents` видел только её. `indexOf` здесь только ищет кандидата
 * на магию (ложные срабатывания внутри сжатых данных неизбежны), а граница
 * фрейма считается по структуре: заголовок, блоки с битом last, тип/размер.
 * Кандидат, у которого структура не сошлась, пропускается. Обрезанный последний
 * фрейм (DSH дописывает ленту) не разбирается и не роняет чтение; мусор в
 * начале пропускается.
 */
export function decodeZstdFrames(buffer) {
  const chunks = []
  let cursor = 0
  while (cursor < buffer.length) {
    const start = buffer.indexOf(ZSTD_MAGIC, cursor)
    if (start < 0) break
    const end = zstdFrameEnd(buffer, start)
    if (end === null) {
      cursor = start + 1
      continue
    }
    try {
      chunks.push(zlib.zstdDecompressSync(buffer.subarray(start, end)))
      cursor = end
    } catch {
      // Ложная магия внутри сжатых данных: структура сошлась, но это не фрейм.
      cursor = start + 1
    }
  }
  return Buffer.concat(chunks)
}

/** Строки JSONL ленты → объекты; битая строка не рвёт всю ленту. */
export function parseEventRows(text) {
  return String(text ?? '')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try { return JSON.parse(line) } catch { return null }
    })
    .filter(Boolean)
}

// Кэш разобранной ленты: collectDeliverables перечитывает её десятки раз за
// ход, а большой лог — 25 027 фреймов. Ключ — файл + размер + mtime.
const sessionLogCache = new Map()

/**
 * Страница событий после seq — прямо из лога сессии, без API наблюдения.
 * `sessionController.events()` без курсора отдавал пусто, а `wait()` на
 * простаивающем треде не даёт записей; диск даёт точную ленту и не зависит
 * от живости наблюдения.
 */
export function pageEvents(sessionId, afterSeq, { root, warn = () => {} } = {}) {
  const base = root ?? path.join(os.homedir(), '.dsh', 'sessions')
  const cached = sessionLogCache.get(sessionId)
  let file = cached?.file && fs.existsSync(cached.file) ? cached.file : ''
  if (!file) {
    let projects = []
    try {
      projects = fs.readdirSync(base)
    } catch (error) {
      // ENOENT — «ленты ещё нет»; остальное (EACCES, EMFILE) — сбой, но без него
      // карточки ответа молча пропали бы, поэтому оставляем след в логе.
      if (error?.code !== 'ENOENT') warn('лента сессии: каталог не прочитал', String(error).slice(0, 120))
      return []
    }
    for (const project of projects) {
      const candidate = path.join(base, project, sessionId, 'session.v4.jsonl.zstd')
      if (fs.existsSync(candidate)) { file = candidate; break }
    }
    if (!file) return []
  }
  let stat
  try {
    stat = fs.statSync(file)
  } catch (error) {
    warn('лента сессии: не прочитал', String(error).slice(0, 120))
    return []
  }
  let rows
  if (cached && cached.file === file && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
    rows = cached.rows
  } else {
    try {
      rows = parseEventRows(decodeZstdFrames(fs.readFileSync(file)).toString('utf8'))
    } catch (error) {
      warn('лента сессии: не прочитал', String(error).slice(0, 120))
      return []
    }
    sessionLogCache.set(sessionId, { file, size: stat.size, mtimeMs: stat.mtimeMs, rows })
  }
  return rows.filter((row) => typeof row?.seq !== 'number' || row.seq > afterSeq)
}

export function apply(ctx, rawConfig) {
  // Живой статус: последняя активность агента из потока событий сессии.
  const active = new Map() // sessionId → строка активности
  const lastPack = new Map() // sessionId → файлы последнего хода
  const lastPackSeq = new Map() // sessionId → seq, с которого начинается ход
  const describe = (event) => {
    const type = String(event?.type ?? '')
    const data = event?.data ?? {}
    if (type === 'tool/call') return `🔧 ${data.name ?? 'инструмент'}`
    if (type === 'tool/result') return `✅ ${data.name ?? 'готово'}`
    if (type === 'assistant/attempt') return '🧠 думаю'
    if (type === 'assistant/message') return '✍️ пишу ответ'
    if (type === 'turn/start') return '▶️ начал'
    if (type === 'turn/end') return '🏁 готово'
    if (type.startsWith('compaction')) return '🗜 сжимаю контекст'
    if (type === 'user/message') return '✉️ читаю сообщение'
    return ''
  }
  // Журнал сессии — самый надёжный источник активности: `session/event` до плагина
  // не доходит (проверено: в логе нет ни одной строки «события сессии пошли»).
  const describeRecord = (record) => {
    const type = String(record?.type ?? '')
    const data = record?.data ?? {}
    const failed = data.ok === false || Boolean(data.error) || Boolean(data.isError)
    if (type === 'tool/call') return `🔧 ${data.name ?? 'инструмент'}`
    if (type === 'tool/result') return `${failed ? '⚠️' : '✅'} ${data.name ?? 'готово'}`
    if (type === 'assistant/attempt') return '🧠 думаю'
    if (type === 'assistant/message') return '✍️ пишу ответ'
    if (type === 'turn/start') return '▶️ начал'
    if (type === 'turn/end') return '🏁 готово'
    if (type.startsWith('compaction')) return '🗜 сжимаю контекст'
    if (type === 'user/message') return '✉️ читаю сообщение'
    return ''
  }

  const sessionFile = (sessionId) => {
    const root = path.join(os.homedir(), '.dsh', 'sessions')
    try {
      for (const workspace of fs.readdirSync(root)) {
        const candidate = path.join(root, workspace, sessionId, 'session.v4.jsonl.zstd')
        if (fs.existsSync(candidate)) return candidate
      }
    } catch {
      /* каталога ещё нет */
    }
    return ''
  }

  /** Читает журнал сессии потоком и отдаёт последнюю активность. Возвращает stop(). */
  const followActivity = (sessionId, onLine, since = 0) => {
    let lastSeq = 0
    let stopped = false
    const tick = async () => {
      if (stopped) return
      try {
        const view = await ctx.sessionController.state({ sessionId })
        const cursor = Number(view?.cursor ?? 0)
        if (cursor > lastSeq) {
          const page = await ctx.sessionController.events({
            address: { kind: 'session', sessionId },
            throughSeq: cursor,
            maxMessages: 80,
          })
          for (const record of page?.records ?? []) {
            const seq = Number(record?.seq ?? 0)
            if (seq <= lastSeq) continue
            lastSeq = seq
            if (since && typeof record.time === 'number' && record.time < since) continue
            const text = describeRecord(record)
            if (text) onLine(text)
          }
        }
      } catch {
        /* сессия холодная или закрылась — попробуем на следующем тике */
      }
      if (!stopped) setTimeout(tick, 1200)
    }
    tick()
    return () => { stopped = true }
  }

  ctx.on('session/event', (session, event) => {
    const id = session?.id ?? session?.sessionId
    if (!id) return
    const line = describe(event)
    if (line) {
      if (!active.has(id)) info(`события сессии пошли: ${String(event?.type ?? '?')}`)
      active.set(id, line)
    }
  })
  const cfg = settingsOf(rawConfig)
  // Лог дублируем в файл: ctx.logger молчит, когда плагин грузится вне сессии,
  // и тогда причина «бот не отвечает» не видна ни в журнале, ни в чате.
  const writeLog = (level, message, extra) => {
    const line = `${new Date().toISOString()} ${level} ${message}${extra ? ` ${extra}` : ''}\n`
    try {
      fs.mkdirSync(cfg.stateDir, { recursive: true })
      fs.appendFileSync(path.join(cfg.stateDir, 'bot.log'), line)
    } catch { /* файл лога не критичен */ }
  }
  const log = (message, extra) => {
    writeLog('INFO', message, extra)
    ctx.logger?.info?.(`[max-bot] ${message}`, extra ?? '')
  }
  const warn = (message, extra) => {
    writeLog('WARN', message, extra)
    ctx.logger?.warn?.(`[max-bot] ${message}`, extra ?? '')
  }
  /** Политика, которая не даёт боту работать (нет записи замка/журнала): уровень ERROR. */
  const fail = (message, extra) => {
    writeLog('ERROR', message, extra)
    ctx.logger?.error?.(`[max-bot] ${message}`, extra ?? '')
  }

  // MCP-транспорт: токен читается на каждый запрос, 401/403 даёт один WARN.
  const mcp = createMcpTransport({
    url: cfg.mcpUrl,
    tokenFile: cfg.tokenFile,
    timeoutMs: cfg.mcpTimeoutMs,
    mode: cfg.transport,
    logger: { warn, info: log },
  })

  const statePath = path.join(cfg.stateDir, 'state.json')

  /**
   * Remote-методы `sessionController` объявлены как `(request, signal)`:
   * без `signal` контроллер читает `signal.throwIfAborted` у undefined и
   * падает. Даём каждому вызову свой AbortController и гасим его таймером,
   * чтобы висящий запрос не держал бота вечно.
   */
  function callSignal(timeoutMs) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('timeout')), Math.max(1000, timeoutMs))
    timer.unref?.()
    return { signal: controller.signal, done: () => clearTimeout(timer) }
  }
  /**
   * Один сигнал для fetch: внешний (сторож опроса) плюс жёсткий дедлайн.
   * Без дедлайна зависший коннектор держал бы цикл вечно — таймер сторожа
   * зовёт abort, но сам fetch должен уметь его принять.
   */
  function withDeadline(signal, timeoutMs) {
    const deadline = AbortSignal.timeout(Math.max(1_000, timeoutMs))
    return signal ? AbortSignal.any([signal, deadline]) : deadline
  }
  const denied = new Set()
  /** Запросы согласования: id → { op, params }, ожидающие «Подтвердить» в MAX. */
  const pendingApprovals = new Map()
  let state = { marker: null, sessionId: cfg.sessionId || '', chatId: '', chats: {}, chatsInitialized: false, model: '', commandsRev: '', bound: {} }
  /** Признак вождя: state.json пишет только он, квитанции и маркер — тоже. */
  let leaderHeld = false

  const lease = createLease({
    file: path.join(cfg.stateDir, 'leader.json'),
    // Замок отдаёт объект {pid, boot, startedAt, ...}: в лог — числа, а не
    // `[object Object]` (эта строка — доказательство единственного вождя).
    onTake: (info) => log(`вождь: опрос за этим экземпляром (pid ${info.pid}, boot ${info.boot ?? lease.boot})`),
    onLost: (info) => warn(`замок потерян (${info?.reason ?? info}) — опрос остановлен до следующего круга`),
  })
  // Владелец записи журнала — этот экземпляр: pid/startedAt отличают его от
  // прошлого процесса с переиспользованным pid, boot — от второго окна Desktop.
  const journal = createJournal({
    dir: path.join(cfg.stateDir, 'journal'),
    pid: lease.pid,
    boot: lease.boot,
    startedAt: lease.startedAt,
  })
  // MAXBOT_TRACE=1 → журнал трассы рядом с состоянием (в живом профиле это
  // ~/.dsh/maxbot/trace.jsonl; тесты дают свой stateDir и живую папку не трогают).
  const trace = createTrace({
    file: path.join(cfg.stateDir, 'trace.jsonl'),
    enabled: process.env.MAXBOT_TRACE === '1',
    boot: lease.boot,
  })
  const stateStore = createStateStore({
    file: statePath,
    isLeader: () => leaderHeld,
    onError: (error) => warn('state: не записал', String(error)),
  })

  /* --------------------------------------------------------------- */
  /* Страница настроек: Host-маршруты `/plugin/maxbot/api/*`           */
  /* --------------------------------------------------------------- */

  /**
   * Строка профиля читается только в handler'е, а не в `apply`: иначе
   * boot-проба со стабом `fiber: {}` и профили без entry падали бы на старте.
   */
  function entryNow() {
    let entry
    try {
      entry = ctx.fiber?.entry
    } catch {
      entry = undefined
    }
    if (!entry) {
      try {
        const editor = ctx.get?.('configEditor')
        const rows = typeof editor?.entries === 'function' ? editor.entries() : []
        entry = rows.find(row => row?.options?.id === 'max-bot')
          ?? rows.find(row => row?.options?.name === 'dsh-myMaxBot')
      } catch {
        entry = undefined
      }
    }
    return entry
  }

  function editorNow() {
    try {
      return ctx.get?.('configEditor')
    } catch {
      return undefined
    }
  }

  const settingsApi = createSettingsApi({
    settingsOf,
    getEntry: entryNow,
    getEditor: editorNow,
    getOrigin: () => currentServer?.getOrigin?.(),
    getRaw: () => entryNow()?.options?.config ?? rawConfig,
    listWorkspaces: readWorkspaces,
    createThreads: createThreadsForUsers,
    version: VERSION,
    logger: { warn, info: log },
  })
  let currentServer = null
  let disposeRoutes = () => {}
  const mountRoutes = (server) => {
    if (!server || typeof server.register !== 'function') return
    disposeRoutes()
    currentServer = server
    const disposers = []
    try {
      disposers.push(server.register({
        kind: 'prefix',
        path: API_PATH,
        handler: toHttpHandler(settingsApi),
      }))
      log(`настройки: ${API_PATH} смонтированы`)
    } catch (error) {
      warn('настройки: маршрут не зарегистрирован', String(error?.message ?? error))
    }
    disposeRoutes = () => {
      for (const dispose of disposers) {
        try { dispose() } catch { /* повторная выгрузка не бросает */ }
      }
      if (currentServer === server) currentServer = null
    }
  }
  ctx.effect(() => () => disposeRoutes(), 'maxbot: settings routes')
  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['webServer'], (injected) => mountRoutes(injected?.webServer))
    } else {
      mountRoutes(ctx.get?.('webServer'))
    }
  } catch (error) {
    warn('настройки: webServer недоступен, маршруты не подняты', String(error?.message ?? error))
  }

  let stateLoaded = false
  async function loadState() {
    const loaded = await stateStore.load()
    stateLoaded = true
    if (!loaded) return
    if (Number.isFinite(loaded.marker)) state.marker = loaded.marker
    if (typeof loaded.sessionId === 'string' && loaded.sessionId) state.sessionId = loaded.sessionId
    if (typeof loaded.chatId === 'string' && loaded.chatId) state.chatId = loaded.chatId
    if (typeof loaded.model === 'string') state.model = loaded.model
    if (typeof loaded.commandsRev === 'string') state.commandsRev = loaded.commandsRev
    if (loaded.bound && typeof loaded.bound === 'object') state.bound = { ...(state.bound ?? {}), ...loaded.bound }
    if (loaded.chats && typeof loaded.chats === 'object' && !Array.isArray(loaded.chats)) {
      const chats = {}
      for (const [chatId, sessionId] of Object.entries(loaded.chats)) {
        if (typeof chatId === 'string' && chatId && typeof sessionId === 'string' && sessionId) chats[chatId] = sessionId
      }
      state.chats = { ...(state.chats ?? {}), ...chats }
    }
    state.chatsInitialized = Boolean(loaded.chatsInitialized)
    // Миграция 0.14: старый единственный тред владельца продолжает работать,
    // привязанный к последнему чату. Один раз: флаг переживает `/rethread`.
    // Повторная загрузка до получения замка видит карту в памяти и дописывает
    // флаг, когда `saveState()` уже имеет право писать.
    if (!state.chatsInitialized) {
      if (!Object.keys(state.chats ?? {}).length && state.chatId && state.sessionId) {
        state.chats = { [state.chatId]: state.sessionId }
        log(`миграция: чат ${state.chatId} → тред ${state.sessionId}`)
      }
      if (Object.keys(state.chats ?? {}).length) {
        state.chatsInitialized = true
        await saveState()
      }
    }
  }

  /**
   * Слияние с тем, что уже на диске (чужие поля не теряются), запись только
   * вождём и только через tmp+rename — внутри stateStore.
   */
  async function saveState() {
    return stateStore.save({ ...state })
  }

  /** Один вызов реестра: секрет остаётся на стороне коннектора. */
  /**
   * Один вызов: сначала MCP (`conn-mcp`), потом прямой `conn-api`.
   * MCP — это тот же «тупой» коннектор, но один вход; пока он жив, плагин и
   * агент пользуются одними методами. Каждый вызов пишется в mcp.log.
   */
  async function call(op, params = {}, approval, options = {}) {
    const started = Date.now()
    const tool = MCP_TOOLS[op]
    // Отправку в чат MCP-клиенту не показываем (CONN_MCP_HIDE на сервере): доставкой
    // занимается бот, а агенту этот инструмент только мешает — он зовёт его вместо ответа.
    const hidden = Array.isArray(cfg.mcpHidden) ? cfg.mcpHidden : ['send_message', 'send_media', 'get_updates']
    const plan = transportPlan(cfg, op, tool, hidden)
    if (plan.via === 'mcp') {
      const ready = await mcp.ready()
      if (ready) {
        try {
          const args = { connection: cfg.connection }
          for (const [key, value] of Object.entries(params)) {
            if (value === undefined) continue
            args[key] = typeof value === 'string' ? value : JSON.stringify(value)
          }
          // Долгий опрос не режем клиентским таймаутом: сервер держит его до pollTimeout.
          const timeoutMs = op === 'get_updates' ? cfg.pollTimeout * 1000 + 15_000 : cfg.mcpTimeoutMs
          const result = await mcp.call(tool, args, { timeoutMs, signal: options.signal, deadline: withDeadline })
          if (result?.ok === false) throw Object.assign(new Error(`mcp ${op}: ${String(result.text ?? '').slice(0, 160)}`), { payload: result })
          logCall(op, 'mcp', true, Date.now() - started)
          return result
        } catch (error) {
          const authRejected = error?.code === 'mcp-auth'
          const noToken = error?.code === 'mcp-no-token'
          if (!authRejected && !noToken) mcp.noteFailure()
          logCall(op, 'mcp', false, Date.now() - started, `${String(error).slice(0, 110)}`)
          if (plan.required && !noToken) {
            // transport=mcp: тихого отката нет — причина уходит вызывающему и в журнал.
            throw new Error(authRejected
              ? 'mcp обязателен (transport=mcp): токен не принят (HTTP 401/403) — проверьте tokenFile'
              : `mcp обязателен (transport=mcp): ${String(error?.message ?? error).slice(0, 200)}`)
          }
          if (!authRejected && !noToken) warn('mcp: вызов не прошёл, иду напрямую', String(error).slice(0, 120))
        }
      } else if (plan.required && mcp.reason !== 'token') {
        // Нет токена — по контракту идём напрямую (WARN уже один раз в mcp.mjs).
        // 401/403 — не молчаливый откат: внятная причина и один WARN на серию.
        throw new Error(mcp.reason === 'auth'
          ? 'mcp обязателен (transport=mcp): токен не принят (HTTP 401/403) — проверьте tokenFile'
          : `mcp обязателен (transport=mcp), ${cfg.mcpUrl} не отвечает`)
      }
    }
    const token = (await readFile(cfg.tokenFile, 'utf8')).trim()
    // Долгий опрос получает ровно тот же бюджет, что и MCP-путь; остальные
    // вызовы — с запасом, но не бесконечно.
    const deadlineMs = op === 'get_updates' ? cfg.pollTimeout * 1000 + 15_000 : Math.max(30_000, cfg.mcpTimeoutMs)
    const response = await fetch(`${cfg.apiUrl}/invoke`, {
      method: 'POST',
      headers: { 'x-conn-token': token, 'content-type': 'application/json' },
      body: JSON.stringify({
        connection: cfg.connection,
        op,
        params,
        origin: 'max',
        ...(approval ? { approval } : {}),
      }),
      signal: withDeadline(options.signal, deadlineMs),
    })
    const body = await response.json().catch(() => ({}))
    logCall(op, 'direct', response.ok && body?.ok !== false, Date.now() - started,
      response.ok ? '' : `HTTP ${response.status}`)
    if (!response.ok || body?.ok === false) {
      const error = new Error(`conn-api ${response.status}: ${String(body?.error ?? body?.text ?? '').slice(0, 200)}`)
      error.payload = body
      throw error
    }
    return body
  }

  /**
   * Решение по согласованию — отдельный маршрут коннектора: POST /approvals/<id>.
   *
   * Запись `conn.approvals` живёт в БД коннектора: повтор операции с
   * `approval=<id>` проходит только при `status='approved'`. Плагин не может
   * подтвердить запись «сам себе» — переданный `approval` лишь ссылается на неё
   * (живой дефект 0.13.10: удаление не выполнялось, WARN «согласование … не
   * подтверждено», запись оставалась pending). Тот же токен и дедлайн, что у
   * прямого вызова `call`.
   */
  async function decideApproval(id, decision) {
    const started = Date.now()
    const token = (await readFile(cfg.tokenFile, 'utf8')).trim()
    const deadlineMs = Math.max(30_000, cfg.mcpTimeoutMs)
    let response
    try {
      response = await fetch(`${cfg.apiUrl}/approvals/${encodeURIComponent(id)}`, {
        method: 'POST',
        headers: { 'x-conn-token': token, 'content-type': 'application/json' },
        body: JSON.stringify({ decision, via: 'max-bot' }),
        signal: withDeadline(undefined, deadlineMs),
      })
    } catch (error) {
      logCall('approvals', 'direct', false, Date.now() - started, String(error).slice(0, 110))
      throw new Error(`коннектор недоступен: ${String(error?.message ?? error).slice(0, 200)}`)
    }
    const body = await response.json().catch(() => ({}))
    logCall('approvals', 'direct', response.ok && body?.ok === true, Date.now() - started,
      response.ok ? '' : `HTTP ${response.status}`)
    if (!response.ok) {
      const detail = String(body?.error ?? body?.note ?? body?.text ?? '').slice(0, 200)
      throw new Error(`conn-api ${response.status}: ${detail}`)
    }
    if (body?.ok !== true) {
      const note = String(body?.note ?? body?.status ?? body?.error ?? 'без причины').slice(0, 200)
      throw new Error(`согласование не решено: ${note}`)
    }
    return body
  }

  /** Отправить одно сообщение и вернуть его mid (нужно, чтобы потом заменить текст ответом). */
  /** Журнал вызовов: одна строка на вызов, без «пачек» — по нему видно, чем шёл каждый. */
  function logCall(op, via, ok, ms, note = '') {
    const line = `${new Date().toISOString()} ${via} ${op} ${ok ? 'ok' : 'fail'} ${ms}ms${note ? ` ${note}` : ''}\n`
    try {
      fs.appendFileSync(path.join(cfg.stateDir, 'mcp.log'), line)
    } catch {
      // журнал не должен ронять бота
    }
  }

  async function sendOnce(chatId, text, extra = {}) {
    const body = await call('send_message', {
      chat_id: String(chatId),
      text: monospacePaths(text),
      format: 'markdown',
      ...extra,
    })
    const payload = body?.payload ?? body
    const raw = String(body?.text ?? '')
    const json = raw.slice(raw.indexOf('{'))
    let parsed = {}
    try { parsed = json ? JSON.parse(json) : {} } catch { parsed = {} }
    const mid = payload?.message?.body?.mid
      ?? parsed?.message?.body?.mid
      ?? /"mid"\s*:\s*"([^"]+)"/.exec(raw)?.[1]
      ?? payload?.message?.mid
      ?? payload?.mid
      ?? ''
    return String(mid)
  }

  async function send(chatId, text, extra = {}) {
    const chunks = chunkText(text, cfg.maxChunk)
    let first = true
    for (const chunk of chunks) {
      await call('send_message', {
        chat_id: String(chatId),
        text: monospacePaths(chunk),
        format: 'markdown',
        ...(first ? extra : {}),
      })
      first = false
    }
    return chunks.length
  }

  const ATTACHMENT_LIMIT = 40 * 1024 * 1024

  function extensionOf(payload, url) {
    const name = String(payload?.filename ?? payload?.name ?? '')
    const byName = /\.([a-z0-9]{1,6})$/i.exec(name)?.[1]
    if (byName) return byName.toLowerCase()
    const byUrl = /\.([a-z0-9]{1,6})(?:[?#]|$)/i.exec(String(url))?.[1]
    if (byUrl) return byUrl.toLowerCase()
    const mime = String(payload?.mime_type ?? payload?.mimetype ?? '')
    const byMime = mime.split('/')[1]?.replace(/[^a-z0-9]/gi, '').slice(0, 6)
    return byMime ? byMime.toLowerCase() : 'bin'
  }

  /** Вложение из MAX: ссылка живёт недолго — скачиваем сразу, любое, не только картинку. */
  async function downloadAttachment(payload, mid, index) {
    const url = String(payload?.url ?? '')
    if (!url) return ''
    const dir = path.join(cfg.stateDir, 'inbox')
    await mkdir(dir, { recursive: true })
    const ext = extensionOf(payload, url)
    const file = path.join(dir, `${mid || Date.now()}-${index}.${ext}`)
    const response = await fetch(url)
    if (!response.ok) throw new Error(`вложение ${response.status}`)
    const buffer = Buffer.from(await response.arrayBuffer())
    if (buffer.length > ATTACHMENT_LIMIT) {
      throw new Error(`вложение больше ${Math.round(ATTACHMENT_LIMIT / 1024 / 1024)} МБ`)
    }
    let target = file
    let realExt = ext
    if (buffer.subarray(0, 5).toString('latin1') === '%PDF-') {
      target = file.replace(/\.[a-z0-9]+$/i, '.pdf')
      realExt = 'pdf'
    }
    await writeFile(target, buffer)
    return { file: target, bytes: buffer.length, ext: realExt }
  }

  const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'])

  function fileHint(file, ext) {
    if (['mp3', 'm4a', 'ogg', 'wav', 'opus', 'flac'].includes(ext)) {
      return `[звук] ${file} — я не слышу звук: могу только сохранить файл и назвать его. Если нужен смысл, попросите расшифровку текстом.`
    }
    if (['mp4', 'mov', 'webm', 'mkv'].includes(ext)) {
      return `[видео] ${file} — посмотреть не могу; если важны кадры, пришлите их картинками.`
    }
    const base = path.basename(file)
    if (ext === 'pdf') return `[файл] ${file} (${base}) — PDF: \`pdftotext "${file}" -\` и ответь по содержимому.`
    if (IMAGE_EXT.has(ext)) return `[картинка] ${file} — посмотри её инструментом read_image и ответь по ней.`
    return `[файл] ${file} (${base}) — прочитай инструментом read (или своим скриптом) и ответь по содержимому.`
  }

  /** Вложения сообщения → строки для Агента (картинки скачиваются на диск). */
  async function attachmentNotes(attachments, mid) {
    const notes = []
    let index = 0
    for (const attachment of attachments ?? []) {
      index += 1
      const type = String(attachment?.type ?? '')
      if (type === 'sticker' || type === 'emoji') {
        const code = String(attachment?.payload?.code ?? attachment?.payload?.emoji ?? '')
        notes.push(`[стикер]${code ? ` ${code}` : ''} — стикер вместо текста; ответьте по смыслу разговора.`)
        continue
      }
      if (!['image', 'file', 'audio', 'video'].includes(type)) continue
      try {
        const saved = await downloadAttachment(attachment?.payload, mid, index)
        if (!saved) continue
        const size = `${Math.max(1, Math.round(saved.bytes / 1024))} КБ`
        if (type === 'image' || IMAGE_EXT.has(saved.ext)) {
          notes.push(`[картинка] ${saved.file} (${size}) — посмотри её инструментом read_image и ответь по ней.`)
        } else {
          notes.push(`${fileHint(saved.file, saved.ext)} Размер ${size}; тип ${type}.`)
        }
      } catch (error) {
        warn('вложение: не скачал', String(error))
        notes.push(`[вложение ${type}] скачать не удалось (${String(error?.message ?? error).slice(0, 80)}) — попросите прислать ещё раз.`)
      }
    }
    return notes
  }

  /** Каталог моделей DSH: группы провайдеров и их модели. */
  /** Принимает ли модель изображения: спрашиваем каталог LLM, а не догадываемся. */
  async function acceptsImage(provider, model) {
    try {
      const info = await ctx.llm.resolveModelInfo(provider, model, AbortSignal.timeout(8000))
      return Array.isArray(info?.inputModalities) ? info.inputModalities.includes('image') : undefined
    } catch (error) {
      warn(`vision: каталог не ответил про ${provider}/${model}: ${String(error?.message ?? error).slice(0, 120)}`)
      return undefined
    }
  }

  async function visionReport() {
    const catalog = await modelCatalog()
    const lines = ['Кто видит картинки:']
    for (const group of catalog.groups) {
      lines.push('', `${group.name}:`)
      for (const item of group.models) {
        const ok = await acceptsImage(group.id, item.id)
        lines.push(`  ${ok === true ? '👁 да' : ok === false ? '— нет' : '? неизвестно'}  ${item.name}`)
      }
    }
    lines.push('', 'Включается: DSH → Settings → Models → провайдер → модель → input types (image).')
    return lines.join('\n')
  }

  async function modelCatalog() {
    return ctx.sessionController.modelCatalog()
  }

  async function selectThreadModel(provider, model, route = {}) {
    const sessionId = await ensureSession(route)
    const signal = callSignal(30000)
    try {
      const result = await ctx.sessionController.selectModel({ sessionId, provider, model }, signal.signal)
      state.model = `${provider}/${model}`
      await saveState()
      return result?.selected ?? { provider, model }
    } finally {
      signal.done()
    }
  }

  async function typing(chatId) {
    try {
      // Индикатор «печатает» MAX отклоняет на нашем payload (`Can't deserialize body`),
      // поэтому не зовём его вовсе: строка в журнале на каждый ход хуже, чем её отсутствие.
    } catch {
      /* индикатор набора не критичен */
    }
  }

  /**
   * Тред сервера: у каждого чата MAX свой. `state.chats[chatId]` — карта
   * чат → сессия; старый `state.sessionId` остаётся указателем последнего
   * треда и мигрируется в карту при первом старте.
   */
  /** Воркспейс по пути: сессия без workspaceId попадает в «Ungrouped». */
  async function workspaceIdFor(cwd, settings = cfg) {
    // Явный выбор формы «Ungrouped» (пустой workspaceId) отключает автоопределение.
    if (settings.workspaceIdExplicit && !settings.workspaceId) return ''
    if (settings.workspaceId) return settings.workspaceId
    try {
      const raw = await readFile(path.join(path.dirname(settings.stateDir), 'storages', 'workspace.json'), 'utf8')
      const data = JSON.parse(raw)
      const tables = data?.tables ?? data
      const workspaces = tables?.workspaces ?? {}
      for (const [id, workspace] of Object.entries(workspaces)) {
        if (workspace?.path === cwd) return id
      }
    } catch (error) {
      warn('воркспейс: реестр не прочитал', String(error))
    }
    return ''
  }

  /** Имя треда по маске; `user` — sender.name из MAX, иначе user_id. */
  function titleForSession(route, settings = cfg) {
    return threadTitle(settings.threadMask, {
      user: route?.name,
      userId: route?.userId,
      bot: settings.connection,
    })
  }

  /** Новый тред: создать, назвать по маске, записать в карту чата и `bound`. */
  async function createThread(route = {}, settings = cfg) {
    const chatId = String(route.chatId ?? state.chatId ?? '')
    const workspaceId = await workspaceIdFor(settings.cwd, settings)
    // Ядро принимает либо workspaceId, либо cwd: передать оба — отказ.
    const created = await ctx.sessionController.create(
      workspaceId ? { workspaceId } : { cwd: settings.cwd },
    )
    state.chatsInitialized = true
    if (chatId) {
      state.chats = { ...(state.chats ?? {}), [chatId]: created.sessionId }
      state.bound = {
        ...(state.bound ?? {}),
        [created.sessionId]: { chat_id: chatId, bound_at: new Date().toISOString() },
      }
    }
    state.sessionId = created.sessionId
    await saveState()
    try {
      await ctx.sessionController.rename({ sessionId: created.sessionId, title: titleForSession({ ...route, chatId }, settings) })
    } catch (error) {
      warn('rename: не переименовал тред', String(error))
    }
    log(`тред создан: ${created.sessionId} (чат ${chatId || '?'})`)
    return created.sessionId
  }

  /**
   * Тред этого чата: карта → конфиг `sessionId` → новый. Чужой `state.sessionId`
   * другому чату не отдаётся: у каждого пользователя свой тред.
   */
  async function ensureSession(route = {}) {
    const chatId = String(route.chatId ?? state.chatId ?? '')
    const mapped = chatId ? state.chats?.[chatId] : ''
    const candidates = []
    if (mapped) candidates.push(mapped)
    else if (!chatId && state.sessionId) candidates.push(state.sessionId)
    if (cfg.sessionId) candidates.push(cfg.sessionId)
    for (const id of candidates.filter(Boolean)) {
      try {
        const probe = callSignal(15000)
        let view
        try {
          view = await ctx.sessionController.state({ sessionId: id }, probe.signal)
        } finally {
          probe.done()
        }
        if (view && typeof view.cursor === 'number') {
          if (chatId && state.chats?.[chatId] !== id) {
            state.chats = { ...(state.chats ?? {}), [chatId]: id }
          }
          state.sessionId = id
          if (!state.bound?.[id]) {
            state.bound = {
              ...(state.bound ?? {}),
              [id]: { chat_id: chatId, bound_at: new Date().toISOString() },
            }
            await saveState()
          }
          return id
        }
      } catch {
        /* сессии нет — пробуем следующий путь */
      }
    }
    return createThread({ ...route, chatId })
  }

  /** Список воркспейсов профиля для выбора в форме (id + имя + путь). */
  async function readWorkspaces() {
    const rows = []
    try {
      const raw = await readFile(path.join(path.dirname(cfg.stateDir), 'storages', 'workspace.json'), 'utf8')
      const data = JSON.parse(raw)
      const tables = data?.tables ?? data
      for (const [id, workspace] of Object.entries(tables?.workspaces ?? {})) {
        rows.push({
          id,
          title: String(workspace?.title ?? workspace?.name ?? workspace?.path ?? id),
          path: String(workspace?.path ?? ''),
        })
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') warn('воркспейсы: реестр не прочитал', String(error))
    }
    return rows.sort((a, b) => a.title.localeCompare(b.title, 'ru'))
  }

  /** Последний известный chatId/имя пользователя из журнала (включая отказы). */
  async function journalChats() {
    const dir = path.join(cfg.stateDir, 'journal')
    const known = new Map()
    let files = []
    try {
      files = await readdir(dir)
    } catch {
      return known
    }
    for (const name of files) {
      if (!name.endsWith('.json')) continue
      try {
        const record = JSON.parse(await readFile(path.join(dir, name), 'utf8'))
        const update = record?.update ?? {}
        const message = update.message ?? {}
        const callback = update.callback ?? {}
        const user = message.sender ?? callback.user ?? {}
        if (user?.is_bot) continue
        const userId = String(user?.user_id ?? '').trim()
        const chatId = String(message?.recipient?.chat_id ?? callback?.message?.recipient?.chat_id ?? '').trim()
        if (!userId || !chatId) continue
        const nameOf = String(user?.name || [user?.first_name, user?.last_name].filter(Boolean).join(' ') || '').trim()
        const at = Number(record?.at ?? update?.timestamp ?? 0)
        const previous = known.get(userId)
        if (!previous || at >= previous.at) known.set(userId, { chatId, name: nameOf, at })
      } catch {
        /* битая запись журнала не мешает остальным */
      }
    }
    return known
  }

  /**
   * Сохранение настроек: для новых адресатов с известным chatId создать тред
   * сразу. Без записи в журнале тред появится при первом сообщении.
   */
  async function createThreadsForUsers({ userIds, config }) {
    const proposed = settingsOf(config)
    const known = await journalChats()
    const created = []
    const used = new Set()
    let pending = 0
    for (const userId of userIds ?? []) {
      const hit = known.get(String(userId))
      if (!hit) {
        pending += 1
        continue
      }
      // У чата уже есть тред (например, id убирали и вернули) — создавать нечего.
      if (used.has(hit.chatId) || state.chats?.[hit.chatId]) continue
      used.add(hit.chatId)
      try {
        const sessionId = await createThread(
          { chatId: hit.chatId, userId: String(userId), name: hit.name },
          proposed,
        )
        created.push({ userId: String(userId), chatId: hit.chatId, sessionId })
      } catch (error) {
        pending += 1
        warn(`треды: не создал для ${userId}`, String(error?.message ?? error))
      }
    }
    return { created, pending }
  }

  async function answerInSession(sessionId, text, options = {}) {
    const readBefore = callSignal(15000)
    let before
    try {
      before = await ctx.sessionController.state({ sessionId }, readBefore.signal)
    } finally {
      readBefore.done()
    }

    // Выбор модели живёт в живом агенте: после холодного старта (рестарт сервера,
    // выгрузка сессии) он сбрасывается на модель из сессии. Поэтому перед каждым
    // ходом возвращаем сохранённый выбор — иначе /model «срабатывает» только до
    // первого перезапуска.
    if (state.model) {
      const [chosenProvider, ...chosenRest] = state.model.split('/')
      const restore = callSignal(15000)
      try {
        await ctx.sessionController.selectModel({
          sessionId,
          provider: chosenProvider,
          model: chosenRest.join('/'),
        }, restore.signal)
      } catch (error) {
        warn(`модель: сохранённый выбор ${state.model} не применился`, String(error?.message ?? error))
      } finally {
        restore.done()
      }
    }

    const admission = callSignal(30000)
    try {
      await ctx.sessionController.prompt({
        requestId: `max-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text }],
      }, admission.signal)
    } finally {
      admission.done()
    }

    // `wait` держит наблюдение за живым ходом: если сессия была холодной, наблюдение
    // заканчивается раньше состояния покоя и падает «observation ended before a
    // stopping state». Поэтому ждём сами: опрашиваем `state`, пока ход не встанет,
    // и только потом читаем готовые сообщения.
    // Никакого дедлайна: ответ агента не должен теряться из-за таймера.
    // Ждём, пока ход встанет, сколько бы это ни заняло (в MAX уходит ответ,
    // даже если он пришёл через полчаса).
    let cursor = before?.cursor ?? 0
    let misses = 0
    let stalledSince = 0
    // Серия одинаковых ошибок `state` — один WARN, а не строка каждые 800 мс:
    // иначе зависание видно только счётчиком в MAX, а в bot.log тишина.
    let stateError = ''
    for (;;) {
      // «Форсировать» под статусом: прекращаем ждать и отдаём то, что известно сейчас.
      if (typeof options.forced === 'function' && options.forced()) {
        return 'Не стал ждать до конца — вот что известно сейчас: агент ещё работает в треде.\n' +
          `Откройте тред в ДСХ, если нужен полный отчёт; или пришлите «продолжи», когда он закончит.`
      }
      const probe = callSignal(15000)
      let view
      let failure = ''
      try {
        view = await ctx.sessionController.state({ sessionId }, probe.signal)
        misses = 0
        stateError = ''
      } catch (error) {
        failure = String(error?.message ?? error)
        misses += 1
        if (failure !== stateError) {
          stateError = failure
          warn(`ход: состояние сессии не читается (${failure.slice(0, 120)}) — жду, семантика ожидания прежняя`)
        }
        // Тред пропал (удалён/снесён) — говорим прямо, а не висим молча.
        if (misses >= 5 && /not[- ]?found|gone|disposed|unknown session/i.test(failure)) {
          return `Тред агента пропал (${failure.slice(0, 120)}). Создайте новый командой /rethread и повторите.`
        }
      } finally {
        probe.done()
      }
      if (view && typeof view.cursor === 'number') cursor = view.cursor
      const finished = view && view.running === false && view.cursor > (before?.cursor ?? -1)
      if (finished) break
      // Ход не начался: сообщение ушло, но агент к нему не приступил.
      if (view && view.running === false) {
        if (!stalledSince) {
          stalledSince = Date.now()
          warn(`ход: не начался (running=false, курсор ${cursor}) — жду до 120 с, потом отдам «агент занят или упал»`)
        }
        if (Date.now() - stalledSince > 120000) {
          warn(`ход: не начался за ${Math.round((Date.now() - stalledSince) / 1000)} с — отдаю «агент занят или упал»`)
          return 'Сообщение принято, но ход не начался (агент занят или упал). Проверьте тред в интерфейсе.'
        }
      } else {
        stalledSince = 0
      }
      await new Promise(resolve => setTimeout(resolve, 800))
    }

    const answer = await readAnswer(sessionId, before?.cursor ?? 0, cursor)
    if (answer) {
      lastPackSeq.set(sessionId, before?.cursor ?? 0)
      return answer
    }
    // Ход закрылся без текста: либо агент работал только инструментами, либо его снесло.
    return 'Ход закончился без текстового ответа. Возможно, агент упал или его прервали — посмотрите тред в интерфейсе.'
  }

  /**
   * Собирает доставку хода целиком: ждёт, пока события перестанут расти
   * (auto-continue и поздний `present`), затем отдаёт файлы и то, что агент
   * отправил сам. Раньше окно закрывалось на первом `turn/end` — из-за этого
   * картинка из следующего хода терялась.
   */
  async function collectDeliverables(sessionId, afterSeq) {
    const started = Date.now()
    let through = 0
    let lastChange = Date.now()
    let records = []
    let after = afterSeq
    while (Date.now() - started < 25_000) {
      let pageRecords = []
      try {
        pageRecords = pageEvents(sessionId, after, { warn })
      } catch (error) {
        warn('доставка хода: события не прочитал', String(error).slice(0, 120))
        break
      }
      if (pageRecords.length) records = records.concat(pageRecords)
      const maxSeq = pageRecords.reduce((max, record) => Math.max(max, Number(record?.seq ?? 0)), after)
      if (maxSeq > after) {
        after = maxSeq
        lastChange = Date.now()
      } else if (Date.now() - lastChange > 1_200) {
        break
      }
    }
    const files = filesFromRecords(records, afterSeq).filter((file) => fs.existsSync(file))
    return { files, ...agentSendsFromRecords(records, afterSeq) }
  }

  /** Готовые сообщения хода: `wait` без ожидания, а если ход уже закрыт — страница истории. */
  async function readAnswer(sessionId, afterSeq, cursor) {
    const attempt = callSignal(20000)
    try {
      const waited = await ctx.sessionController.wait({
        sessionId,
        timeoutMs: 2000,
        afterSeq,
        maxMessages: 60,
      }, attempt.signal)
      const text = lastAssistantText(waited?.output?.records)
      if (text) return text
    } catch {
      /* ход закрыт — читаем историю ниже */
    } finally {
      attempt.done()
    }
    const page = callSignal(20000)
    try {
      const events = await ctx.sessionController.events({
        address: { kind: 'session', sessionId },
        afterSeq,
        throughSeq: cursor,
        maxMessages: 40,
      }, page.signal)
      return lastAssistantText(events?.records)
    } catch (error) {
      warn('история: не прочитал ответ', String(error))
      return ''
    } finally {
      page.done()
    }
  }

  // Активные ходы: по ним работают кнопки «форсировать» и «удалить» под статусом.
  const activeTurns = new Map()

  /**
   * Итог решения по кнопке заменяет само сообщение с кнопками (0.13.12):
   * пустой `attachments: '[]'` снимает клавиатуру, второго «пузыря» в чате нет.
   * Нет mid (команда набрана текстом или апдейт без сообщения) — прежний send,
   * чтобы итог не потерялся; правка не удалась (сообщение уже удалено/старое) —
   * один WARN, второго сообщения не шлём.
   */
  async function replaceButtonMessage(chatId, buttonMid, text) {
    const clean = String(text ?? '').trim()
    if (!clean) return
    if (!buttonMid) {
      await send(chatId, clean).catch(() => {})
      return
    }
    try {
      await call('edit_message', {
        message_id: buttonMid,
        text: clean,
        format: 'markdown',
        attachments: '[]',
      })
    } catch (error) {
      warn('кнопки: сообщение не заменил', String(error).slice(0, 200))
    }
  }

  async function handleText(chatId, userId, name, text, replyTo, delivery, buttonMid = '') {
    if (!canWrite(cfg, userId)) {
      if (!denied.has(String(userId))) {
        denied.add(String(userId))
        warn(`доступ: посторонний ${userId} (${name ?? '?'})`, chatId)
        await send(chatId, 'Этот диалог не авторизован: вы не в белом списке бота.').catch(() => {})
      }
      return
    }
    // `owner` задан → админские команды только ему. Пусто → как сегодня: их
    // может любой из белого списка (owner выводится из `allowed` только когда
    // там ровно один адресат, и тогда поведение не меняется).
    if (cfg.ownerId && isAdminCommand(text) && !canAdmin(cfg, userId)) {
      warn(`доступ: админ-команда от не-владельца ${userId}`, chatId)
      await send(chatId, 'Эта команда доступна только владельцу бота.').catch(() => {})
      return
    }
    const approvalAsk = /^(approve|deny):([\w-]+)$/.exec(String(text ?? '').trim())
    if (approvalAsk) {
      const [, action, id] = approvalAsk
      const pending = pendingApprovals.get(id)
      if (!pending) {
        await replaceButtonMessage(chatId, buttonMid, '⚠️ Этот запрос уже неактуален')
        return
      }
      pendingApprovals.delete(id)
      if (action === 'deny') {
        // Запись должна получить status='denied', иначе висит pending вечно.
        // Владельцу всё равно говорим «Отменено»: отказ решения не должен
        // выглядеть как «ничего не произошло».
        try {
          await decideApproval(id, 'deny')
        } catch (error) {
          warn('согласование: не отклонил', String(error))
        }
        await replaceButtonMessage(chatId, buttonMid, `⏹ Отменено: ${pending.op}`)
        return
      }
      // Сначала решение в коннекторе, и только при ok:true — сама операция:
      // иначе коннектор ответит «согласование … не подтверждено» (живой дефект).
      try {
        await decideApproval(id, 'approve')
      } catch (error) {
        warn('согласование: не подтвердил', String(error))
        await replaceButtonMessage(chatId, buttonMid, `⚠️ Не удалось подтвердить: ${String(error?.message ?? error).slice(0, 200)}`)
        return
      }
      try {
        await typing(chatId)
        await call(pending.op, pending.params, id)
        await replaceButtonMessage(chatId, buttonMid, `✅ Удалено: ${pending.op}`)
      } catch (error) {
        warn('согласование: не выполнил', String(error))
        await replaceButtonMessage(chatId, buttonMid, `⚠️ Не вышло: ${String(error?.message ?? error).slice(0, 200)}`)
      }
      return
    }

    const button = String(text ?? '').trim()
    if (button.startsWith('/cancel:')) {
      const id = button.slice('/cancel:'.length)
      const done = await cancelQueued(chatId, id)
      if (!done) await send(chatId, 'Это сообщение уже не в очереди.').catch(() => {})
      return
    }
    if (button.startsWith('/force:')) {
      const id = button.slice('/force:'.length)
      const done = await forceQueued(chatId, id)
      if (!done) {
        await send(chatId, 'Форсировать можно только то, что ждёт в очереди.').catch(() => {})
      }
      return
    }
    if (button === '/dismiss') {
      const turn = activeTurns.get(String(chatId))
      if (turn?.ackMid) {
        await call('delete_message', { chat_id: String(chatId), message_id: turn.ackMid })
          .catch(error => warn('удалить статус: не вышло', String(error)))
      }
      turn?.stop?.()
      return
    }
    if (button === '/force') {
      const turn = activeTurns.get(String(chatId))
      if (turn) turn.force()
      else await send(chatId, 'Сейчас нечего форсировать: агент свободен.')
      return
    }

    const command = transformCommand(text)
    if (command.kind === 'rethread') {
      try {
        await typing(chatId)
        const chatKey = String(chatId || state.chatId || '')
        const previous = chatKey ? state.chats?.[chatKey] : ''
        if (chatKey && state.chats && Object.hasOwn(state.chats, chatKey)) {
          const chats = { ...state.chats }
          delete chats[chatKey]
          state.chats = chats
          await saveState()
        }
        // Тред создаётся следующим ходом: старый остаётся в DSH, новый получит маску.
        await send(chatId, previous
          ? `Новый тред будет создан следующим сообщением. Старый остался: ${previous}`
          : 'Новый тред будет создан следующим сообщением.')
      } catch (error) {
        warn('тред: не сбросил', String(error))
        await send(chatId, `Не вышло: ${String(error?.message ?? error).slice(0, 200)}`)
      }
      return
    }
    if (command.kind === 'vision') {
      try {
        await send(chatId, await visionReport())
      } catch (error) {
        warn('vision: отчёт не собрал', String(error))
        await send(chatId, `Не смог собрать отчёт: ${String(error?.message ?? error).slice(0, 160)}`)
      }
      return
    }
    if (command.kind === 'model-list') {
      try {
        const catalog = await modelCatalog()
        const rows = catalogButtons(catalog)
        const extra = rows.length
          ? { attachments: JSON.stringify([{ type: 'inline_keyboard', payload: { buttons: rows } }]) }
          : {}
        await send(chatId, catalogText(catalog), extra).catch(async () => {
          await send(chatId, catalogText(catalog))
        })
      } catch (error) {
        warn('модели: каталог не прочитал', String(error))
        await send(chatId, `Каталог моделей недоступен: ${String(error?.message ?? error).slice(0, 160)}`)
      }
      return
    }
    if (command.kind === 'model-set') {
      if (command.ambiguous) {
        await send(chatId, 'Синтаксис: /model <провайдер>/<модель> — список покажет /model')
        return
      }
      try {
        await typing(chatId)
        const selected = await selectThreadModel(command.provider, command.model, { chatId, userId, name })
        await send(chatId, `Модель треда: ${selected.provider}/${selected.model}`)
      } catch (error) {
        warn('модели: не переключил', String(error))
        await send(chatId, `Не переключил: ${String(error?.message ?? error).slice(0, 200)}`)
      }
      return
    }
    if (command.kind === 'empty') {
      await send(chatId, 'Вложение без текста не разобрал: этот тип не поддержан — пришлите файл, PDF или картинку.', replyTo ? { reply_to: replyTo } : {}).catch(() => {})
      return
    }
    if (command.kind === 'help') {
      const rows = [[
        { type: 'callback', text: 'Сжать контекст', payload: '/compress' },
        { type: 'callback', text: 'План', payload: '/plan' },
      ]]
      const extra = {
        ...(replyTo ? { reply_to: replyTo } : {}),
        attachments: JSON.stringify([{ type: 'inline_keyboard', payload: { buttons: rows } }]),
      }
      await send(chatId, HELP, extra).catch(async () => {
        await send(chatId, HELP, replyTo ? { reply_to: replyTo } : {})
      })
      return
    }
    enqueueTurn(chatId, command.text, replyTo, delivery, { userId, name })
  }

  // ---------------------------------------------------------------------------
  // Очередь ходов: у каждого сообщения своё сообщение-квитанция. Пока агент занят,
  // следующее ждёт в очереди и носит кнопки «Форсировать»/«Удалить» именно на себе.
  // ---------------------------------------------------------------------------
  let turnSeq = 0
  const chatQueues = new Map() // chatId -> { items: [], busy: false }

  function enqueueTurn(chatId, promptText, replyTo, delivery, route = {}) {
    const key = String(chatId)
    const queue = chatQueues.get(key) ?? { items: [], busy: false }
    chatQueues.set(key, queue)
    const item = { id: `t${++turnSeq}`, mid: delivery?.mid ?? '', chatId: key, text: promptText, replyTo, ackMid: '', forced: false, cancelled: false, running: false, userId: String(route.userId ?? ''), userName: String(route.name ?? '') }
    // Ход поставлен в очередь: handleUpdate не должен считать сообщение
    // обработанным сразу после возврата — ответ придёт из runTurn.
    delivery?.markEnqueued?.()
    queue.items.push(item)
    // Квитанцию ставим сразу и отдельную на каждое сообщение: она принадлежит ему, а не чату.
    const waiting = queue.busy || queue.items.length > 1
    const buttons = [[
      { type: 'callback', text: 'Форсировать', payload: `/force:${item.id}` },
      { type: 'callback', text: 'Удалить', payload: `/cancel:${item.id}` },
    ]]
    sendOnce(chatId, waiting ? `⏳ в очереди · ${queue.items.length}` : '⏳ принял', {
      ...(replyTo ? { reply_to: replyTo } : {}),
      ...(waiting ? { attachments: JSON.stringify([{ type: 'inline_keyboard', payload: { buttons } }]) } : {}),
    }).then(async (mid) => {
      item.ackMid = mid
      // Заявка стала квитанцией: фиксируем ack и thread до начала хода.
      if (item.mid) {
        try {
          await journal.stage(item.mid, 'ack', { ackMid: mid })
          trace.write('ack.sent', { mid: item.mid, ackMid: mid })
          await journal.stage(item.mid, 'thread', { ackMid: mid })
          trace.write('thread.ok', { mid: item.mid, ackMid: mid })
        } catch (error) {
          warn('journal: квитанция не записана', String(error))
        }
      }
    }).catch(error => warn('квитанция: не отправил', String(error)))
      .finally(() => pumpQueue(key))
  }

  function findQueued(chatId, id) {
    const queue = chatQueues.get(String(chatId))
    if (!queue) return { queue: null, index: -1, item: null }
    const index = queue.items.findIndex(entry => entry.id === id)
    return { queue, index, item: index >= 0 ? queue.items[index] : null }
  }

  async function forceQueued(chatId, id) {
    const { queue, index, item } = findQueued(chatId, id)
    if (!queue || !item) return false
    if (item.running) return false
    queue.items.splice(index, 1)
    queue.items.unshift(item)
    // Форсирование = «не ждать текущего». Останавливаем живой ход в ДСХ
    // (`cancel` сохраняет очередь), иначе сообщение так и будет ждать конца.
    if (queue.busy) {
      queue.forceTarget = item.id
      if (item.ackMid) {
        call('edit_message', { message_id: item.ackMid, text: '⏳ форсирую: остановил текущий ход', format: 'markdown', attachments: '[]' }).catch(() => {})
      }
      try {
        await ctx.sessionController.cancel({ sessionId: await ensureSession({ chatId: item.chatId, userId: item.userId, name: item.userName }) })
        log(`форсирование: остановил текущий ход ради ${item.id}`)
      } catch (error) {
        warn('форсирование: текущий ход не остановился', String(error))
      }
    }
    return true
}

  async function cancelQueued(chatId, id) {
    const { queue, index, item } = findQueued(chatId, id)
    if (!queue || !item) return false
    item.cancelled = true
    if (!item.running) queue.items.splice(index, 1)
    // Видно, что нажатие принято: кнопки сразу снимаем, иначе жмут ещё раз.
    if (item.ackMid) {
      await call('edit_message', { message_id: item.ackMid, text: '⏳ удаляю…', format: 'markdown', attachments: '[]' })
        .catch(() => {})
    }
    // Ответ на это сообщение, если он уже ушёл, тоже убираем.
    for (const mid of [item.answerMid].filter(Boolean)) {
      await call('delete_message', { chat_id: String(chatId), message_id: mid }).catch(() => {})
    }
    // Убираем оба сообщения: квитанцию и само сообщение человека, чтобы в чате
    // не оставалось «висящих» пузырей без объяснения.
    if (item.ackMid) {
      await call('delete_message', { chat_id: String(chatId), message_id: item.ackMid })
        .catch(error => warn('удалить квитанцию: не вышло', String(error)))
    }
    if (item.replyTo) {
      const deleted = await call('delete_message', { chat_id: String(chatId), message_id: item.replyTo })
        .then(() => true)
        .catch(() => false)
      if (!deleted) warn('удалить сообщение человека: MAX не дал', item.replyTo)
    }
    return true
  }

  async function pumpQueue(chatId) {
    const key = String(chatId)
    const queue = chatQueues.get(key)
    if (!queue || queue.busy) return
    const item = queue.items.find(entry => !entry.cancelled)
    if (!item) return
    queue.busy = true
    item.running = true
    try {
      await runTurn(item)
    } finally {
      item.running = false
      queue.items = queue.items.filter(entry => entry !== item)
      queue.busy = false
      if (queue.items.length) pumpQueue(key)
      else chatQueues.delete(key)
    }
  }

  /** Базовая точка лога на старте хода: без неё старые `present` уедут в новый чат. */
  async function sessionBaseline(sessionId) {
    const cached = lastPackSeq.get(sessionId)
    if (cached !== undefined) return cached
    const baseline = await pageEvents(sessionId, 0)
    const seq = baseline.reduce((max, record) => Math.max(max, Number(record?.seq ?? 0)), 0)
    lastPackSeq.set(sessionId, seq)
    return seq
  }

  async function runTurn(item) {
    const chatId = item.chatId
    const replyTo = item.replyTo
    const ackMid = item.ackMid
    const startedAt = Date.now()
    let stage = 'разбираю сообщение'
    let liveSession = ''
    let live = ''
    let answer = ''
    /** Итог хода: answered пишется только после доставки, failed — по любой ошибке. */
    const outcome = { ok: false, reason: '' }
    const elapsed = () => {
      const total = Math.floor((Date.now() - startedAt) / 1000)
      return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
    }
    const statusText = () => `⏳ ${stage === 'агент думает' ? (live || active.get(liveSession) || '🧠 думаю') : stage} · ${elapsed()}`
    // Начали работу: кнопки очереди больше не нужны, это уже не «в очереди».
    if (ackMid) {
      call('edit_message', { message_id: ackMid, text: statusText(), format: 'markdown', attachments: '[]' })
        .catch(() => {})
    }
    const keepStatus = ackMid
      ? setInterval(() => {
          call('edit_message', { message_id: ackMid, text: statusText(), format: 'markdown' })
            .catch(() => {})
        }, 1000)
      : null
    const keepTyping = setInterval(() => { typing(chatId).catch(() => {}) }, 8000)
    const stopStatus = () => { if (keepStatus) clearInterval(keepStatus) }
    let stopFollow = () => {}
    try {
      let sessionId
      try {
        sessionId = await ensureSession({ chatId, userId: item.userId, name: item.userName })
      } catch (error) {
        outcome.reason = 'session'
        warn('тред: не создал сессию', String(error))
        const text = `Агент недоступен: не удалось открыть тред (${String(error?.message ?? error).slice(0, 120)}).`
        await send(chatId, text, replyTo ? { reply_to: replyTo } : {}).catch(() => {})
        return
      }
      stage = 'агент думает'
      liveSession = sessionId
      stopFollow = followActivity(sessionId, (text) => { live = text }, startedAt)
      // Базовая точка — конец лога на момент старта: иначе после перезапуска бот
      // принял бы всю историю `present` за новый ход и завалил чат старыми файлами.
      let startedSeq = await sessionBaseline(sessionId)
      // Переполнение контекста — единственная ошибка, при которой меняем тред.
      // Ровно одна попытка на исходное сообщение; флаг живёт в этом ходе, не в state.
      let overflowRetried = false
      for (;;) {
        try {
          // Доставка — только когда агент ЗАВЕРШИЛ ход. Живая отправка на каждый `present`
          // выносила в чат промежуточные картинки, которые потом переделывались.
          answer = await answerInSession(sessionId, item.text, { forced: () => item.forced })
          break
        } catch (error) {
          if (!isContextOverflow(error) || overflowRetried) throw error
          overflowRetried = true
          const info = contextOverflowInfo(error)
          warn(`ход: контекст переполнен (${info.tokens ?? '?'} при окне ${info.window ?? '?'}) — новый тред`)
          await send(chatId, contextOverflowNotice(info), replyTo ? { reply_to: replyTo } : {}).catch((notifyError) => {
            warn('переполнение: уведомление не ушло', String(notifyError))
          })
          // Сбрасываем только карту этого чата; `bound` старого треда остаётся,
          // старый тред живёт в DSH.
          if (chatId && state.chats && Object.hasOwn(state.chats, chatId)) {
            const chats = { ...state.chats }
            delete chats[chatId]
            state.chats = chats
            await saveState()
          }
          active.delete(sessionId)
          sessionId = await createThread({ chatId, userId: item.userId, name: item.userName })
          liveSession = sessionId
          startedSeq = await sessionBaseline(sessionId)
          stopFollow()
          stopFollow = followActivity(sessionId, (text) => { live = text }, startedAt)
          log(`переполнение: чат ${chatId} переведён в тред ${sessionId}`)
        }
      }
      const queueNow = chatQueues.get(String(chatId))
      const stoppedForForce = queueNow?.forceTarget && queueNow.forceTarget !== item.id
      stopStatus()
      if (stoppedForForce) {
        outcome.reason = 'force-stopped'
        // Этот ход прервали ради форсированного сообщения: не выдаём его «пустой» ответ за результат.
        if (queueNow) queueNow.forceTarget = null
        if (ackMid) {
          await call('edit_message', { message_id: ackMid, text: '⏹ Остановил текущий ход: обрабатываю форсированное сообщение.', format: 'markdown', attachments: '[]' }).catch(() => {})
        }
        lastPack.delete(sessionId)
        return
      }
      // Доставка считается после оседания событий: `present` часто приходит в следующем
      // ходу (auto-continue), и раньше картинка из него не попадала в окно ответа.
      const delivered = await collectDeliverables(sessionId, startedSeq)
      // В чат уходят только карточки финального ответа: то, что агент назвал и отдал
      // в последнем сообщении хода. Промежуточные `present` остаются в ДСХ.
      delivered.files = finalAnswerFiles(await pageEvents(sessionId, startedSeq), startedSeq)
      lastPackSeq.delete(sessionId)
      // Агент мог отправить текст сам, мимо плагина — тогда свой не дублируем.
      const chunks = chunkText(answer, cfg.maxChunk)
      const [head, ...rest] = chunks
      let replaced = false
      if (delivered.text) {
        if (ackMid) {
          await call('edit_message', { message_id: ackMid, text: '✅ ответ доставлен агентом', format: 'markdown', attachments: '[]' }).catch(() => {})
        }
      } else {
        if (ackMid && head) {
          try {
            await call('edit_message', { message_id: ackMid, text: monospacePaths(head), format: 'markdown', attachments: '[]' })
            item.answerMid = ackMid
            replaced = true
          } catch (error) {
            warn('квитанция: не заменил ответом', String(error))
          }
        }
        if (!replaced && head) await send(chatId, head, {})
      }
      // Файлы, которые агент отправил сам, повторно не шлём: сравниваем по имени файла.
      const seenHashes = new Set()
      const files = pendingMedia(delivered.files, new Set(), delivered.media).filter((file) => {
        const key = contentKey(file)
        if (!key) return true
        if (seenHashes.has(key)) return false
        seenHashes.add(key)
        return true
      })
      log('вложения: отобрано', delivered.files.length, 'отправлено', files.length)
      if (files.length) {
        const packs = [files.slice(0, 10)]
        for (let index = 10; index < files.length; index += 10) packs.push(files.slice(index, index + 10))
        for (const pack of packs) {
          const ready = pack.map((file) => prepareForSend(file, path.join(cfg.stateDir, 'outbox')).file)
          try {
            await call('send_media', { chat_id: String(chatId), paths: JSON.stringify(ready), type: 'auto' })
          } catch (error) {
            const images = pack.filter((file) => /\.(png|jpe?g|webp|gif|bmp)$/i.test(file))
            warn('вложения: пачка не ушла', String(error))
            if (images.length) {
              try {
                await call('send_media', { chat_id: String(chatId), paths: JSON.stringify(images), type: 'image' })
              } catch (second) {
                warn('картинки: не отправил', String(second))
              }
            }
          }
        }
      }
      lastPack.delete(sessionId)
      for (const part of delivered.text ? [] : rest) {
        await call('send_message', { chat_id: String(chatId), text: monospacePaths(part), format: 'markdown' })
      }
      outcome.ok = true
    } catch (error) {
      outcome.reason = String(error?.message ?? error).slice(0, 300)
      warn('агент: ошибка хода', String(error))
      await send(chatId, `Агент недоступен: ${String(error?.message ?? error).slice(0, 200)}`, replyTo ? { reply_to: replyTo } : {}).catch(() => {})
    } finally {
      clearInterval(keepTyping)
      stopStatus()
      stopFollow()
      if (liveSession) active.delete(liveSession)
      // Журнал закрывает ход ровно здесь: квитанции и статус уже сняты, а
      // ответ (или причина отказа) известен.
      if (item.mid) {
        const failed = !outcome.ok
        const reason = outcome.reason || 'unknown'
        try {
          if (failed) {
            await journal.stage(item.mid, 'failed', { reason })
            trace.write('thread.fail', { mid: item.mid, reason })
            trace.write('answer.fail', { mid: item.mid, reason })
          } else {
            await journal.stage(item.mid, 'answered', { answer: String(answer ?? '').slice(0, 1500) })
            trace.write('answer.sent', { mid: item.mid, ackMid })
          }
        } catch (error) {
          warn('journal: ход не записан', String(error))
        }
      }
    }
  }

  // Серия callback-апдейтов без валидного callback_id — один WARN (как warnSeries).
  let callbackIdWarned = false

  async function handleUpdate(update, delivery = {}) {
    // Тред общий на все экземпляры: перед решением «создавать ли» читаем состояние с диска,
    // иначе второе окно создаст второй тред на то же сообщение.
    if (!stateLoaded) await loadState().catch(() => {})
    const type = update?.update_type
    if (type === 'message_created') {
      const message = update?.message ?? {}
      const body = message?.body ?? {}
      const chatId = String(message?.recipient?.chat_id ?? state.chatId ?? '')
      if (!chatId) return
      state.chatId = chatId
      // Первое, что видит человек: «печатает…». Скачивание вложения и старт агента
      // занимают секунды — без этого сообщение выглядит как провалившееся.
      typing(chatId).catch(() => {})
      const text = markupToMarkdown(body?.text ?? '', body?.markup)
      const notes = await attachmentNotes(body?.attachments, body?.mid)
      // replyTo нужен и ветке с картинкой ниже: объявлен до неё (TDZ — боевой
      // дефект: отказ «модель не видит картинки» падал на обращении к replyTo).
      const replyTo = body?.mid ? String(body.mid) : undefined
      const hasImage = (body?.attachments ?? []).some(item => String(item?.type ?? '') === 'image')
      if (hasImage && notes.length > 0) {
        const chosen = String(state.model ?? '').trim()
        if (chosen) {
          const [vProvider, ...vRest] = chosen.split('/')
          const sees = await acceptsImage(vProvider, vRest.join('/'))
          if (sees === false) {
            await send(chatId, `Модель ${chosen} не принимает изображения — я его не увижу. Переключите /model на модель с поддержкой картинок и пришлите снова.`, replyTo ? { reply_to: replyTo } : {})
            return
          }
          if (sees === undefined) warn('картинка: поддержка модели неизвестна, отправляю как есть')
        }
      }
      const full = [text, ...notes].filter(Boolean).join('\n\n')
      await handleText(chatId, message?.sender?.user_id ?? '', message?.sender?.name, full, replyTo, delivery)
      await finishDelivery(delivery)
      return
    }
    if (type === 'message_callback') {
      const callback = update?.callback ?? {}
      const chatId = String(callback?.message?.recipient?.chat_id ?? state.chatId ?? '')
      if (!chatId) return
      state.chatId = chatId
      // 0.13.12: у апдейта есть само сообщение с кнопкой — его mid и правим
      // итогом, чтобы кнопки не оставались «мёртвыми». В живом апдейте mid лежит
      // в `update.message.body.mid` (и дублируется в `callback.message`).
      const buttonMid = String(update?.message?.body?.mid ?? callback?.message?.body?.mid ?? '')
      // 0.13.11: в коннектор уходит только настоящий строковый id. Раньше любой
      // `callback_id` приводился к строке; пустой/нестроковый давал вызов без
      // валидного id (живой WARN «Missing required parameter: callback_id»).
      const rawCallbackId = callback?.callback_id
      const callbackId = typeof rawCallbackId === 'string' ? rawCallbackId.trim() : ''
      if (callbackId) {
        callbackIdWarned = false
        // Без answer_callback кнопка в MAX крутится бесконечно, а пользователь
        // не видит, что нажатие принято.
        await call('answer_callback', { callback_id: callbackId, notification: 'Принято' }).catch(error => warn('callback: не ответил', String(error)))
      } else if (!callbackIdWarned) {
        callbackIdWarned = true
        warn(`callback: пустой callback_id — answer_callback не отправляю (${typeof rawCallbackId})`)
      }
      await handleText(chatId, callback?.user?.user_id ?? '', callback?.user?.name, String(callback?.payload ?? ''), undefined, delivery, buttonMid)
      await finishDelivery(delivery)
    }
  }

  /**
   * Закрывает заявку, если ход не встал в очередь: команда, отказ, картинка,
   * которую модель не видит. Ход очереди закрывает runTurn сам.
   */
  async function finishDelivery(delivery) {
    if (!delivery?.mid || delivery.enqueued) return
    try {
      await journal.stage(delivery.mid, 'answered', { answer: '' })
    } catch (error) {
      warn('journal: заявка не закрыта', String(error))
    }
  }

  async function registerCommands() {
    // Команды объявляются один раз на набор: лишние PATCH-ы MAX считает спамом.
    const rev = COMMANDS.map(c => c.name).join(',')
    if (state.commandsRev === rev) return
    try {
      await call('set_commands', { commands: JSON.stringify(COMMANDS) })
      state.commandsRev = rev
      await saveState()
      log(`команды объявлены: ${rev}`)
    } catch (error) {
      warn('команды: не объявил', String(error))
    }
  }

  /**
   * Ключ заявки — mid сообщения (или callback_id): при повторной доставке MAX
   * он тот же, поэтому вторая заявка проиграет и второго хода не будет.
   */
  function updateKey(update) {
    const mid = update?.message?.body?.mid
    if (mid !== undefined && mid !== null && String(mid) !== '') return String(mid)
    const callbackId = update?.callback?.callback_id
    if (callbackId !== undefined && callbackId !== null && String(callbackId) !== '') return String(callbackId)
    return ''
  }

  let rpcSeq = 0

  const transport = {
    async getUpdates({ marker, signal }) {
      const params = { timeout: cfg.pollTimeout, limit: 20 }
      if (marker !== null && marker !== undefined) params.marker = marker
      const result = await call('get_updates', params, undefined, { signal })
      return result?.raw ?? {}
    },
  }

  // Один цикл опроса на весь плагин: вождь (замок-аренда) опрашивает, остальные
  // ждут; сторож рвёт зависший fetch и перезапускает цикл. queue/runTurn
  // закрывают журнал хода, поэтому второй ответ на одно сообщение невозможен.
  const poller = createPoller({
    transport,
    lease,
    journal,
    trace,
    solo: process.env.MAXBOT_SOLO === '1',
    pollTimeout: cfg.pollTimeout,
    abortAfterMs: cfg.pollTimeout * 1000 + 15_000,
    // Длинный ход агента занимает тот же event loop: разрыв тика сторожа —
    // это не сон, если в этот момент есть активный ход или очередь.
    busy: () => [...chatQueues.values()].some((queue) => queue.busy || queue.items.length > 0),
    claimKey: updateKey,
    log,
    warn,
    fail,
    marker: () => (state.marker ?? null),
    onMarker: async (nextMarker) => {
      state.marker = advanceMarker(state.marker, nextMarker)
      await saveState()
    },
    onLeader: async () => {
      leaderHeld = true
      await loadState()
      await registerCommands()
    },
    onLose: () => { leaderHeld = false },
    onUpdate: async (update, { mid }) => {
      const delivery = {
        mid,
        enqueued: false,
        markEnqueued() { this.enqueued = true },
      }
      await handleUpdate(update, delivery)
    },
    onRecover: async (candidate) => {
      const ackMid = candidate?.record?.ackMid
      if (!ackMid) return
      await call('edit_message', {
        message_id: ackMid,
        text: '⚠️ Ответ не доведён: бот перезапускался. Пришлите сообщение ещё раз.',
        format: 'markdown',
      }).catch((error) => warn('квитанция: восстановление не отметил', String(error)))
    },
  })

  try {
    const promptService = ctx.systemPrompt ?? (typeof ctx.get === 'function' ? ctx.get('systemPrompt') : undefined)
    if (!promptService?.section) throw new Error(`systemPrompt недоступен из плагина (ключи ctx: ${Object.keys(ctx).slice(0, 12).join(',')})`)
    promptService.section({
      name: 'maxbot:thread-rules',
      order: 950,
      text: THREAD_RULES,
    })
    log('правила треда: зарегистрированы как инструкция системного промпта')
  } catch (error) {
    warn('правила треда: инструкцию не зарегистрировал', String(error).slice(0, 160))
  }

  ctx.effect(() => {
    void (async () => {
      // Каталог состояния нужен замку и журналу; на read-only он не создастся —
      // тогда замок откажет и цикл не стартует (fail-closed политики).
      await mkdir(cfg.stateDir, { recursive: true }).catch(() => {})
      await loadState().catch(() => {})
      log(`старт v${VERSION} (pid ${process.pid}, boot ${lease.boot})`)
      log(`старт: соединение ${cfg.connection}, тред ${state.sessionId || 'создастся при первом сообщении'}`)
      await poller.start()
    })()
    return () => {
      void poller.stop().then(() => log('остановлен')).catch(() => {})
    }
  })

  /** Чат по сессии агента: инструмент в треде A не должен писать в чат B. */
  function chatForSession(sessionId) {
    const id = String(sessionId ?? '')
    if (!id) return ''
    for (const [chatId, session] of Object.entries(state.chats ?? {})) {
      if (session === id) return chatId
    }
    return ''
  }

  function chatOfExec(exec) {
    const sessionId = exec?.agent?.session?.id ?? exec?.agent?.id ?? ''
    return chatForSession(sessionId) || String(state.chatId ?? '')
  }

  const unregister = ctx.tools.register({
    name: 'max_send_buttons',
    description: 'Отправить сообщение в MAX с inline-кнопками. buttons — ряды: [[{type, text, payload|url}]], типы callback|message|link|clipboard; до 30 рядов и 7 (3 для link) кнопок в ряду.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Текст сообщения (markdown).' },
        buttons: { type: 'array', description: 'Ряды кнопок: [[{text, payload}]]', items: { type: 'array', items: { type: 'object' } } },
        chat_id: { type: 'string', description: 'Чат получателя; по умолчанию — чат бота.' },
      },
      required: ['text', 'buttons'],
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          chat_id: { type: 'string' },
          error: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value?.error ? `не отправлено: ${value.error}` : `отправлено в ${value?.chat_id ?? '?'}`,
      }],
    },
    async execute(args, exec) {
      const chatId = String(args?.chat_id ?? chatOfExec(exec) ?? '')
      if (!chatId) return { error: 'чат ещё не известен: сначала кто-то должен написать боту' }
      let rows
      try {
        rows = normalizeButtons(args?.buttons)
      } catch (error) {
        return { error: String(error?.message ?? error) }
      }
      const result = await call('send_message', {
        chat_id: chatId,
        text: String(args?.text ?? ''),
        format: 'markdown',
        attachments: JSON.stringify([{ type: 'inline_keyboard', payload: { buttons: rows } }]),
      })
      return { ok: result?.ok !== false, chat_id: chatId }
    },
  })

  /** Общий каркас инструментов MAX: один вызов коннектора и короткий вердикт. */
  function maxTool({ name, description, parameters, execute }) {
    return ctx.tools.register({
      name,
      description,
      parameters,
      output: {
        schema: {
          type: 'object',
          properties: { ok: { type: 'boolean' }, text: { type: 'string' } },
        },
        render: (_args, value) => [{ type: 'text', text: String(value?.text ?? (value?.ok ? 'готово' : 'не вышло')) }],
      },
      execute,
    })
  }

  const unregisterEdit = maxTool({
    name: 'max_edit',
    description: 'Изменить текст сообщения бота в MAX. Бот может редактировать только свои сообщения; mid берётся из ответа отправки.',
    parameters: {
      type: 'object',
      properties: {
        message_id: { type: 'string', description: 'mid сообщения бота' },
        text: { type: 'string', description: 'Новый текст (markdown)' },
      },
      required: ['message_id', 'text'],
    },
    async execute(args) {
      try {
        const result = await call('edit_message', { message_id: String(args?.message_id), text: String(args?.text), format: 'markdown' })
        return { ok: true, text: `изменено: ${String(result?.text ?? '').slice(0, 120)}` }
      } catch (error) {
        return { ok: false, text: `не изменено: ${String(error?.message ?? error).slice(0, 200)}` }
      }
    },
  })

  const unregisterGet = maxTool({
    name: 'max_get_message',
    description: 'Прочитать сообщение MAX по mid: текст, вложения, отправитель.',
    parameters: {
      type: 'object',
      properties: { message_id: { type: 'string', description: 'mid сообщения' } },
      required: ['message_id'],
    },
    async execute(args) {
      try {
        const result = await call('get_message', { message_id: String(args?.message_id) })
        return { ok: true, text: String(result?.text ?? '').slice(0, 1500) }
      } catch (error) {
        return { ok: false, text: `не прочитано: ${String(error?.message ?? error).slice(0, 200)}` }
      }
    },
  })

  const unregisterDelete = maxTool({
    name: 'max_delete',
    description: 'Удалить сообщение MAX по mid. Операция необратимая: ядро коннектора вернёт запрос согласования, бот покажет в MAX кнопки «Подтвердить/Отмена» и выполнит удаление после ответа владельца.',
    parameters: {
      type: 'object',
      properties: { message_id: { type: 'string', description: 'mid сообщения' } },
      required: ['message_id'],
    },
    async execute(args, exec) {
      const params = { message_id: String(args?.message_id) }
      try {
        const result = await call('delete_message', params)
        return { ok: true, text: `удалено: ${String(result?.text ?? '').slice(0, 120)}` }
      } catch (error) {
        const payload = error?.payload
        if (payload?.status !== 'approval_required' && !payload?.approval) {
          return { ok: false, text: `не удалено: ${String(error?.message ?? error).slice(0, 200)}` }
        }
        const id = String(payload.approval)
        pendingApprovals.set(id, { op: 'delete_message', params })
        const chatId = String(chatOfExec(exec) ?? '')
        if (!chatId) return { ok: false, text: 'удаление ждёт подтверждения, но чат ещё не известен' }
        await send(chatId, `Удалить сообщение ${params.message_id}? Это необратимо.`, {
          attachments: JSON.stringify([{ type: 'inline_keyboard', payload: { buttons: [[
            { type: 'callback', text: 'Подтвердить', payload: `approve:${id}` },
            { type: 'callback', text: 'Отмена', payload: `deny:${id}` },
          ]] } }]),
        })
        return { ok: true, text: `запрошено подтверждение в MAX (${id})` }
      }
    },
  })

  ctx.effect(() => () => {
    for (const off of [unregister, unregisterEdit, unregisterGet, unregisterDelete]) {
      try { off?.() } catch { /* инструмент уже снят */ }
    }
  })
}
