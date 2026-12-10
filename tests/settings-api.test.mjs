import test from 'node:test'
import assert from 'node:assert/strict'

import { settingsOf } from '../lib/config.mjs'
import { API_PATH, createSettingsApi, toHttpHandler } from '../lib/settings-api.mjs'

const ORIGIN = 'http://127.0.0.1:50098'
const TOKEN = 'secret-conn-token'

function fakeEntry(raw) {
  return { options: { id: 'max-bot', name: 'dsh-myMaxBot', config: { ...raw } }, fiber: { state: 2 } }
}

function makeApi({
  raw = {},
  editor = null,
  entry = fakeEntry(raw),
  fetchImpl = async () => ({ ok: true, json: async () => ({ ok: true, connections: [] }) }),
  now = () => Date.now(),
  readTokenFile = async () => TOKEN,
  tokenConfigured = () => true,
  isDirectory = () => true,
  version = '0.13.12',
} = {}) {
  let current = { ...raw }
  let edits = []
  const effectiveEditor = editor ?? {
    entries: () => (entry ? [entry] : []),
    edit: async (target, change) => {
      const next = change(structuredClone(current), {})
      edits.push(next)
      current = next
      target.options.config = next
    },
  }
  const api = createSettingsApi({
    settingsOf,
    getEntry: () => entry,
    getEditor: () => effectiveEditor,
    getOrigin: () => ORIGIN,
    getRaw: () => (entry?.options?.config ?? current),
    fetchImpl,
    now,
    readTokenFile,
    tokenConfigured,
    isDirectory,
    version,
  })
  return { api, entry, edits, getCurrent: () => current }
}

function request(api, method, pathname, options = {}) {
  const headers = {
    host: '127.0.0.1:50098',
    ...(method === 'GET' ? {} : { origin: ORIGIN }),
    ...(options.headers ?? {}),
  }
  return api.handle({
    method,
    url: `${pathname}${options.query ?? ''}`,
    headers,
    body: options.body,
  })
}

