import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
await mkdir('.test-state', { recursive: true });
await build({ entryPoints: ['web/model.ts'], bundle: true, platform: 'node', format: 'esm', outfile: '.test-state/model.mjs' });
const { directoryPath, newWorkspace, cloneWorkspace, orientWorkspace, newPanel, split, validGrid, addCompact, place, gridDrop, screenSnap, dropLayout, rearrange, cycleLayout, expandPanel, expandAfterClose } = await import('../.test-state/model.mjs');
for (const [path, expected] of [[undefined, '/home/test'], ['', '/home/test'], ['~', '/home/test'], ['~/projects with spaces', '/home/test/projects with spaces'], ['/tmp/', '/tmp'], ['/', '/']]) assert.equal(directoryPath(path, '/home/test'), expected);
for (const path of ['relative', '~other', '/tmp/\0']) assert.throws(() => directoryPath(path, '/home/test'));
for (const [width, height, columns, rows, count] of [[1024, 768, 4, 2, 2], [1280, 800, 4, 2, 3], [1440, 1000, 4, 2, 3], [1920, 1080, 4, 2, 4], [2560, 1080, 4, 2, 4], [5120, 1440, 4, 2, 4], [900, 1200, 2, 4, 2], [390, 844, 2, 4, 2], [844, 390, 4, 2, 2], [1000, 1000, 4, 2, 2]]) {
    const ws = newWorkspace('test', '/home/test', width, height);
    assert.equal(ws.columns, columns);
    assert.equal(ws.rows, rows);
    assert.equal(ws.panels.length, count);
    assert.deepEqual(ws.panels.filter(panel => panel.kind === 'files').map(panel => panel.path), count >= 3 ? ['/home/test', '/'] : ['/home/test']);
    if (count === 3) assert.deepEqual(ws.panels.map(({ kind, x, y, w, h }) => [kind, x, y, w, h]), [
        ['files', 0, 0, 2, 1], ['files', 0, 1, 2, 1], ['terminal', 2, 0, 2, 2],
    ]);
    assert.ok(ws.panels.filter(panel => panel.kind === 'terminal').every(panel => panel.path === '/home/test'));
    assert.ok(validGrid(ws));
    while (addCompact(ws, newPanel('terminal', '/home/test')))
        assert.ok(validGrid(ws));
    assert.equal(ws.panels.length, columns * rows);
    assert.equal(addCompact(ws, newPanel('files', '/')), false);
}
assert.deepEqual(newWorkspace('root', '/root', 2560, 1080).panels.filter(panel => panel.kind === 'files').map(panel => panel.path), ['/root', '/']);
for (const [width, height] of [[1440, 1000], [390, 844]]) for (const mode of [0, 1, 2, 3]) {
    const source = newWorkspace('Same name', '/old', width, height);
    source.defaultDirectory = '~/project';
    while (source.panels.length < 8) addCompact(source, newPanel('terminal', '/old'));
    source.panels[0].path = '/browsed'; source.panels[0].pinned = true;
    source.panels.filter(p => p.kind === 'terminal').forEach(p => p.terminal = `session-${p.id}`);
    source.active = source.panels.at(-1).id;
    for (let i = 0; i < mode; i++) cycleLayout(source, width, height);
    const before = structuredClone(source), copy = cloneWorkspace(source, '/home/test/project', [source]);
    assert.equal(copy.name, 'Same name 2'); assert.equal(copy.defaultDirectory, source.defaultDirectory);
    assert.equal(new Set([source.id, copy.id, ...source.panels.map(p => p.id), ...copy.panels.map(p => p.id)]).size, 18);
    assert.ok(validGrid(copy)); assert.equal(copy.active, copy.panels.at(-1).id);
    assert.deepEqual(copy.panels.map(({ kind, x, y, w, h }) => [kind, x, y, w, h]), source.panels.map(({ kind, x, y, w, h }) => [kind, x, y, w, h]));
    assert.equal(copy.panels[0].path, '/browsed'); assert.equal(copy.panels[0].pinned, true);
    assert.ok(copy.panels.filter(p => p.kind === 'terminal').every(p => p.path === '/home/test/project' && !p.terminal));
    if (mode) {
        assert.equal(copy.layout.mode, mode);
        assert.deepEqual(copy.layout.custom.map(p => p.id), copy.panels.map(p => p.id));
        while (copy.layout) cycleLayout(copy, width, height);
        assert.deepEqual(copy.panels.map(({ x, y, w, h }) => [x, y, w, h]), source.layout.custom.map(({ x, y, w, h }) => [x, y, w, h]));
    }
    copy.panels[0].path = '/changed'; orientWorkspace(copy, height, width);
    assert.deepEqual(source, before, 'clone edits and orientation never change the source');
}
const emptyClone = cloneWorkspace({ id: 'empty', name: 'Empty', columns: 4, rows: 2, panels: [], active: '' }, '/home/test', []);
assert.ok(validGrid(emptyClone)); assert.equal(emptyClone.active, ''); assert.equal(emptyClone.defaultDirectory, undefined);
for (const [name, occupied, expected] of [
    ['Project', [], 'Project 2'],
    ['Project', ['Project 2', 'Project 3', 'Project 5'], 'Project 4'],
    ['Project 2', [], 'Project 3'],
    ['Project 2', ['Project 3', 'Project 4'], 'Project 5'],
    ['Project 9', ['Project 10'], 'Project 11'],
    ['Project 0', [], 'Project 1'],
    ['Project 009', [], 'Project 10'],
    ['Project2', [], 'Project2 2'],
    ['Project 2 notes', [], 'Project 2 notes 2'],
    ['Project 2.5', [], 'Project 2.5 2'],
    ['Project  2', [], 'Project  3'],
    ['Project 2 ', [], 'Project 2  2'],
    ['Plocha žluťoučká', [], 'Plocha žluťoučká 2'],
    ['Project 9007199254740992', ['Project 9007199254740993'], 'Project 9007199254740994'],
    ['x'.repeat(58), [], 'x'.repeat(58) + ' 2'],
    ['x'.repeat(59), [], 'x'.repeat(59)],
    ['x'.repeat(60), [], 'x'.repeat(60)],
    ['ž'.repeat(29), [], 'ž'.repeat(29) + ' 2'],
    ['ž'.repeat(30), [], 'ž'.repeat(30)],
    ['x'.repeat(58) + ' 8', ['x'.repeat(58) + ' 9'], 'x'.repeat(58) + ' 8'],
]) {
    const source = { ...emptyClone, name }, workspaces = [source, ...occupied.map(name => ({ ...emptyClone, name }))];
    const before = structuredClone(workspaces), copy = cloneWorkspace(source, '/home/test', workspaces);
    assert.equal(copy.name, expected, `clone name for ${JSON.stringify(name)}`);
    assert.deepEqual(workspaces, before, 'name allocation never renames existing desktops');
}
console.log('PASS clone numbering skips occupied names and preserves names at the UTF-8 byte limit');
console.log('PASS desktop cloning preserves layouts and folders with fresh identities and terminals');
for (const [columns, rows, occupied, terminalRect, fileRect] of [
    [4, 2, [], [0, 0, 4, 2], [0, 0, 1, 2]],
    [2, 4, [], [0, 0, 2, 4], [0, 0, 1, 4]],
    [4, 2, [[0, 0, 1, 2]], [1, 0, 3, 2], [1, 0, 1, 2]],
    [4, 2, [[1, 0, 1, 2], [0, 1, 1, 1]], [2, 0, 2, 2], [2, 0, 1, 2]],
    [2, 4, [[0, 1, 2, 1]], [0, 2, 2, 2], [0, 2, 1, 2]],
    [4, 2, [[0, 0, 3, 2], [3, 0, 1, 1]], [3, 1, 1, 1], [3, 1, 1, 1]],
]) for (const [kind, expected] of [['terminal', terminalRect], ['files', fileRect]]) {
    const neighbors = occupied.map(([x, y, w, h], i) => ({ ...newPanel('terminal', '/tmp'), terminal: `session-${i}`, x, y, w, h }));
    const before = structuredClone(neighbors), panel = newPanel(kind, '/new/path');
    if (kind === 'terminal') panel.terminal = 'retained-session';
    const metadata = { id: panel.id, kind, path: panel.path, terminal: panel.terminal };
    const ws = { id: 'add', name: 'Add', columns, rows, active: neighbors[0]?.id || '', panels: [...neighbors] };
    assert.ok(addCompact(ws, panel));
    assert.deepEqual([panel.x, panel.y, panel.w, panel.h], expected, `${columns}x${rows}: maximize free ${kind} space`);
    assert.ok(validGrid(ws));
    assert.deepEqual(ws.panels.slice(0, -1), before, 'adding in free space leaves neighbors unchanged');
    assert.ok(neighbors.every((neighbor, i) => ws.panels[i] === neighbor), 'retain mounted panel identities');
    assert.equal(ws.panels.at(-1), panel);
    assert.deepEqual({ id: panel.id, kind: panel.kind, path: panel.path, terminal: panel.terminal }, metadata);
}
console.log('PASS additions maximize terminal area and file-browser height across empty, fragmented and one-cell gaps');
for (const [columns, rows] of [[4, 2], [2, 4]]) {
    const ws = { id: 'near', name: 'Near', columns, rows, active: '', panels: [] };
    const files = newPanel('files', '/');
    assert.ok(addCompact(ws, files, { x: columns - .1, y: rows - .1 }));
    assert.deepEqual([files.x, files.y, files.w, files.h], [columns - 1, 0, 1, rows]);
    while (ws.panels.length < 8) {
        const panel = newPanel('terminal', '/');
        assert.ok(addCompact(ws, panel, { x: columns / 2, y: rows / 2 }));
        assert.ok(validGrid(ws));
    }
    const before = structuredClone(ws);
    assert.equal(addCompact(ws, newPanel('files', '/'), { x: 0, y: 0 }), false);
    assert.deepEqual(ws, before, 'full-workspace context placement must not mutate neighbors');
}
console.log('PASS closest-cell additions, expansion and full-workspace rejection in both orientations');
for (const edge of ['left', 'right', 'top', 'bottom']) {
    const ws = newWorkspace('test', '/', 390, 844), panel = newPanel('terminal', '/');
    assert.ok(split(ws, ws.panels[0].id, panel, edge));
    assert.ok(validGrid(ws));
    assert.equal(ws.panels.length, 3);
    const moving = ws.panels[1];
    assert.ok(split(ws, panel.id, moving, edge === 'left' || edge === 'right' ? 'top' : 'left'));
    assert.ok(validGrid(ws));
    assert.equal(ws.panels.length, 3);
}
const empty = newWorkspace('move', '/', 844, 390);
const moving = empty.panels[0];
assert.equal(place(empty, moving, { x: 2, y: 0, w: 2, h: 2 }), false);
empty.panels.pop();
assert.equal(place(empty, moving, { x: 2, y: 0, w: 2, h: 2 }), true);
assert.equal(empty.panels.length, 1);
assert.equal(place(empty, moving, { x: 3, y: 0, w: 2, h: 2 }), false);
assert.equal(moving.x, 2);
assert.ok(validGrid(empty));
console.log('PASS grid defaults, split bounds, empty-area placement and capacity');
for (const mode of [0, 1, 2, 3]) {
    const ws = newWorkspace('Rotate', '/home/test', 2560, 1080);
    while (ws.panels.length < 8) addCompact(ws, newPanel('terminal', '/home/test'));
    for (let i = 0; i < mode; i++) cycleLayout(ws, 2560, 1080);
    const original = structuredClone(ws), identities = [...ws.panels];
    for (const [width, height] of [[1024, 768], [390, 844], [900, 1200], [844, 390], [5120, 1440]]) {
        orientWorkspace(ws, width, height);
        assert.ok(validGrid(ws));
        assert.equal(ws.columns * ws.rows, 8);
        assert.equal(ws.columns, width >= height ? 4 : 2);
        assert.equal(ws.panels.length, 8);
        assert.ok(ws.panels.every((p, i) => p === identities[i]), 'rotation preserves objects, order and session metadata');
        if (ws.layout) assert.ok(validGrid({ ...ws, panels: ws.layout.custom }));
        assert.equal(addCompact(ws, newPanel('files', '/')), false);
    }
    assert.deepEqual(ws, original, 'round-trip orientation restores current and custom geometry exactly');
}
assert.equal(validGrid({ columns: 8, rows: 2, panels: [] }), false);
assert.equal(validGrid({ columns: 4, rows: 2, panels: [{ ...newPanel('files', '/'), w: 1.5 }] }), false);
console.log('PASS eight-panel capacity and reversible orientation through desktop, mobile and ultrawide sizes in every mode');

