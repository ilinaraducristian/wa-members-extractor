import { qrImg, qrPanel, qrCountdown, logoutBtn, selfGivenNames, savedNames, setStatus, log, describeError, notifyLogoutWaiters, showError, appState } from './core';
import { contactKey, keysFor, pick, rememberIdentity, storeName } from './identity';
import { wakeSyncWaiters, startCollectionAfterSync, syncState } from './sync';
import { decodeMessageWireBatch, decodeProto } from '@oxidezap/whatsapp-rust-bridge/host';
import type { MessageWireBatch, HistorySyncWireBatch } from '@oxidezap/whatsapp-rust-bridge/host';
import { encode, toSvg, QrCapacityError } from '@forgesworn/qr';

// Shape of the decoded HistorySync payload entries.
interface HistorySyncData {
  pushnames?: Array<Record<string, unknown>>;
  inlineContacts?: Array<Record<string, unknown>>;
}

// --- QR rendering ---

export function renderQr(code: string, timeout: unknown): void {
  let qr;
  try {
    qr = encode(code, { ecc: 'M' });
  } catch (err) {
    if (err instanceof QrCapacityError || err?.name === 'QrCapacityError') {
      qr = encode(code, { ecc: 'L' });
    } else {
      throw err;
    }
  }
  const svg = toSvg(qr, { margin: 4, title: 'WhatsApp pairing QR code' });
  qrImg.src = 'data:image/svg+xml;utf8,' + encodeURIComponent(svg);
  qrPanel.hidden = false;

  let remaining = Math.max(0, Number(timeout) || 20);
  qrCountdown.textContent = `Scan within ${remaining} s`;
  if (appState.qrTimer) clearInterval(appState.qrTimer);
  appState.qrTimer = setInterval(() => {
    remaining -= 1;
    if (remaining <= 0) {
      clearInterval(appState.qrTimer);
      appState.qrTimer = null;
      qrCountdown.textContent = 'QR expired — waiting for a new code…';
    } else {
      qrCountdown.textContent = `Scan within ${remaining} s`;
    }
  }, 1000);
}

const SYNC_QUIET_EVENTS = new Set([
  'dirty_state', 'history_sync', 'app_state_sync_failed',
  'offline_sync_preview', 'offline_sync_completed', 'offline_sync_interrupted',
  'contact_update', 'contact_removed', 'contact_number_changed',
]);
const FATAL_EVENT_MESSAGES = {
  logged_out: 'Logged out by the server — reload to pair again.',
  pair_error: 'Pairing failed — reload to try again.',
  connect_failure: 'Connection failed — check your network and reload.',
  pairing_qr_codes_exhausted: 'Pairing QR codes exhausted — reload to try again.',
};

export function noteSyncActivity(): void {
  syncState.lastActivityAt = Date.now();
  wakeSyncWaiters();
}

// Wire-batch callbacks required by the bridge for high-volume events.
// Message and history-sync payloads cross as protobuf wire bytes only.
export function onMessageBatch(batch: MessageWireBatch): void {
  // Decode every batch synchronously, exactly once, in arrival order: the
  // decoder keeps a cross-batch string/JID table. Only envelope metadata is
  // used here; message payload bytes are ignored.
  const view = decodeMessageWireBatch(batch);
  for (const info of view.infos || []) {
    const name = info?.pushName;
    const key = contactKey(info?.sender);
    if (key && name) selfGivenNames.set(key, String(name));
  }
  noteSyncActivity();
}

export function onHistorySyncBatch(batch: HistorySyncWireBatch): number {
  if (batch?.remainderData) {
    try {
      const data: HistorySyncData = decodeProto('HistorySync', batch.remainderData) || {};
      for (const entry of data.pushnames || []) {
        const name = pick(entry, 'pushname', 'push_name');
        const key = contactKey(pick(entry, 'id', 'jid'));
        if (key && name) {
          for (const alias of keysFor(key)) selfGivenNames.set(alias, String(name));
        }
      }
      for (const c of data.inlineContacts || []) {
        const pnJid = pick(c, 'pnJid', 'pn_jid');
        const lidJid = pick(c, 'lidJid', 'lid_jid');
        rememberIdentity(pnJid, lidJid);
        storeName(savedNames, [pnJid, lidJid],
          pick(c, 'fullName', 'full_name') || pick(c, 'firstName', 'first_name'));
      }
    } catch (err) {
      console.warn('[wa-groups-csv] history sync decode failed:', describeError(err));
    }
  }
  noteSyncActivity();
  return 0;
}

