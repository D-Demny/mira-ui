import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react'
import type { ObserverStatusActive } from '@/api/types'
import { getPreset, labelFromUri, presetIndexFromCode, setPreset } from '@/presets'
import { getSettings } from '@/settings'
import type { NotifyFn } from '@/notify/notifyContext'
import { ListFocusContext } from '@/navigation/listFocusContext'

// physical controls

const VOLUME_MAX = 65535

// quadrature encoder wheel so its two contact pads sometimes send erronious signals still ever after a kernal level change
// volume change per notch is user-adjustable now

const VOLUME_DIRECTION = -1

// drop events that are close together by this much
const MIN_STEP_INTERVAL_MS = 55

// similar idea
const REVERSAL_DEBOUNCE_MS = 140

// list-focus (menu) wheel events are dropped, not queued, below this rate so a
// fast dial spin cannot back up the React state queue on the main thread (bug8.2)
const LIST_WHEEL_THROTTLE_MS = 35

const OVERLAY_MS = 1400

// throttle the "can't control volume" banner
const DISABLED_VOLUME_NOTIFY_MS = 4000

// for the local optimistic value
const INTERACTION_GRACE_MS = 1500

const SEND_THROTTLE_MS = 80

export interface UseHardwareButtonsParams {
  // observer status
  status: ObserverStatusActive | null
  onPlayPause: () => void
  // set device volume
  setVolume: (volume: number, relative?: boolean) => Promise<void> | void
  // play a context (used by preset buttons)
  playContext: (uri: string) => Promise<void> | void
  // back button (esc), go back one step, or no-op
  onBack: () => void
  // power button (KeyM): short press opens the power menu
  onTogglePowerMenu: () => void
  // power button double-press: opens the clock screensaver
  onScreensaver: () => void
  // hold preset 1 + 4 together for 3s: open the debug screen
  onOpenDebug: () => void
  // top banner message for playlist msgs
  notify: NotifyFn
  // wrap action with transfer prompt
  wrapActionWithTransfer?: (action: () => void) => void
}

// hold a preset this long to save the current context
const PRESET_HOLD_MS = 2000

// hold preset 1 + 4 together this long to open the debug screen
const CHORD_MS = 3000

// power button: a press held longer than this is ignored (no long-press action yet?)
const POWER_LONG_PRESS_MS = 600
// power button: a second press within this window counts as a double-press
const POWER_DOUBLE_MS = 350

// bug53: a dial press (Enter) held this long on a hold-capable list-focus
// entry fires the entry's onHold (dim view) instead of the short-press
// confirm. Comfortably above a normal press (< ~250 ms) and the 350 ms
// double-press window, comfortably below a deliberate hold (users hold
// ≥ 500 ms); shorter than the 2 s preset save because opening the dim view
// is non-destructive and instantly reversible (Back)
export const CARD_HOLD_MS = 400

export interface VolumeOverlayState {
  visible: boolean
  value: number
  // true when the active device refuses remote volume like a phone
  disabled: boolean
  phone?: boolean
  dir?: 1 | -1
}

export interface UseHardwareButtonsResult {
  volumeOverlay: VolumeOverlayState
}

