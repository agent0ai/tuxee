import { t, errorText } from './i18n';
import { api, button, el, notificationHost, requestHeaders, size } from './ui';
import { id as newID, join } from './model';
import type { DraggedFile } from './file-drag';
type Transfer = {
    node: HTMLElement;
    name: string;
    progress: HTMLProgressElement;
    label: HTMLElement;
    cancel: HTMLButtonElement;
    abort: () => void;
};
const transfers = new Map<string, Transfer>();
function create(id: string, name: string, abort: () => void, owner?: HTMLElement): Transfer {
    const node = el('div', 'transfer');
    const label = el('span', 'transfer-label', name), track = el('span', 'transfer-progress'), progress = el('progress');
    label.id = `transfer-${id}`;
    progress.max = 100;
    progress.setAttribute('aria-labelledby', label.id);
    const cancel = button(t("transfers.cancelTransfer"), 'X', abort);
    track.append(progress);
    node.append(label, track, cancel);
    notificationHost('transfers', owner).append(node);
    const value = { node, name, progress, label, cancel, abort };
    transfers.set(id, value);
    return value;
}
function finish(id: string, error?: string) { const value = transfers.get(id); if (!value)
    return; value.cancel.disabled = true; if (!error) value.progress.value = 100; value.label.textContent += error ? ` · ${error}` : t("transfers.done"); value.node.classList.toggle('failed', !!error); transfers.delete(id); setTimeout(() => value.node.remove(), error ? 12000 : 3000); }
export function cancelTransfers() { for (const value of transfers.values())
    value.abort(); }
