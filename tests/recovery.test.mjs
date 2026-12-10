import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { mkdtemp, rm } from 'node:fs/promises'
import test from 'node:test'

import { createJournal } from '../lib/journal.mjs'
import { createPoller } from '../lib/poller.mjs'

/**
 * Сценарии 0.13.10: сон/пробуждение, недоступный коннектор, добор после паузы.
 *
 * Все тесты используют подменяемые часы (`now`), поэтому скачок на 100 с или
 * 6 часов не требует реального ожидания; таймеры и backoff — настоящие, но
 * короткие.
 */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitUntil(check, timeoutMs = 3_000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await check()) return
    await sleep(5)
  }
  throw new Error('waitUntil: не дождались')
}

function fakeJournal() {
  const claimed = []
  return {
    claimed,
    claim: async (mid) => {
      claimed.push(mid)
      return { won: true, record: { mid, stage: 'received' } }
    },
    stage: async () => ({ ok: true }),
    bumpAttempt: async () => ({}),
    resumeCandidates: async () => [],
    prune: async () => 0,
    read: async () => null,
  }
}

function setupPoller({ transport, now, journal = fakeJournal(), opts = {} }) {
  const warnings = []
  const events = []
  const update = {
    update_type: 'message_created',
    timestamp: 1,
    message: { body: { mid: 'mid.wake' }, recipient: { chat_id: '777' }, sender: { user_id: '123456789' } },
  }
  const poller = createPoller({
    transport,
    journal,
    solo: true,
    resume: false,
    now,
    waitMs: 20,
    checkMs: 20,
    abortAfterMs: 200,
    backoff: [10, 20, 40, 80, 160],
    trace: { write: (event, detail) => events.push({ event, detail }) },
    log: (code, message) => events.push({ event: `log:${code}`, detail: message }),
    warn: (code, message) => warnings.push({ code, message }),
    onUpdate: async () => {},
    ...opts,
  })
  return { poller, warnings, events, update }
}

test('10. после сна дедлайн на попытку: нет шторма poll:abort', { timeout: 20_000 }, async () => {
  let clock = 1_000_000
  const now = () => clock
  let hang = false
  const transport = {
    getUpdates: ({ signal }) => {
      if (!hang) return Promise.resolve({ raw: { updates: [] } })
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
      })
    },
  }
  const { poller, warnings, events } = setupPoller({ transport, now, opts: { abortAfterMs: 150, waitMs: 10 } })
  poller.start()
  await waitUntil(() => poller.status().lastPollOkAt > 0)
  // Сон на 100 с: раньше дедлайн считался от последнего успеха и каждый
  // запрос после этого обрывался мгновенно — раз в секунду и чаще.
  hang = true
  clock += 100_000
  await sleep(900)
  await poller.stop()
  assert.ok(events.some((item) => item.event === 'wake.detected'), 'пробуждение распознано')
  const aborts = warnings.filter((item) => item.code === 'poll:abort')
  assert.ok(aborts.length <= 5, `шторм poll:abort: ${aborts.length} WARN за 900 мс`)
})

test('11. backoff после обрыва: паузы растут, один WARN на серию', { timeout: 20_000 }, async () => {
  const clock = 2_000_000
  const now = () => clock
  const calls = []
  const transport = {
    getUpdates: async () => {
      calls.push(Date.now())
      const error = new Error('boom')
      error.code = 'EIO'
      throw error
    },
  }
  const { poller, warnings } = setupPoller({
    transport,
    now,
    opts: { backoff: [10, 30, 80, 200, 400], waitMs: 5 },
  })
  poller.start()
  await waitUntil(() => calls.length >= 6)
  await poller.stop()
  const gaps = calls.slice(1).map((at, index) => at - calls[index])
  assert.ok(gaps[1] >= 20, `пауза №2 ${gaps[1]} мс — меньше 30 (с учётом таймера)`)
  assert.ok(gaps[4] >= 150, `пауза №5 ${gaps[4]} мс — не выросла до 400`)
  assert.ok(gaps[4] > gaps[1] * 5, `паузы не растут: ${gaps.join(',')}`)
  assert.equal(warnings.filter((item) => item.code === 'poll:error').length, 1, 'один WARN на серию')
})

