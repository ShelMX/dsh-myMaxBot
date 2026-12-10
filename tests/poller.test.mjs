import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createJournal } from '../lib/journal.mjs'
import { createLease } from '../lib/lease.mjs'
import { createPoller } from '../lib/poller.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function setup() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'maxbot-poller-'))
  const stateDir = path.join(dir, 'state')
  await mkdir(stateDir)
  const journal = createJournal({ dir: path.join(stateDir, 'journal') })
  const lease = createLease({ file: path.join(stateDir, 'leader.json'), heartbeat: false })
  const events = []
  const warnings = []
  const trace = { write: (event, detail) => events.push({ event, detail }) }
  const update = {
    update_type: 'message_created',
    timestamp: 1,
    message: { body: { mid: 'mid.1', text: 'привет' }, recipient: { chat_id: '777' }, sender: { user_id: '123456789' } },
  }
  return { dir, stateDir, journal, lease, events, warnings, trace, update }
}

async function waitUntil(check, timeoutMs = 4_000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await check()) return
    await sleep(10)
  }
  throw new Error('waitUntil: не дождались')
}

function recorder(handler) {
  const calls = []
  return {
    calls,
    getUpdates: async (args) => {
      calls.push(args)
      return handler(args, calls.length)
    },
  }
}

function makePoller({ transport, update, journal, lease, events = [], warnings = [], trace, opts = {} }) {
  const poller = createPoller({
    transport,
    lease,
    journal,
    trace: trace ?? { write: (event, detail) => events.push({ event, detail }) },
    waitMs: 10,
    checkMs: 20,
    abortAfterMs: 150,
    resumeAfterMs: 40_000,
    warn: (code, message) => warnings.push({ code, message }),
    onMarker: async (marker) => {
      events.push({ event: 'marker', detail: { marker } })
    },
    onUpdate: async (item, info) => {
      events.push({ event: 'onUpdate', detail: { mid: info.mid } })
      const record = await journal.read(info.mid)
      if (record && record.stage !== 'answered') await journal.stage(info.mid, 'answered')
    },
    ...opts,
  })
  return poller
}

test('волна: claim.win → маркер → onUpdate; журнал answered', async () => {
  const ctx = await setup()
  try {
    let wave = 0
    const transport = recorder(() => {
      wave += 1
      return wave === 1 ? { raw: { updates: [ctx.update], marker: 11 } } : { raw: { updates: [], marker: 11 } }
    })
    const poller = makePoller({ ...ctx, transport })
    const done = poller.start()
    await waitUntil(() => ctx.events.some((event) => event.event === 'onUpdate'))
    await poller.stop()
    await done

    const order = ctx.events.filter((event) => ['claim.win', 'marker', 'onUpdate'].includes(event.event)).map((event) => event.event)
    assert.deepEqual(order.slice(0, 3), ['claim.win', 'marker', 'onUpdate'])
    assert.equal((await ctx.journal.read('mid.1')).stage, 'answered')
  } finally {
    await rm(ctx.dir, { recursive: true, force: true })
  }
})

test('повторная доставка того же mid: claim.lose, второго хода нет', async () => {
  const ctx = await setup()
  try {
    const transport = recorder((args, count) => (count <= 2 ? { raw: { updates: [ctx.update], marker: 11 } } : { raw: { updates: [], marker: 11 } }))
    const poller = makePoller({ ...ctx, transport })
    const done = poller.start()
    await waitUntil(() => transport.calls.length >= 3)
    await poller.stop()
    await done
    assert.equal(ctx.events.filter((event) => event.event === 'onUpdate').length, 1)
    assert.equal(ctx.events.filter((event) => event.event === 'claim.lose').length, 1)
    assert.equal(ctx.events.filter((event) => event.event === 'claim.win').length, 1)
  } finally {
    await rm(ctx.dir, { recursive: true, force: true })
  }
})

test('stop будит цикл и не висит', async () => {
  const ctx = await setup()
  try {
    const transport = recorder(() => ({ raw: { updates: [], marker: 0 } }))
    const poller = makePoller({ ...ctx, transport })
    const done = poller.start()
    await sleep(80)
    const started = Date.now()
    await poller.stop()
    await done
    assert.ok(Date.now() - started < 500, 'stop должен завершаться быстро')
  } finally {
    await rm(ctx.dir, { recursive: true, force: true })
  }
})