const json = (body) => ({ headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
const writeHeaders = { origin: ORIGIN, 'content-type': 'application/json' }

test('routes: неизвестный путь 404, неверный метод 405, health без секретов', async () => {
  const { api } = makeApi()
  assert.equal((await request(api, 'GET', `${API_PATH}/nope`)).body.error.code, 'not-found')
  assert.equal((await request(api, 'POST', `${API_PATH}/settings`)).body.error.code, 'method')
  const health = await request(api, 'GET', `${API_PATH}/health`)
  assert.equal(health.status, 200)
  assert.equal(health.body.ok, true)
  assert.equal(health.body.tokenConfigured, true)
  assert.ok(!JSON.stringify(health.body).includes(TOKEN))
})

test('fence: Origin обязан совпасть с приложением, cross-site и null отвергаются', async () => {
  const { api } = makeApi()
  const noHost = await api.handle({ method: 'GET', url: `${API_PATH}/settings`, headers: {} })
  assert.equal(noHost.status, 400)
  assert.equal(noHost.body.error.code, 'host')

  assert.equal((await request(api, 'GET', `${API_PATH}/settings`, { headers: { origin: 'http://evil.example' } })).status, 403)
  assert.equal((await request(api, 'GET', `${API_PATH}/settings`, { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403)
  assert.equal((await request(api, 'GET', `${API_PATH}/settings`, { headers: { origin: 'null' } })).status, 403)
  // DNS-rebinding: Host и Origin согласованы между собой, но чужие приложению.
  assert.equal((await request(api, 'GET', `${API_PATH}/settings`, {
    headers: { host: 'evil.example', origin: 'http://evil.example' },
  })).status, 403)
  // curl с loopback и без Origin — можно.
  assert.equal((await request(api, 'GET', `${API_PATH}/settings`)).status, 200)
  // Запись без Origin запрещена.
  const noOrigin = await api.handle({
    method: 'PUT',
    url: `${API_PATH}/settings`,
    headers: { host: '127.0.0.1:50098', 'content-type': 'application/json' },
    body: JSON.stringify({ transport: 'direct' }),
  })
  assert.equal(noOrigin.status, 403)
})

test('body: content-type, предел 32 КиБ и JSON-объект', async () => {
  const { api } = makeApi()
  const text = await request(api, 'PUT', `${API_PATH}/settings`, {
    headers: { origin: ORIGIN, 'content-type': 'text/plain' }, body: '{}',
  })
  assert.equal(text.status, 415)
  assert.equal(text.body.error.code, 'content-type')

  const huge = await request(api, 'PUT', `${API_PATH}/settings`, {
    headers: writeHeaders, body: JSON.stringify({ threadName: 'x'.repeat(33 * 1024) }),
  })
  assert.equal(huge.status, 413)
  assert.equal(huge.body.error.code, 'too-large')

  const broken = await request(api, 'PUT', `${API_PATH}/settings`, { headers: writeHeaders, body: '{' })
  assert.equal(broken.status, 400)
  assert.equal(broken.body.error.code, 'invalid')

  const array = await request(api, 'PUT', `${API_PATH}/settings`, { headers: writeHeaders, body: '[]' })
  assert.equal(array.status, 400)
})

test('GET settings: сохранённые + эффективные значения + подсказки, без секретов', async () => {
  const raw = { connection: 'Локальный', cwd: '/w', allowed: '123456789' }
  const { api } = makeApi({ raw })
  const response = await request(api, 'GET', `${API_PATH}/settings`)
  assert.equal(response.status, 200)
  assert.deepEqual(response.body.values, { connection: 'Локальный' }, 'values — только видимые сохранённые ключи (без cwd/allowed)')
  assert.equal(response.body.effective.connection, 'Локальный')
  assert.equal(response.body.effective.workspaceDir, '/w')
  assert.equal(response.body.effective.threadMask, '({messenger}) {bot} - {user}')
  assert.equal(response.body.effective.workspaceId, '')
  assert.equal(response.body.effective.owner, '123456789', 'владелец выведен из одиночного allowed')
  assert.equal(response.body.effective.allowlist, '123456789')
  assert.equal(response.body.defaults.transport, 'auto')
  assert.equal(response.body.hints.writable, true)
  assert.equal(response.body.hints.tokenConfigured, true)
  assert.equal(response.body.hints.workspaceDirSource, 'cwd')
  assert.equal(typeof response.body.revision, 'string')
  assert.ok(!JSON.stringify(response.body).includes(TOKEN))
})

test('PUT: без configEditor — 503 config-editor; без entry — 503 entry-missing', async () => {
  const noEditor = makeApi({ entry: fakeEntry({}) })
  noEditor.api = createSettingsApi({
    settingsOf,
    getEntry: () => noEditor.entry,
    getEditor: () => undefined,
    getOrigin: () => ORIGIN,
    getRaw: () => ({}),
  })
  const first = await request(noEditor.api, 'PUT', `${API_PATH}/settings`, json({ transport: 'direct' }))
  assert.equal(first.status, 503)
  assert.equal(first.body.error.code, 'config-editor')

  const noEntry = createSettingsApi({
    settingsOf,
    getEntry: () => undefined,
    getEditor: () => ({ edit: async () => {} }),
    getOrigin: () => ORIGIN,
    getRaw: () => ({}),
  })
  const second = await request(noEntry, 'PUT', `${API_PATH}/settings`, json({ transport: 'direct' }))
  assert.equal(second.status, 503)
  assert.equal(second.body.error.code, 'entry-missing')
})

test('PUT: invalid, not-a-directory и неизвестное поле', async () => {
  const { api } = makeApi()
  const badTransport = await request(api, 'PUT', `${API_PATH}/settings`, json({ transport: 'ftp' }))
  assert.equal(badTransport.status, 400)
  assert.equal(badTransport.body.error.code, 'invalid')
  assert.equal(badTransport.body.error.field, 'transport')

  const badDir = makeApi({ isDirectory: () => false })
  const notDir = await request(badDir.api, 'PUT', `${API_PATH}/settings`, json({ workspaceDir: '/nope' }))
  assert.equal(notDir.status, 400)
  assert.equal(notDir.body.error.code, 'not-a-directory')

  const unknown = await request(api, 'PUT', `${API_PATH}/settings`, json({ stateDir: '/x' }))
  assert.equal(unknown.status, 400)
  assert.equal(unknown.body.error.field, 'stateDir')
})

test('PUT: запись sparse, скрытые ключи целы, restart=true, токена в ответе нет', async () => {
  const raw = {
    connection: 'Локальный', cwd: '/w', allowed: '123456789', stateDir: '/state',
    sessionId: 'sess-1', workspaceId: 'ws-1', transport: 'auto',
  }
  const { api, edits, getCurrent } = makeApi({ raw })
  const response = await request(api, 'PUT', `${API_PATH}/settings`, json({
    transport: 'direct',
    workspaceDir: '/w2',
    allowlist: '1,2',
    owner: '2',
  }))
  assert.equal(response.status, 200, JSON.stringify(response.body))
  assert.equal(response.body.ok, true)
  assert.equal(response.body.restart, true, 'обычные поля перезапускают строку')
  assert.equal(edits.length, 1)
  assert.deepEqual(edits[0], {
    ...raw,
    transport: 'direct',
    workspaceDir: '/w2',
    allowlist: '1,2',
    owner: '2',
  })
  assert.equal(getCurrent().sessionId, 'sess-1')
  assert.equal(getCurrent().allowed, '123456789')
  assert.ok(!JSON.stringify(response.body).includes(TOKEN))
})

test('PUT: отказы редактора различаются кодами override/entry-missing', async () => {
  const makeThrowing = (message) => createSettingsApi({
    settingsOf,
    getEntry: () => fakeEntry({}),
    getEditor: () => ({ async edit() { throw new Error(message) } }),
    getOrigin: () => ORIGIN,
    getRaw: () => ({}),
  })
  const override = await request(
    makeThrowing('Configuration for "max-bot" is overridden by a home patch or command-line overlay'),
    'PUT', `${API_PATH}/settings`, json({ transport: 'direct' }),
  )
  assert.equal(override.status, 409)
  assert.equal(override.body.error.code, 'override')

  const missing = await request(
    makeThrowing('Configuration entry is no longer available'),
    'PUT', `${API_PATH}/settings`, json({ transport: 'direct' }),
  )
  assert.equal(missing.status, 409)
  assert.equal(missing.body.error.code, 'entry-missing')
})

test('connections: нет токена — 503 token-file без пути; upstream 500/таймаут — 502/504', async () => {
  const noToken = makeApi({ readTokenFile: async () => { throw new Error('ENOENT: /secret/path') } })
  const missing = await request(noToken.api, 'GET', `${API_PATH}/connections`)
  assert.equal(missing.status, 503)
  assert.equal(missing.body.error.code, 'token-file')
  assert.ok(!JSON.stringify(missing.body).includes('/secret/path'))

  const upstream = makeApi({ fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }) })
  assert.equal((await request(upstream.api, 'GET', `${API_PATH}/connections`)).status, 502)

  const timeout = makeApi({ fetchImpl: async () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }) } })
  assert.equal((await request(timeout.api, 'GET', `${API_PATH}/connections`)).status, 504)
})

