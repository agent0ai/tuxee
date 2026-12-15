import { errorText, locale, t } from './i18n';
import { Compartment, EditorView, EditorState, lineNumbers, history, historyKeymap, defaultKeymap, keymap, bracketMatching, indentOnInput, HighlightStyle, syntaxHighlighting, StreamLanguage, tags, languages, search, openSearchPanel, closeSearchPanel } from './vendor/code-editor/library.js';
import { xml } from './vendor/code-editor/xml.js';
import { api, APIError, button, confirmAction, el, modal, notify, popover, scopeNotifications } from './ui';
import { fittingHeaderItemCount } from './overflow';
import { download } from './transfers';
import type { DraggedFile } from './file-drag';
import { languageFor, PageDraft, pageLimitError, type TextPage, type EditorSession } from './editor-page';
import type { Hooks } from './model';
import { compactSize } from './monitor-values';
import { ImageViewer, isImage } from './image-viewer';
import { editorSearchPanel, editorSearchKeymap } from './editor-search';
export { languageFor } from './editor-page';

const modes = ['css', 'go', 'html', 'javascript', 'json', 'jsx', 'markdown', 'python', 'shell', 'sql', 'text', 'toml', 'tsx', 'typescript', 'xml', 'yaml'];
const undoCommand = historyKeymap.find(binding => binding.key === 'Mod-z')!.run;
const redoCommand = historyKeymap.find(binding => binding.key === 'Mod-y')!.run;
// Keep in step with previewTypes in internal/server/preview.go.
export function mediaKind(name: string) {
    if (isImage(name)) return 'image';
    const ext = name.split('.').pop()!.toLowerCase();
    if (ext === 'pdf') return 'pdf';
    if (['mp4','m4v','webm','mkv','ogv','mov'].includes(ext)) return 'video';
    if (['mp3','wav','ogg','oga','opus','m4a','aac','weba','flac'].includes(ext)) return 'audio';
}
/** Previewable media whose source is text and can also open in the editor. */
export const editableMedia = (name: string) => /\.svg$/i.test(name);
async function languageMode(name: string) {
    if (['javascript','typescript','jsx','tsx'].includes(name)) return (await languages.javascript())[`${name}Language`];
    if (name === 'text') return [];
    if (name === 'xml') return StreamLanguage.define(xml);
    if (['go','shell','toml'].includes(name)) return StreamLanguage.define((await languages[name]())[name]);
    if (name === 'sql') return (await languages.sql()).sql();
    const language = (await languages[name]())[`${name}Language`];
    if (name === 'yaml') return [language, syntaxHighlighting(HighlightStyle.define([
        { tag: tags.content, class: 'code-string' },
        { tag: tags.labelName, class: 'code-function' },
        { tag: tags.punctuation, class: 'code-markup' }
    ], { scope: language }))];
    return language;
}
const highlighting = syntaxHighlighting(HighlightStyle.define([
    { tag: tags.keyword, class: 'code-keyword' }, { tag: [tags.string,tags.regexp], class: 'code-string' },
    { tag: [tags.number,tags.bool,tags.null,tags.color], class: 'code-number' }, { tag: [tags.comment,tags.meta], class: 'code-comment' },
    { tag: [tags.typeName,tags.className,tags.tagName,tags.attributeName,tags.propertyName,tags.labelName], class: 'code-type' },
    { tag: [tags.definition(tags.variableName),tags.function(tags.variableName),tags.function(tags.propertyName),tags.standard(tags.variableName)], class: 'code-function' },
    { tag: tags.heading, class: 'code-heading' },
    { tag: [tags.list,tags.processingInstruction,tags.contentSeparator], class: 'code-markup' },
    { tag: tags.monospace, class: 'code-monospace' },
    { tag: [tags.link,tags.url], class: 'code-link' },
    { tag: tags.quote, class: 'code-quote' },
    { tag: tags.strong, class: 'code-strong' },
    { tag: tags.emphasis, class: 'code-emphasis' },
    { tag: tags.strikethrough, class: 'code-strikethrough' }
]));
export class FileInspector {
    private root = el('section', 'file-inspector');
    private toolbar = el('div', 'inspector-toolbar');
    private body = el('div', 'inspector-body');
    private footer = el('div', 'file-footer inspector-footer');
    private lineWrap = el('input');
    private size = el('span', 'inspector-size');
    private pageSeparator = el('span', 'file-footer-separator', '|');
    private back = button(t("editor.backToFiles"), 'ArrowLeft', () => this.close());
    private separator = el('span', 'file-navigation-separator', '|');
    private more = button(t("editor.fileTools"), 'Ellipsis', () => this.menu());
    private toolbarItems: HTMLElement[] = [];
    private overflow: HTMLElement[] = [];
    private closeMenu = () => {};
    private resize = new ResizeObserver(() => this.fitToolbar());
    private pagination = el('div', 'inspector-pagination');
    private syntax = el('select', 'syntax-select');
    private saveButton = button(t("editor.saveFile"), 'Save', () => this.save());
    private searchButton = button(t('editor.searchReplace'), 'Search', () => this.editor && (closeSearchPanel(this.editor) || openSearchPanel(this.editor)));
    private previous = button(t("editor.previousFile"), 'ChevronLeft', () => this.step(-1));
    private next = button(t("editor.nextFile"), 'ChevronRight', () => this.step(1));
    private filePosition = el('span', 'inspector-position');
    private undo = button(t("editor.undo"), 'Undo2', () => this.history('Mod-z'));
    private redo = button(t("editor.redo"), 'Redo2', () => this.history('Mod-y'));
    private pageUp = button(t("editor.pageUp"), 'ArrowUp', () => this.turnPage(-1));
    private pageDown = button(t("editor.pageDown"), 'ArrowDown', () => this.turnPage(1));
    private pageLabel = el('span', 'inspector-page');
    private editor?: InstanceType<typeof EditorView>;
    private imageViewer?: ImageViewer;
    private language = new Compartment();
    private wrapping = new Compartment();
    private savingWrap = false;
    private readOnly = new Compartment();
    private draft?: PageDraft;
    private page?: TextPage;
    private positions = [{ offset: 0, line: 1 }];
    private pageIndex = 0;
    private original = '';
    private checkpointTimer?: ReturnType<typeof setTimeout>;
    private checkpointPromise?: Promise<void>;
    private pending = false;
    private contentPending = false;
    private session?: EditorSession;
    private dirty = false;
    private saving = false;
    private loading = false;
    private media = false;
    private editing: boolean;
    private editButton = button(t('files.edit'), 'FilePenLine', () => this.edit());
    private sequence = 0;
    private request?: AbortController;
    private events = new AbortController();
    private index: number;
    private files: DraggedFile[];
    constructor(private host: HTMLElement, file: DraggedFile, siblings: (signal: AbortSignal) => Promise<DraggedFile[]>, private closed: (path: string) => Promise<void>, private changed: (path: string, dirty: boolean) => void, private preferences: Pick<Hooks, 'editorLineWrap' | 'setEditorLineWrap'>, private panelID: string, private targetLine?: number, private targetColumn?: number, restored?: EditorSession, edit = false) {
        this.session = restored;
        // Restored sessions and line targets always belong to the text editor.
        this.editing = edit || !!restored || targetLine !== undefined || !mediaKind(file.name);
        this.files = [file];
        this.index = 0;
        scopeNotifications(this.root, host);
        this.root.tabIndex = -1;
        this.syntax.setAttribute('aria-label', t("editor.syntax"));
        for (const name of modes) { const option = el('option', '', name === 'text' ? t('editor.plainText') : name === 'shell' ? t('app.shell') : name); option.value = name; this.syntax.append(option); }
        this.syntax.onchange = () => { this.scheduleCheckpoint(); this.setLanguage().catch(error => notify(error, host)); };
        this.pageLabel.setAttribute('aria-live', 'polite');
        this.filePosition.setAttribute('aria-live', 'polite');
        this.separator.setAttribute('aria-hidden', 'true');
        this.more.setAttribute('aria-haspopup', 'dialog');
        this.pagination.append(this.pageUp, this.pageLabel, this.pageDown);
        this.lineWrap.type = 'checkbox'; this.lineWrap.checked = preferences.editorLineWrap();
        this.lineWrap.onchange = () => this.setLineWrap();
        const wrap = el('label', 'file-hidden'); wrap.title = t('editor.lineWrap'); wrap.append(this.lineWrap, el('span', '', t('editor.lineWrap')));
        const left = el('div', 'inspector-preferences'), right = el('div', 'inspector-info');
        const separator = el('span', 'file-footer-separator', '|'); separator.setAttribute('aria-hidden', 'true');
        this.pageSeparator.setAttribute('aria-hidden', 'true');
        left.append(wrap, separator, this.syntax);
        right.append(this.pagination, this.pageSeparator, this.size);
        this.footer.append(left, right); this.footer.hidden = true;
        this.root.append(this.toolbar, this.body, this.footer); host.append(this.root);
        this.resize.observe(this.toolbar);
        this.root.onkeydown = event => {
            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') { event.preventDefault(); this.save().catch(error => notify(error, host)); }
            else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); if (!this.editor || !closeSearchPanel(this.editor)) this.close().catch(error => notify(error, host)); }
            else if (this.media && !["INPUT","SELECT","BUTTON"].includes((event.target as Element).tagName) && ["ArrowLeft",'ArrowRight'].includes(event.key)) { event.preventDefault(); this.step((event.key === 'ArrowLeft' ? -1 : 1) * (document.documentElement.dir === 'rtl' ? -1 : 1)).catch(error => notify(error, host)); }
        };
        window.addEventListener('beforeunload', event => { if (this.contentPending || this.checkpointPromise) { void this.checkpoint().catch(() => {}); event.preventDefault(); } }, { signal: this.events.signal });
        document.addEventListener('visibilitychange', () => { if (document.hidden) void this.checkpoint().catch(error => notify(error, host)); }, { signal: this.events.signal });
        this.load().catch(error => {
            if (this.events.signal.aborted) return;
            this.loading = false;
            this.body.replaceChildren(el('div', 'empty', errorText(error)));
            this.controls();
        });
        // Preview the requested file immediately, even if its parent is slow or unreadable.
        if (!this.editing) siblings(this.events.signal).then(entries => {
            if (this.events.signal.aborted || this.editing) return;
            this.files = entries.filter(entry => !entry.directory && mediaKind(entry.name));
            this.index = this.files.findIndex(entry => entry.path === file.path);
            if (this.index < 0) this.index = this.files.push(file) - 1;
            this.controls();
        }, () => { /* Keep the single-file preview. */ });
    }
    private get file() { return this.files[this.index]; }
    focus() { if (this.editor) this.editor.focus(); else if (this.imageViewer) this.imageViewer.focus(); else this.root.focus(); }
    canClose = async () => !this.root.inert && !this.saving && !this.loading && (!this.dirty || await confirmAction(t("editor.discardChanges"), this.file.name, t("editor.discard")));
    private operation(operation: string, data = {}, signal = this.events.signal) {
        return api('/files', 'POST', { operation: 'editor-' + operation, editorId: this.panelID, ...data }, signal);
    }
    private scheduleCheckpoint(content = false) {
        if (!this.session || this.loading || this.events.signal.aborted) return;
        this.pending = true; this.contentPending ||= content;
        clearTimeout(this.checkpointTimer);
        this.checkpointTimer = setTimeout(() => this.checkpoint().catch(error => notify(error, this.host)), 1000);
    }
    private async checkpoint() {
        clearTimeout(this.checkpointTimer);
        if (this.checkpointPromise) await this.checkpointPromise;
        if (!this.pending || !this.session || !this.editor || this.events.signal.aborted) return;
        const selection = this.editor.state.selection.main, scroll = this.editor.scrollDOM;
        const session = { ...this.session, positions: this.positions, index: this.pageIndex, anchor: selection.anchor, head: selection.head,
            top: scroll.scrollTop, left: scroll.scrollLeft, syntax: this.syntax.value };
        const content = this.contentPending;
        const data = { editor: session, ...(content ? { content: this.draft!.content(), page: this.page } : {}) };
        this.pending = this.contentPending = false;
        this.checkpointPromise = (async () => {
            try {
                const value = await this.operation('checkpoint', data);
                this.session = { ...value.editor, version: session.version };
                this.controls();
            } catch (error) { this.pending = true; this.contentPending ||= content; throw error; }
        })();
        try { await this.checkpointPromise; } finally { this.checkpointPromise = undefined; }
    }
    async canLeave() {
        if (this.loading || this.saving) return false;
        try { await this.checkpoint(); return true; }
        catch (error) { notify(error, this.host); return false; }
    }
    async discard() {
        clearTimeout(this.checkpointTimer);
        await this.checkpointPromise?.catch(() => {});
        if (this.session) await this.operation('close');
        this.pending = this.contentPending = false; this.session = undefined;
    }
    private lineOffset(index: number) {
        const position = this.positions[index];
        return position.line + (this.session?.edits || []).filter(edit => edit.page.offset < position.offset)
            .reduce((sum, edit) => sum + edit.lineBreaks - edit.page.lineBreaks, 0);
    }
    private controls() {
        this.dirty = !!this.session?.edits.some(edit => edit.page.offset !== this.page?.offset)
            || !!this.draft && this.draft.content() !== this.original;
        this.changed(this.file.path, this.dirty);
        this.filePosition.textContent = `${this.index + 1}/${this.files.length}`;
        this.previous.disabled = this.next.disabled = this.files.length < 2;
        for (const control of [this.syntax, this.searchButton, this.saveButton, this.undo, this.redo]) control.hidden = !this.editor;
        this.pagination.hidden = !this.editor || !this.page || (this.pageIndex === 0 && this.page.end >= this.page.total);
        this.footer.hidden = !this.editor;
        this.pageSeparator.hidden = this.pagination.hidden;
        if (this.page && this.draft) {
            const otherEdits = (this.session?.edits || []).filter(edit => edit.page.offset !== this.page!.offset)
                .reduce((sum, edit) => sum + edit.bytes - (edit.page.end - edit.page.offset), 0);
            const bytes = this.page.total + otherEdits - (this.page.end - this.page.offset) + new TextEncoder().encode(this.draft.content()).length;
            this.size.textContent = compactSize(bytes, 1024);
            this.size.title = `${bytes.toLocaleString(locale())} B`;
        }
        const busy = this.saving || this.loading;
        // Query the bundled commands without applying their transactions.
        const state = this.editor && { state: this.editor.state, dispatch: () => {} };
        this.undo.disabled = busy || !state || !undoCommand(state);
        this.redo.disabled = busy || !state || !redoCommand(state);
        this.syntax.disabled = busy;
        this.lineWrap.disabled = busy || this.savingWrap;
        this.searchButton.disabled = busy;
        this.saveButton.disabled = !this.dirty || busy;
        this.pageUp.disabled = busy || this.pageIndex === 0;
        this.pageDown.disabled = busy || !this.page || this.page.end >= this.page.total;
        this.pageLabel.textContent = t("editor.pageNumber", { page: this.pageIndex + 1 });
        this.body.setAttribute('aria-busy', String(busy));
        this.fitToolbar();
    }
    private fitToolbar() {
        if (!this.toolbar.getClientRects().length) return;
        this.closeMenu();
        this.toolbarItems.forEach(item => item.classList.remove('toolbar-hidden'));
        const items = this.toolbarItems.filter(item => !item.hidden);
        this.more.hidden = false;
        const style = getComputedStyle(this.toolbar), gap = parseFloat(style.columnGap) || 0;
        const available = this.toolbar.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
            - this.back.offsetWidth - this.separator.offsetWidth - gap * 2;
        const widths = items.map(item => {
            const style = getComputedStyle(item);
            return item.getBoundingClientRect().width + parseFloat(style.marginLeft) + parseFloat(style.marginRight);
        });
        const count = fittingHeaderItemCount(widths, available, this.more.offsetWidth, gap);
        this.overflow = items.slice(count);
        for (const item of this.overflow) {
            if (item.contains(document.activeElement)) this.more.focus();
            item.classList.add('toolbar-hidden');
        }
        this.more.hidden = !this.overflow.length;
    }
    private menu() {
        const content = el('div', 'menu-actions inspector-menu');
        content.setAttribute('role', 'dialog'); content.setAttribute('aria-label', t("editor.fileTools"));
        scopeNotifications(content, this.host);
        for (const item of this.overflow) {
            const controls = item.matches('button') ? [item] : [...item.children];
            for (const source of controls) {
                if (source instanceof HTMLButtonElement) {
                    const action = button(source.title, undefined, () => { this.closeMenu(); source.click(); });
                    action.replaceChildren(...[...source.childNodes].map(node => node.cloneNode(true)), el('span', '', source.title));
                    action.disabled = source.disabled; content.append(action);
                } else content.append(source.cloneNode(true));
            }
        }
        ({ close: this.closeMenu } = popover(this.more, content));
    }
    private history(key: string) {
        if (!this.editor || this.saving || this.loading) return;
        historyKeymap.find(binding => binding.key === key)?.run(this.editor);
        this.editor.focus();
    }
    private async setLanguage() {
        const editor = this.editor, name = this.syntax.value;
        const extension = await languageMode(name);
        if (this.editor === editor && this.syntax.value === name) editor?.dispatch({ effects: this.language.reconfigure(extension) });
    }
    private async setLineWrap() {
        const enabled = this.lineWrap.checked;
        this.editor?.dispatch({ effects: this.wrapping.reconfigure(enabled ? EditorView.lineWrapping : []) });
        this.savingWrap = true; this.controls();
        try { await this.preferences.setEditorLineWrap(enabled); }
        catch (error) {
            if (this.events.signal.aborted) return;
            this.lineWrap.checked = !enabled;
            this.editor?.dispatch({ effects: this.wrapping.reconfigure(!enabled ? EditorView.lineWrapping : []) });
            notify(error, this.host);
        } finally {
            this.savingWrap = false;
            if (!this.events.signal.aborted) this.controls();
        }
    }
    private async load() {
        ++this.sequence;
        this.request?.abort();
        this.imageViewer?.dispose(); this.imageViewer = undefined;
        this.releaseMedia();
        this.editor?.destroy(); this.editor = undefined; this.dirty = false;
        this.page = undefined; this.draft = undefined; this.pageIndex = 0; this.positions = [{ offset: 0, line: 1 }]; this.loading = false;
        this.body.replaceChildren();
        this.changed(this.file.path, false);
        const kind = this.editing ? undefined : mediaKind(this.file.name), url = `api/preview/${encodeURIComponent(this.file.name)}?path=${encodeURIComponent(this.file.path)}`;
        this.media = kind !== undefined;
        if (kind === 'image') {
            this.imageViewer = new ImageViewer(this.body, url, this.file.name);
        } else if (kind === 'pdf') {
            const frame = el('iframe', 'file-pdf'); frame.title = this.file.name; frame.src = url; this.body.append(frame);
        } else if (kind === 'video' || kind === 'audio') {
            const media = el(kind, 'file-media');
            media.controls = true; media.preload = 'metadata'; media.src = url; media.onerror = () => notify(t("editor.thisBrowserCannotPlayTheFile"), this.host); this.body.append(media);
        } else {
            this.body.append(el('div', 'empty', t("common.loading")));
            this.syntax.value = languageFor(this.file.path);
        }
        const downloadButton = button(t("editor.downloadFile"), 'Download', () => download(this.file.path, this.file.name, this.host));
        this.toolbar.classList.toggle('media-toolbar', this.media);
        if (this.media) {
            const navigation = el('div', 'inspector-navigation'), actions = el('div', 'inspector-actions');
            navigation.append(this.previous, this.filePosition, this.next);
            if (editableMedia(this.file.name)) actions.append(this.editButton);
            if (this.imageViewer?.copyButton) actions.append(this.imageViewer.copyButton);
            actions.append(downloadButton);
            this.toolbarItems = [navigation, ...(this.imageViewer ? [this.imageViewer.controls] : []), actions];
        } else {
            this.toolbarItems = [this.undo, this.redo, this.searchButton, downloadButton, this.saveButton];
        }
        this.toolbar.replaceChildren(this.back, this.separator, ...this.toolbarItems, this.more);
        if (!this.media) {
            this.loading = true; this.controls();
            if (!this.session) this.session = (await this.operation('open', { path: this.file.path })).editor;
            if (this.events.signal.aborted) return;
            this.positions = this.session!.positions;
            const restore = this.targetLine ? undefined : this.session;
            if (restore?.syntax && modes.includes(restore.syntax)) this.syntax.value = restore.syntax;
            await this.loadPage(restore?.index || 0);
            if (restore && this.editor) {
                const length = this.editor.state.doc.length;
                this.editor.dispatch({ selection: { anchor: Math.min(restore.anchor, length), head: Math.min(restore.head, length) } });
                this.editor.requestMeasure({ read: () => null, write: () => {
                    if (this.editor) { this.editor.scrollDOM.scrollTop = restore.top; this.editor.scrollDOM.scrollLeft = restore.left; }
                } });
            }
            const target = this.targetLine;
            this.targetLine = undefined;
            while (target && this.page && this.editor && this.page.end < this.page.total && (target > this.lineOffset(this.pageIndex) + this.page.lineBreaks || target === this.lineOffset(this.pageIndex) + this.page.lineBreaks && this.editor.state.doc.line(this.editor.state.doc.lines).length === 0) && !this.events.signal.aborted) {
                const before = this.pageIndex;
                await this.turnPage(1);
                if (this.pageIndex === before) break;
            }
            // A line the file does not have opens the file at its start.
            if (target && this.editor && target - this.lineOffset(this.pageIndex) + 1 > this.editor.state.doc.lines) { if (this.pageIndex) await this.loadPage(0); }
            else if (target && this.editor) {
                const number = Math.max(1, target - this.lineOffset(this.pageIndex) + 1);
                const row = this.editor.state.doc.line(number);
                const offset = Math.min(row.to, row.from + Math.max(0, (this.targetColumn || 1) - 1));
                this.editor.dispatch({ selection: { anchor: offset }, effects: EditorView.scrollIntoView(offset, { y: 'center' }) });
            }
        }
        this.controls();
        if (this.imageViewer) this.imageViewer.focus();
        else if (!this.editor) this.root.focus();
    }
    private async loadPage(index: number) {
        const generation = ++this.sequence, position = this.positions[index];
        const focusOwner = document.activeElement, focusHere = focusOwner === document.body || (this.host.closest('.panel') || this.host).contains(focusOwner);
        this.request?.abort(); const request = this.request = new AbortController();
        this.loading = true; this.controls();
        this.editor?.dispatch({ effects: this.readOnly.reconfigure(EditorState.readOnly.of(true)) });
        try {
            const value = await this.operation('read', { offset: position.offset }, request.signal);
            this.session = value.editor;
            const firstLine = this.lineOffset(index);
            if (generation !== this.sequence) return;
            const state = EditorState.create({ doc: value.content || '', extensions: [
                EditorState.phrases.of({ 'Diagnostics': t('editor.diagnostics'), 'No diagnostics': t('editor.noDiagnostics'), 'Selection deleted': t('editor.selectionDeleted'), 'close': t('common.close'),
                    'Match on line $1: $2': t('editor.searchAnnouncement', { line: '$1', text: '$2' }),
                    'replaced match on line $': t('editor.searchReplacedLine', { line: '$1' }),
                    'replaced $ matches': t('editor.searchReplacedCount', { count: '$1' }) }),
                lineNumbers({ formatNumber: number => String(firstLine + number - 1) }),
                history(), bracketMatching(), indentOnInput(), highlighting,
                this.wrapping.of(this.lineWrap.checked ? EditorView.lineWrapping : []),
                search({ top: true, literal: true, lineOffset: firstLine - 1, createPanel: view => editorSearchPanel(view, () => !!this.page && (this.pageIndex > 0 || this.page.end < this.page.total)) }),
                this.language.of([]), this.readOnly.of(EditorState.readOnly.of(false)),
                keymap.of([...editorSearchKeymap, ...defaultKeymap, ...historyKeymap]),
                EditorView.contentAttributes.of({ 'aria-label': t("editor.content") }),
                EditorState.transactionFilter.of(transaction => {
                    if (!transaction.docChanged) return transaction;
                    if (this.saving || this.loading) return [];
                    const content = this.draft!.content(this.draft!.changes.compose(transaction.changes));
                    const error = pageLimitError(content);
                    if (error) { queueMicrotask(() => notify(error, this.host)); return []; }
                    return transaction;
                }),
                EditorView.updateListener.of(update => {
                    if (update.docChanged) {
                        this.draft!.changes = this.draft!.changes.compose(update.changes);
                        this.scheduleCheckpoint(true);
                        this.controls();
                    } else if (update.selectionSet) this.scheduleCheckpoint();
                })
            ] });
            this.editor?.destroy(); this.body.replaceChildren();
            this.draft = new PageDraft(value.content || '', state);
            this.pageIndex = index; this.page = value.page; this.original = value.original ?? value.content;
            this.editor = new EditorView({ parent: this.body, state });
            this.editor.scrollDOM.addEventListener('scroll', () => this.scheduleCheckpoint(), { signal: this.events.signal });
            await this.setLanguage();
            if (generation === this.sequence && focusHere && (document.activeElement === focusOwner || document.activeElement === document.body)) this.editor?.focus();
        } catch (error) {
            if (request.signal.aborted || generation !== this.sequence) return;
            if (this.editor) notify(error, this.host);
            else this.body.replaceChildren(el('div', 'empty', error instanceof Error ? errorText(error) : t("editor.cannotOpenFile")));
        } finally {
            if (generation === this.sequence) {
                this.loading = false;
                this.editor?.dispatch({ effects: this.readOnly.reconfigure(EditorState.readOnly.of(false)) });
                this.controls();
                if (this.editor) this.scheduleCheckpoint();
            }
        }
    }
    private saveConflict() {
        return new Promise<'overwrite' | 'copy' | undefined>(resolve => {
            const content = el('div', 'form');
            content.append(el('p', 'muted confirmation-message', t('editor.conflictMessage', { path: `\u2068${this.file.path}\u2069` })));
            const actions = el('div', 'actions'), { dialog, setFooter } = modal(t('editor.fileChanged'), content);
            dialog.classList.add('editor-conflict');
            const choose = (mode?: 'overwrite' | 'copy') => { resolve(mode); dialog.close(); };
            const copy = button(t('editor.saveCopy'), undefined, () => choose('copy'), 'primary');
            actions.append(button(t('editor.overwrite'), undefined, () => choose('overwrite')), copy, button(t('common.cancel'), undefined, () => choose()));
            setFooter(actions); copy.focus();
            const abort = () => dialog.close();
            this.events.signal.addEventListener('abort', abort, { once: true });
            dialog.addEventListener('close', () => { this.events.signal.removeEventListener('abort', abort); resolve(undefined); }, { once: true });
        });
    }
    private async save() {
        if (!this.editor || !this.dirty || this.saving || this.loading) return;
        const content = this.draft!.content(), editor = this.editor;
        this.saving = true; this.controls();
        editor.dispatch({ effects: this.readOnly.reconfigure(EditorState.readOnly.of(true)) });
        try {
            await this.checkpoint();
            let result, mode: 'overwrite' | 'copy' | undefined;
            for (;;) {
                try { result = await this.operation('save', { mode }); break; }
                catch (error) {
                    if (!(error instanceof APIError) || error.status !== 409 || this.events.signal.aborted) throw error;
                    mode = await this.saveConflict();
                    if (!mode || this.events.signal.aborted) return;
                }
            }
            if (this.events.signal.aborted) return;
            this.session = result.editor;
            this.positions = this.session!.positions; this.pageIndex = this.session!.index;
            this.page = result.page || this.page;
            this.original = content;
            this.draft = new PageDraft(content, editor.state);
            if (mode === 'copy') {
                const path = this.session!.path;
                this.files[this.index] = { ...this.file, path, name: path.split('/').pop()! };
                this.controls();
                await this.closed(path);
                notify(t('editor.savedCopy', { path }), this.host);
                return;
            }
            this.controls(); this.scheduleCheckpoint();
            notify(t("editor.saved"), this.host);
        } finally {
            this.saving = false;
            if (!this.events.signal.aborted) {
                editor.dispatch({ effects: this.readOnly.reconfigure(EditorState.readOnly.of(false)) });
                this.controls();
            }
        }
    }
    private async turnPage(direction: number) {
        if (!this.page || this.loading || this.saving || (direction < 0 && !this.pageIndex) || (direction > 0 && this.page.end >= this.page.total)) return;
        this.loading = true; this.controls();
        this.editor?.dispatch({ effects: this.readOnly.reconfigure(EditorState.readOnly.of(true)) });
        try {
            await this.checkpoint();
            const next = this.pageIndex + (direction > 0 && this.page.end === this.page.offset ? 0 : direction);
            if (direction > 0) this.positions[next] = { offset: this.page.end, line: this.positions[this.pageIndex].line + this.page.lineBreaks };
            await this.loadPage(next);
        } finally {
            this.loading = false;
            this.editor?.dispatch({ effects: this.readOnly.reconfigure(EditorState.readOnly.of(false)) });
            this.controls();
        }
    }
    private async edit() { if (this.editing || this.loading) return; this.editing = true; await this.load(); }
    private async step(direction: number) { if (this.files.length < 2 || !await this.canClose()) return; this.index = (this.index + direction + this.files.length) % this.files.length; await this.load(); }
    async leave(action: () => Promise<void>) {
        if (!await this.canClose() || this.events.signal.aborted) return;
        this.root.inert = true;
        try { await action(); }
        finally { this.root.inert = false; }
    }
    close() { return this.leave(() => this.closed(this.file.path)); }
    private releaseMedia() { this.body.querySelectorAll<HTMLMediaElement>('video,audio').forEach(media => { media.pause(); media.removeAttribute('src'); media.load(); }); }
    dispose() { clearTimeout(this.checkpointTimer); this.sequence++; this.request?.abort(); this.events.abort(); this.resize.disconnect(); this.closeMenu(); this.editor?.destroy(); this.imageViewer?.dispose(); this.releaseMedia(); this.root.remove(); }
}
