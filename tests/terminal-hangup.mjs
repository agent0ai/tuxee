import { appPage } from './app-page.mjs';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';

// Terminal lifetime in a disposable Docker preview, driven through the real UI.
// Detaching (logout, Tuxee restart) keeps every process; closing a terminal
// behaves like a dropped SSH session. Commands are typed at an interactive bash
// prompt. Screenshots of every step go to test-results/terminal-hangup/.
const container = process.env.TUXEE_TEST_CONTAINER, base = process.env.TUXEE_TEST_URL;
assert.ok(container && base, 'Use a disposable Docker preview and its forwarded URL');
const output = 'test-results/terminal-hangup';
await mkdir(output, { recursive: true });
const name = 'tuxee-hangup-' + randomBytes(4).toString('hex'), password = randomBytes(18).toString('hex');
const home = `/home/${name}`;
const exec = (args, input) => spawnSync('docker', ['exec', '-i', container, ...args], { input, encoding: 'utf8' });
function docker(args, input) {
    const result = exec(args, input);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
}
const has = command => exec(['sh', '-c', `command -v ${command}`]).status === 0;
const tmux = has('tmux'), chromiumApp = has('chromium');
const alive = pid => exec(['sh', '-c', `test -d /proc/${pid} && ! grep -q '^State:.*Z' /proc/${pid}/status`]).status === 0;
const parent = pid => Number(docker(['ps', '-o', 'ppid=', '-p', String(pid)]));
const userPids = pattern => exec(['pgrep', '-u', name, '-f', pattern]).stdout.trim().split('\n').filter(Boolean).map(Number);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, message, timeout = 10000) {
    for (const end = Date.now() + timeout; ; await sleep(100)) {
        if (await check()) return;
        if (Date.now() > end) throw Error(`timed out: ${message}`);
    }
}
async function pid(file) {
    await until(() => exec(['test', '-s', `${home}/${file}`]).status === 0, file);
    return Number(docker(['cat', `${home}/${file}`]));
}
const browser = await chromium.launch({ executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
let created = false, page, step = 0;
const shot = async label => page.screenshot({ path: `${output}/${String(++step).padStart(2, '0')}-${label}.png` });
try {
    docker(['useradd', '-m', '-s', '/bin/bash', '-c', 'Tuxee prototype test', name]);
    created = true;
    docker(['chpasswd'], `${name}:${password}\n`);
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    page = await appPage(context);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const signIn = async () => {
        await page.goto(base);
        await page.locator('[name=username]').fill(name);
        await page.locator('[name=password]').fill(password);
        await page.getByRole('button', { name: 'Sign in', exact: true }).click();
        await page.locator('.workspace-tabs').waitFor();
    };
    const menu = async item => {
        await page.getByRole('button', { name: 'Tuxee menu', exact: true }).click();
        await page.getByRole('menuitem', { name: item, exact: true }).click();
    };
    const terminals = () => page.locator('.panel').filter({ has: page.locator('.terminal-host') });
    const prompt = async panel => page.waitForFunction(node => node.querySelector('.xterm-rows')?.textContent.includes('❯'), await panel.elementHandle());
    // Keystrokes sent before bash draws its prompt can be discarded.
    const type = async (panel, ...lines) => {
        await prompt(panel);
        for (const line of lines) {
            await panel.locator('.xterm-helper-textarea').focus();
            await page.keyboard.type(line);
            await page.keyboard.press('Enter');
            await page.waitForTimeout(300);
        }
    };
    const addTerminal = async () => {
        const before = await terminals().count();
        await page.locator('.add-panel[data-kind=terminal]').click();
        await until(async () => await terminals().count() > before, 'new terminal panel');
        return terminals().last();
    };
    const closePanel = panel => panel.getByRole('button', { name: 'Close window', exact: true }).click();
    const confirm = label => page.locator('dialog[open]').getByRole('button', { name: label, exact: true }).last().click();

    await signIn();
    let panel = terminals().last();
    await prompt(panel);
    await shot('signed-in');

    // 1. GUI apps and detached jobs survive logout and Tuxee restarts.
    await type(panel, `cd ${home}`, 'nohup sleep 931 >/dev/null 2>&1 & echo $! > keep_nohup', 'xterm -T HANGUP_GUI & echo $! > gui');
    const gui = await pid('gui'), keepNohup = await pid('keep_nohup');
    await panel.locator('.display-window').first().waitFor();
    await page.waitForTimeout(1500);
    const display = userPids('tuxee-Xvnc');
    assert.ok(display.length >= 1, 'terminal display runs (launcher and Xvnc)');
    await shot('gui-window');
    await menu('Log out');
    await page.locator('.login-form').waitFor();
    await shot('logged-out');
    assert.ok(alive(gui) && alive(keepNohup) && alive(display[0]), 'logout keeps GUI and jobs');
    await signIn();
    panel = terminals().last();
    await panel.locator('.display-window').first().waitFor();
    await page.waitForTimeout(1500);
    await shot('gui-after-relogin');
    docker(['tuxee', 'restart']);
    await until(async () => (await page.locator('.login-form').count()) > 0, 'login after Tuxee restart', 30000);
    await shot('after-tuxee-restart');
    assert.ok(alive(gui) && alive(keepNohup) && alive(display[0]), 'Tuxee restart keeps GUI and jobs');
    await signIn();
    panel = terminals().last();
    await panel.locator('.display-window').first().waitFor();
    await page.waitForTimeout(1500);
    await shot('gui-after-tuxee-restart');
    console.log('PASS logout and Tuxee restart keep the GUI app, display and nohup job running');

    // 2. Closing only the GUI window ends that app; the terminal stays.
    await panel.locator('.display-window-menu').first().click();
    await page.getByRole('menuitem', { name: 'Close', exact: true }).click();
    await until(() => !alive(gui), 'xterm closed from its window menu');
    await until(async () => (await panel.locator('.display-window').count()) === 0, 'plain terminal header');
    await shot('gui-window-closed');
    await type(panel, 'xterm -T HANGUP_GUI2 & echo $! > gui2');
    const gui2 = await pid('gui2');
    await panel.locator('.display-window').first().waitFor();
    await page.waitForTimeout(1500);
    const display2 = userPids('tuxee-Xvnc');
    await shot('gui-reopened');
    await closePanel(panel);
    await until(() => !alive(gui2) && display2.every(id => !alive(id)), 'GUI app and display end with the terminal');
    assert.ok(alive(keepNohup), 'nohup job survives');
    await until(() => parent(keepNohup) === 1, 'nohup job released to init', 2000);
    await shot('terminal-with-gui-closed');
    console.log('PASS window menu closes one GUI app; closing the terminal ends GUI app and display, keeps nohup');

    // 3. Every detach idiom, typed at the prompt, against the panel's Close window button.
    panel = await addTerminal();
    await type(panel, `mkdir -p ${home}/idioms && cd ${home}/idioms`,
        'sleep 921 & echo $! > end_job',
        'nohup sleep 922 >/dev/null 2>&1 & echo $! > keep_nohup',
        'sleep 923 & echo $! > keep_disown; disown $!',
        "setsid -f sh -c 'echo $$ > keep_setsid; exec sleep 924'",
        "(sh -c 'echo $$ > keep_subshell; exec sleep 925' &)",
        "sh -c 'sh -c \"echo \\$\\$ > keep_double_fork; exec sleep 926\" &'",
        "bash -c 'trap \"\" HUP; exec sleep 928' & echo $! > keep_job_ignoring_hup",
        ...tmux ? [`tmux -L ${name} new -d 'sleep 927'; tmux -L ${name} display -p '#{pane_pid}' > keep_tmux`] : [],
        `sh -c 'trap ":" HUP; echo $$ > end_fg_catches_hup; while :; do sleep 0.1; done'`);
    await pid('idioms/end_fg_catches_hup');
    const idioms = Object.fromEntries(docker(['sh', '-c', `cd ${home}/idioms && for f in *; do echo "$f $(cat $f)"; done`]).split('\n').map(line => line.split(' ')).map(([file, id]) => [file, Number(id)]));
    idioms.end_shell = parent(idioms.end_job);
    await shot('detach-idioms');
    const started = Date.now();
    await closePanel(panel);
    const ending = () => Object.entries(idioms).filter(([key, id]) => key.startsWith('end_') && alive(id));
    await until(() => !ending().length, 'hung-up processes end', 5000).catch(error => {
        const left = ending().map(([key, id]) => `${key} ${exec(['sh', '-c', `ps -o pid=,ppid=,pgid=,sid=,stat=,args= -p ${id}; grep -E '^Sig(Ign|Cgt|Blk)' /proc/${id}/status`]).stdout}`);
        throw Error(`${error.message}\n${left.join('\n')}\n${exec(['ps', '-u', name, '-o', 'pid=,ppid=,pgid=,sid=,stat=,args=']).stdout}`);
    });
    const closed = Date.now() - started;
    assert.ok(closed < 3000, `closure within the grace period (${closed} ms)`);
    for (const [key, id] of Object.entries(idioms).filter(([key]) => key.startsWith('keep_'))) {
        assert.ok(alive(id), `${key} must survive closure`);
        // The acknowledging guardian exits just after its targets.
        if (key !== 'keep_tmux') await until(() => parent(id) === 1, `${key} released to init`, 2000);
    }
    await shot('detach-idioms-closed');
    console.log(`PASS closure in ${closed} ms ends job, shell and foreground program; nohup, disown, setsid, (cmd &), double fork, HUP-ignoring job${tmux ? ', tmux' : ''} survive`);

    // 4. Natural shell exit hangs up like SSH: background jobs that were not hung up keep running.
    // The job releases the terminal device; a job holding it keeps the terminal open, like SSH.
    panel = await addTerminal();
    await type(panel, `cd ${home}`, 'nohup sleep 941 >/dev/null 2>&1 & echo $! > exit_nohup', 'sleep 942 </dev/null >/dev/null 2>&1 & echo $! > exit_job', 'exit');
    const [exitNohup, exitJob] = [await pid('exit_nohup'), await pid('exit_job')];
    await panel.getByRole('button', { name: 'Restart', exact: true }).waitFor();
    await shot('post-mortem-after-exit');
    assert.ok(alive(exitNohup) && alive(exitJob), 'exit leaves background jobs like SSH logout');
    await panel.getByRole('button', { name: 'Restart', exact: true }).click();
    await prompt(panel);
    await shot('restarted-after-exit');
    console.log('PASS exit leaves background jobs running; Restart starts a fresh shell');

    // 5. Closing and archiving a desktop hang up each of its terminals.
    for (const [action, tag, button] of [['Close', 'close', 'Close desktop'], ['Archive', 'archive', 'Archive']]) {
        const before = await page.locator('.workspace-tab-item').count();
        await page.locator('.workspace-add').click();
        await until(async () => (await page.locator('.workspace-tab-item').count()) > before, 'new desktop');
        await page.waitForTimeout(1000);
        panel = terminals().last();
        await type(panel, `cd ${home}`, `nohup sleep 3600 >/dev/null 2>&1 & echo $! > ${tag}_keep`, `sleep 3601 & echo $! > ${tag}_end`);
        const [keep, end] = [await pid(`${tag}_keep`), await pid(`${tag}_end`)];
        await page.locator('.workspace-tab-item.active .workspace-menu').click();
        await page.getByRole('menuitem', { name: action, exact: true }).click();
        await page.locator('dialog[open]').waitFor();
        await shot(`desktop-${tag}-confirm`);
        await confirm(button);
        await until(() => !alive(end), `${tag}: job ends`);
        assert.ok(alive(keep), `${tag}: nohup job survives`);
        await page.waitForTimeout(800);
        await shot(`desktop-${tag}-done`);
    }
    console.log('PASS closing and archiving a desktop hang up its terminals');

    // 6. Retained terminals: a session outside every desktop closes the same way.
    const csrf = (await (await context.request.get(base + '/api/me')).json()).csrf;
    const response = await context.request.post(base + '/api/terminals', { headers: { 'X-Tuxee-CSRF': csrf, 'X-Tuxee-Client': 'web' }, data: { name: 'Background', columns: 100, rows: 30, command: `cd ${home}; nohup sleep 971 >/dev/null 2>&1 & echo $! > retained_keep; sleep 972 & echo $! > retained_end` } });
    assert.equal(response.status(), 201);
    const [retainedKeep, retainedEnd] = [await pid('retained_keep'), await pid('retained_end')];
    await page.getByRole('button', { name: 'Tuxee menu', exact: true }).click();
    await page.locator('.start-menu [data-action=SquareTerminal]').click();
    const dialog = page.locator('dialog[open]');
    await dialog.getByText('Background', { exact: true }).waitFor();
    await shot('retained-terminals');
    await dialog.locator('li, tr, [role=listitem], .retained-row').filter({ hasText: 'Background' }).last().getByRole('button', { name: 'Close', exact: true }).click();
    await shot('retained-close-confirm');
    await confirm('Close');
    await until(() => !alive(retainedEnd), 'retained terminal job ends');
    assert.ok(alive(retainedKeep), 'retained terminal nohup survives');
    await shot('retained-closed');
    await page.keyboard.press('Escape');
    console.log('PASS Retained terminals Close hangs up a session outside desktops');

    // 7. Chromium, a multi-process GUI app, ends completely with its terminal.
    if (chromiumApp) {
        panel = await addTerminal();
        await type(panel, `chromium --no-sandbox --no-first-run --user-data-dir=${home}/chromium about:blank >/dev/null 2>&1 & echo $! > ${home}/chromium_pid`);
        await pid('chromium_pid');
        await panel.locator('.display-window').first().waitFor({ timeout: 30000 });
        await page.waitForTimeout(3000);
        const processes = userPids(`${home}/chromium`);
        assert.ok(processes.length > 1, 'Chromium runs several processes');
        await shot('chromium-window');
        await closePanel(panel);
        await until(() => !userPids(`${home}/chromium`).length && !userPids('tuxee-Xvnc').length, 'every Chromium process and the display end', 10000);
        await shot('chromium-closed');
        console.log(`PASS closing the terminal ends all ${processes.length} Chromium processes and the display`);
    } else console.log('SKIP Chromium is not installed in the container');

    assert.deepEqual(errors, []);
} catch (error) {
    await page?.screenshot({ path: `${output}/failure.png` }).catch(() => {});
    throw error;
} finally {
    await browser.close();
    if (created) {
        exec(['pkill', '-KILL', '-u', name]);
        await sleep(300);
        docker(['userdel', '-r', name]);
    }
}
