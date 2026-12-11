// ticket 9.6 (Task B): the Home dashboard grid — the replacement for the Home
// content carousel. Zones in fixed render order (top → bottom), each rendered
// ONLY when at least one real entity is configured for it (issue #48: an
// empty zone would otherwise show pure placeholder mock content):
//   Z1 scene row   — horizontal buttons, icon above label (hidden w/o scenes)
//   Z2 light grid  — 2-column CSS grid tiles: icon left, label, brightness
//                    bar with knob + % readout, An/Aus status. Always rendered
//                    (0 lights → the full placeholder tile set, by design)
//   Z3 cover section — header ("Wohnzimmer und Esszimmer" / "Rollo Steuerung
//                    EG") above one column per cover: label + control row
//                    (stacked ^ / v button tiles on the left — a TAP is a
//                    DIRECTION press since issue #62 (toggle-to-stop &
//                    direction change, decided by the parent from the live
//                    state; the moving direction's button carries
//                    .coverBtnActive while the cover travels) — vertical
//                    position slider — track + thumb — in the middle,
//                    interactive for direct positioning via drag/tap since
//                    issue #63; static 0%→100% percentage scale on the right;
//                    issue #64)
//                    (hidden w/o covers)
//
// Rendering on top of the view models from ./homeDashboard (Task A). No
// store access — all actuation flows through the optional short-press
// callbacks (ticket 9.6 W2: onSceneTap / onLightTap / onCoverAction). Every
// interactive-looking node carries `data-entity-id` for REAL entities only
// (null → attribute omitted), and every placeholder node is marked
// `data-dashboard-placeholder="true"` + the .placeholder class; pressing a
// placeholder node still calls its callback (the parent ignores null
// entityIds) and shows this component's local inline toast.
//
// Focus chain (dial navigation): one linear index over ALL RENDERED slots in
// order — scenes[0..sceneRow) → lights[0..lightGrid) → cover columns
// [0..coverColumns). Slot COUNTS drive the offsets (placeholders are focus
// stops too): offset 1 = sceneRow.length, offset 2 = sceneRow.length +
// lightGrid.length. issue #48: a suppressed zone has length 0, so its slots
// drop out of the chain and the remaining zones shift up automatically.
// focusedIndex undefined / out of range → nothing focused.
// ticket 9.6 W2-4 + issue #45: fine dial scrolling — the dashboard carries
// its OWN vertical scroll port (.scroller, the SettingsList idiom) because
// the hosting content pane is overflow:hidden: touch did nothing and dial
// had to nudge that hidden pane via scrollIntoView (reliable down, stuck up
// on CR69). A useLayoutEffect on focusedIndex scrolls the focused slot into
// view when it escapes the scroller's containment; zero-geometry fallback
// included.

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { CARD_HOLD_MS } from '@/hooks/useHardwareButtons'
import styles from './HomeDashboardView.module.scss'
import { MenuIcon } from './MenuIcon'
import {
  buildCoverSection,
  buildLightGrid,
  buildSceneRow,
  classifyEntities,
  lightMenuIcon,
  sceneMenuIcon,
} from './homeDashboard'
import type {
  CoverColumnModel,
  DashboardEntity,
  LightTileModel,
  SceneSlotModel,
} from './homeDashboard'

export interface HomeDashboardViewProps {
  // structurally satisfied by HomeEntityView (useHomeSelectedEntities, 9.3)
  entities: readonly DashboardEntity[]
  // linear index across the focus chain (scenes → lights → cover columns);
  // undefined = nothing focused
  focusedIndex?: number
  // ticket 9.6 W2: short-press callbacks (tap / dial confirm). Placeholder
  // models (entityId === null) are passed through too — the parent routes
  // them away (MainMenuView ignores null entityIds), while THIS component
  // shows its own inline toast for every placeholder press, independently of
  // the callbacks. All three are optional so the component stays renderable
  // without any interaction wiring
  onSceneTap?: (slot: SceneSlotModel) => void
  onLightTap?: (tile: LightTileModel) => void
  onCoverAction?: (column: CoverColumnModel, direction: 'up' | 'down') => void
  // issue #63: direct positioning from the position SLIDER — a tap/drag on
  // [data-cover-track] reports the target position 0–100 (the % down from the
  // track's top edge, already clamped + rounded to an integer; 0 = fully open
  // at the top, 100 = fully closed at the bottom). The parent routes it to
  // cover.set_cover_position. Placeholder columns (entityId === null) are
  // passed through too — the component toasts them, the parent ignores them.
  // Optional — without it the track stays display-only.
  onCoverSetPosition?: (column: CoverColumnModel, position: number) => void
  // ticket 9.6 W2-3a: touch hold (pointer held ≥ CARD_HOLD_MS, pattern ported
  // from ContentCarousel). A light tile is holdable ONLY when dimmable
  // (placeholders are dimmable by design); BOTH ^ and v buttons of a cover
  // column trigger the column hold. A fired hold suppresses the short-press
  // callback for that same press. Both optional — without them the component
  // keeps plain W2-2 tap behavior.
  onLightHold?: (tile: LightTileModel) => void
  onCoverHold?: (column: CoverColumnModel) => void
  // issue #57 T1: tap → dial focus handoff — a SHORT tap on any rendered slot
  // (placeholder included) reports that slot's LINEAR chain index (scene i;
  // light sceneRow.length + i; cover sceneRow.length + lightGrid.length + i),
  // so the parent can re-root the dial on it and the next turn continues from
  // the tapped slot. Optional — without it taps keep plain W2-2 behavior
  // (actuate only, no focus move).
  onSlotTapped?: (index: number) => void
  // issue #57 T1: touch-scroll → focus reset — a REAL finger scroll of the
  // scroller (content movement beyond ~10 px; a plain tap never triggers it)
  // fires this ONCE per touch, so the parent can clear the dial focus
  // (focusedIndex → undefined) until the next dial tick or slot tap. Optional
  // — without it the component's internal tracking still runs but is a no-op.
  onTouchScroll?: () => void
}

