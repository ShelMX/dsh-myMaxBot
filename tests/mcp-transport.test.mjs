import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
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

/** MCP-сервер коннектора: токен обязателен, tools/list и tools/call отвечают. */
async function startFakeMcp({ expectedToken = 'conn-token' } = {}) {
  const stats = { requests: 0, lists: 0, calls: 0, callArgs: [], headers: [], tokens: [], authFailures: 0 }
  const server = http.createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
    const token = String(request.headers['x-conn-token'] ?? '')
    stats.requests += 1
    stats.tokens.push(token)
    stats.headers.push({ ...request.headers })
    if (token !== expectedToken) {
      stats.authFailures += 1
      const payload = JSON.stringify({ error: 'нужен x-conn-token' })
      response.writeHead(401, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) })
      response.end(payload)
      return
    }
    let payload
    if (body.method === 'tools/list') {
      stats.lists += 1
      payload = JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [] } })
    } else {
      stats.calls += 1
      stats.callArgs.push(body.params?.arguments ?? {})
      payload = JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] },
      })
    }
    response.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) })
    response.end(payload)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${server.address().port}/mcp`, stats, close: () => new Promise((resolve) => server.close(resolve)) }
}

function fakeCtx() {
  const logs = []
  const effects = []
  const prompted = new Set()
  const controller = {
    async state({ sessionId }) { return { sessionId, cursor: prompted.has(sessionId) ? 2 : 0, running: false } },
    async prompt({ sessionId }) { prompted.add(sessionId); return { ok: true, cursor: 2 } },
    async wait() {
      return { output: { records: [{ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'ответ агента' }] } } }] } }
    },
    async events() { return { records: [] } },
    async create() { return { sessionId: 'sess-1' } },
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
    cleanup: async () => { for (const fn of effects.reverse()) await fn?.() },
  }
}

function update(mid) {
  return {
    update_type: 'message_created',
    timestamp: 1,
    message: {
      body: { mid, text: 'привет' },
      recipient: { chat_id: '950' },
      sender: { user_id: '123456789', name: 'Владелец' },
    },
  }
}

async function runScenario({ token, transport, expectedToken }) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'maxbot-mcp-'))
  const tokenFile = path.join(dir, 'token')
  await writeFile(tokenFile, `${token}\n`)
  const max = await startFakeMax()
  const mcp = await startFakeMcp({ expectedToken })
  const fake = fakeCtx()
  try {
    max.enqueue(update(`mid.mcp.${transport}`))
    apply(fake.ctx, {
      stateDir: dir,
      tokenFile,
      apiUrl: max.url,
      mcpUrl: mcp.url,
      connection: 'test',
      cwd: dir,
      allowed: '123456789',
      pollTimeout: 1,
      transport,
      mcpTimeoutMs: 1000,
    })
    return { dir, max, mcp, fake }
  } catch (error) {
    await fake.cleanup()
    await mcp.close()
    await max.close()
    await rm(dir, { recursive: true, force: true })
    throw error
  }
}

async function teardown({ dir, max, mcp, fake }) {
  await fake.cleanup()
  await sleep(400)
  await mcp.close()
  await max.close()
  await rm(dir, { recursive: true, force: true })
}

test('mcp + верный токен: tools/call идёт в MCP, conn-api edit не зовётся', { timeout: 40_000 }, async () => {
  const scenario = await runScenario({ token: 'conn-token', transport: 'mcp', expectedToken: 'conn-token' })
  try {
    await waitUntil(() => scenario.mcp.stats.callArgs.some((args) => String(args.text ?? '').includes('ответ агента')))
    assert.ok(scenario.mcp.stats.lists >= 1)
    assert.equal(scenario.max.stats.edits.length, 0, 'ни одной правки через conn-api')
    assert.ok(scenario.mcp.stats.headers.every((headers) => headers['x-conn-token'] === 'conn-token'))
    assert.ok(scenario.mcp.stats.headers.every((headers) => headers['x-conn-origin'] === 'max'))
    assert.ok(
      !scenario.max.stats.invocations.some((call) => call.op === 'edit_message'),
      'при живом MCP правка не уходит в conn-api',
    )
  } finally {
    await teardown(scenario)
  }
})

test('auto + неверный токен: 401 → один WARN, правка уходит в direct', { timeout: 40_000 }, async () => {
  const scenario = await runScenario({ token: 'wrong', transport: 'auto', expectedToken: 'conn-token' })
  try {
    await waitUntil(() => scenario.max.stats.edits.some((edit) => String(edit.text).includes('ответ агента')))
    assert.ok(scenario.mcp.stats.authFailures >= 1)
    assert.ok(scenario.max.stats.invocations.some((call) => call.op === 'edit_message'), 'fallback в direct')
    const log = await readFile(path.join(scenario.dir, 'bot.log'), 'utf8')
    assert.equal((log.match(/mcp: токен не принят/g) ?? []).length, 1, 'один WARN на серию')
  } finally {
    await teardown(scenario)
  }
})

test('mcp + неверный токен: 401 не уходит молча в direct, WARN один', { timeout: 40_000 }, async () => {
  const scenario = await runScenario({ token: 'wrong', transport: 'mcp', expectedToken: 'conn-token' })
  try {
    // Ответ всё же доезжает отдельным сообщением после неудачной правки квитанции.
    await waitUntil(() => scenario.max.stats.sentTexts.some((text) => text.includes('ответ агента')))
    assert.ok(scenario.mcp.stats.authFailures >= 1)
    assert.ok(
      !scenario.max.stats.invocations.some((call) => call.op === 'edit_message'),
      'transport=mcp не откатывается в direct',
    )
    const log = await readFile(path.join(scenario.dir, 'bot.log'), 'utf8')
    assert.equal((log.match(/mcp: токен не принят/g) ?? []).length, 1)
  } finally {
    await teardown(scenario)
  }
})
