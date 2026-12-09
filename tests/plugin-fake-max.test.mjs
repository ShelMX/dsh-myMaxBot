import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { apply } from '../index.js'
import { startFakeMax } from './fake-max.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitUntil(check, timeoutMs = 15_000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await check()) return
    await sleep(25)
  }
  throw new Error('waitUntil: не дождались')
}

/** Минимальный ctx ядра: ровно те сервисы, которые зовёт плагин. */
function fakeCtx() {
  const logs = []
  const sections = []
  const tools = []
  const effects = []
  const promptHandled = new Set()
  let cursors = 0
  const controller = {
    async state({ sessionId }) {
      return { sessionId, cursor: promptHandled.has(sessionId) ? 2 : 0, running: false }
    },
    async prompt({ sessionId }) {
      promptHandled.add(sessionId)
      cursors += 1
      return { ok: true, cursor: cursors }
    },
    async wait() {
      return { output: { records: [{ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'ответ агента' }] } } }] } }
    },
    async events() {
      return { records: [] }
    },
    async create({ cwd, workspaceId }) {
      assert.ok(Boolean(cwd) !== Boolean(workspaceId), 'create: либо cwd, либо workspaceId')
      return { sessionId: 'sess-test' }
    },
    async rename() { return {} },
    async selectModel() { return { selected: {} } },
    async cancel() { return {} },
    async modelCatalog() { return { providers: [] } },
  }
  const ctx = {
    logger: { info: (line) => logs.push(line), warn: (line) => logs.push(line) },
    on() {},
    get() { return undefined },
    systemPrompt: { section: (section) => sections.push(section) },
    sessionController: controller,
    tools: { register: (tool) => { tools.push(tool); return () => {} } },
    effect: (fn) => { const cleanup = fn(); effects.push(cleanup); return () => cleanup?.() },
  }
  return {
    ctx,
    logs,
    sections,
    tools,
    cleanup: async () => {
      for (const fn of effects.reverse()) await fn?.()
    },
  }
}

