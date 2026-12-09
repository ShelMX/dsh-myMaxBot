import { existsSync } from 'node:fs'
import { createLease } from '../../lib/lease.mjs'

// Процесс-воркер держит замок-аренду несколько кругов и считает победы.
// После готовности ждёт файл-барьер: без него под нагрузкой второй процесс
// мог стартовать уже после выхода первого и «выиграть» опустевший замок.
const [, , file, rounds, go] = process.argv
const lease = createLease({ file, ttl: 15_000, heartbeatMs: 1_000 })
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
console.log('ready')
for (let attempt = 0; go && !existsSync(go) && attempt < 5_000; attempt += 1) await sleep(2)
let wins = 0
// Интервалы держания: from — первое подтверждение, to — последнее. Так тест
// проверяет взаимное исключение во времени, а не «один победитель на весь
// прогон»: после выхода первого замок законно переходит второму.
let from = 0
let to = 0
const intervals = []
for (let index = 0; index < Number(rounds ?? 10); index += 1) {
  const at = Date.now()
  if (await lease.ensure()) {
    wins += 1
    if (!from) from = at
    to = at
  } else if (from) {
    intervals.push({ from, to })
    from = 0
    to = 0
  }
  await sleep(50)
}
if (from) intervals.push({ from, to })
console.log(JSON.stringify({ pid: process.pid, boot: lease.boot, wins, intervals }))
