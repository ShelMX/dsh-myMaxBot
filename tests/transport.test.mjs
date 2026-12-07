import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { settingsOf } from '../index.js'

test('MCP включён по умолчанию и его таймаут чинится', () => {
  const base = settingsOf({})
  assert.equal(base.mcpUrl, 'http://127.0.0.1:8090/mcp')
  assert.equal(settingsOf({ mcpTimeoutMs: 100 }).mcpTimeoutMs, 8000)
  assert.equal(settingsOf({ mcpTimeoutMs: 20000 }).mcpTimeoutMs, 20000)
  assert.equal(settingsOf({ mcpUrl: 'http://127.0.0.1:9999/mcp' }).mcpUrl, 'http://127.0.0.1:9999/mcp')
})

test('правила треда не приклеиваются к тексту сообщения', async () => {
  const source = await readFile(new URL('../index.js', import.meta.url), 'utf8')
  assert.ok(!source.includes('ответ уйдёт в MAX'), 'суффикс промпта должен быть убран')
  assert.ok(source.includes('maxbot:thread-rules'), 'правила живут секцией системного промпта')
})

test('транспорт знает MCP-двойников операций', async () => {
  const source = await readFile(new URL('../index.js', import.meta.url), 'utf8')
  for (const tool of ['max.send_message', 'max.edit_message', 'max.send_media', 'max.get_updates', 'max.delete_message']) {
    assert.ok(source.includes(tool), `нет инструмента ${tool}`)
  }
})

test('файлы собираются из present и из картинок хода', async () => {
  const { filesFromRecords } = await import('../index.js')
  const records = [
    { seq: 1, type: 'tool/call', data: { name: 'present', arguments: JSON.stringify({ files: [{ path: '/tmp/a.png' }] }) } },
    { seq: 2, type: 'message', data: { message: { content: [{ type: 'image', attachment: { attachmentId: 'sha256:' + 'a'.repeat(64) } }] } } },
    { seq: 9, type: 'tool/call', data: { name: 'present', arguments: JSON.stringify({ files: [{ path: '/tmp/late.png' }] }) } },
  ]
  const files = filesFromRecords(records, 0)
  assert.equal(files.length, 3)
  assert.ok(files.some((f) => f.endsWith('/tmp/a.png')))
  assert.ok(files.some((f) => f.endsWith('/tmp/late.png')))
  assert.equal(filesFromRecords(records, 5).length, 1, 'поздний present входит, ранние — нет')
})

test('что агент отправил сам — видно и не дублируется', async () => {
  const { agentSendsFromRecords } = await import('../index.js')
  const records = [
    { seq: 2, type: 'tool/call', data: { name: 'mcp__connectors__max_send_message', arguments: JSON.stringify({ text: 'привет' }) } },
    { seq: 3, type: 'tool/call', data: { name: 'mcp__connectors__max_send_media', arguments: JSON.stringify({ paths: '["/tmp/x/diagram.png"]' }) } },
  ]
  const sent = agentSendsFromRecords(records, 0)
  assert.equal(sent.text, true)
  assert.ok(sent.media.has('diagram.png'))
})

test('живая доставка не повторяет уже отправленное и не спорит с агентом', async () => {
  const { pendingMedia } = await import('../index.js')
  const sent = new Set(['/tmp/a.png'])
  const agent = new Set(['b.png'])
  const files = ['/tmp/a.png', '/tmp/x/b.png', '/tmp/c.png']
  assert.deepEqual(pendingMedia(files, sent, agent), ['/tmp/c.png'])
})

test('тип определяется по байтам, а копия получает расширение', async () => {
  const { sniffType, prepareForSend } = await import('../index.js')
  const os = await import('node:os'); const fs = await import('node:fs'); const path = await import('node:path')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sniff-'))
  const blob = path.join(dir, 'a'.repeat(64)) // как attachment: без расширения
  fs.writeFileSync(blob, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  assert.deepEqual(sniffType(blob), { ext: '.png', image: true })
  const ready = prepareForSend(blob, path.join(dir, 'out'))
  assert.ok(ready.file.endsWith('.png'), 'копия с расширением')
  assert.equal(ready.image, true)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('одно и то же содержимое под двумя путями даёт один ключ', async () => {
  const { contentKey } = await import('../index.js')
  const os = await import('node:os'); const fs = await import('node:fs'); const path = await import('node:path')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hash-'))
  const a = path.join(dir, 'one.png'); const b = path.join(dir, 'two.bin')
  fs.writeFileSync(a, 'same-bytes'); fs.writeFileSync(b, 'same-bytes')
  assert.equal(contentKey(a), contentKey(b))
  fs.rmSync(dir, { recursive: true, force: true })
})