for (const [width, height] of [[1440, 1000], [2560, 1080], [3440, 1440], [900, 1200]]) {
    const ws = newWorkspace('grid drop', '/', width, height), cw = width / ws.columns, ch = height / ws.rows;
    for (let y = 0; y < ws.rows; y++) for (let x = 0; x < ws.columns; x++) {
        assert.deepEqual(gridDrop(ws, (x + .5) * cw, (y + .5) * ch, width, height), { x, y, w: 1, h: 1 });
        if (x + 1 < ws.columns) assert.deepEqual(gridDrop(ws, (x + 1) * cw, (y + .5) * ch, width, height), { x, y, w: 2, h: 1 });
        if (y + 1 < ws.rows) assert.deepEqual(gridDrop(ws, (x + .5) * cw, (y + 1) * ch, width, height), { x, y, w: 1, h: 2 });
        if (x + 1 < ws.columns && y + 1 < ws.rows) assert.deepEqual(gridDrop(ws, (x + 1) * cw, (y + 1) * ch, width, height), { x, y, w: 2, h: 2 });
    }
    for (const dx of [-31, 31]) assert.deepEqual(gridDrop(ws, cw + dx, ch / 2, width, height), { x: 0, y: 0, w: 2, h: 1 });
    assert.deepEqual(gridDrop(ws, cw + 33, ch / 2, width, height), { x: 1, y: 0, w: 1, h: 1 });
    for (const [x, y] of [[-1, 50], [width, 50], [50, -1], [50, height]]) assert.equal(gridDrop(ws, x, y, width, height), undefined);
    assert.deepEqual(gridDrop(ws, width - 1, height - 1, width, height), { x: ws.columns - 1, y: ws.rows - 1, w: 1, h: 1 });
}
const hole = newWorkspace('small hole', '/', 844, 390), large = hole.panels[0];
hole.panels = [large, { ...hole.panels[1], x: 2, w: 1 }, { ...newPanel('files', '/'), x: 3, y: 0 }];
const unchanged = structuredClone(hole);
assert.equal(place(hole, large, { x: 2, y: 1, w: 2, h: 1 }), false);
assert.deepEqual(hole, unchanged, 'blocked placements must not resize or move any panel');
assert.ok(place(hole, large, gridDrop(hole, 1260, 750, 1440, 1000)));
assert.deepEqual([large.x, large.y, large.w, large.h], [3, 1, 1, 1]);
assert.deepEqual(hole.panels.slice(1), unchanged.panels.slice(1));
assert.ok(validGrid(hole));
const added = newPanel('terminal', '/');
assert.ok(place(hole, added, { x: 0, y: 0, w: 2, h: 2 }));
assert.ok(validGrid(hole));
console.log('PASS pointer grid targets: single cells, adjacent pairs, crossings, bounds and resizing into a smaller hole without moving neighbors');
await build({ stdin: { contents: "import { setTranslations } from './web/i18n'; import catalog from './internal/i18n/locales/en.json'; setTranslations({ language: 'en', direction: 'ltr', texts: catalog.texts, languages: [], cookie: '' }); export * from './web/file-drag';", resolveDir: process.cwd(), loader: 'ts' }, bundle: true, platform: 'node', format: 'esm', outfile: '.test-state/file-drag.mjs' });
// Both UI bundles initialize the Fast mode attribute at import time.
globalThis.document = { querySelector: () => null, documentElement: { toggleAttribute() {} } };
const { shellPaths, fileGroupLabel } = await import('../.test-state/file-drag.mjs');
const files = [{path:"/tmp/it's a file.txt",name:"it's a file.txt",directory:false}];
assert.equal(shellPaths(files), "'/tmp/it'\\''s a file.txt' ");
assert.equal(fileGroupLabel([...files, {path:'/tmp/a',name:'a',directory:true}]), '1 folder, 1 file');
console.log('PASS file drag group labels and shell quoting');

