import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createLeader } from '../lib/leader.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const worker = path.join(here, 'fixtures', 'leader_worker.mjs')

function run(file, rounds) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [worker, file, String(rounds)], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', (chunk) => { out += chunk })
    child.stderr.on('data', (chunk) => { err += chunk })
    child.on('error', reject)
    child.on('close', () => {
      try {
        resolve(JSON.parse(out.trim().split('\n').pop()))
      } catch {
        reject(new Error(`воркер не ответил: ${out} ${err}`))
      }
    })
  })
}

test('два процесса — один вождь', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'leader-'))
  const file = path.join(dir, 'leader.json')
  try {
    const [a, b] = await Promise.all([run(file, 12), run(file, 12)])
    const winners = [a, b].filter((row) => row.wins > 0)
    assert.equal(winners.length, 1, `вождей должно быть один, пришли ${JSON.stringify([a, b])}`)
    assert.ok(winners[0].wins >= 11, `вождь должен держать замок, побед ${winners[0].wins}`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('мёртвый вождь отдаёт замок', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'leader-'))
  const file = path.join(dir, 'leader.json')
  try {
    await writeFile(file, JSON.stringify({ pid: 999_999_999, at: Date.now() }))
    const leader = createLeader({ file })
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
    const other = createLeader({ file, pid: process.pid + 1, alive: () => true })
    assert.equal(await other.ensure(), false, 'живой чужой замок не перехватывается')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('нечитаемый замок не сносится', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'leader-'))
  const file = path.join(dir, 'leader.json')
  try {
    await writeFile(file, '{"pid": 1, "at"')
    const leader = createLeader({ file })
    assert.equal(await leader.ensure(), false, 'полузапись означает «идёт запись», ждём')
    assert.equal(await readFile(file, 'utf8'), '{"pid": 1, "at"', 'чужой замок не тронут')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('незаписываемый замок не блокирует одиночный экземпляр', async () => {
  const leader = createLeader({ file: path.join(tmpdir(), 'нет-такого-каталога', 'leader.json') })
  assert.equal(await leader.ensure(), true, 'без замка экземпляр всё равно опрашивает')
})
