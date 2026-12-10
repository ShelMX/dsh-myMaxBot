import test from 'node:test'
import assert from 'node:assert/strict'

import { AUTH_RETRY_MS, MCP_ORIGIN, createMcpTransport } from '../lib/mcp.mjs'

function response(status, payload) {
  return { ok: status >= 200 && status < 300, status, json: async () => payload }
}

test('mcp: tools/list и tools/call несут x-conn-token и x-conn-origin', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body)
    calls.push({ url, init, body })
    if (body.method === 'tools/list') return response(200, { jsonrpc: '2.0', id: body.id, result: { tools: [] } })
    if (body.method === 'tools/call') {
      return response(200, {
        jsonrpc: '2.0',
        id: body.id,
        result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, mid: 'm1' }) }] },
      })
    }
    return response(400, {})
  }
  const transport = createMcpTransport({
    url: 'http://127.0.0.1:8090/mcp',
    tokenFile: '/token',
    timeoutMs: 1000,
    fetchImpl,
    readFileImpl: async () => 'conn-token\n',
  })
  assert.equal(await transport.ready(), true)
  const result = await transport.call('max.edit_message', { message_id: 'm1' }, { timeoutMs: 1000 })
  assert.deepEqual(result, { ok: true, mid: 'm1' })
  assert.equal(calls.length, 2)
  for (const call of calls) {
    assert.equal(call.init.headers['x-conn-token'], 'conn-token')
    assert.equal(call.init.headers['x-conn-origin'], MCP_ORIGIN)
    assert.equal(call.init.headers['x-conn-origin'], 'max')
    assert.equal(call.url, 'http://127.0.0.1:8090/mcp')
  }
  assert.equal(calls[1].body.method, 'tools/call')
  assert.equal(calls[1].body.params.name, 'max.edit_message')
})

test('mcp: нет токена — MCP недоступен, один WARN, один mcp-no-token', async () => {
  const warns = []
  let reads = 0
  let fetches = 0
  const transport = createMcpTransport({
    url: 'http://mcp',
    tokenFile: '/missing',
    fetchImpl: async () => { fetches += 1; return response(200, {}) },
    readFileImpl: async () => { reads += 1; throw new Error('ENOENT') },
    logger: { warn: (line) => warns.push(line) },
  })
  assert.equal(await transport.ready(), false)
  assert.equal(transport.reason, 'token')
  assert.equal(await transport.ready(), false)
  await assert.rejects(
    () => transport.call('max.edit_message', {}),
    (error) => error.code === 'mcp-no-token',
  )
  assert.equal(fetches, 0, 'без токена запрос к MCP не уходит')
  assert.equal(reads, 3, 'токен читается на каждый запрос, не кэшируется')
  assert.equal(warns.length, 1, 'один WARN на серию')
  assert.match(warns[0], /нет токена/)
})

test('mcp: 401 — один WARN на серию и пауза перед повторной пробой', async () => {
  const warns = []
  let fetches = 0
  let now = 1_000_000
  let expected = 'good'
  const fetchImpl = async (url, init) => {
    fetches += 1
    return init.headers['x-conn-token'] === expected
      ? response(200, { jsonrpc: '2.0', id: 1, result: { tools: [] } })
      : response(401, { error: 'нужен x-conn-token' })
  }
  const transport = createMcpTransport({
    url: 'http://mcp',
    tokenFile: '/token',
    fetchImpl,
    readFileImpl: async () => 'wrong',
    logger: { warn: (line) => warns.push(line) },
    now: () => now,
  })
  assert.equal(await transport.ready(), false)
  assert.equal(transport.reason, 'auth')
  assert.equal(transport.authStatus, 401)
  assert.equal(warns.length, 1)
  assert.match(warns[0], /токен не принят.*401/)
  // В паузе повторной пробы нет: ни запроса, ни второго WARN.
  assert.equal(await transport.ready(), false)
  assert.equal(fetches, 1)
  assert.equal(warns.length, 1)
  // Токен исправлен; после паузы MCP снова жив без перезапуска.
  expected = 'wrong'
  now += AUTH_RETRY_MS + 1
  assert.equal(await transport.ready(), true)
  assert.equal(fetches, 2)
  assert.equal(transport.reason, 'ok')
})

test('mcp: 401 на tools/call — mcp-auth, причина auth и один WARN', async () => {
  const warns = []
  let phase = 'list'
  const fetchImpl = async () => {
    if (phase === 'list') return response(200, { jsonrpc: '2.0', id: 1, result: { tools: [] } })
    return response(403, { error: 'forbidden' })
  }
  const transport = createMcpTransport({
    url: 'http://mcp',
    tokenFile: '/token',
    fetchImpl,
    readFileImpl: async () => 'token',
    logger: { warn: (line) => warns.push(line) },
  })
  assert.equal(await transport.ready(), true)
  phase = 'call'
  await assert.rejects(
    () => transport.call('max.edit_message', {}),
    (error) => error.code === 'mcp-auth' && error.status === 403,
  )
  assert.equal(transport.reason, 'auth')
  assert.equal(warns.length, 1)
  assert.match(warns[0], /403/)
})
