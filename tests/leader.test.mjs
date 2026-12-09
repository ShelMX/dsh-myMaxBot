import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import { LeaseUnavailable, createLease } from '../lib/lease.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const worker = path.join(here, 'fixtures', 'leader_worker.mjs')

function start(file, rounds, go) {
  const child = spawn(process.execPath, [worker, file, String(rounds), go], { stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  let err = ''
  let readyResolve
  const ready = new Promise((resolve) => { readyResolve = resolve })
  child.stdout.on('data', (chunk) => {
    out += chunk
    if (out.includes('ready')) readyResolve()
  })
  child.stderr.on('data', (chunk) => { err += chunk })
  const done = new Promise((resolve, reject) => {
    child.on('error', reject)
    child.on('close', () => {
      try {
        resolve(JSON.parse(out.trim().split('\n').pop()))
      } catch {
        reject(new Error(`воркер не ответил: ${out} ${err}`))
      }
    })
  })
  return { ready, done }
}

test('два процесса — взаимное исключение во времени, а не один победитель', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'leader-'))
  const file = path.join(dir, 'leader.json')
  const go = path.join(dir, 'go')
  try {
    // Барьер: оба процесса стартуют и только потом бьются за замок. Без него
    // под нагрузкой второй мог подняться уже после выхода первого и забрать
    // опустевший замок — тест ловил не гонку, а медленный spawn.
    const a = start(file, 12, go)
    const b = start(file, 12, go)
    await Promise.all([a.ready, b.ready])
    await writeFile(go, '')
    const [ra, rb] = await Promise.all([a.done, b.done])
    // Дефект, который ловил прежний assert: после выхода первого процесса
    // второй законно забирает замок (pid-dead) и «побеждает» — это передача
    // лидерства, а не два вождя. Настоящий инвариант — нет перекрытия
    // интервалов держания.
    const all = [
      ...ra.intervals.map((interval) => ({ ...interval, pid: ra.pid })),
      ...rb.intervals.map((interval) => ({ ...interval, pid: rb.pid })),
    ]
    assert.ok(all.length > 0, `оба процесса остались без замка: ${JSON.stringify([ra, rb])}`)
    for (let i = 0; i < all.length; i += 1) {
      for (let j = i + 1; j < all.length; j += 1) {
        const left = all[i]
        const right = all[j]
        if (left.pid === right.pid) continue
        const overlap = left.from < right.to && right.from < left.to
        assert.ok(!overlap, `два держателя одновременно: ${JSON.stringify([left, right])}`)
      }
    }
    assert.ok(ra.wins + rb.wins > 0, 'никто не выиграл ни одного круга')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('мёртвый вождь отдаёт замок', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'leader-'))
  const file = path.join(dir, 'leader.json')
  try {
    await writeFile(file, JSON.stringify({ pid: 999_999_999, at: Date.now() }))
    const leader = createLease({ file })
    assert.equal(await leader.ensure(), true, 'замок мёртвого pid обязан перейти')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('свежий живой замок не отдаётся', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'leader-'))
  const file = path.join(dir, 'leader.json')
  try {
    await writeFile(file, JSON.stringify({ pid: process.pid, at: Date.now() }))
    const other = createLease({ file, pid: process.pid + 1, alive: () => true })
    assert.equal(await other.ensure(), false, 'живой чужой замок не перехватывается')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('битый замок забирается (политика 0.13.9: полузапись не блокирует)', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'leader-'))
  const file = path.join(dir, 'leader.json')
  try {
    await writeFile(file, '{"pid": 1, "at"')
    const leader = createLease({ file })
    assert.equal(await leader.ensure(), true, 'битый замок не должен держать опрос вечно')
    const record = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(record.pid, process.pid, 'замок переписан нашим pid')
    assert.equal(record.v, 2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('pid переиспользован (boot чужой) — ждём до staleLimit', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'leader-'))
  const file = path.join(dir, 'leader.json')
  try {
    await writeFile(file, JSON.stringify({ v: 2, pid: process.pid, boot: 'foreign', startedAt: 1, at: Date.now() }))
    const other = createLease({ file, pid: process.pid, boot: 'mine', alive: () => true, sameProcess: () => false })
    assert.equal(await other.ensure(), false, 'чужой boot при живом pid — ждать протухания')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('незаписываемый каталог — fail-closed (а не fail-open)', async () => {
  // Прежний тест требовал ensure() === true: без замка экземпляр всё равно
  // опрашивал. Это и давало 9 опросов на один апдейт. Теперь нет каталога —
  // нет записи, нет опроса: LeaseUnavailable с кодом LOCK_UNWRITABLE.
  const dir = await mkdtemp(path.join(tmpdir(), 'leader-ro-'))
  await chmod(dir, 0o555)
  try {
    const leader = createLease({ file: path.join(dir, 'leader.json') })
    await assert.rejects(
      () => leader.ensure(),
      (error) => error instanceof LeaseUnavailable && error.code === 'LOCK_UNWRITABLE',
    )
  } finally {
    await chmod(dir, 0o755)
    await rm(dir, { recursive: true, force: true })
  }
})
