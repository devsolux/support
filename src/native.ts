import { invoke as nativeInvoke, isTauri } from '@tauri-apps/api/core';
import { listen as nativeListen, type Event } from '@tauri-apps/api/event';
import { commandChecks, eventChecks, validatePayload } from './domain/validation';

export { isTauri };
export async function invoke<T = unknown>(command: string, args?: Record<string, unknown>): Promise<T> {
  const value: unknown = await nativeInvoke(command, args);
  validatePayload(commandChecks[command], value);
  return value as T;
}
export function listen<T>(event: string, handler: (event: Event<T>) => void, onError: (error: unknown) => void) {
  return nativeListen<T>(event, (value) => {
    try {
      validatePayload(eventChecks[event], value.payload);
      handler(value);
    } catch (error) {
      onError(error);
    }
  });
}