await build({ entryPoints: ['web/overflow.ts'], bundle: true, platform: 'node', format: 'esm', outfile: '.test-state/overflow.mjs' });
const { fittingHeaderItemCount } = await import('../.test-state/overflow.mjs');
delete globalThis.document;
assert.equal(fittingHeaderItemCount([100,100,100], 308, 30, 4), 3);
assert.equal(fittingHeaderItemCount([100,100,100], 250, 30, 4), 2);
assert.equal(fittingHeaderItemCount([100,100], 120, 30, 4), 0);
assert.equal(fittingHeaderItemCount([], 200, 30, 4), 0);
assert.equal(fittingHeaderItemCount([33,33,33], 70, 0, 4), 2);
assert.equal(fittingHeaderItemCount([33,33,33], 69.9, 0, 4), 1);
assert.equal(fittingHeaderItemCount([25,25,25], 50, 25, 0), 1);
assert.equal(fittingHeaderItemCount([25,25,25,25], 75, 25, 0), 2);
assert.equal(fittingHeaderItemCount([25,25,25], 75, 25, 0), 3);
console.log('PASS UUI header fitting and overflow-button reservation');

for (const [width,height] of [[1440,1000],[2560,1080],[900,1200]]) {
    const ws = newWorkspace('snap','/',width,height);
    while (ws.panels.length < Math.min(5,ws.columns*ws.rows)) addCompact(ws,newPanel('terminal','/'));
    const target = screenSnap(ws,width*.8,2,width,height);
    assert.ok(target);
    const next = dropLayout(ws,ws.panels.at(-1),target,true);
    assert.ok(next && validGrid({...ws,panels:next}));
    assert.equal(next.length,ws.panels.length);
    const arranged = rearrange(ws,width,height);
    assert.ok(validGrid({...ws,panels:arranged}));
    assert.equal(arranged.length,ws.panels.length);
}
const single = newWorkspace('center','/',2560,1080); single.panels = [single.panels[0]];
const centered = rearrange(single,2560,1080)[0]; assert.equal(centered.w,1); assert.equal(centered.x,1);
assert.equal(screenSnap(single,1000,100,2560,1080), undefined);
console.log('PASS screen-edge snapping, neighboring-panel reflow and centered rearrangement');

