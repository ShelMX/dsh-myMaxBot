import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { apply } from '../index.js'
import { startFakeMax } from './fake-max.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function fakeCtx(entry, webServer, editor) {
  const effects = []
  let seq = 0
  const prompted = new Map()
  const creates = []
  const titles = new Map()
  const controller = {
    async state({ sessionId }) { return { sessionId, cursor: prompted.get(sessionId) ?? 0, running: false } },
    async prompt({ sessionId }) { prompted.set(sessionId, (prompted.get(sessionId) ?? 0) + 2); return { ok: true, cursor: prompted.get(sessionId) } },
    async wait() { return { output: { records: [] } } },
    async events() { return { records: [] } },
    async create() { seq += 1; const sessionId = `sess-${seq}`; creates.push({ sessionId }); return { sessionId } },
    async rename({ sessionId, title }) { titles.set(sessionId, title); return { title, seq: 1 } },
    async selectModel() { return { selected: {} } },
    async cancel() {},
    async modelCatalog() { return { providers: [] } },
  }
  const ctx = {
    logger: { info() {}, warn() {} },
    on() {},
    get(name) {
      if (name === 'webServer') return webServer
      if (name === 'configEditor') return editor
      return undefined
    },
    fiber: { entry },
    systemPrompt: { section: () => () => {} },
    sessionController: controller,
    tools: { register: () => () => {} },
    effect: (fn) => { const cleanup = fn(); effects.push(cleanup); return () => cleanup?.() },
  }
  return { ctx, creates, titles, cleanup: async () => { for (const fn of effects.reverse()) await fn?.() } }
}

async function boot({ withJournal }) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'maxbot-save-'))
  const stateDir = path.join(root, 'maxbot')
  await mkdir(stateDir, { recursive: true })
  await writeFile(path.join(stateDir, 'token'), 'test-token\n')
  if (withJournal) {
    await mkdir(path.join(stateDir, 'journal'), { recursive: true })
    await writeFile(path.join(stateDir, 'journal', 'mid.rejected.json'), JSON.stringify({
      v: 1,
      mid: 'mid.rejected',
      stage: 'failed',
      attempts: 1,
      at: 10,
      update: {
        update_type: 'message_created',
        message: {
          body: { mid: 'mid.rejected', text: 'привет' },
          recipient: { chat_id: '777' },
          sender: { user_id: '62367524', name: 'Елизавета Лаевская', is_bot: false },
        },
      },
    }))
  }
  // Реестр воркспейсов лежит рядом со stateDir: так его читает плагин.
  await mkdir(path.join(root, 'storages'), { recursive: true })
  await writeFile(path.join(root, 'storages', 'workspace.json'), JSON.stringify({
    tables: { workspaces: { 'ws-1': { path: root, title: 'Проект' } } },
  }))

  const entry = {
    options: { id: 'max-bot', name: 'dsh-myMaxBot', config: { connection: 'LuckAI', cwd: root, allowed: '123456789', pollTimeout: 1 } },
    fiber: { state: 2 },
  }
  const editor = {
    entries: () => [entry],
    async edit(target, change) {
      target.options.config = change(structuredClone(target.options.config), {})
    },
  }
  const origin = 'http://127.0.0.1:45678'
  let handler = null
  const webServer = {
    register(route) { handler = route.handler; return () => { handler = null } },
    getOrigin: () => origin,
  }
  const server = await startFakeMax()
  const fake = fakeCtx(entry, webServer, editor)
  apply(fake.ctx, {
    ...entry.options.config,
    stateDir,
    tokenFile: path.join(stateDir, 'token'),
    apiUrl: server.url,
    mcpUrl: 'http://127.0.0.1:9/mcp',
    mcpTimeoutMs: 1000,
    transport: 'direct',
  })
  const call = async (method, pathname, body) => {
    const res = { status: 0, body: null }
    await handler({
      method,
      url: `/plugin/maxbot/api${pathname}`,
      headers: { host: '127.0.0.1:45678', origin, 'content-type': 'application/json' },
      body: body === undefined ? '' : JSON.stringify(body),
    }, {
      writeHead(status) { res.status = status },
      end(text) { res.body = JSON.parse(text) },
    })
    return res
  }
  return {
    root, stateDir, entry, fake, server, call,
    cleanup: async () => {
      await fake.cleanup()
      await sleep(300)
      await server.close()
      await rm(root, { recursive: true, force: true })
    },
  }
}

test('сохранение allowlist с chatId из журнала создаёт и называет тред', { timeout: 30_000 }, async () => {
  const scenario = await boot({ withJournal: true })
  try {
    const response = await scenario.call('PUT', '/settings', { allowlist: '123456789,62367524' })
    assert.equal(response.status, 200, JSON.stringify(response.body))
    assert.equal(response.body.threadsCreated.length, 1)
    assert.deepEqual(response.body.threadsCreated[0], {
      userId: '62367524',
      chatId: '777',
      sessionId: scenario.fake.creates[0].sessionId,
    })
    assert.equal(response.body.threadsPending, 0)
    assert.equal(scenario.fake.titles.get(scenario.fake.creates[0].sessionId), '(MAX) LuckAI - Елизавета Лаевская')
    assert.equal(scenario.entry.options.config.allowlist, '123456789,62367524')
  } finally {
    await scenario.cleanup()
  }
})

test('без журнала threadsCreated пуст, тред появится при первом сообщении', { timeout: 30_000 }, async () => {
  const scenario = await boot({ withJournal: false })
  try {
    const response = await scenario.call('PUT', '/settings', { allowlist: '123456789,999' })
    assert.equal(response.status, 200, JSON.stringify(response.body))
    assert.deepEqual(response.body.threadsCreated, [])
    assert.equal(response.body.threadsPending, 1)
    assert.equal(scenario.fake.creates.length, 0)
  } finally {
    await scenario.cleanup()
  }
})

test('GET /workspaces отдаёт id/title/path реестра', { timeout: 30_000 }, async () => {
  const scenario = await boot({ withJournal: false })
  try {
    const response = await scenario.call('GET', '/workspaces')
    assert.equal(response.status, 200)
    assert.deepEqual(response.body.workspaces.map((row) => row.title), ['Проект'])
    assert.equal(response.body.workspaces[0].id, 'ws-1')
  } finally {
    await scenario.cleanup()
  }
})
