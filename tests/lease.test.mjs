import { spawn } from 'node:child_process'
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { createLease, LeaseUnavailable, LEASE_VERSION } from '../lib/lease.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const HOLDER = path.join(HERE, 'fixtures', 'lease_holder.mjs')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function tempDir() {
  return mkdtemp(path.join(os.tmpdir(), 'maxbot-lease-'))
}

async function readLock(file) {
  return JSON.parse(await readFile(file, 'utf8'))
}

function holder(file, ms, extraEnv = {}) {
  const child = spawn(process.execPath, [HOLDER, file, String(ms)], {
    env: { ...process.env, ...extraEnv },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const first = new Promise((resolve, reject) => {
    const lines = createInterface({ input: child.stdout })
    lines.once('line', (line) => {
      try {
        resolve(JSON.parse(line))
      } catch (error) {
        reject(error)
      }
      lines.close()
    })
  })
  const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)))
  return { child, first, exited }
}

test('v2: замок создаётся с полями v/pid/boot/startedAt/at и boot стабилен', async () => {
  const dir = await tempDir()
  try {
    const file = path.join(dir, 'leader.json')
    const lease = createLease({ file, heartbeat: false })
    assert.equal(await lease.ensure(), true)
    const lock = await readLock(file)
    assert.equal(lock.v, LEASE_VERSION)
    assert.equal(lock.pid, process.pid)
    assert.match(lock.boot, /^[0-9a-f]{12}$/)
    assert.equal(lock.boot, lease.boot)
    assert.ok(Number.isFinite(lock.startedAt) && lock.startedAt > 0)
    assert.ok(Math.abs(lock.at - Date.now()) < 5_000)
    assert.ok(lease.heldAt() > 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('v2: второй экземпляр в том же процессе ждёт (boot чужой)', async () => {
  const dir = await tempDir()
  try {
    const file = path.join(dir, 'leader.json')
    const first = createLease({ file, heartbeat: false })
    const second = createLease({ file, heartbeat: false })
    assert.equal(await first.ensure(), true)
    assert.equal(await second.ensure(), false)
    assert.equal(second.heldAt(), 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('heartbeat: без единого вызова ensure `at` растёт — таймер живёт сам', { timeout: 25_000 }, async () => {
  const dir = await tempDir()
  const { first, exited } = holder(path.join(dir, 'leader.json'), 12_000, { HEARTBEAT_MS: '1000' })
  try {
    const started = await first
    assert.equal(started.ok, true)
    const at1 = (await readLock(path.join(dir, 'leader.json'))).at
    await sleep(11_000)
    const at2 = (await readLock(path.join(dir, 'leader.json'))).at
    assert.ok(at2 - at1 >= 5_000, `at должен продлеваться: ${at1} -> ${at2}`)
    const other = createLease({ file: path.join(dir, 'leader.json'), heartbeat: false })
    assert.equal(await other.ensure(), false)
    await exited
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('heartbeat: без него аренда протухает по ttl/staleLimit и её забирают', { timeout: 15_000 }, async () => {
  const dir = await tempDir()
  const file = path.join(dir, 'leader.json')
  const child = holder(file, 3_200, { HEARTBEAT_MS: 'off', TTL: '800', STALE: '2000' })
  try {
    assert.equal((await child.first).ok, true)
    const early = createLease({ file, heartbeat: false, ttl: 800, staleLimit: 2000 })
    assert.equal(await early.ensure(), false)
    await sleep(3_000)
    const late = createLease({ file, heartbeat: false, ttl: 800, staleLimit: 2000 })
    assert.equal(await late.ensure(), true)
    assert.equal(await late.drop(), true)
    await child.exited
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('staleLimit: замок живого pid старше 240 с забирается', async () => {
  const dir = await tempDir()
  try {
    const file = path.join(dir, 'leader.json')
    await writeFile(file, JSON.stringify({ v: 2, pid: 999_999, boot: 'x', startedAt: Date.now(), at: Date.now() - 241_000 }))
    const lease = createLease({ file, heartbeat: false, alive: () => true })
    assert.equal(await lease.ensure(), true)
    assert.equal((await readLock(file)).pid, process.pid)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('v1: мёртвый pid и pid 0 забираются', async () => {
  const dir = await tempDir()
  try {
    const file = path.join(dir, 'leader.json')
    await writeFile(file, JSON.stringify({ pid: 999_999, at: Date.now() }))
    const dead = createLease({ file, heartbeat: false })
    assert.equal(await dead.ensure(), true)
    assert.equal(await dead.drop(), true)

    await writeFile(file, JSON.stringify({ pid: 0, at: Date.now() }))
    const zero = createLease({ file, heartbeat: false })
    assert.equal(await zero.ensure(), true)
    await zero.drop()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('v1: живой pid со свежим at — ждём', async () => {
  const dir = await tempDir()
  const child = holder(path.join(dir, 'leader.json'), 5_000)
  try {
    const pid = (await child.first).pid
    const file = path.join(dir, 'other.json')
    await writeFile(file, JSON.stringify({ pid, at: Date.now() }))
    const lease = createLease({ file, heartbeat: false })
    assert.equal(await lease.ensure(), false)
  } finally {
    await child.exited
    await rm(dir, { recursive: true, force: true })
  }
})

test('битый файл замка забирается и переписывается в v2', async () => {
  const dir = await tempDir()
  try {
    const file = path.join(dir, 'leader.json')
    await writeFile(file, '{"pid": 42, "at": ')
    const lease = createLease({ file, heartbeat: false })
    assert.equal(await lease.ensure(), true)
    const lock = await readLock(file)
    assert.equal(lock.v, LEASE_VERSION)
    assert.equal(lock.pid, process.pid)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('pid переиспользован: свежий at — ждём, старый — забираем', async () => {
  const dir = await tempDir()
  const child = holder(path.join(dir, 'leader.json'), 4_000)
  try {
    const pid = (await child.first).pid
    const file = path.join(dir, 'reuse.json')
    const other = { v: 2, pid, boot: 'foreign', startedAt: Date.now() - 3_600_000 }
    await writeFile(file, JSON.stringify({ ...other, at: Date.now() }))
    const wait = createLease({ file, heartbeat: false, alive: () => true, sameProcess: () => false })
    assert.equal(await wait.ensure(), false)

    await writeFile(file, JSON.stringify({ ...other, at: Date.now() - 241_000 }))
    const take = createLease({ file, heartbeat: false, alive: () => true, sameProcess: () => false })
    assert.equal(await take.ensure(), true)
    await take.drop()
  } finally {
    await child.exited
    await rm(dir, { recursive: true, force: true })
  }
})

test('drop: свой замок отпускается (pid 0), чужой не трогается', async () => {
  const dir = await tempDir()
  try {
    const file = path.join(dir, 'leader.json')
    const lease = createLease({ file, heartbeat: false })
    assert.equal(await lease.ensure(), true)
    assert.equal(await lease.drop(), true)
    assert.equal((await readLock(file)).pid, 0)
    assert.equal(lease.heldAt(), 0)

    const other = createLease({ file, heartbeat: false })
    assert.equal(await other.ensure(), true)
    const stranger = createLease({ file, heartbeat: false })
    assert.equal(await stranger.drop(), false)
    assert.equal((await readLock(file)).pid, other.pid)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('onLost: замок забрали — продление замечает потерю и зовёт колбэк', async () => {
  const dir = await tempDir()
  try {
    const file = path.join(dir, 'leader.json')
    const lost = []
    const lease = createLease({ file, heartbeat: false })
    lease.onLost((info) => lost.push(info))
    assert.equal(await lease.ensure(), true)
    await writeFile(file, JSON.stringify({ v: 2, pid: 123_456, boot: 'thief', startedAt: Date.now(), at: Date.now() }))
    assert.equal(await lease.ensure(), false)
    assert.equal(lost.length, 1)
    assert.equal(lost[0].reason, 'foreign-lock')
    assert.equal(lease.heldAt(), 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('read-only каталог: LeaseUnavailable, а не молчаливый true', async () => {
  const dir = await tempDir()
  const sub = path.join(dir, 'ro')
  await mkdir(sub)
  await chmod(sub, 0o500)
  try {
    const lease = createLease({ file: path.join(sub, 'leader.json'), heartbeat: false })
    await assert.rejects(lease.ensure(), (error) => error instanceof LeaseUnavailable && error.code === 'LOCK_UNWRITABLE')
  } finally {
    await chmod(sub, 0o700)
    await rm(dir, { recursive: true, force: true })
  }
})

test('отсутствующий каталог: LeaseUnavailable (fail-closed)', async () => {
  const dir = await tempDir()
  try {
    const lease = createLease({ file: path.join(dir, 'nope', 'leader.json'), heartbeat: false })
    await assert.rejects(lease.ensure(), (error) => error.code === 'LOCK_UNWRITABLE')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