test('11b. успешный опрос сбрасывает серию: снова один WARN', { timeout: 20_000 }, async () => {
  const clock = 2_100_000
  const now = () => clock
  let calls = 0
  const transport = {
    getUpdates: async () => {
      calls += 1
      if (calls === 3) return { raw: { updates: [] } }
      const error = new Error('boom')
      error.code = 'EIO'
      throw error
    },
  }
  const { poller, warnings } = setupPoller({
    transport,
    now,
    opts: { backoff: [5, 5, 5, 5], waitMs: 5 },
  })
  poller.start()
  await waitUntil(() => calls >= 6)
  await poller.stop()
  assert.equal(warnings.filter((item) => item.code === 'poll:error').length, 2, 'серия сброшена успехом')
})

test('12. скачок часов +6 ч: wake:detected, первый же опрос доставляет ответ', { timeout: 20_000 }, async () => {
  let clock = 3_000_000
  const now = () => clock
  let phase = 'first'
  let handed = false
  const delivered = []
  const update = {
    update_type: 'message_created',
    timestamp: 2,
    message: { body: { mid: 'mid.wake2' }, recipient: { chat_id: '777' }, sender: { user_id: '123456789' } },
  }
  const transport = {
    getUpdates: async () => {
      if (phase === 'first' || handed) return { raw: { updates: [] } }
      handed = true
      return { raw: { updates: [update], marker: 7 } }
    },
  }
  const { poller, warnings, events } = setupPoller({
    transport,
    now,
    opts: {
      onUpdate: async (item) => delivered.push(item),
      abortAfterMs: 200,
      waitMs: 10,
    },
  })
  poller.start()
  await waitUntil(() => poller.status().lastPollOkAt > 0)
  // Машина спала шесть часов: тик сторожа/цикла отстал на 21 600 000 мс.
  clock += 6 * 60 * 60 * 1000
  phase = 'second'
  await waitUntil(() => delivered.length > 0 && events.some((item) => item.event === 'wake.detected'))
  await poller.stop()
  assert.ok(events.some((item) => item.event === 'wake.detected'), 'wake:detected в логе')
  assert.equal(warnings.filter((item) => item.code === 'poll:abort').length, 0, 'после пробуждения нет ложных обрывов')
  assert.equal(delivered.length, 1, 'ответ доставлен первым же опросом')
})

test('13. коннектор недоступен на старте: conn:wait и ожидание, не смерть цикла', { timeout: 20_000 }, async () => {
  const clock = 4_000_000
  const now = () => clock
  let calls = 0
  const delivered = []
  const update = {
    update_type: 'message_created',
    timestamp: 3,
    message: { body: { mid: 'mid.conn' }, recipient: { chat_id: '777' }, sender: { user_id: '123456789' } },
  }
  let handed = false
  const transport = {
    getUpdates: async () => {
      calls += 1
      if (calls <= 3) {
        const error = new Error('connect ECONNREFUSED 127.0.0.1:1')
        error.code = 'ECONNREFUSED'
        throw error
      }
      if (handed) return { raw: { updates: [] } }
      handed = true
      return { raw: { updates: [update], marker: 9 } }
    },
  }
  const { poller, warnings } = setupPoller({
    transport,
    now,
    opts: { onUpdate: async (item) => delivered.push(item), backoff: [5, 10, 20], waitMs: 5 },
  })
  poller.start()
  await waitUntil(() => delivered.length > 0)
  await poller.stop()
  assert.ok(calls >= 4, `ожидание с повторами: вызовов ${calls}`)
  assert.equal(warnings.filter((item) => item.code === 'conn:wait').length, 1, 'conn:wait один на серию')
  assert.equal(delivered.length, 1, 'четвёртый вызов дошёл до onUpdate')
})

