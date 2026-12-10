import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { apply } from '../index.js'
import { startFakeMax } from './fake-max.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitUntil(check, timeoutMs = 20_000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await check()) return
    await sleep(25)
  }
  throw new Error('waitUntil: не дождались')
}

/** Минимальный ctx с отдельными сессиями: создание, prompt, rename. */
function fakeCtx() {
  const logs = []
  const effects = []
  const creates = []
  const prompts = []
  const titles = new Map()
  const prompted = new Map()
  let seq = 0
  const controller = {
    async state({ sessionId }) {
      return { sessionId, cursor: prompted.get(sessionId) ?? 0, running: false }
    },
    async prompt({ sessionId }) {
      prompts.push(sessionId)
      const cursor = (prompted.get(sessionId) ?? 0) + 2
      prompted.set(sessionId, cursor)
      return { ok: true, cursor }
    },
    async wait() {
      return { output: { records: [{ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'ответ агента' }] } } }] } }
    },
    async events() { return { records: [] } },
    async create(options) {
      seq += 1
      const sessionId = `sess-${seq}`
      creates.push({ sessionId, options })
      return { sessionId }
    },
    async rename({ sessionId, title }) {
      titles.set(sessionId, title)
      return { title, seq: 1 }
    },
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
    creates,
    prompts,
    titles,
    cleanup: async () => { for (const fn of effects.reverse()) await fn?.() },
  }
}

function update({ chatId, userId, name, text, mid }) {
  return {
    update_type: 'message_created',
    timestamp: Math.floor(Date.now() / 1000),
    message: {
      body: { mid, text },
      recipient: { chat_id: chatId },
      sender: { user_id: userId, name, first_name: name, is_bot: false },
    },
  }
}

async function boot({ state = {}, config = {} } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'maxbot-route-'))
  await writeFile(path.join(dir, 'token'), 'test-token\n')
  if (Object.keys(state).length) await writeFile(path.join(dir, 'state.json'), JSON.stringify(state))
  const server = await startFakeMax()
  const fake = fakeCtx()
  apply(fake.ctx, {
    stateDir: dir,
    tokenFile: path.join(dir, 'token'),
    apiUrl: server.url,
    connection: 'LuckAI',
    cwd: dir,
    allowed: '123456789,62367524',
    pollTimeout: 1,
    transport: 'direct',
    mcpUrl: 'http://127.0.0.1:9/mcp',
    mcpTimeoutMs: 1000,
    ...config,
  })
  return { dir, server, fake }
}

async function waitAnswered(dir, mid) {
  await waitUntil(async () => {
    try {
      const record = JSON.parse(await readFile(path.join(dir, 'journal', `${mid}.json`), 'utf8'))
      return record.stage === 'answered' || record.stage === 'failed'
    } catch { return false }
  })
}

async function teardown(ctx) {
  await ctx.fake.cleanup()
  await sleep(2500)
  await ctx.server.close()
  await rm(ctx.dir, { recursive: true, force: true })
}

test('два пользователя — две сессии, сообщения и маски не пересекаются', { timeout: 40_000 }, async () => {
  const scenario = await boot()
  try {
    scenario.server.enqueue(update({ chatId: '111', userId: '123456789', name: 'Владелец', text: 'раз', mid: 'm.1' }))
    await waitUntil(() => scenario.fake.prompts.length >= 1)
    await waitUntil(() => scenario.server.stats.edits.some((edit) => String(edit.text).includes('ответ агента')))
    scenario.server.enqueue(update({ chatId: '222', userId: '62367524', name: 'Елизавета Лаевская', text: 'два', mid: 'm.2' }))
    await waitUntil(() => scenario.fake.prompts.length >= 2)
    await waitAnswered(scenario.dir, 'm.1')
    await waitAnswered(scenario.dir, 'm.2')

    assert.equal(scenario.fake.creates.length, 2, 'на каждый чат своя сессия')
    assert.notEqual(scenario.fake.prompts[0], scenario.fake.prompts[1])
    assert.equal(scenario.fake.titles.get('sess-1'), '(MAX) LuckAI - Владелец')
    assert.equal(scenario.fake.titles.get('sess-2'), '(MAX) LuckAI - Елизавета Лаевская')

    const state = JSON.parse(await readFile(path.join(scenario.dir, 'state.json'), 'utf8'))
    assert.deepEqual(state.chats, { 111: 'sess-1', 222: 'sess-2' })

    // Тот же пользователь повторно — тот же тред, без третьего создания.
    scenario.server.enqueue(update({ chatId: '111', userId: '123456789', name: 'Владелец', text: 'три', mid: 'm.3' }))
    await waitUntil(() => scenario.fake.prompts.length >= 3)
    assert.equal(scenario.fake.creates.length, 2)
    assert.equal(scenario.fake.prompts[2], 'sess-1')
    await waitAnswered(scenario.dir, 'm.3')
  } finally {
    await teardown(scenario)
  }
})

