import {
  appState, logoutBtn, progressPanel, progressEl, rowcountEl,
  retryBtn, copyBtn, copyStatus, pairBtn,
  WASM_B64, is429, sleep, setStatus, hideError, showError, describeError, waitForLogoutSignal,
  lidToPhone, downloadPanel, QUERY_GAP_MS, MAX_CONSECUTIVE_429, RATE_LIMIT_WAIT_MS,
  selfGivenNames, savedNames,
} from './core';
import { phoneDigits, contactKey, keysFor, lookupName, learnLidPn } from './identity';
import { waitForShortSyncQuiet } from './sync';
import { toCsv, makeFilename, deliverCsv } from './csv';
import { createTransport, inflateWasm, httpClient } from './transport';
import { onEvent, onMessageBatch, onHistorySyncBatch } from './qr';
import { initSync, initWasmEngine, createWhatsAppClient } from '@oxidezap/whatsapp-rust-bridge/host';

// --- Group & member collection (the only account queries) ---

export async function participantPhone(p: any): Promise<string> {
  let digits = phoneDigits(p.phoneNumber) || phoneDigits(p.jid);
  if (!digits) {
    const lid = (contactKey(p.jid) || '').startsWith('lid:')
      ? contactKey(p.jid)
      : (contactKey(p.lid) || '').startsWith('lid:') ? contactKey(p.lid) : '';
    if (lid) {
      digits = lidToPhone.get(lid) || '';
      if (!digits && appState.client) {
        try {
          const pnJid = await appState.client.pnForLid(lid.slice(4) + '@lid');
          digits = phoneDigits(pnJid);
          if (digits) learnLidPn(lid, digits);
        } catch (err) {
          console.warn('[wa-groups-csv] pnForLid failed:', describeError(err));
        }
      }
    }
  }
  return digits;
}

export function updateProgress(done: number, total: number, rows: number, failedGroups: number): void {
  progressEl.textContent = `${done} / ${total} groups`;
  rowcountEl.textContent = `${rows} rows${failedGroups ? `, ${failedGroups} group errors` : ''}`;
  setStatus('Fetching group members…');
}

export async function collectGroupsAndMembers(): Promise<void> {
  if (!appState.client || appState.collecting || appState.fatal || appState.manualLogout) return;
  appState.collecting = true;
  hideError();
  downloadPanel.hidden = true;
  progressPanel.hidden = false;

  let consecutive429 = 0;
  let lastQueryEnd = 0;

  // Every distinct server query goes through runPaced: 1 s gap, 5 s retry on 429,
  // abort on the 3rd consecutive 429. Immediate retries do not add another gap.
  async function runPaced<T>(label: string, fn: () => Promise<T>): Promise<T> {
    for (;;) {
      const gap = QUERY_GAP_MS - (Date.now() - lastQueryEnd);
      if (gap > 0) await sleep(gap);
      let result: T | undefined;
      let failure: any = null;
      try {
        result = await fn();
      } catch (err) {
        failure = err;
      }
      lastQueryEnd = Date.now();
      if (!failure) {
        consecutive429 = 0;
        return result as T;
      }
      if (is429(failure)) {
        consecutive429 += 1;
        console.warn('[wa-groups-csv] 429 rate-overlimit', {
          errorType: failure.errorType,
          backoffSeconds: failure.backoffSeconds,
          query: label,
        });
        if (consecutive429 >= MAX_CONSECUTIVE_429) throw failure;
        setStatus(`Rate limited (${consecutive429}/${MAX_CONSECUTIVE_429}) — waiting 5 s…`, label);
        await sleep(RATE_LIMIT_WAIT_MS);
        continue;
      }
      throw failure;
    }
  }

  try {
    setStatus('Fetching group list…', 'One server query');
    const overview = await runPaced('groupFetchAllParticipating',
      () => appState.client.groupFetchAllParticipating());
    const jids = Object.keys(overview || {});
    const rows: string[][] = [];
    let failedGroups = 0;
    setStatus('Fetching group members…');
    progressEl.textContent = `0 / ${jids.length} groups`;
    rowcountEl.textContent = '0 rows';

    for (let i = 0; i < jids.length; i++) {
      const jid = jids[i];
      const overviewSubject = overview[jid]?.subject;
      const label = `getGroupMetadata ${i + 1}/${jids.length}`;
      try {
        const meta = await runPaced(label, () => appState.client.getGroupMetadata(jid));
        const subject = meta && meta.subject !== undefined ? meta.subject : overviewSubject;
        const participants = meta && Array.isArray(meta.participants) ? meta.participants : [];
        const group = subject || overviewSubject || jid;
        for (const p of participants) {
          const phone = await participantPhone(p);
          const keys = keysFor(phone, p.phoneNumber, p.jid, p.lid);
          rows.push([
            group, phone,
            lookupName(selfGivenNames, keys),
            lookupName(savedNames, keys),
          ]);
        }
        updateProgress(i + 1, jids.length, rows.length, failedGroups);
      } catch (err) {
        if (is429(err)) throw err;
        failedGroups += 1;
        console.warn('[wa-groups-csv] group metadata failed', {
          kind: err?.kind, serverCode: err?.serverCode, serverText: err?.serverText,
        });
        rows.push([overviewSubject || jid, '', '', '']);
        updateProgress(i + 1, jids.length, rows.length, failedGroups);
      }
    }

    const csv = toCsv(rows);
        const memberCount = rows.reduce((n: number, r: string[]) => n + (r[1] !== '' ? 1 : 0), 0);
    const filename = makeFilename();
    deliverCsv(csv, filename, jids.length, memberCount);
    await finishAndLogout();
  } catch (err) {
    if (appState.manualLogout) return;
    if (is429(err)) {
      showError('Stopped after 3 consecutive 429 rate-limit responses', true);
    } else {
      showError('Failed to collect groups & members: ' + describeError(err), true);
    }
  } finally {
    appState.collecting = false;
  }
}

