import { MessageError } from '../message';
// Shared state boundary for the pinned xterm 6.0 engine. Private engine fields
// are confined here; browser and headless continuation tests qualify this format.
// Snapshots transfer data and never replay historical VT commands.
// deno-lint-ignore-file no-explicit-any
import { Unicode11Addon } from '@xterm/addon-unicode11';
import type { ILinkProvider } from '@xterm/xterm';

// Reuse xterm's OSC 8 ranges while applying the same policy as detected links.
export function replaceTerminalOscLinks(terminal: any, provider: ILinkProvider, signal: AbortSignal): ILinkProvider {
  const providers = terminal._core._linkProviderService.linkProviders;
  const original = providers[0];
  providers[0] = provider;
  signal.addEventListener('abort', () => {
    if (providers[0] === provider) providers[0] = original;
  }, { once: true });
  return original;
}

export function installTerminalUnicode(terminal: any): void {
  terminal.loadAddon(new Unicode11Addon());
  terminal.unicode.activeVersion = '11';
}

type Palette = { colors: number[]; defaults: number[] };
export const terminalTheme = Object.freeze({
  background: "#181f2e",
  foreground: "#e6edf3",
  cursor: "#58a6ff",
});
export const MAX_SNAPSHOT_BYTES = 64 << 20;
export const MAX_NORMAL_CELLS = 512_000;
export const MAX_STRING_UNITS = 12 << 20;
export function retainedScrollback(cols: number, rows: number): number {
  return Math.max(
    0,
    Math.min(5000, Math.floor(MAX_NORMAL_CELLS / cols) - rows),
  );
}
const headlessPalettes = new WeakMap<object, Palette>();

function rgba(r: number, g: number, b: number) {
  return ((r << 24) | (g << 16) | (b << 8) | 255) >>> 0;
}

// Headless xterm publishes color requests but has no browser theme service to
// answer them. The terminal owner must supply that state and answer while detached.
export function installHeadlessColors(terminal: any) {
  const colors = [
    "2e3436",
    "cc0000",
    "4e9a06",
    "c4a000",
    "3465a4",
    "75507b",
    "06989a",
    "d3d7cf",
    "555753",
    "ef2929",
    "8ae234",
    "fce94f",
    "729fcf",
    "ad7fa8",
    "34e2e2",
    "eeeeec",
  ].map((hex) => ((parseInt(hex, 16) << 8) | 255) >>> 0);
  const levels = [0, 95, 135, 175, 215, 255];
  for (const r of levels) {
    for (const g of levels) {
      for (const b of levels) colors.push(rgba(r, g, b));
    }
  }
  for (let i = 0; i < 24; i++) {
    colors.push(rgba(8 + i * 10, 8 + i * 10, 8 + i * 10));
  }
  colors.push(...[terminalTheme.foreground, terminalTheme.background, terminalTheme.cursor]
    .map(hex => ((parseInt(hex.slice(1), 16) << 8) | 255) >>> 0));
  const palette = { colors, defaults: [...colors] };
  headlessPalettes.set(terminal, palette);
  terminal._core._inputHandler.onColor((requests: any[]) => {
    for (const request of requests) {
      const index = request.index;
      if (request.type === 0) {
        const color = palette.colors[index]!;
        const channels = [
          color >>> 24,
          (color >>> 16) & 255,
          (color >>> 8) & 255,
        ];
        const identifier = index < 256
          ? `4;${index}`
          : String(index - 256 + 10);
        terminal._core.coreService.triggerDataEvent(
          `\x1b]${identifier};rgb:${
            channels.map((x) => (x * 257).toString(16).padStart(4, "0")).join(
              "/",
            )
          }\x1b\\`,
        );
      } else if (request.type === 1) {
        palette.colors[index] = rgba(
          request.color[0],
          request.color[1],
          request.color[2],
        );
      } else if (request.type === 2) {
        if (index === undefined) {
          palette.colors.splice(0, 256, ...palette.defaults.slice(0, 256));
        } else palette.colors[index] = palette.defaults[index]!;
      }
    }
  });
}

export function setTerminalBackground(terminal: any, background: string, foreground?: string) {
  background ||= terminalTheme.background;
  if (!/^#[0-9a-f]{6}$/i.test(background)) throw new MessageError("engine.invalidTerminalBackground");
  if (foreground && !/^#[0-9a-f]{6}$/i.test(foreground)) throw new MessageError("engine.invalidTerminalForeground");
  const palette = headlessPalettes.get(terminal);
  for (const [index, name, hex] of [[257, 'background', background], [256, 'foreground', foreground]] as const) {
    if (!hex) continue;
    const rgba = ((parseInt(hex.slice(1), 16) << 8) | 255) >>> 0;
    if (palette) {
      palette.colors[index] = palette.defaults[index] = rgba;
    } else {
      const theme = terminal._core._themeService;
      const color = { rgba, css: hex };
      theme._restoreColors[name] = color;
      theme.modifyColors((colors: any) => colors[name] = color);
    }
  }
}

function paletteOf(terminal: any): Palette | undefined {
  const palette = headlessPalettes.get(terminal);
  if (palette) {
    return { colors: [...palette.colors], defaults: [...palette.defaults] };
  }
  const theme = terminal._core._themeService;
  if (!theme) return undefined;
  const values = (
    x: any,
  ) => [
    ...x.ansi.map((color: any) => color.rgba),
    x.foreground.rgba,
    x.background.rgba,
    x.cursor.rgba,
  ];
  return {
    colors: values(theme.colors),
    defaults: values(theme._restoreColors),
  };
}

function restorePalette(terminal: any, saved: Palette | undefined) {
  if (!saved) return;
  const palette = headlessPalettes.get(terminal);
  if (palette) {
    palette.colors = [...saved.colors];
    palette.defaults = [...saved.defaults];
    return;
  }
  const theme = terminal._core._themeService;
  if (!theme) throw new MessageError("engine.terminalPaletteOwnerIsUnavailable");
  const color = (rgba: number) => ({
    rgba,
    css: `#${(rgba >>> 8).toString(16).padStart(6, "0")}`,
  });
  const apply = (target: any, values: number[]) => {
    target.ansi = values.slice(0, 256).map(color);
    target.foreground = color(values[256]!);
    target.background = color(values[257]!);
    target.cursor = color(values[258]!);
  };
  apply(theme._restoreColors, saved.defaults);
  theme.modifyColors((target: any) => apply(target, saved.colors));
}

function attrs(value: any) {
  return {
    fg: value.fg,
    bg: value.bg,
    ext: value.extended._ext,
    url: value.extended._urlId,
  };
}

function restoreAttrs(value: any, saved: any) {
  value.fg = saved.fg;
  value.bg = saved.bg;
  value.extended._ext = saved.ext;
  value.extended._urlId = saved.url;
}

function params(value: any) {
  return {
    params: [...value.params],
    sub: [...value._subParams],
    indices: [...value._subParamsIdx],
    length: value.length,
    subLength: value._subParamsLength,
    rejectDigits: value._rejectDigits,
    rejectSubDigits: value._rejectSubDigits,
    digitIsSub: value._digitIsSub,
  };
}

function restoreParams(value: any, saved: any) {
  value.params.set(saved.params);
  value._subParams.set(saved.sub);
  value._subParamsIdx.set(saved.indices);
  value.length = saved.length;
  value._subParamsLength = saved.subLength;
  value._rejectDigits = saved.rejectDigits;
  value._rejectSubDigits = saved.rejectSubDigits;
  value._digitIsSub = saved.digitIsSub;
}

const geometryKeys = [
  "x",
  "y",
  "ybase",
  "ydisp",
  "scrollTop",
  "scrollBottom",
  "savedX",
  "savedY",
];

// Shared only by trusted native captures; external JSON never takes this shortcut.
const emptyAttributes = Object.freeze({});
function buffer(value: any, native: boolean) {
  return {
    ...JSON.parse(JSON.stringify({
      geometry: Object.fromEntries(geometryKeys.map((key) => [key, value[key]])),
      tabs: value.tabs,
      savedAttrs: attrs(value.savedCurAttrData),
      savedCharset: value.savedCharset,
    })),
    lines: Array.from({ length: value.lines.length }, (_, index) => {
      const line = value.lines.get(index);
      const extended: Record<string, { ext: number; url: number }> = {};
      const keys = Object.keys(line._extendedAttrs);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i]!;
        // Assignment to this special key would change the map prototype before validation.
        if (key === "__proto__") throw new MessageError("engine.invalidTerminalAttributes");
        const a = line._extendedAttrs[key];
        extended[key] = { ext: a._ext, url: a._urlId };
      }
      return {
        wrapped: line.isWrapped,
        length: line.length,
        data: native ? line._data.slice(0, line.length * 3) : Array.prototype.slice.call(line._data, 0, line.length * 3),
        combined: native && !Object.keys(line._combined).length ? emptyAttributes : { ...line._combined },
        extended: native && !keys.length ? emptyAttributes : extended,
      };
    }),
  };
}

