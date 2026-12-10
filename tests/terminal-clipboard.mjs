import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { chromium } from 'playwright';
import { appPage } from './app-page.mjs';

const base = process.env.TUXEE_TEST_URL;
const username = process.env.TUXEE_TEST_USER, password = process.env.TUXEE_TEST_PASSWORD;
assert.ok(base && username && password, 'Supply a disposable server URL and a dedicated test login');
const browser = await chromium.launch({ executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
try {
    const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
    const headers = { 'X-Tuxee-Client': 'web' };
    const login = await context.request.post(base + '/api/login', { headers, data: { username, password } });
    assert.equal(login.status(), 200);
    const { user, settings, csrf } = await (await context.request.get(base + '/api/me')).json();
    assert.equal(user.name, username);
    headers['X-Tuxee-CSRF'] = csrf;
    const api = (path, method, data) => context.request.fetch(base + '/api' + path, { method, headers, data });
    const created = await api('/terminals', 'POST', { columns: 80, rows: 24 });
    assert.equal(created.status(), 201, await created.text());
    const { id } = await created.json();
    const page = await appPage(context);
    try {
        const workspace = randomBytes(8).toString('hex');
        const panel = { id: 'shell', kind: 'terminal', terminal: id, path: user.home, x: 0, y: 0, w: 4, h: 2 };
        assert.equal((await api('/settings', 'PUT', {
            ...settings, current: workspace, workspaces: [{ id: workspace, name: 'Clipboard test', columns: 4, rows: 2, active: panel.id, panels: [panel] }]
        })).status(), 200);
        await page.goto(base);
        const view = page.locator('[data-panel=shell]');
        await view.locator('.terminal-view[data-state=connected]').waitFor();
        const output = text => page.waitForFunction(text => document.querySelector('.xterm-rows')?.textContent.includes(text), text);
        await output('❯');
        const command = async cmd => {
            await view.locator('.xterm-helper-textarea').focus();
            await page.keyboard.insertText(cmd);
            await page.keyboard.press('Enter');
        };
        const read = () => page.evaluate(() => navigator.clipboard.readText());
        const expectClipboard = async text => {
            for (let attempt = 0; attempt < 30 && await read() !== text; attempt++) await page.waitForTimeout(100);
            assert.equal(await read(), text);
        };
        const encode = text => Buffer.from(text).toString('base64');
        const osc = (data, target = 'c') => `printf '\\033]52;${target};%s\\007' '${data}'`;
        const marker = name => `printf '%s_%s\\n' '${name}' 'DONE'`;
        const offer = view.getByRole('button', { name: 'Copy to device', exact: true });

        const text = 'TUI clipboard café 日本語 🦊';
        await command(`printf '\\033]52;;'; sleep .15; printf '%s' '${encode(text)}'; sleep .15; printf '\\033\\\\'`);
        await expectClipboard(text);

        const replacement = encode('should be ignored');
        await command([
            osc('?'), osc(''), osc(replacement, 'p'), osc('%%%'), osc('/w=='),
            "printf '\\033]52;c;'; head -c 349528 /dev/zero | tr '\\000' A; printf '\\007'",
            marker('INVALID')
        ].join('; '));
        await output('INVALID_DONE');
        assert.equal(await read(), text);
        assert.equal(await offer.count(), 0);

        await command(`sleep .5; ${osc(replacement)}; ${marker('OUTSIDE')}`);
        await page.locator('.brand-button').focus();
        await output('OUTSIDE_DONE');
        assert.equal(await read(), text);
        assert.equal(await offer.count(), 0);

        await page.evaluate(() => {
            navigator.clipboard.writeText = () => Promise.reject(new DOMException('Denied', 'NotAllowedError'));
        });
        await command(osc(encode('Copy button café')));
        await offer.click();
        assert.equal(await read(), 'Copy button café');
        await offer.waitFor({ state: 'detached' });
        await command(osc(encode('Gone on blur')));
        await offer.waitFor();
        await page.locator('.brand-button').focus();
        await offer.waitFor({ state: 'detached' });
        assert.equal(await read(), 'Copy button café');
        console.log('PASS real PTY OSC 52 writes, chunked Unicode, invalid/query/primary/oversize rejection, focus and Copy to device');

        if (process.env.TUXEE_TEST_X11 === '1') {
            await command("printf '%s' 'Native shell copy café' | xclip -selection clipboard");
            await offer.click();
            await expectClipboard('Native shell copy café');
            await command("sleep .5; printf '%s' 'background X11' | xclip -selection clipboard; " + marker('NATIVE'));
            await page.locator('.brand-button').focus();
            await output('NATIVE_DONE');
            assert.equal(await read(), 'Native shell copy café');
            await view.locator('.xterm-helper-textarea').focus();
            await command("printf '%s' 'primary X11' | xclip -selection primary; " + marker('PRIMARY'));
            await output('PRIMARY_DONE');
            assert.equal(await offer.count(), 0);
            assert.equal(await read(), 'Native shell copy café');
            console.log('PASS windowless X11 clipboard fallback, background isolation and PRIMARY exclusion');
        }
    } finally {
        await page.close();
        assert.ok((await api('/settings', 'PUT', settings)).ok());
        assert.ok((await api('/terminals/' + id, 'DELETE')).ok());
    }
} finally {
    await browser.close();
}