// auto-dismiss window for the placeholder toast (~2 s)
const PLACEHOLDER_TOAST_MS = 2000

// ticket 9.6 W2-3a: pointer movement beyond this distance cancels the hold —
// a drag/swipe is never a hold (same value as ContentCarousel's CARD_HOLD_SLOP_PX)
const HOLD_SLOP_PX = 10

// issue #57 T1: touch movement beyond this distance counts as a real scroll
// rather than a tap — same scale as HOLD_SLOP_PX. Two independent signals feed
// it: pointermove travel AND the scroller's scrollTop delta (measured against
// the pointerdown position). The second one matters because on CR69 mobile
// the browser takes over the pan early, fires pointercancel and stops
// delivering pointermove — but the scroll event keeps firing, so the scrollTop
// delta is the only reliable movement signal on that path.
const TOUCH_SCROLL_SLOP_PX = 10

// issue #57 T1: a touch session expires this long after the last scroll step
// — a pointercancel may not be followed by a pointerup for that pointer, so an
// abandoned session must die on its own (400 ms is well past a natural
// finger-lift and well before any deliberate dial-driven scroll follows)
const TOUCH_SCROLL_IDLE_MS = 400

// issue #57 T3/T4: scene AND light slots get their icon CONTEXTUALLY —
// sceneMenuIcon() / lightMenuIcon() (homeDashboard.ts) map each slot's/tile's
// carried HA icon onto a tile icon, with a curated per-label fallback (HA
// icons are usually generic). Covers deliberately get NO zone icon: their
// ^ / v buttons ARE the arrows in the mockup.

// perf (scroll FPS): the three zone slots as memoized leaf components. On a
// dial tick focusedIndex flips on exactly TWO slots, so with tick-stable
// props (frozen zone models from the useMemo above, stable callbacks, stable
// registerSlot) React bails out of the other tiles entirely instead of
// diffing their full subtrees every tick — the dashboard was the dominant
// per-tick cost on the device. The JSX below is the previous inline map body
// verbatim; only the closure sources changed (props instead of render scope).

interface HoldHandlerProps {
  // ticket 9.6 W2-3a hold machinery (parent-owned, stable across renders)
  startHold: (key: string, e: React.PointerEvent, onHold: () => void) => void
  moveHold: (key: string, e: React.PointerEvent) => void
  releaseHold: (key: string) => void
  isHeldClick: (key: string) => boolean
}

interface SceneSlotViewProps {
  slot: SceneSlotModel
  // LINEAR focus-chain index (scenes occupy 0..sceneRow)
  chainIndex: number
  isFocused: boolean
  onTap: (chainIndex: number) => void
  registerSlot: (index: number, el: HTMLElement | null) => void
}

const SceneSlotView = memo(function SceneSlotView({
  slot,
  chainIndex,
  isFocused,
  onTap,
  registerSlot,
}: SceneSlotViewProps) {
  // bug59 idiom (ContentCarousel.attachRef): ONE stable callback per slot so
  // React does not detach/reattach the registry ref on every re-render
  const attachRef = useCallback(
    (el: HTMLElement | null) => registerSlot(chainIndex, el),
    [chainIndex, registerSlot],
  )
  return (
    <div
      // W2-4: focus-chain registry (scene slots occupy chain indices 0..sceneRow)
      ref={attachRef}
      className={`${styles.sceneBtn}${slot.isPlaceholder ? ` ${styles.placeholder}` : ''}${
        isFocused ? ` ${styles.focused}` : ''
      }`}
      // real entities only — placeholders keep entityId null and the
      // attribute is omitted (a press toasts instead, see above)
      data-entity-id={slot.entityId}
      data-dashboard-placeholder={slot.isPlaceholder ? 'true' : undefined}
      // issue #57 T1: scene slots occupy chain indices 0..sceneRow
      onClick={() => onTap(chainIndex)}
    >
      {/* issue #57 T3: per-slot icon (HA icon first, then label map) */}
      <MenuIcon name={sceneMenuIcon(slot.icon, slot.label)} size={20} />
      <span className={styles.sceneLabel}>{slot.label}</span>
    </div>
  )
})

interface LightTileViewProps extends HoldHandlerProps {
  tile: LightTileModel
  // index within the light grid (hold key + placeholder key)
  index: number
  // LINEAR chain index (lights start after the scene row)
  chainIndex: number
  isFocused: boolean
  onTap: (chainIndex: number) => void
  onHold: (tile: LightTileModel) => void
  registerSlot: (index: number, el: HTMLElement | null) => void
}

