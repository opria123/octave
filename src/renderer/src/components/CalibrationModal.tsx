import { useEffect, useRef, useState } from 'react'
import { useSettingsStore, useUIStore } from '../stores/projectStore'
import * as audioService from '../services/audioService'
import {
  DEFAULT_RECORDING_BINDINGS,
  RECORDING_ACTION_LABELS,
  formatRecordingBinding,
  isGamepadBindingActive,
  type RecordingAction,
  type RecordingBinding,
  type RecordingBindings
} from '../utils/recordingBindings'
import './CalibrationModal.css'

type CalibrationTab = 'calibration' | 'controls'
type ActiveTest = 'audio' | 'video' | null

const TEST_BPM = 120
const BEAT_INTERVAL_MS = (60 / TEST_BPM) * 1000 // 500ms
const TARGET_TAPS = 24
const VISIBLE_BEATS_AHEAD = 2.2
const STRIKELINE_PERCENT = 82

export function CalibrationModal(): React.JSX.Element | null {
  const isOpen = useUIStore((s) => s.isCalibrationModalOpen)
  const setIsCalibrationModalOpen = useUIStore((s) => s.setIsCalibrationModalOpen)

  const audioOffsetMs = useSettingsStore((s) => s.audioOffsetMs)
  const videoOffsetMs = useSettingsStore((s) => s.videoOffsetMs)
  const recordingBindings = useSettingsStore((s) => s.recordingBindings)
  const updateSettings = useSettingsStore((s) => s.updateSettings)

  const [activeTab, setActiveTab] = useState<CalibrationTab>('calibration')
  const [draftAudioOffsetMs, setDraftAudioOffsetMs] = useState(audioOffsetMs)
  const [draftVideoOffsetMs, setDraftVideoOffsetMs] = useState(videoOffsetMs)
  const [draftBindings, setDraftBindings] = useState<RecordingBindings>({
    ...DEFAULT_RECORDING_BINDINGS,
    ...recordingBindings
  })

  // Tap test state
  const [activeTest, setActiveTest] = useState<ActiveTest>(null)
  const [tapDeltas, setTapDeltas] = useState<number[]>([])
  const [beatPhase, setBeatPhase] = useState(0)
  const [hitFlash, setHitFlash] = useState(false)
  const testStartRef = useRef<number>(0)
  const beatTimerRef = useRef<number | null>(null)
  const videoRafRef = useRef<number | null>(null)
  const hitFlashTimeoutRef = useRef<number | null>(null)

  // Keybind listening state
  const [listeningAction, setListeningAction] = useState<RecordingAction | null>(null)

  // 3-step Strum Bar calibration state (center -> up -> down)
  const [strumCalStep, setStrumCalStep] = useState<'idle' | 'center' | 'up' | 'down'>('idle')
  const [strumCalStatus, setStrumCalStatus] = useState<string | null>(null)
  const strumCenterRef = useRef<{ axes: number[][]; buttons: boolean[][] } | null>(null)
  const strumUpBindingRef = useRef<RecordingBinding>(null)
  const lastTapTimeRef = useRef<number>(0)

  // Live gamepad monitor state (like Clone Hero's controller calibration view)
  const [liveGamepadSummary, setLiveGamepadSummary] = useState<string>(
    'No gamepad detected — press any button on your controller'
  )

  useEffect(() => {
    if (!isOpen || activeTab !== 'controls') return
    let rafId = 0
    let lastUpdate = 0
    const pollMonitor = (): void => {
      const now = performance.now()
      if (now - lastUpdate >= 80) {
        lastUpdate = now
        const pads = navigator.getGamepads ? navigator.getGamepads() : []
        const activePads = pads.filter((p): p is Gamepad => Boolean(p))
        if (activePads.length === 0) {
          setLiveGamepadSummary('No gamepad detected — press any button on your controller')
        } else {
          const pad = activePads[0]
          const pressedBtns: number[] = []
          for (let i = 0; i < pad.buttons.length; i++) {
            if (pad.buttons[i]?.pressed) pressedBtns.push(i)
          }
          const axesStr = pad.axes.map((v, i) => `A${i}:${v.toFixed(2)}`).join(' ')
          setLiveGamepadSummary(
            `${pad.id} | Pressed Btns: [${pressedBtns.join(', ') || 'none'}] | ${axesStr}`
          )
        }
      }
      rafId = window.requestAnimationFrame(pollMonitor)
    }
    rafId = window.requestAnimationFrame(pollMonitor)
    return () => window.cancelAnimationFrame(rafId)
  }, [isOpen, activeTab])

  // Sync draft state when modal opens
  useEffect(() => {
    if (!isOpen) return
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setDraftAudioOffsetMs(audioOffsetMs)
    setDraftVideoOffsetMs(videoOffsetMs)
    setDraftBindings({
      ...DEFAULT_RECORDING_BINDINGS,
      ...recordingBindings
    })
    setActiveTest(null)
    setTapDeltas([])
    setListeningAction(null)
  }, [isOpen, audioOffsetMs, videoOffsetMs, recordingBindings])

  // Stop any running tap test
  const stopTest = (): void => {
    if (beatTimerRef.current !== null) {
      window.clearInterval(beatTimerRef.current)
      beatTimerRef.current = null
    }
    if (videoRafRef.current !== null) {
      window.cancelAnimationFrame(videoRafRef.current)
      videoRafRef.current = null
    }
    if (hitFlashTimeoutRef.current !== null) {
      window.clearTimeout(hitFlashTimeoutRef.current)
      hitFlashTimeoutRef.current = null
    }
    setHitFlash(false)
    setBeatPhase(0)
    setActiveTest(null)
  }

  // Cleanup on unmount or close
  useEffect(() => {
    if (!isOpen) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      stopTest()
    }
    return () => {
      stopTest()
    }
  }, [isOpen])

  const startTest = (mode: 'audio' | 'video'): void => {
    stopTest()
    setTapDeltas([])
    setActiveTest(mode)
    testStartRef.current = performance.now()
    let beatCount = 0

    if (mode === 'audio') {
      const triggerBeat = (): void => {
        const isAccent = beatCount % 4 === 0
        beatCount += 1
        audioService.playMetronomeClick(isAccent)
      }
      triggerBeat()
      beatTimerRef.current = window.setInterval(triggerBeat, BEAT_INTERVAL_MS)
    } else {
      const animateTrack = (): void => {
        const elapsed = performance.now() - testStartRef.current
        setBeatPhase(elapsed / BEAT_INTERVAL_MS)
        videoRafRef.current = window.requestAnimationFrame(animateTrack)
      }
      videoRafRef.current = window.requestAnimationFrame(animateTrack)
    }
  }

  const recordTap = (): void => {
    if (!activeTest) return
    const now = performance.now()
    // Debounce mechanical strum-bar release bounce (65ms cooldown)
    if (now - lastTapTimeRef.current < 65) return
    lastTapTimeRef.current = now

    const elapsed = now - testStartRef.current
    const nearestBeat = Math.round(elapsed / BEAT_INTERVAL_MS) * BEAT_INTERVAL_MS
    const deltaMs = Math.round(elapsed - nearestBeat)

    if (activeTest === 'video') {
      setHitFlash(true)
      if (hitFlashTimeoutRef.current !== null) {
        window.clearTimeout(hitFlashTimeoutRef.current)
      }
      hitFlashTimeoutRef.current = window.setTimeout(() => setHitFlash(false), 90)
    }

    setTapDeltas((prev) => {
      const next = [...prev, deltaMs]
      if (next.length >= TARGET_TAPS) {
        const avg = Math.round(next.reduce((sum, val) => sum + val, 0) / next.length)
        if (activeTest === 'audio') {
          setDraftAudioOffsetMs(avg)
        } else {
          setDraftVideoOffsetMs(avg)
        }
        stopTest()
      }
      return next
    })
  }

  const recordTapRef = useRef<() => void>(() => {})
  const draftBindingsRef = useRef(draftBindings)
  useEffect(() => {
    recordTapRef.current = recordTap
    draftBindingsRef.current = draftBindings
  })

  // Keyboard, Gamepad (mapped Green/Strum/any button), and Web MIDI tap capture during active calibration test
  useEffect(() => {
    if (!isOpen || !activeTest) return

    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.repeat) return
      const isMappedTapKey = Object.values(draftBindingsRef.current).some(
        (b) => b?.type === 'keyboard' && b.code === e.code
      )
      if (e.code === 'Space' || e.code === 'Enter' || isMappedTapKey) {
        e.preventDefault()
        e.stopPropagation()
        recordTapRef.current()
      } else if (e.code === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        stopTest()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)

    // Edge-triggered Gamepad polling for calibration taps
    const prevPressed = new Set<string>()
    const initialPads = navigator.getGamepads ? navigator.getGamepads() : []
    for (let p = 0; p < initialPads.length; p++) {
      const pad = initialPads[p]
      if (!pad) continue
      for (const [action, binding] of Object.entries(draftBindingsRef.current)) {
        if (binding?.type === 'gamepad' && isGamepadBindingActive(pad, binding)) {
          prevPressed.add(`mapped:${p}:${action}`)
        }
      }
      for (let i = 0; i < pad.buttons.length; i++) {
        if (pad.buttons[i]?.pressed) prevPressed.add(`btn:${p}:${i}`)
      }
    }

    let rafId = 0
    const pollCalibrationGamepads = (): void => {
      const pads = navigator.getGamepads ? navigator.getGamepads() : []
      const currPressed = new Set<string>()
      let triggered = false

      for (let p = 0; p < pads.length; p++) {
        const pad = pads[p]
        if (!pad) continue
        for (const [action, binding] of Object.entries(draftBindingsRef.current)) {
          if (binding?.type === 'gamepad' && isGamepadBindingActive(pad, binding)) {
            const key = `mapped:${p}:${action}`
            currPressed.add(key)
            if (!prevPressed.has(key)) triggered = true
          }
        }
        for (let i = 0; i < pad.buttons.length; i++) {
          if (pad.buttons[i]?.pressed) {
            const key = `btn:${p}:${i}`
            currPressed.add(key)
            if (!prevPressed.has(key)) triggered = true
          }
        }
      }

      prevPressed.clear()
      for (const key of currPressed) prevPressed.add(key)

      if (triggered) {
        recordTapRef.current()
      }
      rafId = window.requestAnimationFrame(pollCalibrationGamepads)
    }
    rafId = window.requestAnimationFrame(pollCalibrationGamepads)

    // Web MIDI note-on tap capture
    let cancelled = false
    const attachedInputs: MIDIInput[] = []
    if (typeof navigator.requestMIDIAccess === 'function') {
      navigator
        .requestMIDIAccess()
        .then((access) => {
          if (cancelled) return
          for (const input of access.inputs.values()) {
            input.onmidimessage = (event: MIDIMessageEvent) => {
              if (!event.data || event.data.length < 3) return
              const [status, , velocity] = event.data
              if ((status & 0xf0) === 0x90 && velocity > 0) {
                recordTapRef.current()
              }
            }
            attachedInputs.push(input)
          }
        })
        .catch(() => {})
    }

    return () => {
      cancelled = true
      window.removeEventListener('keydown', onKeyDown, true)
      window.cancelAnimationFrame(rafId)
      for (const input of attachedInputs) {
        input.onmidimessage = null
      }
    }
  }, [isOpen, activeTest])

  // Listen for Keyboard, Gamepad, and Web MIDI when binding an action
  useEffect(() => {
    if (!isOpen || !listeningAction) return

    const commitBinding = (binding: RecordingBinding): void => {
      setDraftBindings((prev) => ({ ...prev, [listeningAction]: binding }))
      setListeningAction(null)
    }

    // 1. Keyboard capture
    const onKeyDown = (e: KeyboardEvent): void => {
      e.preventDefault()
      e.stopPropagation()
      if (e.code === 'Escape') {
        setListeningAction(null)
        return
      }
      commitBinding({ type: 'keyboard', code: e.code })
    }
    window.addEventListener('keydown', onKeyDown, true)

    // 2. Gamepad polling with resting baseline snapshot (prevents resting HAT/trigger axes like Axis 9 from auto-binding)
    const baselineButtons = new Map<number, boolean[]>()
    const baselineAxes = new Map<number, number[]>()
    const initialPads = navigator.getGamepads ? navigator.getGamepads() : []
    for (let p = 0; p < initialPads.length; p++) {
      const pad = initialPads[p]
      if (!pad) continue
      baselineButtons.set(
        p,
        pad.buttons.map((b) => Boolean(b?.pressed))
      )
      baselineAxes.set(
        p,
        pad.axes.map((a) => a ?? 0)
      )
    }

    let rafId = 0
    const pollGamepads = (): void => {
      const pads = navigator.getGamepads ? navigator.getGamepads() : []
      for (let p = 0; p < pads.length; p++) {
        const pad = pads[p]
        if (!pad) continue

        const baseBtns = baselineButtons.get(p) ?? pad.buttons.map(() => false)
        const baseAxes = baselineAxes.get(p) ?? pad.axes.map((a) => a ?? 0)
        if (!baselineButtons.has(p)) {
          baselineButtons.set(
            p,
            pad.buttons.map((b) => Boolean(b?.pressed))
          )
          baselineAxes.set(
            p,
            pad.axes.map((a) => a ?? 0)
          )
          continue
        }

        // Check buttons first (edge-triggered: wasn't pressed at start, is pressed now)
        for (let i = 0; i < pad.buttons.length; i++) {
          const pressed = Boolean(pad.buttons[i]?.pressed)
          if (pressed && !baseBtns[i]) {
            commitBinding({ type: 'gamepad', buttonIndex: i })
            return
          }
          if (!pressed && baseBtns[i]) {
            // User released a button that was held at start; allow pressing it again
            baseBtns[i] = false
          }
        }

        // Check axes (only trigger when moved significantly away from resting baseline)
        for (let i = 0; i < pad.axes.length; i++) {
          const val = pad.axes[i] ?? 0
          const restVal = baseAxes[i] ?? 0
          if (Math.abs(val - restVal) > 0.4) {
            commitBinding({
              type: 'gamepad',
              buttonIndex: -1,
              axisIndex: i,
              axisValue: Number(val.toFixed(3)),
              axisRestValue: Number(restVal.toFixed(3))
            })
            return
          }
        }
      }
      rafId = window.requestAnimationFrame(pollGamepads)
    }
    rafId = window.requestAnimationFrame(pollGamepads)

    // 3. Web MIDI capture
    let cancelled = false
    const attachedInputs: MIDIInput[] = []
    if (typeof navigator.requestMIDIAccess === 'function') {
      navigator
        .requestMIDIAccess()
        .then((access) => {
          if (cancelled) return
          for (const input of access.inputs.values()) {
            input.onmidimessage = (event: MIDIMessageEvent) => {
              if (!event.data || event.data.length < 3) return
              const [status, note, velocity] = event.data
              const isNoteOn = (status & 0xf0) === 0x90 && velocity > 0
              if (isNoteOn) {
                commitBinding({ type: 'midi', noteNumber: note })
              }
            }
            attachedInputs.push(input)
          }
        })
        .catch(() => {
          // Web MIDI unavailable or permission denied; keyboard & gamepad still work
        })
    }

    return () => {
      cancelled = true
      window.removeEventListener('keydown', onKeyDown, true)
      window.cancelAnimationFrame(rafId)
      for (const input of attachedInputs) {
        input.onmidimessage = null
      }
    }
  }, [isOpen, listeningAction])

  if (!isOpen) return null

  const handleSave = (): void => {
    stopTest()
    updateSettings({
      audioOffsetMs: draftAudioOffsetMs,
      videoOffsetMs: draftVideoOffsetMs,
      recordingBindings: draftBindings
    })
    setIsCalibrationModalOpen(false)
  }

  const handleClose = (): void => {
    stopTest()
    setListeningAction(null)
    setIsCalibrationModalOpen(false)
  }

  const handleClearBinding = (action: RecordingAction): void => {
    setDraftBindings((prev) => ({ ...prev, [action]: null }))
    if (listeningAction === action) setListeningAction(null)
  }

  const captureStrumSnapshot = (): { axes: number[][]; buttons: boolean[][] } => {
    const pads = navigator.getGamepads ? navigator.getGamepads() : []
    const axes: number[][] = []
    const buttons: boolean[][] = []
    for (let p = 0; p < pads.length; p++) {
      const pad = pads[p]
      axes[p] = pad ? pad.axes.map((a) => a ?? 0) : []
      buttons[p] = pad ? pad.buttons.map((b) => Boolean(b?.pressed)) : []
    }
    return { axes, buttons }
  }

  const detectStrumBindingFromDiff = (
    center: { axes: number[][]; buttons: boolean[][] },
    held: { axes: number[][]; buttons: boolean[][] }
  ): RecordingBinding => {
    // 1. Check for a newly pressed button first
    for (let p = 0; p < held.buttons.length; p++) {
      const curBtns = held.buttons[p] ?? []
      const baseBtns = center.buttons[p] ?? []
      for (let i = 0; i < curBtns.length; i++) {
        if (curBtns[i] && !baseBtns[i]) {
          return { type: 'gamepad', buttonIndex: i }
        }
      }
    }
    // 2. Otherwise pick the axis with the largest delta from center
    let bestDelta = 0.25
    let bestBinding: RecordingBinding = null
    for (let p = 0; p < held.axes.length; p++) {
      const curAxes = held.axes[p] ?? []
      const baseAxes = center.axes[p] ?? []
      for (let i = 0; i < curAxes.length; i++) {
        const val = curAxes[i] ?? 0
        const restVal = baseAxes[i] ?? 0
        const delta = Math.abs(val - restVal)
        if (delta > bestDelta) {
          bestDelta = delta
          bestBinding = {
            type: 'gamepad',
            buttonIndex: -1,
            axisIndex: i,
            axisValue: Number(val.toFixed(4)),
            axisRestValue: Number(restVal.toFixed(4))
          }
        }
      }
    }
    return bestBinding
  }

  const handleStrumCalibrateAction = (): void => {
    if (strumCalStep === 'idle') {
      setListeningAction(null)
      setStrumCalStep('center')
      setStrumCalStatus('Step 1/3: Leave the strum bar in the MIDDLE, then click Capture Center.')
      return
    }
    if (strumCalStep === 'center') {
      strumCenterRef.current = captureStrumSnapshot()
      setStrumCalStep('up')
      setStrumCalStatus('Step 2/3: HOLD Strum Up, then click Capture Up.')
      return
    }
    if (strumCalStep === 'up') {
      const center = strumCenterRef.current
      if (!center) {
        setStrumCalStep('idle')
        return
      }
      const upBinding = detectStrumBindingFromDiff(center, captureStrumSnapshot())
      if (!upBinding) {
        setStrumCalStatus(
          'No change detected for Strum Up — keep holding it up and click Capture Up again.'
        )
        return
      }
      strumUpBindingRef.current = upBinding
      setStrumCalStep('down')
      setStrumCalStatus('Step 3/3: HOLD Strum Down, then click Capture Down.')
      return
    }
    if (strumCalStep === 'down') {
      const center = strumCenterRef.current
      if (!center) {
        setStrumCalStep('idle')
        return
      }
      const downBinding = detectStrumBindingFromDiff(center, captureStrumSnapshot())
      if (!downBinding) {
        setStrumCalStatus(
          'No change detected for Strum Down — keep holding it down and click Capture Down again.'
        )
        return
      }
      setDraftBindings((prev) => ({
        ...prev,
        strumUp: strumUpBindingRef.current,
        strumDown: downBinding
      }))
      setStrumCalStep('idle')
      setStrumCalStatus('Strum Up & Strum Down calibrated!')
    }
  }

  const handleResetBindings = (): void => {
    setDraftBindings({ ...DEFAULT_RECORDING_BINDINGS })
    setListeningAction(null)
  }

  return (
    <div className="calibration-modal-overlay" onClick={handleClose}>
      <div className="calibration-modal" onClick={(e) => e.stopPropagation()}>
        <div className="calibration-modal-header">
          <div>
            <h2 className="calibration-modal-title">Calibration &amp; Recording Controls</h2>
            <p className="calibration-modal-subtitle">
              Calibrate audio/video latency and configure Keyboard, Gamepad, or Web MIDI bindings.
            </p>
          </div>
          <button
            className="calibration-modal-close"
            onClick={handleClose}
            aria-label="Close calibration modal"
          >
            ✕
          </button>
        </div>

        <div className="calibration-tabs" role="tablist">
          <button
            role="tab"
            aria-selected={activeTab === 'calibration'}
            className={`calibration-tab ${activeTab === 'calibration' ? 'active' : ''}`}
            onClick={() => {
              setListeningAction(null)
              setActiveTab('calibration')
            }}
          >
            Calibration
          </button>
          <button
            role="tab"
            aria-selected={activeTab === 'controls'}
            className={`calibration-tab ${activeTab === 'controls' ? 'active' : ''}`}
            onClick={() => {
              stopTest()
              setActiveTab('controls')
            }}
          >
            Controls / Keybinds
          </button>
        </div>

        <div className="calibration-modal-body">
          {activeTab === 'calibration' ? (
            <div className="calibration-section-grid">
              {/* Audio + Input Offset */}
              <div className="calibration-card">
                <div className="calibration-card-header">
                  <h3>Audio + Input Offset</h3>
                  <span className="calibration-value-badge">{draftAudioOffsetMs} ms</span>
                </div>
                <p className="calibration-hint">
                  Compensates for combined audio output and input latency during live recording.
                </p>
                <div className="calibration-manual-row">
                  <button
                    type="button"
                    className="calibration-step-btn"
                    onClick={() => setDraftAudioOffsetMs((v) => v - 5)}
                  >
                    -5 ms
                  </button>
                  <input
                    type="number"
                    className="calibration-number-input"
                    value={draftAudioOffsetMs}
                    onChange={(e) => setDraftAudioOffsetMs(parseInt(e.target.value, 10) || 0)}
                    aria-label="Audio offset in milliseconds"
                  />
                  <button
                    type="button"
                    className="calibration-step-btn"
                    onClick={() => setDraftAudioOffsetMs((v) => v + 5)}
                  >
                    +5 ms
                  </button>
                </div>
                <div className="calibration-test-row">
                  {activeTest === 'audio' ? (
                    <>
                      <button type="button" className="calibration-tap-btn" onClick={recordTap}>
                        Tap on Beat ({tapDeltas.length}/{TARGET_TAPS}) — or press Space
                      </button>
                      <button
                        type="button"
                        className="calibration-secondary-btn"
                        onClick={stopTest}
                      >
                        Stop
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="calibration-secondary-btn"
                      onClick={() => startTest('audio')}
                    >
                      Start Audio Tap Test ({TARGET_TAPS} taps, 120 BPM)
                    </button>
                  )}
                </div>
              </div>

              {/* Video Offset */}
              <div className="calibration-card">
                <div className="calibration-card-header">
                  <h3>Video Offset</h3>
                  <span className="calibration-value-badge">{draftVideoOffsetMs} ms</span>
                </div>
                <p className="calibration-hint">
                  Shifts the 3D highway visuals to match your display latency without moving charted
                  notes.
                </p>
                <div className="calibration-manual-row">
                  <button
                    type="button"
                    className="calibration-step-btn"
                    onClick={() => setDraftVideoOffsetMs((v) => v - 5)}
                  >
                    -5 ms
                  </button>
                  <input
                    type="number"
                    className="calibration-number-input"
                    value={draftVideoOffsetMs}
                    onChange={(e) => setDraftVideoOffsetMs(parseInt(e.target.value, 10) || 0)}
                    aria-label="Video offset in milliseconds"
                  />
                  <button
                    type="button"
                    className="calibration-step-btn"
                    onClick={() => setDraftVideoOffsetMs((v) => v + 5)}
                  >
                    +5 ms
                  </button>
                </div>
                {activeTest === 'video' && (
                  <div className="calibration-highway-wrapper" aria-label="Video calibration track">
                    <div className="calibration-highway">
                      <div className="calibration-highway-lanes">
                        <span />
                        <span />
                        <span />
                        <span />
                      </div>
                      {(() => {
                        const firstBeat = Math.floor(beatPhase)
                        const bars: React.JSX.Element[] = []
                        for (let b = firstBeat; b <= firstBeat + 3; b++) {
                          const beatsUntilHit = b - beatPhase
                          if (beatsUntilHit < -0.25 || beatsUntilHit > VISIBLE_BEATS_AHEAD) continue
                          const topPercent =
                            STRIKELINE_PERCENT * (1 - beatsUntilHit / VISIBLE_BEATS_AHEAD)
                          const isMeasure = b % 4 === 0
                          bars.push(
                            <div
                              key={b}
                              className={`calibration-beat-bar ${isMeasure ? 'measure' : ''}`}
                              style={{ top: `${topPercent}%` }}
                            />
                          )
                        }
                        return bars
                      })()}
                      <div
                        className={`calibration-strikeline ${hitFlash ? 'hit' : ''}`}
                        style={{ top: `${STRIKELINE_PERCENT}%` }}
                      />
                    </div>
                  </div>
                )}
                <div className="calibration-test-row">
                  {activeTest === 'video' ? (
                    <>
                      <button type="button" className="calibration-tap-btn" onClick={recordTap}>
                        Hit When Bar Crosses Line ({tapDeltas.length}/{TARGET_TAPS}) — or press
                        Space
                      </button>
                      <button
                        type="button"
                        className="calibration-secondary-btn"
                        onClick={stopTest}
                      >
                        Stop
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="calibration-secondary-btn"
                      onClick={() => startTest('video')}
                    >
                      Start Video Tap Test ({TARGET_TAPS} taps, 120 BPM)
                    </button>
                  )}
                </div>
              </div>
            </div>
          ) : (
            <div className="calibration-controls-list">
              <div className="calibration-controls-header">
                <p className="calibration-hint">
                  Click any action and press a key, gamepad button/trigger, or MIDI pad to bind it.
                  Press Esc to cancel.
                </p>
                <button
                  type="button"
                  className="calibration-secondary-btn"
                  onClick={handleResetBindings}
                >
                  Reset to Defaults
                </button>
              </div>
              <div className="calibration-card">
                <div className="calibration-card-header">
                  <h3>Live Controller Monitor</h3>
                </div>
                <p
                  className="calibration-hint"
                  style={{ fontFamily: 'monospace', wordBreak: 'break-word' }}
                >
                  {liveGamepadSummary}
                </p>
              </div>
              <div className="calibration-card">
                <div className="calibration-card-header">
                  <h3>Strum Bar Calibration (Center → Up → Down)</h3>
                  {strumCalStep !== 'idle' && (
                    <button
                      type="button"
                      className="calibration-clear-btn"
                      onClick={() => {
                        setStrumCalStep('idle')
                        setStrumCalStatus(null)
                      }}
                    >
                      Cancel
                    </button>
                  )}
                </div>
                <p className="calibration-hint">
                  {strumCalStatus ??
                    'Use this if your guitar strum bar uses a HAT/D-pad axis (like Axis 9) or double-triggers on release.'}
                </p>
                <div className="calibration-test-row">
                  <button
                    type="button"
                    className={
                      strumCalStep === 'idle'
                        ? 'calibration-secondary-btn'
                        : 'calibration-primary-btn'
                    }
                    onClick={handleStrumCalibrateAction}
                  >
                    {strumCalStep === 'idle' && 'Calibrate Strum Bar'}
                    {strumCalStep === 'center' && '1. Capture Center (Middle)'}
                    {strumCalStep === 'up' && '2. Capture Strum Up (Hold Up)'}
                    {strumCalStep === 'down' && '3. Capture Strum Down (Hold Down)'}
                  </button>
                </div>
              </div>
              {RECORDING_ACTION_LABELS.map(({ action, label }) => {
                const isListening = listeningAction === action
                const binding = draftBindings[action]
                return (
                  <div key={action} className="calibration-binding-row">
                    <span className="calibration-binding-label">{label}</span>
                    <div className="calibration-binding-actions">
                      <button
                        type="button"
                        className={`calibration-bind-btn ${isListening ? 'listening' : ''}`}
                        onClick={() => setListeningAction(isListening ? null : action)}
                      >
                        {isListening ? 'Listening…' : formatRecordingBinding(binding)}
                      </button>
                      <button
                        type="button"
                        className="calibration-clear-btn"
                        onClick={() => handleClearBinding(action)}
                        disabled={!binding}
                      >
                        Clear
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>

        <div className="calibration-modal-footer">
          <button type="button" className="calibration-secondary-btn" onClick={handleClose}>
            Cancel
          </button>
          <button type="button" className="calibration-primary-btn" onClick={handleSave}>
            Save Calibration
          </button>
        </div>
      </div>
    </div>
  )
}
