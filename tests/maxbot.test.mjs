import test from 'node:test'
import assert from 'node:assert/strict'
import { catalogButtons, catalogText, monospacePaths, markupToMarkdown, chunkText, transformCommand, lastAssistantText, normalizeButtons, settingsOf } from '../index.js'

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
  assert.match(transformCommand('/plan').text, /план/i)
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

test('buttons: callback по умолчанию и message с payload', () => {
  const rows = normalizeButtons([[{ text: 'План', payload: '/plan' }], [{ type: 'message', text: 'Сжать', payload: '/compress' }]])
  assert.deepEqual(rows, [[{ type: 'callback', text: 'План', payload: '/plan' }], [{ type: 'message', text: 'Сжать', payload: '/compress' }]])
})

test('buttons: link требует http(s)-url и не больше 3 в ряду', () => {
  assert.deepEqual(normalizeButtons([[{ type: 'link', text: 'Репозиторий', url: 'https://github.com/ShelMX/dsh-myMaxBot' }]]),
    [[{ type: 'link', text: 'Репозиторий', url: 'https://github.com/ShelMX/dsh-myMaxBot' }]])
  assert.throws(() => normalizeButtons([[{ type: 'link', text: 'x', url: 'ftp://a' }]]), /link требует url/)
  const four = [[1, 2, 3, 4].map(n => ({ type: 'link', text: String(n), url: 'https://a.b' }))]
  assert.throws(() => normalizeButtons(four), /MAX разрешает 3/)
})

test('buttons: лимиты ряда, пустой текст и неизвестный тип отвергаются', () => {
  const eight = [[1, 2, 3, 4, 5, 6, 7, 8].map(n => ({ text: String(n) }))]
  assert.throws(() => normalizeButtons(eight), /MAX разрешает 7/)
  assert.throws(() => normalizeButtons([[{ text: '  ' }]]), /нужен text/)
  assert.throws(() => normalizeButtons([[{ type: 'video', text: 'x' }]]), /неизвестный тип/)
  assert.throws(() => normalizeButtons([]), /непустой массив/)
})

test('config: пустой allowed падает на дефолт, числа приводятся', () => {
  const cfg = settingsOf({ allowed: ' , ', pollTimeout: '25' })
  assert.deepEqual(cfg.allowed, ['6049403'])
  assert.equal(cfg.pollTimeout, 25)
})

test('команда /model: список и переключение', () => {
  assert.equal(transformCommand('/model').kind, 'model-list')
  assert.deepEqual(transformCommand('/model ollama/qwen3:4b'), { kind: 'model-set', provider: 'ollama', model: 'qwen3:4b' })
  assert.deepEqual(transformCommand('/model qwen3'), { kind: 'model-set', ambiguous: 'qwen3' })
})

test('/plan не обещает переключить режим', () => {
  const plan = transformCommand('/plan')
  assert.equal(plan.kind, 'prompt')
  assert.match(plan.text, /план/i)
  assert.doesNotMatch(plan.text, /включи режим/i)
})

const CATALOG = {
  default: { provider: 'deepseek', model: 'deepseek-v4-flash' },
  groups: [
    { id: 'deepseek', name: 'DeepSeek Account', models: [{ id: 'deepseek-v4-flash', name: 'DeepSeek-V4.1-Flash' }] },
    { id: 'llamacpp', name: 'llama.cpp router', models: [{ id: 'inkling', name: 'Inkling 2 Mini' }, { id: 'bonsai', name: 'Bonsai 2.5' }] },
  ],
}

test('каталог: текст с текущей моделью и путями провайдер/модель', () => {
  const text = catalogText(CATALOG)
  assert.match(text, /Сейчас: deepseek\/deepseek-v4-flash/)
  assert.match(text, /deepseek\/deepseek-v4-flash — DeepSeek-V4\.1-Flash/)
  assert.match(text, /llamacpp\/inkling — Inkling 2 Mini/)
  assert.match(text, /\/model <провайдер>\/<модель>/)
})

test('каталог: по одной кнопке в ряду и не больше лимита', () => {
  const many = { groups: Array.from({ length: 4 }, (_, g) => ({ id: `p${g}`, name: `P${g}`, models: Array.from({ length: 5 }, (_, i) => ({ id: `m${i}`, name: `M${i}` })) })) }
  const rows = catalogButtons(many)
  assert.ok(rows.length <= 18)
  assert.ok(rows.every(row => row.length === 1))
  for (const row of rows) for (const button of row) {
    assert.equal(button.type, 'callback')
    assert.match(button.payload, /^\/model p\d\/m\d$/)
  }
})

test('пути — в моноширинный, код не трогаем', () => {
  assert.equal(monospacePaths('файл /home/user/dsh-test/a.py готов'), 'файл `/home/user/dsh-test/a.py` готов')
  assert.equal(monospacePaths('уже ` /home/user/x ` внутри'), 'уже ` /home/user/x ` внутри')
  assert.equal(monospacePaths('путь /home/user/a.py,'), 'путь `/home/user/a.py`,')
  assert.equal(monospacePaths('домашний ~/.dsh/maxbot/bot.log'), 'домашний `~/.dsh/maxbot/bot.log`')
})

test('кнопки моделей: одна в ряду, провайдер в подписи', () => {
  const rows = catalogButtons(CATALOG)
  assert.ok(rows.length === 3)
  assert.ok(rows.every(row => row.length === 1))
  assert.match(rows[1][0].text, /llama\.cpp router · Inkling 2 Mini/)
  assert.equal(rows[1][0].payload, '/model llamacpp/inkling')
})
