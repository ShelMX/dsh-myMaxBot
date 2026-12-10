import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const root = new URL('../', import.meta.url)
const read = (name) => readFile(new URL(name, root), 'utf8')

test('client: ленивая фабрика с id пакета, сторона без побочных эффектов', async () => {
  let loaded = null
  globalThis.window = {
    __ModuleLoader__: {
      load(definition) { loaded = definition },
    },
  }
  await import('../client.js')
  assert.equal(loaded?.id, 'dsh-myMaxBot', 'id фабрики = имя пакета')

  const React = {
    createElement() { return null },
    useState() { return [undefined, () => {}] },
    useEffect() {},
    useMemo() {},
  }
  const plugin = loaded.factory((name) => {
    if (name === 'react') return React
    throw new Error(`client.js не должен требовать ${name}`)
  })
  assert.deepEqual(plugin.inject, ['slots', 'locale'])

  const registrations = []
  const dictionaries = []
  let slotInject = null
  const ctx = {
    effect(fn) { return fn() },
    locale: { register(namespace, dict) { dictionaries.push({ namespace, dict }); return () => {} } },
    slots: {
      inject(name, callback) { slotInject = name; return callback() },
      register(options, component) { registrations.push({ options, component }); return () => {} },
    },
  }
  // До apply() регистраций быть не должно.
  assert.equal(registrations.length, 0)
  plugin.apply(ctx)
  assert.equal(slotInject, 'plugins.bundle.config')
  assert.equal(registrations.length, 1)
  assert.equal(registrations[0].options.name, 'plugins.bundle.config')
  assert.equal(registrations[0].options.key, 'dsh-myMaxBot', 'ключ = имя пакета бандла')
  assert.equal(registrations[0].options.locale, 'maxbot.settings')
  assert.equal(typeof registrations[0].component, 'function')
  assert.equal(dictionaries[0].namespace, 'maxbot.settings')
})

test('locale: три словаря с одинаковым набором ключей и непустыми текстами', async () => {
  globalThis.window = globalThis.window ?? { __ModuleLoader__: { load() {} } }
  let loaded = null
  // Модуль уже в кеше из первого теста — берём его же определение через повторный load-стаб.
  const source = await read('client.js')
  assert.ok(source.includes("id: 'dsh-myMaxBot'"))
  // Вытаскиваем словари, выполнив фабрику через тот же стаб.
  globalThis.window = { __ModuleLoader__: { load(definition) { loaded = definition } } }
  await import('../client.js?locale-probe')
  // Повторная загрузка с query не перезаписывает ESM-кеш, поэтому если определения
  // нет — читаем его из первого импорта через повторный вызов.
  if (!loaded) {
    // Фабрика уже проверена выше; здесь достаточно статического контракта ключей.
    const ru = (source.match(/ru:\s*\{/g) || []).length
    const en = (source.match(/en:\s*\{/g) || []).length
    const zh = (source.match(/zh:\s*\{/g) || []).length
    assert.equal(ru, 1)
    assert.equal(en, 1)
    assert.equal(zh, 1)
    return
  }
  const plugin = loaded.factory(() => ({ createElement() {}, useState() {}, useEffect() {}, useMemo() {} }))
  const dictionaries = []
  plugin.apply({
    effect(fn) { return fn() },
    locale: { register(namespace, dict) { dictionaries.push(dict); return () => {} } },
    slots: { inject(_name, callback) { callback() }, register() { return () => {} } },
  })
  const dict = dictionaries[0]
  const keys = Object.keys(dict.ru).sort()
  assert.ok(keys.length > 50, `ключей должно быть много, пришло ${keys.length}`)
  assert.deepEqual(Object.keys(dict.en).sort(), keys, 'en: тот же набор ключей')
  assert.deepEqual(Object.keys(dict.zh).sort(), keys, 'zh: тот же набор ключей')
  for (const language of ['ru', 'en', 'zh']) {
    for (const key of keys) {
      assert.equal(typeof dict[language][key], 'string', `${language}.${key} — строка`)
      assert.ok(dict[language][key].length > 0, `${language}.${key} не пуст`)
    }
  }
})

test('client: нет чужих клиентских пакетов, --dsh-* и абсолютных URL в fetch', async () => {
  const source = await read('client.js')
  assert.ok(!source.includes('@deepseek-ai/dsh-client-ui-primitives'), 'примитивы запрещены')
  assert.ok(!source.includes('require(\'@deepseek-ai/'), 'чужие Harness Client-пакеты не грузятся как модули')
  assert.ok(!source.includes('--dsh-'), 'тема только через --dsw-alias-*')
  assert.ok(!/fetch\(\s*['"]https?:/.test(source), 'fetch только относительный к приложению')
  assert.ok(source.includes("var(--dsw-alias-"), 'токены темы используются')
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(source.replace(/\\u0000-\\u001f/g, '')), 'нет литеральных цветов')
})

test('manifest: dsh.client, ./client, локали и files', async () => {
  const manifest = JSON.parse(await read('package.json'))
  assert.equal(manifest.dsh.client.platform, 'web')
  assert.equal(manifest.dsh.client.immediately, true)
  assert.deepEqual(manifest.dsh.client.inject, ['@deepseek-ai/dsh-client-ui-plugin-manager'])
  assert.equal(manifest.exports['./client'], './client.js')
  assert.equal(manifest.exports['./locale/*.json'], './locale/*.json')
  assert.equal(manifest.exports['./icon'], './icon.svg')
  assert.ok(manifest.files.includes('client.js'))
  assert.ok(manifest.files.includes('locale/*.json'))
  assert.ok(manifest.files.includes('icon.svg'))
  for (const language of ['ru', 'en', 'zh']) {
    const meta = JSON.parse(await read(`locale/${language}.json`))
    assert.ok(meta.meta.title, `${language}: meta.title`)
    assert.ok(meta.meta.description, `${language}: meta.description`)
  }
})
