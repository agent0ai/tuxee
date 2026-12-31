import { formatDateTime, t, errorText } from './i18n';
import { TerminalDisplay } from './display';
import { TerminalInputDraft } from './terminal-draft';
import { Terminal } from '@xterm/xterm';
import { installTerminalView, installTerminalMetrics, installTerminalUnicode, installTerminalResize, terminalDimensions, decodePackedSnapshot, beginHistory, restoreHistory, restoreTerminal, terminalTheme, setTerminalBackground, retainedScrollback, MAX_SNAPSHOT_BYTES } from './terminal/state';
import { installTerminalTouch } from './terminal/interaction';
import { installTerminalClipboard } from './terminal/clipboard';
import { installTerminalLinks, terminalLink, terminalPathPrefix } from './terminal/paths';
import { api, APIError, button, el, notify, ask, popover, confirmAction, focusPanelChrome } from './ui';
import { registerFileDrop, registerUploadInput, setDropFeedback, shellPaths, animateFileDrop, type DraggedFile } from './file-drag';
import { readFileClipboard } from './file-clipboard';
import { uploadBatch, type UploadSource } from './transfers';
import { id, join, type Panel, type Hooks, type View, type TerminalInfo } from './model';
const creating = new Map<string, Promise<TerminalInfo>>();
export const TERMINAL_FONT = { size: 13, family: 'ui-monospace, SFMono-Regular, Consolas, monospace', maxFamilyLength: 512 } as const;
function terminalFontFamily(value: string) {
    const style = document.createElement('span').style;
    style.fontFamily = value;
    // Serialize before xterm interpolates CSS, including quotes closed by the parser.
    return style.fontFamily || TERMINAL_FONT.family;
}
// archiveText is the read-only text view of terminal output used by post mortem and previews.
export function archiveText(fontFamily: string, fontSize: number) {
    const pre = el('pre', 'terminal-text'); pre.tabIndex = 0;
    pre.setAttribute('role', 'textbox'); pre.setAttribute('aria-readonly', 'true'); pre.setAttribute('aria-multiline', 'true');
    pre.setAttribute('aria-label', t("term.terminalContentsAsText"));
    pre.style.fontFamily = terminalFontFamily(fontFamily); pre.style.fontSize = `${fontSize}px`;
    // Rows are as tall as the live terminal's: the font's natural height, rounded up to whole device pixels.
    const probe = el('span', '', 'W'), ratio = window.devicePixelRatio || 1;
    Object.assign(probe.style, { position: 'absolute', visibility: 'hidden', whiteSpace: 'pre', lineHeight: 'normal', fontFamily: pre.style.fontFamily, fontSize: pre.style.fontSize });
    document.body.append(probe);
    const height = probe.getBoundingClientRect().height; probe.remove();
    if (height) pre.style.lineHeight = `${Math.ceil(height * ratio) / ratio}px`;
    pre.addEventListener('keydown', event => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
            event.preventDefault(); const range = document.createRange(); range.selectNodeContents(pre);
            const selection = window.getSelection(); selection?.removeAllRanges(); selection?.addRange(range);
        }
    });
    return pre;
}
export async function terminateTerminal(panel: Panel) {
    await creating.get(panel.id);
    if (!panel.terminal) return;
    try { await api(`/terminals/${panel.terminal}`, 'DELETE'); }
    catch (error) { if (!(error instanceof APIError && error.status === 404)) throw error; }
}

