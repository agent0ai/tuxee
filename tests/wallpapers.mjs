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
await writeFile(fixtures + '/script.svg', `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 6"><!--${' '.repeat(256 * 1024)}--><rect width="10" height="6" fill="#0b6"/><script>alert(1)</script></svg>`);
await writeFile(fixtures + '/notes.txt', 'not an image');
await writeFile(fixtures + '/disguised.png', 'text named like an image');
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
    const dragToCell = async page => {
        const header = await page.locator('.panel-header').nth(1).boundingBox();
        await page.mouse.move(header.x + 150, header.y + 15); await page.mouse.down();
        await page.mouse.move(1100, 700, { steps: 15 });
        const marker = page.locator('.dock-preview.visible[data-edge=empty]:not(.invalid)');
        await marker.waitFor();
        return marker;
    };
    const markerStyle = node => {
        const { backgroundColor, backdropFilter } = getComputedStyle(node);
        return { backgroundColor, backdropFilter };
    };

    // An unset preference uses Facets and 0% transparency.
    assert.equal((await saved()).wallpaper, undefined);
    const background = () => page.evaluate(() => getComputedStyle(document.body).backgroundImage);
    assert.match(await background(), /facets-.*\.svg/);
    assert.ok(!await root('data-glass'));

    // The section follows Panel position and shows built-ins between None and the upload tile.
    let dialog = await openSettings();
    const order = await dialog.locator('form > *').evaluateAll(nodes => nodes.map(node => node.querySelector(':scope > .settings-label, :scope > legend')?.textContent || node.tagName));
    assert.deepEqual(order.slice(order.indexOf('Panel position'), order.indexOf('Panel position') + 4), ['Panel position', 'HR', 'Wallpaper', 'HR']);
    assert.deepEqual(await dialog.locator('.wallpaper-picker input').evaluateAll(nodes => nodes.map(node => node.value)), ['', 'builtin:facets', 'builtin:tide', 'builtin:pinwheel', 'builtin:prism', 'builtin:arcs', 'builtin:leaves', 'builtin:shards', 'builtin:dusk']);
    for (const [id, label] of [['facets', 'Facets'], ['leaves', 'Leaves'], ['arcs', 'Arcs']]) {
        await dialog.locator(`.wallpaper-option:has(input[value="builtin:${id}"])`).click();
        assert.equal(await dialog.locator('.wallpaper-picker input:checked').getAttribute('aria-label'), label);
        assert.match(await background(), new RegExp(`/${id}-[A-Z0-9]+[.]svg`));
    }
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    dialog = await openSettings();
    assert.equal(await dialog.locator('.wallpaper-picker input:checked').inputValue(), 'builtin:facets');
    assert.ok(await dialog.locator('.wallpaper-picker > :last-child').evaluate(node => node.classList.contains('wallpaper-upload')));
    assert.equal(await dialog.locator('input[name=uiTransparency]').inputValue(), '0');
    assert.ok(await dialog.locator('.wallpaper-fast-note').isHidden());
    await dialog.locator('.wallpaper-field').scrollIntoViewIfNeeded();
    await shot('settings');
    await dialog.locator('.wallpaper-field').screenshot({ path: 'test-results/wallpapers/picker.png', animations: 'disabled' });
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
    assert.equal((await saved()).wallpaper, undefined);

    // Choices preview live; closing without saving restores the default visuals.
    dialog = await openSettings();
    await dialog.locator('.wallpaper-option', { has: page.locator('input[name=wallpaper][value=""]') }).click();
    await dialog.locator('input[name=uiTransparency]').fill('40');
    assert.ok(!await root('data-wallpaper') && await root('data-glass'));
    await page.keyboard.press('Escape');
    await waitFor(async () => await root('data-wallpaper') && !await root('data-glass'), 'cancel did not restore visuals');
    assert.match(await background(), /facets-.*\.svg/);

    const defaultMarker = await (await dragToCell(page)).evaluate(markerStyle);
    assert.deepEqual(defaultMarker, { backgroundColor: 'rgba(88, 119, 237, 0.2)', backdropFilter: 'blur(16px)' });
    assert.equal(await page.locator('.panel-dragging').evaluate(node => getComputedStyle(node).opacity), '0.4');
    await page.keyboard.press('Escape'); await page.mouse.up();

    // Saving None stores an empty string so reloads never reapply the default.
    dialog = await openSettings();
    await dialog.locator('.wallpaper-option', { has: page.locator('input[name=wallpaper][value=""]') }).click();
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
    assert.equal((await saved()).wallpaper, '');
    await page.reload(); await page.locator('.panel .xterm').first().waitFor();
    assert.equal(await background(), 'none');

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
    // A file that only carries an image name is refused before it is stored.
    const refused = page.waitForFunction(() => document.querySelector('.wallpaper-upload')?.getAttribute('aria-busy') === null);
    await upload(dialog, fixtures + '/disguised.png');
    await refused;
    await dialog.locator('.wallpaper-error').waitFor();
    const listing = await (await api('/wallpapers')).json();
    assert.equal(listing.path, `${home}/.local/state/tuxee/wallpapers`);
    assert.deepEqual(listing.wallpapers.map(item => item.name).sort(), ['photo (1).png', 'photo.png', 'script.svg']);
    assert.equal(run('stat', ['-c', '%U %a', listing.path]), `${user} 700`);

    // Save the SVG with 60% glass; it persists and applies after reload.
    await dialog.locator('.wallpaper-option', { has: page.locator('input[value="file:script.svg"]') }).click();
    await dialog.locator('input[name=uiTransparency]').fill('60');
    const saveButton = dialog.getByRole('button', { name: 'Save', exact: true });
    const rejectDraft = route => {
        if (route.request().postDataJSON()?.wallpaper !== 'file:script.svg') return route.fallback();
        return route.fulfill({ status: 400, json: { error: 'Rejected test wallpaper save' } });
    };
    await page.route(base + '/api/settings', rejectDraft);
    await saveButton.click();
    await waitFor(async () => !await root('data-wallpaper') && !await root('data-glass'), 'failed save did not restore visuals');
    assert.equal((await saved()).wallpaper, '');
    await page.unroute(base + '/api/settings', rejectDraft);
    await saveButton.click();
    await dialog.waitFor({ state: 'hidden' });
    let settings = await saved();
    assert.equal(settings.wallpaper, 'file:script.svg'); assert.equal(settings.uiTransparency, 60);

    // Served images are sandboxed, revalidated by ETag and limited to plain names in the folder.
    const svg = await context.request.get(base + '/api/wallpapers/file?name=script.svg');
    assert.equal(svg.status(), 200);
    assert.equal(svg.headers()['content-type'], 'image/svg+xml');
    assert.match(svg.headers()['content-security-policy'], /sandbox/);
    assert.equal(svg.headers().vary, 'Cookie');
    const thumbnail = base + '/api/wallpapers/file?name=script.svg&v=fixture';
    const head = await context.request.head(thumbnail, { timeout: 5000 });
    assert.equal(head.status(), 200);
    assert.equal(head.headers()['content-length'], svg.headers()['content-length']);
    assert.equal(head.headers().vary, 'Cookie');
    assert.match(head.headers()['cache-control'], /immutable/);
    const revalidated = await context.request.get(thumbnail, { headers: { 'If-None-Match': svg.headers().etag } });
    assert.equal(revalidated.status(), 304);
    // Browsers store a 304's headers over the cached response, so it repeats the sandbox policy.
    assert.equal(revalidated.headers()['content-security-policy'], svg.headers()['content-security-policy']);
    assert.equal(revalidated.headers()['x-content-type-options'], 'nosniff');
    assert.equal(revalidated.headers().vary, 'Cookie');
    assert.equal((await context.request.get(base + '/api/wallpapers/file?name=..%2F..%2F..%2F.config%2Ftuxee%2Fsettings.json')).status(), 400);
    assert.equal((await api('/settings', 'PUT', { ...settings, wallpaper: 'file:../x.png' })).status(), 400);
    assert.equal((await api('/settings', 'PUT', { ...settings, uiTransparency: 101 })).status(), 400);
    const direct = await context.newPage();
    await direct.goto(base + '/api/wallpapers/file?name=script.svg'); await direct.waitForTimeout(300); await direct.close();

    // Built-in wallpaper with glass on windows and the terminal.
    await api('/settings', 'PUT', { ...settings, wallpaper: 'builtin:tide' });
    await page.reload(); await page.locator('.panel .xterm').first().waitFor();
    const glass = selector => page.locator(selector).first().evaluate(node => getComputedStyle(node).backdropFilter);
    assert.match(await page.evaluate(() => getComputedStyle(document.body).backgroundImage), /tide-.*\.svg/);
    const filePanel = page.locator('.panel:has(> .file-view)').first();
    const panelBackdrop = node => getComputedStyle(node, '::before').backdropFilter;
    assert.match(await filePanel.evaluate(panelBackdrop), /blur/);
    assert.equal(await glass('.grid-stack-item-content.panel'), 'none');
    const barBlur = () => page.locator('.topbar').evaluate(node => getComputedStyle(node, '::before').backdropFilter);
    assert.match(await barBlur(), /blur/);
    // The path field and unchecked checkboxes show the glass beneath them.
    assert.equal(await page.locator('.path-input').first().evaluate(node => getComputedStyle(node).backgroundColor), 'rgba(0, 0, 0, 0)');
    const hiddenCheckbox = page.locator('.file-footer input[type=checkbox], .file-status input[type=checkbox]').first();
    assert.equal(await hiddenCheckbox.evaluate(node => getComputedStyle(node).appearance), 'none');
    assert.equal(await hiddenCheckbox.evaluate(node => getComputedStyle(node).backgroundColor), 'rgba(0, 0, 0, 0)');
    // Terminal windows paint one glass layer (the terminal's), never the window's surface beneath it as well.
    assert.equal(await page.locator('.grid-stack-item-content.panel:has(> .terminal-view)').first().evaluate(node => getComputedStyle(node).backgroundColor), 'rgba(0, 0, 0, 0)');
    assert.equal(await page.locator('.terminal-host .xterm-scrollable-element').first().evaluate(node => getComputedStyle(node).backgroundColor), 'rgba(0, 0, 0, 0)');
    assert.match(await page.locator('.terminal-view').first().evaluate(node => getComputedStyle(node).backgroundColor), /\/ 0\.\d+\)/);
    await shot('desktop-glass');

    const foreground = () => page.evaluate(() => {
        const canvas = document.createElement('canvas').getContext('2d');
        return ['.topbar .add-panel svg', '.panel-header .panel-title', '.panel-header .terminal-tab svg', '.file-footer-separator'].map(selector => {
            const node = document.querySelector(selector);
            const { color } = getComputedStyle(node);
            canvas.clearRect(0, 0, 1, 1);
            canvas.fillStyle = color;
            canvas.fillRect(0, 0, 1, 1);
            let opacity = 1;
            for (let ancestor = node; ancestor; ancestor = ancestor.parentElement) {
                opacity *= Number(getComputedStyle(ancestor).opacity);
            }
            return { selector, color, alpha: canvas.getImageData(0, 0, 1, 1).data[3], opacity };
        });
    });
    dialog = await openSettings();
    const slider = dialog.locator('input[name=uiTransparency]');
    await slider.fill('0');
    const solidForeground = await foreground();
    await slider.fill('100');
    assert.deepEqual(await foreground(), solidForeground);
    for (const { selector, alpha, opacity } of solidForeground) {
        assert.equal(alpha, 255, selector);
        assert.equal(opacity, 1, selector);
    }
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });

    // Shadows stay within their frame and an inactive selection still shows the wallpaper.
    assert.match(await page.locator('.panel').first().evaluate(node => getComputedStyle(node).boxShadow), /\binset\b/);
    const terminal = page.locator('.terminal-host .xterm').first();
    const screen = await terminal.locator('.xterm-screen').boundingBox();
    await page.mouse.move(screen.x + 10, screen.y + 90); await page.mouse.down();
    await page.mouse.move(screen.x + 110, screen.y + 90, { steps: 5 }); await page.mouse.up();
    const selection = terminal.locator('.xterm-selection > div').first();
    await selection.waitFor();
    const panelClip = node => getComputedStyle(node).overflowClipMargin;
    assert.equal(await filePanel.evaluate(panelClip), 'border-box');
    await page.locator('.file-list').first().click({ position: { x: 80, y: 80 } });
    assert.ok(await filePanel.evaluate(node => node.matches(':focus-within')));
    assert.equal(await filePanel.evaluate(panelClip), 'border-box');
    for (const action of ['home', 'refresh', 'mkdir']) {
        await filePanel.locator(`.file-actions button[data-action="${action}"]`).hover();
        assert.match(await filePanel.evaluate(panelBackdrop), /blur/);
    }
    assert.equal(await selection.evaluate(node => getComputedStyle(node).backgroundColor), 'rgba(88, 166, 255, 0.42)');

    // Phones skip the wallpaper and glass, and their Settings omit the Wallpaper section; restoring the size restores both.
    const desk = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 844 }); await page.waitForFunction(() => document.documentElement.hasAttribute('data-compact'));
    assert.equal(await page.evaluate(() => getComputedStyle(document.body).backgroundImage), 'none');
    assert.equal(await barBlur(), 'none');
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
    const marker = await dragToCell(page);
    assert.deepEqual(await marker.evaluate(markerStyle), defaultMarker);
    assert.equal(await page.locator('.panel-dragging').evaluate(node => getComputedStyle(node).opacity), '0.4');
    // The landing marker stays below the translucent dragged window outside fast mode.
    assert.ok(await page.evaluate(() => Number(getComputedStyle(document.querySelector('.dock-preview')).zIndex) < Number(getComputedStyle(document.querySelector('.panel-dragging')).zIndex)));
    await shot('drag-marker-glass');
    await page.keyboard.press('Escape'); await page.mouse.up();
    dialog = await openSettings();
    assert.match(await glass('.modal[open]'), /blur/);
    await page.keyboard.press('Escape');

    // Fast mode sandwiches the dragged window between the solid fill and the outline.
    const fast = await session({ fast: true });
    assert.equal(await fast.page.evaluate(() => getComputedStyle(document.body).backgroundImage), 'none');
    const fastMarker = await dragToCell(fast.page);
    assert.equal(await fast.page.locator('.panel-dragging').evaluate(node => getComputedStyle(node).opacity), '1');
    const fill = fast.page.locator('.dock-preview-fill');
    assert.deepEqual(await fastMarker.evaluate(markerStyle), { backgroundColor: 'rgba(0, 0, 0, 0)', backdropFilter: 'none' });
    assert.deepEqual(await fill.evaluate(markerStyle), { backgroundColor: 'rgb(48, 66, 123)', backdropFilter: 'none' });
    assert.deepEqual(await fastMarker.boundingBox(), await fill.boundingBox());
    await fastMarker.evaluate(outline => {
        const grid = outline.parentElement;
        const z = node => Number(getComputedStyle(node).zIndex) || 0;
        const fill = grid.querySelector('.dock-preview-fill');
        const dragged = grid.querySelector(':scope > .panel-dragging');
        const stationary = [...grid.querySelectorAll(':scope > .grid-stack-item:not(.panel-dragging)')];
        if (!(stationary.length && stationary.every(node => Math.max(z(node), z(node.querySelector('.panel'))) < z(fill)) && z(fill) < z(dragged) && z(dragged) < z(outline))) {
            throw Error('Fast-mode landing marker must stack above other windows and around the dragged window');
        }
    });
    await fast.shot('drag-marker-fast');
    await fast.page.keyboard.press('Escape'); await fast.page.mouse.up();
    await fastMarker.waitFor({ state: 'detached' });
    await fill.waitFor({ state: 'detached' });
    assert.equal(await fast.page.locator('.grid-stack-item-content.panel').first().evaluate(panelBackdrop), 'none');
    await fast.page.getByRole('button', { name: 'Tuxee menu', exact: true }).click();
    await fast.page.getByRole('menuitem', { name: 'Settings', exact: true }).click();
    await fast.page.locator('.wallpaper-fast-note').waitFor();
    await fast.shot('fast-mode-settings');
    assert.deepEqual(fast.errors, []);
    await fast.context.close();

    // Check both logo shapes and themes through the real panel placement settings.
    let darkLogo;
    for (const [panelPosition, theme] of [
        ['top', 'dark'], ['top', 'light'], ['left', 'dark'], ['left', 'light'], ['right', 'dark'], ['right', 'light'],
    ]) {
        if (await page.locator('#app').getAttribute('data-panel-position') !== panelPosition) {
            dialog = await openSettings();
            await dialog.locator('[name=panelPosition]').selectOption(panelPosition);
            await dialog.getByRole('button', { name: 'Save', exact: true }).click();
            await dialog.waitFor({ state: 'detached' });
            await page.locator(`#app[data-panel-position=${panelPosition}]`).waitFor();
        }
        if (await page.locator('html').getAttribute('data-theme') !== theme) {
            await page.locator('.visuals-toggle').click();
            await page.locator('[data-visual=sunlight]').click();
            await page.keyboard.press('Escape');
        }
        const brand = page.locator('.topbar .brand');
        const logo = await brand.evaluate(async image => {
            await image.decode();
            const bitmap = document.createElement('canvas');
            bitmap.width = image.naturalWidth;
            bitmap.height = image.naturalHeight;
            const canvas = bitmap.getContext('2d');
            canvas.drawImage(image, 0, 0);
            const pixels = canvas.getImageData(0, 0, bitmap.width, bitmap.height).data;
            const alpha = pixels.filter((_, index) => index % 4 === 3);
            const extent = image.getBoundingClientRect();
            const button = image.parentElement.getBoundingClientRect();
            return {
                blend: getComputedStyle(image).mixBlendMode,
                corners: [[0, 0], [bitmap.width - 1, bitmap.height - 1]].map(([x, y]) => canvas.getImageData(x, y, 1, 1).data[3]),
                path: new URL(image.currentSrc).pathname,
                geometry: {
                    pixels: [bitmap.width, bitmap.height],
                    alpha: Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', alpha))),
                    box: [extent.x - button.x, extent.y - button.y, extent.width, extent.height],
                },
            };
        });
        const artwork = panelPosition === 'top' ? 'emblem' : 'horizontal';
        const variant = artwork === 'horizontal' && theme === 'light' ? '-light' : '';
        assert.match(logo.path, new RegExp(`/tuxee-logo-${artwork}${variant}-[^-]+[.]webp$`));
        assert.equal(logo.blend, 'normal');
        assert.deepEqual(logo.corners, [0, 0]);
        if (theme === 'dark') darkLogo = logo.geometry;
        else assert.deepEqual(logo.geometry, darkLogo, `${panelPosition} logo geometry must match across themes`);
    }
    assert.deepEqual(errors, []);
    // The text view and post mortem are one glass layer in the interface colors, in both themes, with the live terminal's row height.
    const channels = value => value.match(/[\d.]+/g).slice(0, 3).map(Number).map(channel => value.startsWith('color(') ? channel * 255 : channel);
    let rowHeight;
    for (const theme of ['dark', 'light']) {
        assert.equal((await api('/settings', 'PUT', { ...await saved(), wallpaper: 'builtin:tide', uiTransparency: 100, panelPosition: 'top' })).status(), 200);
        await page.reload(); await page.locator('.terminal-host .xterm').first().waitFor();
        await waitFor(() => root('data-glass'), 'glass did not apply');
        if (await page.locator('html').getAttribute('data-theme') !== theme) {
            await page.locator('.visuals-toggle').click(); await page.locator('[data-visual=sunlight]').click(); await page.keyboard.press('Escape');
            await waitFor(async () => await page.locator('html').getAttribute('data-theme') === theme, 'theme did not switch');
        }
        const view = page.locator('.terminal-view').first(), background = () => view.evaluate(node => getComputedStyle(node).backgroundColor);
        await waitFor(async () => theme === 'light' ? Math.min(...channels(await background())) > 180 : Math.max(...channels(await background())) < 90, 'terminal background did not follow the theme');
        const live = await background();
        rowHeight = await view.locator('.xterm-rows > div').first().evaluate(node => node.getBoundingClientRect().height);
        await view.locator('.terminal-text-toggle').click();
        const popover = page.locator('.terminal-text.popover-menu'); await popover.waitFor();
        assert.deepEqual(await popover.evaluate(node => [node, node.querySelector('pre')].map(item => [getComputedStyle(item).backgroundColor, getComputedStyle(item).backdropFilter])), [['rgba(0, 0, 0, 0)', 'none'], ['rgba(0, 0, 0, 0)', 'none']], 'text view stacks no second surface');
        assert.equal(await view.locator('.terminal-host > .xterm').evaluate(node => getComputedStyle(node).visibility), 'hidden', 'live rows stay hidden under the text view');
        const text = await background();
        assert.notEqual(text, live); assert.match(text, /\/ 0\.\d+\)/, 'text view stays translucent');
        assert.ok(theme === 'light' ? Math.min(...channels(text)) > 180 : Math.max(...channels(text)) < 90, `${theme} text view uses the interface colors: ${text}`);
        await page.keyboard.press('Escape'); await popover.waitFor({ state: 'hidden' });
        assert.equal(await background(), live);
        if (theme === 'dark') continue;
        // End the shell in Sunlight: the ended terminal keeps a dark terminal color that post mortem must not use.
        await view.locator('.terminal-host').click(); await page.keyboard.type('echo post-mortem; exit'); await page.keyboard.press('Enter');
        const archive = view.locator('.terminal-archive pre'); await archive.waitFor();
        assert.equal(await background(), text, 'post mortem matches the text view');
        assert.equal(await archive.evaluate(node => parseFloat(getComputedStyle(node).lineHeight)), rowHeight, 'post mortem keeps the terminal row height');
        assert.ok(Math.max(...channels(await archive.evaluate(node => getComputedStyle(node).color))) < 90, 'post mortem text is dark on the light surface');
    }
    console.log('wallpaper checks passed');
} finally {
    await browser?.close();
    server.kill('SIGTERM'); await stopped;
    spawnSync('pkill', ['-KILL', '-u', user]);
    spawnSync('userdel', ['-f', user]);
    await rm(home, { recursive: true, force: true }); await rm(state, { recursive: true, force: true }); await rm(fixtures, { recursive: true, force: true });
}
