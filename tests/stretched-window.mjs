import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { chmod, chown, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { appPage } from './app-page.mjs';

// A lone window covering all eight cells renders borderless without entering maximized presentation.
const run = (command, args, input) => {
    const result = spawnSync(command, args, { input, encoding: 'utf8' });
    assert.equal(result.status, 0, `${command}: ${result.stderr}`); return result.stdout.trim();
};
const shots = 'test-results/stretched-window';
const home = await mkdtemp('/tmp/tuxee-stretched-user-'), state = await mkdtemp('/tmp/tuxee-stretched-server-');
const user = `tuxee-stretch-${process.pid}`, password = randomBytes(24).toString('base64url');
run('useradd', ['-M', '-d', home, '-s', '/bin/bash', '-c', 'Tuxee prototype test', user]);
const [, , uid, gid] = run('getent', ['passwd', user]).split(':');
await writeFile(home + '/notes.txt', 'notes\n'); await chown(home + '/notes.txt', +uid, +gid);
await chown(home, +uid, +gid); run('chpasswd', [], `${user}:${password}\n`);
await chmod(state, 0o755); await copyFile(process.env.TUXEE_TEST_BINARY || './bin/tuxee', state + '/tuxee'); await chmod(state + '/tuxee', 0o755);
const env = { ...process.env }; delete env.TUXEE_HTTP_PORT; delete env.TUXEE_HTTPS_PORT;
const server = spawn(state + '/tuxee', ['serve', '--http', '--bind', '127.0.0.1:0', '--state', state + '/state'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
const stopped = new Promise(resolve => server.once('exit', resolve));
let browser, api, serverError = '';
server.stderr.on('data', data => serverError += data);
try {
    const base = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Error('server startup timed out')), 10000);
        server.stdout.on('data', data => { const match = String(data).match(/listening at (http:\/\/\S+)/); if (match) { clearTimeout(timer); resolve(match[1]); } });
        server.once('exit', () => { clearTimeout(timer); reject(Error('server exited: ' + serverError)); });
    });
    await mkdir(shots, { recursive: true });
    browser = await chromium.launch({ executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    assert.equal((await context.request.post(base + '/api/login', { data: { username: user, password }, headers: { 'X-Tuxee-Client': 'web' } })).status(), 200);
    const { csrf } = await (await context.request.get(base + '/api/me')).json();
    api = (path, method = 'GET', data) => context.request.fetch(base + '/api' + path, { method, data, headers: { 'X-Tuxee-CSRF': csrf, 'X-Tuxee-Client': 'web' } });
    const page = await appPage(context), errors = [];
    page.setDefaultTimeout(10000); page.on('pageerror', error => errors.push(error.message));
    const item = id => page.locator(`[data-panel="${id}"]`), title = id => page.locator(`[data-component-name="${id}"]`);
    const board = page.locator('.board:not([inert])');
    const panel = (id, x, y, w, h, extra = {}) => ({ id, kind: 'files', path: home, x, y, w, h, ...extra });
    const workspace = (id, panels, extra = {}) => ({ id, name: id, columns: 4, rows: 2, active: panels[0]?.id || '', panels, ...extra });
    const current = async () => { const s = (await (await api('/me')).json()).settings; return s.workspaces.find(w => w.id === s.current); };
    async function settled() {
        await page.waitForFunction(() => !document.querySelector('.component-flight') && !document.getAnimations().some(a => a.effect?.target?.matches?.('.grid-stack-item, .workspace-track, .grid-stack-item-content')));
        await page.waitForTimeout(300);
        assert.deepEqual(errors, []);
    }
    async function fixture(workspaces, theme = 'dark') {
        await page.goto('about:blank');
        assert.equal((await api('/settings', 'PUT', { theme, howToSeen: true, current: workspaces[0].id, workspaces })).status(), 200);
        await page.goto(base); await item(workspaces[0].panels[0].id).waitFor();
        await page.waitForFunction(() => [...document.querySelectorAll('[data-panel]')].every(n => n.querySelector('.terminal-view') ? n.querySelector('.terminal-view').dataset.state === 'connected' : n.querySelector('.file-entry')));
        await settled();
    }
    // Capture board and frame styles synchronously so polling cannot observe replaced nodes.
    const frame = id => page.evaluate(id => {
        const board = document.querySelector('.board:not([inert])'), node = document.querySelector(`[data-panel="${id}"]`);
        const content = node.querySelector('.panel'), grid = board.querySelector('.grid-stack').getBoundingClientRect(), rect = content.getBoundingClientRect();
        const style = getComputedStyle(content), after = getComputedStyle(content, '::after');
        const max = node.querySelector('.window-maximize');
        return {
            borderless: board.classList.contains('borderless-board'), padding: getComputedStyle(board).paddingTop,
            border: style.borderTopWidth, radius: style.borderTopLeftRadius, shadow: style.boxShadow, focusRing: after.content,
            fill: Math.abs(rect.left - grid.left) < 1 && Math.abs(rect.top - grid.top) < 1 && Math.abs(rect.right - grid.right) < 1 && Math.abs(rect.bottom - grid.bottom) < 1,
            maxActive: max.classList.contains('active'), maxPressed: max.getAttribute('aria-pressed'), minimizeShown: !node.querySelector('.window-minimize').hidden,
        };
    }, id);
    const expectBorderless = (f, label) => {
        assert.equal(f.borderless, true, label); assert.equal(f.padding, '0px', label); assert.equal(f.border, '0px', label);
        assert.equal(f.radius, '0px', label); assert.equal(f.shadow, 'none', label); assert.equal(f.focusRing, 'none', label); assert.ok(f.fill, label + ': fills the grid');
    };
    const expectFramed = (f, label) => { assert.equal(f.borderless, false, label); assert.equal(f.padding, '3px', label); assert.equal(f.border, '1px', label); assert.equal(f.radius, '12px', label); };

    // 1. Lone stretched window: borderless, maximize not pressed, minimize available, no bar.
    await fixture([workspace('one', [panel('files', 0, 0, 4, 2)])]);
    let f = await frame('files');
    expectBorderless(f, 'stretched window'); assert.equal(f.maxActive, false); assert.equal(f.maxPressed, 'false'); assert.equal(f.minimizeShown, true);
    assert.equal(await page.locator('.window-bar').isVisible(), false);
    await item('files').locator('.file-entry').first().click(); f = await frame('files'); assert.equal(f.focusRing, 'none', 'no focus edge when borderless');
    await page.screenshot({ path: `${shots}/1-stretched-dark.png` });
    assert.equal((await current()).maximized, undefined);

    // 2. A toolbar addition splits the stretched window instead of swapping a maximized selection.
    await page.locator('.add-panel[aria-label="Add terminal"]').click(); await settled();
    let ws = await current(); assert.equal(ws.maximized, undefined); assert.equal(ws.panels.filter(p => !p.minimized).length, 2, 'addition splits the stretched window');
    const added = ws.panels.find(p => p.id !== 'files').id;
    expectFramed(await frame('files'), 'split after addition'); expectFramed(await frame(added), 'new window framed');
    await page.screenshot({ path: `${shots}/2-split-after-add.png` });

    // 3. Closing the neighbour expands the terminal survivor to every cell, which turns borderless again.
    // File browsers stay at most two cells wide after automatic expansion, so they remain framed.
    await item('files').locator('.panel-tools button[aria-label="Close window"]').click();
    await page.waitForTimeout(80); await page.screenshot({ path: `${shots}/3a-closing-midway.png` });
    await item('files').waitFor({ state: 'detached' }); await settled();
    expectBorderless(await frame(added), 'terminal survivor after closure');
    await page.screenshot({ path: `${shots}/3b-closed-survivor.png` });

    // 4. Maximize on a stretched window keeps the same look and only toggles the button; unmaximize stays borderless.
    await item(added).locator('.window-maximize').click(); await settled();
    f = await frame(added); expectBorderless(f, 'maximized'); assert.equal(f.maxActive, true); assert.equal(f.minimizeShown, false);
    await item(added).locator('.window-maximize').click(); await settled();
    f = await frame(added); expectBorderless(f, 'unmaximized stretched'); assert.equal(f.maxActive, false); assert.equal(f.minimizeShown, true);

    // 4b. A maximized one-cell window's header menu adds like the navbar: the new window becomes the
    // maximized selection and the previous one moves to the bar instead of the action being disabled.
    await fixture([workspace('one', [panel('small', 0, 0, 1, 1), panel('other', 1, 0, 1, 1)], { maximized: 'small' })]);
    await item('small').locator('.panel-header').click({ button: 'right', position: { x: 60, y: 10 } });
    const addFromMenu = page.getByRole('menu').getByRole('menuitem', { name: 'Add terminal', exact: true });
    assert.ok(await addFromMenu.isEnabled(), 'header addition enabled while maximized'); await addFromMenu.click(); await settled();
    ws = await current(); const fromMenu = ws.panels.find(p => !['small', 'other'].includes(p.id));
    assert.ok(fromMenu, 'header addition created a window'); assert.equal(ws.maximized, fromMenu.id); assert.equal(ws.panels.length, 3);
    assert.deepEqual(['x', 'y', 'w', 'h'].map(k => ws.panels.find(p => p.id === 'small')[k]), [0, 0, 1, 1], 'previous window keeps its saved rectangle');
    assert.equal(await title('small').isVisible(), true, 'previous window moves to the bar');
    await page.screenshot({ path: `${shots}/4b-maximized-menu-add.png` });
    for (const terminal of await (await api('/terminals')).json()) await api('/terminals/' + terminal.id, 'DELETE');

    // 5. Minimized windows stay in the bar as ordinary minimized tabs; restoring one splits the desktop.
    await fixture([workspace('one', [panel('files', 0, 0, 4, 2, { kind: 'terminal' }), panel('hidden', 0, 0, 2, 2, { minimized: true })])]);
    expectBorderless(await frame('files'), 'stretched beside minimized');
    assert.equal(await page.locator('.window-bar').isVisible(), true);
    await page.screenshot({ path: `${shots}/5a-stretched-with-bar.png` });
    await title('hidden').click(); await settled();
    ws = await current(); assert.equal(ws.maximized, undefined); assert.equal(ws.panels.filter(p => !p.minimized).length, 2, 'restore splits rather than swaps');
    expectFramed(await frame('files'), 'split after restore');
    await page.screenshot({ path: `${shots}/5b-restored-split.png` });
    await item('hidden').locator('.window-minimize').click(); await settled();
    expectBorderless(await frame('files'), 'minimizing the neighbour expands the survivor borderless');

    // 6. Edge resize from a stretched window returns it to framed grid geometry.
    const grip = await item('files').locator('.panel-resize-e').boundingBox(), grid = await board.locator('.grid-stack').boundingBox();
    const gripX = grip.x + 2, gripY = grip.y + grip.height / 2;
    assert.ok(gripX < grid.x + grid.width, 'edge grip stays reachable inside the borderless frame');
    assert.equal(await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.classList.contains('panel-resize-e'), [gripX, gripY]), true, 'edge grip sits above content');
    await page.mouse.move(gripX, gripY); await page.mouse.down();
    await page.mouse.move(gripX - grid.width / 2, gripY, { steps: 8 });
    await page.screenshot({ path: `${shots}/6a-resizing.png` });
    await page.mouse.up(); await settled();
    ws = await current(); assert.deepEqual(['x', 'y', 'w', 'h'].map(k => ws.panels.find(p => p.id === 'files')[k]), [0, 0, 2, 2]);
    expectFramed(await frame('files'), 'resized');
    await page.screenshot({ path: `${shots}/6b-resized.png` });

    // 7. Dividers can stretch a window back across the desktop; header double-click expands it too.
    await item('files').locator('.panel-header').dblclick({ position: { x: 60, y: 10 } }); await settled();
    expectBorderless(await frame('files'), 'double-click expansion');

    // 8. Dragging the stretched window's header to a half-screen target shows a framed preview and settles framed.
    const head = await item('files').locator('.panel-header').boundingBox();
    await page.mouse.move(head.x + 60, head.y + head.height / 2); await page.mouse.down();
    await page.mouse.move(grid.x + grid.width - 3, grid.y + grid.height / 2, { steps: 16 });
    await page.locator('.dock-preview.visible:not(.invalid)').waitFor(); await page.waitForTimeout(400);
    const preview = await page.locator('.dock-preview.visible:not(.invalid)').boundingBox();
    assert.ok(Math.abs(preview.x + preview.width - (grid.x + grid.width - 3)) < 2, 'preview leaves room for the restored board padding');
    await page.screenshot({ path: `${shots}/8a-dragging.png` });
    await page.mouse.up(); await settled();
    expectFramed(await frame('files'), 'dragged to half');
    await page.screenshot({ path: `${shots}/8b-dragged-half.png` });

    // 9. Light theme, terminal window and compact mode.
    await fixture([workspace('one', [panel('shell', 0, 0, 4, 2, { kind: 'terminal' })])], 'light');
    expectBorderless(await frame('shell'), 'light terminal');
    await page.screenshot({ path: `${shots}/9-stretched-light-terminal.png` });
    await item('shell').locator('.window-minimize').click(); await settled();
    assert.equal((await current()).panels[0].minimized, true);
    await page.screenshot({ path: `${shots}/9b-minimized.png` });
    await title('shell').click(); await settled();
    expectBorderless(await frame('shell'), 'restored into an empty desktop');
    await page.setViewportSize({ width: 600, height: 800 }); await settled();
    assert.equal(await board.evaluate(n => n.classList.contains('borderless-board')), false, 'compact mode keeps its own presentation');
    await page.screenshot({ path: `${shots}/9c-compact.png` });
    await page.setViewportSize({ width: 1440, height: 900 }); await settled();
    expectBorderless(await frame('shell'), 'back to desktop');
    // Portrait orientation transposes the stretched window, which still covers every cell.
    await page.setViewportSize({ width: 900, height: 1300 }); await settled();
    expectBorderless(await frame('shell'), 'portrait');
    await page.screenshot({ path: `${shots}/9d-portrait.png` });
    for (const terminal of await (await api('/terminals')).json()) await api('/terminals/' + terminal.id, 'DELETE');
    assert.deepEqual(errors, []);
    console.log('PASS stretched lone window renders borderless without maximize semantics');
} finally {
    try { if (api) for (const terminal of await (await api('/terminals')).json()) await api('/terminals/' + terminal.id, 'DELETE'); } catch {}
    await browser?.close(); server.kill('SIGTERM'); await stopped;
    spawnSync('pkill', ['-KILL', '-u', uid]); run('userdel', [user]);
    await rm(home, { recursive: true, force: true }); await rm(state, { recursive: true, force: true });
}
