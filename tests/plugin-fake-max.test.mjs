import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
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
      sender: { user_id: '123456789', name: 'Владелец' },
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
      allowed: '123456789',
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
      sender: { user_id: '123456789', name: 'Владелец' },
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
      allowed: '123456789',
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

// 0.13.11, T5: ошибки `state` в ожидании хода раньше глотались молча — в
// bot.log не было ни строки, зависание было видно только счётчиком в MAX.
test('state падает в ожидании хода — один WARN на серию в bot.log', { timeout: 30_000 }, async () => {
  const server = await startFakeMax()
  const dir = await mkdtemp(path.join(os.tmpdir(), 'maxbot-statefail-'))
  await writeFile(path.join(dir, 'token'), 'test-token\n')
  server.enqueue({
    update_type: 'message_created',
    timestamp: 1,
    message: {
      body: { mid: 'mid.statefail', text: 'привет' },
      recipient: { chat_id: '779' },
      sender: { user_id: '123456789', name: 'Владелец' },
    },
  })
  const fake = fakeCtx()
  let stateCalls = 0
  let prompted = false
  // До постановки в тред `state` жив (иначе упадёт `before` в answerInSession),
  // а после — цикл ожидания хода получает ошибку на каждом опросе: эта серия
  // и должна дать ровно один WARN. `followActivity` свои ошибки глотает молча.
  const controller = fake.ctx.sessionController
  const origPrompt = controller.prompt.bind(controller)
  controller.prompt = async (args, signal) => {
    prompted = true
    return origPrompt(args, signal)
  }
  controller.state = async ({ sessionId }) => {
    stateCalls += 1
    if (!prompted) return { sessionId, cursor: 0, running: false }
    throw new Error('not found: session gone')
  }
  try {
    apply(fake.ctx, {
      stateDir: dir,
      tokenFile: path.join(dir, 'token'),
      apiUrl: server.url,
      connection: 'test',
      cwd: dir,
      allowed: '123456789',
      pollTimeout: 2,
      mcpUrl: 'http://127.0.0.1:9/mcp',
      mcpTimeoutMs: 1000,
    })
    await waitUntil(
      () => server.stats.edits.some((edit) => String(edit.text).includes('Тред агента пропал')),
      20_000,
    )
    assert.ok(stateCalls >= 5, `ожидание хода опрашивало state: ${stateCalls}`)
    const log = await readFile(path.join(dir, 'bot.log'), 'utf8')
    const series = log.match(/ход: состояние сессии не читается/g) ?? []
    assert.equal(series.length, 1, `один WARN на серию одинаковых ошибок: ${JSON.stringify(log.match(/WARN.*/g))}`)
  } finally {
    await fake.cleanup()
    await sleep(400)
    await server.close()
    await rm(dir, { recursive: true, force: true })
  }
})


/* ------------------------------------------------------------------ */
/* 0.13.11, P1/P2: согласование через коннектор и пустой callback_id.   */
/* ------------------------------------------------------------------ */

const APPROVAL_ID = '6f036ab8-74f9-4c59-bcb8-561e181431a5'

function callbackUpdate(payload, callbackId) {
  return {
    update_type: 'message_callback',
    callback: {
      callback_id: callbackId,
      user: { user_id: 123456789, name: 'Владелец' },
      payload,
      message: { recipient: { chat_id: '777' }, body: { mid: 'mid.callback' } },
    },
  }
}

/** Плагин против fake-коннектора: свой stateDir, свой сервер, чистый выход. */
async function withPlugin(fn) {
  const server = await startFakeMax()
  const dir = await mkdtemp(path.join(os.tmpdir(), 'maxbot-approval-'))
  await writeFile(path.join(dir, 'token'), 'test-token\n')
  // Чат уже известен боту (в бою — из предыдущих сообщений): кнопки удаления
  // показываются только когда есть куда отвечать.
  await writeFile(path.join(dir, 'state.json'), JSON.stringify({ chatId: '777' }))
  const fake = fakeCtx()
  apply(fake.ctx, {
    stateDir: dir,
    tokenFile: path.join(dir, 'token'),
    apiUrl: server.url,
    connection: 'test',
    cwd: dir,
    allowed: '123456789',
    pollTimeout: 1,
    mcpUrl: 'http://127.0.0.1:9/mcp',
    mcpTimeoutMs: 1000,
  })
  try {
    await waitUntil(() => server.stats.polls > 0, 10_000)
    await fn({ server, dir, fake })
  } finally {
    await fake.cleanup()
    // poller.stop() не отдаёт промис: даём циклу закрыть журнал/трассу.
    await sleep(400)
    await server.close()
    await rm(dir, { recursive: true, force: true })
  }
}

