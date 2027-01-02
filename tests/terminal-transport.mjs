import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const base = process.env.TUXEE_TEST_URL || 'https://127.0.0.1:9443';
const user = process.env.TUXEE_TEST_USER || 'tuxee-poc-a';
const container = process.env.TUXEE_TEST_CONTAINER;
const run = (command, args, input) => spawnSync(container ? 'docker' : command,
    container ? ['exec', '-i', container, command, ...args] : args, { input, encoding: 'utf8' });
assert.equal(run('getent', ['passwd', user]).stdout.trim().split(':')[4], 'Tuxee prototype test');
const password = randomBytes(24).toString('base64url');
assert.equal(run('chpasswd', [], `${user}:${password}\n`).status, 0);
const browser = await chromium.launch({ executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
const context = await browser.newContext({ ignoreHTTPSErrors: true, bypassCSP: true });
await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
const terminals = [], errors = [];
try {
    assert.equal((await context.request.post(base + '/api/login', { data: { username: user, password }, headers: { 'X-Tuxee-Client': 'web' } })).status(), 200);
    const me = await (await context.request.get(base + '/api/me')).json();
    const api = (path, method = 'GET', data) => context.request.fetch(base + '/api' + path, { method, data, headers: { 'X-Tuxee-CSRF': me.csrf, 'X-Tuxee-Client': 'web' } });
    const response = await api('/terminals', 'POST', { name: 'Transport test', columns: 80, rows: 24 });
    assert.equal(response.status(), 201, await response.text());
    const info = await response.json(); terminals.push(info.id);
    const bundle = await build({ stdin: { contents: `
        import { TerminalView } from './web/term';
        import { BackendConnection } from './web/connection';
        import { setCSRF } from './web/ui';
        import { setTranslations } from './web/i18n';
        import { retainedScrollback } from './web/terminal/state';
        window.retainedScrollback = retainedScrollback;
        window.watchConnection = () => window.watcher = new BackendConnection(async () => {}, () => {});
        window.mount = (me, id) => {
            setTranslations(me.i18n);
            setCSRF(me.csrf);
            const panel = {id:'test',kind:'terminal',terminal:id,path:me.user.home,x:0,y:0,w:4,h:2};
            window.view = new TerminalView(document.querySelector('#terminal'), panel, {user:me.user, defaultDirectory:()=>me.user.home, changed(){}, close(){}, openTerminal(){}});
        };
    `, resolveDir: process.cwd() }, bundle: true, platform: 'browser', format: 'esm', write: false });
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    const sent = [], resizeRequests = [], trace=[], snapshots=[];
    let client, upstream, connections = 0, holdAcks = false, heldAcks = [], holdResize = false, heldResize = [];
    let closeOnExit = false, delayHistory = false, delayedAck, chunks = 0;
    let holdOutput = true, heldOutput = [], keepUpstream = false, holdPongs = false, heldPongs = [], holdRendered = false;
    await page.routeWebSocket('**/api/terminals/*/ws*', ws => {
        client = ws; upstream = ws.connectToServer(); connections++;
        if (holdOutput) heldOutput = [];
        const server = upstream;
        ws.onMessage(message => {
            sent.push(message); trace.push(typeof message === 'string' ? ['send',message] : ['input',message.length]);
            if (typeof message === 'string' && JSON.parse(message).type === 'resize') resizeRequests.push(JSON.parse(message));
            if (delayHistory && typeof message === 'string' && JSON.parse(message).type === 'rendered' && JSON.parse(message).sequence > 1) {
                delayedAck = message; return;
            }
            if (holdRendered && typeof message === 'string' && JSON.parse(message).type === 'rendered') return;
            server.send(message);
        });
        ws.onClose((code, reason) => { if (!keepUpstream) server.close({code, reason}); });
        server.onClose((code,reason)=>{trace.push(['server close',code,reason]); ws.close({code,reason});});
        server.onMessage(message => {
            // Intercepted old frames must not be delivered into a replacement socket.
            if (server !== upstream) return;
            if (holdOutput) { heldOutput.push(message); return; }
            if (delayHistory && Buffer.isBuffer(message) && message.toString('ascii', 0, 4) === 'TXH3') chunks++;
            trace.push(['receive',typeof message === 'string' ? message.slice(0,100) : message.length]);
            if (typeof message === 'string') {
                const value = JSON.parse(message);
                if(value.type==='snapshot') snapshots.push(message.length);
                if (closeOnExit && value.type === 'exit') {
                    ws.send(message);
                    ws.close({code:4000});
                    return;
                }
                if (closeOnExit && value.type === 'closed') return;
                if (holdPongs && value.type === 'pong') { heldPongs.push(message); return; }
                if (holdAcks && value.type === 'ack') { heldAcks.push(message); return; }
                if (holdResize && value.type === 'resize-ack') { heldResize.push(message); return; }
            }
            ws.send(message);
        });
    });
    await page.goto(base + '/health');
    await page.setContent('<div class="panel"><header class="panel-header"><svg></svg><span class="panel-title">Terminal</span><div class="panel-tools"></div></header><main id="terminal" style="height:400px;width:800px"></main></div>');
    await page.addStyleTag({ content: await readFile('node_modules/@xterm/xterm/css/xterm.css', 'utf8') });
    await page.addStyleTag({ content: await readFile('web/style.css', 'utf8') });
    await page.addScriptTag({ type: 'module', content: bundle.outputFiles[0].text });
    await page.waitForFunction(() => typeof window.mount === 'function');
    await page.evaluate(({me,id}) => mount(me,id), {me,id:info.id});
    const connected = () => page.waitForFunction(() => document.querySelector('#terminal').dataset.state === 'connected').catch(async error => { console.error({errors, state:await page.locator('#terminal').getAttribute('data-state'), notices:await page.locator('.toast').allTextContents(), connections,trace:trace.slice(-25)}); throw error; });
    const idle = () => page.waitForFunction(() => !view.inFlight.length && !view.resizing && view.queue.length === 0);
    const input = text => page.evaluate(text => view.term.input(text), text);
    const rendering = page.getByRole('status', { includeHidden: true }).filter({ hasText: /^Loading\.\.\.$/ });
    await rendering.waitFor();
    await mkdir('test-results', { recursive: true });
    for (const [width, theme] of [[800, 'dark'], [320, 'light']]) {
        await page.evaluate(({width, theme}) => {
            document.querySelector('#terminal').style.width = `${width}px`;
            document.documentElement.dataset.theme = theme;
        }, {width, theme});
        const host = await page.locator('.terminal-host').boundingBox();
        const text = await rendering.evaluate(node => {
            const range = document.createRange(); range.selectNodeContents(node);
            const rect = range.getBoundingClientRect();
            return { x: rect.x, y: rect.y, width: rect.width, height: rect.height, pointerEvents: getComputedStyle(node).pointerEvents };
        });
        assert.ok(Math.abs(text.x + text.width / 2 - host.x - host.width / 2) < 1);
        assert.ok(Math.abs(text.y + text.height / 2 - host.y - host.height / 2) < 1);
        assert.equal(text.pointerEvents, 'none');
        await page.locator('#terminal').screenshot({path:`test-results/terminal-rendering-${theme}.png`});
    }
    await page.locator('#terminal').evaluate(node => { node.style.width = '800px'; node.style.display = 'none'; });
    await page.waitForFunction(() => view.term._core._renderService._isPaused);
    holdOutput = false; for (const message of heldOutput) client.send(message); heldOutput = [];
    await connected();
    assert.equal(await rendering.count(), 1, 'snapshot restoration waits for the hidden terminal to paint');
    await page.locator('#terminal').evaluate(node => node.style.display = '');
    await rendering.waitFor({state:'detached'});
    console.log('PASS centered Loading... until first snapshot paint, including hidden terminals, in both themes');
    await connected(); await idle();
    const shortTextButton = page.getByRole('button', {name:'Terminal contents as text', exact:true});
    await shortTextButton.click();
    const shortText = page.locator('.terminal-text pre');
    assert.equal(await page.locator('.terminal-text-actions').count(), 0);
    assert.ok(await shortText.evaluate(node => node.scrollHeight <= node.clientHeight), 'short output fits without a reserved action bar');
    const shortBounds = await shortText.boundingBox(), beforeTextInput = sent.filter(Buffer.isBuffer).length;
    for (const gesture of ['initial', 'bottom', 'drag']) {
        if (gesture === 'bottom') await shortText.click({position:{x:40,y:shortBounds.height-8}});
        if (gesture === 'drag') {
            await page.mouse.move(shortBounds.x+40,shortBounds.y+35); await page.mouse.down();
            await page.mouse.move(shortBounds.x+200,shortBounds.y+80,{steps:8}); await page.mouse.up();
        }
        for (const key of ['Meta+a', 'Control+a']) {
            await page.keyboard.press(key);
            assert.deepEqual(await shortText.evaluate(node => [document.activeElement === node, getSelection().toString() === node.textContent]), [true,true]);
        }
    }
    assert.equal(sent.filter(Buffer.isBuffer).length, beforeTextInput, 'text selection never reaches the PTY');
    await page.keyboard.press('Escape');
    await input("printf 'BINARY_%s\\n' WORKS\n");
    await page.waitForFunction(() => view.term.buffer.active.getLine(view.term.buffer.active.cursorY - 1)?.translateToString().includes('BINARY_WORKS'));
    await idle();
    assert.equal(await page.evaluate(() => view.term.options.scrollback), await page.evaluate(() => retainedScrollback(view.term.cols, view.term.rows)));
    console.log('PASS real PTY binary output, input acknowledgement and canonical scrollback');

    // The browser can lose its path while the server still sees the old socket as alive.
    const beforeHealthyProbe = connections;
    const firstProbe = page.waitForResponse(response => response.url().endsWith('/api/connection') && response.status() === 200);
    await page.evaluate(() => watchConnection());
    await firstProbe;
    await page.waitForFunction(() => !watcher.request);
    assert.equal(connections, beforeHealthyProbe, 'healthy probes do not reconnect terminals');
    const beforeRecovery = {connections, snapshots: snapshots.length, resizes: resizeRequests.length};
    await page.route('**/api/connection', route => route.abort());
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.getByRole('dialog', {name:'Connection lost, reconnecting...'}).waitFor();
    await page.unroute('**/api/connection');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.getByRole('dialog', {name:'Connection lost, reconnecting...'}).waitFor({state:'detached'});
    await page.waitForFunction(() => !view.probe);
    assert.deepEqual({connections, snapshots: snapshots.length, resizes: resizeRequests.length}, beforeRecovery, 'HTTP recovery preserves a healthy terminal socket and geometry');
    for (let i = 0; i < 3; i++) await page.evaluate(() => {
        window.dispatchEvent(new Event('focus'));
        document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.waitForFunction(() => !view.probe);
    assert.equal(connections, beforeRecovery.connections, 'focus/visibility return probes without replacing the socket');
    console.log('PASS HTTP-only outages and focus changes preserve healthy terminal sockets, snapshots and sizes');
    holdPongs = true;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    for (let i = 0; !heldPongs.length && i < 100; i++) await page.waitForTimeout(20);
    assert.equal(heldPongs.length, 1);
    const stalePong = heldPongs.shift();
    await page.evaluate(() => {
        Object.defineProperty(document, 'hidden', {configurable:true, value:true});
        document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.waitForFunction(() => !view.probe);
    await page.evaluate(() => {
        delete document.hidden;
        document.dispatchEvent(new Event('visibilitychange'));
    });
    for (let i = 0; !heldPongs.length && i < 100; i++) await page.waitForTimeout(20);
    assert.equal(heldPongs.length, 1);
    client.send(stalePong);
    await page.waitForTimeout(100);
    assert.ok(await page.evaluate(() => !!view.probe), 'stale pong cannot satisfy a probe after visibility return');
    holdPongs = false; client.send(heldPongs.shift());
    await page.waitForFunction(() => !view.probe);
    assert.equal(connections, beforeRecovery.connections);
    console.log('PASS coalesced terminal probes and stale-pong rejection across visibility changes');
    let releaseProbe;
    const probe = new Promise(resolve => { releaseProbe = resolve; });
    await page.route('**/api/connection', async route => { await probe; await route.continue().catch(() => {}); });
    holdAcks = true; holdPongs = true; keepUpstream = true;
    const sentBeforeOutage = sent.length, beforeOutage = connections;
    await input("printf 'OUTAGE_%s\\n' ONCE\n");
    for (let i = 0; !heldAcks.length && i < 100; i++) await page.waitForTimeout(20);
    assert.equal(heldAcks.length, 1);
    await page.evaluate(() => window.dispatchEvent(new Event('tuxee-connection-lost')));
    await page.getByRole('dialog', { name: 'Connection lost, reconnecting...' }).waitFor();
    releaseProbe(); await page.unroute('**/api/connection');
    await page.getByRole('dialog', { name: 'Connection lost, reconnecting...' }).waitFor({state:'detached'});
    for (let i = 0; connections === beforeOutage && i < 600; i++) await page.waitForTimeout(20);
    assert.equal(connections, beforeOutage + 1);
    holdAcks = false; heldAcks = []; holdPongs = false; heldPongs = []; keepUpstream = false;
    await connected(); await idle();
    await input("printf 'AUTO_%s\\n' RECOVERED\n");
    await page.waitForFunction(() => document.querySelector('.xterm-rows').textContent.includes('AUTO_RECOVERED'));
    assert.equal(sent.slice(sentBeforeOutage).filter(v => Buffer.isBuffer(v) && v.toString().includes('OUTAGE_')).length, 1);
    assert.equal((await (await api(`/terminals/${info.id}`)).json()).pid, info.pid);
    const beforeHidden = connections;
    await page.evaluate(() => {
        Object.defineProperty(document, 'hidden', {configurable:true, value:true});
        document.dispatchEvent(new Event('visibilitychange'));
    });
    holdRendered = true;
    await input("printf 'SUSPENDED_%s\\n' OUTPUT\n");
    await page.waitForFunction(() => !view.socket, undefined, {timeout:20000});
    holdRendered = false;
    await page.waitForTimeout(1500);
    assert.equal(connections, beforeHidden, 'hidden pages defer reconnects');
    await page.evaluate(() => {
        delete document.hidden;
        document.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(new Event('focus'));
    });
    await connected(); await idle();
    assert.equal(connections, beforeHidden + 1, 'visibility and focus share one recovery');
    console.log('PASS suspended render acknowledgements time out, wait while hidden and recover once on visibility');
    await page.evaluate(() => watcher.dispose());
    console.log('PASS automatic recovery from a half-open socket without replaying uncertain input or replacing the shell');

    await input("printf '\\033[31m界%04d\\033[0m\\n' {1..5000}; printf 'VISIBLE_%s\\n' FIRST\n");
    await page.waitForFunction(() => document.querySelector('.xterm-rows').textContent.includes('VISIBLE_FIRST'));
    await idle();
    delayHistory = true;
    client.close({code:4000}); upstream.close({code:4000});
    await page.locator('#terminal[data-state=disconnected]').waitFor(); await connected();
    await page.waitForFunction(() => document.querySelector('.xterm-rows').textContent.includes('VISIBLE_FIRST'));
    await input("printf 'EARLY_%s\\n' INPUT\n"); await idle();
    await page.waitForFunction(() => document.querySelector('.xterm-rows').textContent.includes('EARLY_INPUT'));
    assert.equal(chunks, 2, 'bounded history window while PTY echoed input');
    assert.equal(await page.evaluate(() => view.term.buffer.active.getLine(3000).translateToString(true)), '');
    assert.ok(await page.evaluate(() => view.term.buffer.active.baseY > 4000));
    await page.evaluate(() => view.term.scrollToLine(100));
    delayHistory = false;
    upstream.send(delayedAck);
    await page.waitForFunction(() => view.term.buffer.active.getLine(3000).translateToString().includes('界'));
    await page.waitForFunction(() => view.term.buffer.active.getLine(100).translateToString().includes('界'));
    assert.deepEqual(await page.evaluate(() => {
        const line = view.term.buffer.active.getLine(100);
        return [line.getCell(0).getWidth(), line.getCell(0).getFgColor(), line.getCell(1).getWidth()];
    }), [2,1,0]);
    await page.evaluate(() => view.term.scrollToBottom());
    await page.waitForFunction(() => document.querySelector('.xterm-rows').textContent.includes('EARLY_INPUT'));
    await input("printf '\\033[3J'\n"); await idle();
    console.log('PASS visible-first native recovery, input before history, styled wide scrollback and ordered echo');

    let linkReferer;
    await context.route('https://terminal-link.invalid/**',route=>{linkReferer=route.request().headers().referer;return route.fulfill({body:'Terminal link test'});});
    await input("printf '\\033]8;;https://terminal-link.invalid/check\\aOPEN_TEST_LINK\\033]8;;\\a\\n'\n");
    const link=page.locator('.xterm-rows span').filter({hasText:/^OPEN_TEST_LINK$/});
    await link.waitFor(); await idle();
    await page.waitForTimeout(250);
    const linkBox=await link.boundingBox(), linkX=linkBox.x+linkBox.width/2, linkY=linkBox.y+linkBox.height/2;
    await page.mouse.move(linkX,linkY);
    await page.waitForFunction(()=>!!document.querySelector('.xterm-cursor-pointer'));
    const opened=context.waitForEvent('page'); await page.keyboard.down('Control'); await page.mouse.click(linkX,linkY); await page.keyboard.up('Control');
    const popup=await opened; await popup.waitForLoadState();
    assert.equal(await popup.evaluate(()=>window.opener),null); assert.equal(linkReferer,undefined); await popup.close();
    assert.equal(await page.evaluate(()=>getComputedStyle(document.querySelector('.xterm-scrollable-element')).overscrollBehavior),'contain');
    await page.evaluate(()=>{view.term.focus();view.term.select(0,view.term.buffer.active.viewportY,4);});
    await page.locator('.xterm-selection > div').first().waitFor({state:'attached'});
    assert.ok(await page.locator('.xterm-selection > div').first().evaluate(node=>Number(getComputedStyle(node).backgroundColor.match(/[\d.]+/g).at(-1))>=.4));
    await page.evaluate(()=>view.term.clearSelection());
    console.log('PASS direct terminal links isolate the opener/referrer, selection contrast and contained scrolling');

    // Keep one real write pending while the next connection delivers its snapshot.
    await page.evaluate(() => {
        const write = view.term.write.bind(view.term);
        view.term.write = (data, callback) => {
            view.term.write = write;
            window.releaseRender = () => write('STALE_DRAW', callback);
        };
    });
    await input("printf 'RECOVERY_%s\\n' ORDER\n");
    await page.waitForFunction(() => typeof releaseRender === 'function');
    client.send(JSON.stringify({type:'error',message:'Immediate test notice'}));
    await page.getByText('Immediate test notice', {exact:true}).waitFor();
    const before = connections;
    client.close({code:4000}); upstream.close({code:4000});
    await assert.doesNotReject(async () => {
        for (let i=0; connections===before && i<100; i++) await page.waitForTimeout(50);
        assert.equal(connections,before+1);
    });
    await page.waitForTimeout(200);
    assert.equal(await page.evaluate(() => view.ready), false, 'new snapshot must wait for old writes');
    await page.evaluate(() => releaseRender());
    await connected(); await idle();
    assert.equal(await page.evaluate(() => [...Array(view.term.buffer.active.length)].map((_,i)=>view.term.buffer.active.getLine(i).translateToString()).join('\n').includes('STALE_DRAW')), false);
    assert.equal((await (await api(`/terminals/${info.id}`)).json()).pid, info.pid);
    console.log('PASS immediate errors during drawing; reconnect waits for old writes and preserves PID');

    // A lost acknowledgement must not cause a command to be replayed.
    holdAcks = true;
    const sentBefore = sent.length;
    await input("printf 'ONCE_%s\\n' ONLY\n");
    for(let i=0; !heldAcks.length && i<100; i++) await page.waitForTimeout(20);
    assert.equal(heldAcks.length,1);
    client.close({code:4000}); upstream.close({code:4000}); holdAcks=false; heldAcks=[];
    await page.getByText('Connection restored', {exact:true}).waitFor();
    await connected(); await idle();
    assert.equal(sent.slice(sentBefore).filter(v=>Buffer.isBuffer(v) && v.toString().includes('ONCE_')).length,1);
    console.log('PASS reconnect is reported and uncertain input is never replayed');

    // Bound both bytes and tiny frames while the real server's ack is held.
    holdAcks=true;
    const byteFrames = sent.filter(Buffer.isBuffer).length;
    await page.evaluate(() => {
        view.term.input('x'.repeat(262145));
        view.term.input('界'.repeat(100000));
    });
    assert.equal(sent.filter(Buffer.isBuffer).length,byteFrames,'oversized pastes rejected whole');
    await input('x');
    await page.waitForFunction(() => !!view.inFlight.length);
    await input('x'.repeat(262144));
    assert.deepEqual(await page.evaluate(()=>[view.queue.length,view.pendingBytes]),[0,1],'in-flight bytes count against the paste budget');
    await page.evaluate(() => { for(let i=0;i<600;i++) view.term.input('x'); });
    assert.deepEqual(await page.evaluate(()=>[view.queue.length,view.inFlight.length,view.pendingBytes]),[448,64,512]);
    for(let i=0; heldAcks.length<64 && i<100; i++) await page.waitForTimeout(20);
    assert.equal(heldAcks.length,64,'the input window must pipeline tiny frames without waiting for a round trip');
    // Drain the burst's echo before deliberately holding a render callback below.
    await page.waitForFunction(()=>Array.from({length:view.term.buffer.active.length},(_,i)=>view.term.buffer.active.getLine(i).translateToString(true)).join('').includes('x'.repeat(64)));
    await page.evaluate(()=>view.displayQueue);
    // Control loss drops queued keys immediately, even with a render callback held.
    await page.evaluate(() => {
        const write=view.term.write.bind(view.term);
        view.term.write=(data,callback)=>{view.term.write=write;window.releaseControlDraw=()=>write(data,callback);};
    });
    await page.locator('#terminal').evaluate(node=>node.style.width='780px');
    await page.waitForFunction(()=>typeof window.releaseControlDraw==='function');
    const observer = await context.newPage();
    await observer.goto(base + '/health');
    await observer.evaluate(async id => {
        window.other=new WebSocket(`${location.protocol==='https:'?'wss':'ws'}://${location.host}/api/terminals/${id}/ws`);
        other.binaryType='arraybuffer';
        other.onmessage=event=>{
            const value=typeof event.data==='string'?JSON.parse(event.data):{sequence:Number(new DataView(event.data).getBigUint64(0))};
            if(value.sequence) other.send(JSON.stringify({type:'rendered',sequence:value.sequence}));
            if(value.type==='snapshot') other.send(JSON.stringify({type:'take-control'}));
        };
    },info.id);
    await page.locator('#terminal[data-state=viewing]').waitFor().catch(async error => {
        console.error({state:await page.locator('#terminal').getAttribute('data-state'),trace:trace.slice(-30),notices:await page.locator('.toast').allTextContents()}); throw error;
    });
    assert.deepEqual(await page.evaluate(()=>[view.queue.length,view.pendingBytes,view.term.options.disableStdin]),[0,64,true]);
    holdAcks=false; for(const ack of heldAcks) client.send(ack); heldAcks=[];
    await page.waitForFunction(()=>!view.inFlight.length);
    await observer.close();
    await page.evaluate(async()=>{releaseControlDraw();await view.displayQueue;});
    await page.getByRole('button',{name:'Take control',exact:true}).click();
    await connected(); await idle();
    await input('\x15'); await idle();
    console.log('PASS paste byte/frame limits, immediate control loss, and input gates');

    const paste = '界a'.repeat(40000), suffix = 'Z!';
    const expectedHash = createHash('sha256').update(paste + suffix).digest('hex');
    const receiver = `import os,tty,termios,hashlib
old=termios.tcgetattr(0)
try:
 tty.setraw(0)
 os.write(1,b'PASTE_READY\\r\\n')
 data=b''
 while len(data)<160002: data+=os.read(0,160002-len(data))
 os.write(1,('PASTE_HASH_'+hashlib.sha256(data).hexdigest()+'\\r\\n').encode())
finally: termios.tcsetattr(0,termios.TCSANOW,old)
`;
    await input(`python3 -c "import base64;exec(base64.b64decode('${Buffer.from(receiver).toString('base64')}'))"\n`);
    await page.waitForFunction(()=>document.querySelector('.xterm-rows').textContent.includes('PASTE_READY'));
    await idle(); holdAcks=true;
    await input(paste); await input(suffix);
    for(let i=0; !heldAcks.length && i<100; i++) await page.waitForTimeout(20);
    assert.equal(heldAcks.length,1);
    assert.deepEqual(await page.evaluate(()=>[view.inFlight,view.queue.map(frame=>frame.length),view.pendingBytes]),[[65536],[65536,28928,2],160002]);
    holdAcks=false; for(const ack of heldAcks) client.send(ack); heldAcks=[];
    await idle();
    await page.waitForFunction(hash=>document.querySelector('.xterm-rows').textContent.includes('PASTE_HASH_'+hash),expectedHash);
    console.log('PASS 160 KB Unicode paste and following input preserve exact bytes across the 64 KiB window');

    holdResize=true; const resizeBefore=resizeRequests.length;
    await page.locator('#terminal').evaluate(node=>node.style.width='600px');
    for(let i=0; !heldResize.length && i<100; i++) await page.waitForTimeout(20);
    assert.equal(heldResize.length,1);
    for(const width of [680,740,900]) { await page.locator('#terminal').evaluate((node,width)=>node.style.width=width+'px',width); await page.waitForTimeout(100); }
    assert.equal(resizeRequests.length,resizeBefore+1,'one outstanding resize');
    holdResize=false; for(const ack of heldResize) client.send(ack); heldResize=[];
    await idle(); await page.waitForTimeout(200); await idle();
    assert.equal(resizeRequests.length,resizeBefore+2,'only latest pending dimensions sent');
    assert.equal(await page.evaluate(()=>view.term.options.scrollback),await page.evaluate(()=>retainedScrollback(view.term.cols,view.term.rows)));
    console.log('PASS coalesced resize and matching retained history');

    // Fill the real transport window while parsing is held, then drain it in order.
    await page.evaluate(() => {
        const write = view.term.write.bind(view.term);
        const send = view.socket.send.bind(view.socket);
        window.outputAcks = []; window.parsedOutputs = 0; window.lastOutputSequence = 0;
        const received = event => {
            const sequence = event.data instanceof ArrayBuffer ? Number(new DataView(event.data).getBigUint64(0)) : JSON.parse(event.data).sequence;
            if (sequence) lastOutputSequence = sequence;
        };
        view.socket.addEventListener('message', received);
        view.socket.send = message => {
            if (typeof message === 'string' && JSON.parse(message).type === 'rendered') outputAcks.push(JSON.parse(message).sequence);
            send(message);
        };
        window.outputWrites = []; window.outputCallbacks = [];
        const trackedWrite = (data, callback) => write(data, () => { parsedOutputs++; if (outputCallbacks) outputCallbacks.push(callback); else callback(); });
        view.term.write = (data, callback) => outputWrites.push(() => trackedWrite(data, callback));
        window.releaseOutput = () => { view.term.write = trackedWrite; for (const submit of outputWrites) submit(); };
        window.releaseCallbacks = () => { const callbacks = outputCallbacks; outputCallbacks = null; for (const callback of callbacks) callback(); };
        window.restoreOutput = () => { view.term.write = write; view.socket.send = send; view.socket.removeEventListener('message', received); };
    });
    const burst = `import os\nfor i in range(2000): os.write(1,('BATCH_%04d '%i+'x'*30+'\\r\\n').encode())\nos.write(1,b'BATCH_DONE\\r\\n')\n`;
    await input(`python3 -c "import base64;exec(base64.b64decode('${Buffer.from(burst).toString('base64')}'))"\n`);
    await page.waitForFunction(() => outputWrites.length >= 8);
    const columns = await page.evaluate(() => view.term.cols), barrierStart = resizeRequests.length;
    await page.locator('#terminal').evaluate(node => node.style.width = '820px');
    for (let i=0; resizeRequests.length===barrierStart && i<100; i++) await page.waitForTimeout(20);
    assert.equal(resizeRequests.length, barrierStart+1);
    await page.waitForTimeout(150);
    assert.equal(await page.evaluate(() => view.term.cols), columns, 'resize waits for preceding writes');
    assert.equal(await page.evaluate(() => outputAcks.length), 0, 'unparsed output and its resize barrier cannot be acknowledged');
    await page.locator('#terminal').evaluate(node => node.style.display = 'none');
    await page.waitForFunction(() => view.term._core._renderService._isPaused);
    const cpu = await context.newCDPSession(page);
    await cpu.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    await page.evaluate(() => releaseOutput());
    await page.waitForFunction(() => outputCallbacks.length >= 8);
    assert.equal(await page.evaluate(() => outputAcks.length), 0, 'acknowledgements wait for write completion callbacks');
    await page.evaluate(() => releaseCallbacks());
    await page.waitForFunction(() => !view.displayWrites.size && [...Array(view.term.buffer.active.length)].some((_, i) => view.term.buffer.active.getLine(i).translateToString().includes('BATCH_DONE')));
    await page.waitForFunction(() => outputAcks.at(-1) === lastOutputSequence);
    const batching = await page.evaluate(() => ({ parsed: parsedOutputs, acknowledgements: outputAcks.length }));
    console.log('Output acknowledgement batch:', JSON.stringify(batching));
    assert.ok(batching.acknowledgements < batching.parsed, 'completed output shares cumulative acknowledgements even while hidden and CPU-throttled');
    // Drain a paint queued before hiding; subsequent hidden output must not repaint.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const hiddenRows = await page.locator('.xterm-rows').textContent();
    await input("printf 'HIDDEN_%s\\n' TAIL\n");
    await page.waitForFunction(() => [...Array(view.term.buffer.active.length)].some((_, i) => view.term.buffer.active.getLine(i).translateToString().includes('HIDDEN_TAIL')) && outputAcks.at(-1) === lastOutputSequence);
    assert.equal(await page.locator('.xterm-rows').textContent(), hiddenRows, 'hidden terminal output is parsed without repainting rows');
    await page.evaluate(() => restoreOutput());
    await cpu.send('Emulation.setCPUThrottlingRate', { rate: 1 }); await cpu.detach();
    await page.locator('#terminal').evaluate(node => node.style.display = '');
    await page.waitForFunction(() => document.querySelector('.xterm-rows').textContent.includes('BATCH_DONE'));
    await idle();
    const batchHistory = await page.evaluate(() => [...Array(view.term.buffer.active.length)].map((_,i) => view.term.buffer.active.getLine(i).translateToString()).join('\n'));
    assert.deepEqual(batchHistory.match(/BATCH_\d{4}/g), Array.from({ length: 2000 }, (_, i) => `BATCH_${String(i).padStart(4, '0')}`));
    await page.waitForFunction(columns => view.term.cols !== columns, columns);
    console.log('PASS output pipelines while parsing is pending; resize is an ordered barrier and all 2,000 rows survive');

    // A real SIGWINCH handler rebuilds scrollback slowly, beyond xterm's one-second timeout.
    const redraw = `import os,signal,termios,tty,time\nold=termios.tcgetattr(0)\nredraws=0\ndef resize(*_):\n global redraws\n redraws+=1\n time.sleep(.4)\n os.write(1,b'\\x1b[?2026h\\x1b[3J\\x1b[2J\\x1b[HPARTIAL_REDRAW\\r\\n')\n time.sleep(1.6)\n for i in range(80*redraws): os.write(1,('REBUILT_%02d\\r\\n'%i).encode())\n time.sleep(.3)\n os.write(1,b'REDRAW_COMPLETE\\x1b[?2026l')\nsignal.signal(signal.SIGWINCH,resize)\ntry:\n tty.setraw(0)\n os.write(1,b'\\x1b[2J\\x1b[HBEFORE_RESIZE')\n while os.read(0,1)!=b'q': pass\nfinally: termios.tcsetattr(0,termios.TCSANOW,old)\n`;
    await input(`python3 -c "import base64;exec(base64.b64decode('${Buffer.from(redraw).toString('base64')}'))"\n`);
    await page.waitForFunction(() => document.querySelector('.xterm-rows').textContent.includes('BEFORE_RESIZE'));
    await idle(); await page.waitForTimeout(350);
    await page.evaluate(() => {
        window.beforeResize = document.querySelector('.xterm-rows').textContent;
        window.beforeScrollbar = document.querySelector('.xterm .slider').getAttribute('style');
        window.resizePaints = [];
        window.resizeObserver = new MutationObserver(() => resizePaints.push(document.querySelector('.xterm-rows').textContent));
        resizeObserver.observe(document.querySelector('.xterm-rows'), {childList:true,characterData:true,subtree:true});
    });
    await mkdir('test-results', {recursive:true});
    await page.screenshot({path:'test-results/terminal-resize-before.png'});
    await page.locator('#terminal').evaluate(node => node.style.width = '700px');
    await page.waitForFunction(() => view.term.buffer.active.getLine(0)?.translateToString().includes('PARTIAL_REDRAW'));
    await page.waitForTimeout(1200);
    const redrawSample = await page.evaluate(() => ({
        old: document.querySelector('.xterm-rows').textContent === beforeResize,
        complete: document.querySelector('.xterm-rows').textContent.includes('REDRAW_COMPLETE'),
        stableScrollbar: document.querySelector('.xterm .slider').getAttribute('style') === beforeScrollbar,
    }));
    assert.ok(redrawSample.old || redrawSample.complete, 'retain the old frame until the completed redraw, even when a busy browser samples late');
    if (redrawSample.old) assert.ok(redrawSample.stableScrollbar, 'scrollbar stays stable during reconstruction');
    await page.screenshot({path:'test-results/terminal-resize-during.png'});
    await page.waitForFunction(() => document.querySelector('.xterm-rows').textContent.includes('REDRAW_COMPLETE'));
    assert.ok(await page.evaluate(() => resizePaints.every(text => text === beforeResize || text.includes('REDRAW_COMPLETE'))), 'no partial transcript is painted');
    await page.evaluate(() => resizeObserver.disconnect());
    await page.screenshot({path:'test-results/terminal-resize-after.png'});
    await page.evaluate(() => view.term.scrollLines(-10));
    await page.locator('#terminal').evaluate(node => node.style.width = '680px');
    await page.waitForFunction(() => view.term.buffer.active.getLine(160)?.translateToString().includes('REBUILT_159'));
    await input('x');
    await page.waitForFunction(() => document.querySelector('.xterm-rows').textContent.includes('REDRAW_COMPLETE'));
    assert.ok(await page.evaluate(() => view.term.buffer.active.viewportY === view.term.buffer.active.baseY), 'real typing during redraw returns to the rebuilt bottom');
    await input('q'); await idle();
    console.log('PASS real PTY resize reconstructs in the background beyond one second, preserving the old frame and scrollbar until completion');

    // A fast producer can outrun the live queue even on a healthy local connection.
    const burstConnections = connections;
    const replay = `import os,signal
signals={signal.SIGWINCH}
signal.pthread_sigmask(signal.SIG_BLOCK,signals)
print('READY_'+'REPLAY',flush=True)
for i in range(2):
 signal.sigwait(signals)
 line='\\033[38;2;80;150;225m'+'message '*9+'\\033[0m\\n'
 print('\\033[2J\\033[3J\\033[H'+line*36000+'╭──╮\\n│❯ │\\n╰──╯\\nREPLAY_%d'%i,flush=True)`;
    await input(`python3 -c "import base64;exec(base64.b64decode('${Buffer.from(replay).toString('base64')}'))"\n`);
    await page.waitForFunction(() => document.querySelector('.xterm-rows').textContent.includes('READY_REPLAY'));
    for (const [i, width] of [900, 680].entries()) {
        await page.locator('#terminal').evaluate((node, w) => node.style.width = `${w}px`, width);
        await page.waitForFunction(i => document.querySelector('.xterm-rows').textContent.includes(`REPLAY_${i}`), i);
        assert.ok(await page.evaluate(() => document.querySelector('.xterm-rows').textContent.includes('│❯ │')));
        await idle();
    }
    assert.equal(connections, burstConnections, 'multi-megabyte SIGWINCH redraws must not reconnect');

    for(const malformed of [Buffer.alloc(3),JSON.stringify({type:'resize',columns:999,rows:24,sequence:2}),JSON.stringify({type:'mystery'}),JSON.stringify({type:'ack'}),JSON.stringify({type:'exit',sequence:Number.MAX_SAFE_INTEGER+1}),JSON.stringify({type:'closed'})]) {
        const before=connections; client.send(malformed);
        await page.locator('#terminal[data-state=disconnected]').waitFor();
        await connected(); await idle();
        assert.equal(connections,before+1);
    }
    assert.equal((await (await api(`/terminals/${info.id}`)).json()).pid,info.pid);
    assert.deepEqual(errors,[]);
    console.log('PASS malformed output disconnects only its view and recovers the same shell');
    // A combined cell explicitly exercises large JSON recovery, independent
    // of whether any preceding program still has rich cells on screen.
    await input("printf 'e\u0301\\n'; seq -f 'HISTORY_%04g' 1 2000; printf 'HISTORY_%s\\n' END\n");
    await page.waitForFunction(()=>[...Array(view.term.buffer.active.length)].some((_,i)=>view.term.buffer.active.getLine(i).translateToString().includes('HISTORY_END')), null, { timeout: 120000 });
    await idle();
    client.close({code:4000}); upstream.close({code:4000});
    await page.locator('#terminal[data-state=disconnected]').waitFor(); await connected(); await idle();
    assert.ok(snapshots.at(-1)>1<<20, 'large recovery must bypass the live-output queue limit');
    const history=await page.evaluate(()=>[...Array(view.term.buffer.active.length)].map((_,i)=>view.term.buffer.active.getLine(i).translateToString()).join('\n'));
    assert.ok(history.includes('HISTORY_0001') && history.includes('HISTORY_2000') && history.includes('HISTORY_END'));
    assert.equal((await (await api(`/terminals/${info.id}`)).json()).pid,info.pid);
    console.log('PASS multi-megabyte recovery preserves 2,000 history rows and the shell');
    const bottom = page.getByRole('button', {name:'Jump to bottom', exact:true});
    await page.waitForFunction(() => document.querySelector('.terminal-footer button[aria-label="Jump to bottom"]').disabled);
    await page.evaluate(() => view.term.scrollLines(-3));
    assert.equal(await bottom.isEnabled(), true, 'footer remains available even a few rows above the bottom');
    await page.evaluate(() => view.term.scrollLines(-1));
    await bottom.waitFor({state:'visible'});
    const inputCount = sent.filter(value => typeof value !== 'string').length;
    for (const theme of ['dark', 'light']) {
        await page.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
        const host = await page.locator('.terminal-host').boundingBox(), control = await bottom.boundingBox();
        assert.ok(control.x > host.x + host.width / 2 && control.x + control.width < host.x + host.width);
        assert.ok(control.y >= host.y + host.height, 'scroll control is below the renderer in the footer');
        await bottom.screenshot({path:`test-results/terminal-bottom-${theme}.png`});
    }
    await bottom.click();
    await page.waitForFunction(() => document.querySelector('.terminal-footer button[aria-label="Jump to bottom"]').disabled);
    assert.ok(await page.evaluate(() => view.term.buffer.active.baseY === view.term.buffer.active.viewportY));
    assert.ok(await page.evaluate(() => document.activeElement === view.term.textarea));
    await page.evaluate(() => view.term.scrollLines(-10));
    await bottom.focus(); await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelector('.terminal-footer button[aria-label="Jump to bottom"]').disabled);
    assert.ok(await page.evaluate(() => view.term.buffer.active.baseY === view.term.buffer.active.viewportY));
    assert.equal(sent.filter(value => typeof value !== 'string').length, inputCount, 'jumping never sends terminal input');
    await input("printf '\\033[?1049hALT_SCREEN\\n'\n");
    await page.waitForFunction(() => view.term.buffer.active.type === 'alternate');
    assert.equal(await bottom.isEnabled(), false);
    await input("printf '\\033[?1049l'\n");
    await page.waitForFunction(() => view.term.buffer.active.type === 'normal');
    console.log('PASS persistent footer, scroll placement, themes, pointer/keyboard activation, focus and alternate-screen disabling');
    const top = page.getByRole('button', {name:'Jump to top', exact:true});
    await top.click();
    assert.equal(await page.evaluate(() => view.term.buffer.active.viewportY), 0);
    await bottom.click();

    const textButton = page.getByRole('button', {name:'Terminal contents as text', exact:true});
    const textContent = page.getByRole('textbox', {name:'Terminal contents as text', exact:true});
    const spaced = 's'.repeat(await page.evaluate(() => view.term.cols - 1)) + ' [271 kB]';
    await input(`printf '%s\\n' '${spaced}'\n`);
    const wrapped = 'x'.repeat(await page.evaluate(() => view.term.cols - 1)) + '界_WRAP_DONE';
    await input(`printf '%s\\n' '${wrapped}'\n`);
    await page.waitForFunction(() => Array.from({length:view.term.buffer.active.length}, (_,i) => view.term.buffer.active.getLine(i).translateToString(true)).some(line => line.endsWith('界_WRAP_DONE')));
    await page.evaluate(async () => {
        const host = document.querySelector('.terminal-host');
        host.hidden = true; view.term.options.fontFamily = 'monospace'; host.hidden = false;
        view.term.refresh(0, view.term.rows - 1);
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    const beforeText = await page.evaluate(() => [view.term.cols, view.term.rows]);
    await textButton.click();
    assert.ok((await textContent.textContent()).includes('HISTORY_0001'));
    assert.ok((await textContent.textContent()).includes('HISTORY_2000'));
    assert.ok((await textContent.textContent()).includes('s'.repeat(beforeText[0] - 1) + ' \n[271 kB]'), 'space at the wrap boundary is retained');
    assert.ok((await textContent.textContent()).includes('x'.repeat(beforeText[0] - 1) + ' \n界_WRAP_DONE'), 'wide-character wrap padding and row break are preserved');
    assert.equal(await textContent.textContent(), await page.evaluate(() => Array.from({length:view.term.buffer.active.length}, (_,i) => view.term.buffer.active.getLine(i).translateToString(false)).join('\n')), 'every buffer row and space is preserved');
    const textWidthError = await textContent.evaluate((node, columns) => {
        const start = node.textContent.indexOf('s'.repeat(columns - 1) + ' \n');
        const range = document.createRange();
        range.setStart(node.firstChild, start); range.setEnd(node.firstChild, start + columns);
        return range.getBoundingClientRect().width - document.querySelector('.xterm-rows > div').getBoundingClientRect().width;
    }, beforeText[0]);
    assert.ok(Math.abs(textWidthError) < .5, 'text snapshot keeps terminal cell spacing after hidden font measurements');
    assert.deepEqual(await page.evaluate(() => [view.term.cols, view.term.rows]), beforeText, 'popover does not resize PTY');
    assert.equal(await textContent.evaluate(() => window.getSelection().toString().length), 0, 'opening static text does not select it');
    assert.equal(await textButton.getAttribute('aria-expanded'), 'true');
    await textButton.click();
    await textContent.waitFor({state:'detached'});
    assert.equal(await textButton.getAttribute('aria-expanded'), 'false');
    await textButton.click();
    await page.keyboard.press('Escape');
    await textContent.waitFor({state:'detached'});
    assert.equal(await textButton.getAttribute('aria-expanded'), 'false');
    assert.ok(await textButton.evaluate(node => node === document.activeElement));

    for (const position of ['top', 'middle', 'bottom']) {
        const expected = await page.evaluate(position => {
            const buffer = view.term.buffer.active;
            const line = position === 'top' ? 0 : position === 'middle' ? Math.floor(buffer.baseY / 2) : buffer.baseY;
            view.term.scrollToLine(line);
            return line;
        }, position);
        await page.waitForFunction(line => view.term.buffer.active.viewportY === line, expected);
        await textButton.click();
        const offset = await textContent.evaluate(node => ({ actual: node.scrollTop, lineHeight: parseFloat(getComputedStyle(node).lineHeight) }));
        assert.ok(Math.abs(offset.actual - expected * offset.lineHeight) <= 1, `${position}: text opens at terminal scroll position`);
        await textContent.evaluate(node => node.scrollTop = 0);
        await page.keyboard.press('Escape');
        assert.equal(await page.evaluate(() => view.term.buffer.active.viewportY), expected, 'snapshot scrolling leaves the live terminal position unchanged');
    }

    const toggle = page.getByRole('button', {name:'Toggle terminal input', exact:true});
    const drawer = page.getByRole('textbox', {name:'Terminal input drawer', exact:true});
    const previousInput = page.getByRole('button', {name:'Previous input', exact:true, includeHidden:true});
    const nextInput = page.getByRole('button', {name:'Next input', exact:true, includeHidden:true});
    const historySeparator = page.locator('.terminal-footer > div').first().locator('.terminal-footer-separator');
    assert.equal(await previousInput.isVisible(), false);
    assert.equal(await nextInput.isVisible(), false);
    assert.equal(await historySeparator.isVisible(), false);
    const initialRows = await page.evaluate(() => view.term.rows);
    await toggle.click();
    assert.ok(await previousInput.isVisible() && await nextInput.isVisible() && await historySeparator.isVisible());
    assert.ok(await previousInput.isDisabled() && await nextInput.isDisabled());
    await drawer.press('ArrowUp'); await drawer.press('ArrowDown');
    assert.equal(await drawer.inputValue(), '', 'empty history leaves the empty drawer unchanged');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    await page.waitForFunction(rows => view.term.rows < rows, initialRows); await idle();
    assert.ok(await drawer.evaluate(node => Math.abs(node.getBoundingClientRect().height - parseFloat(getComputedStyle(node).minHeight)) < 1), 'drawer opens at its CSS minimum height');
    assert.equal(await drawer.getAttribute('placeholder'), 'Enter: send · Ctrl+Enter: insert · Shift+Enter: new line');
    const drawerGrip = page.getByRole('separator', {name:'Resize terminal input', exact:true});
    const startHeight = (await drawer.boundingBox()).height;
    const startRows = await page.evaluate(() => view.term.rows), startResizes = resizeRequests.length;
    await drawer.fill('draft stays through resize');
    await page.evaluate(() => {
        window.drawerRefreshes = 0; window.originalRefresh = view.term.refresh;
        view.term.refresh = function(...args) { drawerRefreshes++; return originalRefresh.apply(this, args); };
    });
    let grip = await drawerGrip.boundingBox();
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2); await page.mouse.down();
    await page.evaluate(() => drawerRefreshes = 0);
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2 - 90, {steps:8});
    await page.waitForTimeout(300);
    assert.ok((await drawer.boundingBox()).height > startHeight + 80, 'drawer follows the drag');
    assert.equal(resizeRequests.length, startResizes, 'no PTY resize while dragging');
    assert.equal(await page.evaluate(() => view.term.rows), startRows);
    assert.equal(await page.evaluate(() => drawerRefreshes), 0, 'no explicit terminal redraw while dragging');
    await page.mouse.up();
    await page.waitForFunction(rows => view.term.rows < rows, startRows); await idle();
    assert.equal(resizeRequests.length, startResizes + 1, 'one PTY resize after release');
    const resizedHeight = (await drawer.boundingBox()).height;
    await toggle.click(); assert.equal(await drawerGrip.isVisible(), false);
    await toggle.click(); await page.waitForTimeout(250); await idle();
    assert.equal((await drawer.boundingBox()).height, resizedHeight, 'toggle remembers chosen height');
    assert.equal(await drawer.inputValue(), 'draft stays through resize');
    for (const cancel of ['Escape', 'pointercancel', 'blur']) {
        const before = resizeRequests.length;
        grip = await drawerGrip.boundingBox();
        await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2); await page.mouse.down();
        await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2 + 40, {steps:4});
        await page.waitForTimeout(150);
        if (cancel === 'Escape') await page.keyboard.press('Escape');
        else if (cancel === 'blur') await page.evaluate(() => window.dispatchEvent(new Event('blur')));
        else await drawerGrip.dispatchEvent('pointercancel', {pointerId:1});
        await page.mouse.up(); await page.waitForTimeout(250); await idle();
        assert.equal((await drawer.boundingBox()).height, resizedHeight, `${cancel} restores height`);
        assert.equal(resizeRequests.length, before, `${cancel} must not resize the PTY`);
    }
    await drawerGrip.focus(); await page.keyboard.press('Home'); await page.waitForTimeout(250); await idle();
    assert.equal((await drawer.boundingBox()).height, startHeight, 'keyboard minimum matches the opening height');
    await page.keyboard.press('End'); await page.waitForTimeout(250); await idle();
    assert.ok((await page.locator('.terminal-host').boundingBox()).height >= 39, 'maximum leaves terminal visible');
    await drawer.evaluate(node => node.style.height = '');
    await page.waitForTimeout(250); await idle();
    await page.evaluate(() => view.term.refresh = originalRefresh);
    console.log('PASS minimum-height drawer, drag preview without PTY resize/redraw, one release resize, retained height/draft, cancellation and keyboard bounds');
    await page.evaluate(() => view.term.scrollToTop());
    await drawer.fill('printf DRAWER_ONE'); await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelector('.xterm-rows').textContent.includes('DRAWER_ONE'));
    await idle();
    assert.equal(await drawer.inputValue(), '');
    assert.ok(await page.evaluate(() => view.term.buffer.active.viewportY === view.term.buffer.active.baseY));
    assert.ok(await drawer.evaluate(node => node === document.activeElement));
    await drawer.fill('printf DRAWER_TWO'); await page.keyboard.press('Control+Enter'); await idle();
    assert.equal(await drawer.inputValue(), '');
    await page.keyboard.press('Enter'); await idle();
    await page.waitForFunction(() => document.querySelector('.xterm-rows').textContent.includes('DRAWER_TWO'));
    await drawer.fill('draft'); await page.keyboard.press('Shift+Enter'); await page.keyboard.type('line two');
    assert.equal(await drawer.inputValue(), 'draft\nline two');
    const beforeHistory = sent.filter(Buffer.isBuffer).length;
    await previousInput.click();
    assert.equal(await drawer.inputValue(), 'printf DRAWER_TWO', 'Ctrl+Enter is remembered; empty Enter is not');
    assert.ok(await drawer.evaluate(node => node === document.activeElement && node.selectionStart === node.value.length));
    await page.keyboard.press('Control+A'); await page.keyboard.press('Delete');
    assert.equal(await drawer.inputValue(), '');
    assert.ok(await nextInput.isDisabled(), 'editing a recalled entry creates a live draft');
    await drawer.press('Control+z');
    assert.equal(await drawer.inputValue(), 'draft\nline two', 'undo restores the draft displaced by a recalled edit');
    await drawer.press('Control+Shift+z'); assert.equal(await drawer.inputValue(), '');
    await drawer.press('Control+z');
    await previousInput.click();
    assert.equal(await drawer.inputValue(), 'printf DRAWER_TWO', 'deleting a recalled copy cannot erase history');
    await previousInput.click();
    assert.equal(await drawer.inputValue(), 'printf DRAWER_ONE');
    assert.ok(await previousInput.isDisabled());
    const clickDisabled = async button => {
        const box = await button.boundingBox();
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        assert.ok(await drawer.evaluate(node => node === document.activeElement), 'disabled history arrows retain drawer focus');
    };
    await clickDisabled(previousInput);
    await nextInput.focus(); await page.keyboard.press('Enter');
    assert.equal(await drawer.inputValue(), 'printf DRAWER_TWO');
    await nextInput.click();
    assert.equal(await drawer.inputValue(), 'draft\nline two', 'newest position restores the live draft');
    assert.ok(await nextInput.isDisabled()); await clickDisabled(nextInput);
    assert.equal(sent.filter(Buffer.isBuffer).length, beforeHistory, 'browsing never sends terminal input');
    await previousInput.click(); await drawer.fill('printf EDITED_TWO');
    await previousInput.click();
    assert.equal(await drawer.inputValue(), 'printf DRAWER_TWO', 'editing never changes the sent entry');
    await nextInput.click(); assert.equal(await drawer.inputValue(), 'printf EDITED_TWO');
    await drawer.press('Enter'); await idle(); assert.equal(await drawer.inputValue(), '');
    await drawer.press('Control+z'); assert.equal(await drawer.inputValue(), 'printf EDITED_TWO', 'accepted sends remain undoable');
    await drawer.press('Control+y'); assert.equal(await drawer.inputValue(), '');
    await drawer.fill('draft\nline two');
    await previousInput.click(); await drawer.press('Enter'); await idle();
    assert.equal(await drawer.inputValue(), 'draft\nline two', 'resending history preserves the live draft');
    await previousInput.click();
    assert.equal(await drawer.inputValue(), 'printf EDITED_TWO');
    await previousInput.click();
    assert.equal(await drawer.inputValue(), 'printf DRAWER_TWO', 'consecutive repeats deduplicate and sent originals stay intact');
    await nextInput.click(); await nextInput.click();
    await drawer.press('End'); await page.keyboard.type('!');
    await previousInput.click(); await nextInput.click(); await drawer.press('Control+z');
    assert.equal(await drawer.inputValue(), 'draft\nline two', 'live undo survives history browsing');
    await previousInput.click();
    await page.evaluate(() => view.pasteFiles([{ path: '/tmp/file name', name: 'file name' }]));
    assert.ok((await drawer.inputValue()).includes("'/tmp/file name'"));
    await drawer.press('Control+z'); assert.equal(await drawer.inputValue(), 'draft\nline two', 'file-path insertion is undoable');
    await drawer.evaluate(node => node.dispatchEvent(new InputEvent('beforeinput', { inputType: 'historyRedo', cancelable: true })));
    assert.ok((await drawer.inputValue()).includes("'/tmp/file name'"));
    await drawer.evaluate(node => node.dispatchEvent(new InputEvent('beforeinput', { inputType: 'historyUndo', cancelable: true })));
    assert.equal(await drawer.inputValue(), 'draft\nline two');
    const ime = await context.newCDPSession(page);
    await drawer.press('End');
    await ime.send('Input.imeSetComposition', { text: '界', selectionStart: 1, selectionEnd: 1 });
    await ime.send('Input.imeSetComposition', { text: '界語', selectionStart: 2, selectionEnd: 2 });
    await ime.send('Input.insertText', { text: '界語' });
    assert.equal(await drawer.inputValue(), 'draft\nline two界語');
    await drawer.press('Control+z'); assert.equal(await drawer.inputValue(), 'draft\nline two', 'composition is one undo step');
    await ime.detach();
    const beforeIME = sent.filter(Buffer.isBuffer).length;
    await drawer.dispatchEvent('keydown', {key:'Enter', isComposing:true});
    assert.equal(sent.filter(Buffer.isBuffer).length, beforeIME);
    await toggle.click();
    assert.equal(await previousInput.isVisible(), false);
    assert.equal(await nextInput.isVisible(), false);
    assert.equal(await historySeparator.isVisible(), false);
    await toggle.click();
    assert.equal(await drawer.inputValue(), 'draft\nline two', 'toggle retains draft');
    const beforeRejected = sent.filter(Buffer.isBuffer).length;
    await drawer.fill('界'.repeat(100000)); await page.keyboard.press('Enter');
    assert.equal((await drawer.inputValue()).length, 100000, 'rejected paste preserves draft');
    assert.equal(sent.filter(Buffer.isBuffer).length, beforeRejected, 'rejected paste sends no Enter');
    await previousInput.click();
    assert.equal(await drawer.inputValue(), 'printf EDITED_TWO', 'rejected input never enters history');
    await nextInput.click();
    assert.equal((await drawer.inputValue()).length, 100000, 'rejected draft survives browsing');
    await drawer.fill('retained draft');
    await input("for i in $(seq 1 100); do printf 'RECOVERY_LINE_%s\\n' \"$i\"; done\n");
    await page.waitForFunction(() => Array.from({length:view.term.buffer.active.length}, (_,i) => view.term.buffer.active.getLine(i).translateToString(true)).includes('RECOVERY_LINE_100'));
    await idle();
    await page.evaluate(() => view.term.scrollToLine(20));
    await page.waitForTimeout(100);
    const beforeSnapshot = await page.evaluate(() => ({text: document.querySelector('.xterm-rows').textContent, viewport: view.term.buffer.active.viewportY}));
    holdOutput = true;
    const beforeReconnect = connections;
    await page.evaluate(() => {
        window.previousSocket = view.socket;
        // A detached row tree cannot be repaired by painting into the same renderer.
        window.oldRows = document.querySelector('.xterm-rows');
        view.term._core._renderService._isPaused = true;
        oldRows.replaceChildren();
    });
    assert.equal(await page.locator('.xterm-rows').textContent(), '');
    await page.getByRole('button', {name:'Reconnect terminal', exact:true}).click();
    await page.locator('#terminal[data-state=connecting]').waitFor();
    assert.equal(await rendering.count(), 0, 'reconnect does not cover a painted terminal');
    assert.equal(await page.locator('[data-action=reconnect-terminal]').getAttribute('aria-busy'), 'true');
    assert.equal(await page.locator('[data-action=reconnect-terminal]').getAttribute('title'), 'Loading...');
    assert.equal(await page.evaluate(() => oldRows.isConnected), false, 'manual reconnect replaces the broken renderer');
    assert.equal(await page.locator('.xterm-rows').textContent(), beforeSnapshot.text, 'last frame stays visible while waiting for the replacement snapshot');
    await page.waitForFunction(() => previousSocket.readyState === WebSocket.CLOSED && view.socket !== previousSocket);
    await drawer.focus(); await page.keyboard.press('Enter');
    assert.equal(await drawer.inputValue(), 'retained draft', 'disconnected send preserves draft');
    for (let i=0; !heldOutput.length && i<100; i++) await page.waitForTimeout(20);
    assert.ok(heldOutput.length);
    holdOutput = false; for (const message of heldOutput) client.send(message); heldOutput=[];
    await connected(); await idle();
    await rendering.waitFor({state:'detached'});
    assert.equal(connections, beforeReconnect + 1);
    assert.equal(await page.locator('[data-action=reconnect-terminal]').getAttribute('aria-busy'), 'false');
    assert.equal(await page.evaluate(() => view.term.buffer.active.viewportY), beforeSnapshot.viewport, 'snapshot recovery preserves intentional scrollback');
    assert.equal((await (await api(`/terminals/${info.id}`)).json()).pid, info.pid);
    assert.equal(await drawer.inputValue(), 'retained draft');
    await previousInput.click();
    assert.equal(await drawer.inputValue(), 'printf EDITED_TWO', 'history survives reconnect');
    await nextInput.click();
    assert.equal(await drawer.inputValue(), 'retained draft');
    console.log('PASS input history visibility/bounds, exact sent originals, editable recall, live draft, resend, deduplication and rejection/reconnect');
    console.log('PASS text history, no-resize popover, minimum-height input, send/paste/newline/IME, rejection and reconnect draft/PID preservation');

    // A real raw-mode TUI receives exact paste framing and Enter bytes.
    await drawer.fill('');
    const raw = `import os,tty,termios,hashlib
old=termios.tcgetattr(0)
try:
 tty.setraw(0)
 os.write(1,b'\\x1b[?1049h\\x1b[H\\x1b[?2004h\\x1b[31mTUI_TEXT_\\xe7\\x95\\x8c\\x1b[0m\\r\\n')
 data=b''
 while b'END_RAW' not in data: data+=os.read(0,65536)
 os.write(1,b'\\x1b[?2004l\\x1b[?1049l')
 os.write(1,('DRAWER_HASH_'+hashlib.sha256(data).hexdigest()+'\\r\\n').encode())
finally: termios.tcsetattr(0,termios.TCSANOW,old)
`;
    await input(`python3 -c "import base64;exec(base64.b64decode('${Buffer.from(raw).toString('base64')}'))"\n`);
    await page.waitForFunction(() => view.term.buffer.active.type === 'alternate' && view.term.modes.bracketedPasteMode);
    await textButton.click();
    assert.equal((await textContent.textContent()).trimEnd(), 'TUI_TEXT_界');
    await page.keyboard.press('Escape');
    const longInput = 'first\n界\n' + 'A long prompt with Unicode 🐧 and spaces.\n'.repeat(1000);
    for (const [text, key] of [[longInput, 'Enter'], ['second', 'Control+Enter']]) {
        await drawer.fill(text); await page.keyboard.press(key); await idle();
        assert.equal(await drawer.inputValue(), '');
    }
    await previousInput.click(); await previousInput.click();
    assert.equal(await drawer.inputValue(), longInput, 'history preserves long Unicode text and original newlines without paste framing');
    await nextInput.click(); await nextInput.click();
    const caret = () => drawer.evaluate(node => node.selectionStart);
    const beforeArrowHistory = sent.filter(Buffer.isBuffer).length;
    for (const width of [800, 320]) {
        await page.locator('#terminal').evaluate((node, width) => node.style.width = `${width}px`, width);
        await idle();
        for (const draft of ['single line', 'first line\nmiddle line\nlast line', 'wrapped words 🐧 '.repeat(20)]) {
            await drawer.fill(draft);
            let position = await caret(), steps = 0;
            while (position > 0) {
                await drawer.press('ArrowUp');
                assert.equal(await drawer.inputValue(), draft, 'Up navigates text before recalling history');
                const next = await caret(); assert.ok(next < position); position = next; steps++;
            }
            if (draft.startsWith('wrapped')) assert.ok(steps > 1, 'soft-wrapped rows remain navigable');
            await drawer.press('ArrowUp');
            assert.equal(await drawer.inputValue(), 'second'); assert.equal(await caret(), 0);
            await drawer.press('ArrowUp');
            assert.equal(await drawer.inputValue(), longInput); assert.equal(await caret(), 0);
            assert.equal(await drawer.evaluate(node => node.scrollTop), 0, 'recalled start is visible');
            await drawer.press('Control+End'); await drawer.press('ArrowLeft');
            await drawer.press('ArrowDown');
            assert.equal(await drawer.inputValue(), longInput, 'Down reaches the end before recalling history');
            assert.equal(await caret(), longInput.length);
            await drawer.press('ArrowDown');
            assert.equal(await drawer.inputValue(), 'second'); assert.equal(await caret(), 'second'.length);
            await drawer.press('ArrowDown');
            assert.equal(await drawer.inputValue(), draft); assert.equal(await caret(), 0, 'draft restores its saved caret');
            position = 0;
            while (position < draft.length) {
                await drawer.press('ArrowDown');
                assert.equal(await drawer.inputValue(), draft);
                const next = await caret(); assert.ok(next > position); position = next;
            }
            await drawer.press('ArrowDown');
            assert.equal(await drawer.inputValue(), draft, 'newest history boundary preserves the draft');
        }
    }
    await page.locator('#terminal').evaluate(node => node.style.width = '800px');
    await drawer.fill('held draft');
    await page.keyboard.down('ArrowUp'); await page.keyboard.down('ArrowUp'); await page.keyboard.up('ArrowUp');
    assert.equal(await drawer.inputValue(), 'held draft', 'held Up cannot cross from text into history');
    assert.equal(await caret(), 0);
    await drawer.press('ArrowUp'); assert.equal(await drawer.inputValue(), 'second');
    for (const key of ['ArrowUp', 'ArrowDown']) {
        for (const modifier of ['Shift', 'Control', 'Alt', 'Meta']) {
            await drawer.evaluate((node, key) => {
                const position = key === 'ArrowUp' ? 0 : node.value.length; node.setSelectionRange(position, position);
            }, key);
            await drawer.press(`${modifier}+${key}`);
            assert.equal(await drawer.inputValue(), 'second', `${modifier}+${key} preserves history`);
        }
        for (const guard of [{isComposing:true}, {keyCode:229}, {repeat:true}]) {
            await drawer.evaluate((node, key) => {
                const position = key === 'ArrowUp' ? 0 : node.value.length; node.setSelectionRange(position, position);
            }, key);
            await drawer.dispatchEvent('keydown', {key, ...guard});
            assert.equal(await drawer.inputValue(), 'second', 'IME and repeated arrows preserve history');
        }
        await drawer.selectText(); await drawer.press(key);
        assert.equal(await drawer.inputValue(), 'second', 'selection collapses without recalling history');
    }
    await drawer.evaluate(node => node.setSelectionRange(3, 3));
    await page.keyboard.down('ArrowDown'); await page.keyboard.down('ArrowDown'); await page.keyboard.up('ArrowDown');
    assert.equal(await drawer.inputValue(), 'second', 'held Down cannot cross from text into history');
    assert.equal(await caret(), 'second'.length);
    await drawer.press('ArrowDown');
    assert.equal(await drawer.inputValue(), 'held draft'); assert.equal(await caret(), 0);
    assert.equal(sent.filter(Buffer.isBuffer).length, beforeArrowHistory, 'arrow navigation never sends PTY input');
    console.log('PASS drawer arrows preserve native multiline/wrapped navigation, exact boundaries, draft/caret, modifiers, selection, IME and held keys');
    const beforeMeta = sent.length;
    await drawer.fill('keep this draft'); await page.keyboard.press('Meta+Enter'); await idle();
    assert.equal(sent.length, beforeMeta, 'Command+Enter sends no terminal input');
    assert.ok((await drawer.inputValue()).includes('keep this draft'), 'Command+Enter preserves the draft');
    const recent = Array.from({length:52}, (_, i) => `history ${i}`);
    for (const text of recent) { await drawer.fill(text); await drawer.press('Control+Enter'); await idle(); }
    await drawer.fill('live draft after history fills');
    await drawer.press('Control+Home');
    const beforeBoundedHistory = sent.filter(Buffer.isBuffer).length;
    for (let i = 0; i < 51; i++) await drawer.press('ArrowUp');
    assert.equal(await drawer.inputValue(), recent[2], 'only the last 50 sent entries are retained');
    assert.ok(await previousInput.isDisabled());
    await drawer.press('ArrowDown'); assert.equal(await drawer.inputValue(), recent[2], 'first Down reaches the end');
    for (let i = 0; i < 50; i++) await drawer.press('ArrowDown');
    assert.equal(await drawer.inputValue(), 'live draft after history fills');
    assert.ok(await nextInput.isDisabled());
    assert.equal(sent.filter(Buffer.isBuffer).length, beforeBoundedHistory);
    const bytes = '\x1b[200~' + longInput.replace(/\n/g, '\r') + '\x1b[201~\r\x1b[200~second\x1b[201~' + recent.map(text => '\x1b[200~' + text + '\x1b[201~').join('') + 'END_RAW';
    await input('END_RAW');
    await page.waitForFunction(hash => document.querySelector('.xterm-rows').textContent.includes('DRAWER_HASH_'+hash), createHash('sha256').update(bytes).digest('hex'));
    console.log('PASS plain-text TUI snapshot, recoverable long Unicode paste, bounded input history, exact bracketed-paste bytes and ignored Command+Enter');
    await input(`python3 -c 'import sys; cols=int(sys.argv[1]); sys.stdout.write("".join(f"\\x1b[48;5;{16+i%216}m{i:05d}{chr(32)*(cols-5)}\\x1b[0m\\r\\n" for i in range(1,6001))+"REFRESH_READY\\n")' "$COLUMNS"\n`);
    // Bulk scrollback checks validate recovery; terminal-latency.mjs owns the interactive timing budget.
    await page.waitForFunction(() => Array.from({length:view.term.buffer.active.length}, (_,i) => view.term.buffer.active.getLine(i).translateToString(true)).includes('REFRESH_READY'), undefined, {timeout:120000});
    await idle();
    const beforeHeavyReconnect = connections;
    await page.evaluate(async () => {
        await new Promise(resolve => view.term.write('\r\nLOCAL_STALE_RENDERER\r\n', resolve));
        window.recoveryFrames = [];
        window.refreshStarted = performance.now();
        document.querySelector('button[aria-label="Reconnect terminal"]').click();
        const frame = () => {
            recoveryFrames.push({loading: !!document.querySelector('.terminal-rendering'), text: document.querySelector('.xterm-rows').textContent});
            if (!view.ready) requestAnimationFrame(frame);
            else window.refreshFinished = performance.now();
        };
        requestAnimationFrame(frame);
    });
    await connected(); await rendering.waitFor({state:'detached'});
    await page.waitForFunction(() => window.refreshFinished !== undefined);
    assert.equal(connections, beforeHeavyReconnect + 1);
    assert.ok(await page.evaluate(() => recoveryFrames.length > 0 && recoveryFrames.every(frame => !frame.loading && frame.text.trim())), 'large snapshot recovery never covers or blanks the terminal');
    const restored = await page.evaluate(() => Array.from({length:view.term.buffer.active.length}, (_,i) => view.term.buffer.active.getLine(i).translateToString(true)).join('\n'));
    assert.ok(restored.includes('06000') && restored.includes('REFRESH_READY') && !restored.includes('LOCAL_STALE_RENDERER'));
    assert.equal((await (await api(`/terminals/${info.id}`)).json()).pid, info.pid);
    console.log('PASS 6,000 colored lines: real socket replacement, uninterrupted visible rows and clean snapshot restoration with the same PID');
    for (const width of [800, 320]) for (const theme of ['dark', 'light']) {
        await page.setViewportSize({width:width+16, height:650});
        await page.evaluate(({width, theme}) => {
            document.querySelector('#terminal').style.width = `${width}px`;
            document.documentElement.dataset.theme = theme;
            document.body.classList.toggle('compact', width === 320);
        }, {width, theme});
        await drawer.fill('one\ntwo\nthree\nfour\nfive\nsix\nseven');
        await page.waitForTimeout(250); await idle();
        assert.ok(await drawer.evaluate(node => Math.abs(node.getBoundingClientRect().height - parseFloat(getComputedStyle(node).minHeight)) < 1), 'desktop/compact drawer defaults to its CSS minimum height');
        assert.ok(await drawer.evaluate(node => node.scrollHeight > node.clientHeight), 'overflowing input scrolls');
        if (width === 320 && theme === 'dark') {
            const touch = await context.newCDPSession(page), before = resizeRequests.length;
            const rows = await page.evaluate(() => view.term.rows), bounds = await drawerGrip.boundingBox();
            const point = {x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2};
            await touch.send('Input.dispatchTouchEvent', {type:'touchStart', touchPoints:[point]});
            await touch.send('Input.dispatchTouchEvent', {type:'touchMove', touchPoints:[{...point, y:point.y - 55}]});
            await page.waitForTimeout(250);
            assert.equal(resizeRequests.length, before, 'touch preview does not resize PTY');
            await touch.send('Input.dispatchTouchEvent', {type:'touchEnd', touchPoints:[]});
            await page.waitForFunction(rows => view.term.rows < rows, rows); await idle();
            assert.equal(resizeRequests.length, before + 1);
            await page.locator('#terminal').screenshot({path:'test-results/terminal-drawer-touch.png'});
            await drawer.evaluate(node => node.style.height = '');
            await page.waitForTimeout(250); await idle(); await touch.detach();
        }
        assert.ok(await page.locator('.terminal-footer').evaluate(node => node.scrollWidth <= node.clientWidth));
        await page.locator('#terminal').screenshot({path:`test-results/terminal-footer-${width}-${theme}.png`});
        await textButton.click();
        for (const control of [textButton, toggle]) {
            assert.equal(await control.getAttribute('aria-expanded'), 'true');
            await page.waitForFunction(label => getComputedStyle(document.querySelector(`.terminal-footer button[aria-label="${label}"]`)).backgroundColor !== 'rgba(0, 0, 0, 0)', await control.getAttribute('aria-label'));
        }
        assert.equal(await textContent.evaluate(() => window.getSelection().toString().length), 0);
        assert.ok(await textContent.evaluate((node, line) => Math.abs(node.scrollTop - line * parseFloat(getComputedStyle(node).lineHeight)) <= 1, await page.evaluate(() => view.term.buffer.active.viewportY)), 'desktop/mobile opening preserves the terminal scroll position');
        const shades = await textContent.evaluate(node => {
            const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d');
            const shade = color => { ctx.fillStyle = color; ctx.fillRect(0,0,1,1); return [...ctx.getImageData(0,0,1,1).data].slice(0,3).reduce((a,b)=>a+b); };
            return [shade(getComputedStyle(node).backgroundColor), shade(getComputedStyle(document.documentElement).getPropertyValue('--bg'))];
        });
        assert.ok(theme === 'dark' ? shades[0] > shades[1] : shades[0] < shades[1], 'static surface reduces contrast in both themes');
        const box = await page.locator('.terminal-text').boundingBox();
        assert.ok(box.x >= 0 && box.x + box.width <= width+16 && box.y + box.height <= 650);
        assert.deepEqual(box, await page.locator('.terminal-host').boundingBox(), 'text overlays the exact terminal rectangle');
        const geometry = await textContent.evaluate(node => ({font:[getComputedStyle(node).fontFamily, getComputedStyle(node).fontSize, getComputedStyle(node).lineHeight], width:node.clientWidth, scrollWidth:node.scrollWidth}));
        assert.deepEqual(geometry.font, await page.locator('.xterm-rows').evaluate(node => [getComputedStyle(node).fontFamily, getComputedStyle(node).fontSize, `${node.firstElementChild.getBoundingClientRect().height}px`]));
        assert.equal(await textContent.evaluate(node => getComputedStyle(node).whiteSpace), 'pre', 'browser wrapping is disabled');
        assert.equal(await textContent.evaluate(node => getComputedStyle(node).overflowX), 'hidden', 'font rounding does not show a horizontal scrollbar');
        assert.equal(await textContent.evaluate(node => node.offsetHeight - node.clientHeight), 0, 'horizontal scrollbar reserves no vertical space');
        assert.equal(await textContent.textContent(), await page.evaluate(() => Array.from({length:view.term.buffer.active.length}, (_,i) => view.term.buffer.active.getLine(i).translateToString(false)).join('\n')), 'desktop/mobile text preserves terminal rows exactly');
        const rowHeight = await textContent.evaluate(node => {
            const range = document.createRange();
            const start = node.textContent.indexOf('\n') + 1;
            range.setStart(node.firstChild, 0); range.setEnd(node.firstChild, 1);
            const first = range.getBoundingClientRect().top;
            range.setStart(node.firstChild, start); range.setEnd(node.firstChild, start + 1);
            return [range.getBoundingClientRect().top - first, parseFloat(getComputedStyle(node).lineHeight)];
        });
        assert.equal(rowHeight[0], rowHeight[1], 'each buffer row occupies exactly one rendered line');
        for (const key of ['Control+a', 'Meta+a', 'Control+a']) {
            await textContent.click({position:{x:40,y:30}});
            await page.keyboard.press(key);
            assert.deepEqual(await textContent.evaluate(node => [window.getSelection().toString(), document.activeElement === node]), [await textContent.textContent(), true]);
            await page.keyboard.press('Control+c');
            assert.equal(await page.evaluate(() => navigator.clipboard.readText()), await textContent.textContent(), 'copy contains the field only after repeated click/select-all');
        }
        await page.screenshot({path:`test-results/terminal-text-${width}-${theme}.png`});
        await page.keyboard.press('Escape');
    }
    await toggle.click();
    await drawer.waitFor({state:'hidden'});
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    // The guardian can finish and close the socket before xterm drains its last write.
    await page.evaluate(async () => {
        await view.displayQueue;
        const write = view.term.write.bind(view.term);
        view.term.write = (data, callback) => {
            view.term.write = write;
            window.finishExitDraw = () => write(data, callback);
        };
    });
    closeOnExit = true;
    await input("printf 'FINAL_%s\\n' ARCHIVE; sleep 0.3; exit\n");
    await page.waitForFunction(() => window.finishExitDraw && !view.socket && view.ended);
    await page.evaluate(async () => { finishExitDraw(); await view.displayQueue; });
    await page.locator('.terminal-archive pre').filter({hasText:'FINAL_ARCHIVE'}).waitFor({timeout:10000});
    console.log('PASS exit before the final renderer callback still opens the complete archive');
    assert.deepEqual(errors, []);
    await page.evaluate(()=>view.dispose());
} finally {
    await context.close();
    const cleanup = await browser.newContext({ignoreHTTPSErrors:true});
    await cleanup.request.post(base+'/api/login',{data:{username:user,password},headers:{'X-Tuxee-Client':'web'}});
    const me=await (await cleanup.request.get(base+'/api/me')).json();
    for(const id of terminals) await cleanup.request.delete(base+'/api/terminals/'+id,{headers:{'X-Tuxee-CSRF':me.csrf,'X-Tuxee-Client':'web'}});
    await browser.close();
}
