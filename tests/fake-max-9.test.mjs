import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { startFakeMax } from './fake-max.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WORKER = path.join(HERE, 'fixtures', 'poller_worker.mjs')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitUntil(check, timeoutMs = 10_000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await check()) return
    await sleep(25)
  }
  throw new Error('waitUntil: не дождались')
}

test('9 host-процессов на один апдейт: 1 сообщение, 1 правка, 1 опрос с апдейтом', { timeout: 30_000 }, async () => {
  const server = await startFakeMax()
  const dir = await mkdtemp(path.join(os.tmpdir(), 'maxbot-9-'))
  const update = {
    update_type: 'message_created',
    timestamp: 1,
    message: { body: { mid: 'mid.wave', text: 'один раз' }, recipient: { chat_id: '777' }, sender: { user_id: '123456789' } },
  }
  server.enqueue(update)
  const children = []
  const exits = []
  try {
    for (let index = 0; index < 9; index += 1) {
      const child = spawn(process.execPath, [WORKER, server.url, dir], {
        env: { ...process.env, MAXBOT_TRACE: '1' },
        stdio: ['ignore', 'ignore', 'ignore'],
      })
      // Промис выхода вешаем сразу: часть процессов завершится раньше убийства.
      exits.push(new Promise((resolve) => child.once('exit', resolve)))
      children.push(child)
    }
    await waitUntil(() => server.stats.sent === 1 && server.stats.edited === 1)
    // Правка уже видна серверу, но процесс мог не успеть дописать трассу и
    // журнал: ждём полный набор событий, потом убиваем (иначе SIGKILL гоняет
    // тест, а не дефект).
    await waitUntil(async () => {
      try {
        const raw = await readFile(path.join(dir, 'trace.jsonl'), 'utf8')
        const events = raw.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line).event)
        return ['claim.win', 'ack.sent', 'thread.ok', 'answer.sent'].every((event) => events.includes(event))
      } catch {
        return false
      }
    })
    for (const child of children) child.kill('SIGKILL')
    await Promise.all(exits)

    assert.equal(server.stats.sent, 1, 'одно сообщение в чат')
    assert.equal(server.stats.edited, 1, 'одна правка квитанции')
    assert.equal(server.stats.pollsWithUpdate, 1, 'волну с апдейтом опросил ровно один')
    assert.ok(server.stats.polls <= 2, `лишних опросов быть не должно: ${server.stats.polls}`)

    const lines = (await readFile(path.join(dir, 'trace.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    assert.equal(lines.filter((line) => line.event === 'claim.win').length, 1)
    assert.equal(lines.filter((line) => line.event === 'ack.sent').length, 1)
    assert.equal(lines.filter((line) => line.event === 'answer.sent').length, 1)
    // Чистка журнала пишет trace.journal.prune у каждого процесса на старте —
    // это не события доставки; единство pid проверяем по ним.
    const delivery = lines.filter((line) => line.mid)
    const workers = new Set(delivery.map((line) => line.pid))
    assert.equal(workers.size, 1, 'все события доставки — от одного процесса')

    const journal = JSON.parse(await readFile(path.join(dir, 'journal', 'mid.wave.json'), 'utf8'))
    assert.equal(journal.stage, 'answered')
  } finally {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }
    await server.close()
    await rm(dir, { recursive: true, force: true })
  }
})
