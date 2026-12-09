import { eventKey } from './claim.mjs'
import { DEFAULT_STALE_MS } from './journal.mjs'

/**
 * Цикл опроса MAX и единственное место, где решается «кто опрашивает».
 *
 * Волна (одна итерация):
 *   acquire (замок/соло) → resume (один раз) → transport.getUpdates(signal)
 *   → fence (замок всё ещё наш) → claim каждого mid (O_EXCL)
 *   → saved marker (только после заявок) → onUpdate.
 *
 * Сторож: если транспорт не ответил за `abortAfterMs`, AbortController рвёт
 * запрос, а цикл перезапускается в новой generation. Старый цикл, даже если
 * его промис никогда не завершится, результатов уже не применит: generation
 * не совпадёт.
 *
 * Ошибки политики: замок не пишется → опроса нет (fail-closed), кроме явного
 * `solo`; журнал не пишется → ход не начинается (fail-closed).
 */
export function createPoller({
  transport,
  lease,
  journal,
  trace,
  onUpdate = async () => {},
  onRecover = async () => {},
  onMarker = async () => {},
  onLeader = async () => {},
  onLose = () => {},
  solo = false,
  pollTimeout = 20,
  abortAfterMs = pollTimeout * 1000 + 15_000,
  waitMs = 1_000,
  checkMs = 1_000,
  // Сон/пробуждение: разрыв тика сторожа больше суммы опроса и минуты — это
  // пауза системы, а не медленный ответ коннектора и не длинный ход агента.
  // После паузы длиннее 5 минут маркер отстал настолько, что отвечать на всё
  // подряд нельзя (защита от шквала).
  wakeAfterMs = pollTimeout * 1000 + 60_000,
  // Идёт ход/очередь: длинный ход занимает event loop, но это не сон —
  // сторож не должен логировать wake:detected (проверено QA на ходе 61 с).
  busy = () => false,
  gapAfterMs = 300_000,
  gapKeep = 3,
  // Паузы после обрыва/ошибки: 1 → 2 → 5 → 15 → 30 (кап). Значение —
  // по числу неудач подряд; успешный опрос обнуляет серию.
  backoff = [1_000, 2_000, 5_000, 15_000, 30_000],
  resumeAfterMs = DEFAULT_STALE_MS,
  resumeEveryMs = 60_000,
  pruneEveryMs = 3_600_000,
  journalBackoff = [1_000, 2_000, 5_000],
  resume = true,
  now = Date.now,
  marker = () => null,
  claimKey = (update) => eventKey(update),
  updatesOf = (raw) => raw?.updates ?? [],
  markerOf = (raw) => (raw && typeof raw === 'object' ? raw.marker : undefined),
  log = () => {},
  warn = () => {},
  fail = warn,
} = {}) {
  if (!transport || typeof transport.getUpdates !== 'function') throw new Error('createPoller: нет transport.getUpdates')

  let running = false
  let generation = 0
  let loopInFlight = null
  let inflight = null
  let timer = null
  let wake = null
  let resolveStop = null
  let startedAt = 0
  let lastPollOkAt = 0
  // Дедлайн считается НА ПОПЫТКУ, а не от последнего успеха: иначе после
  // долгой паузы связи now - lastPollOkAt > abortAfterMs истинно навсегда и
  // каждый запрос обрывается мгновенно (живой случай: 363 poll:abort).
  let attemptStartedAt = 0
  // Тик сторожа: от него считается разрыв «система спала», а не от итераций
  // цикла (длинный ход агента растягивает итерацию, но не тик таймера).
  let watchLastAt = 0
  let pollWarned = false
  let leader = false
  let lockWarned = false
  let journalWarned = false
  let soloWarned = false
  let lastResumeAt = 0
  let pruneTimer = null
  let pollFails = 0
  // Серия отказов записи журнала: пауза 1→2→5 с, один WARN на серию и
  // счётчик в лог не чаще раза в 30 с. Без паузы цикл раскручивается в
  // шторм (проверено QA: 16 663 get_updates за 4 с при MAXBOT_SOLO=1).
  let journalFails = 0
  let lastJournalNoticeAt = 0

  function sleep(ms) {
    return new Promise((resolve) => {
      let timerId
      const done = () => {
        clearTimeout(timerId)
        if (wake === done) wake = null
        resolve()
      }
      timerId = setTimeout(done, Math.max(0, ms))
      timerId.unref?.()
      wake = done
    })
  }

  function wakeUp() {
    const fn = wake
    wake = null
    fn?.()
  }

  async function notifyLeader() {
    if (!leader) {
      leader = true
      try {
        await onLeader()
      } catch (error) {
        warn('leader:error', `onLeader упал: ${error?.message ?? error}`)
      }
    }
  }

  function notifyLose(reason) {
    if (leader) {
      leader = false
      try {
        onLose(reason)
      } catch (error) {
        warn('leader:error', `onLose упал: ${error?.message ?? error}`)
      }
    }
  }

  async function acquire() {
    if (solo) {
      if (!soloWarned) {
        warn('lock:solo', 'MAXBOT_SOLO=1 — замок не используется, экземпляр работает один')
        soloWarned = true
      }
      await notifyLeader()
      return true
    }
    try {
      const ok = await lease.ensure()
      if (ok) {
        await notifyLeader()
        return true
      }
      notifyLose('lock-busy')
      return false
    } catch (error) {
      if (!lockWarned) {
        lockWarned = true
        fail('lock:unwritable', `замок не пишется (${error?.code ?? error?.message ?? error}) — опрос не стартует`)
      }
      notifyLose('lock-unwritable')
      return false
    }
  }

  async function fence() {
    if (solo) return true
    try {
      const ok = await lease.ensure()
      if (!ok) notifyLose('lock-lost')
      return ok
    } catch (error) {
      fail('lock:unwritable', `замок не продлевается (${error?.code ?? error?.message ?? error}) — опрос остановлен`)
      notifyLose('lock-unwritable')
      return false
    }
  }

  async function maybeResume() {
    if (!resume) return
    if (lastResumeAt && now() - lastResumeAt < resumeEveryMs) return
    await resumeOnce()
  }

  async function resumeOnce() {
    if (!resume) return
    lastResumeAt = now()
    let candidates
    try {
      candidates = await journal.resumeCandidates(now(), { staleMs: resumeAfterMs })
    } catch (error) {
      warn('resume:error', `журнал не читается: ${error?.message ?? error}`)
      return
    }
    for (const candidate of candidates) {
      if (!running) return
      try {
        if (candidate.action === 'giveup') {
          await journal.stage(candidate.mid, 'failed', { reason: 'attempts-exhausted' })
          trace?.write('journal.stage', { mid: candidate.mid, stage: 'failed', reason: 'attempts-exhausted' })
          continue
        }
        await journal.bumpAttempt(candidate.mid)
        if (candidate.action === 'retry') {
          trace?.write('claim.retry', { mid: candidate.mid, attempts: candidate.record.attempts + 1 })
          await onUpdate(candidate.record.update, { mid: candidate.mid, resumed: true, journal })
        } else {
          trace?.write('answer.fail', { mid: candidate.mid, reason: 'resume-recover' })
          await onRecover(candidate)
          await journal.stage(candidate.mid, 'failed', { reason: 'resume-recover' })
        }
      } catch (error) {
        warn('resume:error', `восстановление ${candidate.mid}: ${error?.message ?? error}`)
      }
    }
  }

  function backoffDelay() {
    return backoff[Math.min(pollFails - 1, backoff.length - 1)]
  }

  function scheduleBackoff() {
    pollFails += 1
    const delay = backoffDelay()
    trace?.write('poll.backoff', { attempt: pollFails, delayMs: delay })
    return sleep(delay)
  }

  function resetSeries() {
    pollFails = 0
    pollWarned = false
  }

  // Один WARN на серию неудач: иначе после сна журнал забивается сотнями
  // одинаковых строк (живой случай: 363 `poll:abort`). Подробности — в trace.
  function warnSeries(code, message) {
    if (pollWarned) {
      trace?.write('poll.retry', { code, message })
      return
    }
    pollWarned = true
    warn(code, message)
  }

  async function renewLease(reason) {
    if (solo) {
      await notifyLeader()
      return true
    }
    try {
      const ok = await lease.ensure()
      if (ok) {
        await notifyLeader()
        return true
      }
      notifyLose('lock-busy')
      return false
    } catch (error) {
      fail('lock:unwritable', `замок не продлевается (${error?.code ?? error?.message ?? error}) — ${reason}`)
      notifyLose('lock-unwritable')
      return false
    }
  }

  /**
   * Разрыв тика больше `wakeAfterMs` — система спала или часы прыгнули.
   * Возвращает true, если пробуждение распознано: попытка и серия обрыва
   * сброшены, аренда продлена, в лог/трассу ушло `wake:detected`.
   */
  async function wakeIfJumped() {
    const t = now()
    const previous = watchLastAt
    watchLastAt = t
    if (!previous || t - previous <= wakeAfterMs) return false
    const gapMs = t - previous
    // Признак пробуждения — разрыв ТИКА СТОРОЖА (планировщик), а не разница
    // между итерациями цикла: длинный ход агента растягивает итерацию, а
    // сторож продолжает тикать. Если в этот момент идёт работа — это не сон.
    attemptStartedAt = t
    resetSeries()
    if (busy()) {
      trace?.write('wake.suppressed', { gapMs })
      return false
    }
    trace?.write('wake.detected', { gapMs })
    log('wake:detected', `разрыв тика ${Math.round(gapMs / 1000)} с — пробуждение; попытка сброшена, аренда продлевается`)
    await renewLease('пробуждение')
    return true
  }

  /** Сетевые коды «коннектор недоступен»: это ожидание, а не ошибка кода. */
  const CONNECTION_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'ETIMEDOUT', 'ENETUNREACH'])

  function failureCode(failure) {
    if (failure?.code) return failure.code
    const cause = failure?.cause?.code
    return cause ?? null
  }

  async function pollOnce(myGeneration) {
    if (!(await acquire())) {
      if (running && generation === myGeneration) await sleep(waitMs)
      return
    }
    if (!running || generation !== myGeneration) return
    await maybeResume()
    if (!running || generation !== myGeneration) return

    const controller = new AbortController()
    inflight = controller
    // Попытка начинается здесь и только здесь: сторож меряет её длительность,
    // а не возраст последнего успеха (иначе после сна — вечный шторм).
    attemptStartedAt = now()
    let batch = null
    let failure = null
    try {
      batch = await transport.getUpdates({
        marker: marker(),
        timeout: pollTimeout,
        signal: controller.signal,
      })
    } catch (error) {
      failure = error
    } finally {
      if (inflight === controller) inflight = null
    }
    if (!running || generation !== myGeneration) return

    if (failure) {
      const code = failureCode(failure)
      if (controller.signal.aborted) {
        trace?.write('poll.abort', { ms: now() - attemptStartedAt })
        warnSeries('poll:abort', `опрос не ответил за ${abortAfterMs} мс — попытка оборвана`)
      } else if (CONNECTION_CODES.has(code)) {
        trace?.write('poll.conn.wait', { code })
        warnSeries('conn:wait', `коннектор недоступен (${code}) — жду и повторяю, цикл живёт`)
      } else {
        trace?.write('poll.error', { code })
        warnSeries('poll:error', `опрос не удался: ${failure?.message ?? failure}`)
      }
      await scheduleBackoff()
      return
    }

    // Запоминаем возраст прошлого успеха ДО обновления: от него зависит
    // режим добора (маркер отстал больше чем на 5 минут).
    const previousOkAt = lastPollOkAt
    lastPollOkAt = now()
    attemptStartedAt = lastPollOkAt
    resetSeries()
    if (!(await fence())) return
    if (!running || generation !== myGeneration) return

    const raw = batch?.raw ?? batch
    const updates = Array.isArray(updatesOf(raw)) ? updatesOf(raw) : []
    trace?.write('batch.received', { count: updates.length, marker: markerOf(raw) ?? null })

    // Добор после паузы: маркер отстал больше чем на 5 минут. Отвечаем на три
    // последних сообщения, остальные закрываем в журнале как skipped/gap —
    // иначе после сна прилетает шквал ответов на всё, что накопилось.
    let pending = updates
    const sinceLastOkMs = previousOkAt ? now() - previousOkAt : 0
    if (sinceLastOkMs >= gapAfterMs && pending.length > gapKeep) {
      const skipped = pending.slice(0, -gapKeep)
      pending = pending.slice(-gapKeep)
      trace?.write('gap.detected', { sinceLastOkMs, skipped: skipped.length, kept: gapKeep })
      for (const update of skipped) {
        if (!running || generation !== myGeneration) break
        const key = claimKey(update)
        try {
          const result = await journal.claim(key, { update, pid: process.pid })
          if (result.won) {
            await journal.stage(key, 'skipped', { reason: 'gap' })
            trace?.write('update.skipped', { mid: key, reason: 'gap' })
          }
        } catch (error) {
          warn('gap:error', `пропуск ${key} не записан: ${error?.message ?? error}`)
        }
      }
    }

    const claimed = []
    for (const update of pending) {
      if (!running || generation !== myGeneration) break
      const key = claimKey(update)
      let result
      try {
        result = await journal.claim(key, { update, pid: process.pid })
      } catch (error) {
        journalFails += 1
        const notice = `журнал не пишется (${error?.code ?? error?.message ?? error}) — ход не начинается`
        if (!journalWarned) {
          journalWarned = true
          fail('journal:unwritable', notice)
        } else if (now() - lastJournalNoticeAt >= 30_000) {
          lastJournalNoticeAt = now()
          warn('journal:unwritable:series', `${notice}; попыток в серии: ${journalFails}`)
        }
        const delay = journalBackoff[Math.min(journalFails - 1, journalBackoff.length - 1)]
        await sleep(delay)
        return
      }
      // Журнал ответил — серия отказов кончилась (даже если заявка проиграна).
      journalFails = 0
      journalWarned = false
      if (!result.won) {
        trace?.write('claim.lose', { mid: key, by: result.record?.pid ?? null })
        continue
      }
      trace?.write('claim.win', { mid: key })
      claimed.push({ update, mid: key })
    }

    // Маркер — только после заявок и только вперёд (сам инкремент — в state).
    const nextMarker = markerOf(raw)
    if (nextMarker !== undefined && nextMarker !== null) {
      try {
        await onMarker(nextMarker)
        trace?.write('marker.saved', { marker: nextMarker })
      } catch (error) {
        warn('marker:error', `маркер не сохранён: ${error?.message ?? error}`)
      }
    }

    for (const item of claimed) {
      if (!running || generation !== myGeneration) break
      try {
        await onUpdate(item.update, { mid: item.mid, journal })
      } catch (error) {
        warn('update:error', `апдейт ${item.mid}: ${error?.message ?? error}`)
        try {
          await journal.stage(item.mid, 'failed', { reason: String(error?.message ?? error).slice(0, 300) })
        } catch {
          // журнал мог стать недоступен — следующий старт восстановит
        }
      }
    }
    if (!pending.length && running && generation === myGeneration) await sleep(waitMs)
  }

  function launch() {
    generation += 1
    const myGeneration = generation
    loopInFlight = (async () => {
      while (running && generation === myGeneration) {
        // Пробуждение распознаёт только сторож (его тик — планировщик).
        // Здесь разрыв итерации может быть длинным ходом агента.
        await pollOnce(myGeneration)
      }
    })()
    return loopInFlight
  }

  function restart() {
    if (!running) return
    generation += 1 // старый цикл теряет право применять результаты
    launch()
  }

  let watchdogBusy = false

  function startWatchdog() {
    timer = setInterval(() => {
      if (!running || watchdogBusy) return
      watchdogBusy = true
      void (async () => {
        try {
          if (await wakeIfJumped()) {
            // Сон/прыжок часов: простаивающий запрос рвём и начинаем заново,
            // иначе старый висит до своего таймаута, а новый цикл не стартует.
            const hanging = inflight
            if (hanging) {
              inflight = null
              try {
                hanging.abort(new Error('watchdog: пробуждение'))
              } catch {
                // уже оборван
              }
              restart()
            }
            return
          }
          const controller = inflight
          if (!controller) return
          const elapsed = now() - attemptStartedAt
          if (elapsed < abortAfterMs) return
          inflight = null
          generation += 1 // старый цикл теряет право применять результаты
          trace?.write('poll.abort', { ms: elapsed })
          warnSeries('poll:abort', `опрос не отвечает ${Math.round(elapsed / 1000)} с — обрываю попытку и перезапускаю цикл`)
          try {
            controller.abort(new Error('watchdog: транспорт не отвечает'))
          } catch {
            // уже оборван
          }
          // Обрыв — такая же неудача, как ошибка транспорта: пауза растёт
          // 1→2→5→15→30 с, иначе после сна/зависания цикл долбит равномерно.
          pollFails += 1
          const delay = backoffDelay()
          trace?.write('poll.backoff', { attempt: pollFails, delayMs: delay })
          await sleep(delay)
          if (running) launch()
        } finally {
          watchdogBusy = false
        }
      })()
    }, checkMs)
    timer.unref?.()
  }

  function stopWatchdog() {
    if (timer) clearInterval(timer)
    timer = null
  }

  async function pruneOnce() {
    if (typeof journal?.prune !== 'function') return
    try {
      await journal.prune(now())
      trace?.write('journal.prune', {})
    } catch (error) {
      warn('journal:prune', `журнал не чистится: ${error?.message ?? error}`)
    }
  }

  function startPrune() {
    // Чистка при старте (журнал мог вырасти, пока процесс не работал) и раз в час.
    void pruneOnce()
    pruneTimer = setInterval(() => { void pruneOnce() }, pruneEveryMs)
    pruneTimer.unref?.()
  }

  function stopPrune() {
    if (pruneTimer) clearInterval(pruneTimer)
    pruneTimer = null
  }

  async function start() {
    if (running) return
    running = true
    startedAt = now()
    lastPollOkAt = 0
    attemptStartedAt = 0
    // База отсчёта — старт: сон сразу после запуска тоже должен быть замечен.
    watchLastAt = startedAt
    pollWarned = false
    lastResumeAt = 0
    journalFails = 0
    lastJournalNoticeAt = 0
    pollFails = 0
    startPrune()
    startWatchdog()
    launch()
    return new Promise((resolve) => {
      resolveStop = resolve
    })
  }

  async function stop() {
    if (!running) {
      resolveStop?.()
      resolveStop = null
      return
    }
    running = false
    generation += 1
    stopWatchdog()
    stopPrune()
    const controller = inflight
    inflight = null
    try {
      controller?.abort(new Error('stop'))
    } catch {
      // уже оборван
    }
    wakeUp()
    try {
      // Не ждём вечно: транспорт мог проигнорировать abort. Generation уже
      // выросла, поэтому опоздавший результат старый цикл не применит.
      await Promise.race([loopInFlight, sleep(100)])
    } catch {
      // цикл не должен бросать
    }
    loopInFlight = null
    notifyLose('stop')
    if (!solo) {
      try {
        await lease.drop()
      } catch {
        // диск мог исчезнуть — замок протухнет сам
      }
    }
    resolveStop?.()
    resolveStop = null
  }

  /** Один шаг без запуска таймеров — для тестов и диагностики. */
  async function tickOnce() {
    const wasRunning = running
    running = true
    try {
      await pollOnce(generation)
    } finally {
      running = wasRunning
    }
  }

  return {
    start,
    stop,
    tickOnce,
    status: () => ({ running, leader, generation, lastPollOkAt, startedAt, attemptStartedAt }),
  }
}
