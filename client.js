// dsh-myMaxBot — browser half.
//
// One seat only: the bundle's own configuration on its page in Plugins
// (`plugins.bundle.config`, key = package name). No pill, no overlay, no
// navigation button. The form owns its draft and writes through the Host route
// `/plugin/maxbot/api/settings`; the page's `form` prop is not used.
//
// Resources are registered inside `apply`; the factory is side-effect free.

window.__ModuleLoader__.load({
  id: 'dsh-myMaxBot',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useMemo, useState } = React

    const NS = 'maxbot.settings'
    const API = '/plugin/maxbot/api'
    const TRANSPORTS = ['auto', 'mcp', 'direct']
    const ADVANCED = ['pollTimeout', 'maxChunk']

    // ---------------------------------------------------------------- copy

    function pluralIds(value) {
      return String(value ?? '')
        .split(/[\s,]+/)
        .map((part) => part.trim())
        .filter(Boolean)
        .filter((part, index, all) => all.indexOf(part) === index)
    }

    function connectionValue(effective, connections) {
      const saved = String(effective?.connection ?? '')
      const hit = (connections ?? []).find((row) =>
        row.id === saved || row.label === saved || `${row.provider}:${row.label}` === saved)
      return hit ? `${hit.provider}:${hit.label}` : saved
    }

    function formFrom(effective, connections, hints = {}) {
      return {
        transport: String(effective?.transport ?? 'auto'),
        apiUrl: String(effective?.apiUrl ?? ''),
        mcpUrl: String(effective?.mcpUrl ?? ''),
        mcpTimeoutMs: String(effective?.mcpTimeoutMs ?? ''),
        tokenFile: String(effective?.tokenFile ?? ''),
        connection: connectionValue(effective, connections),
        workspaceDir: String(effective?.workspaceDir ?? ''),
        // Пусто в конфиге = «авто по каталогу»; явный пустой выбор — Ungrouped.
        workspaceId: hints.workspaceIdExplicit ? String(effective?.workspaceId ?? '') : '__auto__',
        threadMask: String(effective?.threadMask ?? ''),
        owner: String(effective?.owner ?? ''),
        allowlist: String(effective?.allowlist ?? ''),
        pollTimeout: String(effective?.pollTimeout ?? ''),
        maxChunk: String(effective?.maxChunk ?? ''),
      }
    }

    function canonical(form) {
      return {
        transport: String(form.transport ?? 'auto'),
        apiUrl: String(form.apiUrl ?? '').trim(),
        mcpUrl: String(form.mcpUrl ?? '').trim(),
        mcpTimeoutMs: Number(form.mcpTimeoutMs),
        tokenFile: String(form.tokenFile ?? '').trim(),
        connection: String(form.connection ?? '').trim(),
        workspaceDir: String(form.workspaceDir ?? '').trim(),
        workspaceId: String(form.workspaceId ?? '__auto__'),
        threadMask: String(form.threadMask ?? '').trim(),
        owner: String(form.owner ?? '').trim(),
        allowlist: pluralIds(form.allowlist).join(','),
        pollTimeout: Number(form.pollTimeout),
        maxChunk: Number(form.maxChunk),
      }
    }

    function httpUrl(value) {
      const text = String(value ?? '').trim()
      if (!text) return false
      try {
        const url = new URL(text)
        return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password && !text.includes('#')
      } catch {
        return false
      }
    }

    function isNumberIn(value, min, max) {
      const number = Number(value)
      return Number.isInteger(number) && number >= min && number <= max
    }

    function validateForm(form) {
      const errors = {}
      if (!TRANSPORTS.includes(form.transport)) errors.transport = 'validation.transport'
      if (!httpUrl(form.apiUrl)) errors.apiUrl = 'validation.url'
      if (form.transport !== 'direct' && !httpUrl(form.mcpUrl)) errors.mcpUrl = 'validation.url'
      if (form.transport !== 'direct' && !isNumberIn(form.mcpTimeoutMs, 1000, 120000)) errors.mcpTimeoutMs = 'validation.number'
      if (!String(form.tokenFile ?? '').trim()) errors.tokenFile = 'validation.path'
      if (!String(form.connection ?? '').trim()) errors.connection = 'validation.connection'
      if (String(form.workspaceDir ?? '').trim() && !/^(~\/|\/)/.test(String(form.workspaceDir).trim())) errors.workspaceDir = 'validation.path'
      if (String(form.threadMask ?? '').trim().length > 200) errors.threadMask = 'validation.threadMask'
      if (String(form.workspaceId ?? '').trim().length > 128) errors.workspaceId = 'validation.workspace'
      const owner = String(form.owner ?? '').trim()
      if (owner && !/^[0-9]{1,32}$/.test(owner)) errors.owner = 'validation.owner'
      const ids = pluralIds(form.allowlist)
      if (ids.length > 200 || ids.some((id) => !/^[0-9]{1,32}$/.test(id))) errors.allowlist = 'validation.allowlist'
      if (!isNumberIn(form.pollTimeout, 1, 90)) errors.pollTimeout = 'validation.number'
      if (!isNumberIn(form.maxChunk, 500, 4000)) errors.maxChunk = 'validation.number'
      return errors
    }

    // ---------------------------------------------------------------- fetch

    async function api(path, init) {
      const response = await fetch(API + path, init)
      const data = await response.json().catch(() => ({}))
      if (!response.ok) {
        const error = new Error(data?.error?.message || `HTTP ${response.status}`)
        error.code = data?.error?.code || 'upstream'
        error.status = response.status
        throw error
      }
      return data
    }

    // ---------------------------------------------------------------- styles
    //
    // Only theme tokens: a renamed token degrades the look, it never breaks the
    // page. No literal colors outside artwork.

    const CSS = `
      .maxbot-settings { display:flex; flex-direction:column; gap:18px; color:var(--dsw-alias-label-primary); font-size:13px; line-height:1.5; }
      .maxbot-section { border:1px solid var(--dsw-alias-border-l2); background:var(--dsw-alias-bg-layer-1); border-radius:10px; padding:14px 16px; display:flex; flex-direction:column; gap:12px; }
      .maxbot-section h3 { margin:0; font-size:13px; font-weight:600; color:var(--dsw-alias-label-primary); }
      .maxbot-row { display:flex; flex-direction:column; gap:4px; }
      .maxbot-label { font-size:12px; color:var(--dsw-alias-label-secondary); }
      .maxbot-hint { font-size:11.5px; color:var(--dsw-alias-label-caption); }
      .maxbot-error { font-size:11.5px; color:var(--dsw-alias-state-error-primary); }
      .maxbot-input, .maxbot-select { box-sizing:border-box; width:100%; max-width:560px; padding:7px 9px; font:inherit; font-size:12.5px; border-radius:7px; border:1px solid var(--dsw-alias-border-l2); background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); }
      .maxbot-input:focus, .maxbot-select:focus { outline:2px solid var(--dsw-alias-border-selected); outline-offset:1px; }
      .maxbot-input:disabled, .maxbot-select:disabled { opacity:0.6; }
      .maxbot-radios { display:flex; flex-wrap:wrap; gap:14px; }
      .maxbot-radio { display:inline-flex; align-items:center; gap:6px; font-size:12.5px; color:var(--dsw-alias-label-primary); cursor:pointer; }
      .maxbot-actions { display:flex; flex-wrap:wrap; align-items:center; gap:10px; }
      .maxbot-button { padding:6px 12px; border-radius:7px; border:1px solid var(--dsw-alias-border-l2); background:transparent; color:var(--dsw-alias-label-primary); font:inherit; font-size:12.5px; cursor:pointer; }
      .maxbot-button:focus-visible { outline:2px solid var(--dsw-alias-border-selected); outline-offset:1px; }
      .maxbot-button[disabled] { opacity:0.5; cursor:default; }
      .maxbot-button-primary { background:var(--dsw-alias-button-primary-fill); color:var(--dsw-alias-label-primary-foreground); border-color:transparent; }
      .maxbot-button-secondary { background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-secondary); }
      .maxbot-banner { border:1px solid var(--dsw-alias-state-warn-primary); border-radius:8px; padding:8px 10px; font-size:12px; color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-layer-2); }
      .maxbot-banner-error { border-color:var(--dsw-alias-state-error-primary); }
      .maxbot-banner-ok { border-color:var(--dsw-alias-state-success-primary); }
      .maxbot-check { display:flex; flex-direction:column; gap:4px; font-size:12px; }
      .maxbot-check-ok { color:var(--dsw-alias-state-success-primary); }
      .maxbot-check-fail { color:var(--dsw-alias-state-error-primary); }
      .maxbot-details { border:1px solid var(--dsw-alias-border-l3); border-radius:10px; padding:12px 16px; background:var(--dsw-alias-bg-layer-1); }
      .maxbot-details summary { cursor:pointer; font-size:12.5px; color:var(--dsw-alias-label-secondary); }
      .maxbot-details-body { display:flex; flex-direction:column; gap:12px; padding-top:12px; }
      .maxbot-grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(220px, 1fr)); gap:12px; }
    `

    // ---------------------------------------------------------------- controls

    function SettingsForm(props) {
      const t = typeof props.t === 'function' ? props.t : (key) => key
      const [snapshot, setSnapshot] = useState(null)
      const [connections, setConnections] = useState([])
      const [workspaces, setWorkspaces] = useState([])
      const [connectionError, setConnectionError] = useState('')
      const [draft, setDraft] = useState(null)
      const [loading, setLoading] = useState(true)
      const [loadError, setLoadError] = useState('')
      const [saving, setSaving] = useState(false)
      const [notice, setNotice] = useState('')
      const [noticeTone, setNoticeTone] = useState('')
      const [fieldErrors, setFieldErrors] = useState({})
      const [checking, setChecking] = useState(false)
      const [checkResult, setCheckResult] = useState(null)
      const [reloadKey, setReloadKey] = useState(0)

      useEffect(() => {
        const controller = new AbortController()
        let alive = true
        setLoading(true)
        setLoadError('')
        ;(async () => {
          try {
            const settings = await api('/settings', { signal: controller.signal })
            let list = []
            let registryError = ''
            try {
              const registry = await api('/connections', { signal: controller.signal })
              list = Array.isArray(registry.connections) ? registry.connections : []
            } catch (error) {
              if (controller.signal.aborted) return
              registryError = error?.code || 'upstream'
            }
            let workspaceList = []
            try {
              const registry = await api('/workspaces', { signal: controller.signal })
              workspaceList = Array.isArray(registry.workspaces) ? registry.workspaces : []
            } catch {
              /* список воркспейсов не критичен: поле остаётся со значением */
            }
            if (!alive) return
            setSnapshot(settings)
            setConnections(list)
            setWorkspaces(workspaceList)
            setConnectionError(registryError)
            setDraft(formFrom(settings.effective, list, settings.hints))
          } catch (error) {
            if (!alive || controller.signal.aborted) return
            setLoadError(error?.code || 'load')
          } finally {
            if (alive) setLoading(false)
          }
        })()
        return () => { alive = false; controller.abort() }
      }, [reloadKey])

      const basis = useMemo(
        () => (snapshot ? formFrom(snapshot.effective, connections, snapshot.hints) : null),
        [snapshot, connections],
      )

      const dirty = useMemo(() => {
        if (!draft || !basis) return false
        return JSON.stringify(canonical(draft)) !== JSON.stringify(canonical(basis))
      }, [draft, basis])

      const hints = snapshot?.hints ?? {}
      const writable = hints.writable === true
      const tokenReady = hints.tokenConfigured !== false
      const editable = writable && !saving && !loading

      function setField(key, value) {
        setDraft((current) => (current ? { ...current, [key]: value } : current))
        setFieldErrors((current) => {
          if (!current[key]) return current
          const next = { ...current }
          delete next[key]
          return next
        })
        setNotice('')
      }

      function resetDraft() {
        if (basis) setDraft({ ...basis })
        setFieldErrors({})
        setNotice('')
      }

      async function reload() {
        setNotice('')
        setReloadKey((value) => value + 1)
      }

      async function reloadConnections() {
        try {
          const registry = await api('/connections')
          const list = Array.isArray(registry.connections) ? registry.connections : []
          setConnections(list)
          setDraft((current) => (current ? { ...current, connection: connectionValue({ connection: current.connection }, list) } : current))
          setConnectionError('')
        } catch (error) {
          setConnectionError(error?.code || 'upstream')
        }
      }

      async function save() {
        if (!draft || !basis || saving) return
        const errors = validateForm(draft)
        setFieldErrors(errors)
        if (Object.keys(errors).length) return
        const next = canonical(draft)
        const before = canonical(basis)
        const values = {}
        for (const key of Object.keys(next)) {
          // Скрытые при transport=direct поля не пишем: их значения не относятся к выбору.
          if (next.transport === 'direct' && (key === 'mcpUrl' || key === 'mcpTimeoutMs')) continue
          if (next[key] === before[key]) continue
          // «Авто» — это отсутствие ключа, а не пустая строка (пустая = Ungrouped).
          if (key === 'workspaceId' && next[key] === '__auto__') values.workspaceId = null
          else values[key] = next[key]
        }
        if (!Object.keys(values).length) {
          setNotice(t('saved'))
          setNoticeTone('ok')
          return
        }
        setSaving(true)
        setNotice('')
        try {
          const result = await api('/settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(values),
          })
          setNoticeTone('ok')
          const createdCount = Array.isArray(result.threadsCreated) ? result.threadsCreated.length : 0
          const pendingCount = Number(result.threadsPending) || 0
          const threads = createdCount || pendingCount
            ? ' ' + t('threadsCreated') + ' ' + createdCount + ', ' + t('threadsPending') + ' ' + pendingCount + '.'
            : ''
          setNotice((result.restart === false ? t('saved') : t('savedRestart')) + threads)
          // Строка перезапускается: ответ мог не дойти. Трижды перечитываем
          // настройки и показываем то, что реально применилось.
          for (let attempt = 0; attempt < 3; attempt += 1) {
            await new Promise((resolve) => setTimeout(resolve, 500))
            try {
              const fresh = await api('/settings')
              setSnapshot(fresh)
              setDraft(formFrom(fresh.effective, connections, fresh.hints))
              break
            } catch {
              /* строка ещё поднимается — следующая попытка */
            }
          }
        } catch (error) {
          // Ответ мог потеряться из-за перезапуска строки: перечитываем и
          // подтверждаем значения, а не объявляем ошибку вслепую.
          if (!error?.status) {
            let applied = false
            let fresh = null
            for (let attempt = 0; attempt < 3; attempt += 1) {
              await new Promise((resolve) => setTimeout(resolve, 500))
              try {
                fresh = await api('/settings')
                break
              } catch {
                /* строка ещё поднимается */
              }
            }
            if (fresh) {
              setSnapshot(fresh)
              setDraft(formFrom(fresh.effective, connections, fresh.hints))
              const confirmed = canonical(formFrom(fresh.effective, connections))
              applied = Object.entries(values).every(([key, value]) => {
                if (key === 'workspaceDir') return true
                if ((key === 'threadName' || key === 'allowlist') && value === '') return true
                return confirmed[key] === value
              })
            }
            setNoticeTone(applied ? 'ok' : 'error')
            setNotice(applied ? t('savedRestart') : t('saveUnknown'))
          } else {
            setNoticeTone('error')
            const code = error?.code ?? 'save-failed'
            setNotice(t('error.' + code) === 'error.' + code ? (error?.message || t('error.save-failed')) : t('error.' + code))
          }
        } finally {
          setSaving(false)
        }
      }

      async function checkConnection() {
        if (!draft || checking) return
        setChecking(true)
        setCheckResult(null)
        try {
          const result = await api('/check', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ connection: draft.connection }),
          })
          setCheckResult({ ok: result.ok === true, text: result.text || '', ms: result.ms })
        } catch (error) {
          const code = error?.code ?? 'upstream'
          const text = t('error.' + code) === 'error.' + code ? (error?.message || t('error.upstream')) : t('error.' + code)
          setCheckResult({ ok: false, text, ms: 0 })
        } finally {
          setChecking(false)
        }
      }

      if (loading) {
        return h('div', { className: 'maxbot-settings', 'data-maxbot-settings': 'loading' },
          h('style', null, CSS),
          h('div', { className: 'maxbot-section', role: 'status' }, t('loading')))
      }

      if (loadError || !draft || !basis) {
        return h('div', { className: 'maxbot-settings', 'data-maxbot-settings': 'error' },
          h('style', null, CSS),
          h('div', { className: 'maxbot-banner maxbot-banner-error', role: 'alert' }, t('loadError')),
          h('div', { className: 'maxbot-actions' },
            h('button', { type: 'button', className: 'maxbot-button maxbot-button-secondary', onClick: reload }, t('retry'))))
      }

      const field = (id, labelKey, control, hintKey, errorKey, extra) => h('div', { className: 'maxbot-row', key: id },
        h('label', { className: 'maxbot-label', htmlFor: id }, t(labelKey)),
        control,
        errorKey ? h('div', { className: 'maxbot-error', role: 'alert' }, t(errorKey)) : null,
        hintKey ? h('div', { className: 'maxbot-hint' }, hintKey) : null,
        extra ?? null)

      const textInput = (id, key, options = {}) => h('input', {
        id,
        className: 'maxbot-input',
        type: options.type ?? 'text',
        inputMode: options.inputMode,
        value: draft[key],
        disabled: !editable,
        onChange: (event) => setField(key, event.target.value),
        autoComplete: 'off',
        spellCheck: false,
      })

      const saveDisabled = !editable || !dirty || saving
      const selectedKnown = connections.some((row) =>
        `${row.provider}:${row.label}` === draft.connection || row.id === draft.connection || row.label === draft.connection)

      return h('div', { className: 'maxbot-settings', 'data-maxbot-settings': 'ready' },
        h('style', null, CSS),

        !writable
          ? h('div', { className: 'maxbot-banner', role: 'alert' },
            t(hints.reason === 'entry-missing' ? 'noEntry' : 'noEditor'))
          : null,
        hints.webServer === false
          ? h('div', { className: 'maxbot-banner', role: 'alert' }, t('noWebServer'))
          : null,

        h('section', { className: 'maxbot-section' },
          h('h3', null, t('transportSection')),
          h('div', { className: 'maxbot-row' },
            h('span', { className: 'maxbot-label' }, t('transportLabel')),
            h('div', { className: 'maxbot-radios', role: 'radiogroup', 'aria-label': t('transportLabel') },
              TRANSPORTS.map((value) => h('label', { className: 'maxbot-radio', key: value },
                h('input', {
                  type: 'radio',
                  name: 'maxbot-transport',
                  value,
                  checked: draft.transport === value,
                  disabled: !editable,
                  onChange: () => setField('transport', value),
                }),
                t('transport.' + value)))),
            h('div', { className: 'maxbot-hint' }, t('transportHelp'))),
          field('maxbot-api-url', 'apiUrlLabel', textInput('maxbot-api-url', 'apiUrl'), t('apiUrlHelp'), fieldErrors.apiUrl),
          draft.transport !== 'direct'
            ? field('maxbot-mcp-url', 'mcpUrlLabel', textInput('maxbot-mcp-url', 'mcpUrl'), t('mcpUrlHelp'), fieldErrors.mcpUrl)
            : null,
          draft.transport !== 'direct'
            ? field('maxbot-mcp-timeout', 'mcpTimeoutLabel', textInput('maxbot-mcp-timeout', 'mcpTimeoutMs', { type: 'number', inputMode: 'numeric' }), t('mcpTimeoutHelp'), fieldErrors.mcpTimeoutMs)
            : null,
          field('maxbot-token-file', 'tokenFileLabel', textInput('maxbot-token-file', 'tokenFile'), t('tokenFileHelp'), fieldErrors.tokenFile)),

        h('section', { className: 'maxbot-section' },
          h('h3', null, t('connectionSection')),
          field('maxbot-connection', 'connectionLabel',
            h('select', {
              id: 'maxbot-connection',
              className: 'maxbot-select',
              value: draft.connection,
              disabled: !editable || connections.length === 0,
              onChange: (event) => setField('connection', event.target.value),
            },
            connections.map((row) => h('option', { key: row.id || `${row.provider}:${row.label}`, value: `${row.provider}:${row.label}` },
              `${row.label} (${row.status || row.provider})`)),
            !selectedKnown && draft.connection
              ? h('option', { value: draft.connection }, t('connectionNotInRegistry') + ' — ' + draft.connection)
              : null),
            connections.length ? t('connectionHelp') : (connectionError ? t('error.' + connectionError) : t('connectionHelp')),
            fieldErrors.connection),
          !tokenReady ? h('div', { className: 'maxbot-hint' }, t('tokenMissing')) : null,
          h('div', { className: 'maxbot-actions' },
            h('button', {
              type: 'button',
              className: 'maxbot-button maxbot-button-secondary',
              disabled: !editable || checking || !tokenReady,
              onClick: checkConnection,
            }, checking ? t('checking') : t('checkButton')),
            h('button', {
              type: 'button',
              className: 'maxbot-button',
              disabled: !editable || checking || !tokenReady,
              onClick: reloadConnections,
            }, t('refreshConnections'))),
          checkResult
            ? h('div', { className: 'maxbot-check', role: 'status', 'aria-live': 'polite' },
              h('div', { className: checkResult.ok ? 'maxbot-check-ok' : 'maxbot-check-fail' },
                (checkResult.ok ? t('checkOk') : t('checkFail')) + (checkResult.text ? ': ' + checkResult.text : '')),
              h('div', { className: 'maxbot-hint' }, t('checkMs') + ' ' + checkResult.ms + ' ms'))
            : null),

        h('section', { className: 'maxbot-section' },
          h('h3', null, t('workspaceSection')),
          field('maxbot-workspace', 'workspaceLabel',
            h('select', {
              id: 'maxbot-workspace',
              className: 'maxbot-select',
              value: draft.workspaceId,
              disabled: !editable,
              onChange: (event) => setField('workspaceId', event.target.value),
            },
            h('option', { value: '__auto__' }, t('workspaceAuto')),
            h('option', { value: '' }, t('workspaceUngrouped')),
            workspaces.map((row) => h('option', { key: row.id, value: row.id }, row.title || row.id)),
            draft.workspaceId && draft.workspaceId !== '__auto__'
              && !workspaces.some((row) => row.id === draft.workspaceId)
              ? h('option', { value: draft.workspaceId }, t('workspaceNotInList') + ' — ' + draft.workspaceId)
              : null),
            t('workspaceHelp'),
            fieldErrors.workspaceId,
            hints.workspaceIdSet
              ? h('div', { className: 'maxbot-hint' }, t('workspaceIdWins'))
              : null),
          field('maxbot-workspace-dir', 'workspaceDirLabel', textInput('maxbot-workspace-dir', 'workspaceDir'),
            t('workspaceActual') + ' ' + hints.workspaceDirActual,
            fieldErrors.workspaceDir,
            h('div', { className: 'maxbot-hint' }, t('workspaceDirHelp') + ' ' + t('portableHint'))),
          field('maxbot-thread-mask', 'threadMaskLabel', textInput('maxbot-thread-mask', 'threadMask'),
            t('threadMaskHelp'),
            fieldErrors.threadMask,
            h('div', { className: 'maxbot-hint' }, t('threadMaskExample')))),

        h('section', { className: 'maxbot-section' },
          h('h3', null, t('rightsSection')),
          field('maxbot-owner', 'ownerLabel', textInput('maxbot-owner', 'owner'),
            hints.ownerActual ? t('ownerActual') + ' ' + hints.ownerActual : t('ownerDefault'),
            fieldErrors.owner,
            h('div', { className: 'maxbot-hint' }, t('ownerHelp'))),
          field('maxbot-allowlist', 'allowlistLabel',
            h('textarea', {
              id: 'maxbot-allowlist',
              className: 'maxbot-input',
              rows: 3,
              value: draft.allowlist,
              disabled: !editable,
              onChange: (event) => setField('allowlist', event.target.value),
              spellCheck: false,
            }),
            t('allowlistHelp'),
            fieldErrors.allowlist,
            h('div', { className: 'maxbot-hint' }, t('allowlistEmptyHint')))),

        h('details', { className: 'maxbot-details' },
        h('summary', null, t('advancedToggle')),
        h('div', { className: 'maxbot-details-body' },
          h('div', { className: 'maxbot-grid' },
            field('maxbot-poll-timeout', 'pollTimeoutLabel', textInput('maxbot-poll-timeout', 'pollTimeout', { type: 'number', inputMode: 'numeric' }), t('pollTimeoutHelp'), fieldErrors.pollTimeout),
            field('maxbot-max-chunk', 'maxChunkLabel', textInput('maxbot-max-chunk', 'maxChunk', { type: 'number', inputMode: 'numeric' }), t('maxChunkHelp'), fieldErrors.maxChunk)))),

        notice
          ? h('div', {
            className: 'maxbot-banner' + (noticeTone === 'error' ? ' maxbot-banner-error' : noticeTone === 'ok' ? ' maxbot-banner-ok' : ''),
            role: 'status',
            'aria-live': 'polite',
          }, notice)
          : null,

        h('div', { className: 'maxbot-actions' },
          h('button', {
            type: 'button',
            className: 'maxbot-button maxbot-button-primary',
            disabled: saveDisabled,
            onClick: save,
          }, saving ? t('saving') : t('save')),
          h('button', {
            type: 'button',
            className: 'maxbot-button maxbot-button-secondary',
            disabled: !editable || !dirty,
            onClick: resetDraft,
          }, t('resetDraft')),
          h('span', { className: 'maxbot-hint' }, t('restartNote'))))
    }

    // ---------------------------------------------------------------- plugin

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const dict = {
          ru: {
            loading: 'Загружаю настройки…',
            loadError: 'Настройки не загрузились. Проверьте, что плагин активен, и повторите.',
            retry: 'Повторить',
            noEditor: 'В этом профиле нет редактора конфигурации: настройки доступны только через правку профиля.',
            noEntry: 'Строка max-bot не найдена в профиле: запись настроек недоступна.',
            noWebServer: 'В этом профиле нет HTTP-моста: настройки доступны только через файл профиля.',
            transportSection: 'Транспорт',
            transportLabel: 'Как бот ходит к коннектору',
            transportHelp: 'auto — проба MCP и откат на прямой вызов; mcp — только MCP, без тихого отката; direct — MCP не трогаем.',
            'transport.auto': 'auto — проба и откат',
            'transport.mcp': 'mcp — обязателен',
            'transport.direct': 'direct — напрямую',
            apiUrlLabel: 'Адрес conn-api',
            apiUrlHelp: 'Прямые вызовы коннектора, обычно http://127.0.0.1:8010.',
            mcpUrlLabel: 'Адрес MCP коннектора',
            mcpUrlHelp: 'Используется при транспорте auto и mcp.',
            mcpTimeoutLabel: 'Таймаут MCP, мс',
            mcpTimeoutHelp: 'От 1000 до 120000 мс. Долгий опрос не режется этим таймаутом.',
            tokenFileLabel: 'Файл токена',
            tokenFileHelp: 'Токен доступа к коннектору, не токен бота. Нужен на пути direct и для согласований.',
            connectionSection: 'Подключение',
            connectionLabel: 'Подключение MAX',
            connectionHelp: 'Список берётся из реестра коннектора; сохранённое значение показывается, даже если пропало из реестра.',
            connectionNotInRegistry: 'Сохранено (нет в реестре)',
            tokenMissing: 'Файл токена не найден: список и проверка связи недоступны.',
            checkButton: 'Проверить связь',
            checking: 'Проверяю…',
            refreshConnections: 'Обновить список',
            checkOk: 'Связь есть',
            checkFail: 'Связи нет',
            checkMs: 'Заняло',
            workspaceSection: 'Рабочий каталог и тред',
            workspaceLabel: 'Воркспейс',
            workspaceAuto: 'Авто — по каталогу',
            workspaceUngrouped: 'Ungrouped — без воркспейса',
            workspaceNotInList: 'Сохранён (нет в списке)',
            workspaceHelp: 'Имя из реестра воркспейсов. Ungrouped — не привязывать; авто — как сейчас, по каталогу.',
            workspaceDirLabel: 'Рабочий каталог треда',
            workspaceActual: 'Фактический:',
            workspaceDirHelp: 'Пусто — действует cwd из профиля. Новый каталог применяется к новым тредам.',
            portableHint: 'Переносимый вариант (каталог должен существовать): ~/.dsh/maxbot-workspace',
            workspaceIdWins: 'Выбран воркспейс: он сильнее каталога, смена каталога не подействует.',
            threadMaskLabel: 'Маска имени треда',
            threadMaskHelp: 'Плейсхолдеры: {messenger}, {bot}, {user}. Неизвестный плейсхолдер остаётся как есть.',
            threadMaskExample: 'Пример: (MAX) LuckAI - Владелец',
            threadsCreated: 'Создано тредов:',
            threadsPending: 'при первом сообщении:',
            rightsSection: 'Права',
            ownerLabel: 'Владелец (MAX user_id)',
            ownerHelp: 'Админские команды: /model, /goal, /plan, /rethread и кнопки согласования. Пусто — как раньше: их может любой из белого списка.',
            ownerDefault: 'Не задан: админские команды доступны белому списку.',
            ownerActual: 'Сейчас владелец:',
            allowlistLabel: 'Белый список (user_id через запятую)',
            allowlistHelp: 'Кто может писать боту. Пусто — действует прежний allowed.',
            allowlistEmptyHint: 'Владелец всегда может писать. Очистка поля возвращает белый список из allowed.',
            advancedToggle: 'Дополнительно',
            pollTimeoutLabel: 'Long polling, секунды',
            pollTimeoutHelp: 'От 1 до 90 секунд.',
            maxChunkLabel: 'Длина куска сообщения',
            maxChunkHelp: 'От 500 до 4000 символов (предел сообщения MAX).',
            save: 'Сохранить',
            saving: 'Сохраняю…',
            resetDraft: 'Сбросить черновик',
            saved: 'Сохранено.',
            savedRestart: 'Сохранено. Строка max-bot перезапускается.',
            saveUnknown: 'Сохранение отправлено, но ответ потерялся. Перечитайте страницу, чтобы увидеть применённые значения.',
            restartNote: 'Сохранение перезапускает строку max-bot; текущий ответ может прерваться.',
            'error.entry-missing': 'Строка max-bot недоступна: профиль изменился или строка не активна.',
            'error.override': 'Значение перекрыто другим слоем профиля — запись отклонена.',
            'error.invalid': 'Проверьте значения полей.',
            'error.not-a-directory': 'Рабочий каталог не найден.',
            'error.unauthorized': 'Запрос отклонён: страница и приложение на разных адресах.',
            'error.config-editor': 'В профиле нет редактора конфигурации.',
            'error.token-file': 'Файл токена коннектора не найден.',
            'error.upstream': 'Коннектор не ответил или ответил ошибкой.',
            'error.timeout': 'Коннектор не ответил вовремя.',
            'error.throttled': 'Проверка не чаще одного раза в секунду.',
            'error.conflict': 'Настройки изменились в другом окне: перечитайте страницу.',
            'error.save-failed': 'Запись не удалась. Прочитайте страницу заново.',
            'error.inactive': 'Строка max-bot не активна: запись недоступна.',
            'error.not-found': 'Маршрут настроек не найден.',
            'error.method': 'Метод запроса не поддерживается.',
            'error.content-type': 'Сервер ждёт JSON.',
            'error.too-large': 'Слишком большое тело запроса.',
            'error.internal': 'Внутренняя ошибка маршрута настроек.',
            'validation.transport': 'Выберите auto, mcp или direct.',
            'validation.url': 'Нужен адрес http(s):// без логина и #.',
            'validation.number': 'Число вне допустимого диапазона.',
            'validation.path': 'Нужен абсолютный путь или ~/…',
            'validation.connection': 'Выберите подключение.',
            'validation.threadMask': 'Не больше 200 символов.',
            'validation.workspace': 'Не больше 128 символов.',
            'validation.owner': 'Один числовой MAX user_id или пусто.',
            'validation.allowlist': 'Только числовые MAX user_id, не больше 200.',
          },
          en: {
            loading: 'Loading settings…',
            loadError: 'Settings did not load. Check that the plugin is active and try again.',
            retry: 'Retry',
            noEditor: 'This profile has no configuration editor: settings are available only by editing the profile.',
            noEntry: 'The max-bot row is missing from the profile: settings cannot be saved.',
            noWebServer: 'This profile has no HTTP bridge: settings are available only through the profile file.',
            transportSection: 'Transport',
            transportLabel: 'How the bot reaches the connector',
            transportHelp: 'auto probes MCP and falls back to direct; mcp never falls back silently; direct skips MCP.',
            'transport.auto': 'auto — probe and fall back',
            'transport.mcp': 'mcp — required',
            'transport.direct': 'direct — direct calls',
            apiUrlLabel: 'conn-api address',
            apiUrlHelp: 'Direct connector calls, usually http://127.0.0.1:8010.',
            mcpUrlLabel: 'Connector MCP address',
            mcpUrlHelp: 'Used for auto and mcp transport.',
            mcpTimeoutLabel: 'MCP timeout, ms',
            mcpTimeoutHelp: '1000 to 120000 ms. Long polling is not limited by this timeout.',
            tokenFileLabel: 'Token file',
            tokenFileHelp: 'Connector access token, not the bot token. Needed for direct calls and approvals.',
            connectionSection: 'Connection',
            connectionLabel: 'MAX connection',
            connectionHelp: 'The list comes from the connector registry; the saved value stays visible when the registry is down.',
            connectionNotInRegistry: 'Saved (not in registry)',
            tokenMissing: 'Token file not found: the list and the connection check are unavailable.',
            checkButton: 'Check connection',
            checking: 'Checking…',
            refreshConnections: 'Refresh list',
            checkOk: 'Connected',
            checkFail: 'Not connected',
            checkMs: 'Took',
            workspaceSection: 'Working directory and thread',
            workspaceLabel: 'Workspace',
            workspaceAuto: 'Auto — by directory',
            workspaceUngrouped: 'Ungrouped — no workspace',
            workspaceNotInList: 'Saved (not in the list)',
            workspaceHelp: 'A name from the workspace registry. Ungrouped keeps no workspace; auto follows the directory as today.',
            workspaceDirLabel: 'Thread working directory',
            workspaceActual: 'Current:',
            workspaceDirHelp: 'Empty keeps the profile cwd. A new directory applies to new threads.',
            portableHint: 'Portable choice (the directory must exist): ~/.dsh/maxbot-workspace',
            workspaceIdWins: 'A workspace is selected: it wins over the directory, so changing the directory has no effect.',
            threadMaskLabel: 'Thread name mask',
            threadMaskHelp: 'Placeholders: {messenger}, {bot}, {user}. An unknown placeholder stays as written.',
            threadMaskExample: 'Example: (MAX) LuckAI - Владелец',
            threadsCreated: 'Threads created:',
            threadsPending: 'at first message:',
            rightsSection: 'Access',
            ownerLabel: 'Owner (MAX user_id)',
            ownerHelp: 'Admin commands: /model, /goal, /plan, /rethread, and approval buttons. Empty keeps today’s rule: anyone on the allowlist.',
            ownerDefault: 'Not set: admin commands are open to the allowlist.',
            ownerActual: 'Current owner:',
            allowlistLabel: 'Allowlist (comma-separated user_ids)',
            allowlistHelp: 'Who may write to the bot. Empty keeps the legacy allowed list.',
            allowlistEmptyHint: 'The owner can always write. Clearing the field falls back to allowed.',
            advancedToggle: 'Advanced',
            pollTimeoutLabel: 'Long polling, seconds',
            pollTimeoutHelp: '1 to 90 seconds.',
            maxChunkLabel: 'Message chunk length',
            maxChunkHelp: '500 to 4000 characters (the MAX message limit).',
            save: 'Save',
            saving: 'Saving…',
            resetDraft: 'Reset draft',
            saved: 'Saved.',
            savedRestart: 'Saved. The max-bot row is restarting.',
            saveUnknown: 'The save was sent but the answer was lost. Reload the page to see the applied values.',
            restartNote: 'Saving restarts the max-bot row; the current answer may be interrupted.',
            'error.entry-missing': 'The max-bot row is unavailable: the profile changed or the row is not active.',
            'error.override': 'A higher profile layer overrides the value, so the write was rejected.',
            'error.invalid': 'Check the field values.',
            'error.not-a-directory': 'The working directory was not found.',
            'error.unauthorized': 'Request rejected: the page and the application have different origins.',
            'error.config-editor': 'This profile has no configuration editor.',
            'error.token-file': 'The connector token file was not found.',
            'error.upstream': 'The connector did not answer or answered with an error.',
            'error.timeout': 'The connector did not answer in time.',
            'error.throttled': 'Check at most once per second.',
            'error.conflict': 'Settings changed in another window: reload the page.',
            'error.save-failed': 'The write failed. Reload the page.',
            'error.inactive': 'The max-bot row is not active, so it cannot be written.',
            'error.not-found': 'The settings route was not found.',
            'error.method': 'This request method is not supported.',
            'error.content-type': 'The server expects JSON.',
            'error.too-large': 'The request body is too large.',
            'error.internal': 'Internal settings route error.',
            'validation.transport': 'Choose auto, mcp, or direct.',
            'validation.url': 'An http(s):// address without credentials or # is required.',
            'validation.number': 'The number is outside the allowed range.',
            'validation.path': 'An absolute path or ~/… is required.',
            'validation.connection': 'Choose a connection.',
            'validation.threadMask': 'At most 200 characters.',
            'validation.workspace': 'At most 128 characters.',
            'validation.owner': 'One numeric MAX user_id or empty.',
            'validation.allowlist': 'Numeric MAX user_ids only, at most 200.',
          },
          zh: {
            loading: '正在加载设置…',
            loadError: '设置未加载。请确认插件已启用后重试。',
            retry: '重试',
            noEditor: '此配置没有配置编辑器：只能通过编辑配置文件修改设置。',
            noEntry: '配置中找不到 max-bot 行：无法保存设置。',
            noWebServer: '此配置没有 HTTP 桥：只能通过配置文件修改设置。',
            transportSection: '传输',
            transportLabel: '机器人如何访问连接器',
            transportHelp: 'auto 先探测 MCP，失败后回退到直连；mcp 不静默回退；direct 不使用 MCP。',
            'transport.auto': 'auto — 探测并回退',
            'transport.mcp': 'mcp — 必须使用',
            'transport.direct': 'direct — 直连',
            apiUrlLabel: 'conn-api 地址',
            apiUrlHelp: '连接器直连地址，通常是 http://127.0.0.1:8010。',
            mcpUrlLabel: '连接器 MCP 地址',
            mcpUrlHelp: '用于 auto 和 mcp 传输。',
            mcpTimeoutLabel: 'MCP 超时（毫秒）',
            mcpTimeoutHelp: '1000 到 120000 毫秒。长轮询不受此超时限制。',
            tokenFileLabel: '令牌文件',
            tokenFileHelp: '连接器访问令牌，不是机器人令牌。直连和审批时需要。',
            connectionSection: '连接',
            connectionLabel: 'MAX 连接',
            connectionHelp: '列表来自连接器注册表；注册表不可用时仍显示已保存的值。',
            connectionNotInRegistry: '已保存（不在注册表）',
            tokenMissing: '找不到令牌文件：列表和连接检查不可用。',
            checkButton: '检查连接',
            checking: '检查中…',
            refreshConnections: '刷新列表',
            checkOk: '连接正常',
            checkFail: '无法连接',
            checkMs: '耗时',
            workspaceSection: '工作目录与线程',
            workspaceLabel: '工作区',
            workspaceAuto: '自动 — 按目录',
            workspaceUngrouped: 'Ungrouped — 不绑定工作区',
            workspaceNotInList: '已保存（不在列表中）',
            workspaceHelp: '来自工作区注册表的名称。Ungrouped 表示不绑定；自动表示沿用目录。',
            workspaceDirLabel: '线程工作目录',
            workspaceActual: '当前：',
            workspaceDirHelp: '留空则使用配置中的 cwd。新目录只对新线程生效。',
            portableHint: '可移植写法（目录必须存在）：~/.dsh/maxbot-workspace',
            workspaceIdWins: '已选择工作区：它优先于目录，修改目录不会生效。',
            threadMaskLabel: '线程名称模板',
            threadMaskHelp: '占位符：{messenger}、{bot}、{user}。未知占位符原样保留。',
            threadMaskExample: '示例：(MAX) LuckAI - Владелец',
            threadsCreated: '已创建线程：',
            threadsPending: '首次消息时创建：',
            rightsSection: '权限',
            ownerLabel: '所有者（MAX user_id）',
            ownerHelp: '管理命令：/model、/goal、/plan、/rethread 和审批按钮。留空保持现状：白名单中的任何人都可以。',
            ownerDefault: '未设置：管理命令对白名单开放。',
            ownerActual: '当前所有者：',
            allowlistLabel: '白名单（逗号分隔的 user_id）',
            allowlistHelp: '谁可以给机器人发消息。留空则使用原来的 allowed。',
            allowlistEmptyHint: '所有者始终可以写。清空后回退到 allowed。',
            advancedToggle: '高级',
            pollTimeoutLabel: '长轮询（秒）',
            pollTimeoutHelp: '1 到 90 秒。',
            maxChunkLabel: '消息分段长度',
            maxChunkHelp: '500 到 4000 个字符（MAX 消息上限）。',
            save: '保存',
            saving: '保存中…',
            resetDraft: '重置草稿',
            saved: '已保存。',
            savedRestart: '已保存。max-bot 行正在重启。',
            saveUnknown: '保存请求已发送，但响应丢失。请重新加载页面查看已应用的值。',
            restartNote: '保存会重启 max-bot 行；当前回答可能中断。',
            'error.entry-missing': 'max-bot 行不可用：配置已变化或该行未激活。',
            'error.override': '该值被配置的更高层覆盖，写入被拒绝。',
            'error.invalid': '请检查字段值。',
            'error.not-a-directory': '找不到工作目录。',
            'error.unauthorized': '请求被拒绝：页面与应用地址不一致。',
            'error.config-editor': '此配置没有配置编辑器。',
            'error.token-file': '找不到连接器令牌文件。',
            'error.upstream': '连接器没有响应或返回错误。',
            'error.timeout': '连接器未及时响应。',
            'error.throttled': '每秒最多检查一次。',
            'error.conflict': '设置已在另一个窗口更改：请重新加载页面。',
            'error.save-failed': '写入失败。请重新加载页面。',
            'error.inactive': 'max-bot 行未激活，无法写入。',
            'error.not-found': '找不到设置路由。',
            'error.method': '不支持该请求方法。',
            'error.content-type': '服务器需要 JSON。',
            'error.too-large': '请求体过大。',
            'error.internal': '设置路由内部错误。',
            'validation.transport': '请选择 auto、mcp 或 direct。',
            'validation.url': '需要 http(s):// 地址，且不能包含凭据或 #。',
            'validation.number': '数字超出允许范围。',
            'validation.path': '需要绝对路径或 ~/…',
            'validation.connection': '请选择连接。',
            'validation.threadMask': '最多 200 个字符。',
            'validation.workspace': '最多 128 个字符。',
            'validation.owner': '一个数字 MAX user_id 或留空。',
            'validation.allowlist': '只允许数字 MAX user_id，最多 200 个。',
          },
        }

        ctx.effect(() => ctx.locale.register(NS, dict), 'maxbot: settings dictionaries')
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: 'dsh-myMaxBot',
          locale: NS,
        }, SettingsForm))
      },
    }
  },
})
