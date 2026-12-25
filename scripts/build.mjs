import { build } from 'esbuild';
import { cp, rm } from 'node:fs/promises';
import path from 'node:path';

process.chdir(path.join(import.meta.dirname, '..'));
await rm('dist', { recursive: true, force: true });

const common = { bundle: true, minify: true, logLevel: 'warning' };
await Promise.all([
  build({
    ...common,
    entryPoints: { main: 'src/main/main.ts', preload: 'src/main/preload.ts' },
    outdir: 'dist',
    platform: 'node',
    format: 'cjs',
    outExtension: { '.js': '.cjs' },
    external: ['electron'],
  }),
  build({
    ...common,
    entryPoints: { app: 'src/renderer/app.tsx', style: 'src/renderer/style.css' },
    outdir: 'dist/renderer',
    platform: 'browser',
    format: 'iife',
    define: { 'process.env.NODE_ENV': '"production"' },
  }),
]);
await cp('src/renderer/index.html', 'dist/renderer/index.html');
console.log('build ok');
