import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { resolveInside } from '../agent/workspace.ts';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.wasm': 'application/wasm',
};

/** Serves the project over HTTP on this computer only: ES modules do not load from file://. */
export async function serveProject(root: string, page: string, overlay?: Map<string, string>) {
  const pageDir = path.dirname(page);
  const server = createServer(async (req, res) => {
    try {
      if (!req.headers.host?.startsWith('127.0.0.1:')) throw new Error('unexpected host');
      const asked = decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname).slice(1) || 'index.html';
      // Build output such as dist/index.html refers to /assets/…, relative to its own folder.
      for (const candidate of [asked, path.join(pageDir, asked)]) {
        const file = await resolveInside(root, candidate);
        const body = overlay?.get(file.toLowerCase()) ?? (await readFile(file).catch(() => null));
        if (body === null) continue;
        res.writeHead(200, {
          'content-type': TYPES[path.extname(candidate).toLowerCase()] ?? 'application/octet-stream',
          'cache-control': 'no-store',
        });
        res.end(body);
        return;
      }
    } catch {
      // Falls through to 404.
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url: `${origin}/${page.split(/[\\/]/).map(encodeURIComponent).join('/')}`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