// TXR1 is an optional representation of the normal buffer, never a stream
// of terminal commands. The trailing JSON retains the v1 snapshot metadata.
export function decodePackedSnapshot(frame: ArrayBuffer) {
  const invalid = (): never => { throw new MessageError("engine.invalidTerminalLine"); };
  const view = new DataView(frame);
  if (frame.byteLength < 10 || frame.byteLength > MAX_SNAPSHOT_BYTES) invalid();
  const chunked = view.getUint32(0) === 0x54585233;
  const progressive = chunked || view.getUint32(0) === 0x54585232;
  if (!progressive && view.getUint32(0) !== 0x54585231) invalid();
  const length = view.getUint32(frame.byteLength - 4, true);
  const stop = frame.byteLength - length - 4;
  if (stop < 6 || length > 2 << 20) invalid();
  const event = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(frame, stop, length)));
  if (event?.type !== 'snapshot' || event.sequence !== 1) invalid();
  const snapshot = event.snapshot;
  validateSnapshot(snapshot);
  const { cols, rows, normal, alternate } = snapshot;
  const count = rows + normal.geometry.ybase;
  if (snapshot.active !== 'normal' || normal.lines.length || alternate.lines.length ||
      count > rows + snapshot.scrollback || count * cols > MAX_NORMAL_CELLS) invalid();
  if (progressive && (!normal.geometry.ybase || normal.geometry.ydisp !== normal.geometry.ybase)) invalid();
  event.chunked = chunked;
  event.historyRows = progressive ? normal.geometry.ybase : 0;
  normal.lines = packedLines(view, stop, cols, count - event.historyRows);
  return event;
}

// Use the pinned provider, including its non-BMP tables. ASCII needs no lookup.
let packedWidth: (code: number) => number;
function unicodeWidth(code: number) {
  if (!packedWidth) new Unicode11Addon().activate({ unicode: { register(provider: any) {
    packedWidth = provider.wcwidth.bind(provider);
  } } } as any);
  return packedWidth(code);
}

function packedLines(view: DataView, stop: number, cols: number, count: number, history?: any, offset = 0, start = 4) {
  const invalid = (): never => { throw new MessageError("engine.invalidTerminalLine"); };
  const lines = [];
  // Validate each history frame completely before touching the live buffer. The second pass
  // writes directly into the reserved rows without another history-sized array.
  const passes = history ? 2 : 1;
  for (let pass = 0; pass < passes; pass++) {
    let pos = start;
    for (let i = 0; i < count; i++) {
      if (pos + 2 > stop) invalid();
      const header = view.getUint16(pos, true);
      pos += 2;
      const end = pos + (header & 0x7fff);
      if (end > stop || end - pos > cols * 13) invalid();
      // A trimmed row may already have been recycled as live output.
      const target = offset + i >= 0 ? history?.get(offset + i) : undefined;
      if (history && offset + i >= 0 && (!(target?._data instanceof Uint32Array) || target._data.length !== cols * 3)) invalid();
      const data = history ? (pass ? target?._data : undefined) : new Uint32Array(cols * 3);
      let wide = false;
      let fg = 0, bg = 0, cell = 0;
      while (pos < end) {
        if (cell >= cols * 3) invalid();
        if (view.getUint8(pos) === 128) {
          if (pos + 9 >= end) invalid();
          fg = view.getUint32(pos + 1, true);
          bg = view.getUint32(pos + 5, true);
          if ((fg | bg) >>> 28) invalid();
          pos += 9;
        }
        let code = view.getUint8(pos++);
        if (code === 129) {
          code = 0;
          for (let shift = 0; ; shift += 7) {
            if (pos === end || shift > 14) invalid();
            const byte = view.getUint8(pos++);
            code |= (byte & 127) << shift;
            if (byte < 128) break;
          }
          if (code < 160 || code > 0x110000 || (code >= 0xd800 && code <= 0xdfff)) invalid();
        } else if (code >= 127 || (code && code < 32)) invalid();
        if (wide !== (code === 0x110000)) invalid();
        const width = wide ? 0 : code < 128 ? 1 : unicodeWidth(code);
        if (!wide && !width) invalid();
        if (data) {
          data[cell] = wide ? 0 : (width << 22) | code;
          data[cell + 1] = fg;
          data[cell + 2] = bg;
        }
        wide = width === 2;
        cell += 3;
      }
      if (wide) invalid();
      if (!data) continue;
      const wrapped = !!(header & 0x8000);
      if (history) target.isWrapped = wrapped;
      else {
        for (; cell < data.length; cell += 3) data[cell] = 1 << 22;
        lines.push({ wrapped, length: cols, data, combined: emptyAttributes, extended: emptyAttributes });
      }
    }
    if (pos !== stop) invalid();
  }
  return lines;
}