test('read-only каталог: опроса нет, WARN lock:unwritable', async () => {
  const ctx = await setup()
  const ro = path.join(ctx.dir, 'ro')
  await mkdir(ro)
  await chmod(ro, 0o500)
  try {
    const transport = recorder(() => ({ raw: { updates: [], marker: 0 } }))
    const poller = createPoller({
      transport,
      lease: createLease({ file: path.join(ro, 'leader.json'), heartbeat: false }),
      journal: ctx.journal,
      waitMs: 20,
      warn: (code, message) => ctx.warnings.push({ code, message }),
      onUpdate: async () => {},
    })
    const done = poller.start()
    await sleep(300)
    await poller.stop()
    await done
    assert.equal(transport.calls.length, 0)
    assert.ok(ctx.warnings.some((warning) => warning.code === 'lock:unwritable'))
  } finally {
    await chmod(ro, 0o700)
    await rm(ctx.dir, { recursive: true, force: true })
  }
})

test('MAXBOT_SOLO: без замка опрашивает, WARN lock:solo', async () => {
  const ctx = await setup()
  const ro = path.join(ctx.dir, 'ro')
  await mkdir(ro)
  await chmod(ro, 0o500)
  try {
    const transport = recorder(() => ({ raw: { updates: [], marker: 0 } }))
    const poller = createPoller({
      transport,
      lease: createLease({ file: path.join(ro, 'leader.json'), heartbeat: false }),
      journal: ctx.journal,
      solo: true,
      waitMs: 20,
      warn: (code, message) => ctx.warnings.push({ code, message }),
      onUpdate: async () => {},
    })
    const done = poller.start()
    await waitUntil(() => transport.calls.length >= 1)
    await poller.stop()
    await done
    assert.ok(ctx.warnings.some((warning) => warning.code === 'lock:solo'))
  } finally {
    await chmod(ro, 0o700)
    await rm(ctx.dir, { recursive: true, force: true })
  }
})

test('транспорт не отвечает никогда: сторож рвёт запрос и запускает новый', async () => {
  const ctx = await setup()
  try {
    let aborted = 0
    const transport = recorder((args, count) => {
      if (count === 1) {
        return new Promise((resolve, reject) => {
          const signal = args.signal
          assert.ok(signal instanceof AbortSignal)
          signal.addEventListener('abort', () => {
            aborted += 1
            reject(signal.reason ?? new Error('aborted'))
          })
        })
      }
      return { raw: { updates: [], marker: 0 } }
    })
    const poller = makePoller({ ...ctx, transport })
    const done = poller.start()
    await waitUntil(() => aborted >= 1 && transport.calls.length >= 2)
    await poller.stop()
    await done
    assert.ok(ctx.warnings.some((warning) => warning.code === 'poll:abort'))
  } finally {
    await rm(ctx.dir, { recursive: true, force: true })
  }
})

test('два экземпляра в одном процессе: опрашивает только один', async () => {
  const ctx = await setup()
  try {
    let waveA = 0
    const transportA = recorder(() => {
      waveA += 1
      return waveA === 1 ? { raw: { updates: [ctx.update], marker: 5 } } : { raw: { updates: [], marker: 5 } }
    })
    const transportB = recorder((args, count) => (count === 1 ? { raw: { updates: [ctx.update], marker: 5 } } : { raw: { updates: [], marker: 5 } }))
    const pollerA = makePoller({ ...ctx, transport: transportA })
    const pollerB = makePoller({ ...ctx, transport: transportB, lease: createLease({ file: path.join(ctx.stateDir, 'leader.json'), heartbeat: false }) })
    const doneA = pollerA.start()
    const doneB = pollerB.start()
    await waitUntil(() => transportA.calls.length + transportB.calls.length > 0)
    await sleep(300)
    // Снимаем счётчики до stop(): при остановке вождь отдаёт замок, и второй
    // экземпляр успевает сделать свой опрос — это уже не «лишний вождь».
    const callsA = transportA.calls.length
    const callsB = transportB.calls.length
    await pollerA.stop()
    await pollerB.stop()
    await doneA
    await doneB
    assert.equal(
      (callsA > 0) !== (callsB > 0),
      true,
      `опрос ведёт ровно один экземпляр; какой именно — гонка замка (A=${callsA}, B=${callsB})`,
    )
  } finally {
    await rm(ctx.dir, { recursive: true, force: true })
  }
})

