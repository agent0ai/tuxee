import {TerminalEngine} from './engine';
import {MessageError} from '../message';
import {endSynchronizedOutput, indexHeadlessMarkers, restoreTerminal, setTerminalBackground, terminalArchiveRecorder} from './state';
let engine: TerminalEngine;
let recorder: ReturnType<typeof terminalArchiveRecorder>;
export function init(cols: number, rows: number) {
  engine = new TerminalEngine({columns:cols, rows});
  indexHeadlessMarkers(engine.terminal);
  recorder = terminalArchiveRecorder(engine.terminal, (globalThis as any).__archiveText);
}
function result(reply:number[] = []) {
  return JSON.stringify({reply,synchronized:engine.terminal.modes.synchronizedOutputMode});
}
export async function apply(bytes: number[], columns?:number, rows?:number) {
  const replies = await engine.applyBatch([{data:bytes.length ? new Uint8Array(bytes) : undefined, size:columns ? {columns,rows:rows!} : undefined}]);
  return result(Array.from(replies[0]??[]));
}
// Keep cells packed through validation and encode them natively, without
// materializing millions of boxed numbers in the interpreter.
type Encode = (prefix:string, lines:unknown[], middle:string, alternate:unknown[], suffix:string) => void;
const prefix = (value:unknown) => JSON.stringify(value).slice(0, -1);
export async function capture(encode:Encode, checkpoint = false) {
  const {normal, alternate, ...metadata} = await engine.capture(true);
  const {lines, ...normalMeta} = normal;
  const {lines:altLines, ...altMeta} = alternate;
  const start = checkpoint ? '{"version":1,"display":' : '';
  const end = checkpoint ? `,"archive":${JSON.stringify(recorder.checkpoint())}}` : '';
  encode(`${start}${prefix(metadata)},"normal":${prefix(normalMeta)},"lines":`, lines,
    `},"alternate":${prefix(altMeta)},"lines":`, altLines, `}}${end}`);
}
export function checkpoint(encode:Encode) { return capture(encode, true); }
type Fill = (index:number, data:Uint32Array)=>boolean;
export function restore(data:string, fill?:Fill) {
  install(JSON.parse(data), fill);
}
// Go removes only v1 decimal arrays. Require every placeholder in order,
// validate each uint32 and retain normal structural and attribute checks.
export function restoreCells(data:string, count:number, decode:Fill) {
  const saved = JSON.parse(data);
  let index = 0;
  for (const buffer of [saved.display.normal, saved.display.alternate]) {
    for (const line of buffer.lines) {
      if (line.data !== "\0" + index || !Number.isInteger(line.length) || line.length < 0 || line.length > 500) {
        return 'retry';
      }
      line.data = new Uint32Array(3 * line.length);
      if (!decode(index++, line.data)) return 'retry';
    }
  }
  if (index !== count) return 'retry';
  install(saved, undefined, true);
}
function install(saved:any, fill?:Fill, owned = false) {
  if (saved?.version !== 1) throw new MessageError('engine.unknownStateVersion');
  recorder.dispose();
  restoreTerminal(engine.terminal, saved.display, false, 0, fill, owned);
  recorder = terminalArchiveRecorder(engine.terminal, (globalThis as any).__archiveText);
  recorder.restore(saved.archive);
}
export function background(color: string, foreground: string) { setTerminalBackground(engine.terminal, color, foreground); }
export function flush() {endSynchronizedOutput(engine.terminal);return result();}
export function sampleArchive() { recorder.sample(); }
export function archive() { return JSON.stringify(recorder.capture()); }
export async function close() {recorder.dispose(); await engine.close();}