test('плагин против fake-MAX: одно сообщение, одна правка, повтор не дублируется', { timeout: 40_000 }, async () => {
  const server = await startFakeMax()
  const dir = await mkdtemp(path.join(os.tmpdir(), 'maxbot-plugin-'))
  const tokenFile = path.join(dir, 'token')
  await writeFile(tokenFile, 'test-token\n')
  // Состояние с чужими полями: плагин обязан их сохранить (merge, не перезапись).
  await writeFile(path.join(dir, 'state.json'), JSON.stringify({ marker: null, model: 'prov/model', commandsRev: 'old' }))
  const update = {
    update_type: 'message_created',
    timestamp: 1,
    message: {
      body: { mid: 'mid.plugin', text: 'привет' },
      recipient: { chat_id: '777' },
      sender: { user_id: '6049403', name: 'Владелец' },
    },
  }
  server.enqueue(update)
  const fake = fakeCtx()
  const traceBefore = process.env.MAXBOT_TRACE
  process.env.MAXBOT_TRACE = '1'
  try {
    apply(fake.ctx, {
      stateDir: dir,
      tokenFile,
      apiUrl: server.url,
      connection: 'test',
      cwd: dir,
      allowed: '6049403',
      pollTimeout: 2,
      // MCP-проба не должна идти к живому коннектору: закрытый порт — сразу false.
      mcpUrl: 'http://127.0.0.1:9/mcp',
      mcpTimeoutMs: 1000,
    })
    await waitUntil(() => server.stats.sent === 1 && server.stats.edits.some((edit) => edit.text.includes('ответ агента')))

    assert.equal(server.stats.sent, 1, 'ровно одно сообщение в чат')
    const answerEdit = server.stats.edits.find((edit) => edit.text.includes('ответ агента'))
    assert.ok(answerEdit, 'ответ должен прийти правкой квитанции')
    assert.ok(server.stats.sentTexts[0].includes('принял'), 'сначала квитанция')

    const journal = JSON.parse(await readFile(path.join(dir, 'journal', 'mid.plugin.json'), 'utf8'))
    assert.equal(journal.stage, 'answered')
    assert.equal(journal.ackMid, 'ack.1')

    const state = JSON.parse(await readFile(path.join(dir, 'state.json'), 'utf8'))
    assert.equal(state.model, 'prov/model', 'чужое поле model не потеряно')
    assert.equal(state.marker, 1, 'маркер записан вождём')
    assert.equal(typeof state.commandsRev, 'string')

    // Повторная доставка того же mid: второго ответа быть не может.
    server.enqueue(update)
    await sleep(700)
    assert.equal(server.stats.sent, 1, 'повтор не отправил второе сообщение')

    const trace = (await readFile(path.join(dir, 'trace.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
    const events = trace.map((line) => line.event)
    assert.equal(events.filter((event) => event === 'claim.win').length, 1)
    assert.ok(events.includes('ack.sent'))
    assert.ok(events.includes('thread.ok'), 'событие thread.ok пишется после постановки в тред')
    assert.ok(events.includes('answer.sent'))
    assert.ok(events.includes('claim.lose'), 'повторная доставка проиграла заявку')

    const log = await readFile(path.join(dir, 'bot.log'), 'utf8')
    assert.match(log, /старт v\d+\.\d+\.\d+ \(pid \d+, boot [0-9a-f]+\)/)
    // Строка-доказательство единственного вождя: pid числом, не [object Object].
    assert.match(log, /вождь: опрос за этим экземпляром \(pid \d+, boot [0-9a-f]+\)/)
    assert.ok(fake.sections.some((section) => section.name === 'maxbot:thread-rules'))
  } finally {
    if (traceBefore === undefined) delete process.env.MAXBOT_TRACE
    else process.env.MAXBOT_TRACE = traceBefore
    await fake.cleanup()
    // poller.stop() не отдаёт промис наружу: даём циклу закрыть журнал/трассу,
    // иначе rm поймает ENOTEMPTY на дописываемом файле.
    await sleep(400)
    await server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

// Свежая машина: каталога ~/.dsh/sessions ещё нет. Это не повод молчать —
// раньше чтение ленты падало ENOENT и владелец получал «Агент недоступен».
test('нет каталога ~/.dsh/sessions — бот всё равно отвечает', { timeout: 30_000 }, async () => {
  const server = await startFakeMax()
  const dir = await mkdtemp(path.join(os.tmpdir(), 'maxbot-nohome-'))
  const home = await mkdtemp(path.join(os.tmpdir(), 'maxbot-home-'))
  await writeFile(path.join(dir, 'token'), 'test-token\n')
  server.enqueue({
    update_type: 'message_created',
    timestamp: 1,
    message: {
      body: { mid: 'mid.nohome', text: 'привет' },
      recipient: { chat_id: '778' },
      sender: { user_id: '6049403', name: 'Владелец' },
    },
  })
  const fake = fakeCtx()
  const homeBefore = process.env.HOME
  process.env.HOME = home
  try {
    apply(fake.ctx, {
      stateDir: dir,
      tokenFile: path.join(dir, 'token'),
      apiUrl: server.url,
      connection: 'test',
      cwd: dir,
      allowed: '6049403',
      pollTimeout: 2,
      mcpUrl: 'http://127.0.0.1:9/mcp',
      mcpTimeoutMs: 1000,
    })
    await waitUntil(() => server.stats.edits.some((edit) => String(edit.text).includes('ответ агента')), 20_000)
    assert.ok(
      !server.stats.sentTexts.some((text) => text.includes('Агент недоступен')),
      `не должно быть «Агент недоступен»: ${JSON.stringify(server.stats.sentTexts)}`,
    )
  } finally {
    if (homeBefore === undefined) delete process.env.HOME
    else process.env.HOME = homeBefore
    await fake.cleanup()
    await sleep(400)
    await server.close()
    await rm(dir, { recursive: true, force: true })
    await rm(home, { recursive: true, force: true })
  }
})
