import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createJournal, JournalUnavailable } from '../lib/journal.mjs'

async function tempDir() {
  return mkdtemp(path.join(os.tmpdir(), 'maxbot-journal-'))
}

test('claim: O_EXCL — ровно одна заявка, вторая видит запись и не ход', async () => {
  const dir = await tempDir()
  try {
    const journal = createJournal({ dir })
    const first = await journal.claim('mid.1', { update: { body: { mid: 'mid.1' } }, chatId: '777' })
    const second = await journal.claim('mid.1')
    assert.equal(first.won, true)
    assert.equal(second.won, false)
    assert.equal(second.record.stage, 'received')
    assert.equal(second.record.pid, process.pid)
    assert.equal(first.record.attempts, 1)
    assert.equal(first.record.chatId, '777')
    assert.ok(Math.abs(first.record.at - Date.now()) < 5_000)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('стадии только вперёд, терминальная не переоткрывается', async () => {
  const dir = await tempDir()
  try {
    const journal = createJournal({ dir })
    await journal.claim('mid.1')
    assert.equal((await journal.stage('mid.1', 'ack', { ackMid: 'a.1' })).ok, true)
    assert.equal((await journal.stage('mid.1', 'thread', { sessionId: 's.1' })).ok, true)
    assert.equal((await journal.stage('mid.1', 'received')).ok, false)
    assert.equal((await journal.stage('mid.1', 'answered')).ok, true)
    assert.equal((await journal.stage('mid.1', 'failed')).ok, false)
    const record = await journal.read('mid.1')
    assert.equal(record.stage, 'answered')
    assert.equal(record.ackMid, 'a.1')
    assert.equal(record.sessionId, 's.1')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('failed — терминальная: после неё стадий нет', async () => {
  const dir = await tempDir()
  try {
    const journal = createJournal({ dir })
    await journal.claim('mid.9')
    assert.equal((await journal.stage('mid.9', 'failed', { reason: 'boom' })).ok, true)
    assert.equal((await journal.stage('mid.9', 'ack')).ok, false)
    assert.equal((await journal.bumpAttempt('mid.9')), null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('resume: received старше 40 с — retry, ack/thread — recover, молодые и терминальные — нет', async () => {
  const dir = await tempDir()
  try {
    // Записи прошлого экземпляра: pid, которого уже нет. Иначе (0.13.11)
    // запись с нашим pid — живой ход, и она сознательно не кандидат.
    const journal = createJournal({ dir, pid: 4_000_007 })
    const old = Date.now() - 41_000
    for (const [mid, stage, at] of [
      ['r.1', 'received', old],
      ['a.1', 'ack', old],
      ['t.1', 'thread', old],
      ['fresh', 'received', Date.now()],
      ['done', 'answered', old],
      ['fail', 'failed', old],
    ]) {
      await journal.claim(mid)
      if (stage !== 'received') await journal.stage(mid, stage)
      if (at !== Date.now()) {
        const record = await journal.read(mid)
        record.at = at
        const file = path.join(dir, `${mid}.json`)
        await writeFile(file, JSON.stringify(record))
      }
    }
    const candidates = await journal.resumeCandidates()
    const byMid = Object.fromEntries(candidates.map((c) => [c.mid, c.action]))
    assert.deepEqual(byMid, { 'r.1': 'retry', 'a.1': 'recover', 't.1': 'recover' })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('resume: исчерпанные attempts — giveup, bumpAttempt считает', async () => {
  const dir = await tempDir()
  try {
    const journal = createJournal({ dir, maxAttempts: 2, pid: 4_000_007 })
    await journal.claim('mid.g')
    const updated = await journal.bumpAttempt('mid.g')
    assert.equal(updated.attempts, 2)
    const record = await journal.read('mid.g')
    record.at = Date.now() - 41_000
    await writeFile(path.join(dir, 'mid.g.json'), JSON.stringify(record))
    const candidates = await journal.resumeCandidates()
    assert.equal(candidates.length, 1)
    assert.equal(candidates[0].action, 'giveup')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('битый файл журнала: read → null, повторный claim не выигрывает (fail-closed)', async () => {
  const dir = await tempDir()
  try {
    const journal = createJournal({ dir })
    await journal.claim('mid.b')
    await writeFile(path.join(dir, 'mid.b.json'), '{"stage": ')
    assert.equal(await journal.read('mid.b'), null)
    const again = await journal.claim('mid.b')
    assert.equal(again.won, false)
    assert.equal(again.record, null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('read-only каталог: claim → JournalUnavailable, а не тихий пропуск', async () => {
  const dir = await tempDir()
  const sub = path.join(dir, 'ro')
  await mkdir(sub)
  await chmod(sub, 0o500)
  try {
    const journal = createJournal({ dir: sub })
    await assert.rejects(journal.claim('mid.1'), (error) => error instanceof JournalUnavailable && error.code === 'JOURNAL_UNWRITABLE')
  } finally {
    await chmod(sub, 0o700)
    await rm(dir, { recursive: true, force: true })
  }
})

test('prune: старые записи удаляются, свежие остаются', async () => {
  const dir = await tempDir()
  try {
    const journal = createJournal({ dir, maxAgeMs: 1_000 })
    await journal.claim('old')
    await journal.claim('new')
    const oldRecord = await journal.read('old')
    oldRecord.at = Date.now() - 5_000
    await writeFile(path.join(dir, 'old.json'), JSON.stringify(oldRecord))
    const { removed } = await journal.prune()
    assert.deepEqual(removed, ['old.json'])
    assert.ok(await journal.read('new'))
    assert.equal(await journal.read('old'), null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('ключ: mid с недопустимыми символами не выходит из каталога', async () => {
  const dir = await tempDir()
  try {
    const journal = createJournal({ dir })
    const result = await journal.claim('../../evil/mid')
    assert.equal(result.won, true)
    assert.doesNotMatch(result.key, /\//)
    assert.ok((await readFile(path.join(dir, `${result.key}.json`), 'utf8')).includes('evil'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('skipped: терминальная стадия с причиной gap, восстановление её не видит', async () => {
  const dir = await tempDir()
  try {
    const journal = createJournal({ dir })
    await journal.claim('mid.gap', { update: { body: { mid: 'mid.gap' } } })
    const result = await journal.stage('mid.gap', 'skipped', { reason: 'gap' })
    assert.equal(result.ok, true)
    const record = await journal.read('mid.gap')
    assert.equal(record.stage, 'skipped')
    assert.equal(record.reason, 'gap')
    // Терминальная: ни вперёд, ни назад.
    assert.equal((await journal.stage('mid.gap', 'ack')).ok, false)
    assert.equal((await journal.stage('mid.gap', 'failed')).ok, false)
    // Даже состаренная запись не попадает в кандидаты восстановления.
    assert.deepEqual(await journal.resumeCandidates(record.at + 10 * 60_000, { staleMs: 1 }), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
