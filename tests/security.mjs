import { appPage } from './app-page.mjs';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { chmod, chown, copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { chromium } from 'playwright';

assert.equal(process.getuid(), 0, 'requires disposable Linux accounts');
const container = process.env.TUXEE_TEST_CONTAINER;
if (container) assert.match(container, /^tuxee-security-(test|poc)/);
const run = (command, args = [], input) => {
    const result = spawnSync(container ? 'docker' : command, container ? ['exec', '-i', container, command, ...args] : args, { input, encoding: 'utf8' });
    assert.equal(result.status, 0, `${command}: ${result.stderr}`);
    return result.stdout.trim();
};
const totp = (secret, seconds = Date.now() / 1000) => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = '';
    for (const letter of secret) bits += alphabet.indexOf(letter).toString(2).padStart(5, '0');
    const bytes = Buffer.from(bits.match(/.{8}/g).map(byte => parseInt(byte, 2)));
    const step = Buffer.alloc(8); step.writeBigUInt64BE(BigInt(Math.floor(seconds / 30)));
    const mac = createHmac('sha1', bytes).update(step).digest(), offset = mac.at(-1) & 15;
    return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1000000).padStart(6, '0');
};
const directory = await mkdtemp('/tmp/tuxee-security-test-'); await chmod(directory, 0o755);
const executable = container ? '/usr/local/bin/tuxee' : directory + '/tuxee';
const users = []; let service, browser, base = process.env.TUXEE_TEST_URL, stopped;
try {
    for (const admin of [false, true]) {
        const name = `tuxee-security-${admin ? 'admin' : 'user'}-${process.pid}`, home = container ? '/home/' + name : directory + '/' + name;
        run('useradd', ['-M', '-d', home, '-s', '/bin/bash', '-c', 'Tuxee prototype test', ...(admin ? ['-o', '-u', '0', '-g', '0'] : []), name]);
        const fields = run('getent', ['passwd', name]).split(':');
        const user = { name, home, uid: Number(fields[2]), gid: Number(fields[3]), password: randomBytes(24).toString('base64url'), admin };
        users.push(user);
        run('mkdir', ['-p', home]); run('chown', [`${user.uid}:${user.gid}`, home]);
        run('chpasswd', [], `${name}:${user.password}\n`);
    }
    if (!container) {
        await copyFile(process.env.TUXEE_TEST_BINARY || 'bin/tuxee', executable); await chmod(executable, 0o755);
        const env = { ...process.env }; delete env.TUXEE_HTTP_PORT; delete env.TUXEE_HTTPS_PORT;
        service = spawn(executable, ['serve', '--http', '--bind', '127.0.0.1:0', '--state', directory + '/state'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
        stopped = new Promise(resolve => service.once('exit', resolve));
        base = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(Error('startup timed out')), 15000);
            service.stdout.on('data', data => { const match = String(data).match(/listening at (http:\/\/\S+)/); if (match) { clearTimeout(timer); resolve(match[1]); } });
            service.once('exit', () => { clearTimeout(timer); reject(Error('server exited')); });
        });
    }
    assert.ok(base);
    browser = await chromium.launch({ executablePath: '/usr/bin/chromium', args: ['--no-sandbox', '--no-proxy-server'] });
    const contexts = await Promise.all(users.map(() => browser.newContext({ viewport: { width: 1440, height: 900 } })));
    const login = async index => {
        const response = await contexts[index].request.post(base + '/api/login', { data: { username: users[index].name, password: users[index].password }, headers: { 'X-Tuxee-Client': 'web' } });
        assert.equal(response.status(), 200); const value = await response.json();
        assert.ok(value.csrf, 'password-only login should succeed when 2FA is disabled'); return value.csrf;
    };
    const csrf = [await login(0), await login(1)];
    const api = (index, path, method = 'GET', data) => contexts[index].request.fetch(base + '/api' + path, { method, data, headers: { 'X-Tuxee-CSRF': csrf[index], 'X-Tuxee-Client': 'web' } });
    for (const [path, method, data] of [
        ['/security', 'GET'], ['/security/setup', 'POST', {}], ['/security/disable', 'POST', {}],
        ['/security/protection', 'PUT', {}], ['/security/network', 'POST', { ip: '127.0.0.1' }], ['/security/network', 'PUT', { confirmDisconnect: true }],
    ]) {
        const response = await api(1, path, method, data);
        assert.equal(response.status(), 403);
        assert.deepEqual(Object.keys(await response.json()).sort(), ['error', 'text']);
    }
    const deniedCLI = container
        ? spawnSync('docker', ['exec', '--user', `${users[0].uid}:${users[0].gid}`, container, executable, 'security', 'network', '--clear'], { encoding: 'utf8' })
        : spawnSync(executable, ['security', 'network', '--clear'], { uid: users[0].uid, gid: users[0].gid, encoding: 'utf8' });
    assert.notEqual(deniedCLI.status, 0, 'ordinary account changed global security through the CLI');
    for (const [index, user] of users.entries()) {
        assert.equal((await api(index, '/settings', 'PUT', { theme: 'dark', howToSeen: true, current: 'security', workspaces: [{ id: 'security', name: 'Security', columns: 4, rows: 2, active: 'files', panels: [{ id: 'files', kind: 'files', path: user.home, x: 0, y: 0, w: 4, h: 2 }] }] })).status(), 200);
    }
    const old = await browser.newContext();
    assert.equal((await old.request.post(base + '/api/login', { data: { username: users[0].name, password: users[0].password }, headers: { 'X-Tuxee-Client': 'web' } })).status(), 200);
    const page = await appPage(contexts[0]), errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(base); await page.locator('.topbar').waitFor();
    const prompt = async target => {
        await target.getByRole('button', { name: 'Tuxee menu', exact: true }).click();
        await target.getByRole('menuitem', { name: 'Security', exact: true }).click();
        const dialog = target.getByRole('dialog', { name: 'Security', exact: true }); await dialog.waitFor(); return dialog;
    };
    const open = async (target, index) => {
        const dialog = await prompt(target);
        await dialog.locator('[name=password]').fill(users[index].password);
        await dialog.getByRole('button', { name: 'Continue', exact: true }).click();
        await dialog.getByRole('tab', { name: 'User', exact: true }).waitFor();
        return dialog;
    };
    const locked = await prompt(page);
    assert.equal(await locked.getByRole('tab').count(), 0);
    await locked.getByRole('button', { name: 'Cancel', exact: true }).click();
    assert.equal((await api(0, '/security')).status(), 403);
    let dialog = await open(page, 0);
    // Closing leaves five minutes to reopen without a password.
    await dialog.getByRole('button', { name: 'Close dialog', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    dialog = await prompt(page);
    await dialog.getByRole('tab', { name: 'User', exact: true }).waitFor();
    assert.equal(await dialog.locator('[name=password]').count(), 0, 'reopening shortly after closing asked for the password again');
    // Logins refresh while visible and other logins can be logged out.
    await mkdir('test-results/security', { recursive: true });
    const loginsButton = dialog.locator('.security-logins-button'), failedButton = dialog.locator('.security-failed-button');
    assert.equal(await loginsButton.textContent(), 'Active logins: 2');
    assert.equal(await failedButton.textContent(), 'Failed logins: 0');
    assert.equal(await failedButton.getAttribute('data-tone'), '', 'no warning without failed logins');
    const saveLogins = dialog.locator('.modal-footer').getByRole('button', { name: 'Save', exact: true });
    assert.equal(await dialog.getByRole('button', { name: 'Save', exact: true }).count(), 1);
    await dialog.screenshot({ path: 'test-results/security/user-sections.png' });
    await page.setViewportSize({ width: 390, height: 780 });
    await dialog.screenshot({ path: 'test-results/security/user-sections-phone.png' });
    await page.setViewportSize({ width: 1440, height: 900 });
    await loginsButton.click();
    const loginsView = page.getByRole('dialog', { name: 'Active logins', exact: true }); await loginsView.waitFor();
    assert.equal(await loginsView.locator('.security-section').count(), 2, 'active and recent logins only');
    assert.equal(await loginsView.locator('.security-login-revoke').count(), 1, 'only other logins can be logged out');
    const extra = await browser.newContext();
    assert.equal((await extra.request.post(base + '/api/login', { data: { username: users[0].name, password: users[0].password }, headers: { 'X-Tuxee-Client': 'web' } })).status(), 200);
    await page.waitForFunction(() => document.querySelectorAll('.security-login-revoke').length === 2, null, { timeout: 15000 });
    await loginsView.screenshot({ path: 'test-results/security/logins.png' });
    await loginsView.locator('.security-login-revoke').first().click();
    await page.waitForFunction(() => document.querySelectorAll('.security-login-revoke').length === 1, null, { timeout: 15000 });
    assert.equal((await (await extra.request.get(base + '/api/connection')).json()).authenticated, false, 'Log out did not end the other login');
    await extra.close();
    assert.equal(await loginsView.locator('.modal-footer button').count(), 0, 'no footer Close beside the header X');
    await loginsView.getByRole('button', { name: 'Close dialog', exact: true }).click();
    const expiry = dialog.locator('[name=loginExpiryDays]');
    const expiryBrowser = await browser.newContext();
    const cookieAge = async () => {
        const response = await expiryBrowser.request.post(base + '/api/login', { data: { username: users[0].name, password: users[0].password }, headers: { 'X-Tuxee-Client': 'web' } });
        assert.equal(response.status(), 200);
        const cookie = (await response.headersArray()).find(({ name }) => name.toLowerCase() === 'set-cookie').value;
        return { age: Number(cookie.match(/Max-Age=(\d+)/)[1]), csrf: (await response.json()).csrf };
    };
    const expectCookieAge = async days => {
        const { age } = await cookieAge();
        assert.ok(age <= days * 86400 && age >= days * 86400 - 5, `expected a cookie for ${days} days, got ${age} seconds`);
    };
    assert.equal(await expiry.inputValue(), '7');
    await expectCookieAge(7);
    await expiry.fill('-1');
    await saveLogins.click();
    assert.equal(await expiry.evaluate(input => input.validity.rangeUnderflow), true);
    await expiry.fill('1');
    await saveLogins.click();
    await page.waitForFunction(() => document.querySelector('[name=loginExpiryDays]')?.disabled === false);
    const prefs = (await (await api(0, '/me')).json()).settings;
    assert.equal(prefs.loginExpiryDays, 1);
    for (const invalid of [-1, 1.5]) {
        assert.equal((await api(0, '/settings', 'PUT', { ...prefs, loginExpiryDays: invalid })).status(), 400);
    }
    await expectCookieAge(1);
    const idle = dialog.locator('[name=loginInactivityMinutes]');
    const notifySwitch = dialog.locator('[name=failedLoginNotifications]');
    assert.equal(await idle.inputValue(), '0');
    let activity = 0;
    page.on('request', request => { if (new URL(request.url()).pathname === '/api/activity') activity++; });
    await expiry.fill('0');
    await idle.fill('1');
    await notifySwitch.uncheck();
    assert.equal(activity, 0, 'activity reporting defaults to off');
    const beforeSave = (await (await api(0, '/me')).json()).settings;
    assert.equal(beforeSave.loginExpiryDays, 1, 'login expiry is staged until Save');
    assert.equal(beforeSave.failedLoginNotifications, undefined, 'notifications are staged until Save');
    assert.equal((await (await api(0, '/connection')).json()).trackActivity, undefined, 'inactivity is staged until Save');
    await saveLogins.click();
    await page.waitForFunction(() => document.querySelector('[name=loginInactivityMinutes]')?.disabled === false);
    const afterSave = (await (await api(0, '/me')).json()).settings;
    assert.equal(afterSave.loginExpiryDays, 0);
    assert.equal(afterSave.failedLoginNotifications, false);
    assert.equal((await (await api(0, '/connection')).json()).trackActivity, true);
    assert.equal((await (await api(1, '/connection')).json()).trackActivity, undefined, 'other accounts keep their own policy');
    const idleLogin = await cookieAge();
    assert.equal(idleLogin.age, 400 * 86400);
    assert.equal((await (await expiryBrowser.request.get(base + '/api/connection')).json()).trackActivity, true, 'new sign-ins inherit the saved policy');
    const sessions = (await (await api(0, '/security/logins')).json()).logins;
    assert.equal(sessions[0].expires, undefined, 'new login has no server expiry');
    const original = sessions.find(session => session.current);
    assert.equal(Date.parse(original.expires) - Date.parse(original.created), 7 * 86400 * 1000, 'saving changes only future logins');
    await idle.evaluate(input => input.click());
    assert.equal(activity, 0, 'synthetic input does not report activity');
    const report = page.waitForResponse(response => new URL(response.url()).pathname === '/api/activity');
    await idle.click();
    assert.equal((await report).status(), 200);
    await idle.fill('0');
    await notifySwitch.check();
    await saveLogins.click();
    await page.waitForFunction(() => document.querySelector('[name=loginInactivityMinutes]')?.disabled === false);
    assert.equal((await (await api(0, '/connection')).json()).trackActivity, undefined);
    assert.equal((await (await expiryBrowser.request.get(base + '/api/connection')).json()).trackActivity, undefined, 'disabling updates other logins of the same account');
    assert.equal((await expiryBrowser.request.post(base + '/api/logout', { headers: { 'X-Tuxee-CSRF': idleLogin.csrf, 'X-Tuxee-Client': 'web' } })).status(), 200);
    // A flood of wrong passwords cannot push out a wrong 2FA code: it comes first, and the list says how many it shows.
    const stamp = seconds => new Date(Date.now() - seconds * 1000).toISOString().replace(/\.\d+Z$/, 'Z');
    const flood = [`${stamp(60)} login.failed user="${users[0].name}" ip="203.0.113.9" detail="second factor"`,
        ...Array.from({ length: 150 }, () => `${stamp(0)} login.failed user="${users[0].name}" ip="203.0.113.7" detail="password"`)].join('\n') + '\n';
    const logFile = `${users[0].home}/.local/state/tuxee/security-logs/${run('date', ['+%F'])}.log`;
    run('sh', ['-c', 'cat >> "$1"', 'sh', logFile], flood);
    // New failures warn on the Failed logins button only, with the period's total.
    await page.waitForFunction(() => document.querySelector('.security-failed-button')?.dataset.tone === 'warning', null, { timeout: 15000 });
    assert.equal(await failedButton.textContent(), 'Failed logins: 151');
    assert.equal(await loginsButton.getAttribute('data-tone'), '', 'Active logins never warns');
    await dialog.screenshot({ path: 'test-results/security/logins-buttons-warning.png' });
    await failedButton.click();
    const failedView = page.getByRole('dialog', { name: 'Failed logins', exact: true }); await failedView.waitFor();
    const failedSection = failedView.locator('.security-section').last();
    await failedSection.locator('.security-login-count').waitFor({ timeout: 15000 });
    assert.equal(await failedSection.locator('.security-login-count').textContent(), 'Showing 101 of 151');
    assert.ok(await failedSection.locator('.security-login-list li').first().evaluate(item => item.classList.contains('security-login-severe')), 'wrong 2FA codes come first');
    assert.equal(await failedSection.locator('.security-login-list li').count(), 101);
    assert.ok(await failedSection.locator('.security-login-warning + .security-login-count').count(), 'the password warning leads the failed attempts');
    await failedView.screenshot({ path: 'test-results/security/logins-flood.png' });
    // Opening Failed logins marks them seen: the warning stays away until a newer failure.
    await page.waitForFunction(() => document.querySelector('.security-failed-button')?.dataset.tone === '');
    assert.equal(await failedView.locator('.modal-footer button').count(), 0, 'no footer Close beside the header X');
    await failedView.getByRole('button', { name: 'Close dialog', exact: true }).click();
    assert.equal(await loginsButton.textContent(), 'Active logins: 2');
    assert.equal(await failedButton.textContent(), 'Failed logins: 151');
    assert.ok((await (await api(0, '/me')).json()).settings.failedLoginsSeen, 'seen time is saved per account');
    await dialog.screenshot({ path: 'test-results/security/logins-buttons-seen.png' });
    run('sh', ['-c', 'cat >> "$1"', 'sh', logFile], `${stamp(-1)} login.failed user="${users[0].name}" ip="203.0.113.8" detail="password"\n`);
    await page.waitForFunction(() => document.querySelector('.security-failed-button')?.dataset.tone === 'warning', null, { timeout: 15000 });
    assert.equal(await failedButton.textContent(), 'Failed logins: 152');
    // With notifications off, a real failed login only raises the Security warning.
    assert.equal(await notifySwitch.isChecked(), true, 'failed-login notifications default to on');
    await failedButton.click(); await page.getByRole('dialog', { name: 'Failed logins', exact: true }).getByRole('button', { name: 'Close dialog', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('.security-failed-button')?.dataset.tone === '');
    const notices = async () => (await (await api(0, '/notifications?replacement=tuxee.security.failedLogins')).json()).items || [];
    const before = JSON.stringify(await notices());
    await notifySwitch.click();
    await saveLogins.click();
    await page.waitForFunction(() => !document.querySelector('[name=failedLoginNotifications]').disabled);
    assert.equal((await (await api(0, '/me')).json()).settings.failedLoginNotifications, false, 'switch saves to the account settings');
    assert.equal((await expiryBrowser.request.post(base + '/api/login', { data: { username: users[0].name, password: 'wrong-' + users[0].password }, headers: { 'X-Tuxee-Client': 'web' } })).status(), 401);
    await page.waitForFunction(() => document.querySelector('.security-failed-button')?.dataset.tone === 'warning', null, { timeout: 15000 });
    assert.equal(await failedButton.textContent(), 'Failed logins: 153');
    await new Promise(resolve => setTimeout(resolve, 1000));
    assert.equal(JSON.stringify(await notices()), before, 'no inbox notice while turned off');
    await dialog.screenshot({ path: 'test-results/security/logins-notifications-off.png' });
    await notifySwitch.click();
    await saveLogins.click();
    await page.waitForFunction(() => !document.querySelector('[name=failedLoginNotifications]').disabled);
    assert.equal((await (await api(0, '/me')).json()).settings.failedLoginNotifications, undefined, 'on is the default and is not stored');
    assert.equal((await expiryBrowser.request.post(base + '/api/login', { data: { username: users[0].name, password: 'wrong-' + users[0].password }, headers: { 'X-Tuxee-Client': 'web' } })).status(), 401);
    await expiryBrowser.close();
    for (let attempt = 0; JSON.stringify(await notices()) === before; attempt++) { assert.ok(attempt < 50, 'turned back on, a failed login posts a notice'); await new Promise(resolve => setTimeout(resolve, 200)); }
    // An open modal returns to the password prompt after 15 minutes.
    const timed = await appPage(contexts[0]); await timed.clock.install();
    await timed.goto(base); await timed.locator('.topbar').waitFor();
    const timedDialog = await prompt(timed);
    await timedDialog.getByRole('tab', { name: 'User', exact: true }).waitFor();
    await timed.clock.fastForward('14:00');
    assert.equal(await timedDialog.getByRole('tab', { name: 'User', exact: true }).count(), 1, 'Security locked before 15 minutes');
    await timed.clock.fastForward('01:00');
    await timed.getByRole('dialog', { name: 'Security', exact: true }).locator('[name=password]').waitFor();
    await timed.close();
    const ordinary = await (await api(0, '/security')).json();
    assert.equal(ordinary.protection, undefined);
    assert.equal((await api(0, '/security/protection', 'PUT', {})).status(), 403);
    assert.equal(ordinary.canAdmin, false); assert.equal(ordinary.network, undefined);
    assert.equal((await api(0, '/security/network', 'PUT', { allowedNetworks: [], trustedProxies: [] })).status(), 403);
    assert.equal(await dialog.getByRole('tab', { name: 'Global', exact: true }).count(), 0);
    await mkdir('test-results/security', { recursive: true });
    await dialog.screenshot({ path: 'test-results/security/user-disabled.png' });
    assert.equal(await dialog.locator('input:not([role=switch]):not([type=number])').count(), 0, 'no secrets or text fields before enrollment');
    assert.equal(await dialog.locator('.security-status-row svg').count(), 1);
    await dialog.getByRole('button', { name: 'Enable 2FA', exact: true }).click();
    const enrollment = page.getByRole('dialog', { name: 'Enable 2FA', exact: true });
    assert.equal(await enrollment.locator('[name=password]').count(), 0);
    const setupKey = enrollment.locator('input[readonly]'); await setupKey.waitFor();
    for (const name of ['Google Authenticator', 'Microsoft Authenticator'])
        assert.equal(await enrollment.getByRole('link', { name, exact: true }).getAttribute('rel'), 'noopener noreferrer');
    const secret = await setupKey.inputValue();
    assert.match(secret, /^[A-Z2-7]{32}$/);
    assert.ok((await enrollment.locator('img').getAttribute('src')).startsWith('data:image/png;base64,'));
    const enrollmentCode = totp(secret);
    await enrollment.locator('[name=code]').fill(enrollmentCode);
    await enrollment.getByRole('button', { name: 'Enable 2FA', exact: true }).click();
    await enrollment.locator('.security-recovery').waitFor();
    const codes = (await enrollment.locator('.security-recovery').innerText()).trim().split('\n'); assert.equal(codes.length, 8);
    assert.equal((await (await old.request.get(base + '/api/connection')).json()).authenticated, false, 'enrollment revokes other sessions');
    assert.equal(await enrollment.locator('.modal-footer button').count(), 0, 'recovery codes need only the header X');
    await enrollment.getByRole('button', { name: 'Close dialog', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal((await api(0, '/security')).status(), 403, 'changing a factor clears the grant');
    assert.equal((await api(0, '/files', 'POST', { operation: 'security-clear' })).status(), 400, 'internal recovery leaked through the files API');
    assert.equal((await api(0, '/logout', 'POST', {})).status(), 200);
    const probe = await browser.newContext();
    const submit = data => probe.request.post(base + '/api/login', { data, headers: { 'X-Tuxee-Client': 'web' } });
    const dummy = await submit({ username: users[0].name, password: 'wrong' });
    assert.equal(dummy.status(), 200);
    const body = await dummy.json();
    assert.deepEqual(Object.keys(body), ['challenge']);
    assert.match(body.challenge, /^[a-f0-9]{64}$/);
    for (let i = 0; i < 3; i++) {
        const rejected = await submit({ ...body, code: codes[0] });
        assert.equal(rejected.status(), 401);
        assert.equal((await rejected.json()).text.key, 'app.signInFailed');
    }
    assert.equal((await (await probe.request.get(base + '/api/connection')).json()).authenticated, false);
    await probe.close();
    await page.goto(base);
    await page.locator('[name=username]').fill(users[0].name); await page.locator('[name=password]').fill(users[0].password);
    await page.locator('.login-submit').click(); await page.locator('[name=code]').waitFor({ state: 'visible' });
    assert.equal((await (await contexts[0].request.get(base + '/api/connection')).json()).authenticated, false, 'first factor must not authenticate');
    assert.equal(await page.locator('[name=password]').inputValue(), '');
    await page.locator('[name=code]').fill('bad-code'); await page.locator('.login-submit').click(); await page.locator('.login-error').filter({ hasText: 'Login failed. Check your credentials or try again later.' }).waitFor();
    assert.equal(await page.locator('.login-cancel').evaluate(button => getComputedStyle(button).backgroundColor), 'rgba(0, 0, 0, 0)');
    for (const width of [390, 320]) {
        await page.setViewportSize({ width, height: 700 }); await page.locator('.login-cancel').scrollIntoViewIfNeeded();
        await page.screenshot({ path: `test-results/security/login-code-${width}.png` });
    }
    await page.locator('[name=code]').fill(codes[0]); await page.locator('.login-submit').click(); await page.locator('.topbar').waitFor();
    csrf[0] = (await (await contexts[0].request.get(base + '/api/connection')).json()).csrf;
    assert.equal((await api(0, '/security')).status(), 403, 'sign-in does not unlock Security');
    const replay = await browser.newContext();
    const challenge = await (await replay.request.post(base + '/api/login', { data: { username: users[0].name, password: users[0].password }, headers: { 'X-Tuxee-Client': 'web' } })).json();
    assert.ok(challenge.challenge);
    assert.equal((await replay.request.post(base + '/api/login', { data: { challenge: challenge.challenge, code: codes[0] }, headers: { 'X-Tuxee-Client': 'web' } })).status(), 401);
    while (totp(secret) === enrollmentCode) await new Promise(resolve => setTimeout(resolve, 250));
    const appCodeLogin = await browser.newContext();
    const appChallenge = await (await appCodeLogin.request.post(base + '/api/login', { data: { username: users[0].name, password: users[0].password }, headers: { 'X-Tuxee-Client': 'web' } })).json();
    assert.ok(appChallenge.challenge);
    const verified = await appCodeLogin.request.post(base + '/api/login', { data: { challenge: appChallenge.challenge, code: totp(secret) }, headers: { 'X-Tuxee-Client': 'web' } });
    assert.equal(verified.status(), 200); assert.ok((await verified.json()).csrf, 'authenticator code completes login');
    // Two challenges share one persisted cooldown. A valid unused recovery
    // code must fail both on an exhausted challenge and during that cooldown.
    const check = await browser.newContext();
    const postLogin = data => check.request.post(base + '/api/login', { data, headers: { 'X-Tuxee-Client': 'web' } });
    const prove = async () => {
        const response = await postLogin({ username: users[0].name, password: users[0].password });
        assert.equal(response.status(), 200);
        const { challenge } = await response.json();
        assert.ok(challenge);
        return challenge;
    };
    const first = await prove(), next = await prove();
    const rejected = async data => {
        const response = await postLogin(data);
        assert.equal(response.status(), 401);
        assert.equal(response.headers()['set-cookie'], undefined);
        assert.deepEqual(await response.json(), { error: 'Login failed. Check your credentials or try again later.', text: { key: 'app.signInFailed' } });
    };
    for (let i = 0; i < 3; i++) await rejected({ challenge: first, code: 'bad' });
    await rejected({ challenge: first, code: codes[1] });
    await rejected({ challenge: next, code: codes[1] });
    const adminPage = await appPage(contexts[1]); await adminPage.goto(base); await adminPage.locator('.topbar').waitFor();
    dialog = await open(adminPage, 1); await dialog.getByRole('tab', { name: 'Global', exact: true }).click();
    const global = await (await api(1, '/security')).json();
    assert.equal(global.canAdmin, true);
    const networkButton = dialog.locator('.security-network-button');
    assert.equal(await networkButton.textContent(), 'Network filter is disabled');
    await dialog.screenshot({ path: 'test-results/security/global-sections.png' });
    const defaults = global.protectionDefaults;
    assert.deepEqual(global.protection, defaults);
    const saveProtection = data => api(1, '/security/protection', 'PUT', data);
    assert.equal((await saveProtection({ ...defaults, passwordAttempts: 0 })).status(), 422);
    const protection = adminPage.locator('dialog[open]:has(.security-protection)');
    const edit = dialog.locator('.security-protection-button');
    await edit.click();
    await protection.screenshot({ path: 'test-results/security/login-protection.png' });
    for (const width of [320, 390, 1440]) {
        await adminPage.setViewportSize({ width, height: 900 });
        assert.ok(await protection.evaluate(node => node.scrollWidth <= node.clientWidth));
    }
    const setting = name => protection.locator(`[name=${name}]`);
    const saveProtectionDialog = async () => {
        await protection.getByRole('button', { name: 'Save', exact: true }).click();
        await protection.waitFor({ state: 'hidden' });
    };
    assert.ok(await setting('dummyChallenges').isChecked());
    await setting('showTimeouts').check();
    await saveProtectionDialog();
    await rejected({ challenge: next, code: codes[1] }); // dummy mode hides even real cooldowns
    await edit.click();
    await setting('dummyChallenges').uncheck();
    const changed = { passwordAttempts: 100, challengeAttempts: 4, challengeMinutes: 6, factorFailures: 5, cooldownMinutes: 8 };
    for (const [name, value] of Object.entries(changed)) await setting(name).fill(String(value));
    await saveProtectionDialog();
    assert.deepEqual((await (await api(1, '/security')).json()).protection, { ...changed, dummyChallenges: false, showTimeouts: true });
    const waitTime = async data => {
        const response = await postLogin(data);
        assert.equal(response.status(), 401);
        const { text } = await response.json();
        assert.equal(text.key, 'backend.identity.loginAttemptLimit');
        return text.vars.seconds;
    };
    const delay = await waitTime({ challenge: next, code: codes[1] });
    assert.ok(delay > 0 && delay <= 300);
    await rejected({ username: users[0].name, password: 'wrong' });
    await rejected({ username: users[0].name + '-missing', password: 'wrong' });
    assert.equal((await saveProtection({ ...defaults, showTimeouts: true, passwordAttempts: 1 })).status(), 200);
    const ipDelay = await waitTime({ username: users[0].name, password: 'wrong' });
    assert.ok(ipDelay > 0 && ipDelay <= 60);
    await edit.click();
    await protection.getByRole('button', { name: 'Restore defaults' }).click();
    assert.equal(await setting('passwordAttempts').inputValue(), '30');
    assert.ok(await setting('dummyChallenges').isChecked());
    assert.equal((await (await api(1, '/security')).json()).protection.passwordAttempts, 1, 'restore only stages edits');
    await saveProtectionDialog();
    assert.deepEqual((await (await api(1, '/security')).json()).protection, defaults);
    await check.close();
    run(executable, ['security', 'unlock', '--user', users[0].name]);
    assert.equal((await api(0, '/security/unlock', 'POST', { password: users[0].password })).status(), 200);
    assert.equal((await (await api(0, '/security')).json()).user.enabled, false, 'CLI unlock applies live');
    await networkButton.click();
    const net = adminPage.locator('dialog[open]:has([name=allowedNetworks])'); await net.waitFor();
    for (const width of [1440, 390, 320]) {
        await adminPage.setViewportSize({ width, height: 900 }); await net.screenshot({ path: `test-results/security/global-${width}.png` });
        const bounds = await net.boundingBox(); assert.ok(bounds.width <= width && bounds.x >= 0);
    }
    await net.locator('[name=allowedNetworks]').fill('invalid-network'); await net.getByRole('button', { name: 'Save', exact: true }).click();
    await net.locator('[role=alert]').filter({ hasText: 'valid IP' }).waitFor();
    await net.locator('[name=allowedNetworks]').fill('198.51.100.0/24\n2001:db8::/64');
    const testIP = net.locator('[name=testIP]');
    await testIP.fill('2001:db8::1');
    await testIP.press('Enter');
    await net.getByRole('status').filter({ hasText: 'This IP would be allowed.' }).waitFor();
    await testIP.fill('203.0.113.1');
    await net.getByRole('button', { name: 'Test', exact: true }).click();
    await net.getByRole('status').filter({ hasText: 'This IP would be blocked.' }).waitFor();
    assert.deepEqual((await (await api(1, '/security')).json()).network, global.network, 'tester persisted the draft');

    const proxyPreview = await contexts[1].request.put(base + '/api/security/network', {
        data: { allowedNetworks: [global.clientIP], trustedProxies: [global.clientIP] },
        headers: { 'X-Tuxee-CSRF': csrf[1], 'X-Forwarded-For': '198.51.100.10' },
    });
    assert.deepEqual(await proxyPreview.json(), { saved: false }, 'save must resolve the current request using draft proxy settings');

    const save = net.getByRole('button', { name: 'Save', exact: true });
    const warning = adminPage.locator('dialog[open]').filter({ hasText: 'These settings would disconnect you.' });
    await save.click();
    await warning.getByText('These settings would disconnect you. Save anyway?').waitFor();
    await warning.getByRole('button', { name: 'Cancel', exact: true }).click();
    await warning.waitFor({ state: 'hidden' });
    assert.deepEqual((await (await api(1, '/security')).json()).network, global.network, 'cancel persisted the draft');
    await save.click();
    await warning.getByRole('button', { name: 'Save', exact: true }).click();
    await net.waitFor({ state: 'hidden' });
    assert.equal((await contexts[0].request.get(base)).status(), 403);
    assert.equal((await contexts[0].request.get(base + '/health')).status(), 200);
    assert.equal((await contexts[0].request.get(base, { headers: { 'X-Forwarded-For': '198.51.100.10' } })).status(), 403, 'untrusted forwarding header bypassed filter');
    run(executable, ['security', 'network', '--clear']);
    assert.equal((await contexts[0].request.get(base)).status(), 200);
    assert.equal((await (await contexts[0].request.get(base + '/api/connection')).json()).authenticated, false, 'network update revokes excluded sessions');
    const peerIP = global.clientIP;
    run(executable, ['security', 'network', '--allow', '198.51.100.10', '--trusted-proxies', peerIP]);
    assert.equal((await contexts[0].request.get(base, { headers: { 'X-Forwarded-For': '198.51.100.10' } })).status(), 200);
    assert.equal((await contexts[0].request.get(base, { headers: { 'X-Forwarded-For': '198.51.100.10, 203.0.113.1' } })).status(), 403, 'spoofed leftmost proxy address accepted');
    run(executable, ['security', 'network', '--clear']);
    const rtl = await browser.newContext({ viewport: { width: 320, height: 740 } });
    const rtlLogin = await rtl.request.post(base + '/api/login', { data: { username: users[1].name, password: users[1].password, language: 'ar' }, headers: { 'X-Tuxee-Client': 'web' } });
    assert.equal(rtlLogin.status(), 200);
    const rtlPage = await appPage(rtl); await rtlPage.goto(base); await rtlPage.locator('.topbar').waitFor();
    await rtlPage.locator('.brand-button').click(); await rtlPage.locator('.start-menu [data-action=ShieldCheck]').click();
    const rtlDialog = rtlPage.locator('dialog[open]');
    await rtlDialog.locator('[name=password]').fill(users[1].password);
    await rtlDialog.locator('button[type=submit]').click();
    await rtlDialog.locator('[data-tab=global]').click();
    await rtlDialog.locator('.security-network-button').click();
    const rtlNetwork = rtlPage.locator('dialog[open]:has(.update-command)'); await rtlNetwork.waitFor();
    assert.equal(await rtlPage.locator('html').getAttribute('dir'), 'rtl');
    assert.equal(await rtlNetwork.locator('.update-command').getAttribute('dir'), 'ltr');
    assert.ok((await rtlNetwork.locator('.update-command').textContent()).includes('security network --clear --state'));
    await rtlNetwork.screenshot({ path: 'test-results/security/global-ar-320.png' });
    const rtlCSRF = (await rtlLogin.json()).csrf;
    const rtlAPI = (path, method, data) => rtl.request.fetch(base + '/api/security' + path, {
        method, data, headers: { 'X-Tuxee-CSRF': rtlCSRF },
    });
    const policy = { allowedNetworks: [], trustedProxies: [] };
    const savePolicy = async () => rtlAPI('/network', 'PUT', policy);
    for (let i = 0; i < 2; i++) assert.deepEqual(await (await savePolicy()).json(), { saved: true });
    const setup = await (await rtlAPI('/setup', 'POST', {})).json();
    const usedCode = totp(setup.secret, Date.now() / 1000 - 30);
    const enrolled = await rtlAPI('/enable', 'POST', { code: usedCode });
    assert.equal(enrolled.status(), 200);
    const backup = (await enrolled.json()).recoveryCodes[0];
    assert.equal((await savePolicy()).status(), 403);
    assert.equal((await rtlAPI('/unlock', 'POST', { password: 'wrong' })).status(), 401);
    const unlock = await (await rtlAPI('/unlock', 'POST', { password: users[1].password })).json();
    assert.deepEqual(Object.keys(unlock), ['challenge']);
    assert.equal((await rtlAPI('', 'GET')).status(), 403);
    for (const code of [usedCode, backup])
        assert.equal((await rtlAPI('/unlock', 'POST', { challenge: unlock.challenge, code })).status(), 401);
    assert.equal((await rtlAPI('/unlock', 'POST', { challenge: unlock.challenge, code: totp(setup.secret) })).status(), 200);
    assert.deepEqual(await (await savePolicy()).json(), { saved: true });
    assert.equal((await rtlAPI('/unlock', 'POST', { challenge: unlock.challenge, code: totp(setup.secret) })).status(), 401);
    assert.equal((await rtlAPI('/disable', 'POST', {})).status(), 200);
    assert.equal((await rtlAPI('', 'GET')).status(), 403);
    await rtl.close();
    assert.deepEqual(errors, []);
    console.log('Security: real PAM, authenticator and recovery-code login, enrollment, single-use recovery, permission gating, CLI unlock, network lockout/recovery, trusted proxies and mobile layouts passed' + (container ? ' in Docker.' : '.'));
} finally {
    if (service || container) { try { run(executable, ['security', 'network', '--clear']); } catch {} }
    await browser?.close();
    if (service) { service.kill('SIGTERM'); await stopped; }
    for (const user of users.reverse()) {
        run('userdel', [...(user.uid === 0 ? ['--force'] : []), user.name]);
        if (container) run('rm', ['-rf', user.home]);
    }
    await rm(directory, { recursive: true, force: true });
}