test('approve: POST /approvals/<id> с телом и токеном, затем операция и «Выполнено»', { timeout: 30_000 }, async () => {
  await withPlugin(async ({ server, fake }) => {
    server.requireApproval('delete_message', APPROVAL_ID)
    const tool = fake.tools.find((item) => item.name === 'max_delete')
    assert.ok(tool, 'инструмент max_delete зарегистрирован')
    const asked = await tool.execute({ message_id: 'mid.victim' })
    assert.match(String(asked?.text ?? ''), /запрошено подтверждение/)

    server.enqueue({ ...callbackUpdate(`approve:${APPROVAL_ID}`, 'cb-approve-1'), message: { recipient: { chat_id: '777' }, body: { mid: 'ack.1' } } })
    await waitUntil(() => server.stats.edits.some((edit) => String(edit.text).includes('Удалено: delete_message')), 15_000)
    assert.ok(
      server.stats.edits.some((edit) => String(edit.text).includes('Удалено: delete_message')),
      `итог ушёл правкой: ${JSON.stringify(server.stats.edits)}`,
    )

    assert.deepEqual(server.stats.approvals, [
      { id: APPROVAL_ID, decision: 'approve', via: 'max-bot', token: 'test-token' },
    ])
    // Операция повторилась только после подтверждения: [без approval, с approval].
    assert.deepEqual(server.stats.deleteCalls.map((call) => call.approval), [null, APPROVAL_ID])
    // Нормальный callback_id по-прежнему гасит «часики» как раньше.
    assert.deepEqual(server.stats.answerCallbacks[0], { callback_id: 'cb-approve-1', notification: 'Принято' })
  })
})

test('deny: POST /approvals/<id> с decision=deny, «Отменено», повторной операции нет', { timeout: 30_000 }, async () => {
  await withPlugin(async ({ server, fake }) => {
    server.requireApproval('delete_message', APPROVAL_ID)
    const tool = fake.tools.find((item) => item.name === 'max_delete')
    await tool.execute({ message_id: 'mid.victim' })

    server.enqueue({ ...callbackUpdate(`deny:${APPROVAL_ID}`, 'cb-deny-1'), message: { recipient: { chat_id: '777' }, body: { mid: 'ack.1' } } })
    await waitUntil(() => server.stats.edits.some((edit) => String(edit.text).includes('Отменено: delete_message')), 15_000)

    assert.deepEqual(server.stats.approvals, [
      { id: APPROVAL_ID, decision: 'deny', via: 'max-bot', token: 'test-token' },
    ])
    assert.deepEqual(server.stats.deleteCalls.map((call) => call.approval), [null], 'повторной операции нет')
  })
})

test('approve: коннектор ответил 500/404 — ошибка владельцу, операции нет', { timeout: 60_000 }, async () => {
  for (const status of [500, 404]) {
    await withPlugin(async ({ server, dir, fake }) => {
      server.requireApproval('delete_message', APPROVAL_ID)
      server.setApprovalResponse(() => ({ status, body: { error: `boom-${status}` } }))
      const tool = fake.tools.find((item) => item.name === 'max_delete')
      await tool.execute({ message_id: 'mid.victim' })

      server.enqueue({ ...callbackUpdate(`approve:${APPROVAL_ID}`, `cb-err-${status}`), message: { recipient: { chat_id: '777' }, body: { mid: 'ack.1' } } })
      await waitUntil(
        () => server.stats.edits.some((edit) => /Не удалось подтвердить|Не вышло:/.test(String(edit.text))),
        15_000,
      )
      assert.ok(
        server.stats.edits.some((edit) => String(edit.text).includes('Не удалось подтвердить')),
        `${status}: ошибка владельцу правкой: ${JSON.stringify(server.stats.edits)}`,
      )

      assert.deepEqual(server.stats.deleteCalls.map((call) => call.approval), [null], `${status}: операции без подтверждения нет`)
      assert.equal(server.stats.deleteCalls.length, 1, `${status}: второго delete_message нет`)
      const log = await readFile(path.join(dir, 'bot.log'), 'utf8')
      assert.match(log, /согласование: не подтвердил/)
    })
  }
})

test('пустой callback_id: answer_callback не уходит, один WARN на серию; нормальный id — как раньше', { timeout: 30_000 }, async () => {
  await withPlugin(async ({ server, dir }) => {
    for (const bad of ['', '   ', 12345]) server.enqueue(callbackUpdate('/dismiss', bad))
    await waitUntil(async () => {
      const names = await readdir(path.join(dir, 'journal')).catch(() => [])
      return names.length >= 3
    }, 15_000)
    await sleep(400)

    const log = await readFile(path.join(dir, 'bot.log'), 'utf8')
    const warned = log.split('\n').filter((line) => line.includes('callback: пустой callback_id'))
    assert.equal(warned.length, 1, `один WARN на серию одинаковых: ${JSON.stringify(warned)}`)
    assert.equal(server.stats.answerCallback, 0, 'с пустым/нестроковым id вызова нет')

    server.enqueue(callbackUpdate('/dismiss', 'cb-ok'))
    await waitUntil(() => server.stats.answerCallbacks.length === 1, 10_000)
    assert.deepEqual(server.stats.answerCallbacks[0], { callback_id: 'cb-ok', notification: 'Принято' })
  })
})


