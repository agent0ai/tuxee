import { appPage } from './app-page.mjs';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdir, writeFile, chown, chmod, readFile, readdir, rm, open } from 'node:fs/promises';
import { chromium } from 'playwright';
const base = process.env.TUXEE_TEST_URL || 'https://127.0.0.1:9443';
const run = (cmd, args, input) => { const result = spawnSync(cmd, args, { input, encoding: 'utf8' }); if (result.status !== 0)
    throw new Error(`${cmd} failed`); return result.stdout.trim(); };
function account(name) {
    const result = spawnSync('getent', ['passwd', name], { encoding: 'utf8' });
    if (result.status !== 0)
        run('useradd', ['-m', '-s', '/bin/bash', '-c', 'Tuxee prototype test', name]);
    const fields = run('getent', ['passwd', name]).split(':');
    assert.equal(fields[4], 'Tuxee prototype test', 'refusing unrelated account');
    const password = randomBytes(24).toString('base64url');
    run('chpasswd', [], `${name}:${password}\n`);
    return { name, password, uid: Number(fields[2]), gid: Number(fields[3]), home: fields[5] };
}
const a = account(process.env.TUXEE_TEST_USER || 'tuxee-poc-a');
const b = account(process.env.TUXEE_TEST_OTHER_USER || 'tuxee-poc-b');
for (const user of [a, b]) {
    await rm(`${user.home}/.config/tuxee`, { recursive: true, force: true });
    await rm(`${user.home}/tuxee-fixtures`, { recursive: true, force: true });
    await mkdir(`${user.home}/tuxee-fixtures`, { recursive: true });
    await chown(`${user.home}/tuxee-fixtures`, user.uid, user.gid);
    await chmod(`${user.home}/tuxee-fixtures`, 0o700);
}
await writeFile(`${a.home}/tuxee-fixtures/private.txt`, 'private fixture\n', { mode: 0o600 });
await chown(`${a.home}/tuxee-fixtures/private.txt`, a.uid, a.gid);
const quotedFile = `${a.home}/tuxee-fixtures/it's a file.txt`;
await writeFile(quotedFile, 'quoted filename\n', { mode: 0o600 });
await chown(quotedFile, a.uid, a.gid);
const largePath = `${a.home}/tuxee-fixtures/cancel-download.bin`;
const large = await open(largePath, 'w', 0o600);
await large.truncate(128 << 20);
await large.close();
await chown(largePath, a.uid, a.gid);
await mkdir('test-results', { recursive: true });
const browser = await chromium.launch({ executablePath: '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage', '--ignore-certificate-errors'] });
const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1440, height: 1000 }, acceptDownloads: true });
const page = await appPage(context);
const external = [];
context.on('request', request => { if (!request.url().startsWith(base + '/') && !request.url().startsWith('data:'))
    external.push(request.url()); });
const errors = [];
page.on('pageerror', error => errors.push(error.message));
const frames = [];
page.on('websocket', ws => { ws.on('framesent', event => { frames.push(['sent', String(event.payload).slice(0, 120)]); if (frames.length > 40)
    frames.shift(); }); ws.on('framereceived', event => { let value; try {
    const data = typeof event.payload === 'string' ? JSON.parse(event.payload) : { type: 'data', sequence: Number(event.payload.readBigUInt64BE()), data: event.payload.subarray(8) };
    value = { type: data.type, sequence: data.sequence, control: data.control, message: data.message, ...(data.type === 'data' ? { data: Buffer.from(data.data).toString() } : {}) };
}
catch {
    value = 'unparsed';
} frames.push(['received', value]); if (frames.length > 40)
    frames.shift(); }); });
page.on('console', message => { if (message.type() === 'error' && !message.text().includes('401') && !message.text().includes('404'))
    errors.push(`${message.text()} (${new URL(message.location().url || base).pathname})`); });