for (const [width,height] of [[1440,1000],[2560,1080],[900,1200]]) {
    const ws = newWorkspace('expand','/',width,height), panel = ws.panels[0];
    const neighbors = JSON.stringify(ws.panels.slice(1));
    Object.assign(panel, expandPanel(ws, panel));
    assert.equal(panel.w * panel.h, 1, 'a blocked panel shrinks');
    Object.assign(panel, expandPanel(ws, panel));
    assert.equal(panel.w * panel.h, ws.panels.length >= 3 ? 2 : 4);
    assert.equal(JSON.stringify(ws.panels.slice(1)), neighbors);
    assert.ok(validGrid(ws));
    ws.panels = [panel]; Object.assign(panel, {x:1,y:1,w:1,h:1});
    assert.deepEqual(expandPanel(ws,panel),{x:0,y:0,w:ws.columns,h:ws.rows});
}
console.log('PASS double-click expands into free space in all directions or shrinks, without moving neighbors');

const closeCases = [
    ['left only, then the free desktop', 4, 2, [1, 0, 1, 1], [['terminal', 2, 0, 1, 1]], [[0, 0, 4, 2]]],
    ['right only, then the free desktop', 4, 2, [2, 0, 1, 1], [['terminal', 1, 0, 1, 1]], [[0, 0, 4, 2]]],
    ['up only, then the free desktop', 2, 4, [0, 1, 1, 1], [['terminal', 0, 2, 1, 1]], [[0, 0, 2, 4]]],
    ['down only, then the free desktop', 2, 4, [0, 2, 1, 1], [['terminal', 0, 1, 1, 1]], [[0, 0, 2, 4]]],
    ['smallest first despite input order', 4, 2, [1, 0, 2, 2], [['terminal', 3, 0, 1, 2], ['terminal', 0, 0, 1, 1]], [[3, 0, 1, 2], [0, 0, 3, 2]]],
    ['stacked neighbors share the hole', 4, 2, [1, 0, 2, 2], [['terminal', 0, 0, 1, 1], ['terminal', 0, 1, 1, 1]], [[0, 0, 4, 1], [0, 1, 4, 1]]],
    ['skip a capped smaller neighbor', 4, 2, [2, 0, 1, 2], [['files', 0, 0, 2, 1], ['terminal', 3, 0, 1, 2]], [[0, 0, 2, 1], [2, 0, 2, 2]]],
    ['skip a blocked smaller neighbor', 4, 2, [1, 0, 2, 1], [['terminal', 0, 0, 1, 2], ['terminal', 1, 1, 3, 1]], [[0, 0, 1, 2], [1, 0, 3, 2]]],
    ['file two-cell cap', 4, 2, [1, 0, 3, 2], [['files', 0, 0, 1, 2]], [[0, 0, 2, 2]]],
    ['file growth ignores arranger pixel preference', 4, 2, [1, 0, 2, 2], [['files', 0, 0, 1, 2]], [[0, 0, 2, 2]]],
    ['terminal growth ignores arranger pixel preference', 4, 2, [1, 0, 3, 2], [['terminal', 0, 0, 1, 2]], [[0, 0, 4, 2]]],
    ['oversized manual widths may grow vertically', 4, 2, [0, 1, 3, 1], [['files', 0, 0, 3, 1]], [[0, 0, 3, 2]]],
    ['corners and separated windows stay put', 4, 2, [1, 0, 1, 1], [['terminal', 2, 1, 1, 1], ['terminal', 3, 0, 1, 2]], [[2, 1, 1, 1], [3, 0, 1, 2]]],
    ['standard desktop closes into its other file browser', 4, 2, [0, 1, 2, 1], [['files', 0, 0, 2, 1], ['terminal', 2, 0, 2, 2]], [[0, 0, 2, 2], [2, 0, 2, 2]]],
    ['growth continues past the vacated window into free space', 4, 2, [2, 0, 1, 2], [['terminal', 0, 0, 2, 2]], [[0, 0, 4, 2]]],
    ['last panel', 4, 2, [0, 0, 4, 2], [], []],
];
for (const [name, columns, rows, removed, shapes, expected] of closeCases) {
    const [x, y, w, h] = removed, closed = { x, y, w, h };
    const panels = shapes.map(([kind, x, y, w, h], i) => ({ ...newPanel(kind, '/'), id: String(i), x, y, w, h }));
    const ws = { id: 'close', name, columns, rows, panels, active: panels[0]?.id || '' };
    assert.ok(validGrid({ ...ws, panels: [...panels, { ...newPanel('files', '/'), ...closed }] }), name);
    expandAfterClose(ws, closed);
    assert.ok(validGrid(ws), name);
    assert.deepEqual(ws.panels.map(({ x, y, w, h }) => [x, y, w, h]), expected, name);
    assert.ok(ws.panels.every((panel, i) => panel === panels[i]), 'keep original panel identities');
}
console.log('PASS close expansion: four directions, smallest-first, shared holes, continued growth into free space, caps, portrait, unrelated gaps and stable identities');
let closeChecks = 0;
for (const [columns, rows] of [[4, 2], [2, 4]]) {
    const layouts = [];
    for (let x = 1; x < columns; x++) {
        layouts.push([[0, 0, x, rows], [x, 0, columns - x, rows]]);
        for (let y = 1; y < rows; y++) {
            const tl = [0, 0, x, y], bl = [0, y, x, rows - y];
            const tr = [x, 0, columns - x, y], br = [x, y, columns - x, rows - y];
            layouts.push([tl, bl, [x, 0, columns - x, rows]], [[0, 0, x, rows], tr, br],
                [tl, tr, [0, y, columns, rows - y]], [[0, 0, columns, y], bl, br], [tl, bl, tr, br]);
        }
    }
    for (let y = 1; y < rows; y++) layouts.push([[0, 0, columns, y], [0, y, columns, rows - y]]);
    for (const shapes of layouts) for (let removed = 0; removed < shapes.length; removed++) {
        const original = shapes.map(([x, y, w, h], i) => ({ ...newPanel('terminal', '/'), id: String(i), x, y, w, h }));
        const closed = original[removed], panels = original.filter(p => p !== closed).map(p => ({ ...p }));
        const ws = { id: 'sweep', name: 'Terminals', columns, rows, panels, active: panels[0].id };
        expandAfterClose(ws, closed);
        const label = `${columns}x${rows} close ${removed} in ${JSON.stringify(shapes)}`;
        assert.ok(validGrid(ws), label);
        assert.equal(panels.reduce((sum, p) => sum + p.w * p.h, 0), columns * rows, label);
        for (const p of panels) {
            const before = original.find(old => old.id === p.id);
            const edges = rect => [rect.x, rect.y, rect.x + rect.w, rect.y + rect.h];
            assert.ok(edges(p).filter((edge, i) => edge !== edges(before)[i]).length <= 1, label);
            assert.ok(p.x <= before.x && p.y <= before.y && p.x + p.w >= before.x + before.w && p.y + p.h >= before.y + before.h, label);
        }
        closeChecks++;
    }
}
console.log(`PASS ${closeChecks} terminal closures: every side of pairs, T layouts and four-panel grids, including unequal splits and portrait`);
{
    const ws = newWorkspace('closing', '/', 1440, 1000), [first, second, terminal] = ws.panels;
    ws.panels = ws.panels.filter(p => p !== first);
    expandAfterClose(ws, first, [terminal]);
    assert.deepEqual([second.x, second.y, second.w, second.h], [0, 1, 2, 1], 'another closing window cannot grow');
    assert.equal(terminal.x, 2, 'another closing window still blocks expansion');
    ws.panels = [terminal];
    expandAfterClose(ws, second);
    assert.deepEqual([terminal.x, terminal.y, terminal.w, terminal.h], [0, 0, 4, 2]);
}

