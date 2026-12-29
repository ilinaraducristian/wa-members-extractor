import type { JsTransportCallbacks, JsTransportHandle, JsHttpClientConfig } from '@oxidezap/whatsapp-rust-bridge/host';

export async function inflateWasm(b64: string): Promise<Uint8Array> {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  if (typeof DecompressionStream === 'function') {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  // Fallback when DecompressionStream is unavailable: plain atob bytes.
  return bytes;
}

export function createTransport(): JsTransportCallbacks {
  let activeWs: WebSocket | null = null;
  let disconnectTarget: WebSocket | null = null;
  const wsUrl = new URLSearchParams(location.search).get('ws') || 'wss://web.whatsapp.com/ws/chat';

  function detach(ws: WebSocket): void {
    ws.onopen = null;
    ws.onmessage = null;
    ws.onclose = null;
    ws.onerror = null;
  }

  return {
    connect(handle: JsTransportHandle) {
      // The core may call connect() before the previous disconnect() completes.
      // Remember the old socket as the disconnect() target; never close the new one.
      disconnectTarget = activeWs;
      if (activeWs) detach(activeWs);

      const ws = new WebSocket(wsUrl);
      ws.binaryType = 'arraybuffer';
      activeWs = ws;

      return new Promise<void>((resolve: () => void, reject: (reason?: unknown) => void) => {
        let settled = false;
        ws.addEventListener('open', () => {
          if (activeWs !== ws) {
            if (!settled) { settled = true; resolve(); }
            return;
          }
          settled = true;
          handle.onConnected();
          resolve();
        });
        ws.addEventListener('message', (ev: MessageEvent) => {
          if (activeWs !== ws) return;
          const data = ev.data instanceof ArrayBuffer
            ? new Uint8Array(ev.data)
            : ArrayBuffer.isView(ev.data)
              ? new Uint8Array(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength)
              : null;
          if (data) handle.onData(data);
        });
        ws.addEventListener('close', () => {
          if (activeWs !== ws) return;
          handle.onDisconnected();
          if (!settled) { settled = true; reject(new Error('WebSocket closed before open')); }
        });
        ws.addEventListener('error', () => {
          if (activeWs !== ws) return;
          if (!settled) { settled = true; reject(new Error('WebSocket error')); }
        });
      });
    },
    send(data: Uint8Array) {
      if (activeWs && activeWs.readyState === WebSocket.OPEN) {
        activeWs.send(data);
      }
    },
    disconnect() {
      const toClose = disconnectTarget ?? activeWs;
      disconnectTarget = null;
      if (toClose === activeWs) activeWs = null;
      if (toClose) {
        detach(toClose);
        try { toClose.close(); } catch {}
      }
    },
  };
}

export const httpClient: JsHttpClientConfig = {
  async execute(url: string, method: string, headers: Record<string, string>, body: Uint8Array | null) {
    const res = await fetch(url, {
      method,
      headers,
      body: (body ?? undefined) as BodyInit,
      redirect: 'error',
    });
    return { statusCode: res.status, body: new Uint8Array(await res.arrayBuffer()) };
  },
};
