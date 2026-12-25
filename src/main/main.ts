import { app, BrowserWindow, dialog, ipcMain, Menu } from 'electron';
import { mkdirSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AppInfo, ApprovalAnswer, SettingsInput } from '../shared/api.ts';
import { Session } from './session.ts';
import { readRecords } from './record.ts';
import { setOptions, setWorkspace, updateSettings, viewSettings } from './settings.ts';

// Lets tests use a throwaway profile instead of the user's real settings.
const profile = app.commandLine.getSwitchValue('user-data-dir');
if (profile) app.setPath('userData', profile);

let win: BrowserWindow | null = null;
const session = new Session((event) => {
  if (win && !win.isDestroyed()) win.webContents.send('agent:event', event);
}, app.getPath('userData'));

function createWindow() {
  win = new BrowserWindow({
    width: 1200,
    height: 780,
    minWidth: 760,
    minHeight: 560,
    show: false,
    backgroundColor: '#14161a',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  const created = win;
  created.on('closed', () => {
    session.stop(); // A verification window may still be open.
    app.quit();
  });
  created.once('ready-to-show', () => created.show());
  // The UI is a local page only: never navigate away or open extra windows.
  created.webContents.on('will-navigate', (e) => e.preventDefault());
  created.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  void created.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

ipcMain.handle(
  'app:info',
  (): AppInfo => ({
    version: app.getVersion(),
    electron: process.versions.electron ?? '',
    node: process.versions.node,
    chrome: process.versions.chrome ?? '',
  }),
);
ipcMain.handle('settings:get', () => viewSettings());
ipcMain.handle('settings:save', (_e, input: SettingsInput) => updateSettings(input));
ipcMain.handle('settings:options', (_e, options: Parameters<typeof setOptions>[0]) => setOptions(options));
ipcMain.handle('guard:list', () => session.listGuards());
ipcMain.handle('guard:remove', (_e, name: string) => session.removeGuard(name));
ipcMain.handle('records:get', () => readRecords(path.join(app.getPath('userData'), 'records.jsonl')));
ipcMain.handle('workspace:pick', async () => {
  if (session.busy) throw new Error('请先停止当前任务');
  const picked = await dialog.showOpenDialog(win!, {
    title: '选择项目文件夹',
    properties: ['openDirectory', 'createDirectory'],
  });
  const folder = picked.filePaths[0];
  if (picked.canceled || !folder || folder === viewSettings().workspace) return viewSettings();
  session.reset(); // History refers to files of the previous project.
  return setWorkspace(folder);
});
ipcMain.handle('agent:send', (_e, text: string) => session.send(text));
ipcMain.handle('agent:stop', () => session.stop());
ipcMain.handle('agent:reset', () => session.reset());
ipcMain.handle('agent:answer', (_e, id: string, answer: ApprovalAnswer) => session.answer(id, answer));

ipcMain.handle('agent:rollback', () => session.rollback());
ipcMain.handle('report:export', async () => {
  const report = session.getReport();
  const { canceled, filePath } = await dialog.showSaveDialog(win!, {
    title: '导出验收报告',
    defaultPath: path.join(app.getPath('documents'), 'wAdent-验收报告.html'),
    filters: [{ name: '网页', extensions: ['html'] }],
  });
  if (canceled || !filePath) return null;
  await writeFile(filePath, report);
  return filePath;
});

/** Offers this app's own Node.js to commands, last on PATH so that an installed one wins. */
function provideNode() {
  const bin = path.join(app.getPath('userData'), 'bin');
  mkdirSync(bin, { recursive: true });
  // The path goes through a variable because batch files cannot safely contain non-ASCII paths.
  writeFileSync(path.join(bin, 'node.cmd'), '@set ELECTRON_RUN_AS_NODE=1\r\n@"%WADENT_EXE%" %*\r\n');
  process.env.WADENT_EXE = process.execPath;
  process.env.PATH = `${process.env.PATH ?? ''};${bin}`;
}

// Verification opens and closes its own windows; only the main window ends the app.
app.on('window-all-closed', () => {});
void app.whenReady().then(() => {
  Menu.setApplicationMenu(null);
  provideNode();
  createWindow();
});