{
    const closed = { ...newPanel('files', '/'), x: 1, y: 0, w: 1, h: 1, minimized: true };
    const files = { ...newPanel('files', '/'), x: 0, y: 0, w: 1, h: 1 };
    const terminal = { ...newPanel('terminal', '/'), x: 2, y: 0, w: 1, h: 1 };
    const ws = { columns: 4, rows: 2, panels: [files, terminal, closed] };
    expandAfterClose(ws, closed);
    assert.deepEqual([terminal.x, terminal.w, terminal.h, files.w], [1, 3, 2, 1], 'terminal wins an equal-size expansion tie');
}

function fixture(width, height, files, terminals) {
    const ws = newWorkspace('arrange', '/', width, height);
    ws.panels = [];
    // Interleave the input to prove that grouping comes from the arranger.
    for (let i = 0; i < Math.max(files, terminals); i++) for (const [kind, count] of [['files', files], ['terminal', terminals]]) {
        if (i < count) {
            const index = ws.panels.length;
            ws.panels.push({ ...newPanel(kind, '/'), id: `${kind === 'files' ? 'F' : 'T'}${i + 1}`, x: index % ws.columns, y: Math.floor(index / ws.columns) });
        }
    }
    return ws;
}
function diagram(ws) {
    return Array.from({ length: ws.rows }, (_, y) => Array.from({ length: ws.columns }, (_, x) =>
        (ws.panels.find(p => x >= p.x && x < p.x + p.w && y >= p.y && y < p.y + p.h)?.id || '.').padStart(3),
    ).join(' ')).join('\n');
}
for (const [width, height] of [[1280, 800], [1440, 1000]]) {
    const ws = fixture(width, height, 1, 1);
    const shapes = mode => rearrange(ws, width, height, mode).map(({ w, h }) => [w, h]);
    assert.deepEqual(shapes(1), [[1, 2], [3, 2]]);
    assert.deepEqual(shapes(2), [[1, 2], [3, 2]], 'terminal priority must reuse the empty cell below the file browser');
    assert.deepEqual(shapes(3), [[2, 2], [2, 2]], 'file priority must let the terminal fill its unused half');
}
console.log('PASS priority layouts reclaim neighboring free cells instead of leaving secondary panels minimized');
const report = [], start = performance.now();
let cases = 0, slowest = 0;
for (const [width, height] of [[1280, 800], [1440, 1000], [1920, 1080], [2560, 1080], [3440, 1440], [5120, 1440], [900, 1200], [1080, 1920]]) {
    const { columns, rows } = newWorkspace('capacity', '/', width, height), capacity = columns * rows;
    for (let files = 0; files <= capacity; files++) for (let terminals = 0; terminals <= capacity - files; terminals++) {
        const ws = fixture(width, height, files, terminals), original = structuredClone(ws);
        const areas = [];
        for (const mode of [1, 2, 3]) {
            const before = performance.now(), panels = rearrange(ws, width, height, mode);
            slowest = Math.max(slowest, performance.now() - before);
            assert.deepEqual(ws, original, 'rearrange must not mutate its input');
            assert.ok(validGrid({ ...ws, panels }));
            assert.deepEqual(panels.map(p => p.id), ws.panels.map(p => p.id), 'preserve identity and tab order');
            assert.deepEqual(rearrange({ ...ws, panels }, width, height, mode), panels, 'repeated modes must be stable');
            for (const p of panels) {
                assert.ok([p.x, p.y, p.w, p.h].every(Number.isInteger));
                if (p.kind === 'files') assert.ok(p.w <= 2, `${width}x${height} mode ${mode}: file browsers stay within two columns`);
                const priority = files && terminals && mode !== 1 ? mode === 2 ? 'terminal' : 'files' : undefined;
                const maxWidth = Math.min(p.kind === 'files' ? 2 : columns,
                    p.kind === priority ? columns : Math.max(1, Math.floor((p.kind === 'files' ? 640 : 1440) / (width / columns))));
                assert.ok(p.w <= maxWidth);
                for (const rect of [
                    { x: p.x - 1, y: p.y, w: p.w + 1, h: p.h }, { x: p.x, y: p.y, w: p.w + 1, h: p.h },
                    { x: p.x, y: p.y - 1, w: p.w, h: p.h + 1 }, { x: p.x, y: p.y, w: p.w, h: p.h + 1 },
                ]) if (rect.w <= maxWidth) {
                    assert.ok(!validGrid({ ...ws, panels: panels.map(other => other === p ? { ...p, ...rect } : other) }),
                        `${width}x${height} mode ${mode}: ${p.id} must use adjacent free space within its width cap`);
                }
                const { x, y, w, h, ...metadata } = p, { x: ox, y: oy, w: ow, h: oh, ...expected } = ws.panels.find(old => old.id === p.id);
                assert.deepEqual(metadata, expected);
            }
            if (files && terminals) {
                const vertical = width >= height, span = vertical ? rows : columns, limit = vertical ? columns : rows;
                const extra = files + terminals <= capacity - 2 ? 1 : 0;
                const groupSpan = (count, cap) => Math.max(Math.ceil((count + extra) / span), !vertical && extra && cap < 2 * width / columns ? 2 : 1);
                if (mode === 1 && groupSpan(files, 640) + groupSpan(terminals, 1440) <= limit) {
                    for (const file of panels.filter(p => p.kind === 'files')) for (const terminal of panels.filter(p => p.kind === 'terminal')) {
                        const shareAxis = vertical ? file.y < terminal.y + terminal.h && terminal.y < file.y + file.h
                            : file.x < terminal.x + terminal.w && terminal.x < file.x + file.w;
                        if (shareAxis) assert.ok(vertical ? file.x + file.w <= terminal.x : file.y + file.h <= terminal.y,
                            `${width}x${height} ${files}F/${terminals}T: preserve type ordering while allowing stepped boundaries\n${diagram({ ...ws, panels })}`);
                    }
                }
            }
            report.push(`${width}x${height} · ${files} files / ${terminals} terminals · mode ${mode}\n${diagram({ ...ws, panels })}`);
            areas.push(['files', 'terminal'].map(kind => panels.filter(p => p.kind === kind).reduce((sum, p) => sum + p.w * p.h, 0)));
            cases++;
        }
        assert.ok(areas[1][1] >= areas[0][1], 'terminal priority must not reduce terminal space');
        assert.ok(areas[2][0] >= areas[0][0], 'file priority must not reduce file space');
        if (files && terminals && files + terminals <= capacity - 2) {
            assert.ok(areas[0][0] > files && areas[0][1] > terminals, 'Balanced leaves reading room for both types');
        }
    }
}
await writeFile('.test-state/layout-report.txt', report.join('\n\n') + '\n');
console.log(`PASS ${cases} layouts across 8 screen sizes/all panel mixes/3 modes (${Math.round(performance.now() - start)}ms; slowest ${slowest.toFixed(1)}ms). Diagrams: .test-state/layout-report.txt`);