test('connections: только label/provider/status/id, без secrets/hints/description', async () => {
  let seen = null
  const fetchImpl = async (url, init) => {
    seen = { url, init }
    return {
      ok: true,
      json: async () => ({
        connections: [
          {
            id: 'c1', provider: 'max-bots', label: 'Локальный', status: 'ok',
            secrets: ['BOT_TOKEN'], hints: { BOT_TOKEN: '…AB12' }, description: 'второй бот',
          },
          { id: 'c2', provider: 'telegram', label: 'Другой', status: 'ok', secrets: [] },
        ],
      }),
    }
  }
  const { api } = makeApi({ raw: { connection: 'Локальный' }, fetchImpl })
  const response = await request(api, 'GET', `${API_PATH}/connections`)
  assert.equal(response.status, 200)
  assert.deepEqual(response.body.connections, [
    { id: 'c1', label: 'Локальный', provider: 'max-bots', status: 'ok' },
  ])
  assert.equal(response.body.selected, 'max-bots:Локальный')
  assert.equal(seen.url, 'http://127.0.0.1:8010/connections')
  assert.equal(seen.init.headers['x-conn-token'], TOKEN)
  const text = JSON.stringify(response.body)
  assert.ok(!text.includes('BOT_TOKEN'))
  assert.ok(!text.includes('…AB12'))
  assert.ok(!text.includes('второй бот'))
  assert.ok(!text.includes(TOKEN))
})

test('check: get_me ok/fail, тело запроса, токен не утекает', async () => {
  let seen = null
  const fetchImpl = async (url, init) => {
    seen = { url, init }
    return { ok: true, status: 200, json: async () => ({ ok: true, text: 'max 200: бот LuckAI' }) }
  }
  const { api } = makeApi({ raw: { connection: 'Локальный' }, fetchImpl })
  const response = await request(api, 'POST', `${API_PATH}/check`, json({ connection: 'max-bots:Локальный' }))
  assert.equal(response.status, 200)
  assert.equal(response.body.ok, true)
  assert.match(response.body.text, /бот LuckAI/)
  assert.equal(typeof response.body.ms, 'number')
  assert.equal(seen.url, 'http://127.0.0.1:8010/invoke')
  assert.equal(seen.init.method, 'POST')
  assert.equal(seen.init.headers['x-conn-token'], TOKEN)
  const body = JSON.parse(seen.init.body)
  assert.deepEqual(body, { connection: 'max-bots:Локальный', op: 'get_me', params: {}, origin: 'max' })
  assert.ok(!JSON.stringify(response.body).includes(TOKEN))
})