const check = (label) => console.log(`PASS ${label}`);
async function login(user) { await page.locator('[name=username]').fill(user.name); await page.locator('[name=password]').fill(user.password); await page.getByRole('button', { name: 'Sign in', exact: true }).click(); await page.locator('.topbar').waitFor(); await page.waitForFunction(() => { const terminal = document.querySelector('.panel-body.terminal-view'); return terminal ? terminal.dataset.state === 'connected' : !!document.querySelector('.file-view'); }); }
async function checkFavicon(color, target = page) {
    if (!color) {
        assert.equal(await target.locator('link[rel="icon"]').evaluate(link => link.href), new URL('favicon.png', target.url()).href);
        return;
    }
    const rgb = color.match(/\w\w/g).map(value => parseInt(value, 16));
    await target.waitForFunction(async rgb => {
        const href = document.querySelector('link[rel="icon"]').href;
        if (!href.startsWith('data:image/png;base64,')) return false;
        const image = new Image(); image.src = href; await image.decode();
        const canvas = document.createElement('canvas'); canvas.width = canvas.height = 64;
        const context = canvas.getContext('2d'); context.drawImage(image, 0, 0);
        return rgb.every((value, i) => Math.abs(context.getImageData(32, 2, 1, 1).data[i] - value) <= 5);
    }, rgb);
    const result = await target.evaluate(async () => {
        const pixels = await Promise.all(['/favicon.png', document.querySelector('link[rel="icon"]').href].map(async src => {
            const image = new Image(); image.src = src; await image.decode();
            const canvas = document.createElement('canvas'); canvas.width = canvas.height = 64;
            const context = canvas.getContext('2d'); context.drawImage(image, 0, 0);
            return { width: image.naturalWidth, height: image.naturalHeight, data: context.getImageData(0, 0, 64, 64).data };
        }));
        const [original, tinted] = pixels;
        let preserved = true, alpha = true;
        for (let i = 0; i < original.data.length; i += 4) {
            const [red, green, blue] = original.data.slice(i, i + 3);
            if ((red < green || green <= blue) && !original.data.slice(i, i + 3).every((value, channel) => value === tinted.data[i + channel])) preserved = false;
            if (tinted.data[i + 3] !== original.data[i + 3]) alpha = false;
        }
        return { width: tinted.width, height: tinted.height, preserved, alpha, corner: tinted.data[3] };
    });
    assert.deepEqual(result, { width: 64, height: 64, preserved: true, alpha: true, corner: 0 }, 'favicon recolors the hexagon while preserving the penguin, shading and transparency');
}
async function api(path, method = 'GET', data) { const me = await context.request.get(`${base}/api/me`); const csrf = me.ok() ? (await me.json()).csrf : ''; return context.request.fetch(`${base}/api${path}`, { method, data, headers: { 'X-Tuxee-CSRF': csrf, 'X-Tuxee-Client': 'web' } }); }
async function command(text) { await page.locator('.terminal-host .xterm-helper-textarea').last().focus(); await page.keyboard.type(text); await page.keyboard.press('Enter'); }
async function twoPanelFixture() {
    await page.locator('.panel:has(.file-view)').last().getByRole('button', { name: 'Close window', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('.panel').length === 2);
    assert.equal(await page.locator('.grid-stack-item:has(.file-view)').getAttribute('gs-h'), '2');
    await page.waitForTimeout(220);
}
async function checkGridDragLayers() {
    const layers = await page.locator('.grid-stack').evaluate(grid => {
        const dragged = grid.querySelector(':scope > .panel-dragging');
        const panels = [...grid.querySelectorAll(':scope > [data-panel]:not(.panel-dragging)')];
        const overlays = [...grid.querySelectorAll(':scope > .grid-vacancy, :scope > .dock-preview')];
        const z = node => Number(getComputedStyle(node).zIndex) || 0;
        return {
            isolated: getComputedStyle(grid).isolation === 'isolate',
            above: overlays.length > 0 && overlays.every(overlay => panels.every(panel => z(overlay) > z(panel))),
            markerBelowDrag: overlays.filter(overlay => overlay.matches('.dock-preview')).every(marker => z(marker) < z(dragged)),
            opacity: Number(getComputedStyle(dragged).opacity),
            neighborsOpaque: panels.every(panel => getComputedStyle(panel).opacity === '1'),
        };
    });
    assert.deepEqual(layers, { isolated: true, above: true, markerBelowDrag: true, opacity: .4, neighborsOpaque: true }, 'the marker stays between stationary windows and the translucent dragged window');
}
async function checkAbout(source, screenshot) {
    const control = page.getByRole('button', { name: 'Tuxee menu', exact: true });
    if (source === 'logo') {
        await control.focus(); await page.keyboard.press('Enter');
    } else await control.click();
    const response = page.waitForResponse(response => response.url() === `${base}/api/system`);
    await page.getByRole('menuitem', { name: 'About', exact: true }).click();
    const info = await (await response).json();
    const dialog = page.getByRole('dialog', { name: 'About Tuxee', exact: true });
    await dialog.getByRole('rowheader', { name: 'Shell', exact: true }).waitFor();
    assert.equal(info.version, run('./bin/tuxee', ['version']).replace(/^Tuxee /, ''));
    assert.equal(info.username, a.name); assert.equal(info.uid, a.uid); assert.equal(info.home, a.home);
    assert.deepEqual(await dialog.locator('tr:not(.about-update)').evaluateAll(rows => rows.map(row => [...row.children].map(cell => cell.textContent))), [
        ['GitHub', 'agent0ai/tuxee'],
        ['Tuxee version', info.version], ['Operating system', info.os], ['Kernel', info.kernel],
        ['Architecture', info.architecture], ['Server name', info.hostname],
        ['User', `${a.name} (UID ${a.uid})`], ['Home directory', a.home], ['Shell', info.shell],
    ]);
    assert.ok(await dialog.locator('tr.about-update').evaluate(row => row.previousElementSibling?.querySelector('th')?.textContent === 'Tuxee version'));
    await dialog.locator('img').evaluate(image => image.decode());
    const box = await dialog.boundingBox(), viewport = page.viewportSize();
    assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= viewport.width && box.y + box.height <= viewport.height);
    assert.ok(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth));
    if (screenshot) await page.screenshot({ path: `test-results/${screenshot}.png` });
    if (source === 'logo') await page.keyboard.press('Escape');
    else await dialog.getByRole('button', { name: 'Close dialog', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
    assert.ok(await control.evaluate(node => node === document.activeElement));
}
try {
    await page.goto(base);
    await page.locator('[name=username]').waitFor();
    assert.equal(await page.locator('.login-intro, .login-note, .eyebrow').count(), 0);
    for (const name of ['username', 'password']) {
        const input = page.locator(`[name=${name}]`);
        await input.focus();
        assert.deepEqual(await input.evaluate(node => {
            const style = getComputedStyle(node);
            return [style.outlineStyle, style.borderWidth, style.borderColor === getComputedStyle(document.querySelector('.login-submit')).backgroundColor];
        }), ['none', '1px', true], 'focused fields use only their thin accent border');
    }
    await page.screenshot({ path: 'test-results/input-focus-login.png' });
    await page.keyboard.press('Tab');
    assert.equal(await page.getByRole('button', { name: 'Sign in', exact: true }).evaluate(node => node === document.activeElement && getComputedStyle(node).outlineWidth === '2px'), true, 'buttons retain their keyboard focus outline');
    check('input focus uses a single border and button keyboard focus stays visible');
    await page.locator('[name=username]').fill(a.name);
    await page.locator('[name=password]').fill('not-the-password');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.locator('.login-error').filter({ hasText: 'Login failed. Check your credentials or try again later.' }).waitFor();
    check('failed PAM login');
    await login(a);
    assert.equal(await page.locator('.panel').count(), 3);
    assert.deepEqual(await page.getByRole('textbox', { name: 'File or directory path' }).evaluateAll(nodes => nodes.map(node => node.value)), [a.home, a.home]);
    assert.deepEqual(await page.locator('.grid-stack-item').evaluateAll(nodes => nodes.map(node => ['x', 'y', 'w', 'h'].map(key => Number(node.getAttribute(`gs-${key}`) || (key === 'w' || key === 'h' ? 1 : 0))))), [[0, 0, 2, 1], [0, 1, 2, 1], [2, 0, 2, 2]]);
    await twoPanelFixture();
    assert.equal(await page.getByRole('textbox', { name: 'File or directory path' }).inputValue(), a.home);
    assert.equal(await page.locator('.poc, .panel-location, .terminal-toolbar, .terminal-keys').count(), 0);
    check('real PAM login and simplified desktop controls');
    await checkAbout('logo', 'about-desktop');
    await checkAbout('menu');
    check('About opens from the Tuxee menu by keyboard and mouse with real system/account details and keyboard focus restoration');
    await command("printf 'TUXEE_%s\\n' 'DISPLAY_OK'");
    await page.waitForFunction(() => document.querySelector('.xterm-rows')?.textContent.includes('TUXEE_DISPLAY_OK'));
    const before = await (await api('/terminals')).json();
    const active = await page.locator('.terminal-view').first().getAttribute('data-terminal');
    const retained = before.find(value => value.id === active);
    assert.ok(retained.pid > 0);
    await page.reload();
    await page.waitForFunction(() => document.querySelector('.panel-body.terminal-view[data-state=connected]'));
    await page.waitForFunction(() => document.querySelector('.xterm-rows')?.textContent.includes('TUXEE_DISPLAY_OK'));
    const after = await (await api('/terminals')).json();
    assert.equal(after.find(value => value.id === active).pid, retained.pid);
    check('canonical display and PID survive reload');
    await command(`python3 -c "import sys,termios,tty; old=termios.tcgetattr(0); tty.setraw(0); sys.stdout.write('\\x1b[?1049h\\x1b[2J\\x1b[H'+'ALT_'+'STATE_✓'); sys.stdout.flush(); sys.stdin.read(1); termios.tcsetattr(0,termios.TCSADRAIN,old); sys.stdout.write('\\x1b[?1049l'); sys.stdout.flush()"`);
    await page.waitForFunction(() => document.querySelector('.xterm-rows')?.textContent.includes('ALT_STATE_✓'));
    await page.reload();
    await page.waitForFunction(() => document.querySelector('.panel-body.terminal-view[data-state=connected]') && document.querySelector('.xterm-rows')?.textContent.includes('ALT_STATE_✓'));
    await page.locator('.terminal-host .xterm-helper-textarea').focus();
    await page.keyboard.press('x');
    await page.waitForFunction(() => document.querySelector('.xterm-rows')?.textContent.includes('TUXEE_DISPLAY_OK'));
    check('interactive alternate screen and Unicode survive reload');
    await command("printf '\\033]4;1;#123456\\007\\033[31mPALETTE_%s\\033[0m\\n' 'CHECK'");
    const paletteCheck = () => [...document.querySelectorAll('.xterm-rows span')].some(node => node.textContent.includes('PALETTE_CHECK') && getComputedStyle(node).color === 'rgb(18, 52, 86)');
    await page.waitForFunction(paletteCheck);
    await page.reload();
    await page.waitForFunction(() => document.querySelector('.panel-body.terminal-view[data-state=connected]'));
    await page.waitForFunction(paletteCheck);
    await page.setViewportSize({ width: 1420, height: 1000 });
    await page.waitForTimeout(300);
    await page.waitForFunction(paletteCheck);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await command("printf '\\033]104;1\\007'");
    check('application palette survives reload and resize');
    await page.screenshot({ path: 'test-results/desktop.png' });
    const file = page.locator('.file-view').first();
    await file.locator('..').getByRole('textbox', { name: 'File or directory path' }).fill(`${a.home}/tuxee-fixtures`);
    await file.locator('..').getByRole('textbox', { name: 'File or directory path' }).press('Enter');
    await file.locator('.file-entry').filter({ hasText: 'private.txt' }).waitFor();
    await file.getByRole('button', { name: 'New folder', exact: true }).click();
    await page.locator('dialog input').fill('browser-folder');
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await file.locator('.file-entry').filter({ hasText: 'browser-folder' }).waitFor();
    check('directory navigation and mkdir');
    await file.locator('input[type=file]').setInputFiles({ name: 'upload.txt', mimeType: 'text/plain', buffer: Buffer.from('upload from browser\n') });
    await file.locator('.file-entry').filter({ hasText: 'upload.txt' }).waitFor();
    assert.equal(await readFile(`${a.home}/tuxee-fixtures/upload.txt`, 'utf8'), 'upload from browser\n');
    check('streamed browser upload');
    await file.locator('.file-entry').filter({ hasText: 'upload.txt' }).locator('.file-name').click();
    await file.getByRole('button', { name: 'Properties', exact: true }).click();
    await page.getByRole('tab', { name: 'Permissions', exact: true }).click();
    await page.getByRole('checkbox', { name: 'Group Read', exact: true }).check();
    await page.getByRole('button', { name: 'Apply', exact: true }).click();
    await page.locator('dialog').waitFor({ state: 'detached' });
    await file.locator('.file-list:not(.loading)').waitFor();
    const stat = await (await api('/files', 'POST', { operation: 'stat', path: `${a.home}/tuxee-fixtures/upload.txt` })).json();
    assert.equal(stat.entry.mode, '0640');
    check('properties and Linux chmod');
    const folderRow = file.locator('.file-entry').filter({ hasText: 'browser-folder' });
    await folderRow.focus(); await page.keyboard.press('ArrowRight');
    await file.locator('.empty').waitFor();
    assert.equal(await file.locator('.file-list').evaluate(node => node === document.activeElement), true);
    await page.keyboard.press('ArrowLeft');
    await folderRow.waitFor();
    assert.equal(await folderRow.evaluate(node => node === document.activeElement), true);
    await page.keyboard.press('ArrowDown'); await page.keyboard.press('Space');
    await page.keyboard.press('ArrowDown'); await page.keyboard.press('Space');
    assert.equal(await file.locator('.file-entry[aria-selected=true]').count(), 2);
    const selectedPaths = await file.locator('.file-entry[aria-selected=true]').evaluateAll(rows => rows.map(row => row.dataset.path));
    await page.keyboard.press('Shift+F10');
    await page.locator('.popover-menu').waitFor();
    assert.equal(await page.locator('dialog[open]').count(), 0);
    await page.keyboard.press('ArrowDown');
    assert.equal(await page.evaluate(() => document.activeElement.getAttribute('aria-label')), 'Compress…');
    await page.keyboard.press('Escape');
    assert.equal(await file.locator('.file-entry[aria-selected=true]').count(), 2);
    assert.ok(await file.locator('.file-list').evaluate(node => node.contains(document.activeElement)));
    await page.keyboard.press('F2');
    await file.locator('..').locator('.component-notifications .toast').filter({ hasText: 'Select one item first' }).waitFor();
    assert.equal(await page.locator('#notifications .toast').filter({ hasText: 'Select one item first' }).count(), 0);
    await file.locator('..').getByRole('button', { name: 'Dismiss', exact: true }).click();
    await file.getByRole('button', { name: 'Properties', exact: true }).click();
    await page.locator('dialog .properties').filter({ hasText: '2 items' }).waitFor();
    assert.ok((await page.locator('dialog .properties').textContent()).includes('Total size'));
    await page.getByRole('tab', { name: 'Permissions', exact: true }).click();
    for (const role of ['Group', 'Others']) for (const bit of ['Read', 'Write', 'Execute']) {
        const checkbox = page.getByRole('checkbox', { name: role + ' ' + bit, exact: true });
        if (await checkbox.evaluate(input => input.indeterminate)) await checkbox.check();
        await checkbox.uncheck();
    }
    await page.getByRole('button', { name: 'Apply', exact: true }).click();
    await page.locator('dialog').waitFor({ state: 'detached' });
    for (const path of selectedPaths) assert.equal((await (await api('/files', 'POST', { operation: 'stat', path })).json()).entry.mode, '0600');
    check('arrow navigation preserves focus; Space, keyboard menus and multi-file permissions work');
    await file.locator('.file-entry').filter({ hasText: 'upload.txt' }).locator('.file-name').click();
    await page.keyboard.down('Control');
    await file.locator('.file-entry').filter({ hasText: 'upload.txt' }).locator('.file-name').dragTo(file.locator('.file-columns'));
    await page.keyboard.up('Control');
    await file.locator('.file-entry').filter({ hasText: 'upload (copy).txt' }).waitFor();
    assert.equal(await readFile(`${a.home}/tuxee-fixtures/upload (copy).txt`, 'utf8'), 'upload from browser\n');
    assert.equal(await readFile(`${a.home}/tuxee-fixtures/upload.txt`, 'utf8'), 'upload from browser\n');
    assert.ok(await file.locator('..').locator('.component-transfers .transfer').count());
    check('copying inside the same component creates a distinct file with local progress');

    await file.locator('.file-entry').filter({ hasText: 'upload.txt' }).locator('.file-name').click();
    await page.evaluate(() => {
        window.transferHistory = [];
        new MutationObserver(() => window.transferHistory.push([...document.querySelectorAll('.transfer')].map(node => node.textContent).join(' '))).observe(document.body, { subtree: true, childList: true, characterData: true });
        navigator.serviceWorker.addEventListener('message', event => window.transferHistory.push(JSON.stringify(event.data)));
    });
    const downloadEvent = page.waitForEvent('download');
    await file.getByRole('button', { name: 'Download selected', exact: true }).click();
    const downloaded = await downloadEvent;
    await downloaded.saveAs('test-results/download.txt');
    assert.equal(await readFile('test-results/download.txt', 'utf8'), 'upload from browser\n');
    await page.waitForFunction(() => window.transferHistory.some(value => /Downloading upload.txt.*Done/.test(value)));
    check('browser download with completed in-app progress');
    await file.locator('.file-entry').filter({ hasText: 'cancel-download.bin' }).locator('.file-name').click();
    const cancelledEvent = page.waitForEvent('download');
    await file.getByRole('button', { name: 'Download selected', exact: true }).click();
    const cancelled = await cancelledEvent;
    await page.locator('.transfer').filter({ hasText: 'Downloading cancel-download.bin' }).getByRole('button', { name: 'Cancel transfer' }).click();
    await page.waitForFunction(() => window.transferHistory.some(value => /Downloading cancel-download.bin.*Cancelled/.test(value)));
    assert.ok(await cancelled.failure(), 'cancelled stream was still downloaded successfully');
    check('in-app download cancellation stops the browser stream');
    assert.equal(await page.locator('.command-row, .command-output').count(), 0);
    check('file browser command terminal removed');
    await page.evaluate(() => window.originalTerminalNode = document.querySelector('.panel-body.terminal-view'));
    await page.getByRole('button', { name: 'Add file browser', exact: true }).click();
    assert.equal(await page.evaluate(() => window.originalTerminalNode === document.querySelector('.panel-body.terminal-view')), true);
    assert.equal(await page.locator('.panel').count(), 3);
    check('compact panel expansion');
    const browsers = page.locator('.file-view');
    const targetBrowser = browsers.nth(1);
    await targetBrowser.locator('..').getByRole('textbox', { name: 'File or directory path' }).fill(`${a.home}/tuxee-fixtures/browser-folder`);
    await targetBrowser.locator('..').getByRole('textbox', { name: 'File or directory path' }).press('Enter');
    await targetBrowser.locator('.empty').waitFor();
    await page.keyboard.down('Control');
    await browsers.first().locator('.file-entry').filter({ hasText: 'upload.txt' }).locator('.file-name').dragTo(targetBrowser.locator('..').locator('.panel-header'));
    await page.keyboard.up('Control');
    await targetBrowser.locator('.file-entry').filter({ hasText: 'upload.txt' }).waitFor();
    assert.equal(await readFile(`${a.home}/tuxee-fixtures/browser-folder/upload.txt`, 'utf8'), 'upload from browser\n');
    assert.equal(await readFile(`${a.home}/tuxee-fixtures/upload.txt`, 'utf8'), 'upload from browser\n');
    check('Ctrl-drag copies across file browsers');
    await page.evaluate(() => {
        window.dropAnimations = 0;
        new MutationObserver(records => {
            for (const record of records) for (const node of record.addedNodes)
                if (node instanceof Element && node.classList.contains('file-drop-animation')) window.dropAnimations++;
        }).observe(document.body, { childList: true });
    });
    const mainTerminal = page.locator('.panel-body.terminal-view');
    await mainTerminal.locator('.xterm-helper-textarea').focus();
    await page.keyboard.type("printf 'DROPPED:%s\\n' ");
    const pathSourceName = browsers.first().locator('.file-entry').filter({ hasText: "it's a file.txt" }).locator('.file-name');
    await pathSourceName.scrollIntoViewIfNeeded();
    const pathSource = await pathSourceName.boundingBox();
    const pathTarget = await mainTerminal.boundingBox();
    await page.mouse.move(pathSource.x + pathSource.width / 2, pathSource.y + pathSource.height / 2); await page.mouse.down();
    await page.mouse.move(pathTarget.x + pathTarget.width / 2, pathTarget.y + pathTarget.height / 2, { steps: 8 });
    assert.equal(await mainTerminal.getAttribute('data-drop'), 'Paste');
    const pasteOverlay = await mainTerminal.evaluate(node => {
        const style = getComputedStyle(node, '::after');
        return { content: style.content, fill: style.backgroundColor, border: style.borderTopStyle, z: Number(style.zIndex), pointerEvents: style.pointerEvents, transitions: style.transitionProperty };
    });
    assert.equal(pasteOverlay.content, '"Paste"'); assert.equal(pasteOverlay.border, 'dashed');
    assert.notEqual(pasteOverlay.fill, 'rgba(0, 0, 0, 0)'); assert.notEqual(pasteOverlay.fill, 'transparent');
    assert.ok(pasteOverlay.z > 10); assert.equal(pasteOverlay.pointerEvents, 'none');
    assert.equal(pasteOverlay.transitions, 'opacity, visibility', 'component file targets only fade');
    await page.mouse.up(); assert.equal(await mainTerminal.getAttribute('data-drop'), null);
    assert.equal(await mainTerminal.evaluate(node => getComputedStyle(node, '::after').content), '"Paste"', 'retain the label during fade-out');
    await page.waitForFunction(() => getComputedStyle(document.querySelector('.panel-body.terminal-view'), '::after').visibility === 'hidden');
    await mainTerminal.locator('.xterm-helper-textarea').focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(path => document.querySelector('.panel-body.terminal-view .xterm-rows')?.textContent.includes('DROPPED:' + path), quotedFile);
    assert.ok(await page.evaluate(() => window.dropAnimations > 0));
    check('file drop animates and pastes shell-quoted paths into terminal');

    await browsers.first().locator('.file-entry').filter({ hasText: 'private.txt' }).locator('.file-name').dragTo(targetBrowser.locator('.file-list'));
    await targetBrowser.locator('.file-entry').filter({ hasText: 'private.txt' }).waitFor();
    await assert.rejects(readFile(`${a.home}/tuxee-fixtures/private.txt`));
    check('default drag moves across file browsers');
    await targetBrowser.locator('.file-entry').filter({ hasText: 'private.txt' }).click({ button: 'right' });
    const contextBox = await page.locator('.popover-menu').boundingBox(), contextRow = await targetBrowser.locator('.file-entry').filter({ hasText: 'private.txt' }).boundingBox();
    assert.ok(Math.abs(contextBox.x - (contextRow.x + contextRow.width / 2)) < 5);
    assert.ok(Math.abs(contextBox.y - Math.min(contextRow.y + contextRow.height / 2, page.viewportSize().height - contextBox.height - 4)) < 5, 'context menu stays anchored within the viewport');
    await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
    await page.locator('dialog input').fill('renamed.txt');
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await targetBrowser.locator('.file-entry').filter({ hasText: 'renamed.txt' }).waitFor();
    await targetBrowser.locator('.file-entry').filter({ hasText: 'renamed.txt' }).locator('.file-name').click();
    await targetBrowser.locator('.file-list').press('Delete');
    await page.getByRole('button', { name: 'Move to bin', exact: true }).click();
    await page.waitForFunction(() => !document.querySelectorAll('.file-view')[1].textContent.includes('renamed.txt'));
    check('context rename and confirmed keyboard deletion');
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 20, downloadThroughput: 1024 * 1024, uploadThroughput: 128 * 1024 });
    await browsers.first().locator('input[type=file]').setInputFiles({ name: 'cancelled.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(8 * 1024 * 1024, 7) });
    await page.getByRole('button', { name: 'Cancel transfer', exact: true }).last().click();
    await page.waitForTimeout(500);
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await assert.rejects(readFile(`${a.home}/tuxee-fixtures/cancelled.bin`));
    assert.ok(!(await readdir(`${a.home}/tuxee-fixtures`)).some(name => name.startsWith('.tuxee-upload-')));
    check('upload cancellation removes staged data');
    const dockTarget = page.locator('.panel:has(> .panel-body.terminal-view)').first(), box = await dockTarget.boundingBox();
    await page.getByRole('button', { name: 'Add terminal', exact: true }).hover();
    await page.mouse.down();
    await page.mouse.move(box.x + 7, box.y + box.height / 2, { steps: 12 });
    await page.mouse.move(box.x + 8, box.y + box.height / 2);
    await page.locator('.dock-preview[data-edge=left]').waitFor();
    await page.mouse.up();
    await page.waitForFunction(() => document.querySelectorAll('.panel').length === 4);
    check('edge-drop preview and split');
    await page.getByRole('button', { name: 'New desktop', exact: true }).click();
    const rightSlide = await page.evaluate(() => document.querySelector('.workspace-track').getAnimations()[0]?.effect.getKeyframes().map(frame => frame.transform));
    assert.ok(rightSlide?.includes('translateX(-100%)'), 'new workspace must enter from the right');
    await page.waitForFunction(() => document.querySelectorAll('.board').length === 1 && document.querySelector('.panel-body.terminal-view')?.dataset.state === 'connected');
    assert.equal(await page.getByRole('dialog').count(), 0, 'creation must not ask for a workspace name');
    assert.equal(await page.locator('.workspace-tab.active').textContent(), 'Desktop 2');
    await twoPanelFixture();
    await page.locator('.workspace-tab-item.active .workspace-menu').click();
    await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
    await page.locator('dialog input').fill('Motion');
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await page.getByRole('button', { name: 'Tuxee menu', exact: true }).click();
    assert.equal(await page.getByRole('menuitem', { name: 'Rename desktop', exact: true }).count(), 0);
    await page.keyboard.press('Escape');
    const motionTerminalID = await page.locator('.panel-body.terminal-view').getAttribute('data-terminal');
    const motionTerminalPID = (await (await api(`/terminals/${motionTerminalID}`)).json()).pid;
    const fixedFile = page.locator('.grid-stack-item:has(.file-view)');
    const fixedBox = await fixedFile.boundingBox();
    await page.evaluate(() => { window.fixedFileNode = document.querySelector('.file-view'); window.fixedTerminalNode = document.querySelector('.panel-body.terminal-view'); });
    await page.locator('.panel:has(> .terminal-view)').getByRole('button', { name: 'Rename terminal', exact: true }).click();
    await page.locator('dialog input').fill('Build');
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await page.locator('.panel-title').filter({ hasText: 'Build' }).waitFor();
    const terminalWidget = page.locator('.grid-stack-item:has(.terminal-view)'), terminalHead = await terminalWidget.locator('.panel-header').boundingBox();
    const terminalBox = await terminalWidget.boundingBox();
    await page.mouse.move(terminalHead.x + terminalHead.width - 100, terminalHead.y + 15); await page.mouse.down();
    await page.mouse.move(terminalHead.x + terminalHead.width - 145, terminalHead.y + 40, { steps: 5 });
    assert.equal(await terminalWidget.evaluate(node => node.classList.contains('panel-dragging')), true);
    assert.ok(Math.abs((await terminalWidget.boundingBox()).x - terminalBox.x + 45) < 1);
    assert.equal(await page.locator('.panel').count(), 2);
    await page.keyboard.press('Escape'); await page.mouse.up(); await page.waitForTimeout(220);
    assert.deepEqual(await terminalWidget.boundingBox(), terminalBox);
    assert.equal(await terminalWidget.evaluate(node => getComputedStyle(node).opacity), '1');
    assert.equal(await page.evaluate(() => window.fixedTerminalNode === document.querySelector('.panel-body.terminal-view')), true);
    check('terminal drag moves the original display and Escape returns it without reconnecting');
    const snapGrid = await page.locator('.grid-stack').boundingBox();
    const terminalTitle = await terminalWidget.locator('.panel-title').boundingBox();
    await page.mouse.move(terminalTitle.x + terminalTitle.width / 2, terminalTitle.y + terminalTitle.height / 2); await page.mouse.down();
    await page.mouse.move(snapGrid.x + snapGrid.width * .75, snapGrid.y + 2, { steps: 12 });
    await page.locator('.dock-preview[data-edge=snap]').waitFor();
    await checkGridDragLayers();
    await page.keyboard.press('Escape'); await page.mouse.up(); await page.waitForTimeout(220);
    assert.equal(await terminalWidget.evaluate(node => getComputedStyle(node).opacity), '1');
    check('screen-edge grid highlight stays above neighbors and the translucent dragged window');
    for (const grab of [.15, .85]) {
        await page.mouse.move(terminalHead.x + terminalHead.width * grab, terminalHead.y + 15);
        await page.mouse.down();
        let previousPreview;
        for (const [edge, x, y] of [['left', .1, .5], ['right', .9, .5], ['top', .5, .1], ['bottom', .5, .9], ['center', .5, .5]]) {
            await page.mouse.move(fixedBox.x + fixedBox.width * x, fixedBox.y + fixedBox.height * y, { steps: 12 });
            const highlight = page.locator(`.grid-stack > .dock-preview[data-edge=${edge}]:not(.invalid)`);
            await highlight.waitFor();
            if (previousPreview) assert.ok(await highlight.evaluate((node, previous) => node === previous, previousPreview), 'reuse one highlight between targets');
            else previousPreview = await highlight.elementHandle();
            assert.equal(await highlight.evaluate(node => getComputedStyle(node).transitionProperty), 'left, top, width, height, opacity, visibility');
            await highlight.evaluate(node => Promise.all(node.getAnimations().map(animation => animation.finished.catch(() => {}))));
            const expected = await fixedFile.locator('.panel').evaluate((node, edge) => {
                const box = node.getBoundingClientRect();
                const rect = { x: box.x + node.clientLeft, y: box.y + node.clientTop, width: node.clientWidth, height: node.clientHeight };
                if (edge === 'left' || edge === 'right') { rect.width /= 2; if (edge === 'right') rect.x += rect.width; }
                if (edge === 'top' || edge === 'bottom') { rect.height /= 2; if (edge === 'bottom') rect.y += rect.height; }
                return rect;
            }, edge);
            const actual = await highlight.boundingBox();
            for (const key of ['x', 'y', 'width', 'height']) assert.ok(Math.abs(actual[key] - expected[key]) < 1, `${edge} preview ${key}`);
        }
        await page.keyboard.press('Escape'); await page.mouse.up(); await page.waitForTimeout(220);
        assert.equal(await page.locator('.dock-preview').count(), 0, 'remove the highlight after fading out');
        await previousPreview.dispose();
        assert.deepEqual(await terminalWidget.boundingBox(), terminalBox);
    }
    check('one animated highlight follows all split edges and center swap regardless of the header grab point');
    const terminatedPanel = page.waitForResponse(response => response.url().endsWith(`/api/terminals/${motionTerminalID}`) && response.request().method() === 'DELETE');
    await page.locator('.panel:has(> .terminal-view)').getByRole('button', { name: 'Close window', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('.panel').length === 1);
    assert.equal((await terminatedPanel).status(), 200);
    const closedTerminal = await api(`/terminals/${motionTerminalID}`);
    assert.equal(closedTerminal.status(), 200);
    const archive = await closedTerminal.json();
    assert.ok(archive.exited && archive.closedAt, 'used terminal retains its closed archive');
    assert.throws(() => process.kill(motionTerminalPID, 0), { code: 'ESRCH' });
    assert.equal(await page.evaluate(() => window.fixedFileNode === document.querySelector('.file-view')), true);
    assert.deepEqual(await fixedFile.boundingBox(), fixedBox);
    check('terminal close stops the process and preserves the file browser already at its automatic width cap');
    const boardBox = await page.locator('.board .grid-stack').boundingBox();
    const header = fixedFile.locator('.panel-header');
    for (const [cx, cy, x, y, w, h] of [[3.5, .5, 3, 0, 1, 1], [3, .5, 2, 0, 2, 1], [3.5, 1, 3, 0, 1, 2], [3, 1, 2, 0, 2, 2]]) {
        const headerBox = await header.locator(':scope > svg').boundingBox();
        await page.mouse.move(headerBox.x + headerBox.width / 2, headerBox.y + headerBox.height / 2); await page.mouse.down();
        await page.mouse.move(boardBox.x + cx * boardBox.width / 4, boardBox.y + cy * boardBox.height / 2, { steps: 12 });
        const drop = page.locator('.dock-preview[data-edge=empty]:not(.invalid)');
        await drop.waitFor();
        await drop.evaluate(node => Promise.all(node.getAnimations().map(animation => animation.finished.catch(() => {}))));
        const previewBox = await drop.boundingBox();
        assert.ok(Math.abs(previewBox.x - (boardBox.x + x * boardBox.width / 4)) < 1);
        assert.ok(Math.abs(previewBox.y - (boardBox.y + y * boardBox.height / 2)) < 1);
        assert.ok(Math.abs(previewBox.width - w * boardBox.width / 4) < 1);
        assert.ok(Math.abs(previewBox.height - h * boardBox.height / 2) < 1);
        assert.equal(await page.locator('.panel').count(), 1, 'drag must not clone the panel');
        assert.ok(await fixedFile.evaluate(node => node.classList.contains('panel-dragging')));
        assert.equal(await page.locator('.grid-vacancy').count(), 8, 'the moving panel leaves its original cells available');
        await checkGridDragLayers();
        await page.mouse.up();
        assert.ok(await fixedFile.evaluate(node => node.getAnimations().length > 0), 'drop should animate size and position from release point');
        await page.waitForTimeout(220);
        assert.equal(await fixedFile.evaluate(node => getComputedStyle(node).opacity), '1');
        assert.equal(await page.evaluate(() => window.fixedFileNode === document.querySelector('.file-view')), true);
        assert.deepEqual(await fixedFile.evaluate(node => ['x', 'y', 'w', 'h'].map(key => Number(node.getAttribute(`gs-${key}`) || (key === 'w' || key === 'h' ? 1 : 0)))), [x, y, w, h]);
    }
    check('pointer selects one cell, horizontal/vertical pairs or a four-cell square; original panel resizes to its preview');
    const settledBox = await fixedFile.boundingBox(), movedHead = await header.boundingBox();
    await page.mouse.move(movedHead.x + 80, movedHead.y + 15); await page.mouse.down();
    await page.mouse.move(-1000, -1000, { steps: 10 }); await page.mouse.up();
    assert.ok(await fixedFile.evaluate(node => node.getAnimations().length > 0));
    await page.waitForTimeout(220);
    assert.deepEqual(await fixedFile.boundingBox(), settledBox);
    check('invalid panel drop slides the original back');
    const sessionCount = (await (await api('/terminals')).json()).filter(info => !info.exited).length;
    await page.route('**/api/terminals', async route => {
        if (route.request().method() === 'POST') await new Promise(resolve => setTimeout(resolve, 200));
        await route.continue();
    });
    await page.getByRole('button', { name: 'Add terminal', exact: true }).click();
    const terminatedPending = page.waitForResponse(response => new URL(response.url()).pathname.startsWith('/api/terminals/') && response.request().method() === 'DELETE');
    await page.locator('.panel:has(> .terminal-view)').getByRole('button', { name: 'Close window', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('.panel').length === 1);
    await page.unroute('**/api/terminals');
    assert.equal((await terminatedPending).status(), 200);
    assert.equal((await (await api('/terminals')).json()).filter(info => !info.exited).length, sessionCount);
    check('closing a still-starting terminal leaves no orphan process');
    await page.getByRole('button', { name: 'Desktop 1', exact: true }).click();
    const leftSlide = await page.evaluate(() => document.querySelector('.workspace-track').getAnimations()[0]?.effect.getKeyframes().map(frame => frame.transform));
    assert.ok(leftSlide?.includes('translateX(100%)'), 'earlier workspace must enter from the left');
    await page.waitForFunction(() => document.querySelectorAll('.board').length === 1);
    check('workspace transitions slide two complete adjacent layouts in either direction');

    await page.getByRole('button', { name: 'New desktop', exact: true }).click();
    await page.locator('.workspace-tab-item.active .workspace-menu').click();
    await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
    await page.locator('dialog input').fill('Other');
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('.workspace-tab.active')?.textContent === 'Other');
    await page.getByRole('button', { name: 'Motion', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('.board').length === 1);
    await page.locator('.workspace-tab-item.active .workspace-menu').click();
    await page.getByRole('menuitem', { name: 'Close', exact: true }).click();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelector('.workspace-tab.active')?.textContent === 'Desktop 1');
    assert.ok(await page.evaluate(() => document.querySelector('.workspace-track').getAnimations()[0]?.effect.getKeyframes().some(frame => frame.transform === 'translateX(100%)')));
    await page.waitForFunction(() => document.querySelectorAll('.board').length === 1);
    check('closing a middle workspace confirms and slides to its previous neighbor');
    await page.getByRole('button', { name: 'Desktop 1', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('.panel-body.terminal-view[data-state=connected]'));
    assert.equal((await (await api(`/terminals/${retained.id}`)).json()).pid, retained.pid);
    check('workspace switch retains terminal');
    await page.getByRole('button', { name: 'Tuxee menu', exact: true }).click();
    const accountBox = await page.getByRole('button', { name: 'Tuxee menu', exact: true }).boundingBox();
    const menuBox = await page.locator('.popover-menu').boundingBox();
    assert.ok(menuBox.y >= accountBox.y + accountBox.height);
    assert.equal(await page.locator('dialog[open]').count(), 0);
    await page.keyboard.press('Escape');
    await page.locator('.popover-menu').waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('brand-button')), true);
    await page.getByRole('button', { name: 'Tuxee menu', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Settings', exact: true }).click();
    const parallelUploads = page.getByRole('combobox', { name: 'Parallel uploads', exact: true });
    assert.equal(await parallelUploads.inputValue(), '4');
    assert.deepEqual(await parallelUploads.locator('option').evaluateAll(nodes => nodes.map(node => node.value)), ['1', '2', '4', '8', '16', '32', '64']);
    await parallelUploads.selectOption('8');
    const hostname = await page.locator('meta[name="tuxee-hostname"]').getAttribute('content');
    const serverName = page.getByRole('textbox', { name: 'Server name', exact: true });
    assert.equal(await serverName.getAttribute('maxlength'), '64');
    assert.equal(await serverName.getAttribute('placeholder'), hostname);
    const color = page.getByLabel('Color marker', { exact: true });
    const markerBorder = () => page.locator('#app > .component-controls:not([hidden]), #app:not(:has(> .component-controls:not([hidden]))) > .topbar').evaluate(node => {
        const css = getComputedStyle(node);
        return { width: css.borderBottomWidth, color: css.borderBottomColor, style: css.borderBottomStyle };
    });
    const defaultBorder = await markerBorder();
    assert.equal(defaultBorder.width, '1px');
    const markerWidth = await page.evaluate(() => `${Math.floor(parseFloat(getComputedStyle(document.documentElement).fontSize) * .25)}px`);
    const orangeBorder = { width: markerWidth, color: 'rgb(234, 88, 12)', style: 'solid' };
    const previewColor = value => color.evaluate((node, value) => { node.value = value; node.dispatchEvent(new Event('input', { bubbles: true })); }, value);
    await checkFavicon();
    assert.equal(await color.locator('..').getByRole('button', { name: 'Reset', exact: true }).isDisabled(), true);
    for (const value of ['#00ff00', '#ff0000', '#00ffff', '#000000', '#ffffff']) {
        await previewColor(value); await checkFavicon(value);
    }
    await previewColor('#2563eb');
    await checkFavicon('#2563eb');
    const blueFavicon = await page.locator('link[rel="icon"]').getAttribute('href');
    await previewColor('#ea580c');
    await checkFavicon('#ea580c');
    assert.notEqual(await page.locator('link[rel="icon"]').getAttribute('href'), blueFavicon, 'each color has its own cache-independent URL');
    assert.deepEqual(await markerBorder(), orangeBorder, 'input previews the marker before change/save');
    assert.equal((await (await api('/me')).json()).settings.serverColor, undefined);
    await color.locator('..').getByRole('button', { name: 'Reset', exact: true }).click();
    assert.deepEqual(await markerBorder(), defaultBorder, 'reset restores the theme border');
    await checkFavicon();
    await previewColor('#ea580c');
    await page.keyboard.press('Escape');
    await page.locator('dialog:has(.settings-color)').waitFor({ state: 'detached' });
    assert.deepEqual(await markerBorder(), defaultBorder, 'closing discards the preview');
    await checkFavicon();
    assert.equal((await (await api('/me')).json()).settings.uploadConcurrency, undefined);
    await page.getByRole('button', { name: 'Tuxee menu', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Settings', exact: true }).click();
    assert.equal(await parallelUploads.inputValue(), '4');
    await parallelUploads.selectOption('8');
    await previewColor('#ea580c');
    await page.screenshot({ path: 'test-results/settings-color-marker.png' });
    await serverName.fill('  Lab <&> 東京  ');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.locator('dialog:has(.settings-color)').waitFor({ state: 'detached' });
    assert.equal(await page.title(), 'Tuxee Lab <&> 東京');
    assert.equal((await (await api('/me')).json()).settings.serverName, 'Lab <&> 東京');
    assert.equal((await (await api('/me')).json()).settings.serverColor, '#ea580c');
    await checkFavicon('#ea580c');
    assert.equal((await (await api('/me')).json()).settings.uploadConcurrency, 8);
    await page.getByRole('button', { name: 'Toggle light or dark theme', exact: true }).click();
    await page.waitForTimeout(400);
    await page.reload();
    await page.locator('.topbar').waitFor();
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'light');
    assert.equal((await (await api('/me')).json()).settings.idleHours, undefined);
    assert.equal(await page.title(), 'Tuxee Lab <&> 東京');
    check('theme and layouts persist');
    assert.deepEqual(await markerBorder(), orangeBorder, 'marker survives reload and theme changes');
    await checkFavicon('#ea580c');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    assert.equal(await page.locator('.topbar .add-panel').count(), 0);
    assert.equal(await page.locator('.component-controls .add-panel:visible').count(), 2);
    assert.equal(await page.locator('.panel:visible').count(), 1);
    assert.deepEqual(await markerBorder(), orangeBorder, 'marker survives compact header replacement');
    await checkFavicon('#ea580c');
    if (!await page.locator('.component-tab').filter({ hasText: 'Terminal' }).first().isVisible()) await page.getByRole('button', { name: 'More components', exact: true }).click();
    await page.locator('.component-tab').filter({ hasText: 'Terminal' }).first().click();
    await page.waitForFunction(() => document.querySelector('.panel-body.terminal-view[data-state=connected]'));
    await page.screenshot({ path: 'test-results/mobile.png' });
    assert.equal(await page.locator('.panel-header:visible').count(), 0);
    assert.equal(await page.locator('.component-tabs .panel-tools').count(), 0);
    assert.ok(await page.locator('.workspace-menu:visible').count() > 0);
    assert.equal(await page.locator('.panel:visible').evaluate(node => getComputedStyle(node).borderRadius), '0px');
    const inboxCount = await page.locator('.inbox-badge').textContent();
    const bell = await page.locator('.notifications-button').boundingBox();
    if (inboxCount === '0') assert.equal(bell, null);
    else assert.ok(bell.x + bell.width > 375);
    await page.getByRole('button', { name: 'Tuxee menu', exact: true }).click();
    assert.equal(await page.locator('.start-user').textContent(), a.name);
    await page.keyboard.press('Escape');
    check('mobile content is flush, tab controls work, and the notification bell follows inbox state');
    await checkAbout('logo');
    await checkAbout('menu', 'about-mobile');
    check('About remains accessible from both controls in mobile light mode without overflow');
    const mobileTerminal = await page.locator('.panel-body.terminal-view:visible').getAttribute('data-terminal');
    await page.setViewportSize({ width: 844, height: 390 });
    await page.waitForTimeout(250);
    assert.equal(await page.locator('.panel:visible').count(), 1);
    assert.equal(await page.locator('.panel-body.terminal-view:visible').getAttribute('data-terminal'), mobileTerminal);
    check('orientation preserves the visible terminal');
    await page.setViewportSize({ width: 2560, height: 1080 });
    await page.waitForTimeout(250);
    await page.getByRole('button', { name: 'New desktop', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('.panel').length === 4);
    assert.equal(await page.locator('.file-view').count(), 2);
    assert.equal(await page.locator('.panel-body.terminal-view').count(), 2);
    assert.deepEqual(await page.getByRole('textbox', { name: 'File or directory path' }).evaluateAll(inputs => inputs.map(input => input.value)), [a.home, a.home]);
    await page.screenshot({ path: 'test-results/ultrawide.png' });
    check('ultrawide eight-cell default');
    const widget = page.locator('.grid-stack-item').first(), oldBox = await widget.boundingBox();
    await widget.hover();
    const hb = await widget.locator('.panel').boundingBox();
    await page.mouse.move(hb.x + hb.width - 6, hb.y + hb.height - 6);
    await page.mouse.down();
    await page.mouse.move(hb.x + hb.width - 6 - oldBox.width * .38, hb.y + hb.height - 6, { steps: 10 });
    const liveRect = await widget.boundingBox();
    await page.mouse.up();
    const resizeFrames = await widget.evaluate(node => node.getAnimations()[0]?.effect.getKeyframes());
    assert.ok(resizeFrames?.length, 'release must animate the live rectangle');
    assert.ok(Math.abs(parseFloat(resizeFrames[0].width) - liveRect.width) < 2);
    assert.ok(!resizeFrames[0].transform.includes('scale'), 'resize must change dimensions without scaling content');
    assert.ok(Math.abs(parseFloat(resizeFrames[0].width) - parseFloat(resizeFrames.at(-1).width)) > 20);
    await page.waitForTimeout(400);
    assert.equal(Number(await widget.getAttribute('gs-w') || 1), 1);
    check('grid resize to one column');
    await page.setViewportSize({ width: 900, height: 1200 });
    await page.waitForTimeout(250);
    assert.equal(await page.locator('#app').evaluate(node => node.classList.contains('compact')), false);
    await page.getByRole('button', { name: 'New desktop', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('.panel').length === 2 && !document.querySelector('#app').classList.contains('compact'));
    await page.waitForTimeout(400);
    const portrait = (await (await api('/me')).json()).settings;
    const portraitWS = portrait.workspaces.find(ws => ws.id === portrait.current);
    assert.equal(portraitWS.columns, 2);
    assert.equal(portraitWS.rows, 4);
    await page.screenshot({ path: 'test-results/portrait.png' });
    check('portrait two-by-four grid');
    const portraitTerminal = await page.locator('.panel-body.terminal-view').getAttribute('data-terminal');
    if (!await page.locator('.workspace-tab-item.active .workspace-menu').isVisible())
        await page.getByRole('button', { name: 'More desktops', exact: true }).click();
    await page.locator('.workspace-tab-item.active .workspace-menu').click();
    await page.getByRole('menuitem', { name: 'Close', exact: true }).click();
    await page.keyboard.press('Enter');
    await page.waitForFunction(id => fetch('/api/terminals/'+id).then(response => response.status === 404), portraitTerminal);
    check('confirmed workspace closure terminates its terminal');
    await page.getByRole('button', { name: 'Tuxee menu', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Log out', exact: true }).click();
    await page.locator('[name=username]').waitFor();
    assert.equal(await page.title(), 'Tuxee');
    assert.equal(await page.evaluate(() => document.documentElement.style.getPropertyValue('--server-marker-border')), '');
    await checkFavicon();
    assert.equal(await page.locator('.login-metadata, meta[name=tuxee-hostname], meta[name=tuxee-version]').count(), 0);
    assert.equal((await context.request.get(`${base}/api/terminals`)).status(), 401);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await login(a);
    assert.equal(await page.title(), 'Tuxee Lab <&> 東京');
    assert.deepEqual(await markerBorder(), orangeBorder, 'marker restores after login');
    await checkFavicon('#ea580c');
    assert.equal((await (await api(`/terminals/${retained.id}`)).json()).pid, retained.pid);
    check('logout revokes cookie without killing PTY');
    const other = await browser.newContext({ ignoreHTTPSErrors: true });
    const loginResponse = await other.request.post(`${base}/api/login`, { data: { username: b.name, password: b.password }, headers: { 'X-Tuxee-Client': 'web' } });
    assert.equal(loginResponse.status(), 200);
    const token = (await loginResponse.json()).csrf;
    assert.equal((await (await other.request.get(`${base}/api/me`)).json()).settings.serverName, undefined);
    assert.equal((await (await other.request.get(`${base}/api/me`)).json()).settings.serverColor, undefined);
    const otherPage = await appPage(other); await otherPage.goto(base); await otherPage.locator('.topbar').waitFor();
    await checkFavicon(undefined, otherPage);
    assert.equal((await (await other.request.get(`${base}/api/me`)).json()).settings.uploadConcurrency, undefined);
    const denied = await other.request.post(`${base}/api/files`, { data: { operation: 'list', path: `${a.home}/tuxee-fixtures` }, headers: { 'X-Tuxee-CSRF': token } });
    assert.equal(denied.status(), 400);
    assert.equal((await other.request.get(`${base}/api/terminals/${retained.id}`)).status(), 404);
    await other.close();
    check('cross-user file and terminal denial');
    await page.getByRole('button', { name: 'Tuxee menu', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Settings', exact: true }).click();
    assert.equal(await parallelUploads.inputValue(), '8', 'parallel uploads persists across reload and login');
    await serverName.fill('   ');
    await color.locator('..').getByRole('button', { name: 'Reset', exact: true }).click();
    assert.equal((await markerBorder()).width, '1px');
    const lightDefaultBorder = await markerBorder();
    await page.keyboard.press('Escape');
    await page.locator('dialog:has(.settings-color)').waitFor({ state: 'detached' });
    assert.deepEqual(await markerBorder(), orangeBorder, 'cancelled reset restores the saved color');
    await checkFavicon('#ea580c');
    await page.getByRole('button', { name: 'Tuxee menu', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Settings', exact: true }).click();
    await serverName.fill('   ');
    await color.locator('..').getByRole('button', { name: 'Reset', exact: true }).click();
    await serverName.press('Enter');
    await page.locator('dialog:has(.settings-color)').waitFor({ state: 'detached' });
    assert.equal(await page.title(), `Tuxee ${hostname}`);
    assert.equal((await (await api('/me')).json()).settings.serverName, undefined);
    assert.equal((await (await api('/me')).json()).settings.serverColor, undefined);
    assert.deepEqual(await markerBorder(), lightDefaultBorder);
    await page.reload(); await page.locator('.topbar').waitFor();
    assert.deepEqual(await markerBorder(), lightDefaultBorder, 'saved reset survives reload');
    await checkFavicon();
    check('trimmed per-user server name persists across reload/login, stays private at logout and clears to hostname');
    check('color marker previews, resets, cancels, persists per user and restores standard borders in both themes');
    check('favicon hexagon follows marker changes without cached colors, preserves the penguin/transparency and resets across logout/accounts');
    check('parallel uploads defaults to four, discards unsaved edits and persists per user across reload/login');
    // Crowded tabs use the same UUI fitting rule on desktop and mobile.
    await page.waitForTimeout(300);
    const savedSettings = (await (await api('/me')).json()).settings;
    const crowded = structuredClone(savedSettings);
    while (crowded.workspaces.length < 12) {
        const n = crowded.workspaces.length + 1;
        crowded.workspaces.push({ id: `overflow-${n}`, name: `Workspace for project ${n}`, columns: 4, rows: 2, active: '', panels: [] });
    }
    const overflowWorkspace = crowded.workspaces.at(-1);
    overflowWorkspace.panels = Array.from({ length: 8 }, (_, i) => ({ id: `overflow-panel-${i}`, kind: i === 1 ? 'terminal' : 'files', path: a.home, x: i % 4, y: Math.floor(i / 4), w: 1, h: 1 }));
    overflowWorkspace.active = overflowWorkspace.panels[0].id;
    crowded.current = overflowWorkspace.id;
    await page.waitForLoadState('networkidle'); await page.goto('about:blank');
    assert.equal((await api('/settings', 'PUT', crowded)).status(), 200);
    await page.goto(base); await page.locator('.topbar').waitFor();
    await page.locator('.terminal-view[data-state=connected]').waitFor();
    await page.getByRole('button', { name: 'More desktops', exact: true }).waitFor();
    const fullFile = page.locator('.file-view').first();
    const terminalCount = (await (await api('/terminals')).json()).filter(info => !info.exited).length;
    await fullFile.getByRole('button', { name: 'File actions', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Open terminal here', exact: true }).click();
    await fullFile.locator('..').locator('.component-notifications').getByRole('status').filter({ hasText: 'Desktop full' }).waitFor();
    assert.equal((await (await api('/terminals')).json()).filter(info => !info.exited).length, terminalCount);
    await page.setViewportSize({ width: 900, height: 750 }); await page.waitForTimeout(250);
    assert.ok(await fullFile.locator('.file-actions').evaluate(bar => [...bar.children].every(button => button.getBoundingClientRect().right <= bar.getBoundingClientRect().right)));
    const headerFit = () => [...document.querySelectorAll('.workspace-tabs, .component-tabs')].filter(node => node.clientWidth).every(node => node.scrollWidth <= node.clientWidth + 1);
    assert.ok(await page.evaluate(headerFit));
    await page.getByRole('button', { name: 'More desktops', exact: true }).click();
    await page.locator('.overflow-tabs:popover-open').waitFor();
    assert.equal(await page.locator('dialog[open]').count(), 0);
    await page.keyboard.press('ArrowDown');
    assert.ok(await page.locator('.overflow-tabs').evaluate(node => node.contains(document.activeElement)));
    await page.keyboard.press('Escape');
    for (const width of [320, 390]) {
        await page.setViewportSize({ width, height: 844 }); await page.waitForTimeout(300);
        await page.getByRole('button', { name: 'More components', exact: true }).waitFor();
        assert.ok(await page.evaluate(headerFit));
        assert.equal(await page.locator('.topbar .add-panel').count(), 0);
        assert.equal(await page.locator('.component-controls .add-panel:visible').count(), 2);
        assert.ok(await page.locator('.component-controls').evaluate(node => node.scrollWidth <= node.clientWidth));
        await page.getByRole('button', { name: 'More components', exact: true }).click();
        assert.ok(await page.locator('.overflow-tabs:popover-open .component-tab').evaluateAll(tabs => tabs.every(tab => {
            const style = getComputedStyle(tab), icon = tab.querySelector('svg').getBoundingClientRect();
            const expected = tab.getBoundingClientRect().left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft);
            return Math.abs(icon.left - expected) < 1;
        })), 'overflow icons and names start at the left padding');
        assert.equal(await page.locator('.overflow-tabs:popover-open .panel-tools').count(), 0);
        await page.screenshot({ path: `test-results/mobile-component-menu-${width}.png` });
        if (width === 320) await page.keyboard.press('Escape');
    }
    const hiddenTab = page.locator('.overflow-tabs:popover-open .component-tab').last();
    const hiddenID = await hiddenTab.getAttribute('data-component-name');
    await hiddenTab.click();
    await page.waitForFunction(id => document.querySelector('.grid-stack-item:not([hidden])')?.getAttribute('data-panel') === id, hiddenID);
    assert.equal(await page.locator('.panel:visible').count(), 1);
    assert.ok(await page.evaluate(headerFit));
    await page.screenshot({ path: 'test-results/mobile-overflow.png' });
    await page.getByRole('button', { name: 'More desktops', exact: true }).click();
    const workspaceChoice = page.locator('.overflow-tabs:popover-open .workspace-tab').first();
    await workspaceChoice.click({ button: 'right' });
    assert.deepEqual(await page.getByRole('menuitem').allTextContents(), ['Activate', 'Rename', 'Clone', 'Default directory', 'Close']);
    await page.keyboard.press('Escape');
    assert.ok(await workspaceChoice.evaluate(node => node === document.activeElement));
    await page.keyboard.press('Escape');
    assert.ok(await page.getByRole('button', { name: 'More desktops', exact: true }).evaluate(node => node === document.activeElement));
    await page.getByRole('button', { name: 'More desktops', exact: true }).click();
    await workspaceChoice.click();
    await page.waitForFunction(() => document.querySelectorAll('.board').length === 1);
    assert.ok(await page.locator('#app').evaluate(node => node.classList.contains('compact')));
    assert.ok(await page.evaluate(headerFit));
    check('workspace and mobile component overflow menus stay within the header and switch correctly');
    await page.waitForLoadState('networkidle'); await page.goto('about:blank');
    assert.equal((await api('/settings', 'PUT', savedSettings)).status(), 200);
    await page.setViewportSize({ width: 1440, height: 1000 }); await page.goto(base); await page.locator('.topbar').waitFor();
    const shellDirectory = `${a.home}/tuxee-fixtures/terminal's folder`;
    await mkdir(shellDirectory); await chown(shellDirectory, a.uid, a.gid);
    for (const [width, height, directory] of [[1440, 1000, shellDirectory], [390, 844, a.home]]) {
        await page.setViewportSize({ width, height });
        await page.waitForFunction(compact => document.querySelector('#app').classList.contains('compact') === compact, width < 760);
        await page.getByRole('button', { name: 'New desktop', exact: true }).click();
        await page.waitForFunction(() => document.querySelectorAll('.board').length === 1);
        if (width >= 760) await twoPanelFixture();
        const browser = page.locator('.file-view');
        assert.equal(await browser.locator('..').getByRole('textbox', { name: 'File or directory path' }).inputValue(), a.home);
        const listed = page.waitForResponse(response => response.url().endsWith('/api/files') && response.request().postDataJSON()?.operation === 'list' && response.request().postDataJSON()?.path === directory);
        await browser.locator('..').getByRole('textbox', { name: 'File or directory path' }).fill(directory);
        await browser.locator('..').getByRole('textbox', { name: 'File or directory path' }).press('Enter');
        assert.equal((await listed).status(), 200);
        await browser.locator('.file-list:not(.loading)').waitFor();
        await page.waitForFunction(() => document.querySelector('.terminal-view')?.dataset.state === 'connected');
        const created = page.waitForResponse(response => response.url().endsWith('/api/terminals') && response.request().method() === 'POST' && response.request().postDataJSON()?.directory === directory);
        const openTerminal = browser.getByRole('button', { name: 'Open terminal here', exact: true });
        if (await openTerminal.isVisible()) await openTerminal.click();
        else {
            await browser.getByRole('button', { name: 'File actions', exact: true }).click();
            await page.getByRole('menuitem', { name: 'Open terminal here', exact: true }).click();
        }
        const response = await created; assert.equal(response.status(), 201);
        const terminal = await response.json();
        await page.locator(`.terminal-view[data-terminal="${terminal.id}"][data-state=connected]`).waitFor();
        await page.locator(`.terminal-view[data-terminal="${terminal.id}"] .xterm-helper-textarea`).focus();
        await page.keyboard.type("printf '\\nTUXEE_HERE_CWD='; pwd -P"); await page.keyboard.press('Enter');
        await page.waitForFunction(({ id, directory }) => document.querySelector(`.terminal-view[data-terminal="${id}"] .xterm-rows`)?.textContent.includes('TUXEE_HERE_CWD=' + directory), { id: terminal.id, directory });
        await page.reload();
        await page.locator(`.terminal-view[data-terminal="${terminal.id}"][data-state=connected]`).waitFor();
        assert.equal(await page.getByRole('textbox', { name: 'File or directory path', includeHidden: true }).inputValue(), directory);
        if (width < 760) assert.equal(await page.locator('.terminal-view:visible').getAttribute('data-terminal'), terminal.id);
        const activeTab = page.locator('.workspace-tab.active');
        if (!await activeTab.isVisible()) await page.getByRole('button', { name: 'More desktops', exact: true }).click();
        if (width < 760) {
            await activeTab.click({ button: 'right' });
            await page.getByRole('menuitem', { name: 'Close', exact: true }).click();
        } else {
            await page.locator('.workspace-tab-item.active .workspace-menu').click();
            await page.getByRole('menuitem', { name: 'Close', exact: true }).click();
        }
        await page.keyboard.press('Enter');
        await page.waitForFunction(id => fetch('/api/terminals/' + id).then(response => response.json()).then(info => Boolean(info.closedAt)), terminal.id);
        await page.waitForFunction(() => document.querySelectorAll('.board').length === 1);
        check(`Open terminal here: ${width < 760 ? 'mobile' : 'desktop'} directory and reload`);
    }
    check('Open terminal here uses the actual directory on desktop/mobile, survives reload, and respects workspace capacity');
    await page.setViewportSize({ width: 320, height: 844 }); await page.waitForTimeout(300);
    await page.getByRole('button', { name: 'New desktop', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('.board').length === 1);
    assert.equal(await page.getByRole('dialog').count(), 0);
    await page.locator('.component-controls').getByRole('button', { name: 'Add file browser', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('.file-view').length === 2);
    assert.equal(await page.locator('.file-view:visible').count(), 1);
    await page.locator('.component-controls').getByRole('button', { name: 'Add terminal', exact: true }).click();
    await page.locator('.terminal-view:visible[data-state=connected]').waitFor();
    assert.equal(await page.locator('.terminal-view').count(), 2);
    await page.screenshot({ path: 'test-results/mobile-component-additions.png' });
    await page.setViewportSize({ width: 1440, height: 1000 }); await page.waitForTimeout(300);
    assert.equal(await page.locator('.topbar .add-panel:visible').count(), 2);
    assert.equal(await page.locator('.component-controls:visible').count(), 0);
    assert.equal(await page.locator('.component-controls').count(), 1, 'responsive rerenders must remove the previous strip');
    check('mobile add controls stay beside component tabs, create/activate both types, and return to the desktop header on resize');
    for (const [width, height, columns, rows] of [[1440, 1000, 4, 2], [2560, 1080, 4, 2], [900, 1200, 2, 4]]) {
        await page.waitForTimeout(400); await page.goto('about:blank');
        await page.setViewportSize({ width, height });
        const vertical = rows === 4, hx = columns - 1, hy = rows - 1;
        const terminalRect = { x: 0, y: 0, w: vertical ? 2 : columns / 2, h: 2 };
        const blockers = vertical ? [{ x: 0, y: 2, w: 2, h: 1 }, { x: 0, y: 3, w: 1, h: 1 }]
            : [{ x: columns / 2, y: 0, w: columns / 2 - 1, h: 2 }, { x: hx, y: 0, w: 1, h: 1 }];
        const fixture = { theme: 'dark', current: 'drop-grid', workspaces: [{
            id: 'drop-grid', name: 'Drop grid', columns, rows, active: 'moving-terminal',
            panels: [{ id: 'moving-terminal', kind: 'terminal', path: a.home, ...terminalRect },
                ...blockers.map((rect, i) => ({ id: `blocker-${i}`, kind: 'files', path: a.home, ...rect }))],
        }] };
        assert.equal((await api('/settings', 'PUT', fixture)).status(), 200);
        await page.goto(base); await page.locator('.terminal-view[data-state=connected]').waitFor();
        const movingPanel = page.locator('[data-panel=moving-terminal]');
        const session = await page.locator('.terminal-view').getAttribute('data-terminal');
        const pid = (await (await api(`/terminals/${session}`)).json()).pid;
        await page.evaluate(() => window.droppedTerminal = document.querySelector('.terminal-view'));
        const neighbors = () => page.locator('[data-panel^="blocker-"]').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().toJSON()));
        const neighborsBefore = await neighbors(), bounds = await page.locator('.grid-stack').boundingBox();
        const cw = bounds.width / columns, ch = bounds.height / rows;
        const dragTo = async (trigger, x, y) => {
            const head = await trigger.boundingBox();
            await page.mouse.move(head.x + Math.min(10, head.width / 2), head.y + head.height / 2); await page.mouse.down();
            await page.mouse.move(bounds.x + x * cw, bounds.y + y * ch, { steps: 12 });
        };
        await dragTo(movingPanel.locator('.panel-header'), hx + .5, hy + .5);
        await page.locator('.dock-preview[data-edge=empty]:not(.invalid)').waitFor();
        await checkGridDragLayers();
        if (width === 2560) await page.screenshot({ path: 'test-results/grid-drop-small-hole.png' });
        await page.mouse.up(); await page.waitForTimeout(220);
        assert.deepEqual(await movingPanel.evaluate(node => ['x', 'y', 'w', 'h'].map(key => Number(node.getAttribute(`gs-${key}`) || (key === 'w' || key === 'h' ? 1 : 0)))), [hx, hy, 1, 1]);
        assert.deepEqual(await neighbors(), neighborsBefore);
        assert.ok(await page.evaluate(() => window.droppedTerminal === document.querySelector('.terminal-view')));
        assert.equal((await (await api(`/terminals/${session}`)).json()).pid, pid);
        await command("printf '\\nDROP_RESULT=%s\\n' \"$((6*7))\"");
        await page.waitForFunction(() => document.querySelector('.xterm-rows')?.textContent.includes('DROP_RESULT=42'));
        const smallBox = await movingPanel.boundingBox();
        await dragTo(movingPanel.locator('.panel-header'), vertical ? hx + 8 / cw : hx + .5, vertical ? hy + .5 : hy + 8 / ch);
        await page.locator('.dock-preview[data-edge=empty]:not(.invalid)').waitFor();
        await page.keyboard.press('Escape');
        await page.mouse.up(); await page.waitForTimeout(220);
        assert.deepEqual(await movingPanel.boundingBox(), smallBox);
        assert.deepEqual(await neighbors(), neighborsBefore);
        await dragTo(page.getByRole('button', { name: 'Add file browser', exact: true }), 1, 1);
        await page.locator('.dock-preview[data-edge=empty]:not(.invalid)').waitFor();
        await checkGridDragLayers();
        await page.mouse.up(); await page.waitForTimeout(300);
        const added = page.locator('.grid-stack-item:has(.file-view):not([data-panel^="blocker-"])');
        assert.deepEqual(await added.evaluate(node => ['x', 'y', 'w', 'h'].map(key => Number(node.getAttribute(`gs-${key}`) || (key === 'w' || key === 'h' ? 1 : 0)))), [0, 0, 2, 2]);
        await page.waitForTimeout(400); await page.reload();
        await page.locator(`.terminal-view[data-terminal="${session}"][data-state=connected]`).waitFor();
        assert.deepEqual(await movingPanel.evaluate(node => ['x', 'y', 'w', 'h'].map(key => Number(node.getAttribute(`gs-${key}`) || (key === 'w' || key === 'h' ? 1 : 0)))), [hx, hy, 1, 1]);
        assert.deepEqual(await added.evaluate(node => ['x', 'y', 'w', 'h'].map(key => Number(node.getAttribute(`gs-${key}`) || (key === 'w' || key === 'h' ? 1 : 0)))), [0, 0, 2, 2]);
        await page.waitForTimeout(400); await page.goto('about:blank'); await api(`/terminals/${session}`, 'DELETE');
        check(`${columns}x${rows} grid: large terminal fits one-cell hole, relocation preview cancels without moving neighbors, add icon fills four cells, sizes persist`);
    }
    assert.deepEqual(errors, []);
    check('no browser exceptions or unexpected console errors');
    assert.deepEqual(external, []);
    check('all frontend assets and requests stay on this instance');
}
catch (error) {
    await page.screenshot({ path: 'test-results/failure.png' });
    console.log(await page.evaluate(() => ({ transfers: window.transferHistory?.slice(-5), worker: !!navigator.serviceWorker?.controller })));
    console.log(JSON.stringify({ errors, frames }, null, 2));
    throw error;
}
finally {
    await browser.close();
}