for (const [width, height] of [[1280,800], [1440,1000], [1920,1080], [2560,1080], [3440,1440], [5120,1440], [900,1200], [1080,1920]]) {
    const ws = newWorkspace('default', '/home/test', width, height), custom = structuredClone(ws.panels);
    for (const mode of [1,2,3]) {
        cycleLayout(ws, width, height);
        assert.equal(ws.layout.mode, mode);
        assert.ok(validGrid(ws));
    }
    cycleLayout(ws, width, height);
    assert.deepEqual(ws.panels, custom);
}
console.log('PASS regular, portrait and ultrawide defaults cycle modes and restore');

const example = fixture(2560, 1080, 4, 4), balanced = rearrange(example, 2560, 1080);
assert.ok(balanced.every(p => p.w === 1 && p.h === 1), 'eight components occupy exactly eight cells');
for (const [width, height, f, t] of [[1280,800,1,1], [1440,1000,2,2], [1440,1000,2,3], [2560,1080,4,4], [3440,1440,2,2], [3440,1440,3,3], [3440,1440,1,5], [3440,1440,5,1], [900,1200,2,3], [1080,1920,4,2]]) {
    const ws = fixture(width, height, f, t), custom = structuredClone(ws.panels), layouts = [];
    for (let mode = 1; mode <= 3; mode++) {
        cycleLayout(ws, width, height);
        assert.equal(ws.layout.mode, mode);
        assert.ok(validGrid(ws));
        layouts.push(structuredClone(ws.panels));
        // Simulate saving/reloading between clicks.
        ws.layout = JSON.parse(JSON.stringify(ws.layout));
        console.log(`${width}x${height} ${f}F/${t}T mode ${mode}\n${diagram(ws)}`);
    }
    const area = (panels, kind) => panels.filter(p => p.kind === kind).reduce((sum, p) => sum + p.w * p.h, 0);
    assert.ok(area(layouts[1], 'terminal') >= area(layouts[0], 'terminal'));
    assert.ok(area(layouts[2], 'files') >= area(layouts[0], 'files'));
    if (f === 4 && t === 4) {
        assert.deepEqual(layouts[1], layouts[0], 'a full grid has no spare cells for priorities');
        assert.deepEqual(layouts[2], layouts[0]);
    }
    const terminal = ws.panels.find(p => p.kind === 'terminal');
    terminal.path = '/new/path'; terminal.terminal = 'live-session';
    const files = ws.panels.find(p => p.kind === 'files');
    files.name = 'Renamed during auto layout';
    cycleLayout(ws, width, height);
    assert.equal(ws.layout, undefined);
    const geometry = panels => panels.map(({ id, x, y, w, h }) => ({ id, x, y, w, h }));
    assert.deepEqual(geometry(ws.panels), geometry(custom), 'fourth click restores exact custom geometry');
    assert.equal(terminal.path, '/new/path');
    assert.equal(terminal.terminal, 'live-session', 'restoring geometry must preserve current content/session');
    assert.equal(files.name, 'Renamed during auto layout', 'restoring geometry must preserve live browser labels');
}
console.log('PASS wider ultrawide terminals, area priorities and custom-layout restoration without reverting paths/sessions');

