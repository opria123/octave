import type { GamepadBinding, RecordingAction, RecordingBinding, RecordingBindings } from '../types'

// Default recording bindings for all supported input types (Keyboard, Gamepad, MIDI)
export const DEFAULT_RECORDING_BINDINGS: RecordingBindings = {
  open: { type: 'keyboard', code: 'KeyO' },
  green: { type: 'keyboard', code: 'KeyG' },
  red: { type: 'keyboard', code: 'KeyR' },
  yellow: { type: 'keyboard', code: 'KeyY' },
  blue: { type: 'keyboard', code: 'KeyB' },
  orange: { type: 'keyboard', code: 'KeyN' },
  strumUp: { type: 'keyboard', code: 'ArrowUp' },
  strumDown: { type: 'keyboard', code: 'ArrowDown' }
}

export const RECORDING_ACTION_LABELS: Array<{ action: RecordingAction; label: string }> = [
  { action: 'open', label: 'Kick (Drums) / Manual Open' },
  { action: 'green', label: 'Green Fret / Lane 1' },
  { action: 'red', label: 'Red Fret / Lane 2' },
  { action: 'yellow', label: 'Yellow Fret / Lane 3' },
  { action: 'blue', label: 'Blue Fret / Lane 4' },
  { action: 'orange', label: 'Orange Fret / Lane 5' },
  { action: 'strumUp', label: 'Strum Up' },
  { action: 'strumDown', label: 'Strum Down' }
]

export function isGamepadBindingActive(pad: Gamepad, binding: GamepadBinding): boolean {
  if (binding.axisIndex !== undefined) {
    const val = pad.axes[binding.axisIndex]
    if (val === undefined) return false
    if (binding.axisValue !== undefined) {
      if (binding.axisRestValue !== undefined) {
        const distFromRest = Math.abs(binding.axisValue - binding.axisRestValue)
        const tolerance = Math.min(0.15, Math.max(0.05, distFromRest * 0.3))
        const nearTarget = Math.abs(val - binding.axisValue) <= tolerance
        const awayFromRest = Math.abs(val - binding.axisRestValue) > tolerance
        return nearTarget && awayFromRest
      }
      return Math.abs(val - binding.axisValue) <= 0.15
    }
    return Math.abs(val) > 0.75
  }
  return Boolean(pad.buttons[binding.buttonIndex]?.pressed)
}

export function formatRecordingBinding(binding: RecordingBinding): string {
  if (!binding) return 'Unbound'
  if (binding.type === 'keyboard') return `Key: ${binding.code}`
  if (binding.type === 'gamepad') {
    if (binding.axisIndex !== undefined) {
      if (binding.axisValue !== undefined) {
        return `Gamepad Axis ${binding.axisIndex} (${binding.axisValue.toFixed(2)})`
      }
      return `Gamepad Axis ${binding.axisIndex}`
    }
    return `Gamepad Button ${binding.buttonIndex}`
  }
  return `MIDI Note ${binding.noteNumber}`
}

export type { GamepadBinding, RecordingAction, RecordingBinding, RecordingBindings }