test('resume: received → один повторный ход, ack → только квитанция, без второго хода', async () => {
  const ctx = await setup()
  try {
    await ctx.journal.claim('r.1', { update: ctx.update })
    await ctx.journal.claim('a.1', { update: ctx.update })
    await ctx.journal.stage('a.1', 'ack', { ackMid: 'ack.1' })
    for (const mid of ['r.1', 'a.1']) {
      const record = await ctx.journal.read(mid)
      record.at = Date.now() - 60_000
      // Прошлый экземпляр: его pid уже мёртв. С нашим pid (0.13.11) запись —
      // живой ход, и восстановление её не трогает.
      record.pid = 4_000_007
      record.startedAt = Date.now() - 3_600_000
      await writeFile(path.join(ctx.journal.dir, `${mid}.json`), JSON.stringify(record))
    }
    const recovered = []
    const transport = recorder((args, count) => (count === 1 ? { raw: { updates: [], marker: 3 } } : { raw: { updates: [], marker: 3 } }))
    const poller = makePoller({
      ...ctx,
      transport,
      opts: {
        onUpdate: async (item, info) => {
          ctx.events.push({ event: 'onUpdate', detail: { mid: info.mid } })
          await ctx.journal.stage(info.mid, 'answered')
        },
        onRecover: async (candidate) => {
          recovered.push(candidate.mid)
          ctx.events.push({ event: 'onRecover', detail: { mid: candidate.mid } })
        },
      },
    })
    const done = poller.start()
    await waitUntil(() => recovered.length === 1 && ctx.events.some((event) => event.event === 'onUpdate'))
    await poller.stop()
    await done
    assert.deepEqual(recovered, ['a.1'])
    const retried = await ctx.journal.read('r.1')
    assert.equal(retried.stage, 'answered')
    assert.equal(retried.attempts, 2)
    const recoveredRecord = await ctx.journal.read('a.1')
    assert.equal(recoveredRecord.stage, 'failed')
    assert.equal(recoveredRecord.attempts, 2)
  } finally {
    await rm(ctx.dir, { recursive: true, force: true })
  }
})

test('resume: исчерпанные attempts закрываются failed без повторов', async () => {
  const ctx = await setup()
  try {
    await ctx.journal.claim('g.1', { update: ctx.update })
    const record = await ctx.journal.read('g.1')
    record.attempts = 3
    record.at = Date.now() - 60_000
    // Прошлый экземпляр (см. тест выше): чужой мёртвый pid и его время старта.
    record.pid = 4_000_007
    record.startedAt = Date.now() - 3_600_000
    await writeFile(path.join(ctx.journal.dir, 'g.1.json'), JSON.stringify(record))
    const transport = recorder(() => ({ raw: { updates: [], marker: 1 } }))
    const poller = makePoller({ ...ctx, transport })
    const done = poller.start()
    await waitUntil(() => ctx.events.some((event) => event.event === 'journal.stage'))
    await poller.stop()
    await done
    assert.equal((await ctx.journal.read('g.1')).stage, 'failed')
    assert.equal(ctx.events.filter((event) => event.event === 'onUpdate').length, 0)
  } finally {
    await rm(ctx.dir, { recursive: true, force: true })
  }
})

test('транспорт получает AbortSignal и таймаут опроса', async () => {
  const ctx = await setup()
  try {
    let seen = null
    const transport = recorder((args) => {
      seen = args
      return { raw: { updates: [], marker: 0 } }
    })
    const poller = makePoller({ ...ctx, transport, opts: { pollTimeout: 7 } })
    const done = poller.start()
    await waitUntil(() => seen !== null)
    await poller.stop()
    await done
    assert.ok(seen.signal instanceof AbortSignal)
    assert.equal(seen.timeout, 7)
  } finally {
    await rm(ctx.dir, { recursive: true, force: true })
  }
})