test('14. добор после паузы >5 мин: 3 последних, остальные skipped/gap', { timeout: 20_000 }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'maxbot-gap-'))
  try {
    let clock = 5_000_000
    const now = () => clock
    const journal = createJournal({ dir, now })
    const updates = Array.from({ length: 10 }, (_, index) => ({
      update_type: 'message_created',
      timestamp: index,
      message: {
        body: { mid: `mid.g${index}` },
        recipient: { chat_id: '777' },
        sender: { user_id: '123456789' },
      },
    }))
    const delivered = []
    const base = clock
    let handed = false
    const transport = {
      getUpdates: async () => {
        // Пока часы не прыгнули, пачка не приходит; скачок на 6 минут — это
        // и есть «маркер отстал больше чем на 5 минут».
        if (now() <= base || handed) return { raw: { updates: [] } }
        handed = true
        return { raw: { updates, marker: 10 } }
      },
    }
    const poller = createPoller({
      transport,
      journal,
      solo: true,
      resume: false,
      now,
      waitMs: 10,
      checkMs: 20,
      abortAfterMs: 500,
      backoff: [10, 20],
      trace: { write: () => {} },
      warn: () => {},
      onUpdate: async (item) => delivered.push(item),
    })
    poller.start()
    await waitUntil(() => poller.status().lastPollOkAt > 0, 5_000)
    // Маркер отстал на 6 минут — отвечаем только на три последних.
    clock += 6 * 60_000
    await waitUntil(() => delivered.length >= 3, 5_000)
    await sleep(100) // пятому сообщению взяться неоткуда: шквала быть не должно
    await poller.stop()
    assert.equal(delivered.length, 3, `ответов ${delivered.length}, ждали 3`)
    for (let index = 0; index < 7; index += 1) {
      const record = await journal.read(`mid.g${index}`)
      assert.ok(record, `журнал для mid.g${index}`)
      assert.equal(record.stage, 'skipped', `mid.g${index} закрыт skipped`)
      assert.equal(record.reason, 'gap')
    }
    for (let index = 7; index < 10; index += 1) {
      const record = await journal.read(`mid.g${index}`)
      assert.equal(record.stage, 'received', `mid.g${index} обработан, не пропущен`)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('15. обрыв сторожа — тоже неудача: паузы 1→2→5 с и trace.poll.backoff', { timeout: 25_000 }, async () => {
  // Часы настоящие: сторож меряет длительность попытки, замороженный now её не растит.
  const aborts = []
  const transport = {
    getUpdates: ({ signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
    }),
  }
  const { poller, warnings, events } = setupPoller({
    transport,
    opts: {
      abortAfterMs: 120,
      checkMs: 20,
      backoff: [1_000, 2_000, 5_000],
      trace: {
        write: (event, detail) => {
          events.push({ event, detail })
          if (event === 'poll.abort') aborts.push(Date.now())
        },
      },
    },
  })
  poller.start()
  await waitUntil(() => aborts.length >= 3, 15_000)
  await poller.stop()
  const backoffs = events.filter((item) => item.event === 'poll.backoff').map((item) => item.detail.delayMs)
  assert.deepEqual(backoffs.slice(0, 3), [1_000, 2_000, 5_000], `паузы после обрыва: ${backoffs.join(',')}`)
  assert.ok(aborts[1] - aborts[0] >= 900, `интервал №2 ${aborts[1] - aborts[0]} мс — меньше 1 с`)
  assert.ok(aborts[2] - aborts[1] >= 1_800, `интервал №3 ${aborts[2] - aborts[1]} мс — меньше 2 с`)
  assert.equal(warnings.filter((item) => item.code === 'poll:abort').length, 1, 'один WARN на серию обрывов')
})

test('16. длинный ход 90 с — не пробуждение; настоящий скачок +6 ч — ровно одно', { timeout: 20_000 }, async () => {
  let clock = 6_000_000
  const now = () => clock
  let busy = false
  let handed = false
  const delivered = []
  const update = {
    update_type: 'message_created',
    timestamp: 4,
    message: { body: { mid: 'mid.long' }, recipient: { chat_id: '777' }, sender: { user_id: '123456789' } },
  }
  const transport = {
    getUpdates: async () => {
      if (handed) return { raw: { updates: [] } }
      handed = true
      return { raw: { updates: [update], marker: 11 } }
    },
  }
  const { poller, events } = setupPoller({
    transport,
    now,
    opts: {
      busy: () => busy,
      abortAfterMs: 200,
      waitMs: 10,
      onUpdate: async (item) => {
        delivered.push(item)
        // Ход агента идёт 90 секунд: часы прыгают, event loop занят работой.
        busy = true
        clock += 90_000
        await sleep(40)
        busy = false
      },
    },
  })
  poller.start()
  await waitUntil(() => delivered.length > 0)
  // Дать сторожу протикать после хода и убедиться, что ложного события нет.
  await sleep(150)
  assert.equal(events.filter((item) => item.event === 'wake.detected').length, 0, 'ход 90 с не считается сном')

  // Настоящий скачок: тик сторожа отстал на 6 часов при простое.
  clock += 6 * 60 * 60 * 1000
  await waitUntil(() => events.some((item) => item.event === 'wake.detected'))
  await poller.stop()
  assert.equal(events.filter((item) => item.event === 'wake.detected').length, 1, 'настоящее пробуждение — ровно одно')
})
