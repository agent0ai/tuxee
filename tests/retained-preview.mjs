import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { chmod, chown, copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { chromium } from 'playwright';
import { appPage } from './app-page.mjs';

// Retained terminals rows peek at the end of a terminal's text without placing it on a desktop.
const run = (command, args, input) => {
    const result = spawnSync(command, args, { input, encoding: 'utf8' });
    assert.equal(result.status, 0, `${command}: ${result.stderr}`); return result.stdout.trim();
};
assert.equal(process.getuid(), 0, 'requires a disposable Linux account');
const home = await mkdtemp('/tmp/tuxee-preview-user-'), state = await mkdtemp('/tmp/tuxee-preview-server-');
const user = `tuxee-preview-${process.pid}`, password = randomBytes(24).toString('base64url');
run('useradd', ['-M', '-d', home, '-s', '/bin/bash', '-c', 'Tuxee prototype test', user]);
const [, , uid, gid] = run('getent', ['passwd', user]).split(':');
await chown(home, +uid, +gid); run('chpasswd', [], `${user}:${password}\n`);
await chmod(state, 0o755); await copyFile(process.env.TUXEE_TEST_BINARY || './bin/tuxee', state + '/tuxee'); await chmod(state + '/tuxee', 0o755);
const env = { ...process.env }; delete env.TUXEE_HTTP_PORT; delete env.TUXEE_HTTPS_PORT;
const server = spawn(state + '/tuxee', ['serve', '--http', '--bind', '127.0.0.1:0', '--state', state + '/state'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
const stopped = new Promise(resolve => server.once('exit', resolve));
let browser, api;
try {
    const base = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Error('server startup timed out')), 10000);
        server.stdout.on('data', data => { const match = String(data).match(/listening at (http:\/\/\S+)/); if (match) { clearTimeout(timer); resolve(match[1]); } });
        server.once('exit', () => { clearTimeout(timer); reject(Error('server exited')); });
    });
    browser = await chromium.launch({ executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
    const context = await browser.newContext({ viewport: { width: 1280, height: 600 } });
    assert.equal((await context.request.post(base + '/api/login', { data: { username: user, password }, headers: { 'X-Tuxee-Client': 'web' } })).status(), 200);
    const { csrf } = await (await context.request.get(base + '/api/me')).json();
    api = (path, method = 'GET', data) => context.request.fetch(base + '/api' + path, { method, data, headers: { 'X-Tuxee-CSRF': csrf, 'X-Tuxee-Client': 'web' } });
    assert.equal((await api('/settings', 'PUT', { theme: 'dark', howToSeen: true, current: 'main', workspaces: [{ id: 'main', name: 'Main', columns: 4, rows: 2, active: 'files', panels: [{ id: 'files', kind: 'files', path: home, x: 0, y: 0, w: 4, h: 2 }] }] })).status(), 200);
    const ended = [];
    for (let index = 0; index < 9; index++) {
        const response = await api('/terminals', 'POST', { name: `Peek ${index}`, command: `seq -f 'peek ${index} line %g' 1 300; exit`, columns: 80, rows: 24 });
        assert.equal(response.status(), 201); ended.push(await response.json());
    }
    const live = await (await api('/terminals', 'POST', { name: 'Peek live', command: 'echo live-marker', columns: 80, rows: 24 })).json();
    for (const info of ended) {
        for (let attempt = 0; ; attempt++) {
            const archive = await (await api(`/terminals/${info.id}/archive`)).json();
            if ((await (await api(`/terminals/${info.id}`)).json()).exited && archive?.text?.includes('line 300')) break;
            assert.ok(attempt < 100, 'terminal did not finish'); await new Promise(resolve => setTimeout(resolve, 100));
        }
    }

    // The server trims to the requested number of lines.
    const tail = await (await api(`/terminals/${ended[0].id}/archive?tail=100`)).json();
    const lines = tail.text.split('\n');
    assert.equal(lines.length, 100); assert.equal(lines.at(-1).trimEnd(), 'peek 0 line 300');
    assert.equal(tail.version, 2); assert.ok(tail.capturedAt);
    for (const value of ['0', '-1', 'x', '100001']) assert.equal((await api(`/terminals/${ended[0].id}/archive?tail=${value}`)).status(), 400, value);
    console.log('PASS archive tail parameter');

    const page = await appPage(context), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(base); await page.locator('.topbar').waitFor();
    const dialog = page.getByRole('dialog', { name: 'Retained terminals', exact: true });
    const row = name => dialog.locator('.retained-row').filter({ has: page.getByText(name, { exact: true }) });
    const openRetained = async () => {
        await page.getByRole('button', { name: 'Tuxee menu', exact: true }).click();
        await page.locator('.start-menu [data-action=SquareTerminal]').click(); await dialog.waitFor();
    };
    const settledAnimations = () => page.waitForFunction(() => !document.getAnimations().some(animation => animation.playState === 'running'));
    await openRetained();
    const place = row('Peek 0').getByRole('button', { name: 'Place on desktop', exact: true });
    assert.equal(await place.textContent(), '', 'Place on desktop is icon-only');
    assert.equal(await place.locator('svg').count(), 1);
    const expand = name => row(name).locator('.retained-expand');
    assert.equal(await expand('Peek 0').getAttribute('aria-label'), 'Show contents');
    const centered = await row('Peek 0').evaluate(node => {
        const chevron = node.querySelector('.retained-expand').getBoundingClientRect(), text = node.querySelector(':scope > div').getBoundingClientRect();
        return Math.abs((chevron.top + chevron.bottom) / 2 - (text.top + text.bottom) / 2) < 2 && chevron.right <= text.left;
    });
    assert.ok(centered, 'the chevron sits left of the row text, vertically centered');

    await expand('Peek 8').click();
    const preview = row('Peek 8').locator('.retained-preview pre');
    await preview.waitFor(); await settledAnimations();
    assert.equal(await expand('Peek 8').getAttribute('aria-expanded'), 'true');
    assert.equal(await expand('Peek 8').getAttribute('aria-label'), 'Hide contents');
    assert.equal(await expand('Peek 8').locator('svg').evaluate(svg => getComputedStyle(svg).transform), 'matrix(0, 1, -1, 0, 0, 0)', 'the chevron points down');
    const text = await preview.textContent();
    assert.equal(text.split('\n').length, 100); assert.ok(text.trimEnd().endsWith('peek 8 line 300'));
    const metrics = await preview.evaluate(pre => ({ rows: pre.clientHeight / parseFloat(getComputedStyle(pre).lineHeight), bottom: pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 1 }));
    assert.ok(metrics.rows >= 10 && metrics.rows < 11, `about ten rows tall: ${metrics.rows}`);
    assert.ok(metrics.bottom, 'the preview starts at the newest output');
    await dialog.screenshot({ path: 'test-results/retained-preview.png' });

    // Expanding a lower row collapses the upper one without moving the clicked row on screen.
    const body = dialog.locator('.modal-body');
    await row('Peek 5').evaluate(node => node.scrollIntoView({ block: 'start' }));
    const scrolled = await body.evaluate(node => node.scrollTop), collapsing = await row('Peek 8').locator('.retained-preview').evaluate(box => box.offsetHeight);
    assert.ok(scrolled > collapsing, `the dialog scrolled past the open preview: ${scrolled} > ${collapsing}`);
    const before = await row('Peek 5').evaluate(node => node.getBoundingClientRect().top);
    await expand('Peek 5').click();
    await row('Peek 5').locator('.retained-preview pre').waitFor(); await settledAnimations();
    assert.equal(await row('Peek 8').locator('.retained-preview').count(), 0, 'other previews collapse');
    assert.equal(await expand('Peek 8').getAttribute('aria-expanded'), 'false');
    const after = await row('Peek 5').evaluate(node => node.getBoundingClientRect().top);
    const fits = await row('Peek 5').locator('.retained-preview').evaluate(box => box.getBoundingClientRect().bottom <= box.closest('.modal-body').getBoundingClientRect().bottom + 1);
    assert.ok(fits, 'the test row has room for its preview');
    assert.ok(Math.abs(after - before) <= 1, `the clicked row stays in place: ${before} -> ${after}`);
    // A preview opening below the visible part of the list scrolls into view.
    await expand('Peek 0').click();
    await row('Peek 0').locator('.retained-preview pre').waitFor(); await settledAnimations(); await page.waitForTimeout(400);
    const shown = await row('Peek 0').locator('.retained-preview').evaluate(box => { const outer = box.closest('.modal-body').getBoundingClientRect(), inner = box.getBoundingClientRect(); return inner.bottom <= outer.bottom + 1; });
    assert.ok(shown, 'the opened preview is visible');
    await dialog.screenshot({ path: 'test-results/retained-preview-lower.png' });
    await expand('Peek 0').click(); await settledAnimations();
    assert.equal(await row('Peek 0').locator('.retained-preview').count(), 0, 'a second click collapses');
    console.log('PASS icon placement, chevron, ten-row tail preview, single expansion and stable scroll');

    // Live terminals can be peeked at too, and placing one on the desktop keeps working.
    await expand('Peek live').click();
    await page.waitForFunction(() => [...document.querySelectorAll('.retained-preview pre')].some(pre => pre.textContent.includes('live-marker')));
    await row('Peek live').getByRole('button', { name: 'Place on desktop', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    await page.locator(`.terminal-view[data-terminal="${live.id}"]`).waitFor();
    console.log('PASS live terminal preview and Place on desktop');

    // Normal mode animates the expansion; Fast mode applies it immediately.
    await openRetained();
    await expand('Peek 1').click();
    await page.waitForFunction(() => document.getAnimations().some(animation => animation.effect?.target?.matches?.('.retained-preview')));
    await settledAnimations();
    await page.keyboard.press('Escape'); await dialog.waitFor({ state: 'hidden' });
    await page.evaluate(() => localStorage.setItem('tuxee-fast-mode', '1')); await page.reload(); await page.locator('.topbar').waitFor();
    await openRetained();
    await page.evaluate(() => {
        window.previewAnimations = 0;
        const animate = Element.prototype.animate;
        Element.prototype.animate = function (...args) { if (this.matches('.retained-preview')) window.previewAnimations++; return animate.apply(this, args); };
    });
    await expand('Peek 2').click(); await row('Peek 2').locator('.retained-preview pre').waitFor();
    await expand('Peek 3').click(); await row('Peek 3').locator('.retained-preview pre').waitFor();
    assert.equal(await row('Peek 2').locator('.retained-preview').count(), 0, 'Fast mode collapses immediately');
    assert.equal(await page.evaluate(() => window.previewAnimations), 0, 'Fast mode does not animate');
    assert.equal(await expand('Peek 3').locator('svg').evaluate(svg => getComputedStyle(svg).transitionDuration), '0s');
    await page.evaluate(() => localStorage.removeItem('tuxee-fast-mode'));
    assert.deepEqual(errors, []);
    console.log('PASS animated expansion in normal mode and immediate expansion in Fast mode');
} finally {
    try { if (api) for (const terminal of await (await api('/terminals')).json()) await api('/terminals/' + terminal.id, 'DELETE'); } catch { /* the account is removed below */ }
    await browser?.close(); server.kill('SIGTERM'); await stopped;
    spawnSync('pkill', ['-KILL', '-u', uid]); run('userdel', [user]);
    await rm(home, { recursive: true, force: true }); await rm(state, { recursive: true, force: true });
}
