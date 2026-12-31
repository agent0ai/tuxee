import { t, errorText } from './i18n';
import { createElement, Ban, ShieldCheck, Square, Minus, Star, Play, BookOpen, Keyboard, MicOff, Volume1, Volume2, VolumeX, Monitor, X, ChevronDown, ChevronLeft, ChevronRight, TriangleAlert, Activity, Search, CaseSensitive, Regex, FilePlus, FolderPlus, TextCursorInput, SquareTerminal, Hand, Pencil, Pin, Copy, Scissors, ClipboardPaste, ArrowUp, ArrowDown, MoveUp, MoveDown, Undo2, Redo2, ZoomIn, ZoomOut, Scan, MoveHorizontal, MoveVertical, House, RefreshCw, Power, Upload, Download, MoveRight, Ellipsis, Info, Folder, Link, File, Trash2, ListX, Plus, UserRound, Settings, LogOut, Bell, CircleCheck, CircleAlert, LayoutPanelTop, ArrowLeft, ArrowRight, Save, FilePenLine, Eye, Archive, FolderOpen, SquareArrowOutUpRight, ShieldAlert } from 'lucide';
const icons = { Ban, ShieldCheck, Square, Minus, Star, Play, BookOpen, Keyboard, MicOff, Volume1, Volume2, VolumeX, Monitor, X, ChevronDown, ChevronLeft, ChevronRight, TriangleAlert, Activity, Search, CaseSensitive, Regex, FilePlus, FolderPlus, TextCursorInput, SquareTerminal, Hand, Pencil, Pin, Copy, Scissors, ClipboardPaste, ArrowUp, ArrowDown, MoveUp, MoveDown, Undo2, Redo2, ZoomIn, ZoomOut, Scan, MoveHorizontal, MoveVertical, House, RefreshCw, Power, Upload, Download, MoveRight, Ellipsis, Info, Folder, Link, File, Trash2, ListX, Plus, UserRound, Settings, LogOut, Bell, CircleCheck, CircleAlert, LayoutPanelTop, ArrowLeft, ArrowRight, Save, FilePenLine, Eye, Archive, FolderOpen, SquareArrowOutUpRight, ShieldAlert };
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    node.className = cls;
    if (text)
        node.textContent = text;
    if (node instanceof HTMLInputElement || node instanceof HTMLSelectElement || node instanceof HTMLTextAreaElement) {
        if (!(node instanceof HTMLSelectElement)) node.dir = 'auto';
        node.addEventListener('input', () => node.setCustomValidity(''));
        node.addEventListener('invalid', () => {
            node.setCustomValidity('');
            node.setCustomValidity(t(node.validity.valueMissing ? 'validation.required' : 'validation.invalid'));
        });
    }
    if (node instanceof HTMLSelectElement) node.addEventListener('pointerdown', event => {
        if (event.pointerType !== 'mouse' || event.button !== 0 || node.matches(':disabled') || node.multiple || node.size > 1 || typeof node.showPicker !== 'function') return;
        // Chromium can move a long popup over its opener; open it after the opening release.
        event.preventDefault(); node.focus();
        const press = new AbortController(), signal = press.signal;
        window.addEventListener('pointerup', release => {
            press.abort();
            if (release.pointerId === event.pointerId && release.target === node && node.isConnected && !node.matches(':disabled')) node.showPicker();
        }, { capture: true, once: true, signal });
        for (const type of ['pointerdown', 'pointercancel', 'blur', 'keydown']) {
            window.addEventListener(type, () => press.abort(), { capture: true, once: true, signal });
        }
    });
    return node;
}
export function icon(name: keyof typeof icons): SVGElement {
    const value = createElement(icons[name]); value.setAttribute('aria-hidden', 'true');
    if (['ArrowLeft', 'ArrowRight', 'ChevronLeft', 'ChevronRight', 'MoveRight', 'Undo2', 'Redo2'].includes(name)) value.classList.add('directional-icon');
    return value;
}
export function button(label: string, name?: keyof typeof icons, action?: () => unknown, cls = ''): HTMLButtonElement {
    const b = el('button', cls);
    b.type = 'button';
    b.title = label;
    b.setAttribute('aria-label', label);
    if (name)
        b.append(icon(name));
    else
        b.textContent = label;
    if (action)
        b.onclick = () => {
            const owner = notificationOwner(b);
            try { Promise.resolve(action()).catch(error => notify(error, owner)); }
            catch (error) { notify(error, owner); }
        };
    return b;
}
export function focusPanelChrome(root: HTMLElement, focus: () => void, signal: AbortSignal) {
    root.closest<HTMLElement>('.panel')!.addEventListener('pointerdown', event => {
        if (event.button !== 0 || !event.isPrimary) return;
        const target = event.target as Element;
        const chrome = target.closest('.panel-header, .display-controls, .file-nav, .terminal-footer, .file-footer, .file-actions, .inspector-toolbar');
        if (!chrome) return;
        const control = target.closest('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], label, [tabindex], [contenteditable]');
        if (control && chrome.contains(control)) return;
        // Disabled buttons still emit pointerdown; prevent the browser from blurring the input.
        event.preventDefault(); focus();
    }, { capture: true, signal });
}
let csrf = '';
export class APIError extends Error {
    constructor(message: string, readonly status: number, readonly command?: string) { super(message); }
}
export function setCSRF(value: string) { csrf = value; }
export function requestHeaders() { return { 'X-Tuxee-CSRF': csrf, 'X-Tuxee-Client': 'web' }; }
export async function api<T = any>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
    const token = csrf;
    try {
        const response = await fetch(`api${path}`, { method, cache: 'no-store', headers: { ...requestHeaders(), 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal });
        if (response.status >= 500) window.dispatchEvent(new Event('tuxee-connection-check'));
        if (!response.headers.get('Content-Type')?.toLowerCase().startsWith('application/json')) throw new Error(t("ui.unexpectedAPIResponse"));
        const data = await response.json();
        if (!response.ok) {
            if (typeof data?.error !== 'string') throw new Error(t("ui.unexpectedAPIResponse"));
            if ((response.status === 401 || response.status === 403) && token && token === csrf)
                window.dispatchEvent(new Event('tuxee-unauthorized'));
            throw new APIError(errorText(data), response.status, typeof data.command === 'string' ? data.command : undefined);
        }
        return data;
    } catch (error) {
        if (!signal?.aborted && !(error instanceof APIError)) {
            window.dispatchEvent(new Event('tuxee-connection-lost'));
            throw new Error(t("ui.connectionLostTryAgainWhenReconnected"));
        }
        throw error;
    }
}
const notificationOwners = new WeakMap<HTMLElement, HTMLElement>();
export function scopeNotifications(content: HTMLElement, owner: HTMLElement) { notificationOwners.set(content, owner); }
function notificationOwner(node?: HTMLElement): HTMLElement | undefined {
    for (let current = node; current; current = current.parentElement || undefined) {
        const owner = notificationOwners.get(current);
        if (owner) return owner;
        if (current.classList.contains('panel')) return current;
    }
}
export function notificationHost(kind: 'notifications' | 'transfers', owner?: HTMLElement): HTMLElement {
    const panel = notificationOwner(owner);
    if (!panel?.isConnected) return document.querySelector(`#${kind}`)!;
    let stack = panel.querySelector<HTMLElement>('.component-notification-stack');
    if (!stack) { stack = el('div', 'notification-stack component-notification-stack'); panel.append(stack); }
    let host = panel.querySelector<HTMLElement>(`.component-${kind}`);
    if (!host) { host = el('div', `component-${kind}`); stack.append(host); }
    return host;
}
export function notify(value: unknown, owner?: HTMLElement) {
    const message = el('div', 'toast', value instanceof Error ? errorText(value) : String(value));
    message.setAttribute('role', 'status');
    message.append(button(t("display.clipboard.dismiss"), 'X', () => message.remove()));
    notificationHost('notifications', owner).append(message);
    setTimeout(() => message.remove(), 8000);
}
let modalFormID = 0;
export function modal(title: string, content: HTMLElement): {
    dialog: HTMLDialogElement;
    close: () => void;
    setFooter: (actions?: HTMLElement, form?: HTMLElement) => void;
} {
    const dialog = el('dialog', 'modal');
    dialog.setAttribute('aria-label', title);
    const head = el('header', 'modal-head');
    head.append(el('h2', '', title), button(t("ui.closeDialog"), 'X', () => dialog.close()));
    const body = el('div', 'modal-body');
    body.append(content);
    const footer = el('footer', 'modal-footer');
    const setFooter = (actions?: HTMLElement, form = content) => {
        if (actions) {
            scopeNotifications(actions, content);
            if (form instanceof HTMLFormElement) {
                form.id ||= `modal-form-${++modalFormID}`;
                for (const control of actions.querySelectorAll('button[type=submit], button[type=reset]')) control.setAttribute('form', form.id);
            }
        }
        footer.replaceChildren(...(actions ? [actions] : []));
    };
    dialog.append(head, body, footer);
    document.body.append(dialog);
    const outside = (event: MouseEvent) => {
        const rect = dialog.getBoundingClientRect();
        return event.target === dialog && (event.clientX < rect.left || event.clientX >= rect.right || event.clientY < rect.top || event.clientY >= rect.bottom);
    };
    let cancelPress = () => {};
    dialog.addEventListener('pointerdown', event => {
        cancelPress();
        if (!event.isPrimary || event.button !== 0 || !outside(event)) return;
        const press = new AbortController(), signal = press.signal;
        cancelPress = () => press.abort();
        const moved = (next: MouseEvent) => Math.hypot(next.clientX - event.clientX, next.clientY - event.clientY) > 5;
        window.addEventListener('pointermove', move => { if (move.pointerId === event.pointerId && moved(move)) cancelPress(); }, { capture: true, signal });
        // Native backdrops target only the top dialog; wait for click to avoid release click-through.
        window.addEventListener('click', click => {
            cancelPress();
            if (click.button === 0 && !moved(click) && outside(click) && dialog.open && dialog.dispatchEvent(new Event('cancel', { cancelable: true }))) dialog.close();
        }, { capture: true, once: true, signal });
        window.addEventListener('blur', cancelPress, { once: true, signal });
        for (const type of ['pointerdown', 'pointercancel', 'keydown', 'resize', 'dragstart']) {
            window.addEventListener(type, cancelPress, { capture: true, once: true, signal });
        }
    });
    dialog.onclose = () => { cancelPress(); dialog.remove(); };
    dialog.showModal();
    return { dialog, close: () => dialog.close(), setFooter };
}
const popovers: { content: HTMLElement; close: () => void }[] = [];
export function bindContextMenu(target: HTMLElement, open: (position?: { x: number; y: number }) => void, longPress = false) {
    const events = new AbortController();
    if (longPress) target.classList.add('long-press');
    let cancelPress = () => {}, cancelRelease = () => {}, touch = false;
    target.addEventListener('contextmenu', event => {
        event.preventDefault(); event.stopPropagation();
        // Touch menus belong to the hold timer, including its release-click suppression.
        if (longPress && touch) return;
        cancelPress(); open({ x: event.clientX, y: event.clientY });
    }, { signal: events.signal });
    target.addEventListener('keydown', event => {
        cancelPress(); touch = false;
        if (event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10') {
            event.preventDefault(); event.stopPropagation(); open();
        }
    }, { signal: events.signal });
    if (longPress) target.addEventListener('pointerdown', event => {
        touch = event.pointerType === 'touch' || event.pointerType === 'pen';
        if (!touch || !event.isPrimary || event.button !== 0) return;
        cancelPress(); cancelRelease();
        const press = new AbortController(), signal = press.signal;
        const timer = setTimeout(() => {
            cancelPress();
            // The menu may cover the pressed tab; consume release at document level.
            const release = new AbortController(), signal = release.signal;
            let releaseTimer: ReturnType<typeof setTimeout> | undefined;
            cancelRelease = () => { clearTimeout(releaseTimer); release.abort(); };
            const suppress = (event: Event) => { event.preventDefault(); event.stopImmediatePropagation(); };
            document.addEventListener('click', suppress, { capture: true, signal });
            document.addEventListener('contextmenu', suppress, { capture: true, signal });
            window.addEventListener('pointerup', () => { releaseTimer = setTimeout(cancelRelease, 400); }, { capture: true, once: true, signal });
            window.addEventListener('pointerdown', cancelRelease, { capture: true, once: true, signal });
            window.addEventListener('pointercancel', cancelRelease, { capture: true, once: true, signal });
            window.addEventListener('keydown', e => { if (e.key !== 'Escape') cancelRelease(); }, { capture: true, signal });
            window.addEventListener('blur', cancelRelease, { signal });
            open({ x: event.clientX, y: event.clientY });
        }, 500);
        cancelPress = () => { clearTimeout(timer); press.abort(); };
        window.addEventListener('pointermove', e => {
            if (e.pointerId === event.pointerId && Math.hypot(e.clientX - event.clientX, e.clientY - event.clientY) > 10) cancelPress();
        }, { signal });
        for (const type of ['pointerup', 'pointercancel', 'pointerdown', 'blur', 'scroll', 'resize']) {
            window.addEventListener(type, cancelPress, { capture: true, signal });
        }
    }, { signal: events.signal });
    return () => { events.abort(); cancelPress(); cancelRelease(); target.classList.remove('long-press'); };
}
export function popover(anchor: HTMLElement | { x: number; y: number; opener?: HTMLElement }, content: HTMLElement, returnFocus = document.activeElement as HTMLElement, { centerOn, alignToPanel = false, fillWorkspace = false, focusMenu = false }: { centerOn?: HTMLElement; alignToPanel?: boolean; fillWorkspace?: boolean; focusMenu?: boolean } = {}) {
    const control = anchor instanceof HTMLElement ? anchor : anchor.opener;
    const parent = (control || returnFocus)?.closest<HTMLElement>('.popover-menu:popover-open');
    while (popovers.length && popovers.at(-1)!.content !== parent) popovers.at(-1)!.close();
    content.classList.add('popover-menu');
    content.classList.toggle('workspace-popover', fillWorkspace);
    // Own dismissal so a second opener click closes once instead of dismissing before reopening.
    content.popover = 'manual';
    if (!content.hasAttribute('role')) content.setAttribute('role', 'menu');
    const events = new AbortController();
    control?.setAttribute('aria-expanded', 'true');
    (parent || document.body).append(content);
    content.showPopover();
    const maxHeight = content.style.maxHeight;
    const reposition = () => {
        if (!content.matches(':popover-open')) return;
        if (fillWorkspace) {
            const panel = control?.closest<HTMLElement>('.topbar');
            const bounds = panel?.getBoundingClientRect();
            const bottom = panel?.closest<HTMLElement>('#app')?.dataset.panelPosition === 'bottom';
            if (bounds) {
                content.style.top = `${bottom ? 0 : bounds.bottom}px`;
                content.style.bottom = `${bottom ? innerHeight - bounds.top : 0}px`;
            }
            return;
        }
        content.style.maxHeight = maxHeight;
        const rect = anchor instanceof HTMLElement ? anchor.getBoundingClientRect() : undefined;
        const centered = centerOn?.getBoundingClientRect();
        let left = rect
            ? centered ? rect.left + rect.width / 2 - (centered.left + centered.width / 2 - content.getBoundingClientRect().left) : rect.right - content.offsetWidth
            : (anchor as { x: number }).x;
        let top = rect ? rect.bottom + 4 : (anchor as { y: number }).y;
        const panel = control?.closest<HTMLElement>('.topbar, .component-controls');
        if (parent && control) {
            const bounds = parent.getBoundingClientRect(), opener = control.getBoundingClientRect();
            left = bounds.right + content.offsetWidth + 4 <= innerWidth ? bounds.right + 4 : bounds.left - content.offsetWidth - 4;
            top = opener.top;
            if (left < 4) {
                // Narrow screens cannot fit both menus beside each other; keep the opener tappable.
                const below = innerHeight - opener.bottom - 8, above = opener.top - 8;
                const down = content.offsetHeight <= below || below >= above;
                content.style.maxHeight = `${Math.min(content.offsetHeight, down ? below : above)}px`;
                left = opener.right - content.offsetWidth;
                top = down ? opener.bottom + 4 : opener.top - content.offsetHeight - 4;
            }
        } else if (rect && control?.closest('.terminal-footer') && rect.top >= content.offsetHeight + 8) {
            top = rect.top - content.offsetHeight - 4;
        } else if (panel) {
            const edge = panel.closest<HTMLElement>('#app')?.dataset.panelPosition, bounds = panel.getBoundingClientRect();
            if (edge === 'left' || edge === 'right') {
                const opener = control!.getBoundingClientRect();
                const horizontal = alignToPanel ? bounds : opener;
                left = edge === 'left' ? horizontal.right + 4 : horizontal.left - content.offsetWidth - 4;
                top = opener.top;
            } else if (edge === 'bottom') top = bounds.top - content.offsetHeight - 4;
        }
        content.style.left = `${Math.max(4, Math.min(left, innerWidth - content.offsetWidth - 4))}px`;
        content.style.top = `${Math.max(4, Math.min(top, innerHeight - content.offsetHeight - 4))}px`;
        const heightLimit = getComputedStyle(content).maxHeight;
        if (heightLimit !== 'none') content.style.maxHeight = `min(${heightLimit}, ${innerHeight - parseFloat(content.style.top) - 4}px)`;
    };
    reposition();
    const close = () => {
        if (!popovers.includes(popup)) return;
        while (popovers.at(-1) !== popup) popovers.at(-1)!.close();
        popovers.pop();
        if (content.contains(document.activeElement)) (control || returnFocus)?.focus({ preventScroll: true });
        if (content.matches(':popover-open')) content.hidePopover();
        content.remove(); content.style.maxHeight = maxHeight; events.abort(); control?.setAttribute('aria-expanded', 'false');
    };
    document.addEventListener('pointerdown', event => {
        if (!content.contains(event.target as Node) && !control?.contains(event.target as Node)) close();
    }, { capture: true, signal: events.signal });
    control?.addEventListener('click', event => { event.preventDefault(); event.stopImmediatePropagation(); close(); }, { capture: true, signal: events.signal });
    content.addEventListener('toggle', event => { if (event.newState === 'closed') close(); }, { signal: events.signal });
    window.addEventListener('resize', close, { signal: events.signal });
    document.addEventListener('keydown', event => { if (event.key === 'Escape' && popovers.at(-1)?.content === content) { event.preventDefault(); close(); } }, { signal: events.signal });
    const popup = { content, close };
    popovers.push(popup);
    content.onkeydown = event => {
        if ((event.target as HTMLElement).closest('.popover-menu') !== content) return;
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); return; }
        if (content.getAttribute('role') !== 'menu') return;
        if (!["ArrowDown", 'ArrowUp', "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        const items = [...content.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')].filter(item => item.checkVisibility() && item.closest('.popover-menu') === content);
        const index = items.indexOf(document.activeElement as HTMLButtonElement);
        const previous = index <= 0 ? items.length - 1 : index - 1;
        items[event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : event.key === 'ArrowUp' ? previous : (index + 1) % items.length]?.focus();
    };
    if (focusMenu) {
        content.tabIndex = -1;
        content.focus({ preventScroll: true });
    } else content.querySelector<HTMLElement>('input:not(:disabled), select:not(:disabled), button:not(:disabled)')?.focus();
    return { close, reposition };
}
export function ask(title: string, label: string, initial = '', reset?: string): Promise<string | null> {
    return new Promise(resolve => {
        const form = el('form', 'form');
        form.method = 'dialog';
        const input = el('input');
        input.value = initial;
        input.required = true;
        input.maxLength = 4096;
        input.autofocus = true;
        const field = el('label', 'field', label);
        field.append(input);
        const actions = el('div', 'actions');
        const cancel = button(t("common.cancel"), undefined, () => dialog.close());
        const ok = button(t("common.continue"));
        ok.type = 'submit';
        ok.classList.add('primary');
        if (reset !== undefined) actions.append(button(t("common.reset"), undefined, () => { resolve(reset); dialog.close(); }));
        actions.append(cancel, ok);
        form.append(field);
        const { dialog, setFooter } = modal(title, form);
        setFooter(actions);
        form.onsubmit = e => { e.preventDefault(); resolve(input.value); dialog.close(); };
        dialog.addEventListener('close', () => resolve(null), { once: true });
        input.focus();
        input.select();
    });
}
export function confirmAction(title: string, message: string, action = t("common.continue"), signal?: AbortSignal): Promise<boolean> {
    return new Promise(resolve => {
        const content = el('div', 'form');
        content.append(el('p', 'muted confirmation-message', message));
        const actions = el('div', 'actions');
        const { dialog, setFooter } = modal(title, content);
        actions.append(button(t("common.cancel"), undefined, () => dialog.close()), button(action, undefined, () => { resolve(true); dialog.close(); }, 'primary'));
        setFooter(actions);
        actions.querySelector<HTMLButtonElement>('.primary')!.focus();
        dialog.addEventListener('close', () => resolve(false), { once: true });
        signal?.addEventListener('abort', () => dialog.close(), { once: true });
    });
}
export { size } from './monitor-values';
