// Runs electron-builder with its cache and temp folders inside the project.
// NSIS can fail on non-ASCII paths, and a Chinese Windows user name puts both defaults on one.
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const root = path.join(import.meta.dirname, '..');
if (/[^\x20-\x7e]/.test(root)) {
  console.error(`项目路径含非英文字符，打包可能失败，请移到纯英文路径：${root}`);
  process.exit(1);
}
const cache = path.join(root, '.cache', 'electron-builder');
const tmp = path.join(root, '.cache', 'tmp');
for (const dir of [cache, tmp]) mkdirSync(dir, { recursive: true });
// electron-builder runs CommonJS tools from its cache; without this they inherit our "type": "module".
writeFileSync(path.join(root, '.cache', 'package.json'), '{ "type": "commonjs" }\n');

const cli = path.join(root, 'node_modules', 'electron-builder', 'cli.js');
const { status } = spawnSync(process.execPath, [cli, '--win', '--x64', '--publish', 'never'], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, ELECTRON_BUILDER_CACHE: cache, TEMP: tmp, TMP: tmp },
});
process.exit(status ?? 1);
