import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { chmod, chown, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { appPage } from './app-page.mjs';

const run = (command, args, input) => {
    const result = spawnSync(command, args, { input, encoding: 'utf8' });
    assert.equal(result.status, 0, `${command}: ${result.stderr}`); return result.stdout.trim();
};
const home = await mkdtemp('/tmp/tuxee-windows-user-'), state = await mkdtemp('/tmp/tuxee-windows-server-');
const user = `tuxee-windows-${process.pid}`, password = randomBytes(24).toString('base64url');
run('useradd', ['-M', '-d', home, '-s', '/bin/bash', '-c', 'Tuxee prototype test', user]);
const [, , uid, gid] = run('getent', ['passwd', user]).split(':');
await chown(home, +uid, +gid); run('chpasswd', [], `${user}:${password}\n`);
await writeFile(home + '/draft.txt', 'original\n'); await chown(home + '/draft.txt', +uid, +gid);
await chmod(state, 0o755); await copyFile('./bin/tuxee', state + '/tuxee'); await chmod(state + '/tuxee', 0o755);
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
    browser = await chromium.launch({ executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
    const context = await browser.newContext({ viewport: { width: 1440, height: 950 }, hasTouch: true });
    assert.equal((await context.request.post(base + '/api/login', { data: { username: user, password }, headers: { 'X-Tuxee-Client': 'web' } })).status(), 200);
    const { csrf } = await (await context.request.get(base + '/api/me')).json();
    api = (path, method = 'GET', data) => context.request.fetch(base + '/api' + path, { method, data, headers: { 'X-Tuxee-CSRF': csrf, 'X-Tuxee-Client': 'web' } });
    const response = await api('/terminals', 'POST', { directory: home, name: 'Window shell', columns: 80, rows: 24 });
    assert.equal(response.status(), 201); const terminal = await response.json();
    const page = await appPage(context), errors = [], sockets = [];
    let terminalResizes = 0, guiResizes = 0;
    page.setDefaultTimeout(10000); page.on('pageerror', error => errors.push(error.message));
    page.on('websocket', socket => {
        if (socket.url().includes('/display/ws')) socket.on('framesent', ({ payload }) => { if (typeof payload !== 'string' && payload[0] === 251) guiResizes++; });
        if (!socket.url().includes(`/terminals/${terminal.id}/ws`)) return;
        sockets.push(socket);
        socket.on('framesent', ({ payload }) => { if (typeof payload === 'string' && JSON.parse(payload).type === 'resize') terminalResizes++; });
    });
    const item = id => page.locator(`[data-panel="${id}"]`), title = id => page.locator(`[data-component-name="${id}"]`);
    const menu = page.locator('.menu-actions.popover-menu');
    const panel = (id, x, y, w, h, extra = {}) => ({ id, kind: 'files', path: home, x, y, w, h, ...extra });
    const shell = (minimized = false) => panel('shell', 2, 0, 2, 2, { kind: 'terminal', terminal: terminal.id, minimized });
    const workspace = (id, panels) => ({ id, name: id, columns: 4, rows: 2, active: panels[0]?.id || '', panels });
    const snapshot = async () => (await (await api('/me')).json()).settings;
    async function settled() {
        await page.waitForFunction(() => !document.querySelector('.board') || document.querySelector('#app').classList.contains('compact') === (innerWidth < 760 || innerHeight < 480));
        await page.waitForFunction(() => !document.querySelector('.component-flight') && !document.getAnimations().some(a => a.effect?.target?.matches?.('.grid-stack-item, .workspace-track')));
        await page.waitForTimeout(300); // Existing trailing settings debounce.
        assert.deepEqual(errors, []);
    }
    async function fixture(workspaces, panelPosition = 'top') {
        await settled(); await page.goto('about:blank');
        const response = await api('/settings', 'PUT', { theme: 'dark', howToSeen: true, current: workspaces[0].id, workspaces, panelPosition });
        assert.equal(response.status(), 200, await response.text());
        await page.goto(base); await item(workspaces[0].panels[0].id).waitFor({ state: 'attached' });
        await page.waitForFunction(() => [...document.querySelectorAll('[data-panel]')].every(panel => {
            const terminal = panel.querySelector('.terminal-view');
            if (terminal) return terminal.dataset.state === 'connected';
            // Parked file lists load entries but virtualize all rows until visible.
            const list = panel.querySelector('.file-list');
            return list && (panel.checkVisibility() ? list.querySelector('.file-entry') : Number(list.style.getPropertyValue('--file-count')) > 0);
        }));
        await settled();
    }
    const geometry = ws => ws.panels.map(({ id, x, y, w, h, minimized }) => ({ id, x, y, w, h, minimized: !!minimized }));
    const current = async () => { const s = await snapshot(); return s.workspaces.find(w => w.id === s.current); };
    async function assertGrid(ws) {
        const expected = ws.panels.filter(p => !p.minimized).map(({ id, x, y, w, h }) => ({ id, x, y, w, h }));
        const actual = await page.evaluate(panels => panels.map(({ id }) => {
            const node = document.querySelector(`[data-panel="${id}"]`);
            if (!node.checkVisibility()) throw Error('visible window hidden: ' + id);
            return { id, ...Object.fromEntries(['x','y','w','h'].map(k => [k, Number(node.getAttribute('gs-' + k) || (k === 'w' || k === 'h' ? 1 : 0))])) };
        }), expected);
        assert.deepEqual(actual, expected, 'rendered grid cells match saved geometry');
    }
    async function minimize(id) { await item(id).locator('.window-minimize').click(); await settled(); }
    async function restore(id) { await title(id).click(); await settled(); }
    async function maximize(id) { await item(id).locator('.window-maximize').click(); await settled(); }
    async function select(id) { await page.locator(`.workspace-tab-item[data-workspace="${id}"] .workspace-tab`).click(); await settled(); }
    async function drag(id, destination, cancel = false) {
        const from = await title(id).boundingBox(), to = await destination.boundingBox();
        await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2); await page.mouse.down();
        await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 12 });
        if (cancel) await page.keyboard.press('Escape');
        await page.mouse.up(); await settled();
    }
    async function dropAt(source, x, y, cancel = false) {
        const from = await source.boundingBox();
        await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2); await page.mouse.down();
        await page.mouse.move(from.x + from.width / 2 + 10, from.y + from.height / 2 + 20, { steps: 2 });
        const grid = await page.locator('.board:not([inert]) .grid-stack').boundingBox();
        await page.mouse.move(grid.x + grid.width * x, grid.y + grid.height * y, { steps: 10 });
        await page.locator('.dock-preview.visible:not(.invalid)').waitFor();
        if (cancel) await page.keyboard.press('Escape');
        await page.mouse.up(); await settled();
    }
    for (const position of ['top', 'bottom', 'left', 'right']) for (const count of [1, 2]) {
        const vertical = position === 'left' || position === 'right';
        await fixture([workspace('origin', [panel('visible', 0, 0, 4, 2), shell(true), ...(count === 2 ? [panel('second', 0, 0, 1, 1, { minimized: true })] : [])]), workspace('away', [])], position);
        const before = await current(), connectionCount = sockets.length;
        for (const destination of ['bar', 'cancel', 'desktop', 'navbar']) {
            const source = await title('shell').boundingBox(), group = title('shell').locator('..');
            const x = source.x + source.width / 2, y = source.y + source.height / 2;
            await page.mouse.move(x, y); await page.mouse.down();
            await page.mouse.move(x + (vertical ? 0 : 8), y + (vertical ? 8 : 0), { steps: 2 });
            const preview = page.locator('.tab-drag-preview');
            assert.equal(await preview.count(), 1, `${position}/${count}: drag lifts inside the bar`);
            assert.equal(await group.evaluate(n => getComputedStyle(n).visibility), 'hidden');
            assert.equal(await page.locator('.tab-placeholder:not([hidden])').count(), 1);
            assert.equal(await page.locator('.panel-dragging').count(), 0, 'bar dragging does not start restoration');
            const first = await preview.boundingBox();
            await page.mouse.move(x + (vertical ? 0 : 12), y + (vertical ? 12 : 0), { steps: 3 });
            const moved = await preview.boundingBox(), axis = vertical ? 'y' : 'x';
            assert.ok(Math.abs(moved[axis] - first[axis] - 4) < 1, 'preview follows every movement within the bar');
            if (count === 1 && destination === 'bar') {
                await mkdir('test-results', { recursive: true });
                await page.screenshot({ path: `test-results/single-window-drag-${position}.png` });
            }
            if (destination === 'desktop' || destination === 'navbar') {
                const target = await page.locator(destination === 'desktop' ? '.board:not([inert]) .grid-stack' : '[data-workspace=away] .workspace-tab').boundingBox();
                await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 12 });
                await page.locator('.panel-dragging').waitFor({ state: 'attached' });
                assert.equal(await group.evaluate(n => getComputedStyle(n).visibility), 'hidden', 'handoff keeps the source lifted');
                if (destination === 'navbar') assert.ok(await preview.isVisible(), 'navbar handoff keeps tab appearance');
            }
            if (destination !== 'bar') await page.keyboard.press('Escape');
            await page.mouse.up(); await settled();
            assert.equal(await page.locator('.tab-drag-preview, .tab-placeholder, .panel-dragging').count(), 0);
            assert.deepEqual(await current(), before, `${position}/${count}/${destination}: release/cancellation preserves the minimized window`);
            assert.ok(await title('shell').isVisible());
            assert.equal(sockets.length, connectionCount);
        }
        await restore('shell');
        assert.ok(await item('shell').isVisible(), 'ordinary clicks still restore the window');
        assert.equal((await (await api('/terminals/' + terminal.id)).json()).pid, terminal.pid);
    }
    console.log('PASS one/two minimized windows: immediate drag, pointer tracking, release/cancel, desktop/navbar handoff and click restore in all four panel positions');

    for (const edge of ['top', 'bottom', 'left', 'right']) {
        await fixture([workspace('origin', [shell(), panel('neighbor', 0, 0, 2, 2)]), workspace('away', [])], edge);
        await page.evaluate(() => document.documentElement.style.setProperty('--server-marker-border', '4px solid rgb(0, 160, 244)'));
        const facing = { top: 'bottom', bottom: 'top', left: 'right', right: 'left' }[edge];
        const border = locator => locator.evaluate((n, side) => getComputedStyle(n).getPropertyValue('border-' + side), facing);
        assert.equal(await border(page.locator('.topbar')), '4px solid rgb(0, 160, 244)');
        const neighbor = await item('neighbor').boundingBox(), grid = await page.locator('.grid-stack').boundingBox();
        const head = await item('shell').locator('.panel-header').boundingBox();
        const bar = await page.locator('.topbar').boundingBox();
        const x = bar.x + bar.width / 2, y = bar.y + bar.height / 2;
        await page.mouse.move(head.x + 15, head.y + head.height / 2); await page.mouse.down();
        await page.mouse.move(grid.x + grid.width / 2, grid.y + grid.height / 2);
        assert.equal(await page.locator('.window-bar').isVisible(), false);
        await page.mouse.move(x, y);
        assert.equal(await page.locator('.drop-overlay .tab-placeholder:not([hidden])').count(), 1, edge + ' blank navbar accepts a window');
        assert.deepEqual(await item('neighbor').boundingBox(), neighbor);
        assert.deepEqual(await page.locator('.grid-stack').boundingBox(), grid);
        assert.equal(await border(page.locator('.drop-overlay')), '4px solid rgb(0, 160, 244)');
        if (edge === 'top' || edge === 'bottom') assert.match(await border(page.locator('.topbar')), /^0px/);
        await page.waitForTimeout(220);
        await page.screenshot({ path: 'test-results/window-drop-overlay-' + edge + '.png' });
        await page.mouse.move(grid.x + grid.width / 2, grid.y + grid.height / 2);
        assert.equal(await page.locator('.window-bar').isVisible(), false);
        await page.mouse.move(x, y); await page.mouse.up(); await settled();
        assert.ok((await current()).panels.find(p => p.id === 'shell').minimized, edge + ' quick release minimizes');
        const horizontal = edge === 'top' || edge === 'bottom';
        assert.equal(await border(page.locator(horizontal ? '.window-bar' : '.topbar')), '4px solid rgb(0, 160, 244)');
        await page.screenshot({ path: 'test-results/window-marker-' + edge + '.png' });
        if (horizontal) {
            await page.setViewportSize({ width: 390, height: 844 });
            await page.locator('#app.compact').waitFor();
            assert.equal(await border(page.locator('.component-controls')), '4px solid rgb(0, 160, 244)');
            assert.match(await border(page.locator('.topbar')), /^0px/);
            await page.screenshot({ path: 'test-results/window-marker-compact-' + edge + '.png' });
            await page.setViewportSize({ width: 1440, height: 950 });
        }
    }
    console.log('PASS delayed overlays, stationary neighbor geometry and blank navbar flicks on all four edges');
    for (const overflow of [false, true]) {
        const hidden = overflow ? Array.from({ length: 12 }, (_, i) => panel(`header${i}`, 0, 0, 1, 1, { minimized: true })) : [];
        const away = overflow ? Array.from({ length: 12 }, (_, i) => workspace(`Header destination ${i}`, [])) : [workspace('away', [])];
        await fixture([workspace('origin', [shell(), ...hidden]), ...away]);
        const before = await current(), connectionCount = sockets.length;
        for (const cancel of [true, false]) {
            const head = await item('shell').locator('.terminal-tab').boundingBox(), resizeCount = terminalResizes;
            await page.mouse.move(head.x + 15, head.y + head.height / 2); await page.mouse.down();
            await page.mouse.move(head.x + 25, head.y + 30, { steps: 3 });
            const top = await page.locator('.topbar').boundingBox();
            await page.mouse.move(top.x + top.width - 10, top.y + top.height / 2);
            const bar = await page.locator('.window-bar').boundingBox();
            const grid = await page.locator('.board:not([inert]) .grid-stack').boundingBox();
            await page.mouse.move(bar.x + 20, bar.y + bar.height / 2, { steps: 8 });
            const preview = await page.locator('.tab-drag-preview').elementHandle();
            for (const y of [bar.y + 1, (top.y + top.height + bar.y) / 2, top.y + top.height - 1, top.y + top.height / 2]) {
                await page.mouse.move(top.x + top.width - 10, y, { steps: 4 });
                assert.ok(await preview.evaluate(n => n.isConnected && n.matches(':popover-open')), 'one tab preview spans both header rows and their seam');
                assert.equal(await page.locator('.panel-dragging.panel-tab-preview').count(), 1, 'header movement never restores the full window preview');
            }
            await page.waitForTimeout(220);
            const compact = await preview.boundingBox();
            assert.ok(compact.height <= bar.height && compact.width < 250, 'navbar retains the minimized-tab dimensions');
            assert.equal(await page.locator('.tab-placeholder:not([hidden])').count(), 1, 'navbar space reserves a minimize drop slot');
            await page.mouse.move(bar.x + 20, bar.y + bar.height / 2, { steps: 8 });
            assert.equal(await page.locator('.tab-placeholder:not([hidden])').count(), 1, 'returning to the minimize bar restores its placement gap');
            await page.mouse.move(grid.x + grid.width / 2, grid.y + grid.height / 2, { steps: 8 });
            assert.equal(await page.locator('.tab-drag-preview, .panel-tab-preview').count(), 0, 'returning to the desktop restores the window form');
            await page.mouse.move(top.x + top.width - 10, top.y + top.height / 2);
            assert.equal(await page.locator('.panel-dragging.panel-tab-preview').count(), 1, 'a direct navbar entry also uses tab form');
            if (overflow) {
                const more = await page.locator('.window-bar .overflow-toggle').boundingBox();
                await page.mouse.move(more.x + more.width / 2, more.y + more.height / 2, { steps: 6 });
                const row = await title('header11').boundingBox();
                await page.mouse.move(row.x + row.width / 2, row.y + row.height / 2, { steps: 6 });
                const workspaceMore = await page.locator('.workspace-tabs .overflow-toggle').boundingBox();
                await page.mouse.move(workspaceMore.x + workspaceMore.width / 2, workspaceMore.y + workspaceMore.height / 2, { steps: 8 });
                assert.ok(await page.locator('.tab-drag-preview').isVisible(), 'opening desktop overflow keeps the preview visible');
            }
            const target = page.locator(`.workspace-tab-item[data-workspace="${away.at(-1).id}"]`), destination = await target.boundingBox();
            await page.mouse.move(destination.x + destination.width / 2, destination.y + destination.height / 2, { steps: 8 });
            assert.equal(await target.getAttribute('data-component-drop'), 'allowed');
            assert.ok(await page.locator('.tab-drag-preview .component-tab').isVisible(), 'desktop drop targets retain full tab chrome');
            assert.equal(terminalResizes, resizeCount, 'header previews never resize the live terminal');
            if (cancel) await page.keyboard.press('Escape');
            await page.mouse.up();
            if (!cancel) assert.ok((await page.locator('.component-flight').boundingBox()).width < 250, 'desktop landing starts at the compact preview size');
            await settled();
            assert.equal(await page.locator('.tab-drag-preview, .tab-placeholder, .panel-tab-preview').count(), 0);
            if (cancel) assert.deepEqual(await current(), before, 'header cancellation preserves the source layout');
            else {
                assert.equal((await current()).panels.some(p => p.id === 'shell'), false);
                assert.equal((await snapshot()).workspaces.at(-1).panels[0].terminal, terminal.id, 'drop moves the same terminal to its desktop');
            }
            assert.equal(sockets.length, connectionCount);
            assert.equal((await (await api('/terminals/' + terminal.id)).json()).pid, terminal.pid);
        }
    }
    console.log('PASS uninterrupted tab previews across both header rows, overflow menus, desktop return, cancellation and cross-desktop drops');

    for (const maximized of [false, true]) for (const overflow of [false, true]) {
        const hidden = Array.from({ length: 12 }, (_, i) => panel(`handoff${i}`, 0, 0, 1, 1, { minimized: true }));
        await fixture([workspace('origin', [panel('visible', 0, 0, 4, 2), ...(overflow ? [...hidden, shell(true)] : [shell(true), ...hidden])])]);
        if (maximized) await maximize('visible');
        const before = await current(), connectionCount = sockets.length;
        for (const cancel of [true, false]) {
            if (!await title('shell').isVisible()) await page.locator('.window-bar .overflow-toggle').click();
            const source = await title('shell').boundingBox();
            const group = await title('shell').locator('..').elementHandle();
            const bar = await page.locator('.window-bar').boundingBox();
            const grid = await page.locator('.board:not([inert]) .grid-stack').boundingBox();
            const destination = { x: grid.x + grid.width / 2, y: grid.y + grid.height * .75 };
            await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2); await page.mouse.down();
            await page.mouse.move(source.x + source.width / 2 + 8, source.y + source.height / 2, { steps: 2 });
            assert.equal(await group.evaluate(n => getComputedStyle(n).visibility), 'hidden', 'reordering lifts the source tab');
            await page.mouse.move(destination.x, destination.y, { steps: 12 });
            await page.locator('.panel-dragging').waitFor();
            assert.equal(await group.evaluate(n => getComputedStyle(n).visibility), 'hidden', 'desktop handoff must not return a visible source copy');
            if (cancel) {
                await page.mouse.move(bar.x + 20, bar.y + bar.height / 2, { steps: 12 });
                assert.ok(await page.locator('.tab-drag-preview .component-tab').isVisible(), 'returning to the bar shows the dragged tab');
                assert.equal(await title('shell').count(), 1, 'bar reentry reuses the original source tab');
                await page.mouse.move(destination.x, destination.y, { steps: 12 });
                assert.equal(await group.evaluate(n => getComputedStyle(n).visibility), 'hidden', 'leaving the bar again keeps the source lifted');
                await page.keyboard.press('Escape');
            }
            await page.mouse.up(); await settled();
            assert.equal(await page.locator('.tab-drag-preview, .panel-dragging').count(), 0);
            if (cancel) {
                assert.deepEqual(await current(), before, 'cancellation preserves window state and order');
                if (!await title('shell').isVisible()) await page.locator('.window-bar .overflow-toggle').click();
                assert.ok(await title('shell').isVisible(), 'cancellation restores the source tab');
                await page.keyboard.press('Escape');
            } else {
                assert.equal(await title('shell').count(), 0, 'desktop drop removes the source tab');
                assert.ok(await item('shell').isVisible());
            }
            assert.equal(sockets.length, connectionCount, 'handoff preserves terminal connections');
            assert.equal((await (await api('/terminals/' + terminal.id)).json()).pid, terminal.pid);
        }
    }
    console.log('PASS lifted window tabs stay hidden across desktop handoff, bar reentry, cancellation and restoration');

    await fixture([workspace('origin', [shell(), ...Array.from({ length: 12 }, (_, i) => panel(`hidden${i}`, 0, 0, 1, 1, { minimized: true }))])]);
    const more = page.locator('.window-bar .overflow-toggle');
    for (const maximized of [false, true]) {
        // Initial file-view saves may still be queued; wait for this reorder's settings.
        const saved = first => page.waitForResponse(r => {
            if (r.url() !== base + '/api/settings' || r.request().method() !== 'PUT') return false;
            const ws = r.request().postDataJSON().workspaces[0];
            return ws.maximized === (maximized ? 'shell' : undefined) && ws.panels.filter(p => p.minimized)[0]?.id === first;
        });
        if (maximized) { const save = saved('hidden0'); await maximize('shell'); await save; }
        const beforeTransfer = await current(), connectionCount = sockets.length;
        for (const cancel of [true, false]) {
            await more.click();
            const source = await title('hidden11').boundingBox(), target = await title('hidden0').boundingBox();
            await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2); await page.mouse.down();
            await page.mouse.move(target.x + 2, target.y + target.height / 2, { steps: 20 });
            assert.equal(await page.locator('.panel-dragging').count(), 0, 'overflow-to-bar reordering never starts a window restore');
            if (cancel) await page.keyboard.press('Escape');
            else { await mkdir('test-results', { recursive: true }); await page.screenshot({ path: 'test-results/window-tabs-overflow-drag.png' }); }
            const save = cancel ? undefined : saved('hidden11');
            await page.mouse.up(); await save; await settled();
            if (cancel) assert.deepEqual(await current(), beforeTransfer, 'cancelled transfer preserves all window state');
        }
        assert.deepEqual((await current()).panels.filter(p => p.minimized).map(p => p.id), ['hidden11', ...Array.from({ length: 11 }, (_, i) => `hidden${i}`)]);
        assert.equal(await title('hidden11').evaluate(n => !!n.closest('.visible-tabs')), true);
        const back = await title('hidden11').boundingBox(), toggle = await more.boundingBox();
        await page.mouse.move(back.x + back.width / 2, back.y + back.height / 2); await page.mouse.down();
        await page.mouse.move(toggle.x + toggle.width / 2, toggle.y + toggle.height / 2, { steps: 12 });
        const last = await title('hidden10').boundingBox();
        await page.mouse.move(last.x + last.width / 2, last.y + last.height - 2, { steps: 12 });
        const save = saved('hidden0'); await page.mouse.up(); await save; await settled();
        assert.deepEqual(await current(), beforeTransfer, 'moving a bar tab back into overflow preserves geometry, selection and membership');
        assert.equal(sockets.length, connectionCount, 'transfers preserve terminal connections');
        console.log(`PASS ${maximized ? 'maximized' : 'minimized'} overflow/bar transfers in both directions and cancellation`);
    }

    const sketch = (ws, incoming) => Array.from({ length: 2 }, (_, y) => Array.from({ length: 4 }, (_, x) => {
        const p = ws.panels.find(p => !p.minimized && x >= p.x && x < p.x + p.w && y >= p.y && y < p.y + p.h);
        return p?.id === incoming ? 'D' : p?.id === 'shell' ? 'C' : p?.id || ' ';
    }).join('')).join('\n');
    // Release at the left crossing without a final move inside its 32px snap band.
    const cdp = await context.newCDPSession(page);
    for (const source of [title('D'), page.locator('.add-panel[data-kind=files]')]) {
        await fixture([workspace('origin', [panel('A', 0, 1, 1, 1), shell(), panel('D', 0, 0, 1, 1, { minimized: true })])]);
        const grid = await page.locator('.board:not([inert]) .grid-stack').boundingBox();
        const x = Math.round(grid.x + grid.width / 4), y = Math.round(grid.y + grid.height / 2);
        await source.hover(); await page.mouse.down();
        await page.mouse.move(x, y - 36, { steps: 10 });
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', x, y, clickCount: 1 });
        await settled();
        const result = await current();
        assert.equal(sketch(result, result.active), 'DDCC\nDDCC');
        assert.ok(result.panels.find(p => p.id === 'A').minimized);
        await assertGrid(result);
    }
    await cdp.detach();
    for (const [name, x, y, expected, hidden] of [
        ['left', .005, .5, 'DDCC\nDDCC', ['A', 'B']],
        ['bottom-left', .25, .75, 'ABCC\nDDCC', []],
        ['top-left', .25, .25, 'DDCC\nABCC', []],
    ]) {
        await fixture([workspace('origin', [panel('A', 0, 0, 1, 2), panel('B', 1, 0, 1, 1), shell()])]);
        const before = await current(), original = await item('shell').locator('.xterm').elementHandle();
        await dropAt(page.locator('.add-panel[data-kind=files]'), x, y, true);
        assert.deepEqual(await current(), before, 'cancelled replacement preserves all windows');
        await dropAt(page.locator('.add-panel[data-kind=files]'), x, y);
        const result = await current(), added = result.panels.find(p => !before.panels.some(old => old.id === p.id));
        assert.equal(sketch(result, added.id), expected);
        assert.deepEqual(result.panels.filter(p => p.minimized).map(p => p.id).sort(), hidden);
        assert.deepEqual(result.panels.find(p => p.id === 'shell'), before.panels[2]);
        assert.ok(await original.evaluate(node => node === document.querySelector('[data-panel=shell] .xterm')));
        assert.equal((await (await api('/terminals/' + terminal.id)).json()).pid, terminal.pid);
        await assertGrid(result);
        await mkdir('test-results', { recursive: true }); await page.screenshot({ path: `test-results/drop-replacement-${name}.png` });
        await page.reload(); await item('shell').locator('[data-state=connected]').waitFor();
        assert.equal(sketch(await current(), added.id), expected, 'replacement survives reload');
    }
    await fixture([workspace('origin', [panel('A', 0, 0, 1, 1), panel('B', 1, 0, 1, 1), panel('C', 0, 1, 2, 1), shell()])]);
    await dropAt(item('shell').locator('.terminal-tab'), .005, .5);
    assert.equal(sketch(await current(), 'shell'), 'DDAB\nDDCC', 'covered group retains its arrangement in the vacated half');
    await assertGrid(await current());
    assert.equal((await (await api('/terminals/' + terminal.id)).json()).pid, terminal.pid);
    console.log('PASS replacement drops, partial trims, free-cell relocation, group swaps, cancellation, persistence and unaffected terminal identity');

    await fixture([workspace('origin', [panel('files', 0, 0, 2, 1), panel('other', 0, 1, 2, 1), shell()]), workspace('destination', [])]);
    await item('shell').locator('[data-state=connected]').waitFor();
    const original = geometry(await current()), shellDOM = await item('shell').locator('.xterm').elementHandle();
    const pid = (await (await api('/terminals/' + terminal.id)).json()).pid, socketCount = sockets.length;
    await minimize('shell');
    assert.equal(await page.locator('.window-bar').isVisible(), true);
    await mkdir('test-results', { recursive: true }); await page.screenshot({ path: 'test-results/window-bar.png' });
    assert.deepEqual(geometry(await current()).slice(0, 2), original.slice(0, 2));
    assert.equal(await item('shell').isVisible(), false);
    await restore('shell');
    assert.deepEqual(geometry(await current()), original); await assertGrid(await current());
    assert.equal(await page.locator('.window-bar').isVisible(), false, 'secondary bar hides after the last minimized window is restored');
    assert.equal(await page.locator('.window-bar .component-tab').count(), 0);
    assert.ok(await shellDOM.evaluate(node => node === document.querySelector('[data-panel=shell] .xterm')));
    assert.equal((await (await api('/terminals/' + terminal.id)).json()).pid, pid);
    assert.equal(sockets.length, socketCount, 'minimize/restore keeps the terminal socket');
    await page.keyboard.type("printf 'window-state-input\\n'"); await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelector('[data-panel=shell] .xterm-rows').textContent.includes('window-state-input'));
    console.log('PASS minimize/restore keeps geometry, DOM, socket, PID and ordinary keyboard focus');

    await item('files').locator('.file-entry').filter({ hasText: 'draft.txt' }).dblclick();
    const editor = item('files').locator('.cm-content'); await editor.click(); await page.keyboard.press('Control+End'); await page.keyboard.type('unsaved window draft');
    const editorDOM = await editor.elementHandle();
    await minimize('files');
    await page.locator('[data-component-menu=files]').click();
    assert.deepEqual(await menu.getByRole('menuitem').allTextContents(), ['Restore', 'Move to desktop', 'Close']);
    await menu.getByRole('menuitem', { name: 'Close', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
    await restore('files'); assert.ok((await editor.textContent()).includes('unsaved window draft'));
    assert.ok(await editorDOM.evaluate(node => node === document.querySelector('[data-panel=files] .cm-content')));
    await minimize('other');
    const preMax = geometry(await current());
    await maximize('shell');
    assert.equal(await page.locator('.board > .grid-stack > [data-panel]:visible').count(), 1);
    assert.deepEqual(await item('shell').evaluate(n => ['x','y','w','h'].map(k => Number(n.getAttribute('gs-' + k) || (k === 'w' || k === 'h' ? 1 : 0)))), [0,0,4,2]);
    assert.equal(await item('shell').locator('.window-minimize').isVisible(), false);
    await restore('other'); assert.equal((await current()).maximized, 'other');
    assert.equal((await current()).panels.find(p => p.id === 'other').minimized, true);
    await restore('files'); assert.ok((await editor.textContent()).includes('unsaved window draft'));
    await maximize('files'); assert.deepEqual(geometry(await current()), preMax, 'switch/exit leaves every saved cell and hidden flag exact'); await assertGrid(await current());
    await maximize('shell'); await select('destination'); await select('origin');
    assert.equal((await current()).maximized, 'shell');
    await page.reload(); await settled(); assert.equal((await current()).maximized, 'shell');
    assert.deepEqual(geometry(await current()), preMax);
    await page.setViewportSize({ width: 390, height: 844 }); await settled();
    if (!await title('other').isVisible()) await page.locator('.component-tabs .overflow-toggle').tap();
    await title('other').tap(); assert.equal(await item('other').isVisible(), true);
    await page.setViewportSize({ width: 1440, height: 950 }); await settled();
    assert.equal((await current()).maximized, 'shell'); assert.deepEqual(geometry(await current()), preMax);
    await page.locator('.layout-cycle').click(); await settled();
    assert.equal((await current()).maximized, undefined);
    assert.equal((await current()).panels.find(p => p.id === 'other').minimized, true);
    console.log('PASS editor draft/discard cancellation, maximize switching, reload/cache persistence and Auto Layout exit');

    const beforeCompact = geometry(await current());
    await page.setViewportSize({ width: 390, height: 844 }); await settled();
    assert.equal(await page.locator('.window-bar').count(), 0);
    assert.equal(await page.locator('.window-minimize:visible, .window-maximize:visible').count(), 0);
    if (!await title('other').isVisible()) await page.locator('.component-tabs .overflow-toggle').tap();
    await title('other').tap(); assert.equal(await item('other').isVisible(), true);
    await page.setViewportSize({ width: 1440, height: 950 }); await settled();
    assert.deepEqual(geometry(await current()), beforeCompact);
    assert.equal(await item('other').isVisible(), false);
    await minimize('shell');
    await title('shell').click({ button: 'right' });
    assert.deepEqual(await menu.getByRole('menuitem').allTextContents(), ['Restore', 'Move to desktop', 'Rename', 'Close']);
    await page.keyboard.press('Escape'); assert.ok(await title('shell').evaluate(n => n === document.activeElement));
    await restore('shell');
    for (let i = 0; i < 4; i++) {
        await item('shell').locator('.window-minimize').evaluate(n => n.click());
        await title('shell').evaluate(n => n.click());
    }
    await settled(); assert.equal(await page.locator('.component-flight').count(), 0);
    await item('shell').locator('.window-minimize').evaluate(n => n.click());
    await page.setViewportSize({ width: 1450, height: 950 }); await settled();
    assert.equal(await page.locator('.component-flight').count(), 0); await restore('shell');
    await page.emulateMedia({ reducedMotion: 'reduce' }); await minimize('shell');
    assert.equal(await page.locator('.component-flight').count(), 0); await restore('shell');
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    console.log('PASS compact access/orientation, shared keyboard menus, rapid cancellation, resize and reduced motion');

    const gridPanels = () => Array.from({ length: 8 }, (_, i) => panel(`p${i}`, i % 4, Math.floor(i / 4), 1, 1));
    await fixture([workspace('origin', [panel('a', 0, 0, 1, 2), panel('b', 1, 0, 1, 2), shell(true)]), workspace('destination', gridPanels())]);
    let before = geometry(await current());
    await drag('shell', item('b'));
    let after = geometry(await current());
    assert.deepEqual(after[0], before[0]); assert.equal(after[1].minimized, false);
    assert.deepEqual(after[2], { id: 'shell', x: 1, y: 0, w: 1, h: 2, minimized: false });
    await assertGrid(await current());
    await minimize('shell');
    before = (await snapshot()).workspaces.map(geometry);
    const dest = page.locator('[data-workspace=destination] .workspace-tab');
    await drag('shell', dest, true);
    assert.deepEqual((await snapshot()).workspaces.map(geometry), before, 'cancelled cross-desktop drop changes neither desktop');
    const movingDOM = await item('shell').elementHandle();
    await drag('shell', dest);
    const moved = await snapshot(), destination = moved.workspaces[1];
    assert.equal(moved.current, 'origin'); assert.equal(moved.workspaces[0].panels.some(p => p.id === 'shell'), false);
    assert.equal(destination.panels.find(p => p.id === 'p7').minimized, true);
    assert.deepEqual(geometry(destination).slice(0, 7), before[1].slice(0, 7));
    await select('destination');
    assert.ok(await movingDOM.evaluate(node => node === document.querySelector('[data-panel=shell]')));
    assert.equal((await (await api('/terminals/' + terminal.id)).json()).pid, pid);
    await minimize('shell'); await restore('p7');
    await drag('shell', item('p5'));
    assert.equal((await current()).panels.find(p => p.id === 'p5').minimized, true);
    assert.deepEqual(geometry(await current()).find(p => p.id === 'shell'), { id: 'shell', x: 1, y: 1, w: 1, h: 1, minimized: false });
    await assertGrid(await current());
    console.log('PASS grid placement, cross-desktop full replacement, unaffected geometry and cancellation');

    await fixture([workspace('origin', [shell(true), ...gridPanels()])]);
    await restore('shell'); assert.equal((await current()).panels.find(p => p.id === 'p7').minimized, true);
    await fixture([workspace('origin', [panel('a', 0, 0, 1, 1, { minimized: true }), panel('c', 2, 0, 1, 1, { minimized: true }), shell()])]);
    for (const theme of ['light', 'dark']) {
        await page.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
        await page.mouse.move(1400, 900);
        const styles = await page.locator('.window-bar').evaluate(bar => {
            const rect = bar.getBoundingClientRect(), top = document.querySelector('.topbar').getBoundingClientRect();
            const panel = document.querySelector('[data-panel=shell] .panel').getBoundingClientRect();
            const group = bar.querySelector('.component-tab-item'), tab = group.querySelector('.component-tab');
            return { x: rect.x, width: rect.width, viewportWidth: innerWidth, height: rect.height, gap: panel.top - rect.bottom, topGap: rect.top - top.bottom,
                background: getComputedStyle(bar).backgroundColor, surface: getComputedStyle(document.querySelector('.topbar')).backgroundColor,
                barBorder: getComputedStyle(bar).borderBottomWidth, mainBorder: getComputedStyle(document.querySelector('.topbar')).borderBottomWidth,
                tabBackground: getComputedStyle(tab).backgroundColor, groupBackground: getComputedStyle(group).backgroundColor,
                border: getComputedStyle(tab).borderWidth, separator: getComputedStyle(group.nextElementSibling, '::before').content };
        });
        assert.equal(styles.x, 0); assert.equal(styles.width, styles.viewportWidth); assert.equal(styles.height, 27);
        assert.equal(styles.topGap, 0); assert.ok(styles.gap >= 0 && styles.gap <= 8, 'small gap below the secondary bar');
        assert.equal(styles.background, styles.surface);
        assert.equal(styles.barBorder, '1px', 'combined bars retain their outside edge');
        assert.equal(styles.mainBorder, '0px', 'adjacent bars have no ordinary separator');
        assert.equal(styles.tabBackground, 'rgba(0, 0, 0, 0)'); assert.equal(styles.groupBackground, 'rgba(0, 0, 0, 0)');
        assert.equal(styles.border, '0px'); assert.equal(styles.separator, 'none');
        await title('a').hover(); await page.waitForTimeout(150);
        assert.equal(await title('a').evaluate(tab => getComputedStyle(tab.parentElement).backgroundColor), 'rgba(0, 0, 0, 0)', 'window tabs have no hover fill');
        await page.locator('.workspace-menu').first().hover(); await page.waitForTimeout(150);
        const chevronHover = await page.locator('.workspace-menu').first().evaluate(button => getComputedStyle(button).backgroundColor);
        await page.locator('[data-component-menu=a]').hover(); await page.waitForTimeout(150);
        assert.equal(await page.locator('[data-component-menu=a]').evaluate(button => getComputedStyle(button).backgroundColor), chevronHover, 'window chevron hover matches desktop chevrons');
        await page.mouse.move(1400, 900);
        await page.screenshot({ path: `test-results/window-bar-${theme}.png` });
    }
    const minimizeResizes = terminalResizes;
    let head = await item('shell').locator('.panel-header').boundingBox();
    let aTab = await title('a').boundingBox(), cTab = await title('c').boundingBox();
    await page.mouse.move(head.x + 15, head.y + head.height / 2); await page.mouse.down();
    await page.mouse.move((aTab.x + aTab.width + cTab.x) / 2, aTab.y + aTab.height / 2, { steps: 12 });
    assert.equal(await page.locator('.tab-placeholder').count(), 1);
    assert.equal(await page.locator('.tab-drag-preview .component-tab').count(), 1);
    assert.equal(await page.locator('.tab-drag-preview .component-menu svg').count(), 1);
    assert.equal(await page.locator('.window-drop-marker').count(), 0);
    await page.waitForTimeout(220);
    const gap = await page.locator('.tab-placeholder').boundingBox(), tabPreview = await page.locator('.tab-drag-preview').boundingBox();
    assert.ok(Math.abs(gap.width - tabPreview.width) < 1 && Math.abs(gap.height - tabPreview.height) < 1, 'window morphs to the real tab dimensions');
    assert.ok((await title('c').boundingBox()).x >= gap.x + gap.width, 'neighbor makes room for the incoming window');
    assert.equal(await item('shell').locator('.xterm').count(), 1, 'preview never clones the terminal');
    await page.screenshot({ path: 'test-results/window-tab-morph.png' });
    assert.equal(terminalResizes, minimizeResizes, 'tab preview keeps terminal dimensions');
    await page.mouse.up(); await settled();
    assert.deepEqual((await current()).panels.filter(p => p.minimized).map(p => p.id), ['a', 'shell', 'c'], 'drop between tabs minimizes in place');
    assert.equal(terminalResizes, minimizeResizes, 'settling into the tab never resizes the hidden terminal');
    assert.equal((await (await api('/terminals/' + terminal.id)).json()).pid, pid);
    await fixture([workspace('origin', [shell()])]);
    await maximize('shell');
    assert.equal(await page.locator('.window-bar').isVisible(), false, 'one maximized window has no empty bar');
    await maximize('shell');
    assert.equal(await page.locator('.window-bar').isVisible(), false);
    const originalGrid = await page.locator('.board:not([inert]) .grid-stack').boundingBox();
    const resizeCount = terminalResizes;
    head = await item('shell').locator('.panel-header').boundingBox();
    await page.mouse.move(head.x + 15, head.y + head.height / 2); await page.mouse.down();
    await page.mouse.move(originalGrid.x + originalGrid.width / 2, originalGrid.y + originalGrid.height / 2);
    assert.equal(await page.locator('.window-bar').isVisible(), false, 'lifting a window leaves the empty strip hidden');
    await page.mouse.move(originalGrid.x + originalGrid.width / 2, originalGrid.y + 3);
    assert.equal(await page.locator('.dock-preview.visible:not(.invalid)').count(), 1, 'top-edge snapping is still available from the desktop');
    const nav = await page.locator('.topbar').boundingBox();
    await page.mouse.move(nav.x + nav.width / 2, nav.y + nav.height / 2);
    const emptyBar = await page.locator('.window-bar').boundingBox();
    assert.ok(emptyBar && emptyBar.y + emptyBar.height > originalGrid.y, 'empty strip overlays the desktop');
    assert.deepEqual(await page.locator('.board:not([inert]) .grid-stack').boundingBox(), originalGrid);
    await page.screenshot({ path: 'test-results/window-bar-empty-drag.png' });
    assert.equal(terminalResizes, resizeCount);
    await page.mouse.move(emptyBar.x + 20, emptyBar.y + emptyBar.height / 2);
    await page.keyboard.press('Escape'); await page.mouse.up(); await settled();
    assert.equal((await current()).panels[0].minimized, undefined, 'cancelled empty-bar drop keeps the window');
    assert.equal(await page.locator('.window-bar').isVisible(), false, 'cancelled drag hides the empty bar');
    assert.deepEqual(await page.locator('.board:not([inert]) .grid-stack').boundingBox(), originalGrid, 'cancelled drag restores the desktop bounds');
    assert.equal(terminalResizes, resizeCount, 'cancelled empty-bar dragging never resizes the terminal');
    head = await item('shell').locator('.panel-header').boundingBox();
    await page.mouse.move(head.x + 15, head.y + head.height / 2); await page.mouse.down();
    await page.mouse.move(nav.x + nav.width / 2, nav.y + 2);
    await page.mouse.up(); await settled();
    assert.equal((await current()).panels[0].minimized, true, 'empty bar accepts the first window');
    await fixture([workspace('origin', [panel('a', 0, 0, 1, 1, { minimized: true }), panel('b', 1, 0, 1, 1, { minimized: true }), panel('c', 2, 0, 1, 1, { minimized: true }), shell()])]);
    await drag('a', title('c'));
    assert.deepEqual((await current()).panels.filter(p => p.minimized).map(p => p.id), ['b', 'c', 'a'], 'reorder minimized tabs without restoring');
    await maximize('shell');
    await drag('b', title('c'));
    assert.deepEqual((await current()).panels.filter(p => p.minimized).map(p => p.id), ['c', 'b', 'a'], 'maximized bar tabs reorder without selecting');
    assert.equal((await current()).maximized, 'shell');
    const grid = await page.locator('.board:not([inert]) .grid-stack').boundingBox();
    const from = await title('a').boundingBox();
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2); await page.mouse.down();
    await page.mouse.move(grid.x + grid.width * .625, grid.y + grid.height * .25, { steps: 12 }); await page.mouse.up(); await settled();
    const unmaximized = await current();
    assert.equal(unmaximized.maximized, undefined, 'drag from maximized bar exits maximize');
    assert.deepEqual(geometry(unmaximized).find(p => p.id === 'a'), { id: 'a', x: 2, y: 0, w: 1, h: 1, minimized: false });
    await assertGrid(unmaximized);
    for (const source of ['bar', 'terminal', 'files']) {
        await fixture([workspace('origin', [shell(), panel('left', 0, 0, 2, 1), panel('other', 0, 1, 2, 1), panel('hidden', 0, 0, 1, 1, { minimized: true })])]);
        await maximize('shell');
        const grid = await page.locator('.board:not([inert]) .grid-stack').boundingBox();
        const trigger = source === 'bar' ? title('left') : page.locator(`.add-panel[aria-label="${source === 'terminal' ? 'Add terminal' : 'Add file browser'}"]`);
        const from = await trigger.boundingBox();
        await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2); await page.mouse.down();
        await page.mouse.move(grid.x + 2, grid.y + grid.height / 2, { steps: 12 }); await page.mouse.up(); await settled();
        const composed = await current(), visible = composed.panels.filter(p => !p.minimized);
        assert.equal(composed.maximized, undefined); assert.equal(visible.length, 2, 'maximized drops keep only the selected and incoming windows');
        assert.deepEqual(visible.map(p => [p.id === 'shell', p.x, p.y, p.w, p.h]).sort(), [[false, 0, 0, 2, 2], [true, 2, 0, 2, 2]]);
        assert.equal(composed.panels.find(p => p.id === 'other').minimized, true);
        assert.equal(composed.panels.find(p => p.id === 'hidden').minimized, true);
        await assertGrid(composed);
    }
    await fixture([workspace('origin', [shell(), panel('hidden', 0, 0, 1, 1, { minimized: true })])]);
    await maximize('shell'); await restore('hidden');
    assert.equal((await current()).maximized, 'hidden');
    const maximizedHead = await item('hidden').locator('.panel-header').boundingBox(), shellTab = await title('shell').boundingBox();
    await page.mouse.move(maximizedHead.x + 8, maximizedHead.y + maximizedHead.height / 2); await page.mouse.down();
    await page.mouse.move(shellTab.x + shellTab.width / 2, shellTab.y + shellTab.height / 2, { steps: 12 });
    await page.mouse.up(); await settled();
    assert.equal((await current()).maximized, undefined);
    assert.equal((await current()).panels.find(p => p.id === 'hidden').minimized, true, 'dragging a formerly minimized maximized window back to the bar exits maximize');
    await fixture([workspace('origin', [panel('files', 0, 0, 2, 2), shell()])]);
    await maximize('files');
    const maxGrid = await page.locator('.board:not([inert]) .grid-stack').boundingBox();
    const maxGrip = await item('files').locator('.panel-resize-sw').boundingBox();
    await page.mouse.move(maxGrip.x + 4, maxGrip.y + maxGrip.height - 4); await page.mouse.down();
    await page.mouse.move(maxGrip.x + 4 + maxGrid.width / 2, maxGrip.y + maxGrip.height - 4, { steps: 8 });
    await page.mouse.up(); await settled();
    const resizedMax = await current();
    assert.equal(resizedMax.maximized, undefined, 'resizing a maximized window returns it to the grid');
    assert.deepEqual(geometry(resizedMax).find(p => p.id === 'files'), { id: 'files', x: 2, y: 0, w: 2, h: 2, minimized: false });
    await assertGrid(resizedMax);
    await fixture([workspace('origin', [panel('files', 0, 0, 2, 2), shell(), panel('hidden', 0, 0, 1, 1, { minimized: true })]), workspace('away', [])]);
    await maximize('files');
    await page.locator('[data-component-menu=shell]').click();
    assert.deepEqual(await menu.getByRole('menuitem').allTextContents(), ['Restore', 'Move to desktop', 'Rename', 'Close']);
    await page.keyboard.press('Escape');
    await drag('shell', title('hidden'));
    assert.deepEqual((await current()).panels.map(p => p.id), ['files', 'hidden', 'shell']);
    assert.equal((await current()).maximized, 'files');
    await fixture([workspace('origin', [panel('left', 0, 0, 1, 1), panel('files', 1, 0, 1, 1), { ...shell(), x: 2, y: 0, w: 1, h: 1 }])]);
    await minimize('files');
    assert.deepEqual(geometry(await current()).find(p => p.id === 'shell'), { id: 'shell', x: 1, y: 0, w: 3, h: 2, minimized: false }, 'minimizing expands the equal-sized terminal first, then into free space');
    await fixture([workspace('origin', gridPanels())]);
    const gridBounds = await page.locator('.board:not([inert]) .grid-stack').boundingBox();
    const grip = await item('p0').locator('.panel-resize-se').boundingBox();
    await page.mouse.move(grip.x + grip.width - 4, grip.y + grip.height - 4); await page.mouse.down();
    await page.mouse.move(grip.x + grip.width - 4 + gridBounds.width / 4, grip.y + grip.height - 4 + gridBounds.height / 2, { steps: 8 });
    assert.equal(await page.locator('.dock-preview.visible.invalid').count(), 0);
    await page.mouse.up(); await settled();
    const resized = await current();
    assert.deepEqual(geometry(resized).find(p => p.id === 'p0'), { id: 'p0', x: 0, y: 0, w: 2, h: 2, minimized: false });
    assert.equal(resized.panels.filter(p => p.minimized).length, 3);
    await assertGrid(resized);
    for (const source of ['new', 'minimized', 'existing']) {
        const panels = gridPanels();
        if (source === 'minimized') panels.push(panel('hidden', 0, 0, 1, 1, { minimized: true }));
        await fixture([workspace('origin', panels)]);
        const grid = await page.locator('.board:not([inert]) .grid-stack').boundingBox();
        const handle = source === 'new' ? page.locator('.add-panel[aria-label="Add file browser"]') : source === 'minimized' ? title('hidden') : item('p0').locator('.panel-header');
        const start = await handle.boundingBox();
        await page.mouse.move(start.x + (source === 'existing' ? 8 : start.width / 2), start.y + start.height / 2); await page.mouse.down();
        await page.mouse.move(grid.x + grid.width - 3, grid.y + grid.height * .5, { steps: 16 });
        assert.equal(await page.locator('.dock-preview.visible.invalid').count(), 0, `${source} drop is valid`);
        await page.mouse.up(); await settled();
        const result = await current(), placed = source === 'new' ? result.panels.find(p => !panels.some(old => old.id === p.id)) : result.panels.find(p => p.id === (source === 'minimized' ? 'hidden' : 'p0'));
        assert.deepEqual([placed.x, placed.y, placed.w, placed.h, !!placed.minimized], [2, 0, 2, 2, false], `${source} uses the same half-screen target`);
        assert.equal(result.panels.filter(p => p.minimized).length, source === 'existing' ? 3 : 4);
        await assertGrid(result);
    }
    await fixture([workspace('origin', gridPanels())]);
    await page.locator('.add-panel[aria-label="Add file browser"]').click(); await settled();
    const added = await current();
    assert.equal(added.panels.length, 9); assert.equal(added.panels.find(p => p.id === 'p7').minimized, true);
    await assertGrid(added);
    await fixture([workspace('origin', gridPanels())]);
    await item('p0').locator('.panel-header').click({ button: 'right', position: { x: 8, y: 8 } });
    await menu.getByRole('menuitem', { name: 'Add file browser', exact: true }).click(); await settled();
    assert.equal((await current()).panels.find(p => p.id === 'p7').minimized, true, 'header addition also replaces the bottom-right window');
    console.log('PASS minimized tab reorder, maximized drag and full-desktop creation');

    await fixture([workspace('origin', [shell(), ...Array.from({ length: 24 }, (_, i) => panel(`hidden${i}`, 0, 0, 1, 1, { minimized: true }))]), ...Array.from({ length: 11 }, (_, i) => workspace(`Long desktop number ${i}`, []))]);
    await more.click();
    await page.locator('[data-component-menu=hidden23]').click();
    await menu.getByRole('menuitem', { name: 'Close', exact: true }).click(); await settled();
    assert.equal((await current()).panels.some(p => p.id === 'hidden23'), false);
    await more.click(); await title('hidden22').click({ button: 'right' });
    await menu.getByRole('menuitem', { name: 'Restore', exact: true }).click(); await settled();
    assert.equal(!!(await current()).panels.find(p => p.id === 'hidden22').minimized, false);
    await more.click();
    const overflowSource = await title('hidden21').boundingBox(), workspaceMore = await page.locator('.workspace-tabs .overflow-toggle').boundingBox();
    await page.mouse.move(overflowSource.x + overflowSource.width / 2, overflowSource.y + overflowSource.height / 2); await page.mouse.down();
    await page.mouse.move(workspaceMore.x + workspaceMore.width / 2, workspaceMore.y + workspaceMore.height / 2, { steps: 12 });
    assert.ok(await page.locator('.tab-drag-preview .component-tab').isVisible(), 'a minimized source stays in tab form over desktop overflow');
    const overflowDestination = await page.locator('[data-workspace="Long desktop number 10"] .workspace-tab').boundingBox();
    await page.mouse.move(overflowDestination.x + overflowDestination.width / 2, overflowDestination.y + overflowDestination.height / 2, { steps: 12 });
    await page.mouse.up(); await settled();
    assert.equal((await snapshot()).workspaces.at(-1).panels[0].id, 'hidden21');
    assert.equal((await current()).panels.some(p => p.id === 'hidden21'), false);
    console.log('PASS deterministic full click restore, overflow actions and drag through desktop overflow');

    await fixture([workspace('origin', [shell(), panel('closing', 0, 0, 2, 1), panel('minimizing', 0, 1, 2, 1)])]);
    await item('closing').getByRole('button', { name: 'Close window', exact: true }).evaluate(n => n.click());
    await page.waitForFunction(() => document.querySelector('[data-panel=closing]')?.dataset.closing);
    await item('minimizing').locator('.window-minimize').evaluate(n => n.click()); await settled();
    assert.equal(await item('closing').count(), 0, 'minimize geometry animation cannot cancel an accepted close');

    await fixture([workspace('origin', [shell(), panel('files', 0, 0, 2, 2)]), workspace('away', [])]);
    const preCreation = geometry(await current());
    await maximize('shell');
    await page.locator('.add-panel[aria-label="Add file browser"]').click(); await settled();
    const created = (await current()).panels.find(p => !['shell', 'files'].includes(p.id));
    assert.equal((await current()).maximized, created.id);
    const afterCreation = geometry(await current());
    assert.deepEqual(afterCreation.find(p => p.id === 'shell'), preCreation.find(p => p.id === 'shell'));
    await item(created.id).getByRole('button', { name: 'Close window', exact: true }).click();
    await select('away');
    assert.equal((await snapshot()).workspaces[0].maximized, 'shell', 'closing selection reconciles saved state while its desktop is inactive');
    await select('origin');
    assert.equal((await current()).maximized, 'shell');
    assert.deepEqual(geometry(await current()), afterCreation.filter(p => p.id !== created.id), 'close while maximized does not expand neighbors');
    await restore('files');
    await item('files').locator('.panel-header').click({ button: 'right', position: { x: 20, y: 10 } });
    await menu.getByRole('menuitem', { name: 'Move to desktop', exact: true }).click();
    await menu.getByRole('menuitem', { name: 'away', exact: true }).click();
    await select('away');
    assert.equal((await snapshot()).workspaces[0].maximized, 'shell', 'moving selection reconciles its source without waiting for remount');
    await select('origin'); await maximize('shell');
    let release, createdTerminal;
    const held = new Promise(resolve => release = resolve), pending = new Promise(resolve => createdTerminal = resolve);
    const intercept = async route => {
        if (route.request().method() !== 'POST') return route.continue();
        const response = await route.fetch(); assert.equal(response.status(), 201);
        createdTerminal((await response.json()).id); await held; await route.fulfill({ response });
    };
    await page.route('**/api/terminals', intercept);
    await page.locator('.add-panel[aria-label="Add terminal"]').click(); const pendingID = await pending;
    const pendingPanel = page.locator('[data-panel]').filter({ has: page.locator('.terminal-view:not([data-terminal])') });
    const pendingPanelID = await pendingPanel.getAttribute('data-panel');
    await minimize(pendingPanelID);
    const focused = await page.evaluateHandle(() => document.activeElement);
    release();
    await item(pendingPanelID).locator('[data-state=connected]').waitFor({ state: 'attached' });
    await page.unroute('**/api/terminals', intercept);
    assert.ok(await focused.evaluate(node => node === document.activeElement), 'late hidden creation preserves focus');
    await page.locator(`[data-component-menu="${pendingPanelID}"]`).click();
    const pendingDelete = page.waitForResponse(r => r.url().endsWith('/api/terminals/' + pendingID) && r.request().method() === 'DELETE');
    await menu.getByRole('menuitem', { name: 'Close', exact: true }).click(); await pendingDelete; await settled();
    assert.equal((await api('/terminals/' + pendingID)).status(), 404);
    console.log('PASS maximized creation/closure and hidden pending creation focus/lifecycle');

    await fixture([workspace('origin', [shell(), panel('files', 0, 0, 2, 2)])]);
    await item('shell').locator('[data-state=connected]').waitFor();
    await item('shell').locator('.xterm-helper-textarea').focus();
    await page.keyboard.type('xterm -title Window-state-GUI &'); await page.keyboard.press('Enter');
    await item('shell').locator('.display-title').filter({ hasText: 'Window-state-GUI' }).waitFor({ timeout: 30000 });
    const gui = await item('shell').locator('.display-screen canvas').elementHandle();
    await minimize('shell'); await restore('shell'); await maximize('shell'); await maximize('shell');
    assert.ok(await gui.evaluate(node => node === document.querySelector('[data-panel=shell] .display-screen canvas')), 'GUI canvas survives state changes');
    await page.waitForTimeout(500);
    const guiBefore = await item('shell').locator('.display-screen canvas').boundingBox(), guiResizeCount = guiResizes;
    const headerBefore = await item('shell').locator('.panel-header').boundingBox();
    const resizeGrid = await page.locator('.board:not([inert]) .grid-stack').boundingBox();
    const corner = await item('shell').locator('.panel-resize-se').boundingBox();
    await page.mouse.move(corner.x + corner.width - 2, corner.y + corner.height - 2); await page.mouse.down();
    await page.mouse.move(corner.x + corner.width - 2 - resizeGrid.width * .15, corner.y + corner.height - 2 - resizeGrid.height * .3, { steps: 8 });
    await page.waitForTimeout(150);
    assert.equal((await item('shell').locator('.panel-header').boundingBox()).height, headerBefore.height, 'GUI resize keeps the header unscaled');
    const guiDuring = await item('shell').locator('.display-screen canvas').boundingBox();
    assert.deepEqual([guiDuring.width, guiDuring.height], [guiBefore.width, guiBefore.height], 'GUI pixels stay fixed and are cropped inside the frame');
    assert.equal(guiResizes, guiResizeCount, 'GUI drag preview sends no remote resize');
    await page.screenshot({ path: 'test-results/window-resize-gui.png' });
    await page.mouse.up(); await page.waitForTimeout(50);
    assert.equal((await item('shell').locator('.panel-header').boundingBox()).height, headerBefore.height, 'snap animation also keeps the header unscaled');
    assert.equal(guiResizes, guiResizeCount, 'GUI resize waits for snap completion');
    await settled();
    await page.waitForFunction(() => !document.querySelector('.resizing-content'));
    await page.waitForFunction(({ width, height }) => {
        const canvas = document.querySelector('[data-panel=shell] .display-screen canvas');
        return canvas && (canvas.getBoundingClientRect().width !== width || canvas.getBoundingClientRect().height !== height);
    }, guiBefore);
    assert.equal(guiResizes, guiResizeCount + 1, 'GUI receives one final size');
    await mkdir('test-results', { recursive: true }); await page.screenshot({ path: 'test-results/window-states-gui.png' });
    await minimize('shell'); await page.locator('[data-component-menu=shell]').click();
    const deleted = page.waitForResponse(r => r.url().endsWith('/api/terminals/' + terminal.id) && r.request().method() === 'DELETE');
    await menu.getByRole('menuitem', { name: 'Close', exact: true }).click(); assert.equal((await deleted).status(), 200); await settled();
    assert.equal(await item('shell').count(), 0);
    const info = await api('/terminals/' + terminal.id);
    assert.ok(info.status() === 404 || (await info.json()).exited);
    assert.deepEqual(errors, []);
    console.log('PASS real GUI survival and explicit hidden terminal closure through the original owner');
} finally {
    if (api) for (const terminal of await (await api('/terminals')).json()) await api('/terminals/' + terminal.id, 'DELETE');
    await browser?.close(); server.kill('SIGTERM'); await stopped;
    spawnSync('pkill', ['-KILL', '-u', uid]); run('userdel', [user]);
    await rm(home, { recursive: true, force: true }); await rm(state, { recursive: true, force: true });
}
