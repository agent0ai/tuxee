import tide from './wallpapers/tide.svg';
import facets from './wallpapers/facets.svg';
import prism from './wallpapers/prism.svg';
import leaves from './wallpapers/leaves.svg';
import arcs from './wallpapers/arcs.svg';
import shards from './wallpapers/shards.svg';
import dusk from './wallpapers/dusk.svg';
import pinwheel from './wallpapers/pinwheel.svg';
import { t, errorText } from './i18n';
import { api, button, el, icon, requestHeaders } from './ui';

// Built-in wallpapers are hashed assets, requested only when shown.
const builtins = [
    { id: 'facets', url: facets, label: 'wallpaper.facets' },
    { id: 'tide', url: tide, label: 'wallpaper.tide' },
    { id: 'pinwheel', url: pinwheel, label: 'wallpaper.pinwheel' },
    { id: 'prism', url: prism, label: 'wallpaper.prism' },
    { id: 'arcs', url: arcs, label: 'wallpaper.arcs' },
    { id: 'leaves', url: leaves, label: 'wallpaper.leaves' },
    { id: 'shards', url: shards, label: 'wallpaper.shards' },
    { id: 'dusk', url: dusk, label: 'wallpaper.dusk' },
] as const;
type Listing = { path: string; wallpapers: { name: string; size: number; modified: string }[] };
const uploadTypes = 'image/png,image/jpeg,image/webp,image/gif,image/avif,image/bmp,image/svg+xml,.svg';
const uploadFormats = 'PNG, JPEG, WebP, GIF, AVIF, BMP, SVG';
const defaultWallpaper = 'builtin:facets';

export function wallpaperURL(value = defaultWallpaper): string | undefined {
    if (value.startsWith('builtin:')) return builtins.find(item => item.id === value.slice(8))?.url;
    if (value.startsWith('file:')) return `api/wallpapers/file?name=${encodeURIComponent(value.slice(5))}`;
}

// Fast mode hides both through CSS, so turning it off restores them without a reload.
export function applyVisuals(wallpaper: string | undefined, transparency = 0) {
    const root = document.documentElement, url = wallpaperURL(wallpaper);
    if (url) root.style.setProperty('--wallpaper', `url("${url}")`);
    else root.style.removeProperty('--wallpaper');
    root.toggleAttribute('data-wallpaper', !!url);
    const glass = Math.min(100, Math.max(0, transparency)) / 100;
    root.style.setProperty('--glass', String(glass));
    root.style.setProperty('--glass-sqrt', String(Math.sqrt(glass)));
    root.toggleAttribute('data-glass', transparency > 0);
}

/** Settings' wallpaper picker and UI transparency slider; changes preview live and `values` reads the draft. */
export function wallpaperSettings(saved: { wallpaper?: string; transparency: number }, openFolder: (path: string) => unknown) {
    let wallpaper = saved.wallpaper, folder = '';
    const field = el('fieldset', 'field wallpaper-field');
    field.append(el('legend', 'settings-label', t('settings.wallpaper')));
    const picker = el('div', 'wallpaper-picker');
    picker.setAttribute('role', 'radiogroup'); picker.setAttribute('aria-label', t('settings.wallpaper'));
    const preview = () => applyVisuals(wallpaper, Number(transparency.value));
    const option = (value: string, label: string, url?: string) => {
        const choice = el('label', 'wallpaper-option'), input = el('input'), swatch = el('span', 'wallpaper-swatch');
        input.type = 'radio'; input.name = 'wallpaper'; input.value = value; input.checked = value === (wallpaper ?? defaultWallpaper);
        input.setAttribute('aria-label', label); choice.title = label;
        if (url) swatch.style.backgroundImage = `url("${url}")`;
        else swatch.append(icon('Ban'));
        input.onchange = () => { wallpaper = value; preview(); };
        choice.append(input, swatch);
        return choice;
    };
    const fileInput = el('input'); fileInput.type = 'file'; fileInput.accept = uploadTypes; fileInput.hidden = true;
    const add = button(t('settings.uploadWallpaper'), 'Plus', () => fileInput.click(), 'wallpaper-option wallpaper-upload');
    const error = el('p', 'wallpaper-error'); error.setAttribute('role', 'alert'); error.hidden = true;
    const fail = (reason: unknown) => { error.textContent = reason instanceof Error ? errorText(reason) : String(reason); error.hidden = false; };
    const render = (listing?: Listing) => {
        picker.replaceChildren(option('', t('settings.noWallpaper')),
            ...builtins.map(item => option(`builtin:${item.id}`, t(item.label), item.url)),
            ...(listing?.wallpapers ?? []).map(item => option(`file:${item.name}`, item.name, `${wallpaperURL(`file:${item.name}`)}&v=${encodeURIComponent(`${item.size}-${item.modified}`)}`)),
            add);
    };
    const load = async (select?: string) => {
        const listing = await api<Listing>('/wallpapers');
        folder = listing.path;
        if (select) wallpaper = select;
        render(listing);
        if (select) { preview(); picker.querySelector<HTMLInputElement>(`input[value="${CSS.escape(select)}"]`)?.focus(); }
    };
    fileInput.onchange = async () => {
        const file = fileInput.files?.[0]; fileInput.value = '';
        if (!file) return;
        error.hidden = true; add.disabled = true; add.setAttribute('aria-busy', 'true');
        try {
            // A file named like an image must also decode as one.
            const source = URL.createObjectURL(file);
            const decodes = await new Promise<boolean>(resolve => { const image = new Image(); image.onload = () => resolve(true); image.onerror = () => resolve(false); image.src = source; });
            URL.revokeObjectURL(source);
            if (!decodes) throw t('backend.files.unsupportedWallpaperType', { formats: uploadFormats });
            const response = await fetch(`api/wallpapers?name=${encodeURIComponent(file.name)}`, { method: 'POST', headers: { ...requestHeaders(), 'X-Tuxee-Size': String(file.size) }, body: file });
            const result = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(errorText(result));
            await load(`file:${result.name}`);
        } catch (reason) { fail(reason); }
        finally { add.disabled = false; add.removeAttribute('aria-busy'); }
    };
    render();
    load().catch(fail);
    const openLink = button(t('settings.openWallpapersFolder'), 'FolderOpen', async () => {
        try { if (!folder) await load(); openFolder(folder); } catch (reason) { fail(reason); }
    }, 'text-link wallpaper-folder');
    openLink.append(el('span', '', t('settings.openWallpapersFolder')));
    const transparency = el('input'); transparency.type = 'range'; transparency.name = 'uiTransparency';
    transparency.min = '0'; transparency.max = '100'; transparency.step = '1'; transparency.value = String(saved.transparency);
    const amount = el('output', 'wallpaper-transparency-value', `${saved.transparency}%`);
    transparency.oninput = () => { amount.textContent = `${transparency.value}%`; preview(); };
    const transparencyLabel = el('label', 'wallpaper-transparency');
    transparencyLabel.append(el('span', 'settings-label', t('settings.uiTransparency')), transparency, amount);
    const fastNote = el('p', 'muted wallpaper-fast-note', t('settings.fastModeDisablesWallpaper'));
    field.append(picker, fileInput, error, openLink, transparencyLabel, fastNote);
    return { field, values: () => ({ wallpaper, transparency: Number(transparency.value) }) };
}
