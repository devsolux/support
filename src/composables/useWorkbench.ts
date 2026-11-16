import { onScopeDispose, ref } from 'vue';
import { invoke } from '../native';
import type { UnlistenFn } from '@tauri-apps/api/event';
import { listen } from '../native';
import { EMPTY_WORKBENCH, type Workbench } from '../domain/workbench';

export function useWorkbench(onError: (error: unknown) => void) {
  const data = ref<Workbench>(structuredClone(EMPTY_WORKBENCH));
  const loading = ref(false);
  const initialized = ref(false);
  let unlisten: UnlistenFn | undefined;
  let disposed = false;
  let generation = 0;
  async function refresh() {
    const request = ++generation;
    const snapshot = await invoke<Workbench>('workbench_snapshot');
    if (!disposed && request === generation && snapshot.revision >= data.value.revision) {
      data.value = snapshot;
      initialized.value = true;
    }
  }
  async function initialize() {
    loading.value = true;
    try {
      if (!unlisten) {
        const cleanup = await listen<number>(
          'support:workbench',
          () => {
            void refresh().catch(onError);
          },
          onError,
        );
        if (disposed) {
          cleanup();
          return;
        }
        unlisten = cleanup;
      }
      await refresh();
    } catch (error) {
      onError(error);
    } finally {
      loading.value = false;
    }
  }
  onScopeDispose(() => {
    disposed = true;
    unlisten?.();
  });
  return { data, loading, initialized, refresh, initialize };
}
