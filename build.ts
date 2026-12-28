const built = await Bun.build({
  entrypoints: ['pack-entry.ts'],
  bundle: true,
  format: 'esm',
  target: 'browser',
  minify: true,
  write: false,
});
if (!built.success) throw new Error(built.logs.map(String).join('\n'));
const js = (await built.outputs[0].text()).replaceAll('</script', '<\\/script');

const wasm = await Bun.file('node_modules/@oxidezap/whatsapp-rust-bridge/dist/whatsapp_rust_bridge_bg.wasm').bytes();
const wasmB64 = Buffer.from(Bun.gzipSync(wasm, { level: 9 })).toString('base64');

const html = (await Bun.file('template.html').text())
  .replace('/*__BRIDGE_JS__*/', () => js)                   // function form avoids `$&` interpretation
  .replace('"__WASM_B64__"', () => JSON.stringify(wasmB64));
await Bun.write('dist/index.html', html);
console.log(`Wrote index.html (${(Buffer.byteLength(html) / 1024 / 1024).toFixed(2)} MiB)`);
