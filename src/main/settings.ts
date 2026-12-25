import { app, safeStorage } from 'electron';
import { readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { SettingsInput, SettingsView } from '../shared/api.ts';

interface Stored {
  baseUrl: string;
  model: string;
  /** Encrypted with the Windows account's key (DPAPI), base64. */
  encryptedKey: string | null;
  workspace: string | null;
  strict: boolean;
  slow: boolean;
}

const DEFAULTS: Stored = {
  baseUrl: 'https://api.deepseek.com/anthropic',
  model: 'deepseek-flash',
  encryptedKey: null,
  workspace: null,
  strict: true,
  slow: false,
};

const file = () => path.join(app.getPath('userData'), 'settings.json');

function load(): Stored {
  try {
    return { ...DEFAULTS, ...(JSON.parse(readFileSync(file(), 'utf8')) as Partial<Stored>) };
  } catch {
    return { ...DEFAULTS };
  }
}

function save(next: Stored) {
  const tmp = `${file()}.tmp`;
  writeFileSync(tmp, JSON.stringify(next, null, 2));
  renameSync(tmp, file());
}

function decrypt(encrypted: string | null): string | null {
  if (!encrypted) return null;
  try {
    return safeStorage.decryptString(Buffer.from(encrypted, 'base64'));
  } catch {
    return null; // Copied from another computer or account: ask for the key again.
  }
}

const isDir = (p: string) => statSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false;

export function viewSettings(): SettingsView {
  const s = load();
  return {
    baseUrl: s.baseUrl,
    model: s.model,
    hasKey: decrypt(s.encryptedKey) !== null,
    workspace: s.workspace && isDir(s.workspace) ? s.workspace : null,
    strict: s.strict,
    slow: s.slow,
  };
}

export const readApiKey = () => decrypt(load().encryptedKey);

export function updateSettings(input: SettingsInput): SettingsView {
  const baseUrl = input.baseUrl.trim().replace(/\/+$/, '');
  const url = URL.parse(baseUrl);
  const local = url?.hostname === 'localhost' || url?.hostname === '127.0.0.1';
  if (!url || !(url.protocol === 'https:' || (url.protocol === 'http:' && local))) {
    throw new Error('接口地址必须以 https:// 开头');
  }
  const model = input.model.trim();
  if (!model) throw new Error('请填写模型名');
  const key = input.apiKey.trim();
  const next = { ...load(), baseUrl, model };
  if (key) {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('系统加密不可用，无法安全保存 API Key');
    next.encryptedKey = safeStorage.encryptString(key).toString('base64');
  }
  save(next);
  return viewSettings();
}

export function setOptions(o: Pick<SettingsView, 'strict' | 'slow'>): SettingsView {
  save({ ...load(), strict: Boolean(o.strict), slow: Boolean(o.slow) });
  return viewSettings();
}

export function setWorkspace(workspace: string): SettingsView {
  save({ ...load(), workspace });
  return viewSettings();
}
