import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { claimEvent, eventKey } from '../lib/claim.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))

function claimInChild(dir, key) {
  return new Promise((resolve, reject) => {
    const code = `import { claimEvent } from ${JSON.stringify(path.join(here, '../lib/claim.mjs'))};
console.log(String(await claimEvent(${JSON.stringify(dir)}, ${JSON.stringify(key)})))`
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', (chunk) => { out += chunk })
    child.stderr.on('data', (chunk) => { err += chunk })
    child.on('error', reject)
    child.on('close', () => resolve({ ok: out.trim() === 'true', err }))
  })
}

test('ключ берётся из mid и не зависит от timestamp', () => {
  const first = eventKey({ update_type: 'message_created', timestamp: 1, message: { body: { mid: 'mid.42' } } })
  const second = eventKey({ update_type: 'message_created', timestamp: 2, message: { body: { mid: 'mid.42' } } })
  assert.equal(first, 'mid.42')
  assert.equal(first, second, 'повторная доставка даёт тот же ключ')
})

test('ключ без mid остаётся стабильным по чату и отправителю', () => {
  const key = eventKey({ update_type: 'message_created', message: { chat_id: 7, sender: { user_id: 9 }, timestamp: 100 } })
  assert.match(key, /^message_created:7:9:/)
})

test('одно событие берёт только один процесс', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'claim-'))
  try {
    const [a, b] = await Promise.all([claimInChild(dir, 'mid.77'), claimInChild(dir, 'mid.77')])
    const winners = [a, b].filter((row) => row.ok)
    assert.equal(winners.length, 1, `заявку должен взять один: ${JSON.stringify([a, b])}`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('повторная заявка в том же процессе не проходит', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'claim-'))
  try {
    assert.equal(await claimEvent(dir, 'mid.1'), true)
    assert.equal(await claimEvent(dir, 'mid.1'), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