export class TerminalView implements View {
    readonly term: Terminal;
    private display: TerminalDisplay;
    get tabLabel() { return this.display.tabLabel; }
    private socket?: WebSocket;
    private viewer = id();
    private disposed = false;
    private controller = false;
    private ready = false;
    private ended = false;
    private attempt = 0;
    private reconnect?: ReturnType<typeof setTimeout>;
    private probe?: { nonce: string; timer: ReturnType<typeof setTimeout> };
    private renderedTerminal?: string;
    private resizeTimer?: ReturnType<typeof setTimeout>;
    private observer: ResizeObserver;
    private queue: Uint8Array[] = [];
    private pendingBytes = 0;
    private inFlight: number[] = [];
    private displayQueue = Promise.resolve();
    private displayWrites = new Set<Promise<void>>();
    private resizeDisplay: ReturnType<typeof installTerminalResize>;
    private uncertainInput = false;
    private resizing = false;
    private lastSize = '';
    private starting: Promise<void>;
    private closing = false;
    private resetting = false;
    private reconnectButton = button(t("term.reconnectTerminal"), 'RefreshCw', () => {
        if (this.resetting) return;
        this.connect();
        this.resizeDisplay.refresh();
    });
    private resetButton = button(t("term.resetTerminal"), 'Power', () => this.reset());
    private events = new AbortController();
    private control = button(t("app.takeControl"), 'Hand', () => this.sendControl({ type: 'take-control' }));
    private name?: string;
    private archiveView?: HTMLElement;
    private terminalPane = el('div', 'terminal-pane');
    private updateArchiveScroll = () => {};
    private surface = el('div', 'terminal-surface');
    private host = el('div', 'terminal-host');
    private drawer = el('textarea', 'terminal-input');
    private inputToggle: HTMLButtonElement;
    private textToggle: HTMLButtonElement;
    private draft: TerminalInputDraft;
    private historySaved = Promise.resolve();
    private loadHistory: (terminal: string) => Promise<void>;
    private cancelDrawerResize?: () => void;
    private closeText = () => {};
    private clipboard: ReturnType<typeof installTerminalClipboard>;
    private rendering = el('div', 'terminal-rendering', t("term.loading"));
    private renderingStarted = performance.now();
    private renderingTimer?: ReturnType<typeof setTimeout>;
    private hostname = document.querySelector<HTMLMetaElement>('meta[name="tuxee-hostname"]')?.content || '';
    constructor(private root: HTMLElement, private panel: Panel, private hooks: Hooks, fontSize: number = TERMINAL_FONT.size, fontFamily: string = TERMINAL_FONT.family, command?: string) {
        fontFamily = terminalFontFamily(fontFamily);
        for (const event of ['tuxee-connected', 'focus']) window.addEventListener(event, this.checkConnection, { signal: this.events.signal });
        document.addEventListener('visibilitychange', () => {
            this.clearProbe();
            if (!document.hidden) this.checkConnection();
        }, { signal: this.events.signal });
        root.classList.add('terminal-view');
        Terminal.strings.promptLabel = t('terminal.inputLabel');
        Terminal.strings.tooMuchOutput = t('terminal.tooMuchOutput');
        // Text keeps a readable contrast against its cell background in both themes, whatever color a program asks for.
        this.term = new Terminal({ allowProposedApi: true, fontFamily, fontSize, lineHeight: 1, cursorBlink: true, disableStdin: true, scrollback: retainedScrollback(80, 24), minimumContrastRatio: 4.5,
            theme: { ...terminalTheme, selectionBackground: '#58a6ff9e', selectionInactiveBackground: '#58a6ff6b' } });
        installTerminalUnicode(this.term);
        this.reconnectButton.dataset.action = 'reconnect-terminal';
        this.control.dataset.action = 'take-control';
        this.control.append(el('span', '', t("term.control")));
        this.control.hidden = true;
        const controls = root.closest('.panel')!.querySelector('.panel-tools')!;
        controls.prepend(this.control);
        root.append(this.terminalPane); this.terminalPane.append(this.surface);
        this.surface.append(this.host);
        const dropTarget = root.closest<HTMLElement>('.panel')!;
        registerFileDrop(dropTarget, {
            over: () => { const accepted = this.canDrop(); setDropFeedback(root, accepted ? this.display?.visible ? t("term.dropFiles") : t("common.paste") : undefined); return accepted; },
            leave: () => setDropFeedback(root),
            drop: drop => {
                if (this.display.visible) {
                    try { void this.display.dropFiles(drop.files, this.display.dropTarget(drop)).catch(this.notice); } catch (error) { this.notice(error); }
                } else {
                    this.pasteFiles(drop.files, drop);
                    if (this.drawer.hidden) this.term.focus(); else this.drawer.focus();
                }
            }
        }, this.events.signal);
        const paste = registerUploadInput(dropTarget, {
            accept: () => this.canDrop(),
            over: () => setDropFeedback(root, this.display?.visible ? t("term.uploadAndDrop") : t("term.uploadAndPaste")),
            leave: () => setDropFeedback(root),
            upload: (sources, point) => { void this.uploadFiles(sources, point); },
            paste: data => {
                if (document.activeElement !== this.drawer || this.display.visible) return false;
                try {
                    const clipboard = readFileClipboard(data, this.hooks.user.uid);
                    if (!clipboard) return false;
                    this.pasteFiles(clipboard.paths.map(path => ({ path, name: path.split('/').pop()! })));
                    this.drawer.focus();
                } catch (error) { this.notice(error); }
                return true;
            }
        }, this.events.signal);
        this.drawer.addEventListener('paste', event => {
            if (!event.clipboardData || !paste(event.clipboardData)) return;
            event.preventDefault(); event.stopImmediatePropagation();
        }, { signal: this.events.signal });
        this.term.open(this.host);
        // Glass mode paints the current default background (settings or OSC 11) translucently behind transparent xterm layers.
        const theme = (this.term as any)._core._themeService;
        const syncBackground = () => root.style.setProperty('--terminal-background', theme.colors.background.css);
        theme.onChangeColors(syncBackground); syncBackground();
        installTerminalLinks(this.term, target => { void this.openLink(target); }, this.events.signal, this.hostname);
        installTerminalView(this.term);
        installTerminalMetrics(this.term);
        this.resizeDisplay = installTerminalResize(this.term);
        for (const event of ['pointerdown', 'wheel']) this.host.addEventListener(event, () => this.resizeDisplay.release(), { signal: this.events.signal, passive: true });
        const scroll = (top: boolean) => {
            this.resizeDisplay.release();
            if (top) this.term.scrollToTop(); else this.term.scrollToBottom();
            this.focusInput();
        };
        const top = button(t("term.jumpToTop"), 'ArrowUp', () => scroll(true));
        const bottom = button(t("term.jumpToBottom"), 'ArrowDown', () => scroll(false));
        const updateScroll = () => {
            const buffer = this.term.buffer.active;
            top.disabled = buffer.type !== 'normal' || buffer.viewportY === 0;
            bottom.disabled = buffer.type !== 'normal' || buffer.viewportY === buffer.baseY;
        };
        const drawer = this.drawer;
        const history: string[] = [];
        const snapshot = () => ({ text: drawer.value, start: drawer.selectionStart, end: drawer.selectionEnd, direction: drawer.selectionDirection });
        type Draft = ReturnType<typeof snapshot>;
        let historyIndex = 0, liveDraft = snapshot();
        const undo: Draft[] = [], redo: Draft[] = [];
        let beforeEdit = liveDraft, editGroup = '', editTime = 0;
        const restore = (draft: Draft) => {
            drawer.value = draft.text;
            drawer.setSelectionRange(draft.start, draft.end, draft.direction);
        };
        const undoDraft = (back: boolean) => {
            const from = back ? undo : redo, to = back ? redo : undo, draft = from.pop();
            if (!draft) return;
            to.push(historyIndex === history.length ? snapshot() : liveDraft);
            historyIndex = history.length; liveDraft = draft; restore(draft);
            editGroup = ''; updateHistory(); this.draft.changed();
        };
        drawer.onbeforeinput = event => {
            if (event.inputType === 'historyUndo' || event.inputType === 'historyRedo') {
                event.preventDefault(); undoDraft(event.inputType === 'historyUndo'); return;
            }
            beforeEdit = historyIndex === history.length ? snapshot() : liveDraft;
        };
        drawer.oninput = event => {
            const after = snapshot(), type = (event as InputEvent).inputType;
            if (after.text !== beforeEdit.text) {
                const grouped = ['insertText', 'deleteContentBackward', 'deleteContentForward', 'insertCompositionText'].includes(type);
                if (!grouped || type !== editGroup || performance.now() - editTime > 500 || type !== 'insertCompositionText' && (beforeEdit.start !== liveDraft.start || beforeEdit.end !== liveDraft.end)) {
                    undo.push(beforeEdit); if (undo.length > 100) undo.shift();
                }
                redo.length = 0; editGroup = grouped ? type : ''; editTime = performance.now();
            }
            historyIndex = history.length; liveDraft = after; updateHistory(); this.draft.changed();
        };
        drawer.onblur = drawer.oncompositionend = () => { editGroup = ''; };
        const browseHistory = (step: number) => {
            if (historyIndex === history.length) liveDraft = snapshot();
            historyIndex = Math.max(0, Math.min(history.length, historyIndex + step));
            const text = history[historyIndex];
            restore(text === undefined ? liveDraft : { text, start: text.length, end: text.length, direction: 'none' });
            editGroup = ''; updateHistory(); drawer.focus();
        };
        const previousInput = button(t("term.previousInput"), 'ArrowUp', () => browseHistory(-1));
        const nextInput = button(t("term.nextInput"), 'ArrowDown', () => browseHistory(1));
        const historySeparator = el('span', 'terminal-footer-separator', '|');
        historySeparator.setAttribute('aria-hidden', 'true');
        const updateHistory = () => {
            previousInput.hidden = nextInput.hidden = historySeparator.hidden = drawer.hidden;
            previousInput.disabled = historyIndex === 0;
            nextInput.disabled = historyIndex === history.length;
        };
        this.loadHistory = async terminal => {
            await this.historySaved;
            let saved: string[] = [];
            try { saved = await api<string[]>(`/terminals/${terminal}/input-history`, 'GET', undefined, this.events.signal); }
            catch (error) { if (!this.disposed) this.notice(error); }
            if (this.disposed || this.panel.terminal !== terminal) return;
            history.splice(0, history.length, ...saved);
            historyIndex = history.length; restore(liveDraft); editGroup = '';
            updateHistory();
        };
        drawer.rows = 1; drawer.hidden = true; drawer.spellcheck = false; drawer.readOnly = true;
        updateHistory();
        drawer.setAttribute('autocapitalize', 'off'); drawer.setAttribute('autocorrect', 'off');
        drawer.setAttribute('aria-label', t("term.terminalInputDrawer"));
        drawer.placeholder = t("term.enterSendCtrlEnterInsertShiftEnterNewLine");
        const drawerGrip = el('div', 'terminal-input-resize');
        drawerGrip.hidden = true; drawerGrip.tabIndex = 0;
        drawerGrip.setAttribute('role', 'separator');
        drawerGrip.setAttribute('aria-label', t("term.resizeTerminalInput"));
        drawerGrip.setAttribute('aria-orientation', 'horizontal');
        const updateDrawerGrip = () => {
            if (drawer.hidden) return;
            const minimum = parseFloat(getComputedStyle(drawer).lineHeight) + 18;
            drawerGrip.setAttribute('aria-valuemin', String(Math.round(minimum)));
            drawerGrip.setAttribute('aria-valuemax', String(Math.round(Math.max(minimum, this.surface.clientHeight - 72))));
            drawerGrip.setAttribute('aria-valuenow', String(drawer.offsetHeight));
            drawerGrip.setAttribute('aria-valuetext', t("terminal.drawerHeight", { height: drawer.offsetHeight }));
        };
        const setDrawerHeight = (height: number) => {
            drawer.style.height = `${Math.max(0, height)}px`;
            updateDrawerGrip();
        };
        drawerGrip.onpointerdown = event => {
            if (event.button !== 0 || !event.isPrimary || this.cancelDrawerResize) return;
            event.preventDefault(); event.stopPropagation();
            this.resizeDisplay.release(); this.closeText();
            const original = drawer.style.height, height = drawer.offsetHeight, start = event.clientY;
            const events = new AbortController(), signal = events.signal;
            drawerGrip.setPointerCapture(event.pointerId);
            drawerGrip.classList.add('dragging');
            const finish = (cancelled: boolean) => {
                events.abort(); this.cancelDrawerResize = undefined;
                if (drawerGrip.hasPointerCapture(event.pointerId)) drawerGrip.releasePointerCapture(event.pointerId);
                drawerGrip.classList.remove('dragging');
                drawer.style.height = cancelled ? original : `${drawer.offsetHeight}px`;
                updateDrawerGrip(); this.resize();
            };
            this.cancelDrawerResize = () => finish(true);
            drawerGrip.addEventListener('pointermove', move => {
                if (move.pointerId === event.pointerId) setDrawerHeight(height + start - move.clientY);
            }, { signal });
            drawerGrip.addEventListener('pointerup', up => { if (up.pointerId === event.pointerId) finish(false); }, { signal });
            drawerGrip.addEventListener('pointercancel', () => finish(true), { signal });
            drawerGrip.addEventListener('lostpointercapture', () => finish(true), { signal });
            window.addEventListener('blur', () => finish(true), { signal });
            window.addEventListener('resize', () => finish(true), { signal });
            window.addEventListener('keydown', key => {
                if (key.key === 'Escape') { key.preventDefault(); key.stopPropagation(); finish(true); }
            }, { capture: true, signal });
        };
        drawerGrip.onkeydown = event => {
            if (this.cancelDrawerResize || !["ArrowUp", 'ArrowDown', "Home", "End"].includes(event.key)) return;
            event.preventDefault(); event.stopPropagation();
            const step = parseFloat(getComputedStyle(drawer).lineHeight);
            setDrawerHeight(event.key === 'Home' ? 0 : event.key === 'End' ? this.surface.clientHeight - 72 : drawer.offsetHeight + (event.key === 'ArrowUp' ? step : -step));
        };
        const toggle = this.inputToggle = button(t("term.toggleTerminalInput"), 'TextCursorInput', () => {
            if (!this.draft.ready) return;
            this.cancelDrawerResize?.();
            drawerGrip.hidden = drawer.hidden = !drawer.hidden;
            toggle.setAttribute('aria-expanded', String(!drawer.hidden));
            updateDrawerGrip(); updateHistory();
            this.draft.changed();
            if (drawer.hidden) this.term.focus(); else drawer.focus();
        });
        toggle.setAttribute('aria-expanded', 'false');
        this.draft = new TerminalInputDraft(() => ({ text: liveDraft.text, open: !drawer.hidden }), saved => {
            liveDraft = { text: saved.text, start: saved.text.length, end: saved.text.length, direction: 'none' };
            restore(liveDraft);
            drawerGrip.hidden = drawer.hidden = !saved.open;
            toggle.setAttribute('aria-expanded', String(saved.open));
            updateDrawerGrip(); updateHistory();
        }, this.notice, this.events.signal);
        drawer.onkeydown = event => {
            if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
                if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey || event.isComposing || event.keyCode === 229 || event.repeat ||
                    drawer.selectionStart !== drawer.selectionEnd) return;
                const back = event.key === 'ArrowUp';
                if (drawer.selectionStart !== (back ? 0 : drawer.value.length) || (back ? previousInput : nextInput).disabled) return;
                event.preventDefault(); event.stopPropagation();
                browseHistory(back ? -1 : 1);
                if (historyIndex < history.length) {
                    const caret = back ? 0 : drawer.value.length;
                    drawer.setSelectionRange(caret, caret);
                    drawer.scrollTop = back ? 0 : drawer.scrollHeight;
                }
                return;
            }
            if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.isComposing && event.keyCode !== 229 &&
                (event.key.toLowerCase() === 'z' || event.key.toLowerCase() === 'y' && !event.shiftKey)) {
                event.preventDefault(); event.stopPropagation();
                undoDraft(event.key.toLowerCase() === 'z' && !event.shiftKey); return;
            }
            if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.metaKey || event.isComposing || event.keyCode === 229) return;
            event.preventDefault(); event.stopPropagation();
            if (!this.canUpload()) { this.notice(t("term.terminalIsNotReadyForInput")); return; }
            // Queue paste and Enter atomically so a rejected paste can never execute a partial command.
            let data = drawer.value.replace(/\r?\n/g, '\r');
            if (this.term.modes.bracketedPasteMode && data) data = '\x1b[200~' + data + '\x1b[201~';
            if (!event.ctrlKey) data += '\r';
            if (this.input(data)) {
                const text = drawer.value;
                if (historyIndex === history.length && text) {
                    undo.push(snapshot()); if (undo.length > 100) undo.shift();
                    redo.length = 0; liveDraft = { text: '', start: 0, end: 0, direction: 'none' };
                }
                if (text && text !== history.at(-1)) {
                    history.push(text);
                    if (history.length > 50) history.shift();
                }
                if (text) {
                    const terminal = this.panel.terminal;
                    this.historySaved = this.historySaved.then(async () => {
                        if (!this.disposed && !this.closing && this.panel.terminal === terminal)
                            await api(`/terminals/${terminal}/input-history`, 'POST', { text }, this.events.signal);
                    }).catch(error => {
                        if (!this.disposed && !this.closing && this.panel.terminal === terminal) this.notice(error);
                    });
                }
                historyIndex = history.length; restore(liveDraft); editGroup = '';
                updateHistory(); this.draft.changed(); this.term.scrollToBottom();
            }
        };
        const text = this.textToggle = button(t("term.terminalContentsAsText"), undefined, () => this.showText(text)); text.classList.add('terminal-text-toggle');
        text.textContent = t("term.t"); text.setAttribute('aria-haspopup', 'dialog'); text.setAttribute('aria-expanded', 'false');
        const footer = el('div', 'terminal-footer'), left = el('div'), right = el('div');
        const browse = button(t("term.browseShellFolder"), 'FolderOpen', () => this.openPath('.'));
        browse.dataset.action = 'browse-shell-folder';
        const upload = button(t("term.uploadAndPaste"), 'Upload', () => {
            if (!this.canUpload() || this.display.visible) { this.notice(t("term.terminalIsNotReadyForInput")); return; }
            const menu = el('div', 'menu-actions');
            for (const [label, icon, folder] of [[t("common.files"), 'Upload', false], [t("files.folder"), 'FolderOpen', true]] as const) {
                const item = button(label, icon, () => { close(); void this.pickUpload(folder, upload); });
                item.setAttribute('role', 'menuitem'); item.append(el('span', '', label)); menu.append(item);
            }
            const { close } = popover(upload, menu, upload, { focusMenu: true });
        });
        upload.dataset.action = 'upload-and-paste';
        upload.setAttribute('aria-haspopup', 'menu');
        left.append(toggle, previousInput, nextInput, historySeparator, text);
        const separator = el('span', 'terminal-footer-separator', '|');
        separator.setAttribute('aria-hidden', 'true');
        right.append(button(t("term.renameTerminal"), 'Pencil', () => this.rename()), browse, upload, this.reconnectButton, this.resetButton, separator, top, bottom);
        footer.append(left, right); this.surface.append(drawerGrip, drawer, footer);
        updateScroll();
        this.rendering.setAttribute('role', 'status');
        this.host.append(this.rendering);
        this.term.onScroll(updateScroll);
        this.term.onRender(() => {
            this.rendering.style.backgroundColor = this.term.element!.style.backgroundColor;
            updateScroll();
            if (this.ready) this.renderedTerminal = this.panel.terminal;
            if (this.ready && this.rendering.isConnected && !this.renderingTimer) {
                // Keep initial loading visible without delaying recovery or input.
                this.renderingTimer = setTimeout(() => {
                    this.renderingTimer = undefined;
                    if (this.ready) this.rendering.remove();
                }, Math.max(0, 200 - (performance.now() - this.renderingStarted)));
            }
        });
        installTerminalTouch(this.term, this.events.signal);
        this.display = new TerminalDisplay(root, this.terminalPane, () => this.panel.terminal, () => { this.resize(); this.focusInput(); }, this.hooks.user);
        this.clipboard = installTerminalClipboard(this.term, root, () =>
            this.canUpload() && this.socket?.readyState === WebSocket.OPEN && !this.display.visible, this.events.signal);
        focusPanelChrome(root, () => { if (this.display.visible) this.display.focusContent(); else this.focusInput(); }, this.events.signal);
        this.term.onData(data => this.input(data));
        this.term.onBinary(data => this.input(data, true));
        this.term.attachCustomKeyEventHandler(event => {
            if (event.code === 'KeyC' && event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey && !event.isComposing) {
                event.preventDefault(); event.stopPropagation();
                if (event.type === 'keydown' && !event.repeat && this.term.hasSelection()) document.execCommand('copy');
                return false;
            }
            if (event.key !== 'Enter' || !event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || event.isComposing || event.keyCode === 229) return true;
            // shortcut: CSI-u for Shift+Enter only; broader keyboard modes need shared engine support.
            event.preventDefault(); event.stopPropagation();
            if (event.type === 'keydown') this.term.input('\x1b[13;2u');
            return false;
        });
        this.observer = new ResizeObserver(() => { updateDrawerGrip(); this.closeText(); this.resize(); this.updateArchiveScroll(); });
        this.observer.observe(this.host); this.observer.observe(this.root);
        this.starting = this.start(command).catch(error => { this.state('unavailable'); this.notice(error); });
    }
    private openLink(target: NonNullable<ReturnType<typeof terminalLink>>) {
        if ('url' in target) window.open(target.url, '_blank', 'noopener,noreferrer');
        else return this.openPath(target.path, target.line, target.column).catch(this.notice);
    }
    private async openPath(path: string, line?: number, column?: number) {
        if (path === '~' || path.startsWith('~/')) path = path === '~' ? this.hooks.user.home : join(this.hooks.user.home, path.slice(2));
        else if (!path.startsWith('/')) {
            if (!this.panel.terminal) throw new Error(t("terminal.closed"));
            const cwd = await api<{ path: string }>(`/terminals/${this.panel.terminal}/cwd`);
            path = join(cwd.path, path);
        }
        if (this.disposed) return;
        try { await this.hooks.openFileBrowser(path, line, column); }
        catch (error) {
            const prefix = error instanceof APIError && terminalPathPrefix(path);
            if (!prefix || this.disposed) throw error;
            await this.hooks.openFileBrowser(prefix.path, prefix.line, prefix.column).catch(() => { throw error; });
        }
    }
    async focus() {
        this.root.tabIndex = -1;
        this.root.focus({ preventScroll: true });
        await this.starting;
        if (!this.disposed && !this.closing && document.activeElement === this.root) {
            if (this.display.visible) this.display.focusContent(); else this.focusInput();
        }
    }
    private focusInput() { if (this.archiveView) { this.archiveView.querySelector('pre')?.focus({preventScroll:true}); return; } if (this.drawer.hidden) this.term.focus(); else this.drawer.focus({ preventScroll: true }); }
    shortcutControl(action: 'terminal.text' | 'terminal.input') {
        if (this.disposed || this.closing || this.ended || this.display.visible || this.root.closest('[inert]') || !this.surface.checkVisibility()) return;
        if (action === 'terminal.text') return this.textToggle;
        if (this.draft.ready) return this.inputToggle;
    }
    private showText(anchor: HTMLElement) {
        if (anchor.getAttribute('aria-expanded') === 'true') { this.closeText(); return; }
        this.closeText();
        const content = el('div', 'terminal-text'), text = el('pre');
        content.dataset.terminalPanel = this.panel.id;
        content.setAttribute('role', 'dialog'); content.setAttribute('aria-label', t("term.terminalContents"));
        const rect = this.host.getBoundingClientRect();
        content.style.width = `${rect.width}px`; content.style.height = `${rect.height}px`;
        const style = getComputedStyle(this.term.element!);
        const row = this.term.element!.querySelector('.xterm-rows > div')!;
        const rows = getComputedStyle(row), rowHeight = row.getBoundingClientRect().height;
        Object.assign(text.style, { fontFamily: rows.fontFamily, fontSize: rows.fontSize, lineHeight: `${rowHeight}px`, letterSpacing: rows.letterSpacing, fontVariantLigatures: rows.fontVariantLigatures });
        text.style.padding = style.padding;
        text.tabIndex = 0;
        text.setAttribute('role', 'textbox'); text.setAttribute('aria-readonly', 'true'); text.setAttribute('aria-multiline', 'true');
        text.setAttribute('aria-label', t("term.terminalContentsAsText"));
        text.onkeydown = event => {
            if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'a') {
                event.preventDefault(); event.stopPropagation();
                const range = document.createRange(); range.selectNodeContents(text);
                const selection = window.getSelection(); selection?.removeAllRanges(); selection?.addRange(range);
            }
        };
        const buffer = this.term.buffer.active, lines: string[] = [];
        for (let i = 0; i < buffer.length; i++) {
            const line = buffer.getLine(i)!;
            lines.push(line.translateToString(false));
        }
        text.textContent = lines.join('\n');
        content.append(text);
        ({ close: this.closeText } = popover(anchor, content));
        content.style.left = `${rect.left}px`; content.style.top = `${rect.top}px`;
        text.focus({ preventScroll: true });
        // Keep the spare pixels below the last terminal row so bottom scrolling stays aligned.
        text.style.paddingBottom = `${Math.max(parseFloat(style.paddingBottom), text.clientHeight - parseFloat(style.paddingTop) - this.term.rows * rowHeight)}px`;
        text.scrollTop = buffer.viewportY * rowHeight;
    }
    private notice = (value: unknown) => notify(value, this.root);
    private canUpload() { return this.ready && this.controller && !this.ended && !this.disposed && !this.closing; }
    private canDrop() { return this.display?.visible ? this.display.connected && !this.disposed && !this.closing : this.canUpload(); }
    private pasteFiles(files: DraggedFile[], point?: { clientX: number; clientY: number }, toDrawer = !this.drawer.hidden) {
        const target = toDrawer || point && !this.drawer.hidden ? this.drawer : this.host;
        const text = shellPaths(files);
        if (target === this.drawer) {
            this.drawer.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertFromPaste' }));
            this.drawer.setRangeText(text, this.drawer.selectionStart, this.drawer.selectionEnd, 'end');
            this.drawer.dispatchEvent(new InputEvent('input', { inputType: 'insertFromPaste' }));
        }
        else this.term.paste(text);
        if (point && target.checkVisibility()) animateFileDrop(files, point, target);
    }
    private async pickUpload(folder: boolean, anchor: HTMLElement) {
        const accept = (sources: UploadSource[]) => {
            if (!sources.length || this.disposed) return;
            if (!this.canUpload() || this.display.visible) { this.notice(t("term.terminalIsNotReadyForInput")); return; }
            const rect = anchor.getBoundingClientRect();
            void this.uploadFiles(sources, { clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 });
        };
        // Directory handles include empty subfolders, unlike a flat FileList.
        if (folder && 'showDirectoryPicker' in window) {
            try { accept([await window.showDirectoryPicker()]); }
            catch (error) { if (!(error instanceof DOMException && error.name === 'AbortError')) this.notice(error); }
            return;
        }
        const input = el('input');
        input.type = 'file'; input.multiple = true; input.webkitdirectory = folder;
        input.onchange = () => accept(Array.from(input.files || []));
        input.click();
    }
    private async uploadFiles(sources: UploadSource[], point?: { clientX: number; clientY: number }) {
        const toDrawer = point ? !this.drawer.hidden : document.activeElement === this.drawer;
        let target: ReturnType<TerminalDisplay['dropTarget']> | undefined;
        if (this.display.visible) {
            try { target = this.display.dropTarget(point); } catch (error) { this.notice(error); return; }
        } else if (toDrawer) this.drawer.focus(); else this.term.focus();
        let uploaded;
        try { uploaded = await uploadBatch(join(this.hooks.user.home, 'uploads'), sources, this.root, this.events.signal, true); }
        catch { return; } // The batch indicator owns upload errors and cancellation.
        if (!uploaded.length) return;
        if (target) { try { await this.display.dropFiles(uploaded, target); } catch (error) { this.notice(error); } return; }
        if (!this.canUpload()) {
            if (!this.disposed) this.notice(t("term.uploadedToUploadsTerminalNoLongerAcceptsInput"));
            return;
        }
        if (this.display.visible) { this.notice(t("term.uploadedToUploadsTerminalIsNoLongerVisible")); return; }
        this.pasteFiles(uploaded, point, toDrawer);
    }
    private state(value: string) {
        if (value !== 'connected' && value !== 'viewing') this.resizeDisplay.release();
        this.root.dataset.state = value;
        const recovering = value === 'connecting' || value === 'disconnected' || value === 'unavailable';
        this.reconnectButton.setAttribute('aria-busy', String(recovering));
        this.reconnectButton.title = recovering ? t("term.loading") : t("term.reconnectTerminal");
        this.term.options.disableStdin = !this.canUpload();
        this.control.hidden = !this.ready || this.controller || this.ended;
        this.root.classList.toggle('read-only', !this.controller);
    }
    private discardInput() {
        this.uncertainInput ||= this.pendingBytes > 0;
        this.queue = []; this.pendingBytes = 0; this.inFlight = [];
    }
    private async showArchive(terminal: string) {
        let archive;
        try { archive = await api(`/terminals/${terminal}/archive`, 'GET', undefined, this.events.signal); }
        catch (error) {
            if (error instanceof APIError && error.status === 404 && this.panel.terminal === terminal) { this.sessionLost(terminal); return; }
            throw error;
        }
        if (this.disposed || this.closing || this.panel.terminal !== terminal) return;
        if (archive && (archive.version !== 2 || typeof archive.text !== 'string')) throw Error(t("term.invalidTerminalOutputFrame"));
        this.ended = true; this.ready = false; this.state('ended'); this.discardInput(); this.closeText();
        clearTimeout(this.reconnect);
        const socket = this.socket; this.socket = undefined; socket?.close();
        this.display.update(); this.surface.hidden = true;
        this.root.querySelector('.terminal-recovery')?.remove(); this.root.classList.remove('session-lost');
        this.archiveView?.remove();
        const view = this.archiveView = el('div', 'terminal-archive');
        const pre = archiveText(String(this.term.options.fontFamily), Number(this.term.options.fontSize));
        const footer = el('div', 'terminal-footer'), left = el('div'), right = el('div');
        const top = button(t("term.jumpToTop"), 'ArrowUp', () => { pre.scrollTop = 0; pre.focus({preventScroll:true}); });
        const bottom = button(t("term.jumpToBottom"), 'ArrowDown', () => { pre.scrollTop = pre.scrollHeight; pre.focus({preventScroll:true}); });
        const updateScroll = this.updateArchiveScroll = () => {
            // shortcut: tolerate sub-cell metric differences; share exact renderer metrics if visible drift remains.
            pre.style.overflowX = pre.scrollWidth - pre.clientWidth <= parseFloat(getComputedStyle(pre).fontSize) / 2 ? 'hidden' : 'auto';
            top.disabled = pre.scrollTop <= 0; bottom.disabled = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 1;
        };
        pre.textContent = archive?.text || '';
        pre.title = archive?.capturedAt ? formatDateTime(archive.capturedAt) : '';
        pre.onscroll = updateScroll;
        const restart = button(t("term.restartArchive"), undefined, () => {
            if (this.disposed || this.closing || this.resetting) return;
            this.resetting = restart.disabled = true;
            this.starting = (async () => {
                await this.draft.flush();
                if (this.panel.terminal === terminal) {
                    await terminateTerminal(this.panel);
                    if (this.disposed || this.closing) return;
                    delete this.panel.terminal;
                }
                if (!this.panel.terminal) this.panel.path = this.hooks.defaultDirectory();
                else await this.hooks.changed(true);
                await this.start();
            })().catch(this.notice).finally(() => { this.resetting = restart.disabled = false; });
        }, 'primary restart-terminal');
        const dead = el('span', 'terminal-dead-label', t("term.postMortem")); dead.title = t("term.postMortem");
        left.append(dead, restart);
        right.append(top, bottom);
        footer.append(left, right); view.append(pre, footer); this.terminalPane.append(view); pre.scrollTop = pre.scrollHeight; updateScroll();
    }
    private sessionLost(lost: string | undefined) {
        if (this.disposed || this.closing) return;
        this.archiveView?.remove(); this.archiveView = undefined; this.updateArchiveScroll = () => {};
        this.ended = true; this.ready = false; this.control.hidden = true;
        this.state('ended');
        this.display.update();
        clearTimeout(this.reconnect);
        const socket = this.socket; this.socket = undefined; socket?.close();
        this.root.querySelector('.terminal-recovery')?.remove();
        this.surface.hidden = true;
        this.root.classList.add('session-lost');
        const recovery = el('div', 'terminal-recovery'), message = el('p', '', t("term.terminalSessionLost"));
        message.setAttribute('role', 'status');
        const restart = button(t("term.restartTerminal"), undefined, () => {
            restart.disabled = true;
            if (this.panel.terminal === lost) delete this.panel.terminal;
            if (!this.panel.terminal) this.panel.path = this.hooks.defaultDirectory();
            this.ended = false;
            this.starting = (async () => {
                // Retry a failed save without abandoning the replacement shell.
                if (this.panel.terminal) await this.hooks.changed(true);
                await this.start();
            })().catch(error => { this.ended = true; this.notice(error); }).finally(() => { restart.disabled = false; });
        }, 'primary restart-terminal');
        recovery.append(message, restart);
        this.terminalPane.append(recovery);
    }
    private async start(command?: string) {
        let info: TerminalInfo;
        if (this.panel.terminal) {
            try {
                info = await api(`/terminals/${this.panel.terminal}`);
            }
            catch (error) {
                if (this.disposed)
                    return;
                if (!(error instanceof APIError) || error.status !== 404)
                    throw error;
                this.sessionLost(this.panel.terminal);
                return;
            }
        }
        else {
            let pending = creating.get(this.panel.id);
            if (!pending) {
                pending = api<TerminalInfo>('/terminals', 'POST', { directory: this.panel.path, name: this.name, columns: 80, rows: 24, command }).then(async (value) => { this.panel.terminal = value.id; await this.hooks.changed(true); return value; }).finally(() => creating.delete(this.panel.id));
                creating.set(this.panel.id, pending);
            }
            info = await pending;
        }
        this.name = info.name;
        this.hooks.title?.(info.name); this.display.rename(info.name);
        this.root.dataset.terminal = info.id;
        await this.draft.load(info.id);
        if (this.disposed || this.closing) return;
        this.drawer.readOnly = !this.draft.ready;
        if (info.exited) { await this.showArchive(info.id); return; }
        this.archiveView?.remove(); this.archiveView = undefined; this.updateArchiveScroll = () => {};
        this.ended = false;
        await this.loadHistory(info.id);
        if (!this.disposed && !this.closing) {
            this.root.querySelector('.terminal-recovery')?.remove(); this.root.classList.remove('session-lost');
            this.surface.hidden = false;
            this.connect();
        }
    }
    private clearProbe() {
        clearTimeout(this.probe?.timer);
        this.probe = undefined;
    }
    private checkConnection = async () => {
        await this.starting;
        if (document.hidden || this.disposed || this.closing || this.ended || this.resetting) return;
        const socket = this.socket;
        if (!socket) { this.connect(); return; }
        if (!this.ready || socket.readyState !== WebSocket.OPEN || this.probe) return;
        const nonce = id();
        this.probe = { nonce, timer: setTimeout(() => {
            this.clearProbe();
            if (!document.hidden && this.socket === socket) this.connect();
        }, 8000) };
        this.sendControl({ type: 'ping', nonce });
    };
    private connect() {
        if (this.disposed || this.closing || document.hidden || !this.panel.terminal)
            return;
        this.clearProbe();
        clearTimeout(this.reconnect);
        const previous = this.socket; this.socket = undefined; previous?.close();
        this.ready = false;
        this.closeText();
        this.clipboard.clear();
        clearTimeout(this.renderingTimer); this.renderingTimer = undefined;
        this.renderingStarted = performance.now();
        this.rendering.style.backgroundColor = getComputedStyle(this.term.element!).backgroundColor;
        if (this.renderedTerminal !== this.panel.terminal) this.host.append(this.rendering);
        else this.rendering.remove();
        this.controller = false;
        this.discardInput();
        this.resizing = false; this.lastSize = '';
        this.state('connecting');
        const terminal = this.panel.terminal;
        const buffer = this.term.buffer.active;
        const rows = buffer.viewportY < buffer.baseY ? 1 : 3;
        const url = new URL(`api/terminals/${terminal}/ws?viewer=${this.viewer}&rows=${rows}`, location.href);
        url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
        const ws = this.socket = new WebSocket(url);
        ws.binaryType = 'arraybuffer';
        let history: ReturnType<typeof beginHistory> | undefined;
        let chunked = false;
        let received = 0, historyRows = 0, queuedBytes = 0, queuedFrames = 0;
        const current = () => !this.disposed && this.socket === ws && ws.readyState === WebSocket.OPEN;
        // A socket can close while exit is waiting for xterm's final write.
        // The archive is authoritative after exit, even if the render queue is abandoned.
        let exitReceived = false, archiveStarted = false;
        const openArchive = () => {
            if (archiveStarted || this.closing || this.resetting) return;
            archiveStarted = true;
            void this.showArchive(terminal).catch(this.notice);
        };
        let pendingRender = 0;
        const acknowledge = () => {
            const sequence = pendingRender; pendingRender = 0;
            if (sequence && current()) this.sendControl({ type: 'rendered', sequence });
        };
        const failed = (error: unknown) => { if (current()) { this.ready = false; this.state('disconnected'); this.notice(error); ws.close(); } };
        ws.onmessage = event => {
            if (!current()) return;
            try {
                let value, bytes: number;
                if (event.data instanceof ArrayBuffer) {
                    bytes = event.data.byteLength;
                    if (!received) {
                        value = decodePackedSnapshot(event.data);
                        historyRows = value.historyRows;
                        chunked = value.chunked;
                    } else if (chunked && historyRows && bytes >= 16 && new DataView(event.data).getUint32(0) === 0x54584833) {
                        const frame = new DataView(event.data), count = frame.getUint16(12);
                        if (!count || count > historyRows || bytes > 14 + (12 << 10)) throw Error(t("term.invalidTerminalMessage"));
                        value = { type: 'history', sequence: Number(frame.getBigUint64(4)), frame: event.data };
                        historyRows -= count;
                    } else if (!chunked && historyRows) {
                        if (bytes > MAX_SNAPSHOT_BYTES) throw Error(t("term.terminalMessageIsTooLarge"));
                        value = { type: 'history', sequence: 2, frame: event.data, historyRows };
                        historyRows = 0;
                    } else {
                        if (bytes < 9 || bytes > 32776) throw Error(t("term.invalidTerminalOutputFrame"));
                        value = { type: 'data', sequence: Number(new DataView(event.data).getBigUint64(0)), data: new Uint8Array(event.data, 8) };
                    }
                } else {
                    bytes = event.data.length;
                    if (bytes > (received ? 1 << 20 : MAX_SNAPSHOT_BYTES + (1 << 20))) throw Error(t("term.terminalMessageIsTooLarge"));
                    value = JSON.parse(event.data);
                    if (value?.type === 'snapshot') value.historyRows = 0;
                    if (!value || typeof value !== 'object' || value.type === 'history' || (historyRows && value.sequence !== undefined)) throw Error(t("term.invalidTerminalMessage"));
                    if (value.type !== 'snapshot' && bytes > 1 << 20) throw Error(t("term.terminalMessageIsTooLarge"));
                }
                const unsequenced = value.type === 'pong' || value.type === 'ack' || value.type === 'resize-ack' || (value.type === 'error' && value.sequence === undefined);
                if (!unsequenced) {
                    if (!Number.isSafeInteger(value.sequence) || value.sequence !== received + 1 || (!received && value.type !== 'snapshot'))
                        throw Error(t("term.terminalOutputIsOutOfOrder"));
                    received = value.sequence;
                }
                switch (value.type) {
                    case 'pong':
                        if (value.sequence !== undefined || typeof value.nonce !== 'string' || !/^[0-9a-f]{32}$/.test(value.nonce)) throw Error(t("term.invalidTerminalMessage"));
                        if (value.nonce === this.probe?.nonce) this.clearProbe();
                        return;
                    case 'ack':
                        if (!this.inFlight.length || value.sequence !== undefined) throw Error(t("term.unexpectedTerminalInputAcknowledgement"));
                        this.pendingBytes -= this.inFlight.shift()!; this.flushInput(); return;
                    case 'resize-ack':
                        if (!this.resizing || value.sequence !== undefined) throw Error(t("term.unexpectedTerminalResizeAcknowledgement"));
                        this.resizing = false; this.resize(); return;
                    case 'error':
                        this.resizeDisplay.release();
                        if (typeof value.message !== 'string') throw Error(t("term.invalidTerminalError"));
                        this.discardInput(); this.notice(errorText(value));
                        if (value.sequence === undefined) return;
                        break;
                    case 'history': break;
                    case 'snapshot':
                        if (received !== 1 || typeof value.control !== 'boolean') throw Error(t("term.unexpectedTerminalSnapshot"));
                        break;
                    case 'control':
                        if (typeof value.control !== 'boolean') throw Error(t("term.invalidTerminalControlState"));
                        this.controller = value.control;
                        if (!this.controller) {
                            this.clipboard.clear();
                            if (this.pendingBytes) this.notice(t("term.controlMovedCheckYourLastInputBeforeContinuing"));
                            this.uncertainInput ||= this.pendingBytes > 0;
                            this.queue = []; this.pendingBytes = this.inFlight.reduce((sum, bytes) => sum + bytes, 0);
                        } else { this.lastSize = ''; this.resize(); }
                        break;
                    case 'resize':
                        if (!Number.isInteger(value.columns) || value.columns < 2 || value.columns > 500 ||
                            !Number.isInteger(value.rows) || value.rows < 1 || value.rows > 200) throw Error(t("term.invalidTerminalSize"));
                        break;
                    case 'exit': exitReceived = this.ended = true; this.clipboard.clear(); this.display.update(); break;
                    case 'closed': this.ended = true; this.clipboard.clear(); openArchive(); return;
                    case 'display': break;
                    case 'clipboard':
                        if (!Number.isSafeInteger(value.clipboard) || value.clipboard < 1) throw Error(t("term.invalidTerminalMessage"));
                        this.clipboard.nativeCopy(terminal, value.clipboard);
                        break;
                    case 'background':
                        for (const color of [value.background, value.foreground]) if (color !== undefined && (typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color))) throw Error(t("term.invalidTerminalColor"));
                        break;
                    case 'data':
                        if (!(value.data instanceof Uint8Array)) throw Error(t("term.invalidTerminalOutputFrame"));
                        break;
                    default: throw Error(t("term.unknownTerminalMessage"));
                }
                if (value.type === 'snapshot' || value.type === 'history') bytes = 0; // Recovery has its own size/admission limit.
                queuedBytes += bytes;
                if (++queuedFrames > 512 || queuedBytes > 1 << 20) throw Error(t("term.terminalRendererIsFallingBehind"));
                this.state(this.ended ? 'ended' : this.ready ? this.controller ? 'connected' : 'viewing' : 'connecting');
                this.displayQueue = this.displayQueue.then(async () => {
                    if (!current()) return;
                    if (value.type !== 'data') {
                        await Promise.all(this.displayWrites);
                        if (!current()) return;
                    }
                    const rendered = () => {
                        if (!current()) return;
                        // Share one cumulative acknowledgement per parser turn, including hidden views.
                        if (!pendingRender && value.type === 'data') queueMicrotask(acknowledge);
                        pendingRender = value.sequence;
                        if (value.type !== 'data') acknowledge();
                        queuedFrames--; queuedBytes -= bytes;
                        this.state(this.ended ? 'ended' : this.controller ? 'connected' : 'viewing');
                    };
                    switch (value.type) {
                        case 'snapshot':
                            this.resizeDisplay.begin();
                            try { restoreTerminal(this.term, value.snapshot, this.renderedTerminal === terminal, value.historyRows); }
                            finally { this.resizeDisplay.release(); }
                            if (chunked) history = beginHistory(this.term, value.historyRows);
                            this.display.update(value.display);
                            this.ready = true; this.controller = value.control; this.attempt = 0;
                            if (this.uncertainInput) {
                                this.notice(t("term.connectionRestored"));
                                this.uncertainInput = false;
                            }
                            break;
                        case 'history':
                            if (history) history.append(value.frame);
                            else restoreHistory(this.term, value.frame, value.historyRows);
                            break;
                        case 'data': {
                            // Let xterm batch consecutive writes; metadata and recovery remain barriers.
                            const write = new Promise<void>(resolve => this.term.write(value.data, () => { rendered(); resolve(); }));
                            this.displayWrites.add(write);
                            void write.then(() => this.displayWrites.delete(write), error => { this.displayWrites.delete(write); failed(error); });
                            return;
                        }
                        case 'resize':
                            this.resizeDisplay.begin();
                            this.term.options.scrollback = retainedScrollback(value.columns, value.rows);
                            this.term.resize(value.columns, value.rows);
                            break;
                        case 'display': this.display.update(value.display); break;
                        case 'background': setTerminalBackground(this.term, value.background || '', value.foreground); break;
                    }
                    if (!current()) return;
                    rendered();
                    if (value.type === 'snapshot') this.resize();
                    if (value.type === 'exit') openArchive();
                }).catch(failed);
            } catch (error) { failed(error); }
        };
        ws.onclose = () => {
            history?.dispose();
            if (this.disposed || this.socket !== ws)
                return;
            this.clearProbe();
            this.clipboard.clear();
            this.socket = undefined; this.ready = false; this.discardInput();
            if (this.ended) {
                if (exitReceived) openArchive();
                this.state('ended');
                return;
            }
            if (!this.closing) window.dispatchEvent(new Event('tuxee-connection-check'));
            this.state('disconnected');
            this.reconnect = setTimeout(async () => {
                if (document.hidden) return;
                try {
                    const info = await api<TerminalInfo>(`/terminals/${terminal}`);
                    if (info.exited) { await this.showArchive(terminal); return; }
                    if (this.socket || this.ended || this.resetting || this.panel.terminal !== terminal) return;
                    this.connect();
                }
                catch (error) {
                    if (this.disposed || this.closing || this.socket || this.ended || this.resetting || this.panel.terminal !== terminal)
                        return;
                    if (error instanceof APIError && error.status === 404) {
                        this.sessionLost(terminal);
                    }
                    else {
                        this.state('unavailable');
                        this.reconnect = setTimeout(() => this.connect(), 15000);
                    }
                }
            }, Math.min(1000 * 2 ** this.attempt++, 15000));
        };
    }
    private sendControl(value: object) {
        if (this.socket?.readyState === WebSocket.OPEN) {
            try { this.socket.send(JSON.stringify(value)); }
            catch { this.socket.close(); }
        }
    }
    private input(data: string, binary = false) {
        if (!this.canUpload() || !data.length) return false;
        this.resizeDisplay.release();
        const available = 256 * 1024 - this.pendingBytes;
        const busy = () => this.notice(t("term.inputIsBusyWaitBeforePastingMore"));
        if (data.length > available) { busy(); return false; }
        const bytes = new Uint8Array(Math.min(available, data.length * (binary ? 1 : 3)));
        let length = data.length;
        if (binary) { for (let i = 0; i < length; i++) bytes[i] = data.charCodeAt(i); }
        else {
            const result = new TextEncoder().encodeInto(data, bytes);
            if (result.read !== data.length) { busy(); return false; }
            length = result.written;
        }
        if (this.queue.length + this.inFlight.length + Math.ceil(length / 65536) > 512) { busy(); return false; }
        for (let i = 0; i < length; i += 65536) this.queue.push(bytes.subarray(i, Math.min(length, i + 65536)));
        this.pendingBytes += length;
        this.flushInput();
        return true;
    }
    private flushInput() {
        if (!this.canUpload() || this.socket?.readyState !== WebSocket.OPEN) return;
        let bytes = this.inFlight.reduce((sum, length) => sum + length, 0);
        // Match the server's bounded pipeline so typing never waits one round trip per key.
        while (this.queue.length && this.inFlight.length < 64 && bytes + this.queue[0].length <= 65536) {
            const frame = this.queue.shift()!;
            bytes += frame.length; this.inFlight.push(frame.length);
            try { this.socket.send(frame); }
            catch { this.socket.close(); return; }
        }
    }
    setFont(size: number = TERMINAL_FONT.size, family: string = TERMINAL_FONT.family) {
        family = terminalFontFamily(family);
        if (this.term.options.fontSize === size && this.term.options.fontFamily === family) return;
        this.closeText(); this.resizeDisplay.release();
        this.term.options = { fontSize: size, fontFamily: family };
        const pre = this.archiveView?.querySelector('pre');
        if (pre) { pre.style.fontSize = `${size}px`; pre.style.fontFamily = family; this.updateArchiveScroll(); }
        this.resize();
    }
    resize = () => { if (!this.host.checkVisibility()) { this.cancelDrawerResize?.(); this.closeText(); } this.display?.resize(); clearTimeout(this.resizeTimer); this.resizeTimer = setTimeout(() => this.fitSize(), 80); };
    private fitSize() {
        if (this.disposed || this.cancelDrawerResize || !this.host.isConnected || this.host.clientWidth < 30 || this.host.clientHeight < 30)
            return;
        if (this.root.closest('.resizing-panel, .resizing-dividers, .resizing-content')) return;
        this.term.refresh(0, this.term.rows - 1);
        if (!this.canUpload() || this.resizing)
            return;
        const proposed = terminalDimensions(this.term);
        if (proposed) {
            const columns = Math.max(2, Math.min(500, proposed.cols)), rows = Math.max(1, Math.min(200, proposed.rows));
            const size = `${columns}x${rows}`;
            if (this.lastSize !== size && (this.term.cols !== columns || this.term.rows !== rows)) {
                this.lastSize = size; this.resizing = true;
                this.sendControl({ type: 'resize', columns, rows });
            }
        }
    }
    get renamePanel() { return this.ended ? undefined : () => this.rename(); }
    private async rename() {
        const name = await ask(t("term.renameTerminal"), t("common.name"), this.name, t('common.terminal'));
        if (!name) return;
        await this.starting;
        const info = await api<TerminalInfo>(`/terminals/${this.panel.terminal}`, 'PATCH', { name });
        this.name = info.name; this.hooks.title?.(info.name); this.display.rename(info.name);
    }
    async canClose() {
        await this.historySaved;
        return await this.draft.flush() || await confirmAction(t("editor.discardChanges"), t("term.terminalInputDrawer"), t("editor.discard"));
    }
    async close() {
        this.closing = true; this.socket?.close();
        await this.starting;
        await terminateTerminal(this.panel);
        this.ended = true; this.state('ended');
    }
    private reset() {
        if (this.disposed || this.closing || this.resetting) return;
        this.resetting = this.resetButton.disabled = true;
        this.starting = this.starting.then(async () => {
            if (this.disposed || this.closing) return;
            if (!await confirmAction(t("term.resetConfirmationTitle"), t("term.resetConsequences"), t("term.killAndReset"))) return;
            if (this.disposed || this.closing) return;
            await this.draft.flush();
            if (this.disposed || this.closing) return;
            const lost = this.panel.terminal;
            clearTimeout(this.reconnect);
            const previous = this.socket; this.socket = undefined; previous?.close();
            this.ready = this.controller = false;
            this.discardInput(); this.closeText(); this.state('connecting');
            try { await terminateTerminal(this.panel); }
            catch (error) { this.connect(); throw error; }
            delete this.panel.terminal;
            this.panel.path = this.hooks.defaultDirectory();
            this.ended = this.uncertainInput = false;
            this.display.update();
            if (this.disposed || this.closing) { await this.hooks.changed(true); return; }
            try { await this.start(); }
            catch (error) { this.sessionLost(lost); throw error; }
        }).catch(error => { if (!this.disposed && !this.closing) this.notice(error); })
            .finally(() => { this.resetting = this.resetButton.disabled = false; });
        return this.starting;
    }
    dispose() { this.clearProbe(); this.disposed = true; this.cancelDrawerResize?.(); this.closeText(); this.events.abort(); this.control.remove(); clearTimeout(this.reconnect); clearTimeout(this.resizeTimer); clearTimeout(this.renderingTimer); this.socket?.close(); this.observer.disconnect(); this.display.dispose(); this.term.dispose(); }
}
