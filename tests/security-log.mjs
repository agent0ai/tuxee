import { appPage } from './app-page.mjs';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import net from 'node:net';
import { chromium } from 'playwright';

// Security logs, cumulative failed-login notices, stalled anonymous logins,
// upload-name cleanup and notification sanitising in a disposable Docker
// preview. TUXEE_TEST_PASSWORD (the container's root password) adds the
// instance-log checks. Screenshots go to test-results/security-log/.
const container = process.env.TUXEE_TEST_CONTAINER, base = process.env.TUXEE_TEST_URL?.replace(/\/$/, '');
assert.ok(container && base, 'Use a disposable Docker preview and its forwarded URL');
const output = 'test-results/security-log';
await mkdir(output, { recursive: true });
const name = 'tuxee-seclog-' + randomBytes(4).toString('hex'), password = randomBytes(18).toString('hex');
const home = `/home/${name}`, logs = `${home}/.local/state/tuxee/security-logs`, globalLogs = '/var/lib/tuxee/security-logs';
const exec = (args, input) => spawnSync('docker', ['exec', '-i', container, ...args], { input, encoding: 'utf8' });
function docker(args, input) {
    const result = exec(args, input);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, message, timeout = 10000) {
    for (const end = Date.now() + timeout; ; await sleep(150)) {
        const value = await check();
        if (value) return value;
        if (Date.now() > end) throw Error(`timed out: ${message}`);
    }
}
const totp = (secret, seconds = Date.now() / 1000) => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let bits = '';
    for (const char of secret) bits += alphabet.indexOf(char).toString(2).padStart(5, '0');
    const key = Buffer.from(bits.match(/.{8}/g).map(byte => parseInt(byte, 2)));
    const counter = Buffer.alloc(8); counter.writeBigUInt64BE(BigInt(Math.floor(seconds / 30)));
    const mac = createHmac('sha1', key).update(counter).digest(), offset = mac.at(-1) & 15;
    return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1000000).padStart(6, '0');
};
const web = { 'X-Tuxee-Client': 'web' };
const browser = await chromium.launch({ executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
let created = false;
try {
    docker(['useradd', '-m', '-s', '/bin/bash', '-c', 'Tuxee prototype test', name]);
    created = true;
    docker(['chpasswd'], `${name}:${password}\n`);
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const stranger = await browser.newContext();
    const attempt = (username, secret) => stranger.request.post(base + '/api/login', { data: { username, password: secret }, headers: web });
    const globalLog = () => exec(['sh', '-c', `cat ${globalLogs}/*.log`]).stdout;
    const userLog = () => exec(['sh', '-c', `cat ${logs}/*.log`]).stdout;

    // Before the account ever used Tuxee, a failed login reaches only the instance log.
    assert.equal((await attempt(name, 'wrong')).status(), 401);
    assert.ok((await (await attempt('no such\nuser\x1b[2J', 'wrong')).json()).challenge);
    await until(() => globalLog().includes(`login.failed user="${name}"`), 'instance log line');
    await sleep(500);
    assert.equal(exec(['test', '-e', `${home}/.local`]).status, 1, 'anonymous attempts must not create files in an unused account');
    assert.ok(globalLog().includes('login.failed user="no such\\nuser\\x1b[2J"'), 'hostile names are quoted on one line');
    assert.equal(docker(['stat', '-c', '%U %a', globalLogs]), 'root 700');
    assert.equal(docker(['sh', '-c', `stat -c '%U %a' ${globalLogs}/*.log`]), 'root 600');
    console.log('PASS instance log, quoting and no files for unused accounts');

    const login = await context.request.post(base + '/api/login', { data: { username: name, password }, headers: web });
    assert.equal(login.status(), 200);
    let { csrf } = await login.json();
    const api = (path, method = 'GET', data) => context.request.fetch(base + '/api' + path, { method, data, headers: { 'X-Tuxee-CSRF': csrf } });
    await context.request.put(base + '/api/settings', { headers: { 'X-Tuxee-CSRF': csrf }, data: { ...(await (await api('/me')).json()).settings, howToSeen: true } });
    await until(() => userLog().includes('login.succeeded'), 'account log');
    assert.equal(docker(['stat', '-c', '%U %a', logs]), name + ' 700');
    const counter = async replacement => (await (await api('/notifications?replacement=' + replacement)).json()).items;
    assert.deepEqual(await counter('tuxee.security.failedLogins'), []);
    for (let i = 0; i < 3; i++) assert.equal((await attempt(name, 'wrong-' + i)).status(), 401);
    const failed = await until(async () => {
        const items = await counter('tuxee.security.failedLogins');
        return items[0]?.message?.vars.count === 3 && items;
    }, 'cumulative failed-login notice');
    assert.equal(failed.length, 1);
    assert.equal(failed[0].type, 'warning');
    assert.equal(failed[0].message.key, 'notifications.failedLogins');
    assert.ok(Math.abs(Date.parse(failed[0].message.vars.last.time) - Date.now()) < 120000);
    assert.equal(userLog().match(/login\.failed/g).length, 3, 'earlier attempts predate the account log');
    console.log('PASS account log and cumulative counter through the notification API');

    const page = await appPage(context), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('dialog', dialog => { errors.push('dialog: ' + dialog.message()); void dialog.dismiss(); });
    await page.goto(base);
    await page.locator('.workspace-tabs').waitFor();
    const bell = page.locator('.notifications-button'), inbox = page.locator('.inbox');
    docker(['tuxee', 'notify', '--users', name, '--text',
        '**kept** [link](https://example.org/ok)\n\nx <pre><img/src=x/onerror=alert(1)></pre> <pre><form/action=https://example.org/steal><input/name=pw></form></pre> <pre><style/x>*{display:none}</style></pre>']);
    await bell.click();
    const card = inbox.locator('.inbox-card').filter({ hasText: 'Failed login attempts: 3, last ' });
    await card.waitFor();
    assert.match(await card.locator('.inbox-message').innerText(), /^Failed login attempts: 3, last .*\d{4}.*\.$/);
    const markdown = inbox.locator('.inbox-card').filter({ hasText: 'kept' }).locator('.inbox-message');
    assert.equal(await markdown.locator('img, form, input, style, iframe, script').count(), 0, 'notification HTML must be inert');
    assert.equal(await markdown.locator('strong').innerText(), 'kept');
    assert.equal(await markdown.locator('a').getAttribute('href'), 'https://example.org/ok');
    assert.ok(await page.locator('.workspace-tabs').isVisible(), 'injected styles must not hide the interface');
    await page.screenshot({ path: output + '/01-inbox.png' });
    await card.locator('.inbox-dismiss').click();
    await card.waitFor({ state: 'detached' });
    await page.keyboard.press('Escape');
    assert.equal((await attempt(name, 'again')).status(), 401);
    await until(async () => (await counter('tuxee.security.failedLogins'))[0]?.message.vars.count === 1, 'counting starts over after dismissal');
    console.log('PASS localized notice, inert notification HTML and restart after dismissal');

    // Upload names lose control characters in the worker.
    const upload = await context.request.post(base + '/api/upload?path=' + encodeURIComponent(`${home}/a\x1b[201~\x15id\n.txt`), { data: Buffer.from('x'), headers: { 'X-Tuxee-CSRF': csrf, 'X-Tuxee-Size': '1', 'Content-Type': 'application/octet-stream' } });
    assert.equal(upload.status(), 200);
    assert.equal((await upload.json()).path, `${home}/a_[201~_id_.txt`);
    console.log('PASS upload name cleanup');

    // Stalled anonymous logins must not block authenticated file operations or new logins.
    const target = new URL(base), sockets = [];
    for (let i = 0; i < 80; i++) {
        const socket = net.connect(Number(target.port) || 80, target.hostname);
        socket.on('error', () => {});
        socket.write(`POST /api/login HTTP/1.1\r\nHost: ${target.host}\r\nX-Tuxee-Client: web\r\nContent-Type: application/json\r\nContent-Length: 64\r\n\r\n{`);
        sockets.push(socket);
    }
    await sleep(1500);
    assert.equal((await api('/files', 'POST', { operation: 'stat', path: home })).status(), 200, 'file operations stay available');
    const second = await browser.newContext();
    assert.equal((await second.request.post(base + '/api/login', { data: { username: name, password }, headers: web })).status(), 200, 'logins stay available');
    await second.close();
    for (const socket of sockets) socket.destroy();
    console.log('PASS 80 stalled anonymous logins leave logins and file operations available');

    // Second factor: failures count separately; the Security dialog opens the account log.
    assert.equal((await api('/security/unlock', 'POST', { password })).status(), 200);
    const setup = await (await api('/security/setup', 'POST', {})).json();
    assert.equal((await api('/security/enable', 'POST', { code: totp(setup.secret) })).status(), 200);
    for (let i = 0; i < 2; i++) {
        const challenge = await (await attempt(name, password)).json();
        assert.ok(challenge.challenge);
        assert.equal((await stranger.request.post(base + '/api/login', { data: { challenge: challenge.challenge, code: '000000' }, headers: web })).status(), 401);
    }
    await until(async () => (await counter('tuxee.security.failedSecondFactor'))[0]?.message.vars.count === 2, 'failed second-factor notice');
    assert.equal((await counter('tuxee.security.failedLogins'))[0].message.vars.count, 1, 'counters stay separate');
    for (const event of ['security.twoFactorEnabled', 'login.password', 'detail="second factor"']) assert.ok(userLog().includes(event), event);
    await bell.click();
    await inbox.locator('.inbox-card').filter({ hasText: 'Failed 2FA attempts: 2, last ' }).waitFor();
    await page.screenshot({ path: output + '/02-second-factor.png' });
    await page.keyboard.press('Escape');

    const used = totp(setup.secret);
    await until(() => totp(setup.secret) !== used, 'next authenticator step', 35000);
    await page.getByRole('button', { name: 'Tuxee menu', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Security', exact: true }).click();
    await page.locator('dialog[open] [name=password]').fill(password);
    await page.keyboard.press('Enter');
    await page.locator('dialog[open] [name=code]').fill(totp(setup.secret));
    await page.keyboard.press('Enter');
    const open = page.locator('dialog[open] .security-logs');
    await open.waitFor();
    assert.equal(await page.locator('#security-tab-global').count(), 0, 'ordinary accounts see no Global tab');
    await page.screenshot({ path: output + '/03-user-tab.png' });
    // Active logins, last week's sign-ins and failed attempts come with the unlocked status.
    const status = await (await api('/security')).json();
    assert.equal(status.logins.filter(login => login.current).length, 1);
    assert.ok(status.logins.every(login => login.ip && login.agent && Date.parse(login.created)));
    assert.ok(status.history.some(event => event.name === 'login.succeeded' && event.agent));
    assert.equal(status.history.filter(event => event.name === 'login.failed' && event.detail === 'second factor').length, 2);
    const loginsButton = page.locator('dialog[open] .security-logins-button'), failedButton = page.locator('dialog[open] .security-failed-button');
    assert.equal(await loginsButton.innerText(), `Active logins: ${status.logins.length}`);
    assert.equal(await loginsButton.getAttribute('data-tone'), '', 'Active logins never warns');
    assert.equal(await failedButton.getAttribute('data-tone'), 'warning', 'unseen failed attempts raise a warning');
    await loginsButton.click();
    const loginsView = page.getByRole('dialog', { name: 'Active logins', exact: true });
    await loginsView.waitFor();
    assert.equal(await loginsView.locator('.security-login-note', { hasText: 'This browser' }).count(), 1);
    assert.match(await loginsView.locator('.security-login-agent').first().innerText(), /^Chrome \d+ · Linux$/);
    await loginsView.getByRole('button', { name: 'Close dialog', exact: true }).click();
    await failedButton.click();
    const failedView = page.getByRole('dialog', { name: 'Failed logins', exact: true });
    await failedView.waitFor();
    assert.ok(await failedView.locator('.security-login-note', { hasText: 'Wrong password' }).count() >= 4);
    assert.equal(await failedView.locator('.security-login-note', { hasText: 'Wrong 2FA code' }).count(), 2);
    await failedView.locator('.security-login-warning').waitFor();
    await page.screenshot({ path: output + '/03b-logins.png' });
    await page.keyboard.press('Escape');
    await failedView.waitFor({ state: 'detached' });
    await open.click();
    const today = docker(['date', '+%F']) + '.log';
    await page.locator('.panel').filter({ hasText: today }).first().waitFor();
    assert.equal(await page.locator('dialog[open]').count(), 0);
    await page.screenshot({ path: output + '/04-log-folder.png' });
    assert.deepEqual(errors, []);
    console.log('PASS second-factor counter, Security log button and file browser');

    const rootPassword = process.env.TUXEE_TEST_PASSWORD;
    if (rootPassword) {
        const root = await browser.newContext({ viewport: { width: 1280, height: 900 } });
        const rootLogin = await root.request.post(base + '/api/login', { data: { username: 'root', password: rootPassword }, headers: web });
        assert.equal(rootLogin.status(), 200);
        const rootCSRF = (await rootLogin.json()).csrf, headers = { 'X-Tuxee-CSRF': rootCSRF };
        assert.equal((await root.request.post(base + '/api/security/unlock', { data: { password: rootPassword }, headers })).status(), 200);
        const status = await (await root.request.get(base + '/api/security')).json();
        assert.equal(status.globalLogs, globalLogs);
        assert.equal(status.logs, '/root/.local/state/tuxee/security-logs');
        const rootPage = await appPage(root);
        await rootPage.goto(base);
        await rootPage.locator('.workspace-tabs').waitFor();
        await rootPage.locator('.howto-modal[open]').waitFor({ state: 'detached' }).catch(() => {});
        await rootPage.getByRole('button', { name: 'Tuxee menu', exact: true }).click();
        await rootPage.getByRole('menuitem', { name: 'Security', exact: true }).click();
        await rootPage.locator('dialog[open] [name=password]').fill(rootPassword);
        await rootPage.keyboard.press('Enter');
        await rootPage.locator('#security-tab-global').click();
        await rootPage.locator('dialog[open] .security-logs').scrollIntoViewIfNeeded();
        await rootPage.screenshot({ path: output + '/05-global-tab.png' });
        await rootPage.locator('dialog[open] .security-logs').click();
        await rootPage.locator('.panel').filter({ hasText: today }).first().waitFor();
        await rootPage.screenshot({ path: output + '/06-global-log-folder.png' });
        for (const event of ['login.succeeded user="root"', `login.failed user="${name}"`, 'detail="second factor"', `logout`]) {
            if (event !== 'logout') assert.ok(globalLog().includes(event), event);
        }
        await root.close();
        console.log('PASS instance log path, Global tab button and events');
    } else console.log('SKIP instance-log UI: TUXEE_TEST_PASSWORD not set');
    docker(['tuxee', 'security', 'unlock', '--user', name]);
    assert.ok(userLog().includes('cli.twoFactorCleared'));
    console.log('Security log: instance and account logs, cumulative notices, stalled logins, upload names and inert notification HTML passed in Docker.');
} finally {
    await browser.close();
    if (created) {
        exec(['pkill', '-KILL', '-u', name]);
        exec(['userdel', '-r', name]);
    }
}
