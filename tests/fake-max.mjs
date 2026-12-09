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
    // 0.13.11: что плагин реально послал коннектору — тело запроса как есть.
    invocations: [],
    answerCallbacks: [],
    approvals: [],
    deleteCalls: [],
  }
  // Ответ на POST /approvals/<id> можно подменить (тесты ошибок коннектора).
  let approvalResponse = null
  // Отказ операции целиком: op → { status, body } (тесты «edit_message упал»).
  const opFailures = new Map()
  // Операции, которые коннектор объявляет irreversible: без `approval` он
  // создаёт согласование и отвечает approval_required (как живой conn-api).
  // Повтор с `approval` проходит только после решения `/approvals/<id>` —
  // ровно как в живой БД conn.approvals (status='approved').
  const approvalGates = new Map()
  const approvedIds = new Set()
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
      const token = String(request.headers['x-conn-token'] ?? '')
      // P1 (0.13.11): решение по согласованию — отдельный маршрут коннектора.
      if (request.method === 'POST' && url.pathname.startsWith('/approvals/')) {
        const id = decodeURIComponent(url.pathname.slice('/approvals/'.length))
        const body = await readJson(request)
        stats.approvals.push({ id, decision: body.decision, via: body.via, token })
        const override = approvalResponse?.(id, body)
        if (override) {
          const text = JSON.stringify(override.body ?? {})
          response.writeHead(override.status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) })
          response.end(text)
          return
        }
        if (body.decision === 'deny') approvedIds.delete(id)
        else approvedIds.add(id)
        sendJson(response, { ok: true, id, status: body.decision === 'deny' ? 'denied' : 'approved', decided_via: body.via ?? '' })
        return
      }
      if (request.method !== 'POST' || url.pathname !== '/invoke') {
        response.writeHead(404).end('not found')
        return
      }
      const body = await readJson(request)
      const op = body.op
      const params = body.params ?? {}
      if (stats.invocations.length < 500) {
        stats.invocations.push({ op, params, approval: body.approval ?? null, origin: body.origin ?? null, token })
      }
      if (op === 'answer_callback') stats.answerCallbacks.push({ ...params })
      if (opFailures.has(op) && op !== 'get_updates') {
        const failure = opFailures.get(op)
        const text = JSON.stringify(failure.body ?? { ok: false, error: `fake ${op} failed` })
        response.writeHead(failure.status ?? 200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) })
        response.end(text)
        return
      }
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
        stats.edits.push({
          mid: params.message_id ?? params.mid ?? null,
          message_id: params.message_id ?? null,
          text: String(params.text ?? ''),
          attachments: params.attachments ?? null,
        })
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
      if (op === 'delete_message') {
        stats.deleteCalls.push({ params, approval: body.approval ?? null })
        if (approvalGates.has(op)) {
          const id = approvalGates.get(op)
          if (!body.approval) {
            sendJson(response, { ok: false, status: 'approval_required', approval: id, op, side: 'irreversible' })
            return
          }
          // Живой коннектор смотрит статус в БД: без approved — «не подтверждено».
          if (!approvedIds.has(body.approval)) {
            sendJson(response, { ok: false, error: `согласование ${body.approval} не подтверждено` })
            return
          }
        }
        sendJson(response, { ok: true, payload: {} })
        return
      }
      if (op === 'send_buttons') {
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
    /** Подменить ответ /approvals/<id>: fn(id, body) → { status, body } | null. */
    setApprovalResponse(fn) { approvalResponse = fn },
    /** Объявить операцию irreversible: без approval — approval_required с этим id. */
    requireApproval(op, id) { approvalGates.set(op, id) },
    /** Отказ операции: op → { status?, body? } (тело `{ok:false,error}` по умолчанию). */
    failOp(op, failure = {}) { opFailures.set(op, failure) },
    async close() {
      closed = true
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}
