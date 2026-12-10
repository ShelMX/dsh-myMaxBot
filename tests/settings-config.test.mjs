import test from 'node:test'
import assert from 'node:assert/strict'
import { statSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  DEFAULTS,
  canAdmin,
  canWrite,
  effectiveOf,
  expandHome,
  hintsOf,
  isAdminCommand,
  mergeSettings,
  parseIds,
  revisionOf,
  settingsOf,
  threadTitle,
  transportPlan,
  validateSettings,
  visibleDefaults,
} from '../lib/config.mjs'

test('config {}: старые дефолты не изменились, новые поля пустые', () => {
  const cfg = settingsOf({})
  assert.equal(cfg.connection, 'LuckAI')
  assert.equal(cfg.apiUrl, 'http://127.0.0.1:8010')
  assert.equal(cfg.mcpUrl, 'http://127.0.0.1:8090/mcp')
  assert.equal(cfg.mcpTimeoutMs, 8000)
  assert.equal(cfg.pollTimeout, 20)
  assert.equal(cfg.maxChunk, 3500)
  assert.equal(cfg.replyTimeoutMs, 900000)
  assert.equal(cfg.stateDir, path.join(os.homedir(), '.dsh', 'maxbot'))
  assert.equal(cfg.tokenFile, path.join(os.homedir(), '.dsh', 'conn', 'api-token'))
  // Б1: пустой конфиг не переезжает в ~/.dsh/maxbot-workspace.
  assert.equal(cfg.cwd, path.join(os.homedir(), 'dsh-test'))
  assert.equal(cfg.workspaceDir, '')
  assert.equal(cfg.workspaceDirEffective, path.join(os.homedir(), 'dsh-test'))
  assert.equal(cfg.transport, 'auto')
  assert.equal(cfg.threadName, '')
  assert.equal(cfg.threadMask, '({messenger}) {bot} - {user}')
  assert.equal(cfg.threadMaskSource, 'default')
  assert.equal(cfg.workspaceIdExplicit, false)
  assert.deepEqual(cfg.allowed, ['123456789'])
  assert.deepEqual(cfg.writeIds, ['123456789'])
})

test('config: workspaceDir главнее cwd, ~ раскрывается у обоих', () => {
  const home = os.homedir()
  assert.equal(settingsOf({ workspaceDir: '~/ws' }).cwd, path.join(home, 'ws'))
  assert.equal(settingsOf({ cwd: '~/c' }).cwd, path.join(home, 'c'))
  assert.equal(settingsOf({ cwd: '/tmp/a', workspaceDir: '/tmp/b' }).cwd, '/tmp/b')
  const withId = settingsOf({ workspaceDir: '/tmp/b', workspaceId: 'ws-1' })
  assert.equal(withId.cwd, '/tmp/b')
  assert.equal(withId.workspaceIdSet, true)
  assert.equal(hintsOf({ workspaceId: 'ws-1' }, withId, false).workspaceIdSet, true)
  assert.equal(hintsOf({ workspaceId: 'ws-1' }, withId, false).workspaceIdExplicit, true)
})

test('config: owner выводится из одиночного allowed, allowlist сильнее legacy', () => {
  const legacy = settingsOf({ allowed: '123456789' })
  assert.equal(legacy.ownerId, '123456789', 'сегодняшний единственный адресат остаётся владельцем')
  assert.deepEqual(legacy.writeIds, ['123456789'])

  const many = settingsOf({ allowed: '111, 222' })
  assert.equal(many.ownerId, '', 'несколько адресатов — админ-гейта нет, как сегодня')
  assert.deepEqual(many.writeIds, ['111', '222'])

  const explicit = settingsOf({ allowed: '111,222', allowlist: '333', owner: '999' })
  assert.deepEqual(explicit.writeIds, ['333', '999'], 'owner всегда может писать')
  assert.equal(canWrite(explicit, '111'), false)
  assert.equal(canWrite(explicit, '333'), true)
  assert.equal(canAdmin(explicit, '999'), true)
  assert.equal(canAdmin(explicit, '333'), false)

  const explicitlyOpen = settingsOf({ allowed: '111,222', owner: '' })
  assert.equal(explicitlyOpen.ownerId, '', 'явный пустой owner отключает гейт')
  assert.equal(canAdmin(explicitlyOpen, '222'), true)
})

test('config: пустой allowlist — legacy allowed, явный список — только он', () => {
  assert.deepEqual(settingsOf({ allowed: '1,2', allowlist: '' }).writeIds, ['1', '2'])
  assert.deepEqual(settingsOf({ allowed: '1,2', allowlist: '3' }).writeIds, ['3'])
  assert.deepEqual(parseIds('1 2\n3,3'), ['1', '2', '3'])
})

