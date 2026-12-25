// Renders build/icon.svg to build/icon.png. Run: npx electron scripts/icon/main.cjs
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const dir = path.join(__dirname, '..', '..', 'build');
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 512, height: 512, frame: false, transparent: true, webPreferences: { offscreen: true } });
  const svg = fs.readFileSync(path.join(dir, 'icon.svg'), 'utf8');
  await win.loadURL(`data:text/html,${encodeURIComponent(`<style>body{margin:0}svg{display:block;width:512px;height:512px}</style>${svg}`)}`);
  await new Promise((r) => setTimeout(r, 300));
  fs.writeFileSync(path.join(dir, 'icon.png'), (await win.capturePage()).resize({ width: 512, height: 512 }).toPNG());
  app.exit(0);
});