// Hidden panels retain valid saved rectangles but consume no visible cells.
{
    const { restorePanel, MAX_PANELS, visiblePanels, dropLayout } = await import('../.test-state/model.mjs');
    const ws = newWorkspace('states', '/', 1400, 900);
    const hidden = ws.panels[0]; hidden.minimized = true;
    const before = structuredClone(ws.panels), others = ws.panels.filter(p => p !== hidden);
    const extra = newPanel('terminal', '/');
    assert.ok(addCompact(ws, extra));
    assert.deepEqual(others, before.slice(1), 'addition ignores minimized rectangles and preserves neighbors');
    const hiddenBefore = { ...hidden };
    ws.maximized = hidden.id;
    cycleLayout(ws, 1400, 900);
    assert.equal(ws.maximized, undefined);
    assert.deepEqual(hidden, hiddenBefore, 'automatic layout leaves minimized state and geometry intact');
    while (ws.layout) cycleLayout(ws, 1400, 900);
    assert.deepEqual(hidden, hiddenBefore);
    assert.ok(validGrid(ws));
    const snapshot = structuredClone(ws);
    orientWorkspace(ws, 900, 1400); orientWorkspace(ws, 1400, 900);
    assert.deepEqual(ws, snapshot, 'orientation round trip retains hidden geometry');
    const full = { id: 'full', name: 'Full', columns: 4, rows: 2, active: 'p0', panels: Array.from({ length: 8 }, (_, i) => ({ ...newPanel('terminal', '/'), id: `p${i}`, x: i % 4, y: Math.floor(i / 4) })) };
    const incoming = { ...newPanel('terminal', '/'), minimized: true, terminal: 'keep-session' };
    const geometry = structuredClone(full.panels);
    assert.ok(restorePanel(full, incoming));
    assert.equal(full.panels[7].minimized, true, 'full restore swaps bottom-right window');
    assert.deepEqual(full.panels.slice(0, 7), geometry.slice(0, 7), 'unaffected destination windows stay exact');
    assert.equal(incoming.terminal, 'keep-session'); assert.equal(incoming.minimized, false);
    assert.equal(full.panels.length, 9); assert.ok(validGrid(full));
    incoming.minimized = true;
    assert.ok(restorePanel(full, incoming, 'p4'), 'center swaps even with free space');
    assert.equal(full.panels[4].minimized, true);
    assert.deepEqual([incoming.x, incoming.y, incoming.w, incoming.h], [0, 1, 1, 1]);
    const saved = structuredClone(full);
    assert.equal(restorePanel(full, incoming, 'missing'), false); assert.deepEqual(full, saved);
    while (full.panels.length < MAX_PANELS) full.panels.push({ ...newPanel('files', '/'), minimized: true });
    assert.ok(validGrid(full)); assert.equal(restorePanel(full, newPanel('files', '/')), false);
    assert.equal(addCompact(full, newPanel('files', '/')), false);
    assert.equal(dropLayout(full, newPanel('files', '/'), { x: 0, y: 0, w: 1, h: 1 }), undefined);
    const clone = cloneWorkspace(full, '/', []);
    assert.deepEqual(clone.panels.map(p => !!p.minimized), full.panels.map(p => !!p.minimized));
    assert.equal(visiblePanels(clone).length, visiblePanels(full).length);
    console.log('PASS minimized capacity, restore/swap identity, exact unaffected geometry, automatic exclusion and orientation');
}
for (const portrait of [false, true]) for (const source of ['visible', 'minimized', 'new']) {
    const columns = portrait ? 2 : 4, rows = portrait ? 4 : 2;
    const panels = Array.from({ length: 8 }, (_, i) => ({ ...newPanel('terminal', '/'), id: `p${i}`, x: i % columns, y: Math.floor(i / columns), minimized: source === 'minimized' && i === 1 }));
    const ws = { id: 'max', name: 'Max', columns, rows, active: 'p0', maximized: 'p0', panels };
    const before = structuredClone(ws), incoming = source === 'new' ? newPanel('files', '/') : panels[1];
    const target = { x: 0, y: 0, w: 2, h: 2 };
    const planned = dropLayout(ws, incoming, target, true);
    assert.ok(planned && validGrid({ ...ws, panels: planned }));
    assert.deepEqual(ws, before, 'maximized drop preview leaves saved state unchanged');
    assert.deepEqual(planned.filter(p => !p.minimized).map(p => p.id).sort(), ['p0', incoming.id].sort());
    const kept = planned.find(p => p.id === 'p0');
    assert.deepEqual([kept.x, kept.y, kept.w, kept.h], portrait ? [0, 2, 2, 2] : [2, 0, 2, 2]);
    for (const hidden of planned.filter(p => p.minimized)) assert.deepEqual(hidden, { ...before.panels.find(p => p.id === hidden.id), minimized: true });
}
console.log('PASS maximized drops compose two windows and preserve all other sessions in the bar');