// Only the ordered second recovery message may fill these rows. No output or
// resize has run since restore; leave cursor, viewport and selection untouched.
export function restoreHistory(terminal: any, frame: ArrayBuffer, count: number) {
  const buffer = terminal._core._bufferService.buffers.normal;
  const view = new DataView(frame);
  if (frame.byteLength < 6 || frame.byteLength > MAX_SNAPSHOT_BYTES || view.getUint32(0) !== 0x54584832 ||
      !Number.isSafeInteger(count) || count < 1 || count !== buffer.ybase ||
      count + terminal.rows !== buffer.lines.length || buffer.lines.length * terminal.cols > MAX_NORMAL_CELLS) {
    throw new MessageError("engine.invalidTerminalBuffer");
  }
  packedLines(view, frame.byteLength, terminal.cols, count, buffer.lines);
  if (buffer.ydisp < buffer.ybase) terminal.refresh?.(0, terminal.rows - 1);
}

// TXR3 interleaves native output only. Existing history can slide upward
// or fall off the ring, but cannot reflow or change in any other way.
export function beginHistory(terminal: any, count: number) {
  const buffer = terminal._core._bufferService.buffers.normal;
  const cols = terminal.cols;
  let received = 0, trimmed = 0;
  const listener = buffer.lines.onTrim((n: number) => { trimmed += n; });
  return {
    dispose: () => listener.dispose(),
    append(frame: ArrayBuffer) {
      const view = new DataView(frame);
      if (frame.byteLength < 16 || frame.byteLength > 14 + (12 << 10) || view.getUint32(0) !== 0x54584833 ||
          buffer !== terminal._core._bufferService.buffers.normal || terminal.cols !== cols || count - trimmed > buffer.ybase)
        throw new MessageError("engine.invalidTerminalBuffer");
      const rows = view.getUint16(12);
      if (!rows || received + rows > count) throw new MessageError("engine.invalidTerminalBuffer");
      packedLines(view, frame.byteLength, cols, rows, buffer.lines, received - trimmed, 14);
      received += rows;
      if (received === count) listener.dispose();
      if (buffer.ydisp < buffer.ybase) terminal.refresh?.(0, terminal.rows - 1);
    }
  };
}

type FillRow = (index: number, data: Uint32Array) => boolean;
function restoreBuffer(value: any, saved: any, attrTemplate: any, pending = 0, fill?: FillRow, owned = false) {
  value.clearAllMarkers();
  value.lines.length = 0;
  Object.assign(value, saved.geometry);
  value.tabs = { ...saved.tabs };
  value.savedCharset = saved.savedCharset;
  restoreAttrs(value.savedCurAttrData, saved.savedAttrs);
  if (fill) {
    // Like xterm's BufferLine.clone, skip the per-cell blank initialization:
    // the in-process Go callback fills every triple in the final array.
    const template = value.getBlankLine(attrTemplate);
    const Line = template.constructor;
    for (let i = 0; i < pending; i++) {
      const line = new Line(0);
      line.length = template.length;
      line._data = new Uint32Array(3 * line.length);
      line.isWrapped = fill(i, line._data);
      value.lines.push(line);
    }
  } else if (pending) {
    const blank = value.getBlankLine(attrTemplate);
    for (let i = 0; i < pending; i++) value.lines.push(blank.clone());
  }
  // Only the server decoder transfers exclusive ownership of validated cells.
  const Line = owned && value.getBlankLine(attrTemplate).constructor;
  for (const line of saved.lines) {
    const restored = owned ? new Line(0) : value.getBlankLine(attrTemplate, line.wrapped);
    restored.isWrapped = line.wrapped;
    restored.length = line.length;
    if (owned) restored._data = line.data;
    else if (restored._data.length === line.data.length) restored._data.set(line.data);
    else restored._data = new Uint32Array(line.data);
    restored._combined = { ...line.combined };
    restored._extendedAttrs = {};
    for (
      const [key, data] of Object.entries(line.extended) as [string, any][]
    ) {
      const extended = attrTemplate.extended.clone();
      extended._ext = data.ext;
      extended._urlId = data.url;
      restored._extendedAttrs[key] = extended;
    }
    value.lines.push(restored);
  }
}

function handlers(value: any[]) {
  return value.map((handler) => ({
    data: handler._data,
    hitLimit: handler._hitLimit,
    ...(handler._params ? { params: params(handler._params) } : {}),
  }));
}

function restoreHandlers(value: any[], saved: any[]) {
  if (value.length !== saved.length) {
    throw new MessageError("engine.xtermParserHandlersDiffer");
  }
  value.forEach((handler, index) => {
    handler._data = saved[index].data;
    handler._hitLimit = saved[index].hitLimit;
    if (saved[index].params) {
      handler._params = handler._params.clone();
      restoreParams(handler._params, saved[index].params);
    }
  });
}

// xterm 6 registers three list listeners per marker. With one OSC 8 link
// per row, each scroll would dispatch thousands of callbacks inside Goja.
// Keep xterm's marker/disposal API but index normal rows by absolute line.
export function indexHeadlessMarkers(terminal: any) {
  const buffers = terminal._core._bufferService.buffers;
  let current: any;
  const install = () => {
    const buffer = buffers.normal;
    if (buffer === current) return;
    current = buffer;
    const probe = buffer.addMarker(0);
    const Marker = probe.constructor;
    probe.dispose();
    let base = 0;
    const positions = new Map<any, number>();
    const rows = new Map<number, Set<any>>();
    const add = (marker: any, row: number) => {
      let group = rows.get(row);
      if (!group) rows.set(row, group = new Set());
      group.add(marker);
      positions.set(marker, row);
    };
    const clear = (row: number) => rows.get(row)?.forEach(marker => marker.dispose());
    Object.defineProperty(buffer, 'markers', {get: () => Array.from(positions.keys())});
    buffer.clearMarkers = (y: number) => clear(base + y);
    buffer.clearAllMarkers = () => positions.forEach((_, marker) => marker.dispose());
    buffer.addMarker = (y: number) => {
      const marker = new Marker(y);
      add(marker, base + y);
      Object.defineProperty(marker, 'line', {
        get: () => marker.isDisposed ? -1 : positions.get(marker)! - base,
        // Marker.dispose sets line to -1 before firing onDispose.
        set: () => {},
      });
      marker.onDispose(() => {
        const row = positions.get(marker)!;
        const group = rows.get(row);
        group?.delete(marker);
        if (!group?.size) rows.delete(row);
        positions.delete(marker);
      });
      return marker;
    };
    buffer.lines.onTrim((amount: number) => {
      for (let i = 0; i < amount; i++) clear(base++);
    });
    // Insert/delete are reflow operations; rebuild once per list event.
    const shift = (index: number, delta: number) => {
      rows.clear();
      positions.forEach((row, marker) => {
        if (row < base + index) add(marker, row);
        else if (row + delta < base + index) marker.dispose();
        else add(marker, row + delta);
      });
    };
    buffer.lines.onInsert(({index, amount}: any) => shift(index, amount));
    buffer.lines.onDelete(({index, amount}: any) => shift(index, -amount));
  };
  buffers.onBufferActivate(install); // reset replaces both buffers
  install();
}

