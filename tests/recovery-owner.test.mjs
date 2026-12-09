import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createJournal } from '../lib/journal.mjs'
import { createPoller } from '../lib/poller.mjs'

/**
 * 0.13.11, T1/T2/T3: у записи журнала есть владелец, и восстановление
 * не трогает чужой живой ход.
 *
 * Живой дефект: ход агента или ожидание в очереди дольше 40 с объявлялись
 * «зависанием» — второй экземпляр плагина в том же процессе (Desktop грузит
 * плагин на окно) переотправлял сообщение (`received` → retry) или ставил
 * ложное `failed` с `reason=resume-recover` (`ack`/`thread` → recover), а
 * ответ терялся. Здесь — тесты владельца записи и поведения при живом ходе.
 */

const STALE_MS = 40_000
const STARTED_AT = 1_700_000_000_000

async function tempDir() {
  return mkdtemp(path.join(os.tmpdir(), 'maxbot-owner-'))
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

function tracer(events) {
  return { write: (event, detail) => events.push({ event, detail }) }
}

/**
 * Запись «прошлого экземпляра»: pid, которого нет, и старый at. Стадии
 * проставляет тот же прошлый экземпляр — `stage` обновляет владельца записи.
 */
async function makeForeignRecord(dir, mid, { stage = 'received', ageMs = 10 * 60_000, attempts } = {}) {
  const foreign = createJournal({ dir, pid: 4_000_007, startedAt: STARTED_AT })
  const claimed = await foreign.claim(mid, { update: { message: { body: { mid } } } })
  assert.equal(claimed.won, true)
  if (stage !== 'received') await foreign.stage(mid, stage)
  const record = await foreign.read(mid)
  record.at = Date.now() - ageMs
  if (attempts !== undefined) record.attempts = attempts
  await writeFile(path.join(dir, `${mid}.json`), JSON.stringify(record))
  return record
}

test('T1: claim/stage/bumpAttempt пишут владельца (pid, boot, startedAt) и обновляют его', async () => {
  const dir = await tempDir()
  try {
    const journal = createJournal({ dir, boot: 'boot-a', startedAt: STARTED_AT })
    const claimed = await journal.claim('mid.owner', { update: { message: { body: { mid: 'mid.owner' } } } })
    assert.equal(claimed.record.pid, process.pid)
    assert.equal(claimed.record.boot, 'boot-a')
    assert.equal(claimed.record.startedAt, STARTED_AT)
    const staged = await journal.stage('mid.owner', 'ack', { ackMid: 'ack.1' })
    assert.equal(staged.record.pid, process.pid)
    assert.equal(staged.record.boot, 'boot-a')
    assert.equal(staged.record.startedAt, STARTED_AT)
    const bumped = await journal.bumpAttempt('mid.owner')
    assert.equal(bumped.boot, 'boot-a')
    assert.equal(bumped.startedAt, STARTED_AT)
    // Запись 0.13.10 без владельца: стадии работают и восстанавливают поля.
    await writeFile(path.join(dir, 'mid.legacy-stage.json'), JSON.stringify({
      v: 1, mid: 'mid.legacy-stage', stage: 'received', attempts: 1, at: Date.now(),
    }))
    const legacyStaged = await journal.stage('mid.legacy-stage', 'ack')
    assert.equal(legacyStaged.ok, true)
    assert.equal(legacyStaged.record.pid, process.pid)
    assert.equal(legacyStaged.record.boot, 'boot-a')
    assert.equal(legacyStaged.record.startedAt, STARTED_AT)
    const legacyBumped = await journal.bumpAttempt('mid.legacy-stage')
    assert.equal(legacyBumped.attempts, 2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('T2а: запись своего pid и возрастом 10 минут — не кандидат (ход может идти 15 минут)', async () => {
  const dir = await tempDir()
  try {
    const journal = createJournal({ dir, startedAt: STARTED_AT })
    await journal.claim('mid.live', { update: { message: { body: { mid: 'mid.live' } } } })
    const record = await journal.read('mid.live')
    record.at = Date.now() - 10 * 60_000
    await writeFile(path.join(dir, 'mid.live.json'), JSON.stringify(record))
    assert.deepEqual(await journal.resumeCandidates(Date.now(), { staleMs: STALE_MS }), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('T2б: запись мёртвого pid — кандидат (retry/recover по стадии)', async () => {
  const dir = await tempDir()
  try {
    const journal = createJournal({ dir, startedAt: STARTED_AT })
    await makeForeignRecord(dir, 'mid.dead-r', { stage: 'received' })
    await makeForeignRecord(dir, 'mid.dead-a', { stage: 'ack' })
    const byMid = Object.fromEntries((await journal.resumeCandidates(Date.now())).map((c) => [c.mid, c.action]))
    assert.deepEqual(byMid, { 'mid.dead-r': 'retry', 'mid.dead-a': 'recover' })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('T2б: pid жив, но startedAt не совпал — чужой процесс с переиспользованным pid, кандидат', async () => {
  const dir = await tempDir()
  try {
    const journal = createJournal({ dir, pid: 4242, startedAt: STARTED_AT, alive: () => true, sameProcess: () => false })
    await journal.claim('mid.reused', { update: { message: { body: { mid: 'mid.reused' } } } })
    const record = await journal.read('mid.reused')
    record.at = Date.now() - STALE_MS - 1_000
    await writeFile(path.join(dir, 'mid.reused.json'), JSON.stringify(record))
    assert.deepEqual((await journal.resumeCandidates()).map((c) => c.action), ['retry'])
    // А если старт совпал — владелец жив, запись не трогаем.
    const live = createJournal({ dir, pid: 4242, startedAt: STARTED_AT, alive: () => true, sameProcess: () => true })
    assert.deepEqual(await live.resumeCandidates(), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('T2в: старая запись без pid/startedAt (до 0.13.11) — кандидат, а свежая — нет', async () => {
  const dir = await tempDir()
  try {
    const journal = createJournal({ dir })
    const legacy = { v: 1, mid: 'mid.legacy', stage: 'received', attempts: 1, at: Date.now() - STALE_MS - 1_000 }
    const fresh = { v: 1, mid: 'mid.fresh', stage: 'received', attempts: 1, at: Date.now() }
    await writeFile(path.join(dir, 'mid.legacy.json'), JSON.stringify(legacy))
    await writeFile(path.join(dir, 'mid.fresh.json'), JSON.stringify(fresh))
    const candidates = await journal.resumeCandidates()
    assert.deepEqual(candidates.map((c) => c.mid), ['mid.legacy'])
    assert.equal(candidates[0].action, 'retry')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('T2г: giveup по attempts >= maxAttempts для записей прошлого экземпляра сохраняется', async () => {
  const dir = await tempDir()
  try {
    const journal = createJournal({ dir, maxAttempts: 2, startedAt: STARTED_AT })
    await makeForeignRecord(dir, 'mid.giveup', { attempts: 2 })
    const candidates = await journal.resumeCandidates()
    assert.equal(candidates.length, 1)
    assert.equal(candidates[0].action, 'giveup')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

/* ------------------------------------------------------------------ */
/* T3: поведение на уровне poller — второй экземпляр не дублирует ход. */
/* ------------------------------------------------------------------ */

/**
 * Два экземпляра плагина в одном процессе (Desktop грузит плагин на окно):
 * A взял сообщение и держит ход, B в это время тикает `resumeOnce` раз в 60 с
 * (три тика = три минуты). Старый код переотправлял запись A; новый видит
 * живого владельца (тот же pid) и не трогает её.
 */
function twoInstances({ journal, clock, events, update, onA, onB, recovered = [] }) {
  const transportA = recorder(() => ({ raw: { updates: [update], marker: 1 } }))
  const transportB = recorder(() => ({ raw: { updates: [], marker: 1 } }))
  const base = {
    journal,
    trace: tracer(events),
    solo: true,
    now: () => clock.value,
    waitMs: 1,
    checkMs: 5,
    resumeAfterMs: STALE_MS,
    resumeEveryMs: 60_000,
  }
  return {
    a: createPoller({ ...base, transport: transportA, resume: false, onUpdate: onA }),
    b: createPoller({
      ...base,
      transport: transportB,
      onUpdate: onB,
      onRecover: async (candidate) => { recovered.push(candidate.mid) },
    }),
  }
}

function tickClock(clock, ms) {
  clock.value += ms
}

/**
 * Таймеры poller'а (`sleep`, сторож) намеренно `unref()`-нуты — в живом
 * приложении цикл держит сокет. В тесте без сокета ref'-нутый интервал нужен,
 * чтобы `tickOnce` вообще мог пережить `sleep(waitMs)` и не встал навсегда.
 */
function keepAlive() {
  const timer = setInterval(() => {}, 1_000)
  return () => clearInterval(timer)
}

test('T3а: ход в ack 3 минуты — onUpdate ровно один раз, журнал answered, без answer.fail', async () => {
  const dir = await tempDir()
  const clock = { value: 1_000_000 }
  const journal = createJournal({ dir, now: () => clock.value })
  const events = []
  const callsA = []
  const callsB = []
  const recovered = []
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let ackDone
  const ackReady = new Promise((resolve) => { ackDone = resolve })
  let aTick = null
  const stopKeepAlive = keepAlive()
  try {
    const { a, b } = twoInstances({
      journal,
      clock,
      events,
      recovered,
      update: { message: { body: { mid: 'mid.ack-long' } } },
      onA: async () => {
        callsA.push('a')
        await journal.stage('mid.ack-long', 'ack', { ackMid: 'ack.1' })
        ackDone()
        await gate
        await journal.stage('mid.ack-long', 'answered')
      },
      onB: async () => { callsB.push('b') },
    })
    aTick = a.tickOnce()
    await ackReady
    assert.equal((await journal.read('mid.ack-long')).stage, 'ack')
    for (let tick = 1; tick <= 3; tick += 1) {
      tickClock(clock, 60_000)
      await b.tickOnce()
      assert.equal(callsA.length, 1, `тик ${tick}: onUpdate не переотправлен`)
      assert.equal(callsB.length, 0, `тик ${tick}: второй экземпляр не взял ход`)
      assert.deepEqual(recovered, [], `тик ${tick}: ложного recover нет`)
    }
    release()
    await aTick
    aTick = null
    const record = await journal.read('mid.ack-long')
    assert.equal(record.stage, 'answered')
    assert.equal(record.attempts, 1)
    assert.equal(events.filter((e) => e.event === 'answer.fail' && e.detail?.reason === 'resume-recover').length, 0)
  } finally {
    release()
    if (aTick) await aTick.catch(() => {})
    stopKeepAlive()
    await rm(dir, { recursive: true, force: true })
  }
})

test('T3б: сообщение в очереди (received) не получает второй onUpdate от второго экземпляра', async () => {
  const dir = await tempDir()
  const clock = { value: 1_000_000 }
  const journal = createJournal({ dir, now: () => clock.value })
  const events = []
  const callsA = []
  const callsB = []
  const recovered = []
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let started
  const startedP = new Promise((resolve) => { started = resolve })
  let aTick = null
  const stopKeepAlive = keepAlive()
  try {
    const { a, b } = twoInstances({
      journal,
      clock,
      events,
      recovered,
      update: { message: { body: { mid: 'mid.queued' } } },
      onA: async () => {
        callsA.push('a')
        started()
        await gate
        await journal.stage('mid.queued', 'answered')
      },
      onB: async () => { callsB.push('b') },
    })
    aTick = a.tickOnce()
    await startedP
    assert.equal((await journal.read('mid.queued')).stage, 'received')
    for (let tick = 1; tick <= 3; tick += 1) {
      tickClock(clock, 60_000)
      await b.tickOnce()
    }
    assert.equal(callsA.length, 1)
    assert.equal(callsB.length, 0, 'второй onUpdate — это второй ход')
    assert.deepEqual(recovered, [])
    assert.equal(events.filter((e) => e.event === 'claim.retry').length, 0)
    release()
    await aTick
    aTick = null
    const record = await journal.read('mid.queued')
    assert.equal(record.stage, 'answered')
    assert.equal(record.attempts, 1)
  } finally {
    release()
    if (aTick) await aTick.catch(() => {})
    stopKeepAlive()
    await rm(dir, { recursive: true, force: true })
  }
})
