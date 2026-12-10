import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { apply } from '../index.js'
import { contextOverflowInfo, isContextOverflow } from '../lib/config.mjs'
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

const OVERFLOW = '400 {"code":400,"message":"request (472879 tokens) exceeds the available context size (262144 tokens)",' +
  '"type":"exceed_context_size_error","n_prompt_tokens":472879,"n_ctx":262144}'

test('overflow: распознаётся в message/payload/body, не путается с сетью', () => {
  assert.equal(isContextOverflow(new Error(OVERFLOW)), true)
  const viaPayload = Object.assign(new Error('prompt failed'), {
    payload: { code: 400, type: 'exceed_context_size_error', n_prompt_tokens: 472879, n_ctx: 262144 },
  })
  assert.equal(isContextOverflow(viaPayload), true)
  const viaBody = Object.assign(new Error('gateway'), {
    body: JSON.stringify({ error: 'request exceeds the available context size (262144 tokens)' }),
  })
  assert.equal(isContextOverflow(viaBody), true)
  assert.equal(isContextOverflow(new Error('conn-api 500: server error')), false)
  assert.equal(isContextOverflow(new Error('timeout after 15000 ms')), false)
  assert.equal(isContextOverflow(null), false)
  assert.deepEqual(contextOverflowInfo(new Error(OVERFLOW)), { tokens: 472879, window: 262144 })
  assert.deepEqual(contextOverflowInfo(viaPayload), { tokens: 472879, window: 262144 })
  assert.deepEqual(contextOverflowInfo(new Error(OVERFLOW)).tokens, 472879)
})

function fakeCtx() {
  const logs = []
  const effects = []
  const creates = []
  const prompts = []
  const titles = new Map()
  const cursors = new Map()
  let seq = 0
  const fail = { mode: '', failPrompts: 0 }
  const controller = {
    async state({ sessionId }) { return { sessionId, cursor: cursors.get(sessionId) ?? 0, running: false } },
    async prompt({ sessionId }) {
      prompts.push(sessionId)
      const shouldFail = fail.failPrompts === -1 || fail.failPrompts > 0
      if (shouldFail) {
        if (fail.failPrompts > 0) fail.failPrompts -= 1
        if (fail.mode === 'overflow') throw new Error(OVERFLOW)
        if (fail.mode === 'error') throw new Error('conn-api 500: server error')
      }
      const cursor = (cursors.get(sessionId) ?? 0) + 2
      cursors.set(sessionId, cursor)
      return { ok: true, cursor }
    },
    async wait() {
      return { output: { records: [{ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'ответ агента' }] } } }] } }
    },
    async events() { return { records: [] } },
    async create() { seq += 1; const sessionId = `sess-${seq}`; creates.push({ sessionId }); return { sessionId } },
    async rename({ sessionId, title }) { titles.set(sessionId, title); return { title, seq: 1 } },
    async selectModel() { return { selected: {} } },
    async cancel() {},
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
    ctx, logs, creates, prompts, titles, fail,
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
      sender: { user_id: userId, name, is_bot: false },
    },
  }
}

async function boot() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'maxbot-overflow-'))
  await writeFile(path.join(dir, 'token'), 'test-token\n')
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
  })
  return { dir, server, fake }
}

async function teardown(ctx) {
  await ctx.fake.cleanup()
  await sleep(400)
  await ctx.server.close()
  await rm(ctx.dir, { recursive: true, force: true })
}