export function captureTerminal(terminal: any, native = false) {
  const c = terminal._core;
  const b = c._bufferService.buffers;
  const h = c._inputHandler;
  const p = h._parser;
  if (
    p._oscParser._stack.paused || p._dcsParser._stack.paused ||
    h._parseStack.paused
  ) {
    throw new MessageError("engine.flushXtermWritesBeforeCapturingState");
  }
  const charset = c._charsetService;
  const normalMarkers = new Set(b.normal.markers);
  let linkNodes = 0, linkUnits = 0, scalarLinks = native;
  const snapshot = {
    version: "the8020.xterm-6.0.0.2",
    cols: terminal.cols,
    rows: terminal.rows,
    scrollback: terminal.options.scrollback,
    normal: buffer(b.normal, native),
    alternate: buffer(b.alt, native),
    active: b.active === b.alt ? "alternate" : "normal",
    modes: c.coreService.modes,
    decModes: c.coreService.decPrivateModes,
    hidden: c.coreService.isCursorHidden,
    initialized: c.coreService.isCursorInitialized,
    cursorStyle: terminal.options.cursorStyle,
    cursorBlink: terminal.options.cursorBlink,
    palette: paletteOf(terminal),
    charset: {
      glevel: charset.glevel,
      charset: charset.charset,
      charsets: charset._charsets,
    },
    mouse: {
      protocol: c.coreMouseService.activeProtocol,
      encoding: c.coreMouseService.activeEncoding,
    },
    attr: attrs(h._curAttrData),
    erase: attrs(h._eraseAttrDataInternal),
    title: h._windowTitle,
    icon: h._iconName,
    titles: h._windowTitleStack,
    icons: h._iconNameStack,
    stringInterim: h._stringDecoder._interim,
    utf8Interim: [...h._utf8Decoder.interim],
    parser: {
      state: p.currentState,
      initial: p.initialState,
      collect: p._collect,
      preceding: p.precedingJoinState,
      params: params(p._params),
      osc: {
        id: p._oscParser._id,
        state: p._oscParser._state,
        active: handlers(p._oscParser._active),
      },
      dcs: { id: p._dcsParser._ident, active: handlers(p._dcsParser._active) },
    },
    links: [...c._oscLinkService._dataByLinkId.values()].map((entry: any) => {
      const { id, key, data } = entry;
      const lines = entry.lines.map((marker: any) => {
        const buffer = normalMarkers.has(marker) ? "normal" : "alternate";
        if (!Number.isSafeInteger(marker.line)) scalarLinks = false;
        linkUnits += buffer.length;
        return { buffer, line: marker.line };
      });
      // xterm 6 emits {id?, uri}. Detach its scalar fields and omit undefined
      // like JSON. Preserve nonstandard restored metadata via the full copy.
      if (typeof id !== "number" || (key !== undefined && typeof key !== "string") ||
          typeof data?.uri !== "string" || (data.id !== undefined && typeof data.id !== "string") ||
          Object.keys(data).length !== (Object.prototype.hasOwnProperty.call(data, "id") ? 2 : 1)) {
        scalarLinks = false;
        return JSON.parse(JSON.stringify({ id, key, data, lines }));
      }
      if (!Number.isSafeInteger(id)) scalarLinks = false;
      // Entry, id, data, uri, lines, optional key and data.id. Each marker
      // contributes an object, buffer string and row number.
      linkNodes += 5 + Number(key !== undefined) + Number(data.id !== undefined) + 3 * lines.length;
      linkUnits += data.uri.length + (key?.length ?? 0) + (data.id?.length ?? 0);
      const info = data.id === undefined ? { uri: data.uri } : { id: data.id, uri: data.uri };
      return key === undefined ? { id, data: info, lines } : { id, key, data: info, lines };
    }),
    nextLinkId: c._oscLinkService._nextId,
  };
  // Cell arrays are already detached; JSON-copy the remaining engine metadata.
  const { normal, alternate, links, ...metadata } = snapshot;
  const result = { ...JSON.parse(JSON.stringify(metadata)), links, normal, alternate };
  checkSnapshot(result, native, false, scalarLinks ? { nodes: linkNodes, strings: linkUnits } : undefined);
  return result;
}

export function restoreTerminal(terminal: any, snapshot: any, preserveViewport = false, pending = 0, fill?: FillRow, owned = false) {
  checkSnapshot(snapshot, false, owned);
  if (snapshot.version !== "the8020.xterm-6.0.0.2") {
    throw new MessageError("engine.unknownStateVersion");
  }
  const active = terminal.buffer.active;
  const viewportY = preserveViewport && active.type === "normal" && snapshot.active === "normal" &&
      terminal.cols === snapshot.cols && active.viewportY < active.baseY ? active.viewportY : undefined;
  terminal.options.scrollback = snapshot.scrollback;
  terminal.resize(snapshot.cols, snapshot.rows);
  terminal.reset();
  const c = terminal._core;
  const b = c._bufferService.buffers;
  const h = c._inputHandler;
  if (fill) pending = snapshot.rows + snapshot.normal.geometry.ybase;
  if (pending && (!Number.isSafeInteger(pending) || pending < 0 || pending + snapshot.normal.lines.length !== snapshot.rows + snapshot.normal.geometry.ybase ||
      snapshot.normal.geometry.ybase > snapshot.scrollback)) throw new MessageError("engine.invalidTerminalBuffer");
  restoreBuffer(b.normal, snapshot.normal, h._curAttrData, pending, fill, owned);
  restoreBuffer(b.alt, snapshot.alternate, h._curAttrData, 0, undefined, owned);
  const before = b.active;
  b._activeBuffer = snapshot.active === "alternate" ? b.alt : b.normal;
  b._onBufferActivate.fire({ activeBuffer: b.active, inactiveBuffer: before });
  c.coreService.modes = { ...snapshot.modes };
  c.coreService.decPrivateModes = { ...snapshot.decModes };
  c.coreService.isCursorHidden = snapshot.hidden;
  c.coreService.isCursorInitialized = snapshot.initialized;
  terminal.options.cursorStyle = snapshot.cursorStyle;
  terminal.options.cursorBlink = snapshot.cursorBlink;
  restorePalette(terminal, snapshot.palette);
  c._charsetService.glevel = snapshot.charset.glevel;
  c._charsetService.charset = snapshot.charset.charset;
  c._charsetService._charsets = snapshot.charset.charsets;
  c.coreMouseService.activeProtocol = snapshot.mouse.protocol;
  c.coreMouseService.activeEncoding = snapshot.mouse.encoding;
  restoreAttrs(h._curAttrData, snapshot.attr);
  restoreAttrs(h._eraseAttrDataInternal, snapshot.erase);
  h._windowTitle = snapshot.title;
  h._iconName = snapshot.icon;
  h._windowTitleStack = [...snapshot.titles];
  h._iconNameStack = [...snapshot.icons];
  h._stringDecoder._interim = snapshot.stringInterim;
  h._utf8Decoder.interim.set(snapshot.utf8Interim);
  const p = h._parser;
  p.currentState = snapshot.parser.state;
  p.initialState = snapshot.parser.initial;
  p._collect = snapshot.parser.collect;
  p.precedingJoinState = snapshot.parser.preceding;
  restoreParams(p._params, snapshot.parser.params);
  const osc = snapshot.parser.osc;
  p._oscParser._id = osc.id;
  p._oscParser._state = osc.state;
  p._oscParser._active = osc.active.length
    ? p._oscParser._handlers[osc.id] ?? []
    : [];
  restoreHandlers(p._oscParser._active, osc.active);
  const dcs = snapshot.parser.dcs;
  p._dcsParser._ident = dcs.id;
  p._dcsParser._active = dcs.active.length
    ? p._dcsParser._handlers[dcs.id] ?? []
    : [];
  restoreHandlers(p._dcsParser._active, dcs.active);
  const links = c._oscLinkService;
  links._dataByLinkId.clear();
  links._entriesWithId.clear();
  links._nextId = snapshot.nextLinkId;
  for (const saved of snapshot.links) {
    const entry = {
      id: saved.id,
      key: saved.key,
      data: saved.data,
      lines: [] as any[],
    };
    links._dataByLinkId.set(entry.id, entry);
    if (entry.key !== undefined) links._entriesWithId.set(entry.key, entry);
    for (const line of saved.lines) {
      const owner = line.buffer === "normal" ? b.normal : b.alt;
      const marker = owner.addMarker(line.line);
      entry.lines.push(marker);
      marker.onDispose(() => links._removeMarkerFromLink(entry, marker));
    }
  }
  if (viewportY !== undefined) {
    b.active.ydisp = Math.min(viewportY, b.active.ybase);
    c._bufferService.isUserScrolling = b.active.ydisp < b.active.ybase;
  }
  // Install the restored scroll range before input or rendering sees the view.
  c._viewport?._sync();
  terminal.refresh?.(0, terminal.rows - 1);
}

