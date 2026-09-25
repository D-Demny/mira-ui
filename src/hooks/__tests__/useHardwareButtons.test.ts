import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import {
  useHardwareButtons,
  CARD_HOLD_MS,
  type UseHardwareButtonsParams,
} from '@/hooks/useHardwareButtons'
import { ListFocusContext } from '@/navigation/listFocusContext'
import type { ObserverStatusActive } from '@/api/types'

// the wheel listener only registers while a session is active
const activeStatus: ObserverStatusActive = {
  active: true,
  device_id: 'device-1',
  device_name: 'Mira',
  device_type: 'speaker',
  track_id: 't-1',
  track_uri: 'spotify:track:t-1',
  track_name: 'Song',
  track_artist: 'Artist',
  track_album: 'Album',
  track_image: '',
  context_uri: 'spotify:context:1',
  context_name: '',
  duration: 200,
  position: 10,
  is_playing: true,
  is_paused: false,
  volume: 50,
  shuffle: false,
  repeat_context: false,
  repeat_track: false,
  lyrics_url: '',
  received_at: 0,
}

function setup() {
  const onPlayPause = vi.fn()
  const onBack = vi.fn()
  const utils = renderHook(() =>
    useHardwareButtons({
      status: null,
      onPlayPause,
      setVolume: vi.fn(),
      playContext: vi.fn(),
      onBack,
      onTogglePowerMenu: vi.fn(),
      onScreensaver: vi.fn(),
      onOpenDebug: vi.fn(),
      notify: vi.fn(),
    }),
  )
  return { onPlayPause, onBack, ...utils }
}

function pressEnter() {
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
}

describe('useHardwareButtons Enter handling', () => {
  afterEach(() => {
    ListFocusContext.setActive(null)
  })

  it('calls onConfirm and not onPlayPause when list focus is active', () => {
    const { onPlayPause } = setup()
    const onConfirm = vi.fn()
    ListFocusContext.setActive({ onWheel: vi.fn(), onConfirm, active: true })

    pressEnter()

    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(onPlayPause).not.toHaveBeenCalled()
  })

  it('calls onPlayPause when list focus is not active', () => {
    const { onPlayPause } = setup()
    ListFocusContext.setActive(null)

    pressEnter()

    expect(onPlayPause).toHaveBeenCalledTimes(1)
  })

  it('calls onBack on Escape', () => {
    const { onBack } = setup()
    ListFocusContext.setActive(null)

    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))

    expect(onBack).toHaveBeenCalledTimes(1)
  })

  it('lets an active list focus handle Escape before the app back handler', () => {
    const { onBack } = setup()
    const onBackFocus = vi.fn(() => true)
    ListFocusContext.setActive({
      onWheel: vi.fn(),
      onConfirm: null,
      onBack: onBackFocus,
      active: true,
    })

    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))

    expect(onBackFocus).toHaveBeenCalledTimes(1)
    expect(onBack).not.toHaveBeenCalled()
  })

  it('falls through to the app back handler when list focus does not handle Escape', () => {
    const { onBack } = setup()
    const onBackFocus = vi.fn(() => false)
    ListFocusContext.setActive({
      onWheel: vi.fn(),
      onConfirm: null,
      onBack: onBackFocus,
      active: true,
    })

    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))

    expect(onBackFocus).toHaveBeenCalledTimes(1)
    expect(onBack).toHaveBeenCalledTimes(1)
  })
})