export function onEvent(event: any): void {
  if (!event || !event.type) return;
  const t = event.type;
  if (t === 'qr') {
    renderQr(event.data.code, event.data.timeout);
    return;
  }
  if (t === 'pair_success') {
    log('event pair_success');
    clearInterval(appState.qrTimer);
    appState.qrTimer = null;
    qrPanel.hidden = true;
    setStatus('Paired — waiting for account sync…');
    startCollectionAfterSync();
    return;
  }
  if (t === 'connected') {
    log('event connected');
    syncState.connected = true;
    syncState.connectedAt = Date.now();
    syncState.lastActivityAt = syncState.connectedAt;
    if (!appState.manualLogout && !appState.loggingOut && !appState.fatal) logoutBtn.disabled = false;
    wakeSyncWaiters();
    return;
  }
  if (t === 'disconnected') {
    log('event disconnected');
    syncState.connected = false;
    syncState.offlinePending = false;
    syncState.lastActivityAt = Date.now();
    logoutBtn.disabled = true;
    notifyLogoutWaiters('disconnected');
    wakeSyncWaiters();
    return;
  }
  if (t === 'logged_out') {
    if (appState.loggingOut) {
      log('event logged_out (self-initiated)');
      notifyLogoutWaiters('logged_out');
      return;
    }
  }
  if (t === 'offline_sync_preview') {
    log('event offline_sync_preview');
    syncState.offlinePreviewSeen = true;
    syncState.offlinePending = true;
    syncState.lastActivityAt = Date.now();
    wakeSyncWaiters();
    return;
  }
  if (t === 'offline_sync_completed' || t === 'offline_sync_interrupted') {
    log('event ' + t);
    syncState.offlinePending = false;
    syncState.lastActivityAt = Date.now();
    wakeSyncWaiters();
    return;
  }
  if (t === 'contact_update') {
    const data = event.data || {};
    const action = data.action || {};
    const jids = [data.jid, pick(action, 'pnJid', 'pn_jid'), pick(action, 'lidJid', 'lid_jid')];
    rememberIdentity(...jids);
    if (action.fullName !== undefined || action.firstName !== undefined ||
        action.full_name !== undefined || action.first_name !== undefined) {
      const name = pick(action, 'fullName', 'full_name') ||
        pick(action, 'firstName', 'first_name') || '';
      for (const key of keysFor(...jids)) {
        if (name) savedNames.set(key, String(name));
        else savedNames.delete(key);
      }
    }
  }
  if (t === 'contact_removed') {
    for (const key of keysFor(event.data?.jid)) savedNames.delete(key);
  }
  if (t === 'contact_number_changed') {
    const oldKeys = keysFor(pick(event.data, 'old_jid', 'oldJid'), pick(event.data, 'old_lid', 'oldLid'));
    const newKeys = keysFor(pick(event.data, 'new_jid', 'newJid'), pick(event.data, 'new_lid', 'newLid'));
    for (const map of [selfGivenNames, savedNames]) {
      for (const oldKey of oldKeys) {
        const value = map.get(oldKey);
        if (!value) continue;
        for (const newKey of newKeys) if (!map.has(newKey)) map.set(newKey, value);
      }
    }
  }
  if (SYNC_QUIET_EVENTS.has(t)) {
    log('event ' + t);
    syncState.lastActivityAt = Date.now();
    wakeSyncWaiters();
    return;
  }
  if (Object.prototype.hasOwnProperty.call(FATAL_EVENT_MESSAGES, t)) {
    log('event ' + t);
    appState.fatal = true;
    showError(FATAL_EVENT_MESSAGES[t], false);
    logoutBtn.disabled = true;
  }
}

