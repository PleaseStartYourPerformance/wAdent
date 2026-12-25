import { BrowserWindow, session } from 'electron';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { describeStep, type Step } from '../../shared/plan.ts';
import { resolveInside } from '../agent/workspace.ts';
import type { BrowserRunner } from './checks.ts';
import { serveProject } from './static-server.ts';

const STEP_TIMEOUT = 5_000;
const CHECK_TIMEOUT = 60_000;
// Damaged pages often hang on purpose; the undamaged one has just passed in far less than this.
const QUICK_STEP_TIMEOUT = 2_000;
const QUICK_CHECK_TIMEOUT = 10_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Starts a dev-server command in the project and resolves once url answers, or rejects on timeout/exit.
 * The whole process tree is killed when the check ends.
 */
async function startServer(root: string, command: string, url: string, signal: AbortSignal, timeoutMs: number) {
  const script = [
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
    '$OutputEncoding = [Text.Encoding]::UTF8',
    "$ProgressPreference = 'SilentlyContinue'",
    command,
  ].join('\n');
  const child = spawn('powershell.exe', [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned',
    '-Command', '$s = $env:WADENT_SCRIPT; Remove-Item Env:WADENT_SCRIPT; Invoke-Expression $s',
  ], { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, WADENT_SCRIPT: script } });
  let output = '';
  for (const s of [child.stdout, child.stderr]) s.setEncoding('utf8').on('data', (c: string) => { output = (output + c).slice(-4000); });
  const kill = () => {
    signal.removeEventListener('abort', onAbort);
    spawn('taskkill.exe', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill());
  };
  function onAbort() { kill(); }
  signal.addEventListener('abort', onAbort, { once: true });
  const deadline = Date.now() + timeoutMs;
  try {
    for (;;) {
      if (signal.aborted) throw new Error('已停止');
      if (child.exitCode !== null) throw new Error(`开发服务器提前退出（退出码 ${child.exitCode}）\n${output}`);
      try {
        const r = await fetch(url, { signal: AbortSignal.timeout(2000) });
        if (r.status < 500) return { output, kill };
      } catch { /* not up yet */ }
      if (Date.now() > deadline) throw new Error(`开发服务器在 ${Math.round(timeoutMs / 1000)} 秒内没有就绪\n${output}`);
      await sleep(400);
    }
  } catch (e) {
    kill();
    throw e;
  }
}

const KEYS: Record<string, [code: number, text?: string]> = {
  Enter: [13, '\r'], Escape: [27], Tab: [9], Backspace: [8], Delete: [46], Space: [32, ' '],
  ArrowLeft: [37], ArrowUp: [38], ArrowRight: [39], ArrowDown: [40],
};

// Runs inside the page. Only elements a user could see are considered.
const FIND = `((sel, contains) => [...document.querySelectorAll(sel)].filter((e) => {
  const r = e.getBoundingClientRect();
  const text = e.innerText || e.value || e.textContent || '';
  return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden' && (!contains || text.includes(contains));
}))`;

