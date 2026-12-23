import { runInNewContext } from 'node:vm';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { build } from 'esbuild';
import { mkdir, readFile, writeFile, rm, cp } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import assert from 'node:assert/strict';
import { dirname } from 'node:path';
import { check } from '../internal/i18n/check.mjs';
await check();
await build({ entryPoints: ['web/terminal/runtime.ts'], bundle: true, format: 'iife', globalName: 'tuxeeEngine', platform: 'browser', target: 'es2015', minify: true, outfile: 'internal/terminal/engine.js', banner: { js: 'globalThis.TextEncoder = class { encode(s) { return new Uint8Array(__encodeUTF8(s)); } };' } });
// Keep the native engine's defaults and widths tied to the exact runtime bundle.
// Only the empty template is needed: Go supplies the actual cell arrays.
const runtime = runInNewContext(`${await readFile('internal/terminal/engine.js', 'utf8')}; tuxeeEngine`, {
  process: { title: "tuxee" }, setTimeout, clearTimeout, performance, __encodeUTF8: s => Buffer.from(s),
});
runtime.init(2, 1);
let template;
await runtime.checkpoint((prefix, _lines, middle, _alternate, suffix) => {
  template = JSON.parse(`${prefix}[]${middle}[]${suffix}`);
});
await runtime.close();
const widths = [];
new Unicode11Addon().activate({ unicode: { register(provider) {
  assert.equal(provider.version, '11');
  for (let cp = 0; cp <= 0x10ffff; cp++) {
    const width = provider.wcwidth(cp);
    if (widths.at(-1)?.[1] !== width) widths.push([cp, width]);
  }
} } });
assert.ok(widths.length);
await writeFile('internal/terminal/native.json', JSON.stringify({template, widths}));
await rm('web/dist', { recursive: true, force: true });
await mkdir('web/dist', { recursive: true });
const bundle = await build({ entryPoints: ['web/app.ts'], bundle: true, format: 'esm', platform: 'browser', target: 'es2022', minify: true, outdir: 'web/dist', write: false, metafile: true, legalComments: 'eof', loader: { '.webp': 'file', '.svg': 'file', '.worklet.js': 'file' }, assetNames: 'assets/[name]-[hash]', publicPath: './' });
assert.ok(Object.values(bundle.metafile.outputs).every(output => output.imports.every(imported => !imported.external || imported.kind === 'url-token' && imported.path.startsWith('data:'))), 'frontend must have no external runtime imports');
// The dark vertical logo ships once, under the login page's fixed name.
const loginLogo = bundle.outputFiles.find(file => /[\\/]tuxee-logo-vertical-[A-Z0-9]+\.webp$/.test(file.path));
const sharedLogo = text => text.replaceAll(`./assets/${loginLogo.path.split(/[\\/]/).pop()}`, './login-logo.webp');
for (const file of bundle.outputFiles.filter(file => file !== loginLogo && !file.path.endsWith('/app.js') && !file.path.endsWith('/app.css'))) {
    await mkdir(dirname(file.path), { recursive: true });
    await writeFile(file.path, file.contents);
}
const script = sharedLogo(bundle.outputFiles.find(file => file.path.endsWith('/app.js')).text).replace(/<\/script/gi, '<\\/script');
const styles = sharedLogo(bundle.outputFiles.find(file => file.path.endsWith('/app.css')).text);
const source = await readFile('web/index.html', 'utf8');
const html = source.replace('<!-- tuxee:styles -->', () => `<style>${styles}</style>`).replace('<!-- tuxee:script -->', () => `<script type="module">${script}</script>`);
assert.ok(!/<(?:script|link)[^>]+(?:src|href)=["']https?:/i.test(html), 'frontend must not load external assets');
await writeFile('web/dist/index.html', html);
await writeFile('web/dist/script-csp.txt', createHash('sha256').update(script).digest('base64'));
// Anonymous bytes must not change with esbuild, dependencies or the application bundle.
const loginScript = await readFile('web/login/login.js', 'utf8');
const loginStyles = await readFile('web/login/login.css', 'utf8');
const loginSource = await readFile('web/login/index.html', 'utf8');
await writeFile('web/dist/login.html', loginSource.replace('<!-- tuxee:styles -->', () => `<style>${loginStyles}</style>`).replace('<!-- tuxee:script -->', () => `<script type="module">${loginScript}</script>`));
await writeFile('web/dist/login-csp.txt', createHash('sha256').update(loginScript).digest('base64'));
await cp('web/tuxee-logo-vertical.webp', 'web/dist/login-logo.webp');
await build({ entryPoints: ['web/sw.js'], bundle: true, minify: true, target: 'es2022', outfile: 'web/dist/sw.js' });
for (const asset of ['favicon.png', 'social-preview.jpg']) await cp(`web/${asset}`, `web/dist/${asset}`);
await cp('third_party', 'web/dist/licenses', { recursive: true, filter: source => !source.endsWith('AGENTS.md') });
await cp('THIRD_PARTY_NOTICES.md', 'web/dist/licenses/THIRD_PARTY_NOTICES.md');
console.log(`Local frontend: ${Math.round(Buffer.byteLength(html) / 1024)} KB, ${Math.round(gzipSync(html).length / 1024)} KB gzip; no CDN assets.`);
