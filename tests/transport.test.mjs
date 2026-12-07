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
