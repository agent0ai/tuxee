import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { build } from 'esbuild';

await mkdir('.test-state', { recursive: true });
await build({ stdin: { contents: `
    export { TerminalEngine } from './web/terminal/engine';
    export { restoreTerminal, indexHeadlessMarkers, beginHistory, restoreHistory, validateSnapshot, decodePackedSnapshot } from './web/terminal/state';
`, resolveDir: process.cwd() }, bundle: true, platform: 'node', format: 'esm', outfile: '.test-state/terminal-state.mjs' });
const { TerminalEngine, restoreTerminal, indexHeadlessMarkers, beginHistory, restoreHistory, validateSnapshot, decodePackedSnapshot } = await import('../.test-state/terminal-state.mjs');
const encode = text => new TextEncoder().encode(text);
const engine = new TerminalEngine({ columns: 80, rows: 24 });
let base;
try {
    await engine.apply({ data: encode('Snapshot validation fixture\r\n') });
    base = await engine.capture();
} finally { await engine.close(); }
assert.deepEqual(base, JSON.parse(JSON.stringify(base)), 'capture returns plain JSON without undefined fields');
assert.doesNotThrow(() => validateSnapshot(base));

// Compare the Goja marker index with unmodified xterm, including buffer
// replacement during restore, shared link IDs, resizing, trims and disposal.
const indexed = new TerminalEngine({columns: 12, rows: 4});
const original = new TerminalEngine({columns: 12, rows: 4});
indexHeadlessMarkers(indexed.terminal);
const link = id => `\x1b]8;${id};https://example.invalid\x1b\\abc界\x1b]8;;\x1b\\`;
try {
    for (const part of [(link('') + link('id=x') + '\r\n').repeat(16), 6, 18, '\x1b[2J',
        link('id=x') + '\x1b[?1049h' + link(''), 'restore', '\x1b[?1049l', '\x1b[3J',
        '\x1bc' + (link('') + '\r\n').repeat(10), 'trim', (link('id=y') + '\r\n').repeat(20), link('') + '\x1b[2K', 'clear']) {
        for (const e of [indexed, original]) {
            if (part === 'restore') restoreTerminal(e.terminal, await e.capture());
            else if (part === 'trim') e.terminal.options.scrollback = 3;
            else if (part === 'clear') e.terminal._core._bufferService.buffers.normal.clearAllMarkers();
            else await e.apply(typeof part === 'number' ? {size:{columns:part, rows:4}} : {data:encode(part)});
        }
        assert.deepEqual(await indexed.capture(), await original.capture());
    }
} finally { await indexed.close(); await original.close(); }

