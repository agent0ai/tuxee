import { appPage } from './app-page.mjs';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { chmod, chown, copyFile, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';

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
const home = await mkdtemp('/tmp/tuxee-directory-user-'), user = `tuxee-dir-${process.pid}`;
run('useradd', ['-M', '-d', home, '-s', '/bin/bash', '-c', 'Tuxee prototype test', user]);
const fields = run('getent', ['passwd', user]).split(':');
assert.equal(fields[4], 'Tuxee prototype test');
const uid = Number(fields[2]), gid = Number(fields[3]);
await chown(home, uid, gid);
const globalPath = home + '/global folder', workspacePath = home + '/workspace folder', otherPath = home + '/other';
const folderNames = [['My best project', 'My best'], ['Alpha--Beta__release - ', 'Alpha--Beta'], ['abcdefghijklmnop', 'abcdefghijkl']];
for (const path of [globalPath, workspacePath, otherPath, ...folderNames.map(([name]) => home + '/' + name)]) {
    await mkdir(path); await chown(path, uid, gid);
}
await writeFile(home + '/file.txt', 'directory fixture\n'); await chown(home + '/file.txt', uid, gid);
const password = randomBytes(24).toString('base64url');
run('chpasswd', [], `${user}:${password}\n`);
const state = await mkdtemp('/tmp/tuxee-directory-server-');
await chmod(state, 0o755); await copyFile('./bin/tuxee', state + '/tuxee'); await chmod(state + '/tuxee', 0o755);
const server = spawn(state + '/tuxee', ['serve', '--http', '--bind', '127.0.0.1:0', '--state', state + '/state'], { stdio: ['ignore', 'pipe', 'pipe'] });
const stopped = new Promise(resolve => server.once('exit', resolve));
let browser, page;
try {
    const base = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Error('server startup timed out')), 10000);
        server.stdout.on('data', data => { const match = String(data).match(/listening at (http:\/\/\S+)/); if (match) { clearTimeout(timer); resolve(match[1]); } });
        server.once('exit', () => { clearTimeout(timer); reject(Error('server exited')); });
    });
    browser = await chromium.launch({ executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const login = await context.request.post(base + '/api/login', { data: { username: user, password }, headers: { 'X-Tuxee-Client': 'web' } });
    assert.equal(login.status(), 200);
    const csrf = (await login.json()).csrf;
    const api = (path, method = 'GET', data) => context.request.fetch(base + '/api' + path, { method, data, headers: { 'X-Tuxee-CSRF': csrf, 'X-Tuxee-Client': 'web' } });
    const saved = async () => (await (await api('/me')).json()).settings;
    const info = async id => (await api(`/terminals/${id}`)).json();
    const cwd = async id => run('runuser', ['-u', user, '--', 'readlink', `/proc/${(await info(id)).pid}/cwd`]);
    page = await appPage(context); page.setDefaultTimeout(10000);
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    const button = (name, scope = page) => scope.getByRole('button', { name, exact: true });
    const menuitem = name => page.getByRole('menuitem', { name, exact: true });
    const dialog = name => page.getByRole('dialog', { name, exact: true });
    const openSettings = async () => { await button('Tuxee menu').click(); await menuitem('Settings').click(); await dialog('Settings').waitFor(); };
    const saveSettings = async (path, status = 200) => {
        await dialog('Settings').getByLabel('Default directory', { exact: true }).fill(path);
        const response = page.waitForResponse(r => r.url() === base + '/api/settings' && r.request().method() === 'PUT' && r.request().postDataJSON().defaultDirectory === path);
        await button('Save', dialog('Settings')).click(); assert.equal((await response).status(), status);
        if (status === 200) await dialog('Settings').waitFor({ state: 'hidden' });
    };
    const openDirectory = async id => {
        const menu = page.locator(`.workspace-tab-item[data-workspace="${id}"] .workspace-menu`);
        if (!await menu.isVisible()) await button('More desktops').click();
        await menu.click();
        await menuitem('Default directory').click(); await dialog('Default directory').waitFor();
    };
    const setDirectory = async (id, path) => {
        await openDirectory(id); await dialog('Default directory').getByLabel('Directory', { exact: true }).fill(path);
        await button('Save', dialog('Default directory')).click(); await dialog('Default directory').waitFor({ state: 'hidden' });
    };
    const override = async id => (await saved()).workspaces.find(ws => ws.id === id).defaultDirectory;
    await page.goto(base); await page.locator('.terminal-view[data-state=connected]').waitFor();
    await waitFor(async () => (await saved()).workspaces[0]?.panels.some(panel => panel.terminal), 'initial terminal saved');
    const initial = (await saved()).workspaces[0], wsID = initial.id;
    assert.deepEqual(initial.panels.map(({ path }) => path), [home, '/', home]);
    const terminalPanel = initial.panels.find(p => p.kind === 'terminal'), filePanel = initial.panels.find(p => p.kind === 'files');
    const terminal = page.locator(`[data-panel="${terminalPanel.id}"] .terminal-view`);
    const file = page.locator(`[data-panel="${filePanel.id}"]`), list = file.locator('.file-list');
    const row = name => file.locator(`.file-entry[data-path="${home}/${name}"]`);
    const filePath = () => file.getByRole('textbox', { name: 'File or directory path', exact: true });
    const navigate = async path => {
        await filePath().fill(path); await filePath().press('Enter');
        await waitFor(async () => await filePath().getAttribute('title') === path && await file.locator('.file-list.loading').count() === 0, 'file navigation');
    };
    const original = await info(terminalPanel.terminal);
    assert.equal(original.name, 'Terminal 1');
    assert.equal(await cwd(original.id), home);

    const createDesktop = page.locator('.menu-actions [data-action=create-desktop]');
    await row('file.txt').click({ button: 'right' });
    await menuitem('Properties').waitFor();
    assert.equal(await createDesktop.count(), 0);
    await page.keyboard.press('Escape');
    for (const [folder, name] of folderNames) {
        const path = home + '/' + folder;
        await row(folder).click({ button: 'right' });
        assert.equal(await createDesktop.textContent(), 'Create desktop');
        await createDesktop.click();
        await waitFor(async () => {
            const state = await saved(), ws = state.workspaces.find(ws => ws.id === state.current);
            return ws.defaultDirectory === path && ws.panels.some(panel => panel.terminal);
        }, 'folder desktop and terminal saved');
        const state = await saved(), ws = state.workspaces.find(ws => ws.id === state.current);
        assert.equal(ws.name, name);
        const firstFile = ws.panels.find(panel => panel.kind === 'files');
        assert.equal(await page.locator(`[data-panel="${firstFile.id}"] .path-input`).inputValue(), path);
        const terminal = ws.panels.find(panel => panel.kind === 'terminal');
        const workingDirectory = await api(`/terminals/${terminal.terminal}/cwd`);
        assert.equal(workingDirectory.status(), 200);
        assert.equal((await workingDirectory.json()).path, path);
        await page.locator(`.workspace-tab-item[data-workspace="${wsID}"] .workspace-tab`).click();
        await file.waitFor();
    }
    await waitFor(async () => (await saved()).current === wsID, 'original desktop active');
    await page.goto('about:blank');
    for (const workspace of (await saved()).workspaces.filter(ws => ws.id !== wsID))
        for (const panel of workspace.panels.filter(panel => panel.terminal)) await api(`/terminals/${panel.terminal}`, 'DELETE');
    assert.equal((await api('/settings', 'PUT', { ...(await saved()), current: wsID, workspaces: [initial] })).status(), 200);
    await page.goto(base);
    await terminal.locator('.xterm').waitFor();
    console.log('PASS folder context menu names and activates desktops with a saved default and real terminal working directory');

    await openSettings(); assert.equal(await dialog('Settings').getByLabel('Default directory', { exact: true }).inputValue(), '~');
    await saveSettings('relative', 400); assert.equal((await saved()).defaultDirectory, undefined);
    await saveSettings('~/global folder'); assert.equal((await saved()).defaultDirectory, '~/global folder');
    assert.equal(await filePath().inputValue(), home); assert.equal((await info(original.id)).pid, original.pid);
    await openSettings(); await dialog('Settings').getByLabel('Default directory', { exact: true }).fill('~/other');
    await button('Close dialog', dialog('Settings')).click(); assert.equal((await saved()).defaultDirectory, '~/global folder');
    const defaultResponse = await api('/terminals', 'POST', { columns: 80, rows: 24 });
    assert.equal(defaultResponse.status(), 201); const defaultTerminal = await defaultResponse.json();
    assert.equal(defaultTerminal.name, 'Terminal 2');
    assert.equal(await cwd(defaultTerminal.id), globalPath); await api(`/terminals/${defaultTerminal.id}`, 'DELETE');
    await openDirectory(wsID); assert.equal(await dialog('Default directory').getByLabel('Directory', { exact: true }).inputValue(), '~/global folder');
    await button('Save', dialog('Default directory')).click(); await dialog('Default directory').waitFor({ state: 'hidden' });
    assert.equal(await override(wsID), undefined);
    await row('workspace folder').click({ button: 'right' }); await menuitem('Desktop default').click();
    await waitFor(async () => await override(wsID) === workspacePath, 'folder menu default');
    assert.equal(await filePath().inputValue(), home); assert.equal(await cwd(original.id), home);
    await button('Home directory', file).click(); await waitFor(async () => await filePath().inputValue() === workspacePath, 'workspace Home');
    await button('Add terminal').click();
    await waitFor(async () => (await saved()).workspaces[0].panels.filter(p => p.terminal).length === 2, 'new terminal');
    const added = (await saved()).workspaces[0].panels.find(p => p.terminal && p.terminal !== original.id);
    assert.equal(await cwd(added.terminal), workspacePath);
    await button('Add file browser').click();
    await waitFor(async () => (await saved()).workspaces[0].panels.length === 5, 'new file browser');
    assert.equal((await saved()).workspaces[0].panels.at(-1).path, workspacePath);
    await button('Reset terminal', terminal).click(); await button('Kill and reset', dialog('Reset terminal?')).click();
    await waitFor(async () => await terminal.getAttribute('data-state') === 'connected' && await terminal.getAttribute('data-terminal') !== original.id, 'reset terminal');
    let replacement = await terminal.getAttribute('data-terminal'); assert.equal(await cwd(replacement), workspacePath);
    assert.equal((await api(`/terminals/${original.id}`)).status(), 404);
    assert.equal(await cwd(added.terminal), workspacePath);
    await setDirectory(wsID, '~/other');
    await api(`/terminals/${replacement}`, 'DELETE'); await button('Restart terminal', terminal).click();
    await waitFor(async () => await terminal.getAttribute('data-state') === 'connected' && await terminal.getAttribute('data-terminal') !== replacement, 'lost-session restart');
    replacement = await terminal.getAttribute('data-terminal'); assert.equal(await cwd(replacement), otherPath);
    const reconnectPID = (await info(replacement)).pid;
    await button('Reconnect terminal', terminal).click(); await terminal.locator('.xterm').waitFor();
    assert.equal((await info(replacement)).pid, reconnectPID);
    console.log('PASS per-user default, inheritance, real shell cwd, reset/recovery and retained sessions');

    await navigate(home);
    await row('file.txt').click({ button: 'right' }); assert.equal(await menuitem('Desktop default').count(), 0); await page.keyboard.press('Escape');
    await row('global folder').click(); await row('workspace folder').click({ modifiers: ['Control'] });
    await button('File actions', file).click(); assert.equal(await menuitem('Desktop default').count(), 0); await page.keyboard.press('Escape');
    await button('Properties', file).click(); assert.equal(await button('Desktop default', dialog('Properties')).count(), 0); await button('Close dialog', dialog('Properties')).click();
    await row('global folder').click(); await button('File actions', file).click(); await menuitem('Desktop default').click();
    await waitFor(async () => await override(wsID) === undefined, 'global-equivalent folder removes override');
    await row('workspace folder').click(); await button('Properties', file).click();
    await button('Desktop default', dialog('Properties')).click(); await waitFor(async () => await override(wsID) === workspacePath, 'properties shortcut');
    const properties = dialog('Properties');
    await properties.getByRole('tab', { name: 'General', exact: true }).focus();
    await page.keyboard.press('ArrowRight');
    const owner = properties.getByRole('textbox', { name: 'Owner', exact: true });
    assert.equal(await owner.inputValue(), user);
    assert.equal(await properties.getByRole('textbox', { name: 'Group', exact: true }).inputValue(), run('id', ['-gn', user]));
    const apply = button('Apply', properties);
    assert.ok(await apply.isDisabled());
    const check = name => properties.getByRole('checkbox', { name, exact: true });
    await check('Group Read').check(); await check('Group Execute').check();
    await check('Others Read').uncheck(); await check('Others Execute').uncheck();
    await owner.fill('root'); await apply.click();
    await properties.getByRole('alert').waitFor();
    assert.equal((await stat(workspacePath)).uid, uid);
    assert.equal((await stat(workspacePath)).mode & 0o777, 0o755, 'a denied ownership edit must not change permissions');
    await owner.fill(user); await apply.click(); await properties.waitFor({ state: 'hidden' });
    assert.equal((await stat(workspacePath)).mode & 0o777, 0o750);
    await row('file.txt').waitFor(); await row('file.txt').click();
    await list.click({ button: 'right', position: { x: 20, y: (await list.boundingBox()).height - 8 } });
    await menuitem('Desktop default').click(); await waitFor(async () => await override(wsID) === home, 'background menu targets current folder');
    await button('File actions', file).click(); await menuitem('Properties').click();
    await button('Desktop default', dialog('Properties')).click(); assert.equal(await override(wsID), home);
    await button('Close dialog', dialog('Properties')).click();
    await setDirectory(wsID, globalPath + '/'); assert.equal(await override(wsID), undefined);
    await button('Home directory', file).click(); await waitFor(async () => await filePath().inputValue() === globalPath, 'global Home');
    await navigate(otherPath);
    if (await button('Open terminal here', file).isVisible()) await button('Open terminal here', file).click();
    else { await button('File actions', file).click(); await menuitem('Open terminal here').click(); }
    await waitFor(async () => (await saved()).workspaces[0].panels.filter(p => p.terminal).length === 3, 'explicit terminal');
    const explicit = (await saved()).workspaces[0].panels.at(-1); assert.equal(await cwd(explicit.terminal), otherPath);
    console.log('PASS single-folder shortcuts, background/Properties targeting, Apply permissions and explicit terminal directory');

    await button('New desktop').click();
    await waitFor(async () => (await saved()).workspaces[1]?.panels.some(panel => panel.terminal), 'new workspace terminal saved');
    const second = (await saved()).workspaces[1], secondID = second.id;
    assert.deepEqual(second.panels.map(({ path }) => path), [globalPath, '/', globalPath]);
    assert.equal(await cwd(second.panels.find(panel => panel.kind === 'terminal').terminal), globalPath);
    await setDirectory(secondID, '~/other');
    await openSettings(); await saveSettings('~');
    await page.reload(); await page.locator('.terminal-view[data-state=connected]').waitFor();
    assert.equal((await saved()).defaultDirectory, '~'); assert.equal(await override(secondID), '~/other'); assert.equal(await override(wsID), undefined);
    await button('Home directory', page.locator('.file-view:visible').first()).click();
    await waitFor(async () => await page.getByRole('textbox', { name: 'File or directory path', exact: true }).first().inputValue() === otherPath, 'override after reload/global change');
    await page.locator(`.workspace-tab-item[data-workspace="${wsID}"] .workspace-tab`).click();
    await button('Home directory', file).click(); await waitFor(async () => await filePath().inputValue() === home, 'inherited global after reload');
    await page.locator(`.workspace-tab-item[data-workspace="${secondID}"] .workspace-tab`).click();
    await page.locator(`.workspace-tab-item[data-workspace="${wsID}"] .workspace-tab`).click();
    const movedDOM = await file.elementHandle();
    await file.locator('.panel-header').click({ button: 'right' });
    await menuitem('Move to desktop').click(); await menuitem('Desktop 2').click();
    await waitFor(async () => (await saved()).workspaces.find(ws => ws.id === secondID).panels.some(p => p.id === filePanel.id), 'component move');
    await page.locator(`.workspace-tab-item[data-workspace="${secondID}"] .workspace-tab`).click();
    assert.ok(await movedDOM.evaluate(node => node.isConnected)); assert.equal(await filePath().inputValue(), home);
    await button('Home directory', file).click(); await waitFor(async () => await filePath().inputValue() === otherPath, 'moved Home uses destination workspace');
    await navigate(workspacePath); await button('File actions', file).click(); await menuitem('Desktop default').click();
    await waitFor(async () => await override(secondID) === workspacePath, 'moved shortcut updates destination workspace');
    assert.equal(await override(wsID), undefined); await setDirectory(secondID, '~/other');
    await navigate(home + '/file.txt');
    await file.locator('.cm-content').fill('source-only unsaved draft');
    const sourceTerminal = (await saved()).workspaces.find(ws => ws.id === secondID).panels.find(p => p.terminal);
    const sourcePID = (await info(sourceTerminal.terminal)).pid;
    const clone = async (sourceID, expectedName, contextMenu = false) => {
        const activeID = await page.locator('.board:not([inert])').getAttribute('data-workspace');
        await waitFor(async () => {
            const state = await saved(), { width, height } = page.viewportSize();
            return state.current === activeID && state.workspaces.find(ws => ws.id === activeID).columns === (width >= height ? 4 : 2);
        }, 'workspace switch and orientation saved before cloning');
        const before = await saved(), source = before.workspaces.find(ws => ws.id === sourceID);
        const tab = page.locator(`.workspace-tab-item[data-workspace="${sourceID}"]`);
        if (!await tab.isVisible()) await button('More desktops').click();
        if (contextMenu) await tab.locator('.workspace-tab').click({ button: 'right' });
        else await tab.locator('.workspace-menu').click();
        assert.equal(await page.locator('.board:not([inert])').getAttribute('data-workspace'), activeID, 'opening an inactive menu never activates it');
        await menuitem('Clone').click();
        await waitFor(async () => {
            const next = await saved(), copy = next.workspaces.at(-1);
            return next.workspaces.length === before.workspaces.length + 1 && next.current === copy.id && copy.panels.every(p => p.kind !== 'terminal' || p.terminal);
        }, 'clone created, activated and persisted');
        const next = await saved(), copy = next.workspaces.at(-1);
        assert.equal(copy.name, expectedName); assert.equal(copy.defaultDirectory, source.defaultDirectory);
        const copiedTab = page.locator(`.workspace-tab-item[data-workspace="${copy.id}"] .workspace-tab`), overflow = !await copiedTab.isVisible();
        if (overflow) await button('More desktops').click();
        assert.equal(await copiedTab.textContent(), expectedName);
        if (overflow) await page.keyboard.press('Escape');
        const oldIDs = new Set([source.id, ...source.panels.map(p => p.id)]);
        assert.ok([copy.id, ...copy.panels.map(p => p.id)].every(id => !oldIDs.has(id)));
        assert.equal(copy.active, copy.panels[source.panels.findIndex(p => p.id === source.active)].id);
        for (const [i, panel] of copy.panels.entries()) {
            const old = source.panels[i];
            assert.equal(panel.kind, old.kind);
            assert.deepEqual([panel.x, panel.y, panel.w, panel.h], copy.columns === source.columns ? [old.x, old.y, old.w, old.h] : [old.y, old.x, old.h, old.w]);
            if (panel.kind === 'files') assert.equal(panel.path, old.path);
            else {
                assert.notEqual(panel.terminal, old.terminal); assert.notEqual((await info(panel.terminal)).pid, (await info(old.terminal)).pid);
                assert.notEqual((await info(panel.terminal)).name, (await info(old.terminal)).name, 'cloned desktops get fresh terminal numbers');
                assert.equal(await cwd(panel.terminal), otherPath);
            }
        }
        assert.equal(await page.locator('.cm-editor').count(), 0, 'clones open folders without editor drafts');
        assert.equal((await info(sourceTerminal.terminal)).pid, sourcePID);
        assert.deepEqual(next.workspaces.find(ws => ws.id === sourceID), source, 'cloning preserves the source');
        return copy;
    };
    const firstClone = await clone(secondID, 'Desktop 3', true);
    await page.reload(); await page.locator('.terminal-view[data-state=connected]').waitFor();
    assert.equal((await saved()).current, firstClone.id);
    assert.deepEqual((await saved()).workspaces.at(-1), firstClone);
    assert.equal(await page.locator('.cm-editor').count(), 0);
    await page.locator(`.workspace-tab-item[data-workspace="${secondID}"] .workspace-tab`).click();
    await file.locator('.cm-content').waitFor();
    assert.equal(await file.locator('.cm-content').textContent(), 'source-only unsaved draft');
    await page.locator(`.workspace-tab-item[data-workspace="${firstClone.id}"] .workspace-tab`).click();
    await page.setViewportSize({ width: 320, height: 1000 }); await page.waitForTimeout(250);
    const mobileClone = await clone(secondID, 'Desktop 4');
    await mkdir('test-results', { recursive: true });
    await button('More desktops').click();
    await page.locator(`.workspace-tab-item[data-workspace="${mobileClone.id}"] .workspace-menu`).click();
    const cloneBox = await menuitem('Clone').boundingBox();
    assert.ok(cloneBox.x >= 0 && cloneBox.x + cloneBox.width <= 320, 'Clone fits the compact menu');
    await page.screenshot({ path: 'test-results/desktop-clone-mobile.png' });
    await page.keyboard.press('Escape'); await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 1440, height: 1000 }); await page.waitForTimeout(250);
    const rename = async name => {
        const tab = page.locator(`.workspace-tab-item[data-workspace="${secondID}"]`);
        if (!await tab.isVisible()) await button('More desktops').click();
        await tab.locator('.workspace-menu').click(); await menuitem('Rename').click();
        await dialog('Rename desktop').getByLabel('Name', { exact: true }).fill(name);
        await button('Continue', dialog('Rename desktop')).click();
        await waitFor(async () => (await saved()).workspaces.find(ws => ws.id === secondID).name === name, 'renamed source persisted');
    };
    await rename('Project');
    await clone(secondID, 'Project 2');
    await clone(secondID, 'Project 3');
    const longName = 'ž'.repeat(30);
    await rename(longName);
    const longClone = await clone(secondID, longName);
    await page.reload(); await page.locator('.terminal-view[data-state=connected]').waitFor();
    assert.equal((await saved()).workspaces.find(ws => ws.id === longClone.id).name, longName);
    await clone(mobileClone.id, 'Desktop 5');
    let nextNumber = 6;
    while ((await saved()).workspaces.length < 13) await clone((await saved()).current, `Desktop ${nextNumber++}`);
    assert.equal((await saved()).workspaces.length, 13);
    await button('More desktops').click();
    await page.locator(`.workspace-tab-item[data-workspace="${secondID}"] .workspace-tab`).click();
    await file.locator('.cm-content').waitFor();
    assert.equal(await file.locator('.cm-content').textContent(), 'source-only unsaved draft');
    await button('Back to files', file).click(); await button('Discard').click();
    console.log('PASS active/inactive/mobile desktop cloning beyond twelve desktops, fresh terminals, parent folders, draft isolation and reload');
    for (const theme of ['dark', 'light']) {
        if ((await saved()).theme !== theme) {
            await page.locator('.visuals-toggle').click();
            await page.locator('[data-visual=sunlight]').click();
            await page.keyboard.press('Escape');
        }
        for (const width of [1440, 390, 320]) {
            await page.setViewportSize({ width, height: 1000 });
            await page.waitForTimeout(250);
            await openDirectory(secondID);
            const box = await dialog('Default directory').boundingBox(); assert.ok(box.x >= 0 && box.x + box.width <= width);
            await mkdir('test-results', { recursive: true });
            await page.screenshot({ path: `test-results/default-directory-${theme}-${width}.png` });
            await button('Cancel', dialog('Default directory')).click();
            await button('Properties', page.locator('.file-view:visible').first()).click();
            const permissionsTab = dialog('Properties').getByRole('tab', { name: 'Permissions', exact: true });
            await permissionsTab.click();
            assert.equal(await permissionsTab.getAttribute('aria-selected'), 'true');
            const grid = await dialog('Properties').getByRole('table').boundingBox(), buttonBox = await button('Apply', dialog('Properties')).boundingBox();
            assert.ok(grid.x >= 0 && grid.x + grid.width <= width && buttonBox.x + buttonBox.width <= width, 'permission grid and Apply fit the viewport');
            assert.ok(grid.y + grid.height < buttonBox.y, 'Apply stays in the footer');
            await page.screenshot({ path: `test-results/default-directory-properties-${theme}-${width}.png`, animations: 'disabled' });
            await button('Close dialog', dialog('Properties')).click();
        }
    }
    assert.deepEqual(errors, []);
    console.log('PASS persistence, global changes, workspace isolation and desktop/mobile dialogs in both themes');
} catch (error) {
    if (page && !page.isClosed()) await page.screenshot({ path: 'test-results/default-directory-failure.png', timeout: 5000 }).catch(() => {});
    throw error;
} finally {
    await browser?.close(); server.kill('SIGTERM'); await stopped;
    spawnSync('pkill', ['-KILL', '-u', user]);
    run('userdel', [user]); await rm(home, { recursive: true, force: true }); await rm(state, { recursive: true, force: true });
}
