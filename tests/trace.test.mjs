import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createTrace } from '../lib/trace.mjs'

async function tempFile(name = 'trace.jsonl') {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'maxbot-trace-'))
  return { dir, file: path.join(dir, name) }
}

test('выключена: файла нет', async () => {
  const { dir, file } = await tempFile()
  try {
    const trace = createTrace({ file, enabled: false })
    trace.write('claim.win', { mid: 'm.1' })
    await trace.flush()
    await assert.rejects(stat(file), /ENOENT/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('включена: JSON-строки с ts/mid/pid/boot/event/detail', async () => {
  const { dir, file } = await tempFile()
  try {
    const trace = createTrace({ file, enabled: true, pid: 42, boot: 'boot-1' })
    trace.write('claim.win', { mid: 'm.1', chatId: '777' })
    trace.write('ack.sent', { mid: 'm.1', ackMid: 'a.1' })
    await trace.flush()
    const lines = (await readFile(file, 'utf8')).trim().split('\n')
    assert.equal(lines.length, 2)
    const first = JSON.parse(lines[0])
    assert.ok(first.ts)
    assert.equal(first.mid, 'm.1')
    assert.equal(first.pid, 42)
    assert.equal(first.boot, 'boot-1')
    assert.equal(first.event, 'claim.win')
    assert.equal(first.detail.chatId, '777')
    assert.equal(JSON.parse(lines[1]).event, 'ack.sent')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('сбой записи не бросает наружу (и зовёт onError)', async () => {
  const { dir } = await tempFile()
  try {
    await writeFile(path.join(dir, 'blocked'), 'not a dir')
    const bad = path.join(dir, 'blocked', 'trace.jsonl')
    const errors = []
    const trace = createTrace({ file: bad, enabled: true, onError: (error) => errors.push(error) })
    await assert.doesNotReject(async () => {
      trace.write('claim.win', { mid: 'm.1' })
      await trace.flush()
    })
    assert.equal(errors.length, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('ротация: при переполнении появляется trace.jsonl.1', async () => {
  const { dir, file } = await tempFile()
  try {
    const trace = createTrace({ file, enabled: true, maxBytes: 250 })
    for (let index = 0; index < 8; index += 1) trace.write('batch.received', { mid: `m.${index}`, n: index })
    await trace.flush()
    const current = (await readFile(file, 'utf8')).trim().split('\n')
    const previous = (await readFile(`${file}.1`, 'utf8')).trim().split('\n')
    assert.ok(current.length > 0)
    assert.ok(previous.length > 0)
    for (const line of [...current, ...previous]) JSON.parse(line)
    assert.ok((await stat(`${file}.1`)).size > 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
