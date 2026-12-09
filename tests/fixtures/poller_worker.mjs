import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { createJournal } from '../../lib/journal.mjs'
import { createLease } from '../../lib/lease.mjs'
import { createPoller } from '../../lib/poller.mjs'
import { createTrace } from '../../lib/trace.mjs'

// Один «host-процесс»: свой замок-аренда, свой журнал на общий stateDir.
// Работает как poller.worker: получив апдейт — квитанция, ответ правкой
// квитанции, запись стадий. Процесс живёт до SIGKILL/SIGTERM: тест снимает
// статистику fake-MAX и убивает всех.
const [, , baseUrl, stateDir] = process.argv

async function invoke(op, params, signal) {
  const response = await fetch(`${baseUrl}/invoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ op, params }),
    signal,
  })
  return response.json()
}

const lease = createLease({ file: path.join(stateDir, 'leader.json') })
const journal = createJournal({ dir: path.join(stateDir, 'journal') })
const trace = createTrace({
  file: path.join(stateDir, 'trace.jsonl'),
  enabled: process.env.MAXBOT_TRACE === '1',
  boot: lease.boot,
})

// Маркер — как в живом плагине: следующая волна не перечитывает ту же пачку.
// Живёт в файле stateDir, чтобы поздно стартовавший лидер не перечитал
// апдейт, который уже забрали и закрыли (в живом плагине это state.json).
const markerFile = path.join(stateDir, 'marker.txt')
const readMarker = () => {
  try {
    const raw = readFileSync(markerFile, 'utf8').trim()
    return raw ? Number(raw) : null
  } catch {
    return null
  }
}
const saveMarker = (next) => writeFileSync(markerFile, String(next))

const poller = createPoller({
  marker: readMarker,
  onMarker: saveMarker,
  transport: {
    getUpdates: ({ marker, timeout, signal }) =>
      invoke('get_updates', { timeout, ...(marker !== null ? { marker } : {}) }, signal).then((body) => body),
  },
  lease,
  journal,
  trace,
  pollTimeout: 2,
  waitMs: 50,
  onUpdate: async (update, { mid }) => {
    await journal.stage(mid, 'ack')
    const ack = await invoke('send_message', { chat_id: '777', text: '✅ принял' })
    const ackMid = ack?.payload?.message?.body?.mid
    trace.write('ack.sent', { mid, ackMid })
    await journal.stage(mid, 'thread', { ackMid })
    trace.write('thread.ok', { mid })
    await journal.stage(mid, 'answered', { answer: 'ответ' })
    await invoke('edit_message', { mid: ackMid, text: 'ответ' })
    trace.write('answer.sent', { mid, ackMid })
  },
})

function shutdown() {
  poller.stop().finally(() => process.exit(0))
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)

// Реальный host держит петлю другими ручками (MCP, коннектор, плагин); в
// фикстуре нужен свой keep-alive, иначе проигравшие замок выходят с 13.
setInterval(() => {}, 1_000)

await poller.start()
