import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlbumArt } from '@/components/AlbumArt'
import { AuthScreen } from '@/components/AuthScreen'
import { BootSplash } from '@/components/BootSplash'
import { ConnectionChooser, TetheringWizard } from '@/components/ConnectionChooser'
import { Controls } from '@/components/Controls'
import { HomeMenuView } from '@/components/HomeMenuView'
import { IdleScreen } from '@/components/IdleScreen'
import { LibraryView } from '@/components/LibraryView'
import { Lyrics } from '@/components/Lyrics'
import { MainMenuView } from '@/components/MainMenuView'
import { NeedsNetwork } from '@/components/NeedsNetwork'
import { NoLyricsView } from '@/components/NoLyricsView'
import { NothingPlayingScreen } from '@/components/NothingPlayingScreen'
import { ReportDialog } from '@/components/ReportDialog'
import { PcConnect } from '@/components/PcConnect'
import { PlaylistsView } from '@/components/PlaylistsView'
import { ProgressBar } from '@/components/ProgressBar'
import { ReconnectBanner, type ReconnectReason } from '@/components/ReconnectBanner'
import { ReconnectingScreen } from '@/components/ReconnectingScreen'
import { Screensaver } from '@/components/Screensaver'
import { TrackInfo } from '@/components/TrackInfo'
import { HALightControlModal } from '@/components/MainMenuView/HALightControlModal'
import { HomeEntityPickerModal } from '@/components/MainMenuView/HomeEntityPickerModal'
import { DefaultDeviceModal } from '@/components/SettingsSheet/DefaultDeviceModal'
import { TransferPromptModal } from '@/components/SettingsSheet/TransferPromptModal'
import { HaSettingsModal } from '@/components/SettingsSheet/HaSettingsModal'
import { MaSettingsModal } from '@/components/SettingsSheet/MaSettingsModal'
import {
  PiKeyboardOverlay,
  type PiKeyboardField,
} from '@/components/SettingsSheet/PiKeyboardOverlay'
import { PiServerModal } from '@/components/SettingsSheet/PiServerModal'
import { DebugScreen } from '@/components/DebugScreen'
import { resolveRoute } from '@/app/routes'
import { useDevScreen } from '@/dev/devContext'
import { makeMockStatus } from '@/dev/mockStatus'
import { useAuth } from '@/hooks/useAuth'
import { useConnectDevices, useMaDevices } from '@/hooks/useConnectDevices'
import { useConnectivity } from '@/hooks/useConnectivity'
import { useControls } from '@/hooks/useControls'
import { useDelayedFlag } from '@/hooks/useDelayedFlag'
import { useDiscoverableWhilePairing } from '@/hooks/useDiscoverableWhilePairing'
import { useDeviceSwitch } from '@/hooks/useDeviceSwitch'
import { useDefaultDevicePrompt } from '@/hooks/useDefaultDevicePrompt'
import { useHardwareButtons } from '@/hooks/useHardwareButtons'
import { useIdleScreensaver } from '@/hooks/useIdleScreensaver'
import { useLastArtUrl } from '@/hooks/useLastArtUrl'
import { useLyrics } from '@/hooks/useLyrics'
import { useNotify } from '@/notify/notifyContext'
import { useObserver } from '@/hooks/useObserver'
import { useOfflineScreen } from '@/hooks/useOfflineScreen'
import { useOverlays, type OverlayId } from '@/hooks/useOverlays'
import { OverlayContext, useOverlayState } from '@/overlays/overlayContext'
import { OverlayHost } from '@/overlays/OverlayHost'
import { AuthPage } from '@/pages/Auth/AuthPage'
import { BootPage } from '@/pages/Boot/BootPage'
import { OfflinePage } from '@/pages/Offline/OfflinePage'
import { usePlayerControls } from '@/hooks/usePlayerControls'
import { usePrefetch } from '@/hooks/usePrefetch'
import { resolveDropReason, useHeldStatus } from '@/hooks/useReconnect'
import { useSavedTrack } from '@/hooks/useSavedTrack'
import { useSwipeGestures } from '@/hooks/useSwipeGestures'
import { useUtcOffset } from '@/hooks/useUtcOffset'
import { useNavigation } from '@/navigation/context'
import { resumeLastDevice, selectMaPlayer } from '@/api/client'
import type { MaDevice, ObserverStatusActive, PlayOffset } from '@/api/types'
import { getSettings, initSettings, updateSettings, useSettings } from '@/settings'
import { artSizeFor, heroArtSizeFor, registerUiScaleTarget, usePlayerViewport } from '@/uiScale'
import styles from './App.module.scss'

/**
 * Owns the overlay stack so every screen below can reach it, and nothing else.
 * The dev-screen override lives here because it is what `useOverlays` needs to
 * treat a forced menu as open.
 */
export default function App() {
  const { forced, setForced } = useDevScreen()

  // a forced screen shows its overlay without touching the real state
  const forcedOpen = useMemo(
    () => ({
      outputs: forced === 'outputs' || undefined,
      powerMenu: forced === 'power-menu' || undefined,
      btMenu: forced === 'bluetooth-menu' || undefined,
      settings: forced === 'settings' || undefined,
    }),
    [forced],
  )
  // closing a forced menu has to drop the override too, or it springs back
  const onOverlayClosed = useCallback(
    (id: OverlayId) => {
      if (
        (id === 'outputs' && forced === 'outputs') ||
        (id === 'powerMenu' && forced === 'power-menu')
      ) {
        setForced('playing-lyrics')
      }
    },
    [forced, setForced],
  )
  const overlays = useOverlays({ forcedOpen, onClosed: onOverlayClosed })

  return (
    <OverlayContext.Provider value={overlays}>
      <AppContent />
    </OverlayContext.Provider>
  )
}

