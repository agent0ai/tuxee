import { appPage } from './app-page.mjs';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { chmod, chown, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';

// Wallpapers and glass: Settings picker, uploads in the account's state folder, live preview,
// saved visuals, sandboxed SVG serving, glass surfaces (including the drag landing marker) and Fast mode.
const run = (command, args, input) => {
    const result = spawnSync(command, args, { input, encoding: 'utf8' });
    assert.equal(result.status, 0, `${command}: ${result.stderr}`);
    return result.stdout.trim();
};
const waitFor = async (check, label) => {
    for (let i = 0; i < 200; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 50)); }
    throw Error(label);
};
assert.equal(process.getuid(), 0, 'requires an isolated test account');
const home = await mkdtemp('/tmp/tuxee-wallpaper-user-'), user = `tuxee-wal-${process.pid}`;
run('useradd', ['-M', '-d', home, '-s', '/bin/bash', '-c', 'Tuxee prototype test', user]);
const fields = run('getent', ['passwd', user]).split(':');
assert.equal(fields[4], 'Tuxee prototype test');
await chown(home, Number(fields[2]), Number(fields[3]));
const password = randomBytes(24).toString('base64url');
run('chpasswd', [], `${user}:${password}\n`);
const state = await mkdtemp('/tmp/tuxee-wallpaper-server-');
await chmod(state, 0o755); await copyFile(process.env.TUXEE_TEST_BINARY || './bin/tuxee', state + '/tuxee'); await chmod(state + '/tuxee', 0o755);
const fixtures = await mkdtemp('/tmp/tuxee-wallpaper-fixtures-');
// A minimal valid PNG and an SVG whose script must never run.
await writeFile(fixtures + '/photo.png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgaPj/HwAFAwJ/l0kWqQAAAABJRU5ErkJggg==', 'base64'));
await writeFile(fixtures + '/script.svg', '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 6"><rect width="10" height="6" fill="#0b6"/><script>alert(1)</script></svg>');
await writeFile(fixtures + '/notes.txt', 'not an image');
const server = spawn(state + '/tuxee', ['serve', '--http', '--bind', '127.0.0.1:0', '--state', state + '/state'], { stdio: ['ignore', 'pipe', 'pipe'] });
const stopped = new Promise(resolve => server.once('exit', resolve));
await mkdir('test-results/wallpapers', { recursive: true });
let browser;
try {
    const base = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Error('server startup timed out')), 10000);
        server.stdout.on('data', data => { const match = String(data).match(/listening at (http:\/\/\S+)/); if (match) { clearTimeout(timer); resolve(match[1]); } });
        server.once('exit', () => { clearTimeout(timer); reject(Error('server exited')); });
    });
    browser = await chromium.launch({ executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
    const session = async (options = {}) => {
        const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        if (options.fast) await context.addInitScript(() => localStorage.setItem('tuxee-fast-mode', '1'));
        const login = await context.request.post(base + '/api/login', { data: { username: user, password }, headers: { 'X-Tuxee-Client': 'web' } });
        assert.equal(login.status(), 200);
        const csrf = (await login.json()).csrf;
        const api = (path, method = 'GET', data) => context.request.fetch(base + '/api' + path, { method, data, headers: { 'X-Tuxee-CSRF': csrf, 'X-Tuxee-Client': 'web' } });
        const page = await appPage(context); page.setDefaultTimeout(10000);
        const errors = []; page.on('pageerror', error => errors.push(error.message));
        page.on('dialog', dialog => { errors.push(`dialog: ${dialog.message()}`); void dialog.dismiss(); });
        await page.goto(base);
        await page.locator('.panel .xterm').first().waitFor();
        return { context, page, api, errors, shot: name => page.screenshot({ path: `test-results/wallpapers/${name}.png`, animations: 'disabled' }) };
    };
    const { context, page, api, errors, shot } = await session();
    const saved = async () => (await (await api('/me')).json()).settings;
    const root = (name) => page.evaluate(name => document.documentElement.hasAttribute(name), name);
    const openSettings = async () => {
        await page.getByRole('button', { name: 'Tuxee menu', exact: true }).click();
        await page.getByRole('menuitem', { name: 'Settings', exact: true }).click();
        const dialog = page.getByRole('dialog', { name: 'Settings', exact: true });
        await dialog.locator('.wallpaper-upload').waitFor();
        return dialog;
    };
    const upload = async (dialog, file) => {
        const chooser = page.waitForEvent('filechooser');
        await dialog.locator('.wallpaper-upload').click();
        await (await chooser).setFiles(file);
    };

    // The section follows Panel position: None, three built-ins, then the upload tile.
    let dialog = await openSettings();
    const order = await dialog.locator('form > *').evaluateAll(nodes => nodes.map(node => node.querySelector(':scope > .settings-label, :scope > legend')?.textContent || node.tagName));
    assert.deepEqual(order.slice(order.indexOf('Panel position'), order.indexOf('Panel position') + 4), ['Panel position', 'HR', 'Wallpaper', 'HR']);
    assert.deepEqual(await dialog.locator('.wallpaper-picker input').evaluateAll(nodes => nodes.map(node => node.value)), ['', 'builtin:tide', 'builtin:prism', 'builtin:hex-halftone', 'builtin:lines', 'builtin:marble', 'builtin:shards', 'builtin:dusk', 'builtin:pinwheel']);
    assert.ok(await dialog.locator('.wallpaper-picker > :last-child').evaluate(node => node.classList.contains('wallpaper-upload')));
    assert.equal(await dialog.locator('input[name=uiTransparency]').inputValue(), '0');
    assert.ok(await dialog.locator('.wallpaper-fast-note').isHidden());
    await dialog.locator('.wallpaper-field').scrollIntoViewIfNeeded();
    await shot('settings');

    // Choices preview live; closing without saving restores the saved (empty) visuals.
    await dialog.locator('.wallpaper-option', { has: page.locator('input[value="builtin:prism"]') }).click();
    await dialog.locator('input[name=uiTransparency]').fill('40');
    assert.ok(await root('data-wallpaper') && await root('data-glass'));
    await page.keyboard.press('Escape');
    await waitFor(async () => !await root('data-wallpaper') && !await root('data-glass'), 'cancel did not restore visuals');

    // Uploads land in the account's state folder with unique names; other files are refused.
    dialog = await openSettings();
    await upload(dialog, fixtures + '/photo.png');
    await dialog.locator('input[value="file:photo.png"]:checked').waitFor();
    await upload(dialog, fixtures + '/photo.png');
    await dialog.locator('input[value="file:photo (1).png"]:checked').waitFor();
    await upload(dialog, fixtures + '/script.svg');
    await dialog.locator('input[value="file:script.svg"]:checked').waitFor();
    await upload(dialog, fixtures + '/notes.txt');
    await dialog.locator('.wallpaper-error').waitFor();
    const listing = await (await api('/wallpapers')).json();
    assert.equal(listing.path, `${home}/.local/state/tuxee/wallpapers`);
    assert.deepEqual(listing.wallpapers.map(item => item.name).sort(), ['photo (1).png', 'photo.png', 'script.svg']);
    assert.equal(run('stat', ['-c', '%U %a', listing.path]), `${user} 700`);

    // Save the SVG with 60% glass; it persists and applies after reload.
    await dialog.locator('.wallpaper-option', { has: page.locator('input[value="file:script.svg"]') }).click();
    await dialog.locator('input[name=uiTransparency]').fill('60');
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    let settings = await saved();
    assert.equal(settings.wallpaper, 'file:script.svg'); assert.equal(settings.uiTransparency, 60);

    // Served images are sandboxed, revalidated by ETag and limited to plain names in the folder.
    const svg = await context.request.get(base + '/api/wallpapers/file?name=script.svg');
    assert.equal(svg.status(), 200);
    assert.equal(svg.headers()['content-type'], 'image/svg+xml');
    assert.match(svg.headers()['content-security-policy'], /sandbox/);
    assert.equal((await context.request.get(base + '/api/wallpapers/file?name=script.svg', { headers: { 'If-None-Match': svg.headers().etag } })).status(), 304);
    assert.equal((await context.request.get(base + '/api/wallpapers/file?name=..%2F..%2F..%2F.config%2Ftuxee%2Fsettings.json')).status(), 400);
    assert.equal((await api('/settings', 'PUT', { ...settings, wallpaper: 'file:../x.png' })).status(), 400);
    assert.equal((await api('/settings', 'PUT', { ...settings, uiTransparency: 101 })).status(), 400);
    const direct = await context.newPage();
    await direct.goto(base + '/api/wallpapers/file?name=script.svg'); await direct.waitForTimeout(300); await direct.close();

    // Built-in wallpaper with glass on every surface, including the terminal and the drag landing marker.
    await api('/settings', 'PUT', { ...settings, wallpaper: 'builtin:tide' });
    await page.reload(); await page.locator('.panel .xterm').first().waitFor();
    const glass = selector => page.locator(selector).first().evaluate(node => getComputedStyle(node).backdropFilter);
    assert.match(await page.evaluate(() => getComputedStyle(document.body).backgroundImage), /tide-.*\.svg/);
    assert.match(await glass('.grid-stack-item-content.panel'), /blur/);
    // The bar blurs through a layer behind it, so the dark logo's blend still reaches the desktop.
    assert.match(await page.locator('.topbar').first().evaluate(node => getComputedStyle(node, '::before').backdropFilter), /blur/);
    // The path field is part of its header, as without glass; unchecked checkboxes are outlines instead of an opaque fill.
    assert.equal(await page.locator('.path-input').first().evaluate(node => getComputedStyle(node).backgroundColor), 'rgba(0, 0, 0, 0)');
    assert.equal(await page.locator('.file-footer input[type=checkbox], .file-status input[type=checkbox]').first().evaluate(node => getComputedStyle(node).appearance), 'none');
    // Terminal windows paint one glass layer (the terminal's), never the window's surface beneath it as well.
    assert.equal(await page.locator('.grid-stack-item-content.panel:has(> .terminal-view)').first().evaluate(node => getComputedStyle(node).backgroundColor), 'rgba(0, 0, 0, 0)');
    assert.equal(await page.locator('.terminal-host .xterm-scrollable-element').first().evaluate(node => getComputedStyle(node).backgroundColor), 'rgba(0, 0, 0, 0)');
    assert.match(await page.locator('.terminal-view').first().evaluate(node => getComputedStyle(node).backgroundColor), /\/ 0\.\d+\)/);
    await shot('desktop-glass');
    // Phones skip the wallpaper and glass, and their Settings omit the Wallpaper section; restoring the size restores both.
    const desk = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 844 }); await page.waitForFunction(() => document.documentElement.hasAttribute('data-compact'));
    assert.equal(await page.evaluate(() => getComputedStyle(document.body).backgroundImage), 'none');
    assert.equal(await page.locator('.topbar').first().evaluate(node => getComputedStyle(node).backdropFilter), 'none');
    await page.getByRole('button', { name: 'Tuxee menu', exact: true }).click(); await page.getByRole('menuitem', { name: 'Settings' }).click();
    await page.locator('.modal[open]').waitFor(); assert.equal(await page.locator('.modal[open] .wallpaper-field').count(), 0);
    await shot('phone-settings');
    await page.keyboard.press('Escape'); await page.locator('.modal[open]').waitFor({ state: 'detached' });
    await page.setViewportSize(desk); await page.waitForFunction(() => !document.documentElement.hasAttribute('data-compact'));
    assert.match(await page.evaluate(() => getComputedStyle(document.body).backgroundImage), /tide-.*\.svg/);
    await page.getByRole('button', { name: 'Tuxee menu', exact: true }).click();
    assert.match(await glass('.start-menu'), /blur/);
    await shot('menu-glass');
    await page.keyboard.press('Escape');
    const header = await page.locator('.panel-header').nth(1).boundingBox();
    await page.mouse.move(header.x + 150, header.y + 15); await page.mouse.down();
    await page.mouse.move(1100, 700, { steps: 15 });
    await page.locator('.dock-preview.visible').waitFor();
    assert.match(await glass('.dock-preview'), /blur/);
    // The landing marker stays below the translucent dragged window outside fast mode.
    assert.ok(await page.evaluate(() => Number(getComputedStyle(document.querySelector('.dock-preview')).zIndex) < Number(getComputedStyle(document.querySelector('.panel-dragging')).zIndex)));
    await shot('drag-marker-glass');
    await page.keyboard.press('Escape'); await page.mouse.up();
    dialog = await openSettings();
    assert.match(await glass('.modal[open]'), /blur/);
    await page.keyboard.press('Escape');

    // Fast mode shows the solid interface and says why in Settings; its opaque dragged window sits below the solid marker.
    const fast = await session({ fast: true });
    assert.equal(await fast.page.evaluate(() => getComputedStyle(document.body).backgroundImage), 'none');
    assert.equal(await fast.page.evaluate(() => { const marker = document.createElement('div'); marker.className = 'dock-preview'; document.body.append(marker); const z = getComputedStyle(marker).zIndex; marker.remove(); return z; }), '120');
    assert.equal(await fast.page.locator('.grid-stack-item-content.panel').first().evaluate(node => getComputedStyle(node).backdropFilter), 'none');
    await fast.page.getByRole('button', { name: 'Tuxee menu', exact: true }).click();
    await fast.page.getByRole('menuitem', { name: 'Settings', exact: true }).click();
    await fast.page.locator('.wallpaper-fast-note').waitFor();
    await fast.shot('fast-mode-settings');
    assert.deepEqual(fast.errors, []);
    await fast.context.close();

    assert.deepEqual(errors, []);
    console.log('wallpaper checks passed');
} finally {
    await browser?.close();
    server.kill('SIGTERM'); await stopped;
    spawnSync('pkill', ['-KILL', '-u', user]);
    spawnSync('userdel', ['-f', user]);
    await rm(home, { recursive: true, force: true }); await rm(state, { recursive: true, force: true }); await rm(fixtures, { recursive: true, force: true });
}
