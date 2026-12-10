import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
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

/** Минимальный ctx ядра + счётчики тредов: ровно то, что зовёт плагин. */
function fakeCtx() {
  const logs = []
  const effects = []
  const created = []
  const prompted = new Set()
  const controller = {
    async state({ sessionId }) {
      return { sessionId, cursor: prompted.has(sessionId) ? 2 : 0, running: false }
    },
    async prompt({ sessionId }) { prompted.add(sessionId); return { ok: true, cursor: 2 } },
    async wait() {
      return { output: { records: [{ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'ответ агента' }] } } }] } }
    },
    async events() { return { records: [] } },
    async create(options) {
      created.push(options)
      return { sessionId: `sess-${created.length}` }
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
    systemPrompt: { section: () => () => {} },
    sessionController: controller,
    tools: { register: () => () => {} },
    effect: (fn) => { const cleanup = fn(); effects.push(cleanup); return () => cleanup?.() },
  }
  return {
    ctx,
    logs,
    created,
    cleanup: async () => {
      for (const fn of effects.reverse()) await fn?.()
    },
  }
}

function update(userId, text, mid) {
  return {
    update_type: 'message_created',
    timestamp: 1,
    message: {
      body: { mid, text },
      recipient: { chat_id: '901' },
      sender: { user_id: userId, name: `user-${userId}` },
    },
  }
}

test('owner: админ-команды только владельцу, писать может весь allowlist', { timeout: 40_000 }, async () => {
  const server = await startFakeMax()
  const dir = await mkdtemp(path.join(os.tmpdir(), 'maxbot-owner-'))
  await writeFile(path.join(dir, 'token'), 'test-token\n')
  const fake = fakeCtx()
  try {
    apply(fake.ctx, {
      stateDir: dir,
      tokenFile: path.join(dir, 'token'),
      apiUrl: server.url,
      connection: 'test',
      cwd: dir,
      allowed: '111,222',
      allowlist: '111,222',
      owner: '111',
      pollTimeout: 1,
      mcpUrl: 'http://127.0.0.1:9/mcp',
      mcpTimeoutMs: 1000,
    })

    // Не-владелец: /rethread отвергается до создания треда.
    server.enqueue(update('222', '/rethread', 'mid.owner.1'))
    await waitUntil(() => server.stats.sentTexts.some(text => text.includes('владельцу')))
    assert.equal(fake.created.length, 0, 'чужая админ-команда не создаёт тред')

    // Тот же пользователь пишет обычный текст — это разрешено allowlist'ом.
    server.enqueue(update('222', 'привет', 'mid.owner.2'))
    await waitUntil(() => server.stats.edits.some(edit => String(edit.text).includes('ответ агента')))
    assert.equal(fake.created.length, 1, 'обычное сообщение создало тред')

    // Владелец: /rethread сбрасывает карту; тред создаётся следующим сообщением.
    server.enqueue(update('111', '/rethread', 'mid.owner.3'))
    await waitUntil(() => server.stats.sentTexts.some(text => text.includes('Новый тред')))
    assert.equal(fake.created.length, 1, 'сам /rethread тред не создаёт')
    server.enqueue(update('111', 'после сброса', 'mid.owner.4'))
    await waitUntil(() => fake.created.length >= 2)
    assert.equal(fake.created.length, 2, 'следующий ход создал новый тред')
  } finally {
    await fake.cleanup()
    await sleep(400)
    await server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('allowlist: заменяет legacy allowed; посторонний не проходит', { timeout: 40_000 }, async () => {
  const server = await startFakeMax()
  const dir = await mkdtemp(path.join(os.tmpdir(), 'maxbot-allow-'))
  await writeFile(path.join(dir, 'token'), 'test-token\n')
  const fake = fakeCtx()
  try {
    apply(fake.ctx, {
      stateDir: dir,
      tokenFile: path.join(dir, 'token'),
      apiUrl: server.url,
      connection: 'test',
      cwd: dir,
      allowed: '123456789',
      allowlist: '333',
      owner: '333',
      pollTimeout: 1,
      mcpUrl: 'http://127.0.0.1:9/mcp',
      mcpTimeoutMs: 1000,
    })

    server.enqueue(update('123456789', 'привет', 'mid.allow.1'))
    await waitUntil(() => server.stats.sentTexts.some(text => text.includes('не авторизован')))
    assert.equal(fake.created.length, 0, 'legacy allowed больше не пускает')

    server.enqueue(update('333', 'привет', 'mid.allow.2'))
    await waitUntil(() => server.stats.edits.some(edit => String(edit.text).includes('ответ агента')))
    assert.equal(fake.created.length, 1, 'новый allowlist пускает')
  } finally {
    await fake.cleanup()
    await sleep(400)
    await server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('webServer: нет сервиса или register кидает — apply не падает', { timeout: 20_000 }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'maxbot-webfault-'))
  await writeFile(path.join(dir, 'token'), 'test-token\n')
  const config = {
    stateDir: dir,
    tokenFile: path.join(dir, 'token'),
    apiUrl: 'http://127.0.0.1:9',
    connection: 'test',
    cwd: dir,
    allowed: '123456789',
    pollTimeout: 1,
    mcpUrl: 'http://127.0.0.1:9/mcp',
    mcpTimeoutMs: 500,
  }
  const fake = fakeCtx()
  try {
    fake.ctx.get = () => ({ register() { throw new Error('host fault: route') } })
    assert.doesNotThrow(() => apply(fake.ctx, config), 'register с фаултом не роняет apply')
    await fake.cleanup()
    await sleep(300)

    const absent = fakeCtx()
    absent.ctx.get = () => undefined
    assert.doesNotThrow(() => apply(absent.ctx, config), 'без webServer apply работает как раньше')
    await absent.cleanup()
  } finally {
    await fake.cleanup()
    await sleep(300)
    await rm(dir, { recursive: true, force: true })
  }
})
