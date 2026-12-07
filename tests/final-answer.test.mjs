import test from 'node:test'
import assert from 'node:assert/strict'
import { finalAnswerFiles } from '../index.js'

// Форма записей снята с живой сессии: present → deliverables/presented → tool/result → шаг с текстом.
const row = (seq, kind, data) => ({ seq, type: kind, data })
const present = (seq, step, callId, paths) => row(seq, 'tool/call', {
  turn: 1, step, callId, name: 'present',
  arguments: JSON.stringify({ files: paths.map((p) => ({ path: p, description: 'x' })) }),
})
const presented = (seq, callId, paths) => row(seq, 'deliverables/presented', {
  turn: 1, callId, files: paths.map((p) => ({ path: p, description: 'x' })),
})
const text = (seq, step, body) => row(seq, 'assistant/message', {
  turn: 1, step, message: { role: 'assistant', content: [{ type: 'text', text: body }] },
})

const exists = (file) => ['/a.png', '/b.png', '/c.png', '/d.png'].includes(file)

test('берём только то, что названо в финальном ответе', () => {
  const records = [
    present(1, 2, 'call-old', ['/a.png']),
    presented(2, 'call-old', ['/a.png']),
    present(3, 4, 'call-mid', ['/b.png']),
    presented(4, 'call-mid', ['/b.png']),
    text(5, 5, 'Вот: `/a.png` и `/c.png` — обе приложены.'),
    present(6, 6, 'call-final', ['/a.png', '/c.png']),
    presented(7, 'call-final', ['/a.png', '/c.png']),
    text(8, 7, 'Готово — 2 картинки, приложены выше.'),
    row(9, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  assert.deepEqual(finalAnswerFiles(records, 0, { exists }), ['/a.png', '/c.png'])
})

test('финальный текст без путей — берём последнюю пачку present', () => {
  const records = [
    present(1, 1, 'call-a', ['/a.png']), presented(2, 'call-a', ['/a.png']),
    text(3, 2, 'Готово, смотрите карточки.'),
    row(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  assert.deepEqual(finalAnswerFiles(records, 0, { exists }), ['/a.png'])
})

test('путь назван, но не отдавался через present — не отправляем', () => {
  const records = [
    present(1, 1, 'call-a', ['/a.png']), presented(2, 'call-a', ['/a.png']),
    text(3, 2, 'Файлы лежат в /d.png, но я их не отдавал.'),
    row(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  assert.deepEqual(finalAnswerFiles(records, 0, { exists }), ['/a.png'])
})
