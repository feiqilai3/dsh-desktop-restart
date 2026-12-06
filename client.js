/**
 * dsh-desktop-restart · client half.
 *
 * Puts a restart button into the sidebar footer (just above Settings) and calls
 *  POST /api/dsh-desktop-restart/restart
 * which asks the host half to relaunch the whole desktop app.
 */
window.__ModuleLoader__.load({
  id: 'dsh-desktop-restart',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const API = '/api/dsh-desktop-restart'
    const CONFIRM_MS = 4500

    function detectLocale() {
      try {
        const list = navigator.languages
        const tag = (list && list.length ? list[0] : navigator.language) || 'en'
        return /^zh/i.test(tag) ? 'zh' : 'en'
      } catch {
        return 'en'
      }
    }

    const TEXT = {
      zh: {
        idle: '重启桌面端',
        armed: '再点一次就重启',
        busy: '正在重启…',
        failed: '重启失败',
        hint: '会结束正在进行的回复，然后重新拉起应用',
      },
      en: {
        idle: 'Restart desktop app',
        armed: 'Click again to restart',
        busy: 'Restarting…',
        failed: 'Restart failed',
        hint: 'Ends running replies and relaunches the app',
      },
    }

    const CSS = `
.dsdri-root { display: flex; flex-direction: column; align-items: center; gap: 4px; }
.dsdri-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  min-width: 32px; height: 32px; padding: 0 6px; box-sizing: border-box;
  border: 0; border-radius: 8px; background: transparent; color: inherit;
  font-family: inherit; font-size: 12px; line-height: 1; cursor: pointer;
  opacity: .7; transition: opacity .15s ease, background .15s ease, color .15s ease;
}
.dsdri-btn:hover { opacity: 1; background: rgba(127,127,127,.16); }
.dsdri-btn:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
.dsdri-btn.dsdri-armed { opacity: 1; color: #d9a308; background: rgba(217,163,8,.14); }
.dsdri-btn.dsdri-busy { opacity: 1; color: #4da3ff; cursor: progress; }
.dsdri-btn.dsdri-failed { opacity: 1; color: #e5484d; background: rgba(229,72,77,.14); }
.dsdri-svg { display: block; flex: none; }
.dsdri-btn.dsdri-busy .dsdri-svg { animation: dsdri-spin .95s linear infinite; }
@keyframes dsdri-spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
.dsdri-text { white-space: nowrap; }
.dsdri-note { max-width: 140px; font-size: 11px; line-height: 1.3; color: #e5484d; text-align: center; word-break: break-word; }
`

    function RingIcon() {
      return h(
        'svg',
        { className: 'dsdri-svg', viewBox: '0 0 24 24', width: 18, height: 18, 'aria-hidden': 'true', focusable: 'false' },
        h(
          'g',
          { transform: 'translate(12 12)' },
          h('circle', {
            r: 7.4,
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 2,
            strokeLinecap: 'round',
            strokeDasharray: '37.5 9',
            transform: 'rotate(-50)',
          }),
          h('path', { d: 'M -0.4 -8.6 L -3.5 -3.1 L -6.6 -8.6 Z', fill: 'currentColor' }),
        ),
      )
    }

    function RestartButton(props) {
      const wide = Boolean(props && props.wide)
      const t = TEXT[detectLocale()]
      const [phase, setPhase] = React.useState('idle')
      const [note, setNote] = React.useState('')
      const armedTimer = React.useRef(null)
      const busyTimer = React.useRef(null)

      React.useEffect(
        () => () => {
          if (armedTimer.current) clearTimeout(armedTimer.current)
          if (busyTimer.current) clearTimeout(busyTimer.current)
        },
        [],
      )

      const clearArmed = () => {
        if (armedTimer.current) {
          clearTimeout(armedTimer.current)
          armedTimer.current = null
        }
      }

      const clearBusy = () => {
        if (busyTimer.current) {
          clearTimeout(busyTimer.current)
          busyTimer.current = null
        }
      }

      const doRestart = async () => {
        setPhase('busy')
        setNote('')
        busyTimer.current = setTimeout(() => {
          busyTimer.current = null
          setPhase('failed')
          setNote(t.failed)
        }, 12000)
        try {
          const response = await fetch(`${API}/restart`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: '{}',
          })
          const data = await response.json().catch(() => ({}))
          if (!response.ok || !data || data.ok !== true) {
            clearBusy()
            setPhase('failed')
            setNote((data && data.error) || t.failed)
          }
        } catch {
          // The host going away mid-request is the success path here.
        }
      }

      const onClick = (event) => {
        event.preventDefault()
        event.stopPropagation()
        if (phase === 'busy') return
        if (phase === 'armed') {
          clearArmed()
          void doRestart()
          return
        }
        setPhase('armed')
        setNote('')
        armedTimer.current = setTimeout(() => {
          armedTimer.current = null
          setPhase('idle')
        }, CONFIRM_MS)
      }

      const label = phase === 'armed' ? t.armed : phase === 'busy' ? t.busy : phase === 'failed' ? note || t.failed : t.idle
      const wrongPhase = phase === 'failed'

      return h(
        React.Fragment,
        null,
        h('style', null, CSS),
        h(
          'div',
          { className: 'dsdri-root', 'data-dsh-desktop-restart': '' },
          h(
            'button',
            {
              type: 'button',
              className: `dsdri-btn dsdri-${phase}`,
              title: `${label} — ${t.hint}`,
              'aria-label': `${t.idle}: ${label}`,
              onClick,
            },
            h(RingIcon, null),
            wide ? h('span', { className: 'dsdri-text' }, phase === 'busy' ? t.busy : phase === 'armed' ? t.armed : t.idle) : null,
          ),
          wide && wrongPhase && note ? h('span', { className: 'dsdri-note' }, note) : null,
        ),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('sidebar.footer.action', () =>
          ctx.slots.register(
            {
              name: 'sidebar.footer.action',
              id: 'dsh-desktop-restart',
              order: 40,
            },
            RestartButton,
          ),
        )
      },
    }
  },
})