test('config: transport/threadMask/числа', () => {
  assert.equal(settingsOf({ transport: 'direct' }).transport, 'direct')
  assert.equal(settingsOf({ transport: 'mcp' }).transport, 'mcp')
  assert.equal(settingsOf({ transport: 'каша' }).transport, 'auto')
  assert.equal(settingsOf({ connection: 'max-bots:Локальный' }).threadMask, '({messenger}) {bot} - {user}')
  // Миграция: старый threadName становится маской.
  assert.equal(settingsOf({ threadName: '  Работа  ' }).threadName, 'Работа')
  assert.equal(settingsOf({ threadName: 'Работа' }).threadMask, 'Работа')
  assert.equal(settingsOf({ threadName: 'Работа' }).threadMaskSource, 'threadName')
  assert.equal(settingsOf({ threadMask: '  {user}  ', threadName: 'старое' }).threadMask, '{user}')
  assert.equal(threadTitle('({messenger}) {bot} - {user}', { user: 'Владелец', bot: 'LuckAI' }), '(MAX) LuckAI - Владелец')
  assert.equal(threadTitle('{user} {nope} {user}', { user: 'Аня', bot: 'X' }), 'Аня {nope} Аня')
  assert.equal(threadTitle('{user}', { userId: '42', bot: 'X' }), '42')
  assert.equal(settingsOf({ mcpTimeoutMs: '8000' }).mcpTimeoutMs, 8000)
  assert.equal(settingsOf({ mcpTimeoutMs: NaN }).mcpTimeoutMs, 8000)
  assert.equal(settingsOf({ pollTimeout: 0 }).pollTimeout, DEFAULTS.pollTimeout)
  assert.equal(settingsOf({ maxChunk: 499 }).maxChunk, DEFAULTS.maxChunk)
  assert.equal(settingsOf({ maxChunk: 500 }).maxChunk, 500)
  assert.equal(settingsOf({ mcpTimeoutMs: 999 }).mcpTimeoutMs, 8000)
  assert.equal(settingsOf({ mcpTimeoutMs: 1000 }).mcpTimeoutMs, 1000)
})

test('validate: транспорт, url, порт и запрет логина в адресе', () => {
  const bad = (input) => validateSettings(input)
  assert.equal(bad({ transport: 'ftp' }).errors[0].field, 'transport')
  assert.equal(bad({ apiUrl: '' }).errors[0].field, 'apiUrl')
  assert.equal(bad({ apiUrl: 'ftp://x' }).errors[0].field, 'apiUrl')
  assert.equal(bad({ apiUrl: 'http://user:pass@x:8010' }).errors[0].field, 'apiUrl')
  assert.equal(bad({ apiUrl: 'http://x:8010/#frag' }).errors[0].field, 'apiUrl')
  assert.equal(bad({ apiUrl: 'http://x:0' }).errors[0].field, 'apiUrl')
  assert.equal(bad({ apiUrl: 'http://x:65536' }).errors[0].field, 'apiUrl')
  const good = validateSettings({ apiUrl: 'http://127.0.0.1:8010/' })
  assert.equal(good.ok, true)
  assert.equal(good.values.apiUrl, 'http://127.0.0.1:8010', 'хвостовой / нормализуется')
})

test('validate: числовые пределы формы', () => {
  assert.equal(validateSettings({ mcpTimeoutMs: 999 }).errors[0].field, 'mcpTimeoutMs')
  assert.equal(validateSettings({ mcpTimeoutMs: 120_001 }).errors[0].field, 'mcpTimeoutMs')
  assert.equal(validateSettings({ pollTimeout: 0 }).errors[0].field, 'pollTimeout')
  assert.equal(validateSettings({ pollTimeout: 91 }).errors[0].field, 'pollTimeout')
  assert.equal(validateSettings({ maxChunk: 499 }).errors[0].field, 'maxChunk')
  assert.equal(validateSettings({ maxChunk: 4001 }).errors[0].field, 'maxChunk')
  assert.equal(validateSettings({ mcpTimeoutMs: 1000 }).ok, true)
  assert.equal(validateSettings({ mcpTimeoutMs: 120_000 }).ok, true)
  assert.equal(validateSettings({ maxChunk: 500 }).ok, true)
  assert.equal(validateSettings({ maxChunk: 4000 }).ok, true)
  assert.equal(validateSettings({ maxChunk: 3500 }).ok, true)
})

