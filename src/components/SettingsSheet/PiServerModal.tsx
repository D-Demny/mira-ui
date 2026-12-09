import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { checkMiraServer, useMiraServer } from '@/hooks/useMiraServer'
import type { MiraServerState } from '@/api/miraServer'
import {
  activePiProfile,
  defaultPiProfile,
  getSettings,
  newPiProfile,
  updateActivePiProfileField,
  updateSettings,
  useSettings,
  type PiProfile,
} from '@/settings'
import {
  getPiSetupStatus,
  SETUP_PI_FETCH_FAIL_LIMIT,
  SETUP_PI_POLL_MS,
  SETUP_PI_UI_CAP_MS,
  startPiSetup,
  type SetupPiStatus,
} from '@/api/piServer'
import { deletePiProfile } from '@/api/piProfile'
import { fetchPiStatus, type PiConn, type PiStatus } from '@/api/piStatus'
import { useOverlayListFocus } from '@/hooks/useOverlayListFocus'
import type { PiKeyboardField } from './PiKeyboardOverlay'
import styles from './PiServerModal.module.scss'

// epic10 task 4: the "Raspberry Pi" settings view — connection status, the
// ip / ssh credentials (persisted with the settings store), the capabilities
// test against the entered ip, and the daemon-side provisioning wizard with
// its status log.
// ticket10-5C: the view now shows the PROFILE LIST (add / switch / delete)
// on top of the single-profile wizard: every row carries label, ip and the
// per-profile status (the live session state of the ACTIVE profile only —
// inactive profiles have no live session; the key state per profile), and
// the "aktiv" marker names the profile that decides the capabilities target
// (ticket10-5A). The credential fields below the list edit the ACTIVE
// profile (label / ip / user / password via the on-screen keyboard,
// ticket10-2); "Profil hinzufügen" creates the next profile (pi-N), makes it
// active, and the existing wizard button starts the provisioning for it
// (POST /api/setup-pi with profile_id, ticket10-5B contract). Deletion goes
// through a confirmation overlay and the daemon's
// DELETE /api/pi/profile (device key + the reachable Pi's authorized_keys).

interface Props {
  onClose: () => void
  // ticket10-2: tapping/focusing a credential field opens the on-screen
  // keyboard overlay (rendered by the App above this modal) for that field
  onOpenKeyboard: (field: PiKeyboardField) => void
}

// the values shown while no profile exists yet (display defaults — they are
// NOT persisted; the first write creates profile 1, see
// updateActivePiProfileField)
const EMPTY_PROFILE: PiProfile = defaultPiProfile()

// the status line of the ticket (model only known after a provisioning run
// reported it via /api/setup-pi/status)
function statusLineFor(
  mode: 'standalone' | 'lightweight' | 'compute',
  model: string | null,
): string {
  if (mode === 'standalone') return 'Getrennt (Standalone)'
  if (mode === 'compute') {
    return model ? `Verbunden (${model} - Compute Mode)` : 'Verbunden (Compute Mode)'
  }
  return model ? `Connected (${model} - Cache Only)` : 'Connected (Cache Only)'
}

// ticket10-3: the SSH key status line below the mode line — a key error
// always wins (clear message, no half state), otherwise the installed flag
// decides between key login and password login
function keyLineFor(installed: boolean, error: string | undefined): string {
  if (error) return `Key-Setup fehlgeschlagen: ${error}`
  if (installed) return 'SSH-Key installiert'
  return 'Passwort-Login erforderlich'
}

// ticket10-4: the age of the last reconnect attempt in whole seconds
// (RFC3339 UTC timestamp vs now, rounded; null = no usable timestamp —
// unparsable or future values are treated as missing, clock skew never
// renders negative)
function attemptAgeSeconds(rfc3339: string | undefined, now: number): number | null {
  if (!rfc3339) return null
  const t = Date.parse(rfc3339)
  if (Number.isNaN(t)) return null
  return Math.max(0, Math.round((now - t) / 1000))
}

// ticket10-4: the live SSH-session status line — the texts are exactly the
// ones from the ticket. The model/tier suffix is the last known-good
// provisioning result (remembered while connected, kept for
// connecting/disconnected); its format mirrors the mode line
// ("<model> - Compute Mode" / "<model> - Cache Only"). While connecting the
// line carries the attempt age instead (the ticket's format), no suffix.
function piLineFor(
  conn: PiConn,
  model: string | undefined,
  tier: string | undefined,
  ageSeconds: number | null,
): string {
  if (conn === 'connecting') {
    return ageSeconds === null ? 'Verbinde…' : `Verbinde… (letzter Versuch vor ${ageSeconds}s)`
  }
  const suffix = model
    ? tier === 'compute'
      ? `${model} - Compute Mode`
      : tier === 'lightweight'
        ? `${model} - Cache Only`
        : model
    : tier === 'compute'
      ? 'Compute Mode'
      : tier === 'lightweight'
        ? 'Cache Only'
        : ''
  const base = conn === 'connected' ? 'Verbunden' : 'Getrennt'
  return suffix ? `${base} (${suffix})` : base
}

// ticket10-5C: per-profile key state precedence (design decision,
// documented): the DAEMON's live /api/pi/status `profiles[].key_installed`
// (device-side key pair presence — the ground truth, re-read from the
// settings blob by the daemon on every tick) wins once the status has been
// read at least once (piStatus !== null) and lists the profile. Otherwise
// the SETTINGS flag (the UI's own record, persisted after the provisioning
// run) is shown. Old daemons (503) never fill piStatus → settings only.
function keyInstalledFor(profile: PiProfile, piStatus: { status: PiStatus } | null): boolean {
  if (piStatus !== null) {
    const entry = piStatus.status.profiles?.find((e) => e.id === profile.id)
    if (entry) return entry.keyInstalled
  }
  return profile.keyInstalled
}

