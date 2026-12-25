// Starts the app with a throwaway profile and drives its window over the DevTools protocol.
import { spawn, spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function launch(exe, args, port, profile, extraEnv = {}) {
  const env = { ...process.env };
  // Windows variable names ignore case, but object keys do not.
  const replaced = new Set(Object.keys(extraEnv).map((k) => k.toLowerCase()));
  for (const k of Object.keys(env)) if (replaced.has(k.toLowerCase())) delete env[k];
  Object.assign(env, extraEnv);
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(exe, [...args, `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`], { stdio: 'ignore', env });
  const close = () => spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore' });
  try {
    const deadline = Date.now() + 30_000;
    let page;
    while (!page) {
      if (Date.now() > deadline) throw new Error('window did not appear within 30 s');
      await sleep(200);
      const targets = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json()).catch(() => []);
      page = targets.find((t) => t.type === 'page' && t.url.endsWith('index.html'));
    }
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    let id = 0;
    const send = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const mine = ++id;
        const timer = setTimeout(() => reject(new Error(`${method} timed out`)), 5000);
        const onMessage = (e) => {
          const m = JSON.parse(e.data);
          if (m.id !== mine) return;
          clearTimeout(timer);
          ws.removeEventListener('message', onMessage);
          m.error ? reject(new Error(m.error.message)) : resolve(m.result);
        };
        ws.addEventListener('message', onMessage);
        ws.send(JSON.stringify({ id: mine, method, params }));
      });
    const evaluate = async (expression) => {
      const r = await send('Runtime.evaluate', { expression, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    };
    const text = async () => (await evaluate('document.body?.innerText')) ?? '';
    const waitFor = async (pattern, ms = 10_000) => {
      const end = Date.now() + ms;
      for (;;) {
        const now = await text();
        if (pattern.test(now)) return now;
        if (Date.now() > end) throw new Error(`waited ${ms} ms for ${pattern}. Window shows:\n${now}`);
        await sleep(100);
      }
    };
    const screenshot = async (file) =>
      writeFileSync(file, Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    return { send, evaluate, text, waitFor, screenshot, close };
  } catch (e) {
    close();
    throw e;
  }
}
