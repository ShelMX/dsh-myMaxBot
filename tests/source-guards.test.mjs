import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const source = await readFile(fileURLToPath(new URL('../index.js', import.meta.url)), 'utf8')
const pollerSource = await readFile(fileURLToPath(new URL('../lib/poller.mjs', import.meta.url)), 'utf8')
const stateSource = await readFile(fileURLToPath(new URL('../lib/state.mjs', import.meta.url)), 'utf8')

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

test('replyTo объявлен до ветки hasImage (TDZ)', () => {
  // Живой дефект 0.13.8: отказ «модель не видит картинку» падал ReferenceError
  // на `replyTo` из-за const ниже по коду.
  const decl = source.indexOf('const replyTo = body?.mid')
  const branch = source.indexOf('if (hasImage && notes.length > 0)')
  assert.ok(decl > 0 && branch > 0, 'обе строки должны существовать')
  assert.ok(decl < branch, 'replyTo обязан быть объявлен до ветки hasImage')
})

test('заявка на событие до обработки, маркер — после заявок', () => {
  assert.match(source, /createPoller\(/)
  const claim = pollerSource.indexOf('await journal.claim(')
  const handle = pollerSource.indexOf('await onUpdate(item.update')
  const claimWin = pollerSource.indexOf("trace?.write('claim.win'")
  assert.ok(claim > 0 && handle > claim, 'заявка обязана быть до onUpdate')
  assert.ok(claimWin > claim, 'claim.win пишется после заявки')
  const marker = pollerSource.indexOf('await onMarker(nextMarker)')
  assert.ok(marker > claim, 'маркер пишется только после заявок')
})

test('перед созданием треда состояние перечитывается', () => {
  assert.match(source, /if \(!stateLoaded\) await loadState\(\)/)
})

test('тред создаётся либо по workspaceId, либо по cwd — не по обоим', () => {
  // Живой дефект 0.13.4: обе подсказки уходили вместе, и ядро отвечало
  // «session.create accepts workspaceId or cwd, not both» — тред не открывался.
  const call = source.indexOf('ctx.sessionController.create(')
  assert.ok(call > 0, 'вызов создания сессии должен существовать')
  const body = source.slice(call, call + 400)
  assert.match(body, /workspaceId \? \{ workspaceId \} : \{ cwd: settings\.cwd \}/)
  assert.doesNotMatch(body, /cwd: settings\.cwd,\s*\n\s*\.\.\.\(workspaceId/, 'оба аргумента сразу запрещены')
})

test('ключ заявки — mid сообщения, а не update_id', () => {
  assert.match(source, /function updateKey\(update\)/)
  assert.match(source, /const mid = update\?\.message\?\.body\?\.mid/)
  assert.match(pollerSource, /claimKey/)
})

test('лидерство через замок-аренду: lease до опроса, drop на выходе', () => {
  assert.match(source, /createLease\(\{/)
  assert.match(source, /lease,/)
  const ensure = pollerSource.indexOf('await lease.ensure()')
  const poll = pollerSource.indexOf('await transport.getUpdates(')
  assert.ok(ensure > 0 && poll > ensure, 'замок берётся до опроса')
  assert.match(pollerSource, /await lease\.drop\(\)/, 'stop отдаёт замок')
  assert.equal(source.includes("from './lib/leader.mjs'"), false, 'старый вождь не подключается')
  assert.equal(source.includes("from './lib/claim.mjs'"), false, 'старая заявка не подключается')
})

test('состояние: merge, tmp+rename и терпимое чтение живут в lib/state.mjs', () => {
  assert.match(stateSource, /const tmp = `\$\{file\}\.\$\{process\.pid\}/)
  assert.match(stateSource, /await rename\(tmp, file\)/)
  assert.match(stateSource, /function firstJsonObject/)
  assert.match(source, /createStateStore\(/)
  assert.match(source, /state\.marker = advanceMarker\(state\.marker, nextMarker\)/)
})

test('цикл опроса: generation-забор и сторож с AbortController', () => {
  assert.match(pollerSource, /function restart\(\)/)
  assert.match(pollerSource, /generation \+= 1/)
  assert.match(pollerSource, /controller\.abort\(new Error\('watchdog: транспорт не отвечает'\)\)/)
  assert.match(source, /abortAfterMs: cfg\.pollTimeout \* 1000 \+ 15_000/)
})

test('прямой fetch получает дедлайн (список опроса не висит вечно)', () => {
  assert.match(source, /function withDeadline\(signal, timeoutMs\)/)
  assert.match(source, /signal: withDeadline\(options\.signal, deadlineMs\)/)
  assert.match(source, /cfg\.pollTimeout \* 1000 \+ 15_000 : Math\.max\(30_000, cfg\.mcpTimeoutMs\)/)
})

test('стартовая строка несёт версию, pid и boot', () => {
  assert.match(source, /старт v\$\{VERSION\} \(pid \$\{process\.pid\}, boot \$\{lease\.boot\}\)/)
  assert.match(source, /new URL\('\.\/package\.json', import\.meta\.url\)/)
})