// bug53: hold-capable list-focus entries split the dial press into
// short press (< CARD_HOLD_MS) = onConfirm on the keyup and held press
// (≥ CARD_HOLD_MS) = onHold at the deadline, consumed on the keyup. Entries
// WITHOUT onHold keep the immediate keydown confirm (covered above).
describe('useHardwareButtons Enter press/hold (bug53)', () => {
  function key(type: 'keydown' | 'keyup', repeat = false) {
    document.body.dispatchEvent(new KeyboardEvent(type, { key: 'Enter', bubbles: true, repeat }))
  }

  function setupHoldEntry() {
    const onConfirm = vi.fn()
    const onHold = vi.fn()
    ListFocusContext.setActive({
      onWheel: vi.fn(),
      onConfirm,
      onHold,
      active: true,
    })
    const utils = setup()
    return { onConfirm, onHold, ...utils }
  }

  afterEach(() => {
    ListFocusContext.setActive(null)
    vi.useRealTimers()
  })

  it('a short press confirms once on release and never fires the hold', () => {
    vi.useFakeTimers()
    const { onConfirm, onHold } = setupHoldEntry()

    key('keydown')
    vi.advanceTimersByTime(CARD_HOLD_MS - 1) // still inside the hold budget
    key('keyup')

    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(onHold).not.toHaveBeenCalled()
    // the hold timer must not fire after the release
    vi.advanceTimersByTime(CARD_HOLD_MS)
    expect(onHold).not.toHaveBeenCalled()
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('a held press fires the hold at the deadline and is consumed on release', () => {
    vi.useFakeTimers()
    const { onConfirm, onHold } = setupHoldEntry()

    key('keydown')
    vi.advanceTimersByTime(CARD_HOLD_MS) // the deadline fires onHold
    expect(onHold).toHaveBeenCalledTimes(1)
    key('keyup') // release is consumed — no confirm on top of the hold

    expect(onHold).toHaveBeenCalledTimes(1)
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it('fires the hold exactly at the threshold (400 ms)', () => {
    vi.useFakeTimers()
    const { onConfirm, onHold } = setupHoldEntry()

    key('keydown')
    vi.advanceTimersByTime(CARD_HOLD_MS - 1)
    expect(onHold).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(onHold).toHaveBeenCalledTimes(1)
    key('keyup')
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it('ignores key auto-repeat while the press is held', () => {
    vi.useFakeTimers()
    const { onConfirm, onHold } = setupHoldEntry()

    key('keydown')
    key('keydown', true) // OS key repeat
    key('keydown', true)
    vi.advanceTimersByTime(CARD_HOLD_MS)
    expect(onHold).toHaveBeenCalledTimes(1) // exactly one hold
    key('keyup')
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it('ignores a keyup without a matching keydown', () => {
    vi.useFakeTimers()
    const { onConfirm, onHold } = setupHoldEntry()

    key('keyup')
    vi.advanceTimersByTime(CARD_HOLD_MS)
    expect(onConfirm).not.toHaveBeenCalled()
    expect(onHold).not.toHaveBeenCalled()
  })

  it('keeps the immediate keydown confirm for entries without onHold (no keyup needed)', () => {
    vi.useFakeTimers()
    const { onPlayPause } = setup()
    const onConfirm = vi.fn()
    ListFocusContext.setActive({ onWheel: vi.fn(), onConfirm, active: true })

    key('keydown')

    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(onPlayPause).not.toHaveBeenCalled()
    vi.advanceTimersByTime(CARD_HOLD_MS)
    key('keyup')
    expect(onConfirm).toHaveBeenCalledTimes(1) // no second confirm on the keyup
  })
})

describe('useHardwareButtons list-focus wheel throttling (bug8.2)', () => {
  function setupWithStatus() {
    renderHook(() =>
      useHardwareButtons({
        status: activeStatus,
        onPlayPause: vi.fn(),
        setVolume: vi.fn(),
        playContext: vi.fn(),
        onBack: vi.fn(),
        onTogglePowerMenu: vi.fn(),
        onScreensaver: vi.fn(),
        onOpenDebug: vi.fn(),
        notify: vi.fn(),
      }),
    )
  }

  function turnWheel(deltaX: number): WheelEvent {
    const e = new WheelEvent('wheel', { deltaX, deltaY: 0, cancelable: true, bubbles: true })
    window.dispatchEvent(e)
    return e
  }

  afterEach(() => {
    ListFocusContext.setActive(null)
    vi.useRealTimers()
  })

  it('dispatches at most one list-focus wheel event per 35ms, dropping the rest', () => {
    vi.useFakeTimers()
    setupWithStatus()
    const onWheel = vi.fn()
    ListFocusContext.setActive({ onWheel, onConfirm: null, active: true })

    turnWheel(-1)
    expect(onWheel).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(20)
    turnWheel(-1)
    expect(onWheel).toHaveBeenCalledTimes(1) // 20ms < 35ms → dropped, not queued

    vi.advanceTimersByTime(20)
    turnWheel(-1)
    expect(onWheel).toHaveBeenCalledTimes(2) // 40ms total → passes
  })

  it('still prevents native scrolling for a dropped tick', () => {
    vi.useFakeTimers()
    setupWithStatus()
    const onWheel = vi.fn()
    ListFocusContext.setActive({ onWheel, onConfirm: null, active: true })

    turnWheel(-1)
    const dropped = turnWheel(-1)

    expect(onWheel).toHaveBeenCalledTimes(1)
    expect(dropped.defaultPrevented).toBe(true)
  })
})

// bug31: the list focus context is a stack, so a modal overlay pushed on top
// of a view's entry must receive the hardware buttons until it is popped
describe('useHardwareButtons focus-stack routing (bug31)', () => {
  function setupWithStatus() {
    const onBack = vi.fn()
    renderHook(() =>
      useHardwareButtons({
        status: activeStatus,
        onPlayPause: vi.fn(),
        setVolume: vi.fn(),
        playContext: vi.fn(),
        onBack,
        onTogglePowerMenu: vi.fn(),
        onScreensaver: vi.fn(),
        onOpenDebug: vi.fn(),
        notify: vi.fn(),
      }),
    )
    return { onBack }
  }

  function turnWheel(deltaX: number): WheelEvent {
    const e = new WheelEvent('wheel', { deltaX, deltaY: 0, cancelable: true, bubbles: true })
    window.dispatchEvent(e)
    return e
  }

  function pressEscape() {
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  }

  afterEach(() => {
    ListFocusContext.setActive(null)
    vi.useRealTimers()
  })

  it('routes Escape to the top of the stack, not the view entry below it', () => {
    const { onBack } = setupWithStatus()
    const parentBack = vi.fn(() => true)
    ListFocusContext.setActive({
      onWheel: vi.fn(),
      onConfirm: null,
      onBack: parentBack,
      active: true,
    })
    const modalBack = vi.fn(() => true)
    const pop = ListFocusContext.pushEntry({
      onWheel: vi.fn(),
      onConfirm: null,
      onBack: modalBack,
      active: true,
    })

    pressEscape()
    // the modal consumed the press; the parent and the app back are untouched
    expect(modalBack).toHaveBeenCalledTimes(1)
    expect(parentBack).not.toHaveBeenCalled()
    expect(onBack).not.toHaveBeenCalled()

    pop()
    pressEscape()
    // the view entry regains the button once the modal is gone
    expect(parentBack).toHaveBeenCalledTimes(1)
    expect(onBack).not.toHaveBeenCalled()
  })

  it('routes the wheel to the top of the stack', () => {
    vi.useFakeTimers()
    setupWithStatus()
    const parentWheel = vi.fn()
    ListFocusContext.setActive({ onWheel: parentWheel, onConfirm: null, active: true })
    const modalWheel = vi.fn()
    const pop = ListFocusContext.pushEntry({ onWheel: modalWheel, onConfirm: null, active: true })

    turnWheel(-1)
    expect(modalWheel).toHaveBeenCalledTimes(1)
    expect(parentWheel).not.toHaveBeenCalled()

    pop()
    vi.advanceTimersByTime(35)
    turnWheel(-1)
    expect(parentWheel).toHaveBeenCalledTimes(1)
  })
})

// the power button is KeyM; a press is a keydown/keyup pair
function press() {
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyM' }))
    window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyM' }))
  })
}

function params(over: Partial<UseHardwareButtonsParams> = {}): UseHardwareButtonsParams {
  return {
    status: null,
    onPlayPause: vi.fn(),
    setVolume: vi.fn(),
    playContext: vi.fn(),
    onBack: vi.fn(),
    onTogglePowerMenu: vi.fn(),
    onScreensaver: vi.fn(),
    onOpenDebug: vi.fn(),
    notify: vi.fn(),
    ...over,
  }
}

describe('useHardwareButtons power button', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms))

  it('opens the power menu on a single press', () => {
    const p = params()
    renderHook(() => useHardwareButtons(p))

    press()
    expect(p.onTogglePowerMenu).not.toHaveBeenCalled() // still waiting on a second
    advance(400)
    expect(p.onTogglePowerMenu).toHaveBeenCalledTimes(1)
    expect(p.onScreensaver).not.toHaveBeenCalled()
  })

  it('opens the screensaver on a double press', () => {
    const p = params()
    renderHook(() => useHardwareButtons(p))

    press()
    press()
    advance(400)
    expect(p.onScreensaver).toHaveBeenCalledTimes(1)
    expect(p.onTogglePowerMenu).not.toHaveBeenCalled()
  })

  // the observer polls every 3s and App rebuilds these handlers inline, so a
  // re-render lands mid-gesture routinely
  it('survives a re-render between the two presses', () => {
    const { rerender } = renderHook((p: UseHardwareButtonsParams) => useHardwareButtons(p), {
      initialProps: params(),
    })

    press()
    const second = params()
    rerender(second)
    press()
    advance(400)

    expect(second.onScreensaver).toHaveBeenCalledTimes(1)
    expect(second.onTogglePowerMenu).not.toHaveBeenCalled()
  })

  it('calls the handlers it was last given, not the ones it mounted with', () => {
    const { rerender } = renderHook((p: UseHardwareButtonsParams) => useHardwareButtons(p), {
      initialProps: params(),
    })

    const latest = params()
    rerender(latest)
    press()
    advance(400)

    expect(latest.onTogglePowerMenu).toHaveBeenCalledTimes(1)
  })
})

// holding a preset for 2s saves the current context to that slot; the effect's
// cleanup clears that timer, so a re-render mid-hold used to cancel the save
describe('useHardwareButtons preset buttons', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms))
  const hold = (up: boolean) =>
    act(() => {
      window.dispatchEvent(new KeyboardEvent(up ? 'keyup' : 'keydown', { code: 'Digit2' }))
    })

  const playing = {
    ...activeStatus,
    context_uri: 'spotify:playlist:abc',
    context_name: 'Road Trip',
  }

  it('saves the playing context when a slot is held through a re-render', () => {
    const { rerender } = renderHook((x: UseHardwareButtonsParams) => useHardwareButtons(x), {
      initialProps: params({ status: playing }),
    })

    hold(false)
    advance(1000)
    const latest = params({ status: playing })
    rerender(latest)
    advance(1000)
    hold(true)

    expect(latest.notify).toHaveBeenCalledWith(
      expect.stringContaining('to preset 2'),
      expect.objectContaining({ variant: 'success' }),
    )
  })
})
