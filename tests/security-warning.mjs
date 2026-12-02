import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { chmod, chown, copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { chromium } from 'playwright';
import { appPage } from './app-page.mjs';

// Public-address 2FA warning: Security menu badge, dismissible User-tab banner and address heuristics.
await mkdir('.test-state', { recursive: true });
await build({ entryPoints: ['web/public-address.ts'], bundle: true, platform: 'node', format: 'esm', outfile: '.test-state/public-address.mjs', logLevel: 'silent' });
const { publicAddress } = await import('../.test-state/public-address.mjs');
for (const host of ['localhost', 'server', '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.10', '169.254.1.1', '100.64.0.1', '100.127.255.254',
    '[::1]', '[fd12:3456::1]', '[fe80::1]', '[::ffff:c0a8:101]', 'box.local', 'nas.lan', 'tuxee.internal', 'router.home.arpa', 'demo.localhost', 'app.test', 'server.corp.'])
    assert.equal(publicAddress(host), false, host);
for (const host of ['tuxee.example.com', 'example.org', '203.0.113.7', '8.8.8.8', '172.32.0.1', '100.128.0.1', '[2001:db8::1]', '[2606:4700::1111]', '[::ffff:808:808]', 'Tuxee.Example.COM.'])
    assert.equal(publicAddress(host), true, host);
console.log('PASS public/private address heuristics');

const run = (command, args, input) => {
    const result = spawnSync(command, args, { input, encoding: 'utf8' });
    assert.equal(result.status, 0, `${command}: ${result.stderr}`); return result.stdout.trim();
};
const totp = (secret, seconds = Date.now() / 1000) => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = '';
    for (const letter of secret) bits += alphabet.indexOf(letter).toString(2).padStart(5, '0');
    const bytes = Buffer.from(bits.match(/.{8}/g).map(byte => parseInt(byte, 2)));
    const step = Buffer.alloc(8); step.writeBigUInt64BE(BigInt(Math.floor(seconds / 30)));
    const mac = createHmac('sha1', bytes).update(step).digest(), offset = mac.at(-1) & 15;
    return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1000000).padStart(6, '0');
};
const shots = 'test-results/security-warning';
const home = await mkdtemp('/tmp/tuxee-secwarn-user-'), state = await mkdtemp('/tmp/tuxee-secwarn-server-');
const user = `tuxee-secwarn-${process.pid}`, password = randomBytes(24).toString('base64url');
run('useradd', ['-M', '-d', home, '-s', '/bin/bash', '-c', 'Tuxee prototype test', user]);
const [, , uid, gid] = run('getent', ['passwd', user]).split(':');
await chown(home, +uid, +gid); run('chpasswd', [], `${user}:${password}\n`);
await chmod(state, 0o755); await copyFile(process.env.TUXEE_TEST_BINARY || './bin/tuxee', state + '/tuxee'); await chmod(state + '/tuxee', 0o755);
const env = { ...process.env }; delete env.TUXEE_HTTP_PORT; delete env.TUXEE_HTTPS_PORT;
const server = spawn(state + '/tuxee', ['serve', '--http', '--bind', '127.0.0.1:0', '--state', state + '/state'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
const stopped = new Promise(resolve => server.once('exit', resolve));
const PUBLIC = 'tuxee.example.com';
let browser, serverError = '';
server.stderr.on('data', data => serverError += data);
try {
    const local = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Error('server startup timed out')), 10000);
        server.stdout.on('data', data => { const match = String(data).match(/listening at (http:\/\/\S+)/); if (match) { clearTimeout(timer); resolve(match[1]); } });
        server.once('exit', () => { clearTimeout(timer); reject(Error('server exited: ' + serverError)); });
    });
    const port = new URL(local).port, remote = `http://${PUBLIC}:${port}`;
    await mkdir(shots, { recursive: true });
    // Chromium resolves the public-looking name to the local test listener.
    browser = await chromium.launch({ executablePath: '/usr/bin/chromium', args: ['--no-sandbox', '--no-proxy-server', `--host-resolver-rules=MAP ${PUBLIC} 127.0.0.1`] });
    async function signIn(base, theme = 'dark', viewport = { width: 1440, height: 900 }) {
        const context = await browser.newContext({ viewport });
        const page = await appPage(context), errors = [];
        page.setDefaultTimeout(10000); page.on('pageerror', error => errors.push(error.message));
        await page.goto(base); await page.locator('[name=username]').fill(user); await page.locator('[name=password]').fill(password);
        await page.locator('.login-submit').click(); await page.locator('.topbar').waitFor();
        const api = (path, method = 'GET', data) => page.evaluate(async ({ path, method, data }) => {
            const { csrf } = await (await fetch('api/connection')).json();
            const response = await fetch('api' + path, { method, body: data && JSON.stringify(data), headers: { 'Content-Type': 'application/json', 'X-Tuxee-CSRF': csrf, 'X-Tuxee-Client': 'web' } });
            return { status: response.status, body: await response.json() };
        }, { path, method, data });
        const fixture = async (extra = {}) => {
            // Leave the application first so its autosave cannot overwrite the fixture.
            await page.goto(new URL('health', page.url()).href);
            const response = await api('/settings', 'PUT', { theme, howToSeen: true, current: 'w', workspaces: [{ id: 'w', name: 'Desktop', columns: 4, rows: 2, active: 'files', panels: [{ id: 'files', kind: 'files', path: home, x: 0, y: 0, w: 2, h: 2 }, { id: 'files2', kind: 'files', path: home, x: 2, y: 0, w: 2, h: 2 }] }], ...extra });
            assert.equal(response.status, 200, JSON.stringify(response.body));
            await page.goto(base); await page.locator('.topbar').waitFor(); await page.waitForTimeout(500);
        };
        return { context, page, errors, api, fixture };
    }
    const menu = async page => {
        await page.getByRole('button', { name: 'Tuxee menu', exact: true }).click();
        const item = page.getByRole('menuitem', { name: 'Security', exact: true }); await item.waitFor(); return item;
    };
    const openSecurity = async page => {
        await (await menu(page)).click();
        const dialog = page.getByRole('dialog', { name: 'Security', exact: true });
        await dialog.locator('[name=password]').fill(password);
        await dialog.getByRole('button', { name: 'Continue', exact: true }).click();
        await dialog.getByRole('tab', { name: 'User', exact: true }).waitFor();
        return dialog;
    };

    // Private address: no badge and no banner.
    let session = await signIn(local);
    await session.fixture();
    assert.equal((await session.api('/me')).body.twoFactor, false);
    let item = await menu(session.page);
    assert.equal(await item.locator('.menu-warning').count(), 0, 'private address shows no warning');
    await session.page.keyboard.press('Escape');
    let dialog = await openSecurity(session.page);
    assert.equal(await dialog.locator('.security-banner').count(), 0);
    await session.page.keyboard.press('Escape'); await session.context.close();

    // Public address without 2FA: badge, banner and screenshots.
    session = await signIn(remote);
    let { page, api } = session;
    await session.fixture();
    item = await menu(page);
    assert.equal(await item.locator('.menu-warning').count(), 1, 'public address warns on Security');
    assert.equal(await item.getAttribute('aria-description'), '2FA is off on a public address');
    await page.screenshot({ path: `${shots}/menu-dark.png`, clip: { x: 0, y: 0, width: 420, height: 620 } });
    // Counts precede warning icons, so every warning shares the trailing edge.
    const edges = await page.locator('.start-menu .menu-warning').evaluateAll(nodes => nodes.map(n => Math.round(n.getBoundingClientRect().right)));
    assert.ok(edges.length >= 1 && edges.every(edge => Math.abs(edge - edges[0]) <= 1), `warning icons align: ${edges}`);
    for (const status of await page.locator('.start-menu .menu-status:has(.menu-warning):has(.menu-count)').all())
        assert.equal(await status.evaluate(n => n.lastElementChild.className), 'menu-warning', 'count precedes warning');
    await page.keyboard.press('Escape');
    dialog = await openSecurity(page);
    const banner = dialog.locator('.security-banner');
    assert.equal(await banner.getAttribute('role'), 'status');
    assert.equal(await banner.evaluate(n => getComputedStyle(n).backgroundColor), 'rgba(0, 0, 0, 0)', 'banner has no fill');
    assert.equal((await banner.innerText()).trim(), 'You are connected through a public address. Enable 2FA to protect your account.');
    await dialog.screenshot({ path: `${shots}/dialog-dark.png` });
    const dismiss = banner.getByRole('button', { name: 'Dismiss warning', exact: true });
    await dismiss.click(); await banner.waitFor({ state: 'detached' });
    assert.equal(await dialog.getByRole('button', { name: 'Enable 2FA', exact: true }).evaluate(n => n === document.activeElement), true, 'focus moves to Enable 2FA');
    await dialog.screenshot({ path: `${shots}/dialog-dismissed.png` });
    await page.keyboard.press('Escape');
    item = await menu(page);
    assert.equal(await item.locator('.menu-warning').count(), 0, 'dismissal clears the badge immediately');
    await page.keyboard.press('Escape');
    assert.equal((await api('/me')).body.settings.twoFactorWarningDismissed, true);
    await page.reload(); await page.locator('.topbar').waitFor();
    item = await menu(page);
    assert.equal(await item.locator('.menu-warning').count(), 0, 'dismissal persists');
    await page.keyboard.press('Escape');
    await session.context.close();

    // Light theme and phone layout.
    session = await signIn(remote, 'light');
    await session.fixture();
    item = await menu(session.page);
    assert.equal(await item.locator('.menu-warning').count(), 1, 'resetting the flag restores the warning');
    await session.page.screenshot({ path: `${shots}/menu-light.png`, clip: { x: 0, y: 0, width: 420, height: 620 } });
    await session.page.keyboard.press('Escape');
    dialog = await openSecurity(session.page);
    await dialog.screenshot({ path: `${shots}/dialog-light.png` });
    await session.page.keyboard.press('Escape'); await session.context.close();
    session = await signIn(remote, 'dark', { width: 390, height: 780 });
    await session.fixture();
    dialog = await openSecurity(session.page);
    await dialog.locator('.security-banner').waitFor();
    await session.page.screenshot({ path: `${shots}/dialog-phone.png` });
    await session.page.keyboard.press('Escape'); await session.context.close();

    // Enabling 2FA clears the warning without a reload, and the server reports it afterwards.
    session = await signIn(remote);
    ({ page, api } = session);
    await session.fixture();
    dialog = await openSecurity(page);
    await dialog.getByRole('button', { name: 'Enable 2FA', exact: true }).click();
    const enrollment = page.getByRole('dialog', { name: 'Enable 2FA', exact: true });
    const secret = await enrollment.locator('input[readonly]').inputValue();
    await enrollment.locator('[name=code]').fill(totp(secret));
    await enrollment.getByRole('button', { name: 'Enable 2FA', exact: true }).click();
    await enrollment.locator('.security-recovery').waitFor();
    await enrollment.getByRole('button', { name: 'Close dialog', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    item = await menu(page);
    assert.equal(await item.locator('.menu-warning').count(), 0, 'enabling 2FA clears the warning');
    await page.keyboard.press('Escape');
    assert.equal((await api('/me')).body.twoFactor, true);
    assert.deepEqual(session.errors, []);
    await session.context.close();
    console.log('PASS public-address Security warning, banner dismissal, persistence and 2FA enrollment');
} finally {
    await browser?.close(); server.kill('SIGTERM'); await stopped;
    spawnSync('pkill', ['-KILL', '-u', uid]); run('userdel', [user]);
    await rm(home, { recursive: true, force: true }); await rm(state, { recursive: true, force: true });
}
