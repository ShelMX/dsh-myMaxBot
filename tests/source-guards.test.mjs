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

test('событие обрабатывает один экземпляр: заявка до handleUpdate', () => {
  // Desktop поднимает плагин по одному на окно; без заявки на одно сообщение
  // приходило бы столько ответов, сколько окон открыто.
  assert.match(source, /async function claimUpdate/)
  const claim = source.indexOf('if (!(await claimUpdate(update))) continue')
  const handle = source.indexOf('await handleUpdate(update)', claim)
  assert.ok(claim > 0 && handle > claim, 'заявка обязана быть до обработки')
  assert.match(source, /flag: 'wx'/, 'заявка создаётся атомарно')
})

test('перед созданием треда состояние перечитывается', () => {
  assert.match(source, /if \(!state\.sessionId\) await loadState\(\)/)
})

test('тред создаётся либо по workspaceId, либо по cwd — не по обоим', () => {
  // Живой дефект 0.13.4: обе подсказки уходили вместе, и ядро отвечало
  // «session.create accepts workspaceId or cwd, not both» — тред не открывался.
  const call = source.indexOf('ctx.sessionController.create(')
  assert.ok(call > 0, 'вызов создания сессии должен существовать')
  const body = source.slice(call, call + 400)
  assert.match(body, /workspaceId \? \{ workspaceId \} : \{ cwd: cfg\.cwd \}/)
  assert.doesNotMatch(body, /cwd: cfg\.cwd,\s*\n\s*\.\.\.\(workspaceId/, 'оба аргумента сразу запрещены')
})

test('заявка опознаёт событие по mid: update_id у MAX нет', () => {
  // Пустой ключ означал «заявку не с кем сверять» и все экземпляры отвечали.
  assert.match(source, /message\?\.id \?\? update\?\.callback\?\.callback_id/)
  assert.match(source, /update\?\.update_type, update\?\.timestamp/)
})

test('опрос ведёт один вождь, остальные ждут', () => {
  // Desktop поднимает плагин на каждое окно: без вождя N экземпляров опрашивали
  // MAX, ответы дублировались, приходил 429. Замок — файл с pid и отметкой.
  assert.match(source, /async function ensureLeader/)
  const gate = source.indexOf('if (!(await ensureLeader()))')
  const poll = source.indexOf("await call('get_updates'", gate)
  assert.ok(gate > 0 && poll > gate, 'проверка вождя обязана идти до опроса')
  assert.match(source, /LEADER_TTL = 15_000/)
  assert.match(source, /process\.kill\(pid, 0\)/, 'мёртвый pid освобождает замок')
  assert.match(source, /await dropLeadership\(\)/, 'выход отдаёт замок')
})
