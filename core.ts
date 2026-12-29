import type { WasmWhatsAppClient } from '@oxidezap/whatsapp-rust-bridge/host';

export const WASM_B64 = "__WASM_B64__";

export const QUERY_GAP_MS = 1000;
export const RATE_LIMIT_WAIT_MS = 5000;
export const MAX_CONSECUTIVE_429 = 3;
export const CONNECTED_CAP_MS = 180000;
export const SYNC_BARRIER_CAP_MS = 120000;
export const SYNC_QUIET_MS = 4000;
export const MIN_SYNC_SETTLE_MS = 10000;
export const OFFLINE_PREVIEW_GRACE_MS = 5000;

export const CSV_HEADER = ['group', 'phone_number', 'self_given_name', 'name'];

// Names learned from contact/push-name sync metadata, keyed by phone digits or 'lid:<user>'.
export const selfGivenNames = new Map<string, string>(); // name the contact gave themselves (push name)
export const savedNames = new Map<string, string>();     // name given by this account's user (saved contact)
export const lidToPhone = new Map<string, string>();     // 'lid:<user>' -> phone digits

export const el = (id: string): HTMLElement => document.getElementById(id) as HTMLElement;
export const statusEl: HTMLElement = el('status');
export const detailEl: HTMLElement = el('detail');
export const pairBtn: HTMLButtonElement = el('pair-btn') as HTMLButtonElement;
export const qrPanel: HTMLElement = el('qr-panel');
export const qrImg: HTMLImageElement = el('qr-img') as HTMLImageElement;
export const qrCountdown: HTMLElement = el('qr-countdown');
export const progressPanel: HTMLElement = el('progress-panel');
export const progressEl: HTMLElement = el('progress');
export const rowcountEl: HTMLElement = el('rowcount');
export const errorBanner: HTMLElement = el('error-banner');
export const errorText: HTMLElement = el('error-text');
export const retryBtn: HTMLButtonElement = el('retry-btn') as HTMLButtonElement;
export const downloadPanel: HTMLElement = el('download-panel');
export const downloadLink: HTMLAnchorElement = el('download-link') as HTMLAnchorElement;
export const csvPreview: HTMLElement = el('csv-preview');
export const copyBtn: HTMLButtonElement = el('copy-btn') as HTMLButtonElement;
export const copyStatus: HTMLElement = el('copy-status');
export const logoutBtn: HTMLButtonElement = el('logout-btn') as HTMLButtonElement;

export interface AppState {
  client: WasmWhatsAppClient | null;
  collecting: boolean;
  fatal: boolean;
  manualLogout: boolean;
  loggingOut: boolean;
  qrTimer: ReturnType<typeof setInterval> | null;
  currentCsv: string;
  logoutSawDisconnected: boolean;
}
export const appState: AppState = {
  client: null,
  collecting: false,
  fatal: false,
  manualLogout: false,
  loggingOut: false,
  qrTimer: null,
  currentCsv: '',
  logoutSawDisconnected: false,
};
const logoutWaiters = new Set<(type: string) => void>();

export function log(message: string): void {
  console.log('[wa-groups-csv]', message);
}
export function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve: () => void) => setTimeout(resolve, ms));
}
export function notifyLogoutWaiters(type: string): void {
  if (type === 'disconnected') appState.logoutSawDisconnected = true;
  for (const fn of Array.from(logoutWaiters)) fn(type);
}
export function waitForLogoutSignal(timeoutMs: number): Promise<string> {
  if (appState.logoutSawDisconnected) return Promise.resolve('disconnected');
  return new Promise<string>((resolve: (value: string) => void) => {
    let timer: ReturnType<typeof setTimeout>;
    const onSignal = (type: string) => {
      if (type !== 'logged_out' && type !== 'disconnected') return;
      clearTimeout(timer);
      logoutWaiters.delete(onSignal);
      resolve(type);
    };
    timer = setTimeout(() => {
      logoutWaiters.delete(onSignal);
      resolve('timeout');
    }, timeoutMs);
    logoutWaiters.add(onSignal);
  });
}
export function setStatus(text: string, detail: string = ''): void {
  statusEl.textContent = text;
  detailEl.textContent = detail;
}
export function showError(text: string, showRetry: boolean): void {
  errorText.textContent = text;
  errorBanner.hidden = false;
  retryBtn.hidden = !showRetry;
}
export function hideError(): void {
  errorBanner.hidden = true;
  retryBtn.hidden = true;
  errorText.textContent = '';
}
export function describeError(err: any): string {
  if (!err) return 'unknown error';
  if (err.kind === 'server') {
    return `server ${err.serverCode}${err.serverText ? ' ' + err.serverText : ''}`;
  }
  if (err.kind) {
    const extra = err.reason || err.message || err.field || '';
    return extra ? `${err.kind}: ${extra}` : err.kind;
  }
  return String(err);
}
export function is429(err: any): boolean {
  return !!err && err.kind === 'server' &&
    (err.serverCode === 429 || err.serverText === 'rate-overlimit');
}