test('validate: workspaceDir — существующий каталог или пусто; / и файл отвергаются', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'maxbot-cfg-'))
  const file = path.join(dir, 'file')
  await writeFile(file, 'x')
  try {
    const isDirectory = (p) => {
      try {
        return statSync(p).isDirectory()
      } catch {
        return false
      }
    }
    const ok = validateSettings({ workspaceDir: dir }, { isDirectory })
    assert.equal(ok.ok, true)
    assert.equal(ok.values.workspaceDir, dir)
    const empty = validateSettings({ workspaceDir: '' }, { isDirectory })
    assert.equal(empty.ok, true)
    assert.equal(empty.values.workspaceDir, '')
    assert.equal(validateSettings({ workspaceDir: '/nope/nope' }, { isDirectory }).errors[0].code, 'not-a-directory')
    assert.equal(validateSettings({ workspaceDir: file }, { isDirectory }).errors[0].code, 'not-a-directory')
    assert.equal(validateSettings({ workspaceDir: '/' }, { isDirectory }).errors[0].code, 'invalid')
    assert.equal(validateSettings({ workspaceDir: 'relative' }, { isDirectory }).errors[0].code, 'invalid')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('validate: owner/allowlist — только числовые MAX user_id, до 200', () => {
  assert.equal(validateSettings({ owner: '12,34' }).errors[0].field, 'owner')
  assert.equal(validateSettings({ owner: 'abc' }).errors[0].field, 'owner')
  assert.equal(validateSettings({ owner: '' }).values.owner, '')
  assert.equal(validateSettings({ allowlist: '1 2\n3' }).values.allowlist, '1,2,3')
  assert.equal(validateSettings({ allowlist: '1,a' }).errors[0].field, 'allowlist')
  const many = Array.from({ length: 201 }, (_, i) => String(i + 1)).join(',')
  assert.equal(validateSettings({ allowlist: many }).errors[0].field, 'allowlist')
})

test('validate: tokenFile/threadName/connection/неизвестный ключ', () => {
  assert.equal(validateSettings({ tokenFile: 'relative/path' }).errors[0].field, 'tokenFile')
  assert.equal(validateSettings({ tokenFile: '~/x' }).values.tokenFile, '~/x')
  assert.equal(validateSettings({ tokenFile: '/abs/x' }).values.tokenFile, '/abs/x')
  assert.equal(validateSettings({ threadMask: 'x'.repeat(201) }).errors[0].field, 'threadMask')
  assert.equal(validateSettings({ workspaceId: 'x'.repeat(129) }).errors[0].field, 'workspaceId')
  assert.equal(validateSettings({ connection: 'x'.repeat(129) }).errors[0].field, 'connection')
  assert.equal(validateSettings({ stateDir: '/tmp' }).errors[0].field, 'stateDir')
  assert.equal(validateSettings({ unknown: 1 }).errors[0].field, 'unknown')
  assert.equal(validateSettings(null).ok, false)
  assert.equal(validateSettings([]).ok, false)
})

test('merge: sparse, null удаляет, скрытые ключи переживают сохранение', () => {
  const current = {
    connection: 'Локальный', cwd: '/w', allowed: '123456789', stateDir: '/state',
    sessionId: 'sess-1', workspaceId: 'ws-1', transport: 'auto',
  }
  const next = mergeSettings(current, { workspaceDir: '/new', owner: '' })
  assert.deepEqual(next, { ...current, workspaceDir: '/new', owner: '' })
  assert.equal(mergeSettings(current, { workspaceDir: null }).workspaceDir, undefined)
  assert.equal(mergeSettings(current, { owner: '' }).owner, '')
})

test('права: isAdminCommand покрывает /model, /goal, /plan, /rethread и кнопки', () => {
  for (const text of ['/rethread', '/model', '/model a/b', '/plan', '/goal', '/goal x', 'approve:1', 'deny:abc']) {
    assert.equal(isAdminCommand(text), true, text)
  }
  for (const text of ['/help', '/vision', '/compress', '/subagent x', 'привет']) {
    assert.equal(isAdminCommand(text), false, text)
  }
})

test('транспорт: auto пробует mcp, mcp обязателен, direct не пробует', () => {
  assert.deepEqual(transportPlan({ transport: 'auto' }, 'edit_message', 'max.edit_message'), { via: 'mcp', required: false })
  assert.deepEqual(transportPlan({ transport: 'mcp' }, 'edit_message', 'max.edit_message'), { via: 'mcp', required: true })
  assert.deepEqual(transportPlan({ transport: 'direct' }, 'edit_message', 'max.edit_message'), { via: 'direct', required: false })
  assert.deepEqual(transportPlan({ transport: 'mcp' }, 'get_updates', undefined), { via: 'direct', required: false })
  assert.deepEqual(transportPlan({ transport: 'mcp' }, 'send_message', 'max.send_message', ['send_message']), { via: 'direct', required: false })
})

test('ревизия и эффективные значения стабильны', () => {
  assert.equal(revisionOf({ a: 1, b: 2 }), revisionOf({ b: 2, a: 1 }))
  assert.notEqual(revisionOf({ a: 1 }), revisionOf({ a: 2 }))
  const cfg = settingsOf({ workspaceDir: '~/ws', connection: 'max-bots:X', owner: '5', allowlist: '5,6' })
  const effective = effectiveOf(cfg)
  assert.equal(effective.workspaceDir, expandHome('~/ws'))
  assert.equal(effective.threadMask, '({messenger}) {bot} - {user}')
  assert.equal(effective.workspaceId, '')
  assert.equal(effective.allowlist, '5,6')
  assert.deepEqual(Object.keys(visibleDefaults()).sort(), Object.keys(effective).sort())
})
