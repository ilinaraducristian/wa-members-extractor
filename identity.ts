import { selfGivenNames, savedNames, lidToPhone } from './core';
// --- Contact identity & name helpers ---

export function pick(obj: any, ...names: string[]): any {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const name of names) {
    const value = obj[name];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}
export function jidString(value: unknown): string {
  if (!value) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'object') {
    const v = value as { user?: string; server?: string };
    const user = v.user || '';
    const server = v.server || '';
    return user && server ? `${user}@${server}` : user;
  }
  return String(value);
}
export function splitJid(value: unknown): { user: string; server: string } {
  const s = jidString(value);
  const at = s.indexOf('@');
  const rawUser = at >= 0 ? s.slice(0, at) : s;
  const server = at >= 0 ? s.slice(at + 1).toLowerCase() : '';
  return { user: rawUser.split(':')[0].replace(/^\+/, ''), server };
}
export function phoneDigits(value: unknown): string {
  const { user, server } = splitJid(value);
  if (server === 'lid') return '';
  return /^\d{6,15}$/.test(user) ? user : '';
}
export function contactKey(value: unknown): string {
  const { user, server } = splitJid(value);
  if (!user) return '';
  if (server === 'lid') return 'lid:' + user;
  if (/^\d{6,15}$/.test(user)) return user;
  return 'raw:' + jidString(value);
}
export function keysFor(...values: unknown[]): string[] {
  const keys: string[] = [];
  for (const value of values) {
    const key = contactKey(value);
    if (!key) continue;
    const resolved = key.startsWith('lid:') ? (lidToPhone.get(key) || key) : key;
    for (const candidate of [resolved, key]) {
      if (candidate && !keys.includes(candidate)) keys.push(candidate);
    }
  }
  return keys;
}
export function learnLidPn(lid: unknown, pn: unknown): void {
  const lidKey = contactKey(lid);
  const digits = phoneDigits(pn);
  if (!lidKey || !lidKey.startsWith('lid:') || !digits || lidToPhone.get(lidKey) === digits) return;
  lidToPhone.set(lidKey, digits);
  for (const map of [selfGivenNames, savedNames]) {
    const lidName = map.get(lidKey);
    if (lidName && !map.has(digits)) map.set(digits, lidName);
  }
}
export function rememberIdentity(...values: unknown[]): void {
  let lid = '', pn = '';
  for (const value of values) {
    const key = contactKey(value);
    if (key && key.startsWith('lid:')) lid = key;
    const digits = phoneDigits(value);
    if (digits) pn = digits;
  }
  if (lid && pn) learnLidPn(lid, pn);
}
export function storeName(map: Map<string, string>, values: unknown[], name: unknown): void {
  if (!name) return;
  const text = String(name).trim();
  if (!text) return;
  for (const key of keysFor(...values)) map.set(key, text);
}
export function lookupName(map: Map<string, string>, keys: string[]): string {
  for (const key of keys) {
    const value = map.get(key);
    if (value) return value;
  }
  return '';
}
