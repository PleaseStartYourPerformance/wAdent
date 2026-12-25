import { spawn } from 'node:child_process';
import { ToolError } from './workspace.ts';

const MAX_OUTPUT = 30_000;

/** Keeps the start and the end, where commands put the useful parts. */
export function clip(text: string, max = MAX_OUTPUT): string {
  if (text.length <= max) return text;
  const half = Math.floor(max / 2);
  return `${text.slice(0, half)}\n…（中间省略 ${text.length - half * 2} 个字符）…\n${text.slice(-half)}`;
}

export interface CommandResult {
  exitCode: number | null;
  output: string;
  ended: 'exit' | 'timeout' | 'stopped';
}

/** Runs one PowerShell command and kills its whole process tree on timeout or stop. */
export async function runCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<CommandResult> {
  const script = [
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
    '$OutputEncoding = [Text.Encoding]::UTF8',
    "$ProgressPreference = 'SilentlyContinue'",
    command,
    'if ($?) { exit 0 }; if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1',
  ].join('\n');

  if (script.length > 30_000) throw new ToolError('命令太长，请写成脚本文件再执行');

  return new Promise((resolve, reject) => {
    const child = spawn(
      'powershell.exe',
      [
        '-NoLogo', '-NoProfile', '-NonInteractive',
        '-ExecutionPolicy', 'RemoteSigned',
        // Passed through the environment: it avoids quoting, and -EncodedCommand would print errors as XML.
        '-Command', '$s = $env:WADENT_SCRIPT; Remove-Item Env:WADENT_SCRIPT; Invoke-Expression $s',
      ],
      { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, WADENT_SCRIPT: script } },
    );

    let head = '';
    let tail = '';
    let dropped = 0;
    const collect = (chunk: string) => {
      const room = MAX_OUTPUT / 2 - head.length;
      head += chunk.slice(0, Math.max(0, room));
      tail += chunk.slice(Math.max(0, room));
      const extra = tail.length - MAX_OUTPUT / 2;
      if (extra > 0) {
        dropped += extra;
        tail = tail.slice(extra);
      }
    };
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', collect);

    let ended: CommandResult['ended'] = 'exit';
    const kill = (why: 'timeout' | 'stopped') => {
      ended = why;
      spawn('taskkill.exe', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore' })
        .on('error', () => child.kill());
    };
    const timer = setTimeout(() => kill('timeout'), timeoutMs);
    const onAbort = () => kill('stopped');
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();

    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    };
    let settled = false;
    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      const gap = dropped ? `\n…（中间省略 ${dropped} 个字符）…\n` : '';
      resolve({ exitCode, output: (head + gap + tail).trim(), ended });
    };
    child.on('error', (e) => {
      cleanup();
      reject(e);
    });
    child.on('close', finish);
    // A background process can hold the pipes open after the command itself has ended.
    child.on('exit', (code) => setTimeout(() => finish(code), 1000));
  });
}