// This boundary accepts only bounded JSON data, never objects with behavior.
// Detailed engine access is intentionally confined to this versioned module.
const attributeColumn = /^\d+$/;

export function validateSnapshot(snapshot: any): void {
  checkSnapshot(snapshot, false, false);
}

// Exact row and scalar-link charges apply only to locally constructed shapes.
function checkSnapshot(snapshot: any, native: boolean, decoded: boolean, links?: { nodes: number; strings: number }): void {
  let nodes = links?.nodes ?? 0;
  let strings = links?.strings ?? 0;
  if (strings > MAX_STRING_UNITS) throw new MessageError("engine.terminalStateExceedsTextBounds");
  const cellArrays = new Set<any[] | Uint32Array>();
  const walk = (value: any, depth: number): void => {
    if (++nodes > 3_000_000 || depth > 32) {
      throw new MessageError("engine.terminalStateExceedsStructuralBounds");
    }
    if (typeof value === "string") {
      strings += value.length;
      if (strings > MAX_STRING_UNITS) {
        throw new MessageError("engine.terminalStateExceedsTextBounds");
      }
    } else if (typeof value === "number") {
      if (!Number.isSafeInteger(value)) {
        throw new MessageError("engine.invalidTerminalStateNumber");
      }
    } else if (value !== null && typeof value === "object") {
      // Only local captures have exact, precharged row shapes. Walk every
      // external row, even when its cell array was decoded natively.
      if (links && value === snapshot.links) return;
      if (native && (value === snapshot.normal.lines || value === snapshot.alternate.lines)) return;
      if (Array.isArray(value) || cellArrays.has(value)) {
        if (cellArrays.has(value)) {
          // Cells are already validated; retain their structural budget.
          nodes += value.length;
          if (nodes > 3_000_000 || (value.length && depth + 1 > 32)) {
            throw new MessageError("engine.terminalStateExceedsStructuralBounds");
          }
        } else for (let i = 0; i < value.length; i++) walk(value[i], depth + 1);
      } else {
        if (Object.getPrototypeOf(value) !== Object.prototype) {
          throw new MessageError("engine.terminalStateMustBePlainJson");
        }
        const keys = Object.keys(value);
        for (let i = 0; i < keys.length; i++) {
          const key = keys[i]!;
          if (
            key === "__proto__" || key === "constructor" || key === "prototype"
          ) throw new MessageError("engine.invalidTerminalStateKey");
          walk(value[key], depth + 1);
        }
      }
    } else if (value !== null && typeof value !== "boolean") {
      throw new MessageError("engine.terminalStateMustContainOnlyJsonValues");
    }
  };
  const integer = (n: any, min: number, max: number): boolean =>
    Number.isSafeInteger(n) && n >= min && n <= max;
  if (
    snapshot?.version !== "the8020.xterm-6.0.0.2" ||
    !integer(snapshot.cols, 2, 500) || !integer(snapshot.rows, 1, 200) ||
    !integer(
      snapshot.scrollback,
      0,
      retainedScrollback(snapshot.cols, snapshot.rows),
    ) ||
    !["normal", "alternate"].includes(snapshot.active)
  ) throw new MessageError("engine.invalidTerminalStateGeometryOrVersion");
  for (
    const [name, value] of [["normal", snapshot.normal], [
      "alternate",
      snapshot.alternate,
    ]] as const
  ) {
    const lineLimit = snapshot.rows +
      (name === "normal" ? snapshot.scrollback : 0);
    if (
      !Array.isArray(value?.lines) || value.lines.length > lineLimit ||
      Object.keys(value.geometry).sort().join() !==
        [...geometryKeys].sort().join()
    ) throw new MessageError("engine.invalidTerminalBuffer");
    for (const [key, n] of Object.entries(value.geometry)) {
      if (!integer(n, 0, key === "x" || key === "savedX" ? 500 : 5200)) {
        throw new MessageError("engine.invalidTerminalCursorOrMargins");
      }
    }
    for (const line of value.lines) {
      // Only locally captured or fully decoded Uint32Arrays guarantee exact uint32 cells.
      const typed = (native || decoded || line.combined === emptyAttributes) && line.data instanceof Uint32Array;
      if (
        !integer(line.length, 0, 500) || (!typed && !Array.isArray(line.data)) ||
        line.data.length !== line.length * 3 ||
        typeof line.wrapped !== "boolean"
      ) throw new MessageError("engine.invalidTerminalLine");
      const data = line.data;
      if (native) {
        // Row, two scalars, two maps, dense array and its cells. Charge
        // combined strings and extended {ext, url} below while checking them.
        nodes += 6 + data.length;
        if (typed && line.combined === emptyAttributes && line.extended === emptyAttributes) continue;
      }
      if (!typed) for (let index = 0; index < data.length; index++) {
        const n = data[index];
        // Exact uint32 values only; indexed reads also reject sparse entries.
        if ((n >>> 0) !== n) throw new MessageError("engine.invalidTerminalLine");
      }
      if (!native) cellArrays.add(data);
      const combined = Object.keys(line.combined);
      for (let i = 0; i < combined.length; i++) {
        const key = combined[i]!;
        if (
          !attributeColumn.test(key) || !integer(Number(key), 0, 499) ||
          typeof line.combined[key] !== "string"
        ) throw new MessageError("engine.invalidTerminalCombinedText");
        if (native) strings += line.combined[key].length;
      }
      const extended = Object.keys(line.extended);
      if (native) {
        nodes += combined.length + 3 * extended.length;
        if (strings > MAX_STRING_UNITS) throw new MessageError("engine.terminalStateExceedsTextBounds");
      }
      for (let i = 0; i < extended.length; i++) {
        const key = extended[i]!;
        const attr = line.extended[key];
        if (
          !attributeColumn.test(key) || !integer(Number(key), 0, 499) ||
          !integer(attr.ext, 0, 0xffff_ffff) ||
          !integer(attr.url, 0, Number.MAX_SAFE_INTEGER)
        ) throw new MessageError("engine.invalidTerminalAttributes");
      }
    }
  }
  if (
    !Array.isArray(snapshot.links) || snapshot.links.length > 32_768 ||
    snapshot.utf8Interim?.length !== 3 ||
    snapshot.palette?.colors.length !== 259 ||
    snapshot.palette?.defaults.length !== 259
  ) throw new MessageError("engine.invalidTerminalParserOrPaletteState");
  walk(snapshot, 0);
}

