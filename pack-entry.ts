import { initSync, initWasmEngine, createWhatsAppClient, decodeProto } from '@oxidezap/whatsapp-rust-bridge/host';
import { encode, toSvg, QrCapacityError } from '@forgesworn/qr';

(globalThis as any).__WA = {
  initSync, initWasmEngine, createWhatsAppClient, decodeProto,
  qrEncode: encode, qrToSvg: toSvg, QrCapacityError,
};