test('check: нет токена 503, отказ коннектора 200 ok:false, 500 и таймаут', async () => {
  const noToken = makeApi({ readTokenFile: async () => { throw new Error('ENOENT') } })
  assert.equal((await request(noToken.api, 'POST', `${API_PATH}/check`, json({}))).body.error.code, 'token-file')

  const refused = makeApi({ fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: false, text: 'нет BOT_TOKEN' }) }) })
  const refusedResponse = await request(refused.api, 'POST', `${API_PATH}/check`, json({}))
  assert.equal(refusedResponse.status, 200)
  assert.equal(refusedResponse.body.ok, false)
  assert.equal(refusedResponse.body.text, 'нет BOT_TOKEN')

  const upstream = makeApi({ fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({ error: 'нет токена' }) }) })
  assert.equal((await request(upstream.api, 'POST', `${API_PATH}/check`, json({}))).status, 502)

  const timeout = makeApi({ fetchImpl: async () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }) } })
  assert.equal((await request(timeout.api, 'POST', `${API_PATH}/check`, json({}))).status, 504)
})

test('check: троттлинг 1/с и редактирование токена в тексте ошибки', async () => {
  const at = 1_000_000
  const { api } = makeApi({
    now: () => at,
    fetchImpl: async () => { throw new Error(`boom ${TOKEN}`) },
  })
  const first = await request(api, 'POST', `${API_PATH}/check`, json({}))
  assert.equal(first.status, 502)
  assert.ok(!first.body.error.message.includes(TOKEN), 'токен вырезан из текста')
  assert.match(first.body.error.message, /redacted|boom/i)
  const second = await request(api, 'POST', `${API_PATH}/check`, json({}))
  assert.equal(second.status, 429)
  assert.equal(second.body.error.code, 'throttled')
})

test('HTTP-адаптер: реальный webServer-маршрут и фейковый conn-api', { timeout: 20_000 }, async () => {
  const http = await import('node:http')
  const os = await import('node:os')
  const fs = await import('node:fs/promises')
  const path = await import('node:path')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'maxbot-route-'))
  const tokenFile = path.join(dir, 'token')
  await fs.writeFile(tokenFile, 'route-token\n')

  const upstream = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.url === '/connections') {
      res.end(JSON.stringify({ connections: [{ id: 'c1', provider: 'max-bots', label: 'A', status: 'ok', secrets: ['X'] }] }))
      return
    }
    res.end(JSON.stringify({ ok: true, text: 'max 200: бот A' }))
  })
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`

  let handler = null
  const web = http.createServer((req, res) => handler(req, res))
  await new Promise((resolve) => web.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${web.address().port}`

  const entry = fakeEntry({ apiUrl: upstreamUrl, tokenFile, connection: 'A' })
  const api = createSettingsApi({
    settingsOf,
    getEntry: () => entry,
    getEditor: () => ({ edit: async () => {} }),
    getOrigin: () => origin,
    getRaw: () => entry.options.config,
  })
  handler = toHttpHandler(api)
  try {
    const settings = await fetch(`${origin}${API_PATH}/settings`)
    assert.equal(settings.status, 200)
    const settingsBody = await settings.json()
    assert.equal(settingsBody.effective.apiUrl, upstreamUrl)

    const connections = await fetch(`${origin}${API_PATH}/connections`)
    assert.equal(connections.status, 200)
    const connectionsBody = await connections.json()
    assert.equal(connectionsBody.connections.length, 1)
    assert.ok(!JSON.stringify(connectionsBody).includes('route-token'))

    const check = await fetch(`${origin}${API_PATH}/check`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ connection: 'A' }),
    })
    assert.equal(check.status, 200)
    const checkBody = await check.json()
    assert.equal(checkBody.ok, true)
    assert.match(checkBody.text, /бот A/)

    const foreign = await fetch(`${origin}${API_PATH}/check`, {
      method: 'POST',
      headers: { origin: 'http://evil.example', 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    assert.equal(foreign.status, 403)

    const huge = await fetch(`${origin}${API_PATH}/settings`, {
      method: 'PUT',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ threadName: 'x'.repeat(33 * 1024) }),
    })
    assert.equal(huge.status, 413, 'большое тело — ответ 413, а не обрыв')
    const hugeBody = await huge.json()
    assert.equal(hugeBody.error.code, 'too-large')
  } finally {
    await new Promise((resolve) => web.close(resolve))
    await new Promise((resolve) => upstream.close(resolve))
    await fs.rm(dir, { recursive: true, force: true })
  }
})