type TestState =
  | { phase: 'idle' }
  | { phase: 'checking' }
  | { phase: 'done'; ok: boolean; mode: 'standalone' | 'lightweight' | 'compute' }

type SetupState = {
  phase: 'idle' | 'starting' | 'running' | 'success' | 'failed'
  error?: string
  logTail: string[]
  model?: string
  tier?: string
}

const SETUP_IDLE: SetupState = { phase: 'idle', logTail: [] }

// ticket10-5C + Bug10-2 + ticket10-7 KR4: the dial-focus items of the view,
// in visual order — the profile rows, the credential fields of the ACTIVE
// profile (label / ip / user / password; Bug10-2: they join the dial chain
// between the rows and the buttons, in the same order the layout renders
// them), then the action buttons (the deactivation danger action closes the
// chain, and only while it is actionable — see disableInChain below). ONE
// useOverlayListFocus entry (bug31/bug46 pattern) routes wheel/Enter/Back
// over the whole list; Back closes the view (the delete/deactivate
// confirmations and the keyboard push their own entries on top, so they
// close first — the ticket's back hierarchy).
type FocusItem =
  | { kind: 'profile'; id: string }
  | { kind: 'field'; field: PiKeyboardField }
  | { kind: 'add' }
  | { kind: 'delete' }
  | { kind: 'test' }
  | { kind: 'setup' }
  | { kind: 'disable' }

// ticket10-5C + ticket10-7 KR4: the confirmation dialog — its own small
// overlay with its own ListFocusContext entry, so Back closes the dialog
// FIRST, then the list, then the menu. Focus starts on "Abbrechen" (the
// safe default); the destructive action needs an explicit dial press.
// ticket10-7: generalized (title / text / confirmLabel) — the profile
// deletion and the hybrid deactivation share the exact same pattern.
function ConfirmDialog({
  title,
  text,
  confirmLabel,
  onConfirm,
  onCancel,
}: {
  title: string
  text: string
  confirmLabel: string
  onConfirm: () => void
  onCancel: () => void
}) {
  const { focusedIndex, tapItem, setFocusRef } = useOverlayListFocus({
    itemCount: 2,
    initialIndex: 0,
    onConfirm: (index) => {
      if (index === 1) onConfirm()
      else onCancel()
    },
    onBack: onCancel,
  })
  return (
    // the dialog is nested inside the modal's backdrop (single-root
    // component) — a click on the dimmed area must cancel the dialog and
    // NOT bubble to the modal's own backdrop (that would close both at
    // once), hence the explicit stopPropagation
    <div
      className={styles.confirmBackdrop}
      onClick={(e) => {
        e.stopPropagation()
        onCancel()
      }}
    >
      <div
        className={styles.confirmCard}
        role="dialog"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
      >
        <div className={styles.confirmTitle}>{title}</div>
        <div className={styles.confirmText}>{text}</div>
        <div className={styles.confirmButtons}>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnGrow} ${
              focusedIndex === 0 ? styles.focused : ''
            }`}
            ref={focusedIndex === 0 ? setFocusRef : undefined}
            tabIndex={focusedIndex === 0 ? 0 : -1}
            onClick={() => {
              tapItem(0)
              onCancel()
            }}
          >
            Abbrechen
          </button>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnGrow} ${styles.btnDanger} ${
              focusedIndex === 1 ? styles.focused : ''
            }`}
            ref={focusedIndex === 1 ? setFocusRef : undefined}
            tabIndex={focusedIndex === 1 ? 0 : -1}
            onClick={() => {
              tapItem(1)
              onConfirm()
            }}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}

