import { CSV_HEADER, appState, downloadLink, downloadPanel, csvPreview } from './core';

// --- CSV serialization ---

export function csvCell(value: unknown): string {
  let s = value === undefined || value === null ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  if (/[",\r\n]/.test(s)) s = '"' + s.replaceAll('"', '""') + '"';
  return s;
}
export function toCsv(rows: unknown[][]): string {
  const lines = [CSV_HEADER.join(',')];
  for (const row of rows) lines.push(row.map(csvCell).join(','));
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}
export function makeFilename(): string {
  const d = new Date();
  const stamp = [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, '0'),
    String(d.getDate()).padStart(2, '0'),
  ].join('-');
  return `whatsapp-groups-members-${stamp}.csv`;
}

export function isSandboxedIframe(): boolean {
  if (window.self === window.top) return false;
  try {
    void window.top.origin;
    return false;
  } catch {
    return true;
  }
}

export function deliverCsv(csv: string, filename: string, groupCount: number, memberCount: number): void {
  appState.currentCsv = csv;
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  setTimeout(() => URL.revokeObjectURL(url), 60000);

  let autoAttempted = false;
  try {
    if (typeof Blob !== 'function' || typeof URL?.createObjectURL !== 'function' ||
        !('download' in document.createElement('a'))) {
      throw new Error('Download API unavailable');
    }
    if (navigator.userActivation?.hasBeenActive === false) {
      throw new Error('No user activation');
    }
    if (isSandboxedIframe()) {
      throw new Error('Sandboxed iframe');
    }
    const a = document.createElement('a') as HTMLAnchorElement;
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    autoAttempted = true;
  } catch (err) {
    console.warn('[wa-groups-csv] auto-download blocked:', err?.message || err);
  }

  downloadLink.href = url;
  downloadLink.download = filename;
  downloadLink.textContent = `Download CSV (${groupCount} groups, ${memberCount} members)`;
  const fallbackNote = downloadPanel.querySelector('p');
  fallbackNote.textContent = autoAttempted
    ? 'If the file did not download automatically, click here.'
    : 'Automatic download was blocked — click here to save the CSV.';
  csvPreview.textContent = csv.length > 200000
    ? csv.slice(0, 200000) + '\n… (preview truncated)'
    : csv;
  downloadPanel.hidden = false;
}