const LightTileView = memo(function LightTileView({
  tile,
  index,
  chainIndex,
  isFocused,
  onTap,
  onHold,
  startHold,
  moveHold,
  releaseHold,
  isHeldClick,
  registerSlot,
}: LightTileViewProps) {
  const attachRef = useCallback(
    (el: HTMLElement | null) => registerSlot(chainIndex, el),
    [chainIndex, registerSlot],
  )
  // issue #57 T4 readout rule: an OFF dimmable tile shows '0%' next
  // to 'Aus' (its level is known to be zero); ON with a KNOWN level
  // shows the number; ON without one (level unknown) shows no number
  // at all. Non-dimmable tiles keep the plain rule (the level as
  // reported, null → nothing).
  const pct =
    !tile.isOn && tile.dimmable
      ? '0%'
      : tile.brightnessPct !== null
        ? `${tile.brightnessPct}%`
        : null
  return (
    <div
      // W2-4: focus-chain registry (lights start after the scene row)
      ref={attachRef}
      className={`${styles.lightTile}${tile.isOn ? ` ${styles.tileIsOn}` : ` ${styles.tileIsOff}`}${tile.fadingOff ? ` ${styles.tileFadingOff}` : ''}${tile.isPlaceholder ? ` ${styles.placeholder}` : ''}${
        isFocused ? ` ${styles.focused}` : ''
      }`}
      data-entity-id={tile.entityId}
      data-dashboard-placeholder={tile.isPlaceholder ? 'true' : undefined}
      // W2-3a: holdable ONLY when dimmable — placeholders are dimmable by
      // design, so they hold too (the parent routes the null-entity model)
      onPointerDown={
        tile.dimmable ? (e) => startHold(`light-${index}`, e, () => onHold(tile)) : undefined
      }
      onPointerMove={tile.dimmable ? (e) => moveHold(`light-${index}`, e) : undefined}
      onPointerUp={tile.dimmable ? () => releaseHold(`light-${index}`) : undefined}
      onPointerCancel={tile.dimmable ? () => releaseHold(`light-${index}`) : undefined}
      onClick={() => {
        if (isHeldClick(`light-${index}`)) return // the hold already handled it
        // issue #57 T1: lights start after the scene row
        onTap(chainIndex)
      }}
    >
      <span className={styles.tileIcon}>
        {/* issue #57 T4: per-tile icon (HA icon first, then label map) */}
        <MenuIcon name={lightMenuIcon(tile.icon, tile.label)} size={20} />
      </span>
      <div className={styles.tileBody}>
        <span className={styles.tileLabel}>{tile.label}</span>
        <div className={styles.tileReadout}>
          <span className={styles.brightnessBar}>
            {/* issue #60: the fill stays mounted at its last level for
              the whole turn-off transition window (stale HA
              brightness until the fade settles) — the tile's
              .tileFadingOff class keeps that state on the warm
              amber accent, so the slider never flashes green */}
            {tile.brightnessPct !== null && (
              <>
                <span
                  className={styles.brightnessFill}
                  style={{ width: `${tile.brightnessPct}%` }}
                />
                <span className={styles.knob} style={{ left: `${tile.brightnessPct}%` }} />
              </>
            )}
          </span>
          <span className={styles.stateCol}>
            {pct !== null && <span className={styles.pct}>{pct}</span>}
            <span className={styles.state}>{tile.isOn ? 'An' : 'Aus'}</span>
          </span>
        </div>
      </div>
    </div>
  )
})

interface CoverColumnViewProps extends HoldHandlerProps {
  col: CoverColumnModel
  // index within the cover columns (hold key + placeholder key)
  index: number
  // LINEAR chain index (covers start after scenes + lights)
  chainIndex: number
  isFocused: boolean
  onAction: (chainIndex: number, direction: 'up' | 'down') => void
  onHold: (chainIndex: number) => void
  onSetPosition: (column: CoverColumnModel, position: number) => void
  onTapped: (index: number) => void
  showToast: (label: string) => void
  registerSlot: (index: number, el: HTMLElement | null) => void
}

