import type { Settings } from './types';

// Compare JSON data by value: IPC events and command replies can order keys differently.
export function sameValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => sameValue(value, right[index]))
    );
  }
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  return (
    Object.keys(a).length === Object.keys(b).length &&
    Object.keys(a).every((key) => Object.hasOwn(b, key) && sameValue(a[key], b[key]))
  );
}

export function sameSettings(left: Settings, right: Settings): boolean {
  // A slider's decimal and the widened Rust f32 represent the same persisted value.
  return sameValue(
    { ...left, speech_threshold: Math.fround(left.speech_threshold) },
    { ...right, speech_threshold: Math.fround(right.speech_threshold) },
  );
}
