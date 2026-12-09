import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import zlib from 'node:zlib'

import { decodeZstdFrames, pageEvents, parseEventRows } from '../index.js'

/**
 * 0.13.11, T4: лог сессии — склеенные zstd-фреймы, а не один.
 *
 * Живой файл DSH: 109 фреймов / 257 записей (на большом — 25 027 фреймов),
 * `zstdDecompressSync` и потоковый декомпрессор отдают только 1 запись.
 * `pageEvents` систематически видел первый фрейм: `startedSeq` занижался,
 * карточки и вложения собирались частично. Теперь границы фреймов ищутся по
 * структуре (RFC 8878), каждый распаковывается отдельно.
 */

function frame(records) {
  return zlib.zstdCompressSync(Buffer.from(records.map((line) => `${JSON.stringify(line)}\n`).join('')))
}

function records(from, to) {
  const rows = []
  for (let seq = from; seq <= to; seq += 1) {
    rows.push({ seq, type: 'event', data: { n: seq } })
  }
  return rows
}

async function tempDir() {
  return mkdtemp(path.join(os.tmpdir(), 'maxbot-session-log-'))
}

async function writeSessionLog(root, sessionId, chunks, { project = '--test-project--' } = {}) {
  const dir = path.join(root, project, sessionId)
  await mkdir(dir, { recursive: true })
  const file = path.join(dir, 'session.v4.jsonl.zstd')
  await writeFile(file, Buffer.concat(chunks))
  return file
}

function textOf(buffer) {
  return buffer.toString('utf8')
}

test('T4а: три фрейма по 2–3 записи — все записи и в порядке', async () => {
  const dir = await tempDir()
  try {
    const all = [...records(1, 3), ...records(4, 5), ...records(6, 8)]
    const file = path.join(dir, 'three.zstd')
    await writeFile(file, Buffer.concat([
      frame(all.slice(0, 3)),
      frame(all.slice(3, 5)),
      frame(all.slice(5)),
    ]))
    const rows = parseEventRows(textOf(decodeZstdFrames(fs.readFileSync(file))))
    assert.deepEqual(rows.map((row) => row.seq), [1, 2, 3, 4, 5, 6, 7, 8])
    assert.equal(rows[0].data.n, 1)
    assert.equal(rows.at(-1).data.n, 8)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('T4б: один фрейм — как раньше (один zstdDecompressSync)', async () => {
  const dir = await tempDir()
  try {
    const all = records(1, 3)
    const single = frame(all)
    const file = path.join(dir, 'one.zstd')
    await writeFile(file, single)
    const rows = parseEventRows(textOf(decodeZstdFrames(fs.readFileSync(file))))
    assert.deepEqual(rows.map((row) => row.seq), [1, 2, 3])
    // Совпадение с прежним поведением на одном фрейме.
    const old = zlib.zstdDecompressSync(fs.readFileSync(file)).toString('utf8')
    assert.deepEqual(rows, parseEventRows(old))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('T4в: обрезанный последний фрейм — предыдущие записи, без исключения', async () => {
  const dir = await tempDir()
  try {
    const first = frame(records(1, 2))
    const second = frame(records(3, 4))
    const truncated = frame(records(5, 9)).subarray(0, 12)
    const file = path.join(dir, 'truncated.zstd')
    await writeFile(file, Buffer.concat([first, second, truncated]))
    const rows = parseEventRows(textOf(decodeZstdFrames(fs.readFileSync(file))))
    assert.deepEqual(rows.map((row) => row.seq), [1, 2, 3, 4])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('T4: мусор в начале файла — вернуть то, что удалось разобрать', async () => {
  const dir = await tempDir()
  try {
    const file = path.join(dir, 'garbage.zstd')
    await writeFile(file, Buffer.concat([
      Buffer.from('not-a-frame\x00\x01\x02'),
      frame(records(1, 2)),
      frame(records(3, 4)),
    ]))
    const rows = parseEventRows(textOf(decodeZstdFrames(fs.readFileSync(file))))
    assert.deepEqual(rows.map((row) => row.seq), [1, 2, 3, 4])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('T4г: pageEvents на многофреймовом файле отдаёт записи после заданного seq', async () => {
  const dir = await tempDir()
  try {
    const warnings = []
    const sessionId = 'session-multi-frame'
    const file = await writeSessionLog(dir, sessionId, [
      frame(records(1, 3)),
      frame(records(4, 6)),
      frame(records(7, 8)),
    ])
    assert.ok(fs.existsSync(file))
    const rows = await pageEvents(sessionId, 3, { root: dir, warn: (code, extra) => warnings.push({ code, extra }) })
    assert.deepEqual(rows.map((row) => row.seq), [4, 5, 6, 7, 8])
    assert.deepEqual(warnings, [])
    // Свежий файл (дописали фрейм) — кэш не отдаёт старую ленту.
    await writeFile(file, Buffer.concat([frame(records(1, 3)), frame(records(4, 6)), frame(records(7, 10))]))
    const fresh = await pageEvents(sessionId, 8, { root: dir })
    assert.deepEqual(fresh.map((row) => row.seq), [9, 10])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('T4: нет каталога сессий — пусто и один WARN только для не-ENOENT', async () => {
  const dir = await tempDir()
  try {
    const missing = path.join(dir, 'sessions')
    const warnings = []
    assert.deepEqual(await pageEvents('session-x', 0, { root: missing, warn: (code) => warnings.push(code) }), [])
    assert.deepEqual(warnings, [], 'ENOENT — это «ленты ещё нет», не сбой')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