export function useHardwareButtons({
  status,
  onPlayPause,
  setVolume,
  playContext,
  onBack,
  onTogglePowerMenu,
  onScreensaver,
  onOpenDebug,
  notify,
  wrapActionWithTransfer,
}: UseHardwareButtonsParams): UseHardwareButtonsResult {
  const [volumeOverlay, setVolumeOverlay] = useState<VolumeOverlayState>({
    visible: false,
    value: 0,
    disabled: false,
  })

  const volumeRef = useRef(0)
  const lastTurnAtRef = useRef(0)
  const lastListWheelAtRef = useRef(0)
  const overlayTimerRef = useRef<number | undefined>(undefined)
  const sendTimerRef = useRef<number | undefined>(undefined)
  const pendingSendRef = useRef<number | null>(null)
  const lastStepAtRef = useRef(0)
  const lastStepDirRef = useRef<1 | -1>(1)
  const lastDisabledNotifyRef = useRef(0)

  const statusVolume = status?.volume
  const volumeDisabled = status?.volume_disabled ?? false

  const volumeDisabledRef = useRef(volumeDisabled)
  volumeDisabledRef.current = volumeDisabled
  const statusRef = useRef(status)
  statusRef.current = status
  // effect events, so the button listeners below attach once: their cleanups
  // clear the hold and double-press timers, dropping a press already in progress
  const togglePower = useEffectEvent(() => onTogglePowerMenu())
  const openScreensaver = useEffectEvent(() => onScreensaver())
  const openDebug = useEffectEvent(() => onOpenDebug())
  const playPreset = useEffectEvent((uri: string) => playContext(uri))
  const notifyEvent = useEffectEvent<NotifyFn>((message, opts) => notify(message, opts))
  const wrapTransfer = useEffectEvent((action: () => void) => {
    if (wrapActionWithTransfer) wrapActionWithTransfer(action)
    else action()
  })

  // sync volume from the device when not mid turn
  useEffect(() => {
    if (typeof statusVolume !== 'number') return
    if (Date.now() - lastTurnAtRef.current < INTERACTION_GRACE_MS) return
    volumeRef.current = statusVolume
  }, [statusVolume])

  const queueSend = useCallback(
    (v: number) => {
      pendingSendRef.current = v
      if (sendTimerRef.current != null) return
      sendTimerRef.current = window.setTimeout(() => {
        sendTimerRef.current = undefined
        if (pendingSendRef.current == null) return
        const send = pendingSendRef.current
        pendingSendRef.current = null
        // swallow quietly
        void Promise.resolve(setVolume(send, false)).catch(() => {})
      }, SEND_THROTTLE_MS)
    },
    [setVolume],
  )

  const showOverlay = useCallback(
    (value01: number, disabled: boolean, extra?: Pick<VolumeOverlayState, 'phone' | 'dir'>) => {
      setVolumeOverlay({ visible: true, value: value01, disabled, ...extra })
      if (overlayTimerRef.current != null) window.clearTimeout(overlayTimerRef.current)
      overlayTimerRef.current = window.setTimeout(() => {
        setVolumeOverlay((o) => ({ ...o, visible: false }))
      }, OVERLAY_MS)
    },
    [],
  )

  // one knob click is one volume step.
  const stepVolume = useCallback(
    (dir: 1 | -1) => {
      if (volumeDisabledRef.current) {
        showOverlay(dir > 0 ? 1 : 0.2, false, { phone: true, dir })
        void Promise.resolve(setVolume(dir, true)).catch(() => {
          setVolumeOverlay((o) => ({ ...o, visible: false }))
          const now = Date.now()
          if (now - lastDisabledNotifyRef.current > DISABLED_VOLUME_NOTIFY_MS) {
            lastDisabledNotifyRef.current = now
            notify('Cannot control volume on this device', { variant: 'warning' })
          }
        })
        return
      }
      // user adjustable
      const step = Math.max(1, Math.round((getSettings().volumeStepPct / 100) * VOLUME_MAX))
      const next = Math.max(0, Math.min(VOLUME_MAX, volumeRef.current + dir * step))
      volumeRef.current = next
      showOverlay(next / VOLUME_MAX, false)
      queueSend(next)
    },
    [showOverlay, queueSend, notify, setVolume],
  )

  // knob turn -> volume only when something is playing
  // list focus takes priority over volume when a list is active
  useEffect(() => {
    if (!status) return

    const onWheel = (e: WheelEvent) => {
      const listFocus = ListFocusContext.entry
      if (listFocus.active && listFocus.onWheel) {
        const now = Date.now()
        if (now - lastListWheelAtRef.current >= LIST_WHEEL_THROTTLE_MS) {
          lastListWheelAtRef.current = now
          listFocus.onWheel(e)
        }
        if (e.deltaX !== 0) {
          // a dropped tick must not fall through to a native page scroll either
          e.preventDefault()
          e.stopPropagation()
        }
        return
      }

      // the knob is REL_HWHEEL -> horizontal deltaX
      if (e.deltaX === 0) return
      e.preventDefault()

      const now = Date.now()
      lastTurnAtRef.current = now
      const dir: 1 | -1 = (e.deltaX > 0 ? 1 : -1) * VOLUME_DIRECTION > 0 ? 1 : -1
      const sinceStep = now - lastStepAtRef.current

      if (dir !== lastStepDirRef.current && sinceStep < REVERSAL_DEBOUNCE_MS) return
      if (sinceStep < MIN_STEP_INTERVAL_MS) return

      lastStepAtRef.current = now
      lastStepDirRef.current = dir
      stepVolume(dir)
    }

    // capture phase + window so a lyrics cant scroll from the wheel
    window.addEventListener('wheel', onWheel, { passive: false, capture: true })
    return () => window.removeEventListener('wheel', onWheel, { capture: true })
  }, [status, stepVolume])

  // knob press (Enter) is play/pause, back (Escape) is go back.
  // preventDefault so Enter doesnt also trigger a focused button like the menu.
  // capture phase for list focus confirm
  // bug53: hold-capable entries (onHold set) defer the confirm to the keyup —
  // a short press (< CARD_HOLD_MS) confirms on release, a held press fires
  // onHold at the deadline and is consumed on release. Entries WITHOUT onHold
  // keep the immediate keydown confirm (zero behavior change for all other
  // views)
  useEffect(() => {
    // the confirm/hold callbacks captured at keydown — the entry object is
    // rebuilt on every render, so the callbacks (stable via useCallback) are
    // the safe identity across the press
    let enterHeld = false
    let holdFired = false
    let heldOnConfirm: (() => void) | null = null
    let holdTimer: number | undefined

    const clearHoldTimer = () => {
      if (holdTimer != null) {
        window.clearTimeout(holdTimer)
        holdTimer = undefined
      }
    }

    const onKeyDownCapture = (e: KeyboardEvent) => {
      if (e.key !== 'Enter') return
      const listFocus = ListFocusContext.entry
      if (listFocus && listFocus.onConfirm) {
        e.preventDefault()
        // Stop the bubble-phase Enter handler (play/pause) from also firing.
        e.stopPropagation()
        if (listFocus.onHold) {
          // repeats of the held key (and a second keydown before the keyup)
          // never re-arm the hold
          if (e.repeat || enterHeld) return
          enterHeld = true
          holdFired = false
          heldOnConfirm = listFocus.onConfirm
          holdTimer = window.setTimeout(() => {
            holdTimer = undefined
            holdFired = true
            const onHold = listFocus.onHold
            if (onHold) onHold()
          }, CARD_HOLD_MS)
          return
        }
        listFocus.onConfirm()
        return
      }
    }

    const onKeyUpCapture = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' || e.repeat) return
      if (!enterHeld) return // keyup without a matching keydown
      enterHeld = false
      clearHoldTimer()
      if (holdFired) {
        // the hold already acted — release is consumed (no confirm on top)
        holdFired = false
        heldOnConfirm = null
        return
      }
      const onConfirm = heldOnConfirm
      heldOnConfirm = null
      if (onConfirm) onConfirm()
    }

    window.addEventListener('keydown', onKeyDownCapture, { capture: true })
    window.addEventListener('keyup', onKeyUpCapture, { capture: true })
    return () => {
      window.removeEventListener('keydown', onKeyDownCapture, { capture: true })
      window.removeEventListener('keyup', onKeyUpCapture, { capture: true })
      clearHoldTimer()
    }
  }, [])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        if (wrapActionWithTransfer) {
          wrapActionWithTransfer(onPlayPause)
        } else {
          onPlayPause()
        }
      } else if (e.key === 'Escape') {
        e.preventDefault()
        // the focused view (e.g. the main menu panes) may handle back itself
        const listFocus = ListFocusContext.entry
        if (listFocus.active && listFocus.onBack && listFocus.onBack()) return
        onBack()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onPlayPause, onBack, wrapActionWithTransfer])

  // preset buttons
  // short press = play the assigned context
  // hold for 2s = save current context to the slot
  useEffect(() => {
    const holdTimers: Record<string, number> = {}
    const saved: Record<string, boolean> = {}
    const down: Record<string, boolean> = {}
    let chordTimer: number | undefined

    const chordCodes = ['Digit1', 'Digit4']
    const bothChordDown = () => chordCodes.every((c) => down[c])
    const clearChord = () => {
      if (chordTimer != null) {
        window.clearTimeout(chordTimer)
        chordTimer = undefined
      }
    }

    const saveCurrentToPreset = (idx: number) => {
      const cur = statusRef.current
      if (cur && cur.context_uri) {
        const label = cur.context_name || labelFromUri(cur.context_uri)
        setPreset(idx, { contextUri: cur.context_uri, label })
        notifyEvent(`Saved "${label}" to preset ${idx}`, { variant: 'success' })
      } else {
        notifyEvent('Nothing playing to save', { variant: 'warning' })
      }
    }

    const onKeyDown = (e: KeyboardEvent) => {
      const idx = presetIndexFromCode(e.code)
      if (idx == null) return
      if (e.repeat) return
      down[e.code] = true
      if (holdTimers[e.code] == null) {
        saved[e.code] = false
        holdTimers[e.code] = window.setTimeout(() => {
          holdTimers[e.code] = undefined as unknown as number
          saved[e.code] = true // suppress the play on release
          saveCurrentToPreset(idx)
        }, PRESET_HOLD_MS)
      }
      if (chordCodes.includes(e.code) && bothChordDown() && chordTimer == null) {
        for (const c of chordCodes) {
          if (holdTimers[c] != null) {
            window.clearTimeout(holdTimers[c])
            holdTimers[c] = undefined as unknown as number
          }
          saved[c] = true
        }
        chordTimer = window.setTimeout(() => {
          chordTimer = undefined
          openDebug()
        }, CHORD_MS)
      }
    }
    const onKeyUp = (e: KeyboardEvent) => {
      const idx = presetIndexFromCode(e.code)
      if (idx == null) return
      down[e.code] = false
      if (chordCodes.includes(e.code)) clearChord()
      if (holdTimers[e.code] != null) {
        window.clearTimeout(holdTimers[e.code])
        holdTimers[e.code] = undefined as unknown as number
      }
      if (saved[e.code]) {
        saved[e.code] = false
        return // hold already saved dont also play
      }
      // short press will play the assigned context
      const preset = getPreset(idx)
      if (preset?.contextUri) {
        // only claim success once the play actually lands
        const uri = preset.contextUri
        if (uri == null) return
        wrapTransfer(() => {
          void Promise.resolve(playPreset(uri))
            .then(() => notifyEvent(`Playing from ${preset.label}`))
            .catch(() => notifyEvent(`Couldn't play ${preset.label}`, { variant: 'error' }))
        })
      }
      // unassigned slots (2-4 until saved) just do nothing
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      for (const t of Object.values(holdTimers)) if (t != null) window.clearTimeout(t)
      clearChord()
    }
  }, [])

  // power button controls
  useEffect(() => {
    let downAt = 0
    let armed = false
    let pendingSingle: number | undefined
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code !== 'KeyM') return
      if (e.repeat) return
      downAt = Date.now()
      armed = true
    }
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code !== 'KeyM') return
      // only count a keyup that had a matching keydown
      if (!armed) return
      armed = false
      const held = downAt ? Date.now() - downAt : 0
      downAt = 0
      // a deliberate hold does nothing yet?
      if (held >= POWER_LONG_PRESS_MS) return
      if (pendingSingle != null) {
        // second tap within the window -> double press -> screensaver
        window.clearTimeout(pendingSingle)
        pendingSingle = undefined
        openScreensaver()
      } else {
        pendingSingle = window.setTimeout(() => {
          pendingSingle = undefined
          togglePower()
        }, POWER_DOUBLE_MS)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      if (pendingSingle != null) window.clearTimeout(pendingSingle)
    }
    // never re-run: a re-render mid-gesture would clear `pendingSingle` and
    // swallow the second press
  }, [])

  // clean up timers
  useEffect(
    () => () => {
      if (overlayTimerRef.current != null) window.clearTimeout(overlayTimerRef.current)
      if (sendTimerRef.current != null) window.clearTimeout(sendTimerRef.current)
    },
    [],
  )

  return { volumeOverlay }
}
