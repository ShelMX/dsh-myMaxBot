import { createLeader } from '../../lib/leader.mjs'

const [, , file, rounds] = process.argv
const leader = createLeader({ file, ttl: 15_000 })
let wins = 0
for (let i = 0; i < Number(rounds ?? 10); i += 1) {
  if (await leader.ensure()) wins += 1
  await new Promise((resolve) => setTimeout(resolve, 50))
}
console.log(JSON.stringify({ pid: process.pid, wins }))
