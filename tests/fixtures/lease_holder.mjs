import { createLease } from '../../lib/lease.mjs'

// Держатель замка для тестов: один ensure и долгий сон без вызовов ensure.
// Именно так проверяется, что heartbeat — отдельный таймер, а не побочный
// эффект следующего опроса.
const [file, holdMs] = process.argv.slice(2)
const lease = createLease({
  file,
  heartbeat: process.env.HEARTBEAT_MS !== 'off',
  heartbeatMs: Number(process.env.HEARTBEAT_MS ?? 5_000),
  ttl: Number(process.env.TTL ?? 60_000),
  staleLimit: Number(process.env.STALE ?? 240_000),
})
const ok = await lease.ensure()
process.stdout.write(JSON.stringify({ ok, pid: process.pid, boot: lease.boot }) + '\n')
await new Promise((resolve) => setTimeout(resolve, Number(holdMs)))
await lease.drop()
process.exit(0)