function PiServerModalImpl({ onClose, onOpenKeyboard }: Props) {
  // the settings store is the single source of truth — every keystroke is
  // persisted (localStorage + the daemon's settings blob) via
  // updateActivePiProfileField (ticket10-5A: writes go to the ACTIVE
  // profile; ticket10-5C: the label joins the editable set)
  const settings = useSettings()
  const profiles = settings.piProfiles
  const activeProfile = activePiProfile(settings)
  const profile = activeProfile ?? EMPTY_PROFILE
  const miraServer = useMiraServer()

  // model / tier the last provisioning run detected (null until known) —
  // feeds the mode line's model suffix (setup-status data source, ticket10-3)
  const [piInfo, setPiInfo] = useState<{ model?: string; tier?: string } | null>(null)
  // ticket10-3: SSH key status from the status endpoint (null until the
  // first successful status read — probe or live poll; a key error is the
  // daemon's clear failure message, empty/missing = no error)
  const [keyInfo, setKeyInfo] = useState<{ installed: boolean; error?: string } | null>(null)
  // ticket10-4: live SSH-session state from GET /api/pi/status (null until
  // the first successful read — old daemon (503) / offline keeps the line
  // hidden, same degradation as the key line and the model info). The age
  // of the last attempt is computed in the poll tick (NOT during render —
  // Date.now is impure) and refreshes with every 2 s tick. ticket10-5: the
  // status now also carries the per-profile key existence (profiles) and
  // the bound profile id (profileId)
  const [piStatus, setPiStatus] = useState<{ status: PiStatus; ageSeconds: number | null } | null>(
    null,
  )
  // ticket10-4: the "letzter guter Zustand" of the live session line — the
  // model/tier remembered while connected, kept for connecting/disconnected
  // (own cache, NOT piInfo: the mode line keeps its setup-status data
  // source, so the two lines do not mirror each other)
  const [piModel, setPiModel] = useState<{ model?: string; tier?: string } | null>(null)
  // ticket10-5C: the delete confirmation overlay (null = closed) + the
  // surfaced daemon cleanup error (best-effort, see handleDeleteProfile)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  // ticket10-7 KR4: the deactivation confirmation (false = closed) + the
  // busy flag (the sequential daemon cleanup runs below the closed dialog —
  // it must not be re-triggered while it runs) + the one-shot outcome lines
  // (success always; error only for the profiles whose daemon-side removal
  // failed — best-effort transparency)
  const [confirmDeactivate, setConfirmDeactivate] = useState(false)
  const [deactivateBusy, setDeactivateBusy] = useState(false)
  const [deactivateResult, setDeactivateResult] = useState<string | null>(null)
  const [deactivateError, setDeactivateError] = useState<string | null>(null)
  // ticket10-5A: persist the key result into the ACTIVE profile — the
  // daemon only holds the last run in memory, the per-profile keyInstalled
  // flag in the settings store is what the profile list shows per profile
  // (daemon status takes precedence once it is read, see keyInstalledFor)
  const persistKeyInstalled = useCallback((installed: boolean) => {
    const cur = getSettings()
    const active = activePiProfile(cur)
    if (!active || active.keyInstalled === installed) return
    updateSettings({
      piProfiles: cur.piProfiles.map((p) =>
        p.id === active.id ? { ...p, keyInstalled: installed } : p,
      ),
    })
  }, [])
  // best-effort probe on open: a run that finished in a previous session
  // still has its model AND key state in the daemon's in-memory status —
  // this is what makes the key line visible in the idle state after a run
  // (the daemon installs the key at the end of the run, so the idle status
  // already reflects the outcome; no extra polling needed).
  // ticket10-5C: the probe is DISPLAY-ONLY — it no longer persists
  // keyInstalled into the store. A fresh daemon (restart) has an empty
  // in-memory state (key_installed: false) even though the device-side key
  // file still exists; persisting that false would clobber the store's
  // record (the per-profile key flag the list falls back to). Only a
  // FINISHED RUN is a trustworthy key outcome — that is what
  // persistKeyInstalled is called for (pollTick's success/failed branches).
  useEffect(() => {
    let cancelled = false
    void getPiSetupStatus()
      .then((s) => {
        if (cancelled) return
        if (s.model || s.tier) setPiInfo({ model: s.model, tier: s.tier })
        setKeyInfo({ installed: s.keyInstalled, error: s.keyError })
      })
      .catch(() => {
        // old daemon without the endpoints (503) or offline — no info
      })
    return () => {
      cancelled = true
    }
  }, [])

  const [test, setTest] = useState<TestState>({ phase: 'idle' })
  const [setup, setSetup] = useState<SetupState>(SETUP_IDLE)
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)
  // ticket10-4: wall-time start of the active provisioning run (null =
  // idle) — the shared 2 s interval serves the run only while this is set
  const runStartedAtRef = useRef<number | null>(null)
  // ticket10-7 G13: consecutive job-status fetch failures of the active
  // run — a continuously unreachable daemon has lost its in-memory job, so
  // the run cannot finish; the run gives up after SETUP_PI_FETCH_FAIL_LIMIT
  // (15 × 2 s = 30 s) instead of polling until the wall-time cap
  const setupFetchFailsRef = useRef(0)

  const stopPolling = useCallback(() => {
    if (pollRef.current !== null) {
      clearInterval(pollRef.current)
      pollRef.current = null
    }
  }, [])
  // the shared interval must not outlive the view (unmount or closing the
  // modal)
  useEffect(() => stopPolling, [stopPolling])

  // ticket10-5A: every keystroke writes the ACTIVE profile (the first write
  // lazily creates profile 1 — see updateActivePiProfileField)
  const setField = (field: 'label' | 'ip' | 'user' | 'password', value: string) => {
    updateActivePiProfileField(field, value)
  }

  // "Verbindung testen": pings the capabilities endpoint of the shown ip
  // (the active profile, or the ticket defaults while none exists yet).
  // checkMiraServer never throws (it degrades to standalone internally).
  // ticket10-7 G12: the result comes from the RETURN VALUE, not the shared
  // store — a manual check without an active profile does not publish to
  // the store (nothing would ever correct it there), so a store read would
  // show 'standalone' even for a successful test.
  const handleTest = async () => {
    if (test.phase === 'checking') return
    setTest({ phase: 'checking' })
    let mode: MiraServerState['mode'] = 'standalone'
    try {
      mode = (await checkMiraServer(profile.ip)).mode
    } catch {
      // unreachable in theory — treat as a failed test
    }
    setTest({ phase: 'done', ok: mode !== 'standalone', mode })
  }

  // one tick of the shared 2 s rhythm (SETUP_PI_POLL_MS). Design decision
  // (ticket10-4B): ONE interval drives BOTH status feeds — the live Pi
  // session status (always) and the provisioning job status (only while a
  // run is active) — instead of a second, parallel poll; the request rate
  // on the local daemon stays bounded and the interval dies with the view.
  // A finished run only clears runStartedAtRef (the rhythm keeps serving
  // the session status until unmount). idle means the daemon reset
  // (e.g. restart) — keep watching until the wall-time cap.
  const pollTick = useCallback(async () => {
    // (1) ticket10-4: the live session status — part of every tick
    try {
      const s = await fetchPiStatus()
      // "letzter guter Zustand": remembered while connected, kept for
      // connecting / disconnected
      if (s.conn === 'connected' && (s.model || s.tier)) {
        setPiModel({ model: s.model, tier: s.tier })
      }
      setPiStatus({ status: s, ageSeconds: attemptAgeSeconds(s.lastAttemptAt, Date.now()) })
    } catch {
      // daemon unreachable for a moment — keep the last known state, the
      // next tick retries (no flicker, the line does not disappear)
    }
    // (2) the wizard job status — only while a run is active
    const startedAt = runStartedAtRef.current
    if (startedAt === null) return
    // ticket10-7 G13: the wall-time cap is evaluated BEFORE the job status
    // fetch (before: after it) — with a dead daemon the fetch fails every
    // tick and a cap behind it would never run (the run would show "läuft"
    // forever on top of one failing request per 2 s). The last known log
    // tail stays in the failed state (cur.logTail = the running branch's
    // last update, same content the old post-fetch cap used to carry).
    if (Date.now() - startedAt > SETUP_PI_UI_CAP_MS) {
      runStartedAtRef.current = null
      setSetup((cur) => ({
        phase: 'failed',
        error: 'Setup took longer than 5 minutes — give up',
        logTail: cur.logTail,
      }))
      return
    }
    let status: SetupPiStatus
    try {
      status = await getPiSetupStatus()
    } catch {
      // ticket10-7 G13: a continuously unreachable daemon has lost its
      // in-memory job — give up after SETUP_PI_FETCH_FAIL_LIMIT consecutive
      // failures (15 × 2 s = 30 s) instead of polling until the wall-time
      // cap. A momentary blip never accumulates (a success resets the count)
      setupFetchFailsRef.current += 1
      if (setupFetchFailsRef.current >= SETUP_PI_FETCH_FAIL_LIMIT) {
        runStartedAtRef.current = null
        setSetup((cur) => ({
          phase: 'failed',
          error: 'Daemon unreachable — the setup run cannot be tracked',
          logTail: cur.logTail,
        }))
      }
      return
    }
    setupFetchFailsRef.current = 0
    if (status.state === 'running') {
      setSetup((cur) =>
        cur.logTail === status.logTail ? cur : { ...cur, logTail: status.logTail },
      )
      return
    }
    if (status.state === 'success') {
      runStartedAtRef.current = null
      setSetup({
        phase: 'success',
        model: status.model,
        tier: status.tier,
        logTail: status.logTail,
      })
      if (status.model || status.tier) {
        setPiInfo({ model: status.model, tier: status.tier })
      }
      // the run just finished — the key outcome is part of this status
      setKeyInfo({ installed: status.keyInstalled, error: status.keyError })
      persistKeyInstalled(status.keyInstalled)
      return
    }
    if (status.state === 'failed') {
      runStartedAtRef.current = null
      setSetup({
        phase: 'failed',
        error: status.error ?? 'The setup failed',
        logTail: status.logTail,
      })
      // a failed run never installed a key — surface the key error if any
      setKeyInfo({ installed: status.keyInstalled, error: status.keyError })
      persistKeyInstalled(status.keyInstalled)
    }
  }, [persistKeyInstalled])

  // ticket10-4: immediate first read of the live session status + the
  // shared 2 s rhythm for the lifetime of the view (it also serves the
  // wizard job status while a run is active). The first read is scheduled
  // in a promise callback (the probe above does the same) — a plain call
  // in the effect body trips react-hooks/set-state-in-effect
  useEffect(() => {
    void Promise.resolve().then(() => {
      void pollTick()
    })
    pollRef.current = setInterval(() => {
      void pollTick()
    }, SETUP_PI_POLL_MS)
  }, [pollTick])

  // "Pi automatisch einrichten": POST the credentials to the local daemon;
  // the shared 2 s interval (already running since mount) then serves the
  // job status (capped at 5 min of wall time).
  // ticket10-5A: the wizard operates on the ACTIVE profile. On a fresh
  // install none exists yet — the setup run materializes profile 1 from the
  // shown (default) values, so the wizard keeps working before the profile
  // list UI exists. ticket10-5C: the POST carries the explicit profile_id
  // (the 10-5B contract) — the daemon would resolve a missing id to the
  // active profile from the blob anyway, the explicit id keeps the run
  // unambiguous (e.g. a stale active id on a hand-edited blob).
  const handleSetup = async () => {
    if (setup.phase === 'starting' || setup.phase === 'running') return
    setSetup({ phase: 'starting', logTail: [] })
    let stored = activePiProfile(getSettings())
    if (!stored) {
      stored = defaultPiProfile()
      updateSettings({ piProfiles: [stored], activePiId: stored.id })
    }
    try {
      await startPiSetup({
        ip: stored.ip,
        user: stored.user,
        password: stored.password,
        profileId: stored.id,
      })
    } catch (err) {
      setSetup({
        phase: 'failed',
        error: err instanceof Error ? err.message : 'The setup could not be started',
        logTail: [],
      })
      return
    }
    setSetup({ phase: 'running', logTail: [] })
    runStartedAtRef.current = Date.now()
    // ticket10-7 G13: a fresh run gets a fresh failure budget (a give-up on
    // the previous run must not instantly fail this one)
    setupFetchFailsRef.current = 0
    void pollTick()
  }

  // ticket10-5C: "Profil hinzufügen" — create the next profile (id pi-N,
  // the gap-aware next number, label "Pi N", ticket-default ip) and make it
  // active IMMEDIATELY: the credential fields below (and the keyboard) now
  // edit it, and the existing wizard button starts the provisioning for it
  // (the POST carries its profile_id). The profile is stored from the first
  // field write onward and STAYS active after a successful run — the
  // retarget to the new ip happens with the activePiId write (ticket10-5A
  // subscription), nothing else to wire.
  const handleAddProfile = () => {
    const cur = getSettings()
    const fresh = newPiProfile(cur.piProfiles)
    setDeleteError(null)
    // ticket10-7 KR4: a new profile re-enables hybrid (the hook clears the
    // flag on the profile-count growth) — the one-shot deactivation outcome
    // lines would be stale
    setDeactivateResult(null)
    setDeactivateError(null)
    updateSettings({ piProfiles: [...cur.piProfiles, fresh], activePiId: fresh.id })
  }

  // ticket10-5C: "Profil entfernen" — the button operates on the ACTIVE
  // profile (the one being edited; any other profile becomes the active
  // one by a single tap on its row first). Opens the confirmation overlay.
  const requestDelete = () => {
    if (!activePiProfile(getSettings())) return
    setConfirmDelete(true)
  }

  // ticket10-5C: remove the ACTIVE profile (confirmed). Design decisions
  // (documented): (1) the daemon cleanup (device-side key pair + the
  // reachable Pi's authorized_keys) is BEST-EFFORT — the profile is removed
  // from the store even when the daemon is unreachable or too old (503);
  // an orphaned device key file is harmless (it is only ever used via the
  // settings blob), and a cleanup error is surfaced below the list. (2)
  // deleting the ACTIVE profile makes the FIRST remaining profile active;
  // deleting the LAST profile leaves the list empty and activePiId null →
  // the app goes standalone (useMiraServer stops polling, the fields show
  // the display defaults, the list shows "Kein Pi konfiguriert").
  const handleDeleteProfile = async () => {
    const target = activePiProfile(getSettings())
    setConfirmDelete(false)
    if (!target) return
    try {
      await deletePiProfile(target.id, {
        ip: target.ip,
        user: target.user,
        password: target.password,
      })
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : 'profile removal failed')
    }
    const cur = getSettings()
    const remaining = cur.piProfiles.filter((p) => p.id !== target.id)
    updateSettings({
      piProfiles: remaining,
      activePiId:
        remaining.length === 0
          ? null
          : cur.activePiId === target.id
            ? remaining[0].id
            : cur.activePiId,
    })
  }

  // ticket10-7 KR4: "Deaktivieren" — the off-switch for the entire hybrid
  // operation (KR4 "Off-Switch / Reversibel"). Opens the confirmation
  // overlay. The button itself carries the guards (hidden with an empty
  // list — nothing to deactivate; disabled + out of the focus chain while a
  // provisioning job runs — the G-D3 UI guard, the daemon would finish the
  // job and reinstall the device key on the Pi after the cleanup), this is
  // the belt-and-braces repeat of the same conditions.
  const requestDeactivate = () => {
    if (getSettings().piProfiles.length === 0) return
    if (setup.phase === 'starting' || setup.phase === 'running') return
    if (deactivateBusy) return
    setConfirmDeactivate(true)
  }

  // ticket10-7 KR4: the confirmed deactivation — design decisions
  // (documented): (1) the daemon cleanup (device-side key pair + the
  // reachable Pi's authorized_keys) runs SEQUENTIALLY per profile — the
  // daemon is single-flight per run and parallel SSH sessions to the same
  // device would race; it is BEST-EFFORT like handleDeleteProfile: a
  // failing profile is collected and the loop continues (an orphaned device
  // key is harmless), the failures are surfaced below the list. (2) ONE
  // store write at the end: piProfiles [] + activePiId null +
  // hybridDisabled — the hook's retarget then stops the capability poll and
  // drops to standalone (the flag alone already forces the no-profile
  // state; the empty list makes the end state a fresh standalone with no
  // leftover entries).
  const handleDeactivate = async () => {
    setConfirmDeactivate(false)
    setDeactivateBusy(true)
    setDeactivateResult(null)
    setDeactivateError(null)
    const all = getSettings().piProfiles
    const errors: string[] = []
    for (const p of all) {
      try {
        await deletePiProfile(p.id, {
          ip: p.ip,
          user: p.user,
          password: p.password,
        })
      } catch (err) {
        errors.push(`${p.label}: ${err instanceof Error ? err.message : 'profile removal failed'}`)
      }
    }
    updateSettings({ piProfiles: [], activePiId: null, hybridDisabled: true })
    setDeactivateBusy(false)
    setDeactivateResult('Hybrid deaktiviert')
    if (errors.length > 0) {
      setDeactivateError(`Nicht entfernt: ${errors.join(' · ')}`)
    }
  }

  // ticket10-5C: switch the active profile. The settings write alone drives
  // everything (ticket10-5A/10-5B contracts): useMiraServer retargets the
  // capabilities poll and the /img/ routes immediately on the settings
  // subscription; this modal re-renders from useSettings (rows, fields,
  // status lines); the daemon re-binds its SSH session to the new (id, ip,
  // user, key) target on its next config read.
  const handleSelectProfile = (id: string) => {
    const cur = getSettings()
    if (cur.activePiId === id) return
    setDeleteError(null)
    updateSettings({ activePiId: id })
  }

  // ticket10-7 KR4: the deactivation is part of the chain only while it is
  // actionable — an empty list renders no button (nothing to deactivate)
  // and a running provisioning job must not be undercut (the G-D3 UI guard:
  // the button is then visible-but-disabled and LEAVES the dial chain, so
  // the dial can never confirm it)
  const jobActive = setup.phase === 'starting' || setup.phase === 'running'
  const disableInChain = profiles.length > 0 && !jobActive && !deactivateBusy

  // ticket10-5C: the focus list in visual order + the single dial entry.
  // Bug10-2: the credential fields sit between the profile rows and the
  // buttons (their layout position) — Enter on a field opens the keyboard.
  // ticket10-7: the danger action closes the chain (below the setup button).
  const focusItems: FocusItem[] = [
    ...profiles.map((p): FocusItem => ({ kind: 'profile', id: p.id })),
    { kind: 'field', field: 'label' },
    { kind: 'field', field: 'ip' },
    { kind: 'field', field: 'user' },
    { kind: 'field', field: 'password' },
    { kind: 'add' },
    { kind: 'delete' },
    { kind: 'test' },
    { kind: 'setup' },
    ...(disableInChain ? [{ kind: 'disable' } as FocusItem] : []),
  ]
  const handleFocusItem = (index: number) => {
    const item = focusItems[index]
    if (!item) return
    if (item.kind === 'profile') {
      handleSelectProfile(item.id)
    } else if (item.kind === 'field') {
      // Bug10-2: confirm on a focused credential field opens the on-screen
      // keyboard for exactly that field (the overlay pushes its own focus
      // entry, so Back closes the keyboard first and the dial focus stays
      // on the field in the meantime)
      onOpenKeyboard(item.field)
    } else if (item.kind === 'add') {
      handleAddProfile()
    } else if (item.kind === 'delete') {
      requestDelete()
    } else if (item.kind === 'test') {
      void handleTest()
    } else if (item.kind === 'setup') {
      void handleSetup()
    } else {
      requestDeactivate()
    }
  }
  const { focusedIndex, tapItem, setFocusRef } = useOverlayListFocus({
    itemCount: focusItems.length,
    initialIndex: 0,
    onConfirm: handleFocusItem,
    onBack: onClose,
  })

  // Bug10-2: the four credential fields occupy the slots after the profile
  // rows (see focusItems above), the buttons follow them
  const idxLabel = profiles.length
  const idxIp = profiles.length + 1
  const idxUser = profiles.length + 2
  const idxPassword = profiles.length + 3
  const idxAdd = profiles.length + 4
  const idxDelete = profiles.length + 5
  const idxTest = profiles.length + 6
  const idxSetup = profiles.length + 7
  // ticket10-7 KR4: -1 while the button is not part of the chain (then it
  // is disabled or absent, so focusedIndex can never equal it)
  const idxDisable = disableInChain ? profiles.length + 8 : -1

  const statusLine = statusLineFor(miraServer.mode, piInfo?.model ?? null)
  const testBusy =
    test.phase === 'checking' || setup.phase === 'starting' || setup.phase === 'running'

  return (
    <div className={styles.backdrop} onClick={onClose}>
      <div className={styles.card} onClick={(e) => e.stopPropagation()}>
        {/* Bug10-1: the card above is the fixed shell; this block is the
            vertical scroll container (overflow-y: auto) — the header,
            profile list, credential fields and buttons all live in normal
            document flow inside it, so the blocks can never render at
            fixed offsets on top of each other when the content exceeds
            the display height (800x480 device). */}
        <div className={styles.content}>
          <div className={styles.header}>
            <div className={styles.titleRow}>
              <span className={styles.title}>Raspberry Pi</span>
              <button
                type="button"
                className={styles.closeBtn}
                onClick={onClose}
                aria-label="Close"
              >
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden>
                  <path
                    d="M6 6l12 12M18 6L6 18"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                  />
                </svg>
              </button>
            </div>
            <div
              className={`${styles.status} ${
                miraServer.mode === 'standalone' ? styles.statusOff : styles.statusOn
              }`}
            >
              {statusLine}
            </div>
            {/* ticket10-7 KR4: the hint line under the status line while the
              hybrid operation is deactivated — the deliberate end state of
              "Deaktivieren" (a fresh profile clears the flag again via the
              hook, re-enabling hybrid) */}
            {settings.hybridDisabled && (
              <div className={styles.disabledHint}>
                Hybrid deaktiviert — ein neues Profil aktiviert ihn wieder
              </div>
            )}
            {/* ticket10-4: the live SSH-session status between the mode line
              and the key line (hidden until the first successful read —
              old daemon (503) / offline, same degradation as the key line) */}
            {piStatus !== null && (
              <div
                className={`${styles.piLine} ${
                  piStatus.status.conn === 'connected' ? styles.piLineOn : styles.piLineMuted
                }`}
              >
                {piLineFor(
                  piStatus.status.conn,
                  piStatus.status.model ?? piModel?.model,
                  piStatus.status.tier ?? piModel?.tier,
                  piStatus.ageSeconds,
                )}
              </div>
            )}
            {/* ticket10-3: key status below the mode line (hidden until the
              first successful status read — old daemon / offline) */}
            {keyInfo !== null && (
              <div
                className={`${styles.keyLine} ${
                  keyInfo.error
                    ? styles.keyLineError
                    : keyInfo.installed
                      ? styles.keyLineOk
                      : styles.keyLineWarn
                }`}
              >
                {keyLineFor(keyInfo.installed, keyInfo.error)}
              </div>
            )}
          </div>

          {/* ticket10-5C: the profile list — label + ip per row, the live
            session state of the ACTIVE profile only (inactive profiles
            have no live session), the per-profile key state (daemon status
            first, settings flag as fallback — keyInstalledFor), and the
            "aktiv" marker. Tap/confirm on a row switches the active
            profile; the row of the active profile is a no-op. */}
          <ul className={styles.profileList}>
            {profiles.length === 0 ? (
              <li className={styles.emptyHint}>Kein Pi konfiguriert</li>
            ) : (
              profiles.map((p, i) => {
                const isActive = activeProfile !== null && p.id === activeProfile.id
                // the live session state exists only for the ACTIVE profile
                // (and only once the daemon status has been read at least once)
                const conn: PiConn | null =
                  isActive && piStatus !== null ? piStatus.status.conn : null
                const keyOk = keyInstalledFor(p, piStatus)
                return (
                  <li
                    key={p.id}
                    role="button"
                    tabIndex={focusedIndex === i ? 0 : -1}
                    className={[
                      styles.profileRow,
                      focusedIndex === i ? styles.focused : '',
                      isActive ? styles.profileActive : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                    ref={focusedIndex === i ? setFocusRef : undefined}
                    onClick={() => {
                      tapItem(i)
                      handleSelectProfile(p.id)
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        handleSelectProfile(p.id)
                      }
                    }}
                  >
                    <span className={styles.profileMain}>
                      <span className={styles.profileLabel}>{p.label}</span>
                      {isActive && <span className={styles.activeTag}>aktiv</span>}
                      <span className={styles.profileIp}>{p.ip}</span>
                    </span>
                    <span className={styles.profileStatus}>
                      {conn !== null && (
                        <span className={conn === 'connected' ? styles.connOn : styles.connOff}>
                          {conn === 'connected' ? 'Verbunden' : 'Getrennt'}
                        </span>
                      )}
                      <span className={keyOk ? styles.keyTagOk : styles.keyTagWarn}>
                        {keyOk ? 'SSH-Key installiert' : 'Passwort-Login erforderlich'}
                      </span>
                    </span>
                  </li>
                )
              })
            )}
          </ul>
          {deleteError !== null && <div className={styles.setupError}>{deleteError}</div>}
          {/* ticket10-7 KR4: the one-shot deactivation outcome below the list
            (same slot as the delete error — failures stay in the Pi menu,
            KR3): the success line always, the per-profile cleanup failures
            (best-effort transparency) additionally */}
          {deactivateResult !== null && (
            <div className={styles.setupSuccess}>{deactivateResult}</div>
          )}
          {deactivateError !== null && <div className={styles.setupError}>{deactivateError}</div>}

          <label className={styles.field}>
            <span className={styles.fieldLabel}>Profil-Name</span>
            {/* ticket10-2/10-5C: tapping/focusing a profile field opens the
              on-screen keyboard for the ACTIVE profile. Bug10-2: the field
              is part of the dial focus chain — the .focused class (same
              pattern as the rows/buttons) highlights it, and the hook's
              setFocusRef scrolls it into the .content scroll container */}
            <input
              className={`${styles.input} ${focusedIndex === idxLabel ? styles.focused : ''}`}
              type="text"
              value={profile.label}
              onChange={(e) => setField('label', e.target.value)}
              onClick={() => tapItem(idxLabel)}
              onFocus={() => onOpenKeyboard('label')}
              ref={focusedIndex === idxLabel ? setFocusRef : undefined}
              tabIndex={focusedIndex === idxLabel ? 0 : -1}
            />
          </label>

          <label className={styles.field}>
            <span className={styles.fieldLabel}>IP-Adresse</span>
            {/* ticket10-2: tapping/focusing a credential field opens the on-screen
              keyboard; Bug10-2: dial focus chain, see the label field above */}
            <input
              className={`${styles.input} ${focusedIndex === idxIp ? styles.focused : ''}`}
              type="text"
              inputMode="decimal"
              value={profile.ip}
              onChange={(e) => setField('ip', e.target.value)}
              onClick={() => tapItem(idxIp)}
              onFocus={() => onOpenKeyboard('ip')}
              ref={focusedIndex === idxIp ? setFocusRef : undefined}
              tabIndex={focusedIndex === idxIp ? 0 : -1}
            />
          </label>

          <label className={styles.field}>
            <span className={styles.fieldLabel}>SSH Benutzer</span>
            {/* Bug10-2: dial focus chain, see the label field above */}
            <input
              className={`${styles.input} ${focusedIndex === idxUser ? styles.focused : ''}`}
              type="text"
              value={profile.user}
              onChange={(e) => setField('user', e.target.value)}
              onClick={() => tapItem(idxUser)}
              onFocus={() => onOpenKeyboard('user')}
              ref={focusedIndex === idxUser ? setFocusRef : undefined}
              tabIndex={focusedIndex === idxUser ? 0 : -1}
            />
          </label>

          <label className={styles.field}>
            <span className={styles.fieldLabel}>SSH Passwort</span>
            {/* security: stored in the plain settings store (localStorage +
              daemon blob) — open point, no encryption in this version.
              Bug10-2: dial focus chain, see the label field above */}
            <input
              className={`${styles.input} ${focusedIndex === idxPassword ? styles.focused : ''}`}
              type="password"
              value={profile.password}
              onChange={(e) => setField('password', e.target.value)}
              onClick={() => tapItem(idxPassword)}
              onFocus={() => onOpenKeyboard('password')}
              ref={focusedIndex === idxPassword ? setFocusRef : undefined}
              tabIndex={focusedIndex === idxPassword ? 0 : -1}
            />
          </label>

          {/* ticket10-5C: the profile management actions (part of the same
            dial focus list as the rows above, in this visual order) */}
          <div className={styles.profileActions}>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnGrow} ${
                focusedIndex === idxAdd ? styles.focused : ''
              }`}
              ref={focusedIndex === idxAdd ? setFocusRef : undefined}
              tabIndex={focusedIndex === idxAdd ? 0 : -1}
              onClick={() => {
                tapItem(idxAdd)
                handleAddProfile()
              }}
            >
              Profil hinzufügen
            </button>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnGrow} ${
                focusedIndex === idxDelete ? styles.focused : ''
              }`}
              ref={focusedIndex === idxDelete ? setFocusRef : undefined}
              tabIndex={focusedIndex === idxDelete ? 0 : -1}
              disabled={profiles.length === 0}
              onClick={() => {
                tapItem(idxDelete)
                requestDelete()
              }}
            >
              Profil entfernen
            </button>
          </div>

          <div className={styles.actions}>
            <button
              type="button"
              className={`${styles.btn} ${focusedIndex === idxTest ? styles.focused : ''}`}
              ref={focusedIndex === idxTest ? setFocusRef : undefined}
              tabIndex={focusedIndex === idxTest ? 0 : -1}
              disabled={testBusy}
              onClick={() => {
                tapItem(idxTest)
                void handleTest()
              }}
            >
              {test.phase === 'checking' ? 'Prüfe…' : 'Verbindung testen'}
            </button>
            {test.phase === 'done' && (
              <span className={test.ok ? styles.testOk : styles.testFail}>
                {test.ok
                  ? test.mode === 'compute'
                    ? 'Test: Verbunden (Compute Mode)'
                    : 'Test: Verbunden (Cache Only)'
                  : 'Test: Getrennt'}
              </span>
            )}
          </div>

          <button
            type="button"
            className={`${styles.btn} ${styles.btnPrimary} ${
              focusedIndex === idxSetup ? styles.focused : ''
            }`}
            ref={focusedIndex === idxSetup ? setFocusRef : undefined}
            tabIndex={focusedIndex === idxSetup ? 0 : -1}
            disabled={testBusy}
            onClick={() => {
              tapItem(idxSetup)
              void handleSetup()
            }}
          >
            {setup.phase === 'starting'
              ? 'Starte Einrichtung…'
              : setup.phase === 'running'
                ? 'Einrichtung läuft…'
                : 'Pi automatisch einrichten'}
          </button>

          {/* ticket10-7 KR4: the deactivation danger action — rendered only
            with ≥1 profile (an empty list has nothing to deactivate and
            stays a silent fresh standalone), below the setup button.
            Disabled while a provisioning job runs (the G-D3 UI guard) or
            while its own cleanup runs — and out of the dial focus chain in
            both cases (idxDisable = -1, see focusItems) */}
          {profiles.length > 0 && (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnDanger} ${styles.btnDangerFull} ${
                focusedIndex === idxDisable ? styles.focused : ''
              }`}
              ref={focusedIndex === idxDisable ? setFocusRef : undefined}
              tabIndex={focusedIndex === idxDisable ? 0 : -1}
              disabled={jobActive || deactivateBusy}
              onClick={() => {
                tapItem(idxDisable)
                requestDeactivate()
              }}
            >
              Deaktivieren
            </button>
          )}

          {setup.phase === 'failed' && setup.error && (
            <div className={styles.setupError}>{setup.error}</div>
          )}
          {setup.phase === 'success' && (
            <div className={styles.setupSuccess}>
              Erfolgreich eingerichtet
              {setup.model ? ` — ${setup.model}` : ''}
              {setup.tier ? ` (${setup.tier})` : ''}
            </div>
          )}
          {setup.logTail.length > 0 && (
            <pre className={styles.log} aria-label="Einrichtungs-Log">
              {setup.logTail.join('\n')}
            </pre>
          )}
        </div>
      </div>

      {/* ticket10-5C: the deletion confirmation (its own focus entry —
          Back closes it first, then the profile list, then the menu) */}
      {confirmDelete && activeProfile !== null && (
        <ConfirmDialog
          title="Profil entfernen"
          text={`«${activeProfile.label}» (${activeProfile.ip}) wird entfernt — der SSH-Key wird vom Gerät und, wenn erreichbar, vom Pi gelöscht.`}
          confirmLabel="Entfernen"
          onCancel={() => setConfirmDelete(false)}
          onConfirm={() => void handleDeleteProfile()}
        />
      )}

      {/* ticket10-7 KR4: the deactivation confirmation — same pattern as
          the deletion (its own focus entry on top, focus starts on
          "Abbrechen", Back closes the dialog first, then the view) */}
      {confirmDeactivate && (
        <ConfirmDialog
          title="Hybrid deaktivieren"
          text="Alle Pi-Profile + SSH-Keys werden entfernt und der Hybrid-Betrieb deaktiviert. Der 30-s-Check stoppt. Ein neues Profil aktiviert Hybrid wieder."
          confirmLabel="Deaktivieren"
          onCancel={() => setConfirmDeactivate(false)}
          onConfirm={() => void handleDeactivate()}
        />
      )}
    </div>
  )
}

export const PiServerModal = memo(PiServerModalImpl)