test('approve: сообщение с кнопками заменяется итогом, отдельного send нет', { timeout: 30_000 }, async () => {
  await withPlugin(async ({ server, fake }) => {
    server.requireApproval('delete_message', APPROVAL_ID)
    const tool = fake.tools.find((item) => item.name === 'max_delete')
    await tool.execute({ message_id: 'mid.victim' })
    // Кнопочное сообщение бота: fake отдал ему mid `ack.1`.
    assert.equal(server.stats.sentTexts.length, 1)

    server.enqueue({
      ...callbackUpdate(`approve:${APPROVAL_ID}`, 'cb-buttons-1'),
      message: { recipient: { chat_id: '777' }, body: { mid: 'ack.1' } },
    })
    await waitUntil(() => server.stats.edits.some((edit) => String(edit.text).includes('Удалено: delete_message')), 15_000)

    const edit = server.stats.edits.find((item) => String(item.text).includes('Удалено: delete_message'))
    assert.equal(edit.message_id, 'ack.1', 'правится именно кнопочное сообщение')
    assert.equal(edit.attachments, '[]', 'пустой attachments снимает клавиатуру')
    assert.equal(server.stats.sentTexts.length, 1, 'никакого отдельного send с итогом')
    assert.ok(!server.stats.sentTexts.some((text) => String(text).includes('Удалено')))
  })
})

test('deny: сообщение с кнопками заменяется «Отменено», отдельного send нет', { timeout: 30_000 }, async () => {
  await withPlugin(async ({ server, fake }) => {
    server.requireApproval('delete_message', APPROVAL_ID)
    const tool = fake.tools.find((item) => item.name === 'max_delete')
    await tool.execute({ message_id: 'mid.victim' })

    server.enqueue({
      ...callbackUpdate(`deny:${APPROVAL_ID}`, 'cb-buttons-2'),
      message: { recipient: { chat_id: '777' }, body: { mid: 'ack.1' } },
    })
    await waitUntil(() => server.stats.edits.some((edit) => String(edit.text).includes('Отменено: delete_message')), 15_000)

    const edit = server.stats.edits.find((item) => String(item.text).includes('Отменено: delete_message'))
    assert.equal(edit.message_id, 'ack.1')
    assert.equal(edit.attachments, '[]')
    assert.equal(server.stats.sentTexts.length, 1, 'никакого отдельного send')
    assert.deepEqual(server.stats.deleteCalls.map((call) => call.approval), [null], 'операция не выполнялась')
  })
})

test('неизвестный id: кнопочное сообщение заменяется «неактуален», send нет', { timeout: 30_000 }, async () => {
  await withPlugin(async ({ server }) => {
    server.enqueue({
      ...callbackUpdate('approve:00000000-0000-0000-0000-000000000000', 'cb-buttons-3'),
      message: { recipient: { chat_id: '777' }, body: { mid: 'ack.stale' } },
    })
    await waitUntil(() => server.stats.edits.some((edit) => String(edit.text).includes('неактуален')), 15_000)
    const edit = server.stats.edits.find((item) => String(item.text).includes('неактуален'))
    assert.equal(edit.message_id, 'ack.stale')
    assert.equal(edit.attachments, '[]')
    assert.deepEqual(server.stats.sentTexts, [], 'никакого отдельного send')
    assert.deepEqual(server.stats.approvals, [], 'решение в коннектор не уходило')
  })
})

test('edit_message упал: WARN, без нового сообщения и без падения', { timeout: 30_000 }, async () => {
  await withPlugin(async ({ server, dir }) => {
    server.failOp('edit_message', { status: 200, body: { ok: false, error: 'message not found' } })
    server.enqueue({
      ...callbackUpdate('approve:00000000-0000-0000-0000-000000000000', 'cb-buttons-4'),
      message: { recipient: { chat_id: '777' }, body: { mid: 'ack.gone' } },
    })
    await waitUntil(async () => {
      const log = await readFile(path.join(dir, 'bot.log'), 'utf8').catch(() => '')
      return log.includes('кнопки: сообщение не заменил')
    }, 15_000)
    assert.deepEqual(server.stats.sentTexts, [], 'второго сообщения нет')
    const log = await readFile(path.join(dir, 'bot.log'), 'utf8')
    assert.match(log, /WARN кнопки: сообщение не заменил/)
  })
})
