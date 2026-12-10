import type { Terminal } from '@xterm/xterm';
import { clearFileCut, copyClipboardText } from '../file-clipboard';
import { t } from '../i18n';
import { api, button, el, notificationHost } from '../ui';

const maxBytes = 256 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function installTerminalClipboard(term: Terminal, owner: HTMLElement, live: () => boolean, signal: AbortSignal) {
    const screen = term.element!;
    let interacted = false, version = 0;
    let fallback: HTMLElement | undefined, closeDialog: (() => void) | undefined;
    let reading: AbortController | undefined;
    const visible = () => live() && document.hasFocus() && !document.hidden && screen.getClientRects().length > 0;
    const focused = () => visible() && screen.contains(document.activeElement);
    const clear = () => {
        version++; interacted = false;
        reading?.abort();
        fallback?.remove(); fallback = undefined;
        closeDialog?.(); closeDialog = undefined;
    };
    for (const type of ['keydown', 'pointerdown', 'pointerup']) screen.addEventListener(type, event => {
        if (event.isTrusted && live()) interacted = true;
    }, { capture: true, signal });
    screen.addEventListener('focusout', event => {
        if (!(event.relatedTarget instanceof Node) ||
            !screen.contains(event.relatedTarget) && !fallback?.contains(event.relatedTarget)) clear();
    }, { signal });
    window.addEventListener('blur', clear, { signal });
    document.addEventListener('visibilitychange', () => { if (document.hidden) clear(); }, { signal });

    const offer = (text: string) => {
        const label = t("display.clipboard.copyToDevice");
        const toast = el('div', 'toast'); toast.setAttribute('role', 'status');
        const copy = button(label, 'Copy', () => {
            if (!visible()) { clear(); return; }
            closeDialog?.();
            closeDialog = copyClipboardText(text, () => { toast.remove(); fallback = undefined; term.focus(); });
        });
        copy.append(el('span', '', label));
        toast.append(copy, button(t("display.clipboard.dismiss"), 'X', () => { clear(); term.focus(); }));
        fallback = toast;
        notificationHost('notifications', owner).append(toast);
    };
    const write = async (text: string, current: number) => {
        try {
            if (navigator.clipboard?.writeText) {
                await navigator.clipboard.writeText(text);
                clearFileCut();
                return;
            }
        } catch { /* The browser may require a new gesture. */ }
        if (version === current && focused()) offer(text);
    };
    const copy = (text: string, current: number) => {
        fallback?.remove(); fallback = undefined;
        queueMicrotask(() => { if (current === version && focused()) void write(text, current); });
    };
    const handler = term.parser.registerOscHandler(52, data => {
        if (!interacted || !focused()) return true;
        const separator = data.indexOf(';');
        if (separator !== 0 && (separator !== 1 || data[0] !== 'c')) return true;
        const encoded = data.slice(separator + 1);
        if (!encoded || encoded.length > Math.ceil(maxBytes / 3) * 4 || /[^A-Za-z0-9+/=]/.test(encoded)) return true;
        try {
            const bytes = atob(encoded);
            if (bytes.length > maxBytes) return true;
            const text = utf8.decode(Uint8Array.from(bytes, char => char.charCodeAt(0)));
            reading?.abort();
            copy(text, ++version);
        } catch { /* Ignore malformed clipboard data. */ }
        return true;
    });
    signal.addEventListener('abort', () => { handler.dispose(); clear(); }, { once: true });
    return {
        clear,
        nativeCopy(terminal: string, revision: number) {
            if (!interacted || !focused()) return;
            reading?.abort();
            const request = reading = new AbortController(), current = ++version;
            // A newer selection or a lost X11 owner can invalidate the version before the read.
            void api<{ text?: string }>(`/terminals/${terminal}/display/clipboard?version=${revision}&text=1`, 'GET', undefined, request.signal).then(data => {
                if (current === version && focused() && data.text) copy(data.text, current);
            }).catch(() => {});
        }
    };
}