function AppContent() {
  const auth = useAuth()
  const { status: realStatus, loading, connected, setupProgress } = useObserver()
  const notify = useNotify()
  const { forced, setForced } = useDevScreen()
  const overlays = useOverlayState()
  // `overlays` itself is a new object on every open and close; these three are
  // not, so anything that ends up in a dep array is built from them
  const { open: openOverlay, close: closeOverlay, openScreensaver } = overlays

  const { play, pause, next, prev, seek, playContext, setVolume, setShuffle, setRepeat } =
    useControls()
  const handleSeek = useCallback(
    (positionMs: number) => {
      void seek(positionMs).catch(() => notify('Seek failed', { variant: 'error' }))
    },
    [notify, seek],
  )
  usePrefetch(realStatus)
  const {
    online,
    carriers,
    pairing: realPairing,
    trouble: btTrouble,
    setDiscoverable,
    hasKnownDevice,
    btConnectedDevice,
    topKnownDeviceName,
    wasOnline,
  } = useConnectivity()
  const connectDevices = useConnectDevices()

  const closeOutputs = useCallback(() => overlays.close('outputs'), [overlays])
  const onPickDevice = useDeviceSwitch({
    status: realStatus,
    notify,
    onPicked: closeOutputs,
  })
  // issue #134: Music Assistant player selection from the idle picker — the
  // same feedback style as the Connect switch (info on start; warn log +
  // error toast on failure). The daemon answers 400 for an unknown player or
  // unconfigured MA; nothing credential-shaped may leak into that error.
  const onPickMaDevice = useCallback(
    (device: MaDevice) => {
      notify(`Switching to ${device.name}...`, { variant: 'info' })
      void selectMaPlayer(device.id)
        .then(() => {
          // issue #138: advance the UI like the Connect switch does - close
          // the outputs modal after a successful select (a no-op when picked
          // from the idle screens, which open no overlay). With the daemon's
          // transfer semantics playback moves to the picked player and the
          // observer flips the app into Now Playing.
          closeOutputs()
        })
        .catch((err) => {
          console.warn('ma player select failed', err)
          notify(`Couldn't switch to ${device.name}`, { variant: 'error' })
        })
    },
    [notify, closeOutputs],
  )
  const settings = useSettings()
  // issue #134: the "Ausgabegeräte" modal follows the selected playback source;
  // fetch the MA players only while the MA source is active
  const maDevices = useMaDevices(settings.playbackSource === 'ma')
  // issue #48: the Standard-Gerät is source-scoped — each playback source keeps
  // its own default device (Connect: settings.defaultDeviceId, MA:
  // settings.maDefaultDeviceId). Only the active source's value feeds the
  // issue #79 prompt below and the picker stars; the other stays stored.
  const isMa = settings.playbackSource === 'ma'
  const currentDefaultId = isMa ? settings.maDefaultDeviceId : settings.defaultDeviceId
  // issue #79: the default-device switch prompt. Every playback interaction
  // (player controls, hardware play/pause + presets, menu track selection) is
  // wrapped through wrapWithDefaultDevicePrompt: when a default device is set
  // and the active device differs, the interaction is deferred behind the
  // confirm popup instead of running immediately. A decline suppresses the
  // popup for 10 minutes (see useDefaultDevicePrompt). issue #48 extended it
  // to MA mode — source-aware default id + selectMaPlayer on accept.
  const {
    wrapAction: wrapWithDefaultDevicePrompt,
    prompt: defaultDevicePrompt,
    accept: acceptDefaultDeviceTransfer,
    decline: declineDefaultDeviceTransfer,
    cancel: cancelDefaultDeviceTransfer,
  } = useDefaultDevicePrompt({
    status: realStatus,
    connectDevices,
    notify,
    playbackSource: settings.playbackSource,
    maDevices,
  })
  const showLyricsReal = settings.showLyrics
  const artSize = artSizeFor(settings.uiScalePct)
  const heroArtSize = heroArtSizeFor(settings.uiScalePct)
  // bug38: the display size zooms only the now-playing screen — the logical viewport +
  // zoom the player wrapper below renders (and registers as the scale target)
  const playerViewport = usePlayerViewport()
  const stageRef = useRef<HTMLDivElement | null>(null)

  // fork app-level panels for the library / main menu (rendered by globalOverlays)
  const [defaultDeviceModalOpen, setDefaultDeviceModalOpen] = useState(false)
  // epic10 task 4: the Raspberry Pi provisioning/connection view
  const [piServerModalOpen, setPiServerModalOpen] = useState(false)
  // ticket 9.4: the Home Assistant connection settings view (its on-screen
  // keyboard is rendered inside the modal's own backdrop — no App-level
  // keyboard state)
  const [haSettingsOpen, setHaSettingsOpen] = useState(false)
  // issue #134: the playback-source (Music Assistant) settings view — same
  // App-level overlay pattern as the HA settings view above
  const [maSettingsOpen, setMaSettingsOpen] = useState(false)
  // ticket10-2: the on-screen keyboard for the Pi credential fields (null = closed)
  const [piKeyboardField, setPiKeyboardField] = useState<PiKeyboardField | null>(null)
  // bug46: the dimmable HA light control popup (entity + label while open)
  const [lightControl, setLightControl] = useState<{ entityId: string; label: string } | null>(null)
  // ticket 9.3: the home carousel entity picker overlay
  const [entityPickerOpen, setEntityPickerOpen] = useState(false)
  // navigation stack for library menu system
  const navigation = useNavigation()
  // library navigation mode (fork route /settings/library): replaces
  // idle/playing until the user exits it or presses back again
  const [showingLibrary, setShowingLibrary] = useState(false)

  const toggleLyrics = useCallback(() => {
    updateSettings({ showLyrics: !getSettings().showLyrics })
  }, [])

  // get settings from the daemon
  useEffect(() => {
    void initSettings()
  }, [])

  // Cold-boot rescue: fall through from BootSplash to NeedsNetwork after
  // BOOT_STUCK_MS without an online signal, so the user gets actionable
  // instructions instead of staring at a splash forever.
  const BOOT_STUCK_MS = 12000
  const bootStuck = useDelayedFlag(true, BOOT_STUCK_MS)

  // if something goes wrong change the text to try restarting
  // TODO: maybe not needed at this point since some further changes while developing the bluetooth flow showed this was not an issue as i thought
  const LOAD_STUCK_MS = 30000
  const loadStuck = useDelayedFlag(true, LOAD_STUCK_MS)

  const mockStatus = useMemo<ObserverStatusActive>(() => makeMockStatus(), [])

  const status =
    forced === 'playing-lyrics' ||
    forced === 'playing-no-lyrics' ||
    forced === 'pairing' ||
    forced === 'outputs' ||
    forced === 'power-menu' ||
    forced === 'bluetooth-menu' ||
    forced === 'reconnect-banner' ||
    forced === 'settings' ||
    forced === 'library' ||
    forced === 'playlists' ||
    forced === 'home' ||
    forced === 'mainmenu'
      ? mockStatus
      : realStatus
  // issue #48: the observed MA player id for the default-device modal's active
  // row (null outside MA mode or while nothing is observed)
  const maActiveId = isMa && status != null && status.active === true ? status.device_id : null

  const SPOTIFY_STUCK_MS = 60000
  const playerStartingUp = status != null && !status.active && status.message === 'starting up'
  const splashOnlineStuck = playerStartingUp && online === true && !auth.url
  const spotifyStuck = useDelayedFlag(splashOnlineStuck, SPOTIFY_STUCK_MS)

  // hold the last now-playing through any small drops in network
  const heldStatus = useHeldStatus(realStatus)

  // small drops while the phone is still reachable
  const dropReason = resolveDropReason({
    suppressed: !!forced,
    held: heldStatus,
    status: realStatus,
    online,
    connected,
  })
  const reconnecting = dropReason !== null

  const offline = useOfflineScreen({
    suppressed: !!forced,
    online,
    carriers,
    btConnectedDevice,
    hasKnownDevice,
    wasOnline,
    heldStatus,
    bootStuck,
    reconnecting,
  })
  const offlineScreen = offline.screen

  // seek relative to the live position
  const seekRelative = useCallback(
    (deltaMs: number) => {
      if (!status?.active) return
      const base = status.is_paused
        ? status.position
        : status.position + (Date.now() - status.received_at)
      const target = Math.min(status.duration, Math.max(0, base + deltaMs))
      void seek(target).catch(() => notify('Seek failed', { variant: 'error' }))
    },
    [status, seek, notify],
  )

  const showLyrics = forced === 'playing-no-lyrics' ? false : showLyricsReal
  // live status when active otherwise the last playing — hoisted above every early
  // return so hook order stays stable across screens (useLyrics below is a hook)
  const playerStatus = status && status.active ? status : reconnecting ? heldStatus : null
  // bug52: the split-view vs. standard-layout decision needs the real lyrics state,
  // so the fetch is hoisted from the Lyrics component into its layout owner (App).
  // The Lyrics component renders this state and only fetches on its own when none is
  // passed (single source of truth, no double fetch per track)
  const lyricsState = useLyrics({
    trackId: playerStatus?.track_id || null,
    trackName: playerStatus?.track_name ?? '',
    artist: playerStatus?.track_artist ?? '',
    album: playerStatus?.track_album,
    durationMs: playerStatus?.duration,
    episode: playerStatus ? playerStatus.track_uri.startsWith('spotify:episode:') : false,
    enabled: showLyrics,
    karaoke: settings.karaokeLyrics,
  })
  // bug52: the split lyrics layout only renders when lyrics actually exist. A track
  // without lyrics (404, empty result, fetch error) — or while the fetch is still in
  // flight — falls back to the standard full-width layout, exactly like the layout
  // "Show lyrics" OFF renders
  const hasLyrics =
    lyricsState.error === null && lyricsState.lyrics !== null && lyricsState.lyrics.lines.length > 0
  const renderLyricsLayout = showLyrics && hasLyrics && !lyricsState.loading
  const pairing =
    forced === 'pairing' ? { address: 'AB:CD:EF:01:23:45', passkey: '123456' } : realPairing

  // an overlay owns the screen, or something that is not an overlay does
  const overlayBusy = overlays.busy || !!forced || auth.required || reconnecting || !!pairing

  const openScreensaverAuto = useCallback(() => openScreensaver('auto'), [openScreensaver])
  const closeScreensaver = useCallback(() => closeOverlay('screensaver'), [closeOverlay])

  useIdleScreensaver({
    open: overlays.isOpen('screensaver'),
    openedBy: overlays.screensaverBy,
    busy: overlayBusy,
    consentOpen: false, // fork: no consent overlay (excluded)
    updateCardOpen: false, // fork: no update card (excluded)
    // ticket10-7 G15: the USB-tethering onboarding wizard is a guided flow —
    // the saver must not cover it (any input would wake it, losing the flow's
    // place in the UI). The chooser and the reconnecting screens keep the
    // pre-Epic-10 behavior: the saver covers them, any input wakes it.
    onboarding: offlineScreen === 'tethering-onboarding',
    loading,
    status: realStatus,
    onOpen: openScreensaverAuto,
    onClose: closeScreensaver,
  })

  // discoverable while the Bluetooth pairing screen is up
  const pairingScreenShown = forced === 'needs-network' || offlineScreen === 'bluetooth'
  useDiscoverableWhilePairing({
    pairingScreenShown,
    btMenuOpen: overlays.isOpen('btMenu'),
    setDiscoverable,
  })

  const closePowerMenu = useCallback(() => overlays.close('powerMenu'), [overlays])

  const onOpenScreensaver = useCallback(() => {
    closePowerMenu()
    overlays.openScreensaver('manual')
  }, [closePowerMenu, overlays])

  // remembered across boots: the screensaver needs both on a cold start
  const lastArtUrl = useLastArtUrl(realStatus)
  const utcOffsetMin = useUtcOffset(realStatus)

  // issue #56: the play request settles the returned promise only on the
  // daemon's answer, so the menu can defer its pane switch until success.
  // issue #79: when a default-device switch is pending the request is deferred
  // behind the prompt; the promise then settles once the user answers (a
  // cancel leaves it pending — no request was sent, so there is nothing to
  // settle on and the menu pane stays where it was).
  const onPlayFromMenu = useCallback(
    (uri: string, offset?: PlayOffset): Promise<void> => {
      const done = new Promise<void>((resolve, reject) => {
        wrapWithDefaultDevicePrompt(() => {
          playContext(uri, offset).then(
            () => resolve(),
            (error: unknown) => {
              notify("Couldn't start playback", { variant: 'error' })
              reject(error)
            },
          )
        })
      })
      return done
    },
    [playContext, notify, wrapWithDefaultDevicePrompt],
  )

  const statusActive = status?.active === true

  // hardware back button
  const goBack = useCallback(() => {
    if (overlays.goBack()) return
    if (defaultDeviceModalOpen) {
      setDefaultDeviceModalOpen(false)
      return
    }
    // issue #79: the default-device prompt above anything else is dismissed
    // (the deferred interaction is NOT run — a close is not a decline)
    if (defaultDevicePrompt != null) {
      cancelDefaultDeviceTransfer()
      return
    }
    // ticket10-2: the open keyboard is closed FIRST (its own ListFocusContext entry
    // normally already consumes the press; App-level fallback), a second back then
    // closes the Pi menu
    if (piKeyboardField) {
      setPiKeyboardField(null)
      return
    }
    // ticket10-6C: tethering wizard — after its keyboard closed, back returns to the chooser
    if (
      forced === 'tethering-onboarding' ||
      (!forced && offline.method === 'tethering-onboarding')
    ) {
      if (forced === 'tethering-onboarding') setForced('connection-chooser')
      else offline.setMethod('chooser')
      setPiKeyboardField(null)
      return
    }
    if (piServerModalOpen) {
      setPiServerModalOpen(false)
      return
    }
    // ticket 9.4: HA settings modal (App-level fallback)
    if (haSettingsOpen) {
      setHaSettingsOpen(false)
      return
    }
    // issue #134: MA settings modal (App-level fallback)
    if (maSettingsOpen) {
      setMaSettingsOpen(false)
      return
    }
    // library navigation: back from playing → open library
    if (statusActive && !showingLibrary) {
      setShowingLibrary(true)
      navigation.resetStack()
      const targetRoute = navigation.goBackFromPlaying() ?? 'library'
      navigation.setCurrentRoute(targetRoute)
      return
    }
    // library navigation: within library, pop stack or return to playing
    if (showingLibrary) {
      const popped = navigation.popRoute()
      if (popped == null) {
        setShowingLibrary(false)
        return
      }
      return
    }
    // issue #104: in TRUE idle, back opens the Home menu — and the menu's
    // own sidebar back (useMainMenuFocus → onExit = setShowingLibrary(false))
    // brings the user straight back to the Idle Screen, so the two toggle
    // each other seamlessly. The guard RECOMPUTES the route exactly like the
    // render does, so this fires only when the idle screen is what is
    // actually on display — never during booting/auth/offline/spinner states
    // (where `!statusActive` holds too), and never over a forced dev screen.
    if (!forced && !showingLibrary) {
      const route = resolveRoute({
        offlineScreen,
        auth,
        status,
        setupProgress,
        loading,
        online,
        reconnecting,
        playerStartingUp,
        spotifyStuck,
        splashOnlineStuck,
        loadStuck,
        showingLibrary,
      })
      if (route.kind === 'idle') {
        setShowingLibrary(true)
        navigation.resetStack()
        navigation.setCurrentRoute('home')
        return
      }
    }
    if (offline.active && offline.method !== 'chooser') {
      offline.setMethod('chooser')
      return
    }
    // back out of the chooser the reconnecting screen pushed us into
    if (offline.active && offline.setupOverride) {
      offline.setSetupOverride(false)
      return
    }
    // nothing to go back to
  }, [
    overlays,
    offline,
    defaultDeviceModalOpen,
    defaultDevicePrompt,
    piKeyboardField,
    forced,
    setForced,
    piServerModalOpen,
    haSettingsOpen,
    maSettingsOpen,
    statusActive,
    navigation,
    showingLibrary,
    // issue #104's route recomputation inputs
    offlineScreen,
    auth,
    status,
    setupProgress,
    loading,
    online,
    reconnecting,
    playerStartingUp,
    spotifyStuck,
    splashOnlineStuck,
    loadStuck,
    cancelDefaultDeviceTransfer,
  ])

  const controls = usePlayerControls({
    status: status && status.active ? status : null,
    play,
    pause,
    next,
    prev,
    seek,
    setShuffle,
    setRepeat,
    onCommandError: (message) => notify(message, { variant: 'error' }),
    wrapActionWithTransfer: wrapWithDefaultDevicePrompt,
  })

  const savableStatus = status && status.active ? status : reconnecting ? heldStatus : null
  const savableUri =
    savableStatus && !savableStatus.track_uri.startsWith('spotify:episode:')
      ? savableStatus.track_uri
      : null
  const liked = useSavedTrack(savableUri, (message) => notify(message, { variant: 'error' }))

  const onPlayPauseActive = controls.onPlayPause
  const resumeLast = useCallback(() => {
    void resumeLastDevice().catch(() => {
      notify('Nothing to resume. Start playback on a device', { variant: 'info' })
    })
  }, [notify])
  const onHardwarePlayPause = useCallback(() => {
    if (statusActive) onPlayPauseActive()
    else resumeLast()
  }, [statusActive, onPlayPauseActive, resumeLast])

  const openDebug = useCallback(() => openOverlay('debug'), [openOverlay])

  const hardware = useHardwareButtons({
    status: status && status.active ? status : null,
    onPlayPause: onHardwarePlayPause,
    setVolume,
    playContext,
    onBack: goBack,
    onTogglePowerMenu: () => {
      if (overlays.isOpen('screensaver')) {
        overlays.close('screensaver')
        return
      }
      overlays.toggle('powerMenu')
    },
    onScreensaver: onOpenScreensaver,
    onOpenDebug: openDebug,
    notify,
    wrapActionWithTransfer: wrapWithDefaultDevicePrompt,
  })

  // touch gestures
  const swipeEnabled =
    status?.active === true &&
    !overlays.isOpen('outputs') &&
    !overlays.isOpen('powerMenu') &&
    !overlays.isOpen('btMenu') &&
    !overlays.isOpen('settings') &&
    !pairing
  useSwipeGestures(stageRef, {
    onNext: controls.onNext,
    onPrev: controls.onPrevTrack,
    onToggleView: toggleLyrics,
    enabled: swipeEnabled,
  })

  // ambient background art — the last known track art (the live status while
  // playing, otherwise the held / last-seen cover); shared by the screensaver
  // overlay and the idle dashboard's blurred background (issue #99)
  const ambientArt =
    (status?.active === true ? status.track_image : '') || heldStatus?.track_image || lastArtUrl
  // ambient screensaver background (only while it is open/forced — the
  // Screensaver's fade-in then runs from this value)
  const screensaverArt =
    overlays.isOpen('screensaver') || forced === 'screensaver' ? ambientArt : null

  const globalOverlays = (
    <>
      <OverlayHost
        volumeOverlay={hardware.volumeOverlay}
        phoneVolume={status !== null && status.active === true && status.volume_disabled === true}
        online={online}
        connectDevices={connectDevices}
        onPickDevice={onPickDevice}
        // issue #134: the modal follows the selected playback source — MA mode
        // lists the Music Assistant players (row tap = select that player)
        source={settings.playbackSource}
        maDevices={maDevices}
        onSelectMaDevice={onPickMaDevice}
        defaultDeviceId={currentDefaultId}
        onSetDefault={(deviceId) =>
          updateSettings(isMa ? { maDefaultDeviceId: deviceId } : { defaultDeviceId: deviceId })
        }
        pairing={pairing}
        screensaverArt={screensaverArt}
        utcOffsetMin={utcOffsetMin}
      />
      {defaultDeviceModalOpen ? (
        <DefaultDeviceModal
          devices={connectDevices}
          // issue #48: the modal is source-aware — MA mode lists the MA players,
          // marks the observed one active, and persists via maDefaultDeviceId
          source={settings.playbackSource}
          maDevices={maDevices}
          activeId={maActiveId}
          currentDefaultId={currentDefaultId}
          isActiveDevice={status?.active === true}
          onTransfer={() => {
            if (isMa) {
              // getSettings() fresh — the select that triggered this may have
              // just written a new maDefaultDeviceId in the same event
              const id = getSettings().maDefaultDeviceId
              const target = id != null ? (maDevices.find((d) => d.id === id) ?? null) : null
              if (target != null) void onPickMaDevice(target)
              return Promise.resolve()
            }
            const target = connectDevices.find((d) => d.is_active) || connectDevices[0]
            if (target) onPickDevice(target)
            return Promise.resolve()
          }}
          onChange={(deviceId) =>
            updateSettings(isMa ? { maDefaultDeviceId: deviceId } : { defaultDeviceId: deviceId })
          }
          onClose={() => setDefaultDeviceModalOpen(false)}
        />
      ) : null}
      {defaultDevicePrompt != null ? (
        <TransferPromptModal
          deviceName={defaultDevicePrompt.deviceName}
          onAccept={acceptDefaultDeviceTransfer}
          onDecline={declineDefaultDeviceTransfer}
          onCancel={cancelDefaultDeviceTransfer}
        />
      ) : null}
      {piServerModalOpen ? (
        <PiServerModal
          onClose={() => {
            setPiServerModalOpen(false)
            setPiKeyboardField(null)
          }}
          onOpenKeyboard={(field) => setPiKeyboardField(field)}
        />
      ) : null}
      {haSettingsOpen ? <HaSettingsModal onClose={() => setHaSettingsOpen(false)} /> : null}
      {maSettingsOpen ? <MaSettingsModal onClose={() => setMaSettingsOpen(false)} /> : null}
      {piKeyboardField ? (
        <PiKeyboardOverlay field={piKeyboardField} onClose={() => setPiKeyboardField(null)} />
      ) : null}
      {lightControl ? (
        <HALightControlModal
          entityId={lightControl.entityId}
          label={lightControl.label}
          onClose={() => setLightControl(null)}
        />
      ) : null}
      {entityPickerOpen ? (
        <HomeEntityPickerModal onClose={() => setEntityPickerOpen(false)} />
      ) : null}
    </>
  )

  if (forced === 'connection-chooser') {
    return (
      <div className={styles.app}>
        <ConnectionChooser
          onPickPc={() => setForced('pc-connect')}
          onPickBluetooth={() => setForced('needs-network')}
          onPickUsbTethering={() => setForced('tethering-onboarding')}
        />
        {globalOverlays}
      </div>
    )
  }
  if (forced === 'pc-connect') {
    return (
      <div className={styles.app}>
        <PcConnect />
        {globalOverlays}
      </div>
    )
  }
  if (forced === 'tethering-onboarding') {
    return (
      <div className={styles.app}>
        <TetheringWizard
          onBack={() => setForced('connection-chooser')}
          onOpenKeyboard={(field) => setPiKeyboardField(field)}
          keyboardField={piKeyboardField}
        />
        {globalOverlays}
      </div>
    )
  }
  if (forced === 'needs-network') {
    return (
      <div className={styles.app}>
        <NeedsNetwork />
        {globalOverlays}
      </div>
    )
  }
  if (forced === 'starting') {
    return (
      <div className={styles.app}>
        <BootSplash caption="starting up" />
        {globalOverlays}
      </div>
    )
  }
  if (forced === 'setting-up') {
    return (
      <div className={styles.app}>
        <BootSplash caption="setting things up" progress={47} />
        {globalOverlays}
      </div>
    )
  }
  if (forced === 'boot-splash') {
    return (
      <div className={styles.app}>
        <BootSplash />
        {globalOverlays}
      </div>
    )
  }
  if (forced === 'screensaver') {
    return (
      <div className={styles.app}>
        <Screensaver
          artUrl={mockStatus.track_image}
          utcOffsetMin={utcOffsetMin}
          onClose={() => setForced(null)}
        />
      </div>
    )
  }
  if (forced === 'debug') {
    return (
      <div className={styles.app}>
        <DebugScreen open onClose={() => setForced(null)} onReport={overlays.openReport} />
        {overlays.reportId ? (
          <ReportDialog id={overlays.reportId} onDismiss={() => overlays.close('report')} />
        ) : null}
      </div>
    )
  }
  if (forced === 'auth') {
    return (
      <>
        <AuthScreen url="https://accounts.spotify.com/authorize?response_type=code&client_id=dev-mock&redirect_uri=https%3A%2F%2Fexample.com%2Fcb&scope=user-read-private" />
        {globalOverlays}
      </>
    )
  }
  if (forced === 'library') {
    return (
      <div className={styles.app}>
        <LibraryView
          onNavigate={(route) => {
            if (route === 'playlist') {
              setForced('playlists')
            }
          }}
        />
        {globalOverlays}
      </div>
    )
  }
  if (forced === 'playlists') {
    return (
      <div className={styles.app}>
        <PlaylistsView
          onNavigate={() => {}}
          onPlay={(uri) => {
            setForced(null)
            void playContext(uri).catch(() => {})
          }}
        />
        {globalOverlays}
      </div>
    )
  }
  if (forced === 'home') {
    return (
      <div className={styles.app}>
        {/* ticket 9.5: no picker opener here — the picker is in Einstellungen → Home */}
        <HomeMenuView />
        {globalOverlays}
      </div>
    )
  }
  if (forced === 'mainmenu') {
    return (
      <div className={styles.app}>
        <MainMenuView
          // bug46: the dev screen also gets the light control popup
          onOpenLightControl={(entityId, label) => setLightControl({ entityId, label })}
          // ticket 9.5: the dev screen also gets the entity picker (Einstellungen → Home)
          onOpenEntityPicker={() => setEntityPickerOpen(true)}
          // epic10 task 4: the dev screen also gets the Pi settings view
          onOpenPiServer={() => setPiServerModalOpen(true)}
          // ticket 9.4: the dev screen also gets the HA settings view
          onOpenHaSettings={() => setHaSettingsOpen(true)}
          // issue #134: the dev screen also gets the playback-source (MA) settings view
          onOpenMaSettings={() => setMaSettingsOpen(true)}
        />
        {globalOverlays}
      </div>
    )
  }
  if (forced === 'idle') {
    return (
      <div className={styles.app}>
        {/* issue #100: OFF bypasses the idle dashboard and shows the plain
            "Nothing playing" screen (the pre-#95 default) */}
        {settings.idleScreenEnabled ? (
          <IdleScreen
            connected={connected}
            devices={connectDevices}
            onSelectDevice={onPickDevice}
            defaultDeviceId={settings.defaultDeviceId}
            // issue #134: the picker zone follows the selected playback source
            source={settings.playbackSource}
            onSelectMaDevice={onPickMaDevice}
            // issue #99: blurred last-known-track background
            artUrl={ambientArt || null}
          />
        ) : (
          <NothingPlayingScreen
            connected={connected}
            devices={connectDevices}
            onSelectDevice={onPickDevice}
            defaultDeviceId={settings.defaultDeviceId}
            // issue #134: the picker zone follows the selected playback source
            source={settings.playbackSource}
            onSelectMaDevice={onPickMaDevice}
          />
        )}
        {globalOverlays}
      </div>
    )
  }
  if (forced === 'reconnecting') {
    return (
      <div className={styles.app}>
        <ReconnectingScreen
          deviceName="Kaz’s S24"
          carriers={{ usb: false, bt: false }}
          onSetUpOther={() => {}}
        />
        {globalOverlays}
      </div>
    )
  }
  if (forced === 'no-internet') {
    return (
      <div className={styles.app}>
        <ReconnectingScreen
          phase="no-internet"
          deviceName="Kaz’s S24"
          carriers={{ usb: false, bt: false }}
          onSetUpOther={() => {}}
        />
        {globalOverlays}
      </div>
    )
  }
  if (forced === 'checking') {
    return (
      <div className={styles.app}>
        <ReconnectingScreen phase="checking" />
        {globalOverlays}
      </div>
    )
  }

  if (!forced) {
    const route = resolveRoute({
      offlineScreen,
      auth,
      status,
      setupProgress,
      loading,
      online,
      reconnecting,
      playerStartingUp,
      spotifyStuck,
      splashOnlineStuck,
      loadStuck,
      showingLibrary,
    })

    switch (route.kind) {
      case 'offline':
        if (route.screen === 'tethering-onboarding') {
          // ticket10-6C: the USB-tethering onboarding wizard — unmounts by
          // itself as soon as the internet arrives
          return (
            <div className={styles.app}>
              <TetheringWizard
                onBack={() => offline.setMethod('chooser')}
                onOpenKeyboard={(field) => setPiKeyboardField(field)}
                keyboardField={piKeyboardField}
              />
              {globalOverlays}
            </div>
          )
        }
        return (
          <div className={styles.app}>
            <OfflinePage
              screen={route.screen}
              deviceName={topKnownDeviceName}
              carriers={carriers}
              trouble={btTrouble}
              onSetUpOther={() => offline.setSetupOverride(true)}
              onPickMethod={offline.setMethod}
            />
            {globalOverlays}
          </div>
        )
      case 'auth':
        return (
          <>
            <AuthPage url={route.url} />
            {globalOverlays}
          </>
        )
      case 'spotify-unreachable':
        return (
          <div className={styles.app}>
            <ReconnectingScreen phase="spotify-unreachable" />
            {globalOverlays}
          </div>
        )
      case 'auth-pending':
        return (
          <>
            <AuthPage stuck={route.stuck} />
            {globalOverlays}
          </>
        )
      case 'booting':
        return (
          <div className={styles.app}>
            <BootPage phase="starting" stuck={route.stuck} />
            {globalOverlays}
          </div>
        )
      case 'setting-up':
        return (
          <div className={styles.app}>
            <BootPage phase="setting-up" progress={route.progress} />
            {globalOverlays}
          </div>
        )
      case 'library':
        return (
          <div className={styles.app}>
            <MainMenuView
              onPlay={onPlayFromMenu}
              nowPlaying={status && status.active ? status : null}
              onExit={() => setShowingLibrary(false)}
              // bug25: the settings list's link rows open the App-level panels
              // (rendered by globalOverlays above the menu)
              // issue #48: source-scoped — MA mode resolves the name in the MA
              // list instead of the Connect list
              defaultDevice={
                currentDefaultId
                  ? (isMa ? maDevices : connectDevices).find((d) => d.id === currentDefaultId)?.name
                  : undefined
              }
              phoneVolume={status?.active === true && status.volume_disabled === true}
              onOpenDefaultDevice={() => setDefaultDeviceModalOpen(true)}
              onOpenDevices={() => overlays.open('outputs')}
              onOpenBluetooth={() => overlays.open('btMenu')}
              // bug46: dimmable HA light cards open the control popup
              onOpenLightControl={(entityId, label) => setLightControl({ entityId, label })}
              // ticket 9.5: the Einstellungen → Home row opens the entity picker
              onOpenEntityPicker={() => setEntityPickerOpen(true)}
              // epic10 task 4: the Raspberry Pi row opens the provisioning view
              onOpenPiServer={() => setPiServerModalOpen(true)}
              // ticket 9.4: the Home Assistant row opens the settings view
              onOpenHaSettings={() => setHaSettingsOpen(true)}
              // issue #134: the Einstellungen → Wiedergabequelle row opens the MA settings view
              onOpenMaSettings={() => setMaSettingsOpen(true)}
            />
            {globalOverlays}
          </div>
        )
      case 'idle':
        return (
          <div className={styles.app}>
            {/* issue #100: OFF bypasses the idle dashboard and shows the plain
                "Nothing playing" screen (the pre-#95 default) */}
            {settings.idleScreenEnabled ? (
              <IdleScreen
                connected={connected}
                devices={connectDevices}
                onSelectDevice={onPickDevice}
                defaultDeviceId={settings.defaultDeviceId}
                // issue #134: the picker zone follows the selected playback source
                source={settings.playbackSource}
                onSelectMaDevice={onPickMaDevice}
                // issue #48: pin the MA picker list to the stored MA Standard-Gerät
                maDefaultDeviceId={settings.maDefaultDeviceId}
                // issue #99: blurred last-known-track background
                artUrl={ambientArt || null}
              />
            ) : (
              <NothingPlayingScreen
                connected={connected}
                devices={connectDevices}
                onSelectDevice={onPickDevice}
                defaultDeviceId={settings.defaultDeviceId}
                // issue #134: the picker zone follows the selected playback source
                source={settings.playbackSource}
                onSelectMaDevice={onPickMaDevice}
                // issue #48: pin the MA picker list to the stored MA Standard-Gerät
                maDefaultDeviceId={settings.maDefaultDeviceId}
              />
            )}
            {globalOverlays}
          </div>
        )
      case 'player':
        break
    }
  }

  if (!playerStatus || !playerStatus.active) return null
  const isPodcast = playerStatus.track_uri.startsWith('spotify:episode:')

  // noti over the player on a network drops
  const bannerReason: ReconnectReason | null =
    forced === 'reconnect-banner' ? 'offline' : reconnecting ? dropReason : null

  return (
    <>
      {/* bug38: the display size scales this wrapper (the now-playing screen) only — it
          renders the logical viewport + zoom inline and registers itself as the scale
          target; #root and every other view stay a fixed 800x480 at 100% */}
      <div
        className={styles.app}
        ref={registerUiScaleTarget}
        style={
          {
            width: `${playerViewport.w}px`,
            height: `${playerViewport.h}px`,
            zoom: playerViewport.zoom === 1 ? undefined : playerViewport.zoom,
            // the art is the only fixed-height block in the left column and never
            // shrinks, so it has to give way when a larger display size shortens the
            // logical viewport
            '--art-size': `${artSize}px`,
          } as React.CSSProperties
        }
      >
        <div className={styles.appPlaying}>
          {bannerReason ? <ReconnectBanner reason={bannerReason} carriers={carriers} /> : null}
          <div className={styles.stage} ref={stageRef}>
            <div
              className={`${styles.viewLayer} ${renderLyricsLayout ? styles.viewActive : styles.viewInactive}`}
            >
              <div className={styles.top}>
                <div
                  className={`${styles.left} ${controls.transitioning ? styles.transitioning : ''}`}
                >
                  <AlbumArt src={playerStatus.track_image} size={artSize} />
                  <TrackInfo
                    trackName={playerStatus.track_name}
                    artist={playerStatus.track_artist}
                  />
                </div>
                <div className={styles.right}>
                  <Lyrics
                    status={playerStatus}
                    onSeek={handleSeek}
                    active={renderLyricsLayout}
                    lyricsState={lyricsState}
                  />
                </div>
              </div>
            </div>
            <div
              className={`${styles.viewLayer} ${!renderLyricsLayout ? styles.viewActive : styles.viewInactive}`}
            >
              <div
                className={`${styles.topNoLyrics} ${controls.transitioning ? styles.transitioning : ''}`}
              >
                <NoLyricsView
                  status={playerStatus}
                  active={!renderLyricsLayout}
                  artSize={heroArtSize}
                />
              </div>
            </div>
          </div>

          <div className={styles.bottom}>
            <ProgressBar status={playerStatus} onSeek={handleSeek} />
            <Controls
              isPaused={controls.isPaused}
              shuffleMode={controls.shuffleMode}
              repeat={controls.repeat}
              disallowPrev={playerStatus.disallow_prev}
              disallowNext={playerStatus.disallow_next}
              isPodcast={isPodcast}
              showSave={!isPodcast}
              saved={liked.saved}
              onToggleSaved={liked.toggle}
              onPrev={controls.onPrev}
              onNext={controls.onNext}
              onPlayPause={controls.onPlayPause}
              onCycleShuffle={controls.onCycleShuffle}
              onCycleRepeat={controls.onCycleRepeat}
              onRewind15={() => seekRelative(-15000)}
              onForward15={() => seekRelative(15000)}
              onOpenOutputs={() => overlays.open('outputs')}
            />
          </div>
        </div>
      </div>

      {/* the settings sheet and every other overlay stays a fixed 100% (bug38) — it
          renders as a sibling of the zoomed player wrapper, never inside it */}
      {globalOverlays}
    </>
  )
}