/** Plays the steps in a hidden, isolated browser window with real mouse and keyboard events. */
export const runBrowserCheck: BrowserRunner = async (root, check, signal, options = {}) => {
  const { overlay, quick, slow, onLive, width = 1280 } = options;
  const height = width < 600 ? 844 : 800;

  // A check may boot a real dev server and open a URL; otherwise it opens a project file.
  const log: string[] = [];
  let server: { url: string; close(): void } | null = null;
  let devServer: { kill(): void } | null = null;
  let startUrl: string;
  let label: string;
  if (check.url && check.serve) {
    const ready = await startServer(root, check.serve, check.url, signal, (quick ? QUICK_CHECK_TIMEOUT : CHECK_TIMEOUT) * (slow ? 3 : 1));
    devServer = { kill: () => ready.kill() };
    startUrl = check.url;
    label = `启动 ${check.serve}，打开 ${check.url}`;
    const out = ready.output.trim();
    if (out) log.push(`（开发服务器输出：${out.slice(0, 1500)}）`);
  } else {
    const file = await resolveInside(root, check.page);
    if (!(await stat(file).catch(() => null))?.isFile()) return { passed: false, detail: `页面不存在：${check.page}` };
    server = await serveProject(root, path.relative(root, file), overlay);
    startUrl = server.url;
    label = `打开 ${check.page}`;
  }
  signal.throwIfAborted();
  // An in-memory profile per check: no logins, no storage left over from another check.
  const profile = session.fromPartition(`verify-${randomUUID()}`);
  profile.setPermissionRequestHandler((_wc, _permission, done) => done(false));
  profile.on('will-download', (e) => e.preventDefault());
  const win = new BrowserWindow({
    show: false,
    width,
    height,
    webPreferences: {
      session: profile, offscreen: true, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
    },
  });
  const wc = win.webContents;
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.setAudioMuted(true);
  let painted = 0;
  if (onLive) {
    wc.on('paint', (_e, _dirty, image) => {
      if (Date.now() - painted < 80) return;
      painted = Date.now();
      onLive({ check: check.name, image: `data:image/jpeg;base64,${image.resize({ width: 800 }).toJPEG(60).toString('base64')}` });
    });
  }

  const errors: string[] = [];
  let stuck = false;
  const cdp = (method: string, params: object = {}) => wc.debugger.sendCommand(method, params);
  const evaluate = async <T>(expression: string): Promise<T> => {
    const r = await cdp('Runtime.evaluate', { expression, returnByValue: true });
    if (r.exceptionDetails) {
      throw new Error((r.exceptionDetails.exception?.description ?? r.exceptionDetails.text).split('\n')[0]);
    }
    return r.result.value as T;
  };
  const find = (s: Step) => `${FIND}(${JSON.stringify(s.selector)}, ${JSON.stringify(s.contains ?? '')})`;

  /** Retries until the probe returns null (satisfied); otherwise throws its last explanation. */
  const until = async (probe: () => Promise<string | null>) => {
    const deadline = Date.now() + (quick ? QUICK_STEP_TIMEOUT : STEP_TIMEOUT);
    for (;;) {
      const problem = await probe().catch((e: Error) => e.message);
      if (problem === null) return;
      if (Date.now() > deadline) throw new Error(problem);
      await sleep(50);
    }
  };

  const click = async (s: Step) => {
    let at = { x: 0, y: 0 };
    await until(async () => {
      const p = await evaluate<{ x: number; y: number } | null>(
        `(() => { const e = ${find(s)}[0]; if (!e) return null; e.scrollIntoView({ block: 'center', behavior: 'instant' });
          const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`,
      );
      if (!p) return '找不到可见的元素';
      at = p;
      return null;
    });
    onLive?.({ check: check.name, at: { x: at.x / width, y: at.y / height } });
    if (slow) await sleep(450); // Lets the pointer shown to the user arrive first.
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at });
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...at, button: 'left', clickCount: 1 });
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at, button: 'left', clickCount: 1 });
  };

  const perform = async (s: Step): Promise<void> => {
    switch (s.action) {
      case 'click':
        return click(s);
      case 'type': {
        await click(s);
        // Pickers such as date do not take typed text, so their value is set directly.
        const direct = await evaluate<boolean>(`(() => { const e = ${find({ ...s, contains: undefined })}[0]; const v = ${JSON.stringify(s.value)};
          if (e instanceof HTMLInputElement && /^(date|time|month|week|datetime-local|color|range)$/.test(e.type)) {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(e, v);
            for (const t of ['input', 'change']) e.dispatchEvent(new Event(t, { bubbles: true }));
            return true;
          }
          document.activeElement?.select?.(); return false; })()`);
        if (direct) return;
        if (s.value) await cdp('Input.insertText', { text: s.value });
        else await perform({ action: 'press', value: 'Backspace' });
        return;
      }
      case 'press': {
        const [windowsVirtualKeyCode, text] = KEYS[s.value!]!;
        const key = s.value === 'Space' ? ' ' : s.value;
        const common = { key, code: s.value, windowsVirtualKeyCode };
        await cdp('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...common, text });
        await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...common });
        return;
      }
      case 'select':
        return until(() => evaluate(`(() => { const e = ${find(s)}[0]; if (!e) return '找不到可见的元素';
          const o = [...(e.options ?? [])].find((o) => o.value === ${JSON.stringify(s.value)} || o.text === ${JSON.stringify(s.value)});
          if (!o) return '没有这个选项'; e.value = o.value;
          for (const t of ['input', 'change']) e.dispatchEvent(new Event(t, { bubbles: true })); return null; })()`));
      case 'reload':
        await new Promise<void>((resolve) => {
          wc.once('did-finish-load', () => resolve());
          wc.reload();
        });
        return;
      case 'scroll':
        return until(() => evaluate(`(() => { const e = ${find(s)}[0]; if (!e) return '找不到可见的元素';
          e.scrollIntoView({ block: 'center', behavior: 'instant' }); return null; })()`));
      case 'wait': {
        const ms = Number(s.value);
        if (Number.isFinite(ms) && ms > 0) {
          if (ms > CHECK_TIMEOUT * 1000) throw new Error(`等待 ${ms} 毫秒太长了`);
          await sleep(ms);
          return;
        }
        // Wait for a selector (or text) to appear, up to the step timeout.
        if (!s.selector) return;
        const probe = `(() => { const e = ${find({ action: 'expect_visible', selector: s.selector!, contains: s.contains })}; return e.length ? null : '元素还没出现'; })()`;
        return until(() => evaluate(probe));
      }
      case 'expect_text':
        return until(() => evaluate(`(() => { const t = ${find(s)}.map((e) => e.innerText || e.value || e.textContent || '');
          if (t.some((x) => x.includes(${JSON.stringify(s.value)}))) return null;
          return t.length ? '实际显示：' + t.join(' | ').slice(0, 300) : '找不到可见的元素'; })()`));
      case 'expect_visible':
        return until(() => evaluate(`${find(s)}.length ? null : '找不到可见的元素'`));
      case 'expect_hidden':
        return until(() => evaluate(`${find(s)}.length ? '元素仍然可见' : null`));
      case 'expect_count':
        return until(() => evaluate(`(() => { const n = ${find(s)}.length; return n === ${s.count} ? null : '实际有 ' + n + ' 个'; })()`));
    }
  };

  const play = async () => {
    // DevTools commands hang until the window has a page, so give it an empty one first.
    await win.loadURL('about:blank');
    wc.debugger.attach('1.3');
    wc.debugger.on('message', (_e, method, params) => {
      if (method === 'Runtime.exceptionThrown') {
        const d = params.exceptionDetails;
        const where = d.url ? `（${path.posix.basename(new URL(d.url).pathname)} 第 ${d.lineNumber + 1} 行）` : '';
        errors.push(`${(d.exception?.description ?? d.text).split('\n')[0]}${where}`);
      } else if (method === 'Page.javascriptDialogOpening') {
        log.push(`· 页面弹窗“${params.message}”，已自动确认`);
        void cdp('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
      }
    });
    await cdp('Runtime.enable');
    await cdp('Page.enable');
    await cdp('Emulation.setFocusEmulationEnabled', { enabled: true });
    await win.loadURL(startUrl);
    for (const s of check.steps) {
      onLive?.({ check: check.name, step: describeStep(s) });
      if (slow) await sleep(350);
      try {
        await perform(s);
        log.push(`✓ ${describeStep(s)}`);
      } catch (e) {
        log.push(`✗ ${describeStep(s)}：${(e as Error).message}`);
        stuck = !s.action.startsWith('expect_');
        return false;
      }
      await sleep(50);
    }
    return true;
  };

  let timer: NodeJS.Timeout | undefined;
  let onAbort = () => {};
  try {
    const limit = quick ? QUICK_CHECK_TIMEOUT : CHECK_TIMEOUT * (slow ? 3 : 1);
    const work = play();
    work.catch(() => {}); // It may still fail after a timeout has already decided the result.
    const cut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`超过 ${limit / 1000} 秒未完成`)), limit);
      onAbort = () => reject(new Error('已停止'));
      signal.addEventListener('abort', onAbort, { once: true });
    });
    let passed = false;
    try {
      passed = await Promise.race([work, cut]);
    } catch (e) {
      log.push(`✗ ${(e as Error).message}`);
    }
    if (errors.length) log.push(...[...new Set(errors)].slice(0, 5).map((e) => `✗ 页面脚本报错：${e}`));
    if (options.text) {
      await sleep(300); // Lets the first render settle.
      const text = await evaluate<string>('document.body?.innerText ?? ""').catch(() => '');
      log.push(`可见文字：\n${text.slice(0, 4000) || '（没有文字）'}`);
    }
    if (quick) return { passed: passed && errors.length === 0, detail: '' };
    const shot = await Promise.race([wc.capturePage().catch(() => null), sleep(3000).then(() => null)]);
    return {
      passed: passed && errors.length === 0,
      detail: [label, ...log].join('\n'),
      screenshot: shot && !shot.isEmpty() ? `data:image/jpeg;base64,${shot.toJPEG(80).toString('base64')}` : undefined,
      ...(stuck && errors.length === 0 ? { stuck: true } : {}),
    };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
    if (!win.isDestroyed()) win.destroy();
    server?.close();
    devServer?.kill();
  }
};