// Bound retained variable-width strings as well as cells. Called after bounded
// output batches, never by an idle timer or a browser's consumption rate.
export function checkEngineTextBounds(terminal: any): void {
  const c = terminal._core;
  if (c._oscLinkService._dataByLinkId.size > 32_768) {
    throw new MessageError("engine.terminalHyperlinkLimitExceeded");
  }
  let units = 0;
  for (
    const b of [c._bufferService.buffers.normal, c._bufferService.buffers.alt]
  ) {
    for (let i = 0; i < b.lines.length; i++) {
      const combined = b.lines.get(i)._combined;
      for (const key in combined) units += combined[key].length;
    }
  }
  for (const entry of c._oscLinkService._dataByLinkId.values()) {
    units += (entry.data.uri?.length ?? 0) + (entry.data.id?.length ?? 0);
  }
  const h = c._inputHandler;
  units += h._windowTitle.length + h._iconName.length;
  for (const text of [...h._windowTitleStack, ...h._iconNameStack]) {
    units += text.length;
  }
  for (
    const handler of [
      ...h._parser._oscParser._active,
      ...h._parser._dcsParser._active,
    ]
  ) units += handler._data?.length ?? 0;
  if (units > MAX_STRING_UNITS) {
    throw new MessageError("engine.terminalRetainedTextLimitExceeded");
  }
}

/** Keep the pinned DOM renderer's text and block geometry on the cell grid. */
export function installTerminalMetrics(terminal: any): void {
  const renderer = terminal._core._renderService._renderer.value;
  // Strip OSC's forced dashed style only from the renderer's scratch cell, preserving SGR underlines and buffer metadata.
  const cell = renderer._rowFactory._workCell;
  let extended = cell.extended;
  Object.defineProperty(cell, 'extended', { configurable: true, get: () => extended, set: value => {
    extended = value.urlId ? value.clone() : value;
    if (value.urlId) extended.urlId = 0;
  } });
  const cache = renderer._widthCache;
  let spacingUnmeasured = false;
  cache._measure = (text: string, variant: number) => {
    const element = cache._measureElements[variant];
    element.textContent = text.repeat(32);
    // offsetWidth rounds the entire run; that error accumulates across a terminal row.
    const width = (parseFloat(element.ownerDocument.defaultView.getComputedStyle(element).width) || 0) / 32;
    if (text === 'W' && variant === 0 && width === 0) spacingUnmeasured = true;
    return width;
  };
  renderer.handleCharSizeChanged();
  const factory = renderer._rowFactory;
  const createRow = factory.createRow;
  factory.createRow = function (...args: any[]): HTMLSpanElement[] {
    // A hidden font measurement must not leave a full-cell gap after the view returns.
    if (spacingUnmeasured && cache.get('W', false, false) > 0) {
      spacingUnmeasured = false;
      renderer._setDefaultSpacing();
    }
    const cellWidth = args[7];
    return createRow.apply(this, args).flatMap((span: HTMLSpanElement) => {
      const text = span.textContent || '';
      if (!/[\u2580-\u259f]/u.test(text)) return [span];
      return text.match(/([\u2580-\u259f])\1*|[^\u2580-\u259f]+/gu)!.map(part => {
        const node = span.cloneNode(false) as HTMLSpanElement;
        node.textContent = part;
        const code = part.charCodeAt(0);
        if (code >= 0x2580 && code <= 0x259f) {
          node.style.width = `${part.length * cellWidth}px`;
          node.style.letterSpacing = '0';
          // Keep selectable text and its foreground; draw geometry independently of font ink bounds.
          node.style.webkitTextFillColor = 'transparent';
          if (code === 0x2588) node.style.backgroundColor = 'currentColor';
          else node.style.backgroundImage = blockBackground(code);
          node.style.backgroundSize = code >= 0x2591 && code <= 0x2593 ? '2px 2px' : `${cellWidth}px 100%`;
          node.style.backgroundRepeat = 'repeat';
        }
        return node;
      });
    });
  };
}

function blockBackground(code: number): string {
  const band = (direction: string, percent: number) =>
    `linear-gradient(to ${direction}, currentColor ${percent}%, transparent ${percent}%)`;
  if (code === 0x2580) return band('bottom', 50);
  if (code <= 0x2588) return band('top', (code - 0x2580) * 12.5);
  if (code <= 0x258f) return band('right', (0x2590 - code) * 12.5);
  if (code === 0x2590) return band('left', 50);
  if (code <= 0x2593) return `conic-gradient(currentColor ${(code - 0x2590) * 25}%, transparent 0)`;
  if (code === 0x2594) return band('bottom', 12.5);
  if (code === 0x2595) return band('left', 12.5);
  const quadrants = [4, 8, 1, 13, 9, 7, 11, 2, 6, 14][code - 0x2596];
  return `conic-gradient(${[2, 8, 4, 1].map((bit, i) => `${quadrants & bit ? 'currentColor' : 'transparent'} ${i * 25}% ${(i + 1) * 25}%`).join(',')})`;
}

/** Use the full content box: xterm's scrollbar overlays the terminal grid. */
export function terminalDimensions(terminal: any): { cols: number; rows: number } | undefined {
  const element = terminal.element as HTMLElement | undefined;
  if (!element) return;
  const { width, height } = terminal._core._renderService.dimensions.css.cell;
  if (!width || !height) return;
  const style = element.ownerDocument.defaultView!.getComputedStyle(element);
  return {
    cols: Math.max(2, Math.floor((element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)) / width)),
    rows: Math.max(1, Math.floor((element.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)) / height)),
  };
}