// TXR1: one styled wide glyph, ASCII, implicit default padding and a wrapped row.
function packed(row, change = () => {}) {
    const snapshot = structuredClone(base);
    snapshot.normal.lines = [];
    change(snapshot);
    const footer = encode(JSON.stringify({type:'snapshot',sequence:1,snapshot}));
    const out = Buffer.concat([Buffer.from('TXR1'), Buffer.from([row.length, 0, ...row, 0, 128]), Buffer.alloc(44), footer, Buffer.alloc(4)]);
    out.writeUInt32LE(footer.length, out.length - 4);
    return out.buffer.slice(out.byteOffset, out.byteOffset + out.length);
}
const wide = [128, 1,0,0,1, 0,0,0,0, 129, 0xcc,0xea,1, 129,0x80,0x80,0x44, 65];
const decoded = decodePackedSnapshot(packed(wide)).snapshot;
validateSnapshot(decoded);
assert.equal(decoded.normal.lines[1].wrapped, true);
assert.deepEqual([...decoded.normal.lines[0].data.slice(0,12)], [0x800000 + 0x754c,0x1000001,0,0,0x1000001,0,0x400041,0x1000001,0,0x400000,0,0]);
for (const bad of [[65,129,128,128,68],wide.slice(0,13),[129,129,6],[128],[129],[129,128,128,68],[129,255,255,255],[128,0,0,0,255,0,0,0,0,65],[1],[130],Array(81).fill(65)]) {
    assert.throws(() => decodePackedSnapshot(packed(bad)));
}
assert.throws(() => decodePackedSnapshot(packed([], s => s.normal.geometry.ybase = 5001)));
assert.throws(() => decodePackedSnapshot(packed([]).slice(0,-1)));
const packedEngine = new TerminalEngine({columns:80,rows:24});
try {
    restoreTerminal(packedEngine.terminal, decoded);
    assert.equal(packedEngine.terminal.buffer.active.getLine(0).translateToString(true), '界A');
    const screen = packed(wide, s => s.normal.geometry.ybase = s.normal.geometry.ydisp = 2);
    new Uint8Array(screen)[3] = 50;
    const event = decodePackedSnapshot(screen);
    assert.equal(event.historyRows, 2);
    restoreTerminal(packedEngine.terminal, event.snapshot, false, event.historyRows);
    const buffer = packedEngine.terminal.buffer.active;
    assert.equal(buffer.getLine(2).translateToString(true), '界A');
    const history = Uint8Array.of(...encode('TXH2'), wide.length, 0, ...wide, 1, 128, 66).buffer;
    const reserved = packedEngine.terminal._core._bufferService.buffers.normal.lines.get(0)._data;
    const broken = history.slice(0);
    new Uint8Array(broken)[broken.byteLength - 1] = 129;
    assert.throws(() => restoreHistory(packedEngine.terminal, broken, 2));
    assert.throws(() => restoreHistory(packedEngine.terminal, history.slice(0,-1), 2));
    assert.throws(() => restoreHistory(packedEngine.terminal, history, 3));
    assert.equal(buffer.getLine(0).translateToString(true), '');
    restoreHistory(packedEngine.terminal, history, 2);
    assert.equal(packedEngine.terminal._core._bufferService.buffers.normal.lines.get(0)._data, reserved);
    assert.equal(buffer.getLine(0).translateToString(true), '界A');
    assert.equal(buffer.getLine(1).translateToString(true), 'B');
    assert.equal(buffer.getLine(1).isWrapped, true);
    assert.equal(buffer.viewportY, 2);
    new Uint8Array(screen)[3] = 51;
    const chunked = decodePackedSnapshot(screen);
    assert.equal(chunked.chunked, true);
    restoreTerminal(packedEngine.terminal, chunked.snapshot, false, 2);
    const pending = beginHistory(packedEngine.terminal, 2);
    const chunk = Uint8Array.of(...encode('TXH3'), ...new Uint8Array(7), 2, 0, 2, ...new Uint8Array(history, 4)).buffer;
    assert.throws(() => pending.append(chunk.slice(0, -1)));
    assert.equal(buffer.getLine(0).translateToString(true), '');
    const lines = packedEngine.terminal._core._bufferService.buffers.normal.lines;
    lines.maxLength = lines.length;
    await packedEngine.apply({data:encode('\x1b[24;1H\r\nLIVE')});
    pending.append(chunk);
    assert.equal(buffer.getLine(0).translateToString(true), 'B');
    assert.equal(buffer.getLine(1).translateToString(true), '界A');
    assert.equal(buffer.getLine(buffer.length - 1).translateToString(true), 'LIVE');
    assert.throws(() => pending.append(chunk));
} finally { await packedEngine.close(); }

for (const value of [-1, 2 ** 32, 0.5, NaN, Infinity, undefined, null, true, '0', {}, [], 1n]) {
    const snapshot = structuredClone(base);
    snapshot.normal.lines[0].data[0] = value;
    assert.throws(() => validateSnapshot(snapshot), `reject invalid cell ${String(value)}`);
}
for (const value of [0, -0, 0xffff_ffff]) {
    const snapshot = structuredClone(base);
    snapshot.normal.lines[0].data[0] = value;
    assert.doesNotThrow(() => validateSnapshot(snapshot));
}
// xterm omits undefined IDs in JSON; nonstandard restored fields must
// round trip without sharing nested state with either capture.
const linkFixture = new TerminalEngine({ columns: 80, rows: 24 });
try {
    await linkFixture.apply({ data: encode(link('') + link('id=x')) });
    const saved = await linkFixture.capture();
    assert.deepEqual(saved.links.map(({data}) => data), [
        {uri: 'https://example.invalid'}, {id: 'x', uri: 'https://example.invalid'},
    ]);
    const entry = linkFixture.terminal._core._oscLinkService._dataByLinkId.get(saved.links[0].id);
    const uri = entry.data.uri;
    entry.data.uri = 'x'.repeat(12 << 20);
    await assert.rejects(linkFixture.capture(true), /terminalStateExceedsTextBounds/);
    entry.data.uri = uri;
    const id = entry.id;
    entry.id = 1.5;
    await assert.rejects(linkFixture.capture(true), /invalidTerminalStateNumber/);
    entry.id = id;
    saved.links[1].data.extension = { retained: true };
    restoreTerminal(linkFixture.terminal, saved);
    const typed = await linkFixture.capture(true);
    assert.deepEqual(typed.links, saved.links);
    linkFixture.terminal._core._oscLinkService._dataByLinkId.get(saved.links[1].id).data.extension.retained = false;
    assert.equal(typed.links[1].data.extension.retained, true);
    linkFixture.terminal._core._oscLinkService._dataByLinkId.get(saved.links[1].id).data.extension.prototype = {};
    await assert.rejects(linkFixture.capture(true), /invalidTerminalStateKey/);
} finally { await linkFixture.close(); }

