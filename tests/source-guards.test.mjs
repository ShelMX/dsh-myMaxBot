import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const source = await readFile(fileURLToPath(new URL('../index.js', import.meta.url)), 'utf8')

test('нет обращений к неопределённой stateDir (только cfg.stateDir)', () => {
  assert.equal(/join\(\s*stateDir\b|dirname\(\s*stateDir\b/.test(source), false,
    'stateDir без cfg. роняет downloadImage и workspaceIdFor на старте хода')
})

test('нет вызовов неопределённой modelChoice()', () => {
  assert.equal(source.includes('modelChoice('), false,
    'modelChoice() не объявлена — обработчик падал до отправки в агент')
})

test('гард картинок берёт модель из state.model', () => {
  assert.match(source, /const chosen = String\(state\.model/)
  assert.match(source, /acceptsImage\(vProvider/)
})

test('вложения скачиваются любым типом, а не только image', () => {
  assert.match(source, /async function downloadAttachment/)
  assert.match(source, /pdftotext/)
  assert.equal(source.includes('вложения пока не разбираю'), false)
})

test('лог вложений не читает delivered до объявления', () => {
  // Живой дефект 0.13.2: строку лога занесли в ветку форсированного хода, выше
  // `const delivered = await collectDeliverables(...)`. Форсирование падало
  // ReferenceError, и сообщение оставалось в очереди («уже не в очереди» в чате).
  const decl = source.indexOf('const delivered = await collectDeliverables')
  const use = source.indexOf("log('вложения: отобрано', delivered.files.length")
  assert.ok(decl > 0 && use > 0, 'обе строки должны существовать')
  assert.ok(decl < use, 'лог обязан идти после объявления delivered')
})