export async function operation(name: string, total: number, work: (signal: AbortSignal, progress: (done: number) => void) => Promise<void>, owner?: HTMLElement, showCompletion = true) {
    const id = newID(), controller = new AbortController();
    const view = create(id, name, () => controller.abort(), owner);
    try {
        await work(controller.signal, done => { view.progress.value = done / total * 100; view.label.textContent = `${name} · ${done}/${total}`; });
        finish(id);
        if (!showCompletion) view.node.remove();
    } catch (error) { finish(id, controller.signal.aborted ? t("common.cancelled") : error instanceof Error ? errorText(error) : t("common.failed")); throw error; }
}
export async function upload(path: string, file: File, signal: AbortSignal, unique = false, progress?: (loaded: number) => void): Promise<string> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest(), abort = () => xhr.abort();
        xhr.open('POST', `api/upload?path=${encodeURIComponent(path)}&unique=${unique}`);
        for (const [name, value] of Object.entries(requestHeaders())) xhr.setRequestHeader(name, value);
        xhr.setRequestHeader('X-Tuxee-Size', String(file.size));
        xhr.upload.onprogress = event => { if (event.lengthComputable) progress?.(Math.min(event.loaded, file.size)); };
        xhr.onload = () => {
            try {
                const result = JSON.parse(xhr.responseText);
                if (xhr.status < 200 || xhr.status >= 300) throw new Error(errorText(result));
                resolve(result.path);
            } catch (error) { reject(error); }
        };
        xhr.onerror = () => reject(new Error(t("transfers.uploadConnectionFailed")));
        xhr.onabort = () => reject(new Error(t("transfers.uploadCancelled")));
        xhr.onloadend = () => signal.removeEventListener('abort', abort);
        signal.addEventListener('abort', abort, { once: true });
        xhr.send(file);
    });
}
export type UploadSource = File | FileSystemEntry | FileSystemDirectoryHandle;
type UploadItem = { name: string; file?: File; children?: UploadItem[] };
type UploadJob = { parent: string; item: UploadItem; root?: number };
let uploadConcurrency = 4;
export function setUploadConcurrency(value = 4) { uploadConcurrency = value; }
export async function uploadBatch(destination: string, sources: UploadSource[], owner: HTMLElement, lifetime: AbortSignal, ensureDirectory = false): Promise<DraggedFile[]> {
    if (!sources.length) return [];
    lifetime.throwIfAborted();
    const concurrency = uploadConcurrency;
    const id = newID(), controller = new AbortController(), abort = () => controller.abort();
    const signal = controller.signal, view = create(id, t("transfers.reading"), abort, owner);
    const directories = new Set<string>();
    const queue: UploadJob[] = [], active = new Map<UploadJob, Promise<UploadJob>>();
    lifetime.addEventListener('abort', abort, { once: true });
    let total = 0, bytes = 0, completed = 0, sent = 0;
    const update = () => {
        view.label.textContent = t("transfers.uploadProgress", { completed, total, sent: size(sent), size: size(bytes) });
        view.progress.value = bytes ? sent / bytes * 100 : total ? completed / total * 100 : 0;
    };
    function validateName(name: string) {
        if (!name || name === '.' || name === '..' || /[/\0]/.test(name)) throw new Error(t("transfers.invalidUploadName"));
    }
    async function collect(source: UploadSource): Promise<UploadItem> {
        signal.throwIfAborted();
        validateName(source.name);
        if ('kind' in source && source.kind === 'directory') {
            const children: UploadItem[] = [];
            for await (const entry of source.values()) {
                signal.throwIfAborted();
                children.push(await collect(entry.kind === 'file' ? await entry.getFile() : entry));
            }
            return { name: source.name, children };
        }
        if (!(source instanceof File) && source.isDirectory) {
            const children: UploadItem[] = [], reader = (source as FileSystemDirectoryEntry).createReader();
            while (true) {
                signal.throwIfAborted();
                const entries = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
                if (!entries.length) break;
                for (const entry of entries) children.push(await collect(entry));
            }
            return { name: source.name, children };
        }
        const file = source instanceof File ? source : await new Promise<File>((resolve, reject) => (source as FileSystemFileEntry).file(resolve, reject));
        signal.throwIfAborted();
        total++; bytes += file.size;
        return { name: file.name, file };
    }
    async function send(parent: string, item: UploadItem): Promise<DraggedFile> {
        signal.throwIfAborted();
        // Stored names stay free of control characters; the worker applies the same rule.
        let path = join(parent, item.name.replace(/[\x00-\x1f\x7f-\x9f]/g, '_'));
        if (item.children) {
            ({ path } = await api<{ path: string }>('/files', 'POST', { operation: 'mkdir', path, unique: true }, signal));
            directories.add(path.slice(0, path.lastIndexOf('/')) || '/');
            for (const child of item.children) queue.push({ parent: path, item: child });
        } else {
            let loaded = 0;
            path = await upload(path, item.file!, signal, true, value => { sent += value - loaded; loaded = value; update(); });
            directories.add(path.slice(0, path.lastIndexOf('/')) || '/');
            sent += item.file!.size - loaded; completed++; update();
        }
        return { path, name: path.slice(path.lastIndexOf('/') + 1), directory: !!item.children };
    }
    try {
        const items: UploadItem[] = [];
        // webkitdirectory exposes files with root-relative paths, not directory entries.
        const folders = new Map<string, UploadItem[]>();
        for (const source of sources) {
            let parent = items, path = '';
            if (source instanceof File && source.webkitRelativePath) {
                for (const name of source.webkitRelativePath.split('/').slice(0, -1)) {
                    validateName(name);
                    path += '/' + name;
                    let children = folders.get(path);
                    if (!children) {
                        children = []; folders.set(path, children); parent.push({ name, children });
                    }
                    parent = children;
                }
            }
            parent.push(await collect(source));
        }
        signal.throwIfAborted(); update();
        if (ensureDirectory) await api('/files', 'POST', { operation: 'mkdir', path: destination, parents: true }, signal);
        const uploaded: DraggedFile[] = [];
        items.forEach((item, root) => queue.push({ parent: destination, item, root }));
        while (queue.length || active.size) {
            signal.throwIfAborted();
            while (queue.length && active.size < concurrency) {
                const job = queue.shift()!;
                active.set(job, send(job.parent, job.item).then(result => {
                    if (job.root !== undefined) uploaded[job.root] = result;
                    return job;
                }));
            }
            active.delete(await Promise.race(active.values()));
        }
        finish(id);
        return uploaded;
    } catch (error) {
        const message = signal.aborted ? t("common.cancelled") : error instanceof Error ? errorText(error) : t("transfers.uploadFailed");
        abort();
        await Promise.allSettled(active.values());
        finish(id, message);
        throw error;
    } finally {
        lifetime.removeEventListener('abort', abort);
        if (directories.size) window.dispatchEvent(new CustomEvent('tuxee-files-uploaded', { detail: directories }));
    }
}
let workerReady: Promise<boolean> | undefined;
export function prepareDownloads() {
    return workerReady ??= (async () => {
        if (!('serviceWorker' in navigator) || !isSecureContext)
            return false;
        try {
            await navigator.serviceWorker.register('sw.js');
            await navigator.serviceWorker.ready;
            if (!navigator.serviceWorker.controller)
                await new Promise<void>(resolve => { const timeout = setTimeout(resolve, 3000); navigator.serviceWorker.addEventListener('controllerchange', () => { clearTimeout(timeout); resolve(); }, { once: true }); });
            navigator.serviceWorker.addEventListener('message', event => {
                const { id, loaded, total, done, text, error } = event.data || {};
                const value = transfers.get(id);
                if (!value)
                    return;
                if (total) {
                    value.progress.value = loaded / total * 100;
                    value.label.textContent = `${value.name} · ${size(loaded)} / ${size(total)}`;
                }
                if (done || text || error)
                    finish(id, text || error ? errorText(event.data) : undefined);
            });
            return !!navigator.serviceWorker.controller;
        }
        catch {
            return false;
        }
    })();
}
export async function download(path: string, name: string, owner?: HTMLElement) {
    const supported = await prepareDownloads(), id = newID();
    if (supported) {
        await new Promise<void>((resolve, reject) => {
            const channel = new MessageChannel(), timer = setTimeout(() => { channel.port1.close(); reject(new Error(t("transfers.downloadWorkerDidNotRespond"))); }, 3000);
            channel.port1.onmessage = event => { clearTimeout(timer); channel.port1.close(); (event.data.text || event.data.error) ? reject(new Error(errorText(event.data))) : resolve(); };
            navigator.serviceWorker.controller!.postMessage({ start: id }, [channel.port2]);
        });
        create(id, t("transfers.downloading", { name }), () => navigator.serviceWorker.controller?.postMessage({ cancel: id }), owner);
    }
    const link = el('a');
    link.href = `api/download?path=${encodeURIComponent(path)}&transfer=${id}`;
    // Content-Disposition starts the download; the download attribute bypasses service workers in Chromium.
    document.body.append(link);
    link.click();
    link.remove();
}
export async function downloadArchive(path: string, paths: string[], owner?: HTMLElement) {
    const id = newID(), controller = new AbortController();
    const view = create(id, t("transfers.zipStarting"), () => controller.abort(), owner);
    view.node.classList.add('archive-transfer');
    let token = '', frame: HTMLIFrameElement | undefined;
    try {
        const prepared = await api<{ token: string; name: string }>('/download-archive', 'POST', { path, paths }, controller.signal);
        token = prepared.token;
        controller.signal.throwIfAborted();
        frame = el('iframe'); frame.hidden = true;
        frame.src = `api/download?archive=${encodeURIComponent(token)}`;
        document.body.append(frame);
        while (!controller.signal.aborted) {
            const status = await api<{ size: number; done: boolean; error?: string }>(`/download-archive?token=${encodeURIComponent(token)}`, 'GET', undefined, controller.signal);
            view.label.textContent = t("transfers.zipping", { name: prepared.name, size: size(status.size) });
            if (status.error) throw new Error(errorText(status));
            if (status.done) { finish(id); return; }
            await new Promise<void>(resolve => setTimeout(resolve, 400));
        }
        controller.signal.throwIfAborted();
    } catch (error) {
        finish(id, controller.signal.aborted ? t("common.cancelled") : error instanceof Error ? errorText(error) : t("transfers.downloadFailed"));
    } finally {
        frame?.remove();
        if (token) await api(`/download-archive?token=${encodeURIComponent(token)}`, 'DELETE').catch(() => {});
    }
}