export async function finishAndLogout(): Promise<void> {
  setStatus('Done — generated CSV', 'Unlinking companion device…');
  appState.loggingOut = true;
  logoutBtn.disabled = true;
  const toFree = appState.client;
  try {
    await toFree.logout();
  } catch (err) {
    console.warn('[wa-groups-csv] logout failed:', describeError(err));
  }
  await waitForLogoutSignal(1500);
  try {
    toFree.free();
  } catch (err) {
    console.warn('[wa-groups-csv] appState.client.free failed:', describeError(err));
  }
  appState.client = null;
  appState.loggingOut = false;
  setStatus('Done — companion device unlinked',
    'Your CSV is ready above. Reload the page to pair again.');
}

retryBtn.addEventListener('click', () => {
  if (!appState.client || appState.collecting || appState.fatal || appState.manualLogout) return;
  hideError();
  waitForShortSyncQuiet()
    .then(() => { if (!appState.fatal && appState.client) return collectGroupsAndMembers(); })
    .catch((err: unknown) => showError('Retry failed: ' + describeError(err), true));
});

copyBtn.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(appState.currentCsv);
    copyStatus.textContent = 'Copied';
  } catch (err) {
    copyStatus.textContent = 'Copy failed — use the download button instead';
  }
});

logoutBtn.addEventListener('click', async () => {
  if (!appState.client) return;
  appState.manualLogout = true;
  appState.loggingOut = true;
  logoutBtn.disabled = true;
  if (appState.qrTimer) { clearInterval(appState.qrTimer); appState.qrTimer = null; }
  const toFree = appState.client;
  appState.client = null;
  try { await toFree.logout(); } catch {}
  await waitForLogoutSignal(1500);
  try { toFree.free(); } catch {}
  appState.loggingOut = false;
  hideError();
  setStatus('Logged out — companion device unlinked', 'Reload the page to pair again.');
});

pairBtn.addEventListener('click', () => {
  pairBtn.hidden = true;
  startPairing();
});

export async function startPairing() {
  setStatus('Loading engine…', 'Inflating and initializing the WASM bridge');
  try {
    const wasmBytes = await inflateWasm(WASM_B64);
    initSync({ module: wasmBytes });
    initWasmEngine();
  } catch (err) {
    showError('Failed to initialize the WASM engine: ' + describeError(err), false);
    pairBtn.hidden = false;
    return;
  }

  setStatus('Connecting…', 'Scan the QR code with WhatsApp mobile');
  try {
    appState.client = await createWhatsAppClient(
      createTransport(),
      httpClient,
      { onEvent, onMessageBatch, onHistorySyncBatch },
    );
  } catch (err) {
    showError('Failed to create WhatsApp appState.client: ' + describeError(err), false);
    pairBtn.hidden = false;
    return;
  }
  await appState.client.setDeviceProps({ os: 'Members Extractor', platformType: 'CHROME' });
  appState.client.run();
}
