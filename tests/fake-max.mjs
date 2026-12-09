import http from 'node:http'

/**
 * Локальный fake-MAX: HTTP-сервер с очередью апдейтов и счётчиками
 * send_message/edit_message. Тесты бьют по нему, а не по живому коннектору.
 *
 * Эндпоинты:
 *   POST /invoke {op, params}  — те же операции, что у conn-api;
 *   POST /enqueue {update}     — положить апдейт в очередь;
 *   GET  /stats                — счётчики и тексты.
 */
export async function startFakeMax() {
  const stats = {
    polls: 0,
    marker: 0,
    pollsWithUpdate: 0,
    sent: 0,
    edited: 0,
    media: 0,
    setCommands: 0,
    answerCallback: 0,
    sentTexts: [],
    edits: [],
  }
  // Апдейты не удаляются, а живут в очереди: клиент забирает всё, что новее
  // его marker (как MAX). Потерянная клиентом пачка придёт при повторном опросе.
  const queue = []
  let seq = 0
  let marker = 0
  let closed = false

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

  /** Очередь хранит пару «номер — апдейт»: marker клиента отсекает старое. */
  function enqueue(update) {
    seq += 1
    queue.push({ seq, update })
    return seq
  }

  async function readJson(request) {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    if (!chunks.length) return {}
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      return {}
    }
  }

  function sendJson(response, value) {
    const body = JSON.stringify(value)
    response.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
    response.end(body)
  }

  const server = http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? '/', 'http://fake-max')
      if (request.method === 'GET' && url.pathname === '/stats') {
        sendJson(response, stats)
        return
      }
      if (request.method === 'POST' && url.pathname === '/enqueue') {
        const body = await readJson(request)
        const queuedSeq = enqueue(body.update ?? body)
        sendJson(response, { ok: true, queued: queue.length, seq: queuedSeq })
        return
      }
      if (request.method !== 'POST' || url.pathname !== '/invoke') {
        response.writeHead(404).end('not found')
        return
      }
      const body = await readJson(request)
      const op = body.op
      const params = body.params ?? {}
      if (op === 'get_updates') {
        stats.polls += 1
        const from = Number.isFinite(Number(params.marker)) ? Number(params.marker) : null
        const fresh = () => queue.filter((entry) => from === null || entry.seq > from)
        const timeoutMs = Math.min(Math.max(Number(params.timeout ?? 0) * 1000, 0), 5_000)
        const started = Date.now()
        while (!fresh().length && !closed && Date.now() - started < timeoutMs) {
          await sleep(Math.min(10, Math.max(1, timeoutMs - (Date.now() - started))))
        }
        const taken = fresh().slice(0, 20)
        if (!taken.length) {
          sendJson(response, { ok: true, raw: { updates: [], marker } })
          return
        }
        marker = taken[taken.length - 1].seq
        stats.marker = marker
        stats.pollsWithUpdate += 1
        sendJson(response, { ok: true, raw: { updates: taken.map((entry) => entry.update), marker } })
        return
      }
      if (op === 'send_message') {
        stats.sent += 1
        const mid = `ack.${stats.sent}`
        stats.sentTexts.push(String(params.text ?? ''))
        sendJson(response, { ok: true, payload: { message: { body: { mid } } } })
        return
      }
      if (op === 'edit_message') {
        stats.edited += 1
        stats.edits.push({ mid: params.mid ?? null, text: String(params.text ?? '') })
        sendJson(response, { ok: true, payload: {} })
        return
      }
      if (op === 'send_media') {
        stats.media += 1
        sendJson(response, { ok: true, payload: { message: { body: { mid: `media.${stats.media}` } } } })
        return
      }
      if (op === 'set_commands') {
        stats.setCommands += 1
        sendJson(response, { ok: true, payload: {} })
        return
      }
      if (op === 'answer_callback') {
        stats.answerCallback += 1
        sendJson(response, { ok: true, payload: {} })
        return
      }
      if (op === 'delete_message' || op === 'send_buttons') {
        sendJson(response, { ok: true, payload: {} })
        return
      }
      sendJson(response, { ok: true, payload: {} })
    } catch (error) {
      try {
        sendJson(response, { ok: false, error: { code: 'fake-max', message: String(error?.message ?? error) } })
      } catch {
        // ответ уже мог уйти
      }
    }
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address()

  return {
    url: `http://127.0.0.1:${port}`,
    stats,
    enqueue,
    async close() {
      closed = true
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}
