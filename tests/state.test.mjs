import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { advanceMarker, createStateStore, parseState } from '../lib/state.mjs'

async function tempFile() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'maxbot-state-'))
  return { dir, file: path.join(dir, 'state.json') }
}

test('advanceMarker: только Math.max, не число — не двигает', () => {
  assert.equal(advanceMarker(10, 7), 10)
  assert.equal(advanceMarker(7, 10), 10)
  assert.equal(advanceMarker(null, 5), 5)
  assert.equal(advanceMarker(undefined, 5), 5)
  assert.equal(advanceMarker(5, null), 5)
  assert.equal(advanceMarker(null, null), null)
})

test('save: merge сохраняет commandsRev/model/bound/sessionId', async () => {
  const { dir, file } = await tempFile()
  try {
    await writeFile(file, JSON.stringify({ marker: 5, commandsRev: 'rev-1', model: 'm-1', bound: { sessionId: 's' }, sessionId: 's' }))
    const store = createStateStore({ file, isLeader: () => true })
    assert.equal(await store.save({ chatId: '777' }), true)
    const saved = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(saved.chatId, '777')
    assert.equal(saved.commandsRev, 'rev-1')
    assert.equal(saved.model, 'm-1')
    assert.deepEqual(saved.bound, { sessionId: 's' })
    assert.equal(saved.sessionId, 's')
    assert.equal(saved.marker, 5)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('save: маркер не откатывается даже при явной записи меньшего', async () => {
  const { dir, file } = await tempFile()
  try {
    const store = createStateStore({ file, isLeader: () => true })
    assert.equal(await store.setMarker(10), true)
    assert.equal(await store.setMarker(3), true)
    assert.equal(JSON.parse(await readFile(file, 'utf8')).marker, 10)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('save: не-вождь не пишет вовсе', async () => {
  const { dir, file } = await tempFile()
  try {
    const store = createStateStore({ file, isLeader: () => false })
    assert.equal(await store.save({ marker: 1 }), false)
    await assert.rejects(readFile(file, 'utf8'), /ENOENT/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('load: склеенный файл читается как первый объект, обрезанный — null, без сброса', async () => {
  const { dir, file } = await tempFile()
  try {
    const store = createStateStore({ file, isLeader: () => true })
    await writeFile(file, '{"marker":7,"commandsRev":"a"}{"marker":1,"commandsRev":"b"}')
    assert.deepEqual(await store.load(), { marker: 7, commandsRev: 'a' })
    await writeFile(file, '{"marker":7,"commandsRev":"a"')
    assert.equal(await store.load(), null)
    await writeFile(file, '')
    assert.equal(await store.load(), null)
    assert.equal(parseState('не json'), null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('load/save: поля с диска не теряются при записи новой партии', async () => {
  const { dir, file } = await tempFile()
  try {
    await writeFile(file, '{"marker": 9, "commandsRev": "rev-9", "model": "m-9"}')
    const store = createStateStore({ file, isLeader: () => true })
    const loaded = await store.load()
    assert.equal(loaded.commandsRev, 'rev-9')
    assert.equal(await store.save({ sessionId: 's-2' }), true)
    const saved = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(saved.commandsRev, 'rev-9')
    assert.equal(saved.model, 'm-9')
    assert.equal(saved.marker, 9)
    assert.equal(saved.sessionId, 's-2')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