/** Match xterm's renderer timeout: subsequent writes no longer defer painting. */
export function endSynchronizedOutput(terminal: any): void {
  terminal._core.coreService.decPrivateModes.synchronizedOutput = false;
}

/** Observe the parsed frame end before later bytes mutate the completed display. */
export function onSynchronizedOutputEnd(
  terminal: any,
  callback: () => void,
): () => void {
  const input = terminal._core._inputHandler;
  const core = terminal._core.coreService;
  const reset = input.resetModePrivate;
  input.resetModePrivate = function (...args: any[]) {
    const result = reset.apply(this, args);
    // The renderer's timeout may have cleared the mode before the actual end arrives.
    if (args[0].params.subarray(0, args[0].length).includes(2026) && !core.decPrivateModes.synchronizedOutput) callback();
    return result;
  };
  return () => {
    input.resetModePrivate = reset;
  };
}

/** Keep the existing DOM and scrollbar stable while a resize redraw is parsed. */
export function installTerminalResize(terminal: any): { begin(): void; release(): void; refresh(): void } {
  const core = terminal._core, render = core._renderService;
  const viewport = core._viewport;
  let held = false, synchronized = false;
  let expires = 0;
  let quiet: ReturnType<typeof setTimeout>, deadline: ReturnType<typeof setTimeout>;
  const bindRenderer = () => {
    const renderer = render._renderer.value;
    for (const name of ["renderRows", "handleResize", "clear"]) {
      const original = renderer[name];
      renderer[name] = (...args: any[]) => { if (!held) return original.apply(renderer, args); };
    }
  };
  bindRenderer();
  const sync = viewport._sync;
  viewport._sync = (...args: any[]) => { if (!held) return sync.apply(viewport, args); };
  const present = (force = false) => {
    if (!held && !force) return;
    held = false;
    clearTimeout(quiet); clearTimeout(deadline);
    render.handleResize(terminal.cols, terminal.rows);
    viewport._latestYDisp = undefined;
    viewport._sync();
    terminal.refresh(0, terminal.rows - 1);
    if (!render._isPaused) {
      render._renderDebouncer.dispose();
      render._renderDebouncer._innerRefresh();
    }
  };
  const release = () => { expires = 0; present(); };
  // Scroll-on-input runs before onData; it must see the rebuilt scrollbar range.
  const scrolling = ["scrollLines", "scrollToLine"].map(name => {
    const original = viewport[name];
    viewport[name] = (...args: any[]) => { release(); return original.apply(viewport, args); };
    return { name, original };
  });
  const hold = () => {
    if (held || performance.now() >= expires) return;
    held = true;
    synchronized = terminal.modes.synchronizedOutputMode;
    deadline = setTimeout(release, expires - performance.now());
    if (!synchronized) quiet = setTimeout(present, 300);
  };
  core._register(terminal.parser.registerCsiHandler({ prefix: "?", final: "h" }, (params: number[]) => {
    if (params.includes(2026)) {
      hold();
      if (held) { synchronized = true; clearTimeout(quiet); }
    }
    return false;
  }));
  core._register(terminal.parser.registerCsiHandler({ final: "J" }, (params: number[]) => {
    // Transcript formatting can finish after the initial silent-resize grace period.
    if (params[0] === 3) hold();
    return false;
  }));
  const stop = onSynchronizedOutputEnd(terminal, present);
  core._register(terminal.onWriteParsed(() => {
    if (held && !synchronized) {
      clearTimeout(quiet);
      quiet = setTimeout(present, 120);
    }
  }));
  core._register({ dispose() {
    clearTimeout(quiet); clearTimeout(deadline); stop();
    for (const { name, original } of scrolling) viewport[name] = original;
    viewport._sync = sync;
  } });
  return {
    begin() {
      expires = performance.now() + 5000;
      hold();
    },
    release,
    refresh() {
      if (!terminal.element.checkVisibility()) return;
      // A visible footer can receive clicks even if xterm missed its visibility transition.
      if (render._isPaused) render._handleIntersectionChange({ isIntersecting: true });
      // Replace the DOM renderer, not the parser, input handlers or scrollback.
      // setRenderer disposes the previous rows, styles and glyph cache.
      const previous = render._renderer.value;
      const renderer = core._createRenderer();
      if (terminal.modes.synchronizedOutputMode) {
        // Keep the last complete frame until the application finishes its redraw.
        previous._rowElements.forEach((row: HTMLElement, i: number) => {
          renderer._rowElements[i]?.replaceChildren(...row.childNodes);
        });
      }
      render.setRenderer(renderer);
      installTerminalMetrics(terminal);
      guardTerminalPaint(terminal);
      bindRenderer();
      if (terminal.textarea === document.activeElement) renderer.handleFocus();
      render.handleDevicePixelRatioChange();
      expires = 0;
      present(true);
    },
  };
}

function guardTerminalPaint(terminal: any): void {
  const render = terminal._core._renderService, renderer = render._renderer.value;
  // Focus, selection and buffer switches bypass xterm's normal refresh queue.
  // Never paint a partially erased synchronized frame through these paths.
  for (const name of ["renderRows", "clear"]) {
    const original = renderer[name];
    renderer[name] = (...args: any[]) => {
      if (render._isPaused || terminal.modes.synchronizedOutputMode) {
        terminal.refresh(0, terminal.rows - 1);
        return;
      }
      return original.apply(renderer, args);
    };
  }
}

// Query responses originate synchronously in xterm's parser. Suppress only that
// origin in a view: keyboard, paste, focus, and mouse events outside parsing keep
// their ordinary xterm encoding. The canonical headless owner answers queries.
export function installTerminalView(terminal: any): void {
  const render = terminal._core._renderService;
  guardTerminalPaint(terminal);
  const theme = terminal._core._themeService;
  // Whole rows leave spare pixels; paint the entire surface with the active palette.
  const paintBackground = () => terminal.element.style.backgroundColor = theme.colors.background.css;
  paintBackground();
  terminal._core._register(theme.onChangeColors(paintBackground));
  onSynchronizedOutputEnd(terminal, () => {
    if (render._isPaused) return;
    // DEC 2026 reset already queued the completed rows. Flush that render now:
    // the next begin marker can otherwise suppress its animation frame forever.
    render._renderDebouncer.dispose();
    render._renderDebouncer._innerRefresh();
  });
  const handler = terminal._core._inputHandler;
  const core = terminal._core.coreService;
  const parse = handler.parse.bind(handler);
  const send = core.triggerDataEvent.bind(core);
  let parsing = false;
  handler.parse = (...args: any[]) => {
    parsing = true;
    try {
      return parse(...args);
    } finally {
      parsing = false;
    }
  };
  core.triggerDataEvent = (...args: any[]) => {
    if (!parsing) send(...args);
  };
}