test('переполнение: новый тред, переотправка, уведомление, старый bound цел', { timeout: 40_000 }, async () => {
  const scenario = await boot()
  try {
    scenario.fake.fail.mode = 'overflow'
    scenario.fake.fail.failPrompts = 1 // упадёт только первый ход
    scenario.server.enqueue(update({ chatId: '111', userId: '123456789', name: 'Владелец', text: 'длинный вопрос', mid: 'm.ov' }))
    await waitUntil(() => scenario.server.stats.edits.some((edit) => String(edit.text).includes('ответ агента')))
    assert.equal(scenario.fake.creates.length, 2, 'старый + новый тред')
    assert.deepEqual(scenario.fake.prompts, ['sess-1', 'sess-2'])
    assert.ok(scenario.server.stats.sentTexts.some((text) => text.includes('Тред переполнен (472879 токенов при окне 262144)')))
    const state = JSON.parse(await readFile(path.join(scenario.dir, 'state.json'), 'utf8'))
    assert.equal(state.chats['111'], 'sess-2')
    assert.ok(state.bound['sess-1'], 'старый тред остался в state')
    assert.ok(state.bound['sess-2'], 'новый тред привязан')
  } finally {
    await teardown(scenario)
  }
})

test('повторное переполнение: ровно одна попытка, дальше обычная ошибка', { timeout: 40_000 }, async () => {
  const scenario = await boot()
  try {
    scenario.fake.fail.mode = 'overflow'
    scenario.fake.fail.failPrompts = -1 // падают все
    scenario.server.enqueue(update({ chatId: '111', userId: '123456789', name: 'Владелец', text: 'ещё', mid: 'm.ov2' }))
    await waitUntil(() => scenario.server.stats.sentTexts.some((text) => text.includes('Агент недоступен')))
    assert.equal(scenario.fake.creates.length, 2, 'второй тред не создаётся')
    assert.equal(scenario.fake.prompts.length, 2, 'ровно две попытки: старый и новый')
    assert.equal(
      scenario.server.stats.sentTexts.filter((text) => text.includes('Тред переполнен')).length,
      1,
      'уведомление одно',
    )
    const state = JSON.parse(await readFile(path.join(scenario.dir, 'state.json'), 'utf8'))
    assert.equal(state.chats['111'], 'sess-2')
  } finally {
    await teardown(scenario)
  }
})

test('обычная ошибка 500/сеть: тред тот же, без перехода', { timeout: 40_000 }, async () => {
  const scenario = await boot()
  try {
    scenario.fake.fail.mode = 'error'
    scenario.fake.fail.failPrompts = 1
    scenario.server.enqueue(update({ chatId: '111', userId: '123456789', name: 'Владелец', text: 'вопрос', mid: 'm.err' }))
    await waitUntil(() => scenario.server.stats.sentTexts.some((text) => text.includes('Агент недоступен')))
    assert.equal(scenario.fake.creates.length, 1)
    assert.equal(scenario.fake.prompts.length, 1)
    assert.ok(!scenario.server.stats.sentTexts.some((text) => text.includes('Тред переполнен')))
    const state = JSON.parse(await readFile(path.join(scenario.dir, 'state.json'), 'utf8'))
    assert.equal(state.chats['111'], 'sess-1')
  } finally {
    await teardown(scenario)
  }
})

test('переполнение одного пользователя не трогает chats другого', { timeout: 40_000 }, async () => {
  const scenario = await boot()
  try {
    scenario.server.enqueue(update({ chatId: '222', userId: '62367524', name: 'Елизавета', text: 'привет', mid: 'm.other' }))
    await waitUntil(() => scenario.fake.prompts.length >= 1)
    scenario.fake.fail.mode = 'overflow'
    scenario.fake.fail.failPrompts = 1
    scenario.server.enqueue(update({ chatId: '111', userId: '123456789', name: 'Владелец', text: 'длинный', mid: 'm.ov3' }))
    await waitUntil(() => scenario.fake.creates.length >= 3)
    await waitUntil(() => scenario.server.stats.edits.filter((edit) => String(edit.text).includes('ответ агента')).length >= 2)
    const state = JSON.parse(await readFile(path.join(scenario.dir, 'state.json'), 'utf8'))
    assert.equal(state.chats['222'], 'sess-1', 'чужой чат не тронут')
    assert.equal(state.chats['111'], 'sess-3')
    assert.equal(scenario.fake.creates.length, 3)
  } finally {
    await teardown(scenario)
  }
})
