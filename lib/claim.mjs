import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

/**
 * Заявка на событие: первое прохождение создаёт файл `wx`, остальные видят
 * `EEXIST`. Нужна, когда один и тот же апдейт приходит дважды — при повторной
 * доставке MAX или при перезапуске опроса.
 *
 * Ключ обязан быть одинаковым при повторной доставке: не timestamp, а mid.
 */
export function eventKey(update) {
  const message = update?.message ?? update?.callback?.message
  const direct = update?.update_id ?? update?.id ?? message?.id ?? message?.body?.mid ?? update?.callback?.callback_id
  if (direct !== undefined && direct !== null && String(direct) !== '') return String(direct)
  const chat = message?.chat_id ?? message?.chat?.id ?? ''
  const sender = message?.sender?.user_id ?? ''
  return [update?.update_type ?? 'event', chat, sender, message?.timestamp ?? update?.timestamp ?? '']
    .filter((part) => part !== '')
    .join(':')
}

export async function claimEvent(dir, key, owner = process.pid) {
  if (!key) return true
  const safe = String(key).replace(/[^\w.@:-]/g, '_').slice(0, 180)
  await mkdir(dir, { recursive: true })
  try {
    await writeFile(path.join(dir, safe), String(owner), { flag: 'wx' })
    return true
  } catch (error) {
    if (error?.code === 'EEXIST') return false
    return true
  }
}
