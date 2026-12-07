import test from 'node:test'
import assert from 'node:assert/strict'
import { markupToMarkdown, chunkText, transformCommand, lastAssistantText } from '../index.js'

test('markup: жирный и подчёркивание превращаются в markdown', () => {
  const text = 'Базовое форматирование:\nПодчеркивание\nЖирный'
  const out = markupToMarkdown(text, [
    { from: 24, length: 13, type: 'underline' },
    { from: 38, length: 6, type: 'strong' },
  ])
  assert.equal(out, 'Базовое форматирование:\n++Подчеркивание++\n**Жирный**')
})

test('markup: неизвестные типы и кривые срезы игнорируются', () => {
  const text = 'abc'
  assert.equal(markupToMarkdown(text, [{ from: 1, length: 1, type: 'blink' }]), 'abc')
  assert.equal(markupToMarkdown(text, [{ from: 2, length: 5, type: 'strong' }]), 'abc')
  assert.equal(markupToMarkdown(text, [{ from: -1, length: 2, type: 'strong' }]), 'abc')
  assert.equal(markupToMarkdown(text, null), 'abc')
})

test('markup: вложенные и соседние акценты закрываются по порядку', () => {
  const text = 'hello world'
  const out = markupToMarkdown(text, [
    { from: 0, length: 5, type: 'strong' },
    { from: 6, length: 5, type: 'em' },
  ])
  assert.equal(out, '**hello** *world*')
})

test('chunk: короткий текст — один кусок, пустой — ни одного', () => {
  assert.deepEqual(chunkText('привет', 100), ['привет'])
  assert.deepEqual(chunkText('   ', 100), [])
  assert.deepEqual(chunkText('', 100), [])
})

test('chunk: длинный текст режется по границе абзаца и не теряет символов', () => {
  const paragraph = 'x'.repeat(60)
  const text = [paragraph, paragraph, paragraph, paragraph].join('\n\n')
  const parts = chunkText(text, 140)
  assert.ok(parts.length >= 2)
  for (const part of parts) assert.ok(part.length <= 140, `кусок ${part.length} > 140`)
  const joined = parts.join('\n').replace(/\s+/g, '')
  assert.equal(joined, text.replace(/\s+/g, ''))
})

test('chunk: без пробелов режет по лимиту, а не выбрасывает хвост', () => {
  const text = 'y'.repeat(500)
  const parts = chunkText(text, 120)
  assert.equal(parts.join(''), text)
  for (const part of parts) assert.ok(part.length <= 120)
})

test('commands: help/start не уходят Агенту', () => {
  assert.equal(transformCommand('/help').kind, 'help')
  assert.equal(transformCommand('/start').kind, 'help')
  assert.equal(transformCommand('').kind, 'empty')
})

test('commands: /compress, /plan, /subagent, /goal превращаются в инструкцию', () => {
  assert.match(transformCommand('/compress').text, /compress/)
  assert.match(transformCommand('/plan').text, /Plan/)
  assert.match(transformCommand('/subagent найди баг').text, /субагента.*найди баг/s)
  assert.match(transformCommand('/goal выпуск в 6 утра').text, /выпуск в 6 утра/)
  assert.match(transformCommand('/subagent').text, /Синтаксис/)
  assert.match(transformCommand('/goal').text, /Синтаксис/)
})

test('commands: обычный текст уходит как есть', () => {
  const command = transformCommand('  Прувет  ')
  assert.equal(command.kind, 'prompt')
  assert.equal(command.text, 'Прувет')
})

test('ответ: берётся последнее assistant/message, текст склеивается из блоков', () => {
  const records = [
    { event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'старый' }] } } } },
    { event: { type: 'tool/call', data: {} } },
    { event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'первый' }, { type: 'text', text: 'второй' }] } } } },
  ]
  assert.equal(lastAssistantText(records), 'первый\nвторой')
  assert.equal(lastAssistantText([]), '')
  assert.equal(lastAssistantText([{ event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '   ' }] } } } }]), '')
})
