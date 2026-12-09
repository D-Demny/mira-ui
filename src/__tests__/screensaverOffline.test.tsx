import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import App from '@/App'
import { server } from '@/__tests__/msw-server'
import { __resetSettings, updateActivePiProfileField } from '@/settings'
import { ListFocusContext } from '@/navigation/listFocusContext'
import { SCREENSAVER_AUTO_MS } from '@/hooks/useIdleScreensaver'

// ticket10-7 G15 (Standalone-Guarantee-Audit, Layer 2), re-integrated after
// the 2026-12 upstream sync rewrote both flows: the fork's 3 s auto saver and
// inline offline computation became the 20 s idle saver (useIdleScreensaver)
// and the route-based offline screens (useOfflineScreen + resolveRoute).
//
// With a known daemon status (realStatus != null) the auto screensaver used to
// cover the offline screens — including the guided USB-tethering onboarding
// wizard, whose keyboard-less phases (setup-running / tether-running /
// setup-banner) the saver then covered until any input woke it. The wizard is
// excluded from the saver's eligibility (the hook's `onboarding` input); the
// connection chooser (and the reconnecting screens) keep the pre-Epic-10
// behavior — the saver covers them, any input wakes it.
//
// How the test reaches the offline screen: no WS ever connects here (the
// event bus is mocked and subscribeConnection never fires, so `online` stays
// null) — the cold-boot fallback (bootStuck, 12 s without an online signal)
// activates the offline screen. The idle saver arms as soon as the status
// lands and fires 20 s later — well after the chooser appeared. Whether that
// pending arm is cleared (wizard up) or fires (chooser up) is what the
// assertions below decide.

const busState = vi.hoisted(() => ({
  listeners: [] as Array<(evt: unknown) => void>,
}))

vi.mock('@/api/eventBus', () => ({
  subscribeEvents: (fn: (evt: unknown) => void) => {
    busState.listeners.push(fn)
    return () => {
      const i = busState.listeners.indexOf(fn)
      if (i >= 0) busState.listeners.splice(i, 1)
    }
  },
  subscribeConnection: () => () => {},
}))

// the screensaver renders the clock date as "<Wochentag> TT.MM.JJJJ"
const SAVED_CLOCK =
  /(Sonntag|Montag|Dienstag|Mittwoch|Donnerstag|Freitag|Samstag) \d{2}\.\d{2}\.\d{4}/

function renderApp() {
  return render(<App />)
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

// render the real app in the live boot flow, let the status land, then ride
// out the 12 s cold-boot fallback until the offline screen (connection
// chooser) is up. The idle saver's 20 s arm is still pending at this point.
async function reachOfflineChooser() {
  server.use(
    http.get('*/observer/status', () =>
      HttpResponse.json({ active: false, message: 'no session' }),
    ),
    http.get('*/connect/devices', () => HttpResponse.json([])),
    http.get('*/player/saved', () => HttpResponse.json({ saved: false })),
  )
  renderApp()
  await advance(200) // the status lands — the saver's 20 s arm starts here
  await advance(12_000) // bootStuck: offline with the chooser as the fallback
  expect(screen.getByRole('button', { name: 'Setup USB Tethering' })).toBeInTheDocument()
}

// drive the wizard from the mounted user step through both keyboards to the
// keyboard-less setup-running phase (the audit's G15 gap: a guided-flow phase
// the saver must not cover)
async function driveWizardToSetupRunning() {
  fireEvent.click(screen.getByRole('button', { name: 'Setup USB Tethering' }))
  expect(screen.getByRole('dialog', { name: 'Setup USB Tethering' })).toBeInTheDocument()
  expect(screen.getByText('Schritt 1 von 4 · SSH-Benutzer')).toBeInTheDocument()

  updateActivePiProfileField('user', 'dietpi')
  fireEvent.keyDown(window, { key: 'Escape', code: 'Escape' }) // close the user keyboard
  await advance(5)
  expect(screen.getByText('Schritt 2 von 4 · SSH-Passwort')).toBeInTheDocument()

  updateActivePiProfileField('password', 'dietpi')
  fireEvent.keyDown(window, { key: 'Escape', code: 'Escape' }) // close -> startSetup
  await advance(5)
  expect(screen.getByText('Schritt 3 von 4 · Verbindung zum Pi')).toBeInTheDocument()
}

beforeEach(() => {
  localStorage.clear()
  __resetSettings()
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  busState.listeners.length = 0
  ListFocusContext.setActive(null)
})

describe('ticket10-7 G15: auto screensaver vs. the offline screens', () => {
  it('never opens over the tethering-onboarding wizard, not even in a keyboard-less phase', async () => {
    await reachOfflineChooser()
    server.use(
      http.post('*/api/setup-pi', () =>
        HttpResponse.json({ job_id: 'job-setup' }, { status: 202 }),
      ),
      http.get('*/api/setup-pi/status', () =>
        HttpResponse.json({ state: 'running', log_tail: ['connecting…'] }),
      ),
    )
    await driveWizardToSetupRunning()

    // well past the 20 s window the arm was pending inside: the wizard's
    // eligibility exclusion must have cleared it, and no new arm may start
    await advance(SCREENSAVER_AUTO_MS)
    expect(screen.queryByText(SAVED_CLOCK)).not.toBeInTheDocument()
    // and the wizard is still on its running phase (nothing woke/covered it)
    expect(screen.getByText('Schritt 3 von 4 · Verbindung zum Pi')).toBeInTheDocument()
  })

  it('keeps covering the connection chooser (pre-Epic-10 behavior)', async () => {
    await reachOfflineChooser()

    // the arm that started when the status landed fires 20 s later — over the
    // chooser, which stays mounted underneath (the saver is an overlay)
    await advance(SCREENSAVER_AUTO_MS)
    expect(screen.getByText(SAVED_CLOCK)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Setup USB Tethering' })).toBeInTheDocument()
  })
})
