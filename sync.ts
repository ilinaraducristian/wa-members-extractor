import {
  setStatus, log, describeError, showError,
  CONNECTED_CAP_MS, SYNC_BARRIER_CAP_MS,
  OFFLINE_PREVIEW_GRACE_MS, MIN_SYNC_SETTLE_MS, SYNC_QUIET_MS,
  appState,
} from './core';
import { collectGroupsAndMembers } from './collection';

// --- Background sync quiescence barrier ---

export const syncState = {
  connected: false,
  connectedAt: 0,
  lastActivityAt: 0,
  offlinePreviewSeen: false,
  offlinePending: false,
};
export const syncWaiters = new Set<() => void>();

export function wakeSyncWaiters() {
  for (const fn of Array.from(syncWaiters)) {
    syncWaiters.delete(fn);
    fn();
  }
}
export function waitForSyncSignal(timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve: () => void) => {
    let timer: ReturnType<typeof setTimeout>;
    const onWake = () => { clearTimeout(timer); syncWaiters.delete(onWake); resolve(); };
    timer = setTimeout(onWake, Math.max(1, timeoutMs));
    syncWaiters.add(onWake);
  });
}

export let syncBarrierPromise: Promise<void> | null = null;
export function waitForBackgroundSync(): Promise<void> {
  if (!syncBarrierPromise) syncBarrierPromise = runSyncBarrier(false);
  return syncBarrierPromise;
}
export function waitForShortSyncQuiet(): Promise<void> {
  return runSyncBarrier(true);
}

export async function runSyncBarrier(short: boolean): Promise<void> {
  setStatus('Waiting for account sync…');
  const start = Date.now();
  const connectedCap = short ? 20000 : CONNECTED_CAP_MS;
  const capEnd = start + (short ? 15000 : SYNC_BARRIER_CAP_MS);

  while (!syncState.connected) {
    const now = Date.now();
    if (now >= capEnd || now - start >= connectedCap) {
      log('Connected wait timed out');
      break;
    }
    await waitForSyncSignal(Math.min(250, capEnd - now, connectedCap - (now - start)));
  }

  const connectedAt = syncState.connectedAt || Date.now();
  for (;;) {
    const now = Date.now();
    const sinceConnected = now - connectedAt;
    const sinceActivity = now - syncState.lastActivityAt;
    const needsPreviewGrace = !short && !syncState.offlinePreviewSeen &&
      sinceConnected < OFFLINE_PREVIEW_GRACE_MS;
    const needsWarmup = !short && sinceConnected < MIN_SYNC_SETTLE_MS;
    if (!syncState.offlinePending && !needsPreviewGrace && !needsWarmup &&
        sinceConnected >= SYNC_QUIET_MS && sinceActivity >= SYNC_QUIET_MS) {
      break;
    }
    if (now >= capEnd) {
      log('Proceeding after sync wait timeout');
      break;
    }
    await waitForSyncSignal(Math.min(250, capEnd - now));
  }
  log(short ? 'Short sync quiet check complete' : 'Sync barrier complete');
}

export function startCollectionAfterSync(): void {
  waitForBackgroundSync()
    .then(() => { if (!appState.fatal && appState.client) return collectGroupsAndMembers(); })
    .catch((err: unknown) => showError('Sync wait failed: ' + describeError(err), false));
}