test('соло + журнал не пишется: backoff 1→2→5 с, не шторм; один WARN', { timeout: 20_000 }, async () => {
  // Дефект D2 приёмки: в соло-режиме ошибка записи журнала возвращала цикл
  // без паузы — 16 663 get_updates за 4 с. Теперь серия отказов даёт паузу.
  let polls = 0
  const fails = []
  const warnings = []
  const transport = {
    getUpdates: async () => {
      polls += 1
      return { raw: { updates: [{ update_type: 'message_created', message: { body: { mid: 'mid.x' } } }] } }
    },
  }
  const broken = new Error('EACCES')
  broken.code = 'EACCES'
  const journal = {
    claim: async () => { throw broken },
    resumeCandidates: async () => [],
    prune: async () => 0,
  }
  const poller = createPoller({
    transport,
    journal,
    solo: true,
    resume: false,
    waitMs: 5,
    checkMs: 20,
    abortAfterMs: 1_000,
    fail: (code, message) => fails.push({ code, message }),
    warn: (code, message) => warnings.push({ code, message }),
    onUpdate: async () => {},
  })
  const started = poller.start()
  await sleep(3_800)
  await poller.stop()
  assert.ok(polls <= 5, `шторм запросов: ${polls} get_updates за 3.8 с`)
  assert.equal(fails.filter((item) => item.code === 'journal:unwritable').length, 1, 'один WARN на серию')
  void started
})

test('prune журнала: вызывается на старте и периодически, останавливается с poller', async () => {
  // Дефект D4 приёмки: journal.prune был мёртвым кодом — журнал рос вечно.
  let prunes = 0
  const journal = {
    claim: async () => ({ won: false, record: null }),
    resumeCandidates: async () => [],
    prune: async () => { prunes += 1; return 0 },
  }
  const transport = { getUpdates: async () => ({ raw: { updates: [] } }) }
  const poller = createPoller({
    transport,
    journal,
    solo: true,
    resume: false,
    waitMs: 10,
    checkMs: 20,
    abortAfterMs: 1_000,
    pruneEveryMs: 60,
    onUpdate: async () => {},
  })
  const started = poller.start()
  await waitUntil(() => prunes >= 2, 1_500)
  await poller.stop()
  const seen = prunes
  await sleep(150)
  assert.equal(prunes, seen, 'после stop таймер чистки не работает')
  assert.ok(seen >= 2, `prune вызван ${seen} раз`)
  void started
})

test('received дорабатывается повторно по интервалу; после лимита попыток — failed, не вечный retry', async () => {
  // Дефект D6 приёмки: resume запускался один раз за старт; если ход не
  // удался, запись ждала следующего перезапуска. Теперь — повтор с шагом
  // resumeEveryMs, attempts растут, исчерпание attempts закрывает failed.
  const update = {
    update_type: 'message_created',
    message: { body: { mid: 'mid.recover', text: 'x' }, recipient: { chat_id: '777' }, sender: { user_id: '123456789' } },
  }
  const runs = []
  const staged = []
  let attempts = 1
  const journal = {
    claim: async () => ({ won: false, record: null }),
    resumeCandidates: async () => {
      if (attempts > 2) return [{ mid: 'mid.recover', action: 'giveup', record: { mid: 'mid.recover', attempts, update } }]
      return [{ mid: 'mid.recover', action: 'retry', record: { mid: 'mid.recover', attempts, update } }]
    },
    bumpAttempt: async () => { attempts += 1 },
    stage: async (mid, stage, detail) => { staged.push({ mid, stage, detail }) },
    prune: async () => 0,
  }
  const transport = { getUpdates: async () => ({ raw: { updates: [] } }) }
  const poller = createPoller({
    transport,
    journal,
    solo: true,
    resumeEveryMs: 40,
    waitMs: 5,
    checkMs: 20,
    abortAfterMs: 1_000,
    onUpdate: async (_item, info) => { runs.push(info.mid) },
  })
  const started = poller.start()
  await waitUntil(() => staged.some((item) => item.stage === 'failed'), 2_000)
  await poller.stop()
  assert.ok(runs.length >= 2, `повторных доработок ${runs.length}, ждали минимум 2`)
  assert.ok(staged.some((item) => item.stage === 'failed'), 'исчерпание attempts закрывает запись failed')
  void started
})