const CoverColumnView = memo(function CoverColumnView({
  col,
  index,
  chainIndex,
  isFocused,
  onAction,
  onHold,
  onSetPosition,
  onTapped,
  showToast,
  startHold,
  moveHold,
  releaseHold,
  isHeldClick,
  registerSlot,
}: CoverColumnViewProps) {
  const attachRef = useCallback(
    (el: HTMLElement | null) => registerSlot(chainIndex, el),
    [chainIndex, registerSlot],
  )

  // issue #63, inverted for this device in issue #76: direct positioning from
  // the position SLIDER — pointer handlers on [data-cover-track] (the
  // .coverTrack groove). One session per column instance (the old parent map
  // keyed it per column anyway): pointerdown records the press origin and
  // sends the target position IMMEDIATELY (a tap is exactly one send),
  // pointermove re-sends it ONLY when the integer changes (one command per
  // crossed scale step, sub-integer drift stays silent), pointerup re-sends
  // the final value iff its integer differs from the last send. The POINTER's
  // target is the % DOWN from the track's top edge, clamped + rounded to a
  // whole percent — where the finger/thumb sits on the track, matching the
  // scale labels beside it. ISSUE #76: the SENT HA value is the inverse of
  // that, `100 - pctDown` — this device's cover entity reports
  // current_position opposite to the HA convention, and the thumb rides
  // thumbTopPct = 100 - positionPct (the ONE chokepoint, derived in
  // homeDashboard.ts), so dragging toward the TOP sends high values and an
  // open cover ends with its thumb on top. Readout and control share that
  // same single flip and can never diverge. A SHORT tap (pointer travel ≤
  // HOLD_SLOP_PX) additionally re-roots the dial onto the column via
  // onTapped — exactly like tapping one of its ▲ / ▼ buttons; a drag never
  // does. Placeholder columns only toast: no session is recorded, so moves
  // and release are ignored. REAL covers without a known position are fully
  // operable too — the thumb just stays hidden until HA reports
  // attributes.current_position (issue #63 decision).
  const trackStateRef = useRef<{
    pointerId: number
    originY: number
    lastSent: number | null
    moved: boolean
  } | null>(null)

  // the integer % DOWN from the track's top edge for a pointer at `clientY`
  // (0 = top, 100 = bottom), clamped + rounded to a whole percent — where the
  // pointer's thumb position lands on the track (issue #76: the SENT HA value
  // is its inverse, applied at each send site below). A zero-height rect
  // (first paint / jsdom) degrades to a full-range clamp at the pointer
  // position — never NaN.
  const targetAt = (track: HTMLElement, clientY: number): number => {
    const rect = track.getBoundingClientRect()
    const height = rect.height > 0 ? rect.height : 1
    return Math.min(100, Math.max(0, Math.round(((clientY - rect.top) / height) * 100)))
  }

  const handleTrackPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (col.isPlaceholder) {
      // a placeholder column has no entity to position — toast only
      showToast(col.label)
      return
    }
    const track = e.currentTarget
    // keep receiving moves even when the pointer drifts off the thin groove —
    // guarded: jsdom (and some test envs) lack setPointerCapture on elements
    if (typeof track.setPointerCapture === 'function') {
      try {
        track.setPointerCapture(e.pointerId)
      } catch {
        // ignore — capture is a nicety, positioning works without it
      }
    }
    // the FIRST command of the press: a tap sends exactly this one value —
    // issue #76: the sent HA position is the inverse of the % down (so a press
    // at the TOP sends ~100 and lands an open cover's thumb on top)
    const target = targetAt(track, e.clientY)
    const position = 100 - target
    onSetPosition(col, position)
    trackStateRef.current = {
      pointerId: e.pointerId,
      originY: e.clientY,
      lastSent: position,
      moved: false,
    }
  }

  const handleTrackPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const s = trackStateRef.current
    if (!s || e.pointerId !== s.pointerId) return
    // travel beyond the slop makes this a DRAG (never a tap) — the same
    // HOLD_SLOP_PX scale as the hold handlers above
    if (Math.abs(e.clientY - s.originY) > HOLD_SLOP_PX) s.moved = true
    const target = targetAt(e.currentTarget, e.clientY)
    // issue #76: compare + send the inverse of the % down — the sent value
    // changes iff the integer % down does, so "one send per integer change"
    // (sub-integer drift stays silent) is preserved exactly
    const position = 100 - target
    if (position !== s.lastSent) {
      onSetPosition(col, position)
      s.lastSent = position
    }
  }

  const handleTrackPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const s = trackStateRef.current
    if (!s || e.pointerId !== s.pointerId) return
    trackStateRef.current = null
    // release: send the final value iff its integer changed since the last send
    // (issue #76: the sent value is again the inverse of the % down)
    const target = targetAt(e.currentTarget, e.clientY)
    const position = 100 - target
    if (position !== s.lastSent) onSetPosition(col, position)
    // a SHORT tap (≤ slop travel) re-roots the dial onto this column — the
    // same rule as the ▲ / ▼ buttons; a drag never does
    if (!s.moved) {
      onTapped(chainIndex)
    }
  }

  const handleTrackPointerCancel = () => {
    // a cancelled press sends nothing further — just drop the session
    trackStateRef.current = null
  }

  // issue #62: which ^/v button is ACTIVE while the cover moves —
  // 'opening' lights ^ (up), 'closing' lights v (down); settled
  // or unknown states light neither. Read live from the store
  // state on every render, so the highlight follows the real
  // motion and clears as soon as HA reports the settled state.
  const activeDirection = col.state === 'opening' ? 'up' : col.state === 'closing' ? 'down' : null

  return (
    <div
      // W2-4: focus-chain registry (covers start after scenes + lights)
      ref={attachRef}
      className={`${styles.coverColumn}${col.isPlaceholder ? ` ${styles.placeholder}` : ''}${
        isFocused ? ` ${styles.focused}` : ''
      }`}
      data-entity-id={col.entityId}
      data-dashboard-placeholder={col.isPlaceholder ? 'true' : undefined}
    >
      <span className={styles.coverLabel}>{col.label}</span>
      {/* issue #57 T5, reworked in issue #64: control row — three
      elements side by side: the stacked ^ / v BUTTON TILES on
      the LEFT, the vertical position SLIDER (track + thumb) in
      the MIDDLE and the static percentage SCALE on the RIGHT */}
      <div className={styles.coverRow}>
        <span className={styles.coverBtns}>
          {/* W2-3a: BOTH ^ and v trigger the COLUMN hold (same key) — the
          hold is per cover, not per button; a fired hold suppresses
          the short-press of that same press on either button */}
          <span
            className={`${styles.coverBtn}${activeDirection === 'up' ? ` ${styles.coverBtnActive}` : ''}`}
            data-cover-action="up"
            onPointerDown={(e) => startHold(`cover-${index}`, e, () => onHold(chainIndex))}
            onPointerMove={(e) => moveHold(`cover-${index}`, e)}
            onPointerUp={() => releaseHold(`cover-${index}`)}
            onPointerCancel={() => releaseHold(`cover-${index}`)}
            onClick={() => {
              if (isHeldClick(`cover-${index}`)) return // the hold already handled it
              // issue #57 T1: covers start after scenes + lights
              onAction(chainIndex, 'up')
            }}
          >
            {/* issue #75: real arrow glyph (was the plain '^' letter) */}▲
          </span>
          <span
            className={`${styles.coverBtn}${activeDirection === 'down' ? ` ${styles.coverBtnActive}` : ''}`}
            data-cover-action="down"
            onPointerDown={(e) => startHold(`cover-${index}`, e, () => onHold(chainIndex))}
            onPointerMove={(e) => moveHold(`cover-${index}`, e)}
            onPointerUp={() => releaseHold(`cover-${index}`)}
            onPointerCancel={() => releaseHold(`cover-${index}`)}
            onClick={() => {
              if (isHeldClick(`cover-${index}`)) return // the hold already handled it
              // issue #57 T1: covers start after scenes + lights
              onAction(chainIndex, 'down')
            }}
          >
            {/* issue #75: real arrow glyph (was the plain 'v' letter) */}▼
          </span>
        </span>
        {/* issue #57 T5, reworked in issue #64, made interactive in
        issue #63, inverted for this device in issue #76: the vertical
        position slider — a visible track (groove) with an amber THUMB
        handle. The [data-cover-track] element below is the drag/tap
        TARGET for direct positioning (handlers above): the pointer's %
        DOWN from the track's top edge is where the thumb lands, and the
        SENT HA value is its inverse (100 - pctDown), because this
        device's entity reports current_position opposite to the HA
        convention. The thumb rides thumbTopPct = 100 - positionPct —
        the ONE chokepoint derived in homeDashboard.ts, so readout and
        control share one flip: physically open (raw 100) → thumb TOP,
        physically closed (raw 0) → BOTTOM. The static scale beside it
        is UNCHANGED: '0% (Auf)' at the TOP down to '100% (Zu)' at the
        BOTTOM, each label pinned to its exact track height (top:
        <value>%, vertically centered). */}
        <div className={styles.coverSlider}>
          <div
            className={styles.coverTrack}
            data-cover-track="true"
            onPointerDown={handleTrackPointerDown}
            onPointerMove={handleTrackPointerMove}
            onPointerUp={handleTrackPointerUp}
            onPointerCancel={handleTrackPointerCancel}
          >
            {/* issue #76: the thumb rides thumbTopPct = 100 - positionPct
                  (the derived chokepoint in homeDashboard.ts), so this
                  device's raw 100 (physically open) lands at the TOP */}
            {col.thumbTopPct !== null && (
              <span className={styles.coverThumb} style={{ top: `${col.thumbTopPct}%` }} />
            )}
          </div>
          <span className={styles.coverScale}>
            {[0, 25, 50, 75, 100].map((mark) => (
              <span key={mark} style={{ top: `${mark}%` }}>
                {mark === 0 ? '0% (Auf)' : mark === 100 ? '100% (Zu)' : `${mark}%`}
              </span>
            ))}
          </span>
        </div>
      </div>
    </div>
  )
})
function HomeDashboardViewImpl({
  entities,
  focusedIndex,
  onSceneTap,
  onLightTap,
  onCoverAction,
  onCoverSetPosition,
  onLightHold,
  onCoverHold,
  onSlotTapped,
  onTouchScroll,
}: HomeDashboardViewProps) {
  // the zone view models — issue #48: a zone renders ONLY when at least one
  // real entity is configured for it; with zero entities the builders'
  // placeholder fill would be pure mock content, so the whole zone (row /
  // section) is suppressed. Lights stay unconditional by design (the grid
  // always shows, filling with placeholder tiles). The same suppression must
  // be mirrored in MainMenuView's homeDashboard model (dial stop count +
  // confirm/hold routing), which runs the identical builders.
  const { sceneRow, lightGrid, coverSection } = useMemo(() => {
    const classified = classifyEntities(entities)
    return {
      // zero scenes → no row at all (no buttons, no space)
      sceneRow: classified.scenes.length === 0 ? [] : buildSceneRow(classified.scenes),
      lightGrid: buildLightGrid(classified.lights),
      // zero covers → no section at all (no header, no columns); the spread
      // keeps the CoverSectionModel shape for the (unrendered) fallback
      coverSection:
        classified.covers.length === 0
          ? { ...buildCoverSection(classified.covers), columns: [] }
          : buildCoverSection(classified.covers),
    }
  }, [entities])

  // linear focus chain over the RENDERED zones: scenes → lights → cover
  // columns (suppressed zones have length 0 and drop out, issue #48).
  // Out-of-range indices focus nothing (the chain is as long as the rendered
  // slots, which include placeholders)
  let sceneFocus = -1
  let lightFocus = -1
  let coverFocus = -1
  if (focusedIndex !== undefined && focusedIndex >= 0) {
    if (focusedIndex < sceneRow.length) {
      sceneFocus = focusedIndex
    } else if (focusedIndex < sceneRow.length + lightGrid.length) {
      lightFocus = focusedIndex - sceneRow.length
    } else {
      coverFocus = focusedIndex - sceneRow.length - lightGrid.length
    }
  }

  // ticket 9.6 W2-4: fine dial navigation — per-slot DOM node registry, keyed
  // by the LINEAR focus-chain index (scene i → i; light i → sceneRow.length + i;
  // cover i → sceneRow.length + lightGrid.length + i). Refs attach in the same
  // .map() render paths as the zones below.
  const gridRef = useRef<HTMLDivElement>(null)
  const slotEls = useRef(new Map<number, HTMLElement>())
  // perf (scroll FPS): stable identity — handed to the memoized tile
  // components as their registerSlot prop; a plain function would be
  // re-created every render and defeat their bail-out.
  const setSlotEl = useCallback((index: number, el: HTMLElement | null) => {
    if (el) {
      slotEls.current.set(index, el)
    } else {
      slotEls.current.delete(index)
    }
  }, [])

  // perf (scroll FPS): one-shot geometry cache for the dial ticks below. On
  // mount and on every zone-model change this effect measures each slot's
  // top/height ONCE in content-space coordinates (relative to the scroller's
  // content origin — scroll-invariant, so a later tick only reads
  // grid.scrollTop, which never forces a reflow). The per-tick path used to
  // read clientWidth/clientHeight + two getBoundingClientRect() calls on
  // every dial turn; with the cache warm those force synchronous layout.
  const slotGeomRef = useRef(new Map<number, { top: number; height: number }>())
  const scrollerHeightRef = useRef(0)
  useLayoutEffect(() => {
    const grid = gridRef.current
    if (!grid || grid.clientHeight <= 0) {
      // no geometry yet (jsdom / first paint pending): clear the cache so the
      // focus path below falls back to the read-free legacy branch
      slotGeomRef.current.clear()
      scrollerHeightRef.current = 0
      return
    }
    const gRect = grid.getBoundingClientRect()
    const geom = slotGeomRef.current
    geom.clear()
    for (const [index, el] of slotEls.current) {
      const r = el.getBoundingClientRect()
      // content-space top: the rect is viewport-relative at this instant, so
      // adding the current scrollTop pins it to the scroller's content origin
      geom.set(index, { top: r.top - gRect.top + grid.scrollTop, height: r.height })
    }
    scrollerHeightRef.current = grid.clientHeight
  }, [sceneRow, lightGrid, coverSection])

  // keep the focused slot visible while the dial rotates across the dashboard —
  // issue #45: gridRef now points at .scroller, the dashboard's own vertical
  // scroll port (SettingsList idiom), so containment is checked against the
  // scroller ITSELF instead of the hosting container (the old hidden pane).
  // Same frame as the .focused class commit; instant 'auto' behavior for dial
  // ticks now works bidirectionally on CR69, because the scrolled element is a
  // real overflow:auto port (the hidden content pane stuck scrolling upward).
  // Zero-geometry environments (jsdom / first paint pending) fall back to the
  // native call exactly like the carousel's zero-viewport branch.
  useLayoutEffect(() => {
    if (focusedIndex === undefined) return
    const slot = slotEls.current.get(focusedIndex)
    const grid = gridRef.current
    if (!slot || !grid) return
    // perf (scroll FPS): with the geometry cache warm, containment is a pure
    // scrollTop comparison in content space — no clientWidth/clientHeight
    // reads and no getBoundingClientRect() per dial tick (each of those can
    // force a synchronous reflow mid-frame). The scroller is vertical-only
    // (.scroller overflow-x: hidden, slots span the full width), so the
    // vertical check alone is behavior-identical to the 4-edge legacy one.
    const geom = slotGeomRef.current.get(focusedIndex)
    if (geom !== undefined && scrollerHeightRef.current > 0) {
      const top = grid.scrollTop
      const bottom = top + scrollerHeightRef.current
      if (geom.top < top || geom.top + geom.height > bottom) {
        slot.scrollIntoView({ behavior: 'auto', block: 'nearest', inline: 'center' })
      }
      return
    }
    // legacy path — zero-geometry environments (jsdom / first paint pending)
    // fall back to the native call exactly like the carousel's zero-viewport
    // branch; the cache-measure effect above re-runs once geometry exists.
    const container = grid
    if (container.clientWidth <= 0 || container.clientHeight <= 0) {
      slot.scrollIntoView({ behavior: 'auto', block: 'nearest', inline: 'center' })
      return
    }
    const cRect = container.getBoundingClientRect()
    const sRect = slot.getBoundingClientRect()
    const inside =
      sRect.top >= cRect.top &&
      sRect.bottom <= cRect.bottom &&
      sRect.left >= cRect.left &&
      sRect.right <= cRect.right
    if (!inside) {
      slot.scrollIntoView({ behavior: 'auto', block: 'nearest', inline: 'center' })
    }
  }, [focusedIndex, sceneRow, lightGrid, coverSection])

  // ticket 9.6 W2: placeholder-press feedback — a transient inline pill in
  // the dashboard root (one message at a time, auto-dismiss after ~2 s).
  // Component-local on purpose: no prop from MainMenuView is needed, because
  // the parent's callbacks ignore null entityIds and the toast fires here.
  const [toast, setToast] = useState<string | null>(null)
  const toastTimer = useRef<number | undefined>(undefined)
  const showPlaceholderToast = useCallback((label: string) => {
    setToast(`„${label}" ist noch nicht zugewiesen`)
    if (toastTimer.current !== undefined) window.clearTimeout(toastTimer.current)
    toastTimer.current = window.setTimeout(() => setToast(null), PLACEHOLDER_TOAST_MS)
  }, [])
  useEffect(
    () => () => {
      if (toastTimer.current !== undefined) window.clearTimeout(toastTimer.current)
    },
    [],
  )

  // ticket 9.6 W2-3a: touch hold — the pointer-hold pattern ported from
  // ContentCarousel (CARD_HOLD_MS from @/hooks/useHardwareButtons):
  // pointerdown arms the timer, pointerup/cancel before the deadline leaves it
  // a short press, movement beyond HOLD_SLOP_PX cancels it (a swipe is never a
  // hold). A fired hold sets `held`, which suppresses the browser click that
  // follows the long press for THAT SAME press (every fresh press resets the
  // flag on its pointerdown). The tiles/buttons are inline .map() nodes
  // without their own hooks, so the per-slot state lives in one ref map keyed
  // by slot. Lights hold only when dimmable (placeholders included — they are
  // dimmable by design); both ^/v cover buttons hold their column. When the
  // matching callback prop is absent (or the tile is not dimmable) no pointer
  // handlers attach and W2-2 short-press behavior stays untouched.
  const holdStateRef = useRef<
    Map<
      string,
      { timer: number | undefined; origin: { x: number; y: number } | null; held: boolean }
    >
  >(new Map())

  // an unmount with a timer still armed must not fire the hold later
  useEffect(() => {
    const states = holdStateRef.current
    return () => {
      for (const s of states.values()) {
        if (s.timer !== undefined) window.clearTimeout(s.timer)
      }
    }
  }, [])

  // perf (scroll FPS): the hold machinery is STABLE (empty-dep callbacks over
  // the ref map) so it can be handed to the memoized tile components without
  // breaking their bail-out.
  const getHoldState = useCallback((key: string) => {
    let s = holdStateRef.current.get(key)
    if (!s) {
      s = { timer: undefined, origin: null, held: false }
      holdStateRef.current.set(key, s)
    }
    return s
  }, [])

  const startHold = useCallback(
    (key: string, e: React.PointerEvent, onHold: () => void) => {
      const s = getHoldState(key)
      // a fresh press clears any stale suppression flag and re-arms the timer
      s.held = false
      if (s.timer !== undefined) {
        window.clearTimeout(s.timer)
        s.timer = undefined
      }
      s.origin = { x: e.clientX, y: e.clientY }
      s.timer = window.setTimeout(() => {
        s.timer = undefined
        s.held = true
        onHold()
      }, CARD_HOLD_MS)
    },
    [getHoldState],
  )

  const moveHold = useCallback((key: string, e: React.PointerEvent) => {
    const s = holdStateRef.current.get(key)
    if (!s || s.timer === undefined) return
    const origin = s.origin
    if (
      origin &&
      (Math.abs(e.clientX - origin.x) > HOLD_SLOP_PX ||
        Math.abs(e.clientY - origin.y) > HOLD_SLOP_PX)
    ) {
      window.clearTimeout(s.timer)
      s.timer = undefined
      s.origin = null
    }
  }, [])

  const releaseHold = useCallback((key: string) => {
    const s = holdStateRef.current.get(key)
    if (!s) return
    if (s.timer !== undefined) {
      window.clearTimeout(s.timer)
      s.timer = undefined
    }
    s.origin = null
  }, [])

  // true → this click is the follow-up of a just-fired hold: suppress it
  const isHeldClick = useCallback((key: string): boolean => {
    const s = holdStateRef.current.get(key)
    if (s?.held) {
      s.held = false
      return true
    }
    return false
  }, [])

  // issue #57 T1: touch-scroll → focus-reset tracking. One session per touch
  // (pointerdown on the scroller → pointerup), with TWO independent movement
  // signals feeding TOUCH_SCROLL_SLOP_PX:
  //   (a) pointermove travel — works while the browser hasn't taken over the
  //       pan yet;
  //   (b) scroller scrollTop delta vs the pointerdown position — the ONLY
  //       signal left on CR69 mobile, where an early pointercancel stops
  //       pointermove but the scroll event keeps firing.
  // Exactly ONE onTouchScroll per session (`fired`). pointercancel does NOT end
  // the session deliberately (that is precisely when signal b takes over); an
  // idle-expiry timer kills abandoned sessions after TOUCH_SCROLL_IDLE_MS.
  const touchScrollRef = useRef<{
    originTop: number
    originX: number
    originY: number
    moved: boolean
    fired: boolean
    expireTimer: number | undefined
  } | null>(null)

  // end the current session (pointerup, expiry, or unmount): clear the idle
  // timer and mark it consumed so no later step of that touch can re-fire
  const endTouchScrollSession = useCallback(() => {
    const s = touchScrollRef.current
    if (!s) return
    if (s.expireTimer !== undefined) {
      window.clearTimeout(s.expireTimer)
      s.expireTimer = undefined
    }
    s.moved = false
    s.fired = true
  }, [])

  // an unmount mid-session must not leave the idle timer running
  useEffect(() => () => endTouchScrollSession(), [endTouchScrollSession])

  const handleScrollerPointerDown = (e: React.PointerEvent) => {
    const scroller = gridRef.current
    if (!scroller) return
    endTouchScrollSession() // a fresh press always starts a FRESH session
    touchScrollRef.current = {
      originTop: scroller.scrollTop,
      originX: e.clientX,
      originY: e.clientY,
      moved: false,
      fired: false,
      expireTimer: undefined,
    }
  }

  const handleScrollerPointerMove = (e: React.PointerEvent) => {
    const s = touchScrollRef.current
    if (!s || s.moved) return
    // signal (a): finger travel beyond the slop counts as a scroll attempt
    if (
      Math.abs(e.clientX - s.originX) > TOUCH_SCROLL_SLOP_PX ||
      Math.abs(e.clientY - s.originY) > TOUCH_SCROLL_SLOP_PX
    ) {
      s.moved = true
    }
  }

  const handleScrollerScroll = () => {
    const s = touchScrollRef.current
    const scroller = gridRef.current
    if (!s || s.fired || !scroller) return
    // signal (b): the content itself moved beyond the slop. Only an ACTIVE
    // session qualifies — a dial-driven scrollIntoView has no pointerdown, so
    // it never resets the focus (that is exactly what we want: the dial must
    // keep its focus while it walks the chain).
    if (s.moved || Math.abs(scroller.scrollTop - s.originTop) > TOUCH_SCROLL_SLOP_PX) {
      s.fired = true
      onTouchScroll?.()
    } else {
      return // sub-slop drift (e.g. a tap jitter): stay silent
    }
    // refresh the idle expiry — every scroll step extends the session window,
    // and after TOUCH_SCROLL_IDLE_MS without further steps the session dies
    if (s.expireTimer !== undefined) window.clearTimeout(s.expireTimer)
    s.expireTimer = window.setTimeout(() => endTouchScrollSession(), TOUCH_SCROLL_IDLE_MS)
  }

  const handleScrollerPointerUp = () => {
    endTouchScrollSession()
  }

  // short-press routing: placeholder nodes toast FIRST, then the callback
  // fires for every press (the parent skips null entityIds); real nodes just
  // pass their model through unchanged. issue #57 T1: a SHORT tap also reports
  // the slot's LINEAR chain index via onSlotTapped so the parent can re-root
  // the dial there — the index is computed by the caller (each zone knows its
  // own offset in the chain). issue #62: cover ^/v taps arrive as DIRECTION
  // presses — the toggle-to-stop / reverse decision happens on the PARENT side
  // (coverToggleDirection in useHomeEntities, which can read the live store
  // state); this view only forwards the pressed direction and lights up the
  // active-direction button from the column's stored state below.
  //
  // perf (scroll FPS): the zone handlers are STABLE (empty-dep callbacks over
  // refs) so the memoized tile components bail out on dial ticks; the live
  // models and callback props are read through refs refreshed after every
  // COMMITTED render (layout effect — a render-body write would tear on a
  // discarded concurrent render, react-hooks/refs).
  const modelsRef = useRef({ sceneRow, lightGrid, coverSection })
  const cbRef = useRef({
    onSceneTap,
    onLightTap,
    onCoverAction,
    onCoverSetPosition,
    onLightHold,
    onCoverHold,
    onSlotTapped,
  })
  useLayoutEffect(() => {
    modelsRef.current = { sceneRow, lightGrid, coverSection }
    cbRef.current = {
      onSceneTap,
      onLightTap,
      onCoverAction,
      onCoverSetPosition,
      onLightHold,
      onCoverHold,
      onSlotTapped,
    }
  })

  const handleSceneTapAt = useCallback(
    (chainIndex: number) => {
      const slot = modelsRef.current.sceneRow[chainIndex]
      if (!slot) return
      if (slot.isPlaceholder) showPlaceholderToast(slot.label)
      cbRef.current.onSceneTap?.(slot)
      cbRef.current.onSlotTapped?.(chainIndex)
    },
    [showPlaceholderToast],
  )
  const handleLightTapAt = useCallback(
    (chainIndex: number) => {
      const { sceneRow, lightGrid } = modelsRef.current
      const tile = lightGrid[chainIndex - sceneRow.length]
      if (!tile) return
      if (tile.isPlaceholder) showPlaceholderToast(tile.label)
      cbRef.current.onLightTap?.(tile)
      cbRef.current.onSlotTapped?.(chainIndex)
    },
    [showPlaceholderToast],
  )
  const handleCoverActionAt = useCallback(
    (chainIndex: number, direction: 'up' | 'down') => {
      const { sceneRow, lightGrid, coverSection } = modelsRef.current
      const column = coverSection.columns[chainIndex - sceneRow.length - lightGrid.length]
      if (!column) return
      if (column.isPlaceholder) showPlaceholderToast(column.label)
      cbRef.current.onCoverAction?.(column, direction)
      cbRef.current.onSlotTapped?.(chainIndex)
    },
    [showPlaceholderToast],
  )
  const handleCoverHoldAt = useCallback(
    (chainIndex: number) => {
      const { sceneRow, lightGrid, coverSection } = modelsRef.current
      const column = coverSection.columns[chainIndex - sceneRow.length - lightGrid.length]
      if (!column) return
      if (column.isPlaceholder) showPlaceholderToast(column.label)
      cbRef.current.onCoverHold?.(column)
    },
    [showPlaceholderToast],
  )
  const handleLightHoldAt = useCallback((tile: LightTileModel) => {
    cbRef.current.onLightHold?.(tile)
  }, [])
  const handleCoverSetPositionAt = useCallback((column: CoverColumnModel, position: number) => {
    cbRef.current.onCoverSetPosition?.(column, position)
  }, [])
  const handleSlotTappedAt = useCallback((index: number) => {
    cbRef.current.onSlotTapped?.(index)
  }, [])

  return (
    <div className={styles.root}>
      {/* ticket 9.6 W2: placeholder toast — absolute-positioned pill above the
          zones, a SIBLING of the scroller (pinned to .root), so showing/hiding
          it never reflows or scrolls with the content */}
      {toast !== null && (
        <div className={styles.toast} role="status" aria-live="polite">
          {toast}
        </div>
      )}
      {/* issue #45: .scroller — the dashboard's own vertical scroll port.
          Wraps ONLY the three zones below; the toast stays pinned outside it */}
      {/* issue #57 T1: pointer+scroll tracking on the scroller itself — a real
          finger scroll (beyond slop, one of the two signals above) resets the
          dial focus via onTouchScroll; a tap and a dial scroll never do */}
      <div
        className={styles.scroller}
        data-home-scroller="true"
        ref={gridRef}
        onPointerDown={handleScrollerPointerDown}
        onPointerMove={handleScrollerPointerMove}
        onPointerUp={handleScrollerPointerUp}
        onScroll={handleScrollerScroll}
      >
        {/* Z1 — scene row (issue #48: rendered only when real scenes exist) */}
        {sceneRow.length > 0 && (
          <div className={styles.sceneRow}>
            {sceneRow.map((slot, i) => (
              <SceneSlotView
                key={slot.entityId ?? `scene-placeholder-${i}`}
                slot={slot}
                chainIndex={i}
                isFocused={i === sceneFocus}
                onTap={handleSceneTapAt}
                registerSlot={setSlotEl}
              />
            ))}
          </div>
        )}

        {/* Z2 — light grid (2-column CSS grid, flat slot list from Task A) */}
        <div className={styles.lightGrid}>
          {lightGrid.map((tile, i) => (
            <LightTileView
              key={tile.entityId ?? `light-placeholder-${i}`}
              tile={tile}
              index={i}
              chainIndex={sceneRow.length + i}
              isFocused={i === lightFocus}
              onTap={handleLightTapAt}
              onHold={handleLightHoldAt}
              startHold={startHold}
              moveHold={moveHold}
              releaseHold={releaseHold}
              isHeldClick={isHeldClick}
              registerSlot={setSlotEl}
            />
          ))}
        </div>

        {/* Z3 — cover section (issue #48: rendered only when real covers exist) */}
        {coverSection.columns.length > 0 && (
          <section
            className={`${styles.coverSection}${coverSection.isPlaceholder ? ` ${styles.placeholder}` : ''}`}
            // section-level marker: the zero-cover case (isPlaceholder true) is
            // never rendered anymore (issue #48) — kept for model parity
            data-dashboard-placeholder={coverSection.isPlaceholder ? 'true' : undefined}
          >
            <div className={styles.coverHeader}>
              <span className={styles.coverTitle}>{coverSection.title}</span>
              <span className={styles.coverSubtitle}>{coverSection.subtitle}</span>
            </div>
            <div className={styles.coverColumns}>
              {coverSection.columns.map((col, i) => (
                <CoverColumnView
                  key={col.entityId ?? `cover-placeholder-${i}`}
                  col={col}
                  index={i}
                  chainIndex={sceneRow.length + lightGrid.length + i}
                  isFocused={i === coverFocus}
                  onAction={handleCoverActionAt}
                  onHold={handleCoverHoldAt}
                  onSetPosition={handleCoverSetPositionAt}
                  onTapped={handleSlotTappedAt}
                  showToast={showPlaceholderToast}
                  startHold={startHold}
                  moveHold={moveHold}
                  releaseHold={releaseHold}
                  isHeldClick={isHeldClick}
                  registerSlot={setSlotEl}
                />
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  )
}

// perf (scroll FPS): memo — MainMenuView feeds this component tick-stable
// props (frozen entities list, primitive focusedIndex, useCallback'd
// callbacks), so dial ticks in the sidebar pane never re-render the whole
// grid; the geometry cache inside then makes the tick path read-free too.
export const HomeDashboardView = memo(HomeDashboardViewImpl)
