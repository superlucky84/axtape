import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const extSrcDir = path.join(rootDir, 'extension');
const extDistDir = path.join(rootDir, 'dist', 'extension');

await mkdir(extDistDir, { recursive: true });

// 1. Sync manifest.json version with package.json (Chrome MV3 requires 1-4 dot-separated ints)
const pkg = JSON.parse(await readFile(path.join(rootDir, 'package.json'), 'utf8'));
const manifest = JSON.parse(await readFile(path.join(extSrcDir, 'manifest.json'), 'utf8'));
const chromeVersion = String(pkg.version || '0.2.0').split('-')[0] || '0.2.0';
manifest.version = chromeVersion;
await writeFile(path.join(extDistDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

// 2. Bundle background service worker (ESM) and content/popup scripts (IIFE)
await Promise.all([
  build({
    entryPoints: [path.join(extSrcDir, 'src', 'background.ts')],
    outfile: path.join(extDistDir, 'background.js'),
    bundle: true,
    format: 'esm',
    target: 'es2022',
  }),
  build({
    entryPoints: [path.join(extSrcDir, 'src', 'content-relay.ts')],
    outfile: path.join(extDistDir, 'content-relay.js'),
    bundle: true,
    format: 'iife',
    target: 'es2022',
  }),
  build({
    entryPoints: [path.join(extSrcDir, 'src', 'main-bootstrap.ts')],
    outfile: path.join(extDistDir, 'main-bootstrap.js'),
    bundle: true,
    format: 'iife',
    target: 'es2022',
  }),
  build({
    entryPoints: [path.join(extSrcDir, 'src', 'popup.ts')],
    outfile: path.join(extDistDir, 'popup.js'),
    bundle: true,
    format: 'iife',
    target: 'es2022',
  }),
]);

// 3. Copy popup static assets and shared client-bundle.js
await Promise.all([
  copyFile(path.join(extSrcDir, 'src', 'popup.html'), path.join(extDistDir, 'popup.html')),
  copyFile(path.join(extSrcDir, 'src', 'popup.css'), path.join(extDistDir, 'popup.css')),
  copyFile(
    path.join(rootDir, 'dist', 'core', 'client-bundle.js'),
    path.join(extDistDir, 'client-bundle.js'),
  ),
]);

console.log(`Built MV3 extension -> ${path.relative(rootDir, extDistDir)} (v${chromeVersion})`);