/** One bounded transcript: shell ranges separated by each application's final screen. */
export function terminalArchiveRecorder(terminal: any, text: (lines: any[]) => string) {
  type Line = {text: string; cells: number};
  const buffers = terminal._core._bufferService.buffers;
  let history: Line[] = [], alternate: Line[] = [];
  let boundary: any, column = 0;
  let hiddenCursor = false, normalFullscreen = false, normalLeaving = false;
  const bounded = (lines: Line[]) => {
    let cells = lines.reduce((sum, line) => sum + line.cells, 0), start = 0;
    while (lines.length - start > 5000 || cells > MAX_NORMAL_CELLS) cells -= lines[start++].cells;
    return lines.slice(start);
  };
  const lines = (buffer: any, start: number, end: number, firstColumn = 0): Line[] => {
    if (end <= start) return [];
    const source = Array.from({length: end - start}, (_, i) => {
      const line = buffer.lines.get(start + i);
      return {Data: line._data, Length: line.length, Combined: line._combined, Start: i ? 0 : firstColumn};
    });
    return text(source).split('\n').map((value, i) => ({text: value, cells: source[i].Length - source[i].Start}));
  };
  const position = () => {
    const buffer = buffers.normal;
    let row = boundary && !boundary.isDisposed ? boundary.line : 0;
    let x = boundary && !boundary.isDisposed ? column : 0;
    while (row + 1 < buffer.lines.length && buffer.lines.get(row + 1).isWrapped && x >= buffer.lines.get(row).getTrimmedLength()) {
      x -= buffer.lines.get(row++).getTrimmedLength();
    }
    return {row, x};
  };
  const mark = (x = buffers.normal.x) => {
    boundary?.dispose();
    let row = buffers.normal.ybase + buffers.normal.y;
    column = x;
    while (row > 0 && buffers.normal.lines.get(row).isWrapped) column += buffers.normal.lines.get(--row).getTrimmedLength();
    boundary = buffers.normal.addMarker(row);
  };
  const resize = terminal.resize;
  terminal.resize = (cols: number, rows: number) => {
    const start = position(), buffer = buffers.normal;
    const onCursorLine = boundary && !boundary.isDisposed && start.row === buffer.ybase + buffer.y;
    resize.call(terminal, cols, rows);
    // xterm truncates the cursor line instead of reflowing it on a shrink.
    if (onCursorLine) mark(Math.min(start.x, cols - 1));
  };
  const normal = () => {
    const buffer = buffers.normal, cursor = buffer.ybase + buffer.y;
    let end = cursor + (buffer.x > 0 ? 1 : 0);
    for (let i = buffer.lines.length - 1; i >= end; i--) {
      if (buffer.lines.get(i).getTrimmedLength()) { end = i + 1; break; }
    }
    const {row: start, x} = position();
    // A saved partial shell line is not new output after the application returns.
    if (end === start + 1 && cursor === start && buffer.x <= x && buffer.lines.get(start).getTrimmedLength() <= x) return [];
    return lines(buffer, start, end, x);
  };
  const sample = () => {
    if (normalLeaving || buffers.active !== buffers.alt && !normalFullscreen) return;
    const value = normalFullscreen ? lines(buffers.normal, buffers.normal.ybase, buffers.normal.lines.length) : lines(buffers.alt, 0, buffers.alt.lines.length);
    // Applications can clear the screen before restoring shell mode.
    if (value.some(line => line.text.trim())) alternate = value;
  };
  const mode = (params: number[]) => params.some(p => p === 47 || p === 1047 || p === 1049);
  const enter = terminal.parser.registerCsiHandler({prefix: '?', final: 'h'}, (params: number[]) => {
    if (params.includes(25)) {
      hiddenCursor = false;
      if (normalFullscreen && normalLeaving) {
        sample(); history = bounded([...history, ...alternate]); alternate = [];
        normalFullscreen = normalLeaving = false; mark();
      }
    }
    if (mode(params) && buffers.active === buffers.normal) {
      sample(); history = bounded([...history, ...(normalFullscreen ? alternate : normal())]);
      mark();
      alternate = []; normalFullscreen = normalLeaving = false;
    }
    return false;
  });
  const leave = terminal.parser.registerCsiHandler({prefix: '?', final: 'l'}, (params: number[]) => {
    if (params.includes(25)) hiddenCursor = true;
    if (params.includes(1) && normalFullscreen) { sample(); normalLeaving = true; }
    if (mode(params) && buffers.active === buffers.alt) {
      sample(); history = bounded([...history, ...alternate]); alternate = [];
    }
    return false;
  });
  const home = terminal.parser.registerCsiHandler({final: 'H'}, (params: number[]) => {
    // shortcut: normal-buffer visits need these signals; add shell lifecycle markers if other redraw protocols need support.
    if (buffers.active === buffers.normal && hiddenCursor && terminal.modes.applicationCursorKeysMode && params.every(p => p <= 1)) {
      if (!normalFullscreen) {
        history = bounded([...history, ...normal()]); alternate = []; normalFullscreen = true;
      } else sample();
    }
    return false;
  });
  const reset = terminal.parser.registerEscHandler({final: 'c'}, () => {
    sample();
    history = bounded([...history, ...(buffers.active === buffers.alt || normalFullscreen ? alternate : normal())]);
    alternate = []; normalFullscreen = normalLeaving = hiddenCursor = false;
    boundary?.dispose(); boundary = undefined; column = 0;
    return false;
  });
  return {
    sample,
    checkpoint: () => ({history, alternate, boundary:boundary && !boundary.isDisposed ? boundary.line : undefined, column, hiddenCursor, normalFullscreen, normalLeaving}),
    restore: (saved:any) => {
      if (!saved || typeof saved !== 'object') throw new MessageError('engine.terminalStateMustBePlainJson');
      const check = (value:any): Line[] => {
        if (!Array.isArray(value) || value.length > 5000 || value.some(line => !line || typeof line.text !== 'string' || line.text.length > MAX_NORMAL_CELLS || !Number.isInteger(line.cells) || line.cells < 0 || line.cells > MAX_NORMAL_CELLS)) throw new MessageError('engine.invalidTerminalLine');
        return bounded(value);
      };
      history = check(saved.history); alternate = check(saved.alternate);
      if (!Number.isInteger(saved.column) || saved.column < 0 || saved.column > MAX_NORMAL_CELLS || saved.boundary !== undefined && (!Number.isInteger(saved.boundary) || saved.boundary < 0 || saved.boundary >= buffers.normal.lines.length)) throw new MessageError('engine.invalidTerminalCursorOrMargins');
      boundary?.dispose(); boundary = saved.boundary === undefined ? undefined : buffers.normal.addMarker(saved.boundary);
      column = saved.column; hiddenCursor = !!saved.hiddenCursor; normalFullscreen = !!saved.normalFullscreen; normalLeaving = !!saved.normalLeaving;
    },
    capture: () => {
      sample();
      const tail = buffers.active === buffers.alt || normalFullscreen ? alternate : normal();
      return {version: 2, capturedAt: new Date().toISOString(), text: bounded([...history, ...tail]).map(line => line.text).join('\n')};
    },
    dispose: () => { enter.dispose(); leave.dispose(); home.dispose(); reset.dispose(); boundary?.dispose(); terminal.resize = resize; }
  };
}