test('миграция: старый state.sessionId остаётся тредом своего чата', { timeout: 40_000 }, async () => {
  const scenario = await boot({
    state: { marker: 0, sessionId: 'old-sess', chatId: '111', bound: { 'old-sess': { chat_id: '111' } } },
  })
  try {
    scenario.server.enqueue(update({ chatId: '111', userId: '123456789', name: 'Владелец', text: 'привет', mid: 'm.old' }))
    await waitUntil(() => scenario.fake.prompts.length >= 1)
    assert.equal(scenario.fake.creates.length, 0, 'старый тред переиспользован')
    assert.equal(scenario.fake.prompts[0], 'old-sess')
    await waitUntil(async () => {
      try {
        const state = JSON.parse(await readFile(path.join(scenario.dir, 'state.json'), 'utf8'))
        return state.chats?.['111'] === 'old-sess' && state.chatsInitialized === true
      } catch { return false }
    })
    await waitAnswered(scenario.dir, 'm.old')
  } finally {
    await teardown(scenario)
  }
})

test('/rethread сбрасывает только свой чат; следующий ход создаёт новый тред', { timeout: 40_000 }, async () => {
  const scenario = await boot()
  try {
    scenario.server.enqueue(update({ chatId: '111', userId: '123456789', name: 'Владелец', text: 'раз', mid: 'm.a' }))
    await waitUntil(() => scenario.fake.prompts.length >= 1)
    scenario.server.enqueue(update({ chatId: '222', userId: '62367524', name: 'Елизавета', text: 'два', mid: 'm.b' }))
    await waitUntil(() => scenario.fake.prompts.length >= 2)

    scenario.server.enqueue(update({ chatId: '111', userId: '123456789', name: 'Владелец', text: '/rethread', mid: 'm.re' }))
    await waitUntil(() => scenario.server.stats.sentTexts.some((text) => text.includes('следующим сообщением')))
    let state = JSON.parse(await readFile(path.join(scenario.dir, 'state.json'), 'utf8'))
    assert.equal(state.chats['111'], undefined, 'свой тред сброшен')
    assert.equal(state.chats['222'], 'sess-2', 'чужой тред не тронут')
    assert.equal(scenario.fake.creates.length, 2)

    scenario.server.enqueue(update({ chatId: '111', userId: '123456789', name: 'Владелец', text: 'снова', mid: 'm.c' }))
    await waitUntil(() => scenario.fake.creates.length >= 3)
    assert.equal(scenario.fake.prompts.at(-1), 'sess-3', 'новый ход создал новый тред')
    state = JSON.parse(await readFile(path.join(scenario.dir, 'state.json'), 'utf8'))
    assert.equal(state.chats['111'], 'sess-3')
    assert.equal(state.chats['222'], 'sess-2')
    assert.equal(scenario.fake.titles.get('sess-3'), '(MAX) LuckAI - Владелец')
    for (const mid of ['m.a', 'm.b', 'm.re', 'm.c']) await waitAnswered(scenario.dir, mid)
  } finally {
    await teardown(scenario)
  }
})

test('посторонний: отказ, тред не создаётся', { timeout: 40_000 }, async () => {
  const scenario = await boot({ config: { allowed: '123456789' } })
  try {
    scenario.server.enqueue(update({ chatId: '999', userId: '777', name: 'Чужой', text: 'привет', mid: 'm.deny' }))
    await waitUntil(() => scenario.server.stats.sentTexts.some((text) => text.includes('не авторизован')))
    await sleep(300)
    assert.equal(scenario.fake.creates.length, 0)
    assert.deepEqual(scenario.fake.prompts, [])
    const state = JSON.parse(await readFile(path.join(scenario.dir, 'state.json'), 'utf8'))
    assert.deepEqual(state.chats ?? {}, {})
    await waitAnswered(scenario.dir, 'm.deny')
  } finally {
    await teardown(scenario)
  }
})

test('неизвестный плейсхолдер не ломает имя', { timeout: 40_000 }, async () => {
  const scenario = await boot({ config: { threadMask: 'X {nope} {user}' } })
  try {
    scenario.server.enqueue(update({ chatId: '111', userId: '123456789', name: 'Владелец', text: 'привет', mid: 'm.mask' }))
    await waitUntil(() => scenario.fake.creates.length >= 1)
    assert.equal(scenario.fake.titles.get('sess-1'), 'X {nope} Владелец')
    await waitAnswered(scenario.dir, 'm.mask')
  } finally {
    await teardown(scenario)
  }
})

