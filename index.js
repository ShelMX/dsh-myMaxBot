/**
 * MAX-бот: мост между мессенджером MAX и тредом Агента на станции.
 *
 * Плагин не держит секретов: с MAX он говорит через реестр коннектов
 * (`conn-api` на 127.0.0.1:8010, операция `max-bots.*`), поэтому токен бота
 * остаётся в зашифрованном хранилище, а сюда приходит только результат.
 *
 * Что делает:
 *   - long polling `get_updates`; сообщения из белого списка попадают в один
 *     и тот же тред станции (сессию DSH), ответ Агента уходит обратно в MAX;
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

import { readFile, writeFile, mkdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

export const name = 'max-bot'
export const inject = ['sessionController', 'tools']

const DEFAULTS = {
  connection: 'LuckAI',
  apiUrl: 'http://127.0.0.1:8010',
  tokenFile: '~/.dsh/conn/api-token',
  stateDir: '~/.dsh/maxbot',
  cwd: '/home/user/dsh-test',
  workspaceId: '',
  sessionId: '',
  allowed: '6049403',
  pollTimeout: 20,
  replyTimeoutMs: 240000,
  maxChunk: 3500,
}

const HELP = [
  'Я LuckAI — мост в тред Агента на станции.',
  '',
  'Пишите обычным текстом — сообщение уйдёт Агенту, ответ вернётся сюда.',
  'Можно нажать «/» — MAX покажет команды бота в подсказке.',
  '',
  'Команды:',
  '/compress — попросить Агента сжать контекст треда',
  '/subagent <задача> — запустить субагента под задачу',
  '/plan — включить режим Plan',
  '/goal <цель> — поставить цель',
  '/help — эта памятка',
].join('\n')

/** Команды, объявленные в MAX: MAX показывает их подсказкой при вводе «/». */
const COMMANDS = [
  { name: 'help', description: 'Что умеет бот' },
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

export function settingsOf(raw) {
  const config = raw && typeof raw === 'object' ? raw : {}
  const out = { ...DEFAULTS }
  for (const key of Object.keys(DEFAULTS)) {
    const value = config[key]
    if (value === undefined || value === null || value === '') continue
    out[key] = typeof DEFAULTS[key] === 'number' ? Number(value) : String(value)
  }
  const allowed = out.allowed.split(',').map(s => s.trim()).filter(Boolean)
  return {
    ...out,
    allowed: allowed.length ? allowed : DEFAULTS.allowed.split(','),
    stateDir: out.stateDir.replace(/^~/, os.homedir()),
    tokenFile: out.tokenFile.replace(/^~/, os.homedir()),
    pollTimeout: Number.isFinite(out.pollTimeout) && out.pollTimeout > 0 ? out.pollTimeout : DEFAULTS.pollTimeout,
    replyTimeoutMs: Number.isFinite(out.replyTimeoutMs) && out.replyTimeoutMs > 0 ? out.replyTimeoutMs : DEFAULTS.replyTimeoutMs,
    maxChunk: Number.isFinite(out.maxChunk) && out.maxChunk > 200 ? out.maxChunk : DEFAULTS.maxChunk,
  }
}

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

export function transformCommand(text) {
  const trimmed = String(text ?? '').trim()
  if (!trimmed) return { kind: 'empty' }
  if (trimmed === '/help' || trimmed === '/start') return { kind: 'help' }
  if (trimmed === '/compress') {
    return { kind: 'prompt', text: 'Сожми контекст этого треда инструментом compress и ответь одной строкой, что сжато.' }
  }
  if (trimmed === '/plan') {
    return { kind: 'prompt', text: 'Включи режим Plan и покажи текущий план работ коротко.' }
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

export function apply(ctx, rawConfig) {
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
  const denied = new Set()
  let state = { marker: null, sessionId: cfg.sessionId || '', chatId: '' }
  let running = true
  let wake = null

  async function loadState() {
    try {
      const parsed = JSON.parse(await readFile(statePath, 'utf8'))
      state = {
        marker: Number.isFinite(parsed?.marker) ? parsed.marker : null,
        sessionId: typeof parsed?.sessionId === 'string' && parsed.sessionId ? parsed.sessionId : (cfg.sessionId || ''),
        chatId: typeof parsed?.chatId === 'string' ? parsed.chatId : '',
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') warn('state: не прочитал', String(error))
    }
  }

  async function saveState() {
    try {
      await mkdir(cfg.stateDir, { recursive: true })
      await writeFile(statePath, JSON.stringify(state, null, 2), 'utf8')
    } catch (error) {
      warn('state: не записал', String(error))
    }
  }

  /** Один вызов реестра: секрет остаётся на стороне коннектора. */
  async function call(op, params = {}) {
    const token = (await readFile(cfg.tokenFile, 'utf8')).trim()
    const response = await fetch(`${cfg.apiUrl}/invoke`, {
      method: 'POST',
      headers: { 'x-conn-token': token, 'content-type': 'application/json' },
      body: JSON.stringify({ connection: cfg.connection, op, params, origin: 'max' }),
    })
    const body = await response.json().catch(() => ({}))
    if (!response.ok || body?.ok === false) {
      throw new Error(`conn-api ${response.status}: ${String(body?.error ?? body?.text ?? '').slice(0, 200)}`)
    }
    return body
  }

  async function send(chatId, text, extra = {}) {
    const chunks = chunkText(text, cfg.maxChunk)
    let first = true
    for (const chunk of chunks) {
      await call('send_message', {
        chat_id: String(chatId),
        text: chunk,
        format: 'markdown',
        ...(first ? extra : {}),
      })
      first = false
    }
    return chunks.length
  }

  async function typing(chatId) {
    try {
      await call('send_action', { chat_id: String(chatId), action: 'typing_on' })
    } catch {
      /* индикатор набора не критичен */
    }
  }

/** Тред станции: настроенный, ранее созданный или новый — и он же дальше. */
  async function ensureSession() {
    for (const id of [state.sessionId, cfg.sessionId].filter(Boolean)) {
      try {
        const probe = callSignal(15000)
        let view
        try {
          view = await ctx.sessionController.state({ sessionId: id }, probe.signal)
        } finally {
          probe.done()
        }
        if (view && typeof view.cursor === 'number') {
          state.sessionId = id
          return id
        }
      } catch {
        /* сессии нет — пробуем следующий путь */
      }
    }
    const created = await ctx.sessionController.create({
      cwd: cfg.cwd,
      ...(cfg.workspaceId ? { workspaceId: cfg.workspaceId } : {}),
    })
    state.sessionId = created.sessionId
    await saveState()
    try {
      await ctx.sessionController.rename({ sessionId: created.sessionId, title: `MAX · ${cfg.connection}` })
    } catch (error) {
      warn('rename: не переименовал тред', String(error))
    }
    log(`тред создан: ${created.sessionId}`)
    return created.sessionId
  }

  async function answerInSession(sessionId, text) {
    const readBefore = callSignal(15000)
    let before
    try {
      before = await ctx.sessionController.state({ sessionId }, readBefore.signal)
    } finally {
      readBefore.done()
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
    const deadline = Date.now() + cfg.replyTimeoutMs
    let cursor = before?.cursor ?? 0
    for (;;) {
      const probe = callSignal(15000)
      let view
      try {
        view = await ctx.sessionController.state({ sessionId }, probe.signal)
      } catch {
        view = undefined
      } finally {
        probe.done()
      }
      if (view && typeof view.cursor === 'number') cursor = view.cursor
      const finished = view && view.running === false && view.cursor > (before?.cursor ?? -1)
      if (finished) break
      if (Date.now() > deadline) {
        return `Агент не ответил за ${Math.round(cfg.replyTimeoutMs / 1000)} с — он занят или спит. Попробуйте ещё раз.`
      }
      await new Promise(resolve => setTimeout(resolve, 800))
    }

    const answer = await readAnswer(sessionId, before?.cursor ?? 0, cursor)
    if (answer) return answer
    return 'Агент не дал текстового ответа (возможно, работал инструментами). Посмотрите тред в интерфейсе.'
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

  async function handleText(chatId, userId, name, text, replyTo) {
    if (!cfg.allowed.includes(String(userId))) {
      if (!denied.has(String(userId))) {
        denied.add(String(userId))
        warn(`доступ: посторонний ${userId} (${name ?? '?'})`, chatId)
        await send(chatId, 'Этот диалог не авторизован: вы не в белом списке бота.').catch(() => {})
      }
      return
    }
    const command = transformCommand(text)
    if (command.kind === 'empty') {
      await send(chatId, 'Пришло вложение без текста — вложения пока не разбираю.', replyTo ? { reply_to: replyTo } : {}).catch(() => {})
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
    await typing(chatId)
    let sessionId
    try {
      sessionId = await ensureSession()
    } catch (error) {
      warn('тред: не создал сессию', String(error))
      await send(chatId, `Агент недоступен: не удалось открыть тред (${String(error?.message ?? error).slice(0, 120)}).`, replyTo ? { reply_to: replyTo } : {})
      return
    }
    try {
      const answer = await answerInSession(sessionId, command.text)
      await send(chatId, answer, replyTo ? { reply_to: replyTo } : {})
    } catch (error) {
      warn('агент: ошибка хода', String(error))
      await send(chatId, `Агент недоступен: ${String(error?.message ?? error).slice(0, 200)}`, replyTo ? { reply_to: replyTo } : {}).catch(() => {})
    }
  }

  async function handleUpdate(update) {
    const type = update?.update_type
    if (type === 'message_created') {
      const message = update?.message ?? {}
      const body = message?.body ?? {}
      const chatId = String(message?.recipient?.chat_id ?? state.chatId ?? '')
      if (!chatId) return
      state.chatId = chatId
      const text = markupToMarkdown(body?.text ?? '', body?.markup)
      const replyTo = body?.mid ? String(body.mid) : undefined
      await handleText(chatId, message?.sender?.user_id ?? '', message?.sender?.name, text, replyTo)
      return
    }
    if (type === 'message_callback') {
      const callback = update?.callback ?? {}
      const chatId = String(callback?.message?.recipient?.chat_id ?? state.chatId ?? '')
      if (!chatId) return
      state.chatId = chatId
      await handleText(chatId, callback?.user?.user_id ?? '', callback?.user?.name, String(callback?.payload ?? ''), undefined)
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

  async function loop() {
    await loadState()
    await registerCommands()
    log(`старт: соединение ${cfg.connection}, тред ${state.sessionId || 'создастся при первом сообщении'}`)
    while (running) {
      try {
        const result = await call('get_updates', {
          timeout: cfg.pollTimeout,
          limit: 20,
          ...(state.marker ? { marker: state.marker } : {}),
        })
        const raw = result?.raw ?? {}
        if (Number.isFinite(raw.marker)) {
          state.marker = raw.marker
          await saveState()
        }
        for (const update of raw.updates ?? []) {
          if (!running) break
          try {
            await handleUpdate(update)
          } catch (error) {
            warn('событие: не обработал', String(error))
          }
        }
      } catch (error) {
        warn('опрос: ошибка, пауза 3 с', String(error))
        await new Promise(resolve => { wake = resolve; setTimeout(resolve, 3000) })
        wake = null
      }
    }
    log('остановлен')
  }

  ctx.effect(() => {
    running = true
    void loop()
    return () => {
      running = false
      wake?.()
    }
  })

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
    async execute(args) {
      const chatId = String(args?.chat_id ?? state.chatId ?? '')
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

  ctx.effect(() => () => {
    try { unregister?.() } catch { /* инструмент уже снят */ }
  })
}
