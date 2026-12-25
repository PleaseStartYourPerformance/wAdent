// Checks that a built exe starts and renders its UI.
// Usage: node scripts/smoke.mjs <exe> <port> <screenshot.png>
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { launch } from './cdp.mjs';

const [exe, port, png] = process.argv.slice(2);
const started = Date.now();
let app;
let code = 0;
try {
  app = await launch(exe, [], port, mkdtempSync(path.join(tmpdir(), 'wadent-smoke-')));
  // The version line comes through main -> preload -> renderer, so it proves the whole chain.
  await app.waitFor(/Electron \d+/);
  await app.screenshot(png);
  console.log(`PASS ${path.basename(exe)} in ${Date.now() - started} ms`);
} catch (e) {
  code = 1;
  console.error(`FAIL ${path.basename(exe)}: ${e.message}`);
} finally {
  app?.close();
}
process.exit(code);