const special = new TerminalEngine({ columns: 80, rows: 24 });
try {
    const line = special.terminal._core._bufferService.buffers.normal.lines.get(0);
    for (const key of ['__proto__', 'constructor', 'prototype']) {
        line._extendedAttrs = { [key]: { _ext: 1, _urlId: 0 } };
        await assert.rejects(special.capture(true));
        line._extendedAttrs = {};
        line._combined = { [key]: 'bad' };
        await assert.rejects(special.capture(true));
        line._combined = {};
    }
    line._combined = { 0: 'x'.repeat(12 << 20) };
    await assert.rejects(special.capture(true), /terminalStateExceedsTextBounds/);
    line._combined = {};
    line._extendedAttrs = { 0: { _ext: -1, _urlId: 0 } };
    await assert.rejects(special.capture(true));
} finally { await special.close(); }

const invalid = [
    ['combined special key', s => s.normal.lines[0].combined = { ['__proto__']: 'x' }],
    ['extended special key', s => s.normal.lines[0].extended = { ['__proto__']: { ext: 1, url: 0 } }],
    ['nested forbidden key', s => s.normal.lines[0].extended = { 0: { ext: 1, url: 0, prototype: {} } }],
    ['sparse first cell', s => { delete s.normal.lines[0].data[0]; }],
    ['sparse last cell', s => { delete s.normal.lines[0].data[239]; }],
    ['cell count', s => s.normal.lines[0].data.pop()],
    ['line length', s => s.normal.lines[0].length = 501],
    ['history bound', s => s.normal.lines = Array(6000).fill(s.normal.lines[0])],
    ['cursor bound', s => s.normal.geometry.x = -1],
    ['wrapped flag', s => s.normal.lines[0].wrapped = 1],
    ['combined text', s => s.normal.lines[0].combined['0'] = 4],
    ['extended attributes', s => s.normal.lines[0].extended['0'] = { ext: -1, url: 0 }],
    ['parser state', s => s.utf8Interim = []],
    ['palette', s => s.palette.colors = []],
    ['forbidden key', s => s.extra = { constructor: 0 }],
    ['nonplain metadata', s => s.extra = new Date()],
    ['text budget', s => s.extra = 'x'.repeat((12 << 20) + 1)],
    ['cell node budget', s => s.extra = Array(13000).fill(s.normal.lines[0].data)],
    ['cell depth budget', s => {
        let cursor = s;
        for (let i = 0; i < 32; i++) cursor = cursor.extra = {};
        cursor.extra = s.normal.lines[0].data;
    }],
];
for (const [name, edit] of invalid) {
    const snapshot = structuredClone(base); edit(snapshot);
    assert.throws(() => validateSnapshot(snapshot), name);
}
console.log('PASS snapshot cell validation, sparse entries, metadata and structural/text bounds');

const fixtures = [
    [encode('\x1b[31mcolor\x1b[0m\x1b(0lqqk\x1b7\x1b(B\x1b]2;partial'), encode(' title\x1b\\\x1b8qq\x1b(B\r\nfinish')],
    [new Uint8Array([...encode('unicode '), 0xf0, 0x9f]), new Uint8Array([0x91, 0x8b, ...encode(' e\u0301\r\n')])],
    [encode('\x1b]8;;https://example.invalid\x1b\\linked\x1b]8;;\x1b\\\x1b[?1049h\x1b[3;'), encode('9Halt\x1b[?1049l\x1b]4;2;rgb:11/22/33\x1b\\done')],
    [encode('\x1bP1;2qpartial'), encode(' data\x1b\\after DCS')],
];
for (const [start, tail] of fixtures) {
    const source = new TerminalEngine({ columns: 80, rows: 24 });
    const restored = new TerminalEngine({ columns: 80, rows: 24 });
    try {
        await source.apply({ data: start });
        const snapshot = await source.capture(), before = structuredClone(snapshot);
        assert.deepEqual(snapshot, JSON.parse(JSON.stringify(snapshot)));
        const typed = await source.capture(true), detached = structuredClone(typed);
        await source.apply({ data: tail });
        assert.deepEqual(typed, detached);
        assert.deepEqual(snapshot, before, 'later output cannot mutate a captured snapshot');
        restoreTerminal(restored.terminal, snapshot);
        await restored.apply({ data: tail });
        assert.deepEqual(await restored.capture(), await source.capture(), 'restored parsing must continue identically');
    } finally { await source.close(); await restored.close(); }
}
console.log('PASS detached snapshots and Unicode/OSC/CSI/DCS, charset, link, palette and alternate-screen continuation');
