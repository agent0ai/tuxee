import { GridStack } from 'gridstack';
import '@xterm/xterm/css/xterm.css';
import 'gridstack/dist/gridstack.css';
import './style.css';
import './wallpaper.css';
import { applyVisuals, wallpaperSettings } from './wallpaper';
import emblemLogo from './tuxee-logo-emblem.webp';
import verticalLogo from './tuxee-logo-vertical.webp';
import verticalLogoLight from './tuxee-logo-vertical-light.webp';
import horizontalLogo from './tuxee-logo-horizontal.webp';
import horizontalLogoLight from './tuxee-logo-horizontal-light.webp';
import { api, APIError, ask, bindContextMenu, button, confirmAction, el, icon, modal, notify, popover, scopeNotifications, setCSRF } from './ui';
import { visiblePanels, canAddPanel, MAX_PANELS, restorePanel, id, directoryPath, addCompact, gridDrop, dropLayout, sharedDividers, resizeDividers, type Divider, newPanel, newWorkspace, cloneWorkspace, folderWorkspaceName, orientWorkspace, split, validGrid, type Kind, type Panel, type Settings, type User, type View, type Workspace, type TerminalInfo, screenSnap, cycleLayout, expandPanel, expandAfterClose, type Rect } from './model';
import { overflowTabs, overflowTabDrop } from './overflow';
import { FileView } from './files';
import { clearFileCut } from './file-clipboard';
import { TerminalView, terminateTerminal, TERMINAL_FONT, archiveText } from './term';
import { terminalTheme } from './terminal/state';
import { cancelTransfers, prepareDownloads, setUploadConcurrency } from './transfers';
import { Monitoring } from './monitor';
import { audio, audioControl, toggleMute, adjustVolume } from './audio';
import { reducedMotion, visualsControl } from './visuals';
import { installShortcuts, openShortcuts } from './shortcuts';
import type { CommandShortcut } from './model';
import { BackendConnection } from './connection';
import { Updates } from './updates';
import { connectEvents } from './events';
import { Inbox } from './notifications';
import { openHowTo } from './how-to';
import { openSecurity } from './security';
import { publicAddress } from './public-address';
import { setFaviconColor } from './favicon';
import { formatDateTime, locale, t, errorText, translations, setTranslations, type Translations } from './i18n';
import { preventFileNavigation } from './file-drag';
preventFileNavigation();
const root = document.querySelector<HTMLElement>('#app')!;
const boot = root.querySelector<HTMLElement>('.boot');
if (boot) {
    const image = new Image();
    image.src = verticalLogo;
    void image.decode().then(() => boot.classList.add('ready')).catch(() => {});
}
const hostname = document.querySelector<HTMLMetaElement>('meta[name="tuxee-hostname"]')!.content;
let user: User, settings: Settings, twoFactor: boolean | undefined;
let loggedIn = false, loggingOut = false, resetEpoch = '', saveTimer: ReturnType<typeof setTimeout> | undefined, savePromise = Promise.resolve();
let trackActivity = false, lastActivitySent = -Infinity;
function reportActivity(event: Event) {
    if (!loggedIn || !trackActivity || !event.isTrusted) return;
    const now = performance.now();
    if (now - lastActivitySent < 1000) return;
    lastActivitySent = now;
    const request = new AbortController();
    const timeout = setTimeout(() => request.abort(), 4000);
    void api('/activity', 'POST', undefined, request.signal).catch(() => {}).finally(() => clearTimeout(timeout));
}
for (const name of ['pointerdown', 'click', 'keydown', 'beforeinput']) {
    window.addEventListener(name, reportActivity, { capture: true });
}
let monitoring: Monitoring | undefined;
let connection: BackendConnection | undefined;
let updates: Updates | undefined;
let inbox: Inbox | undefined;
let disconnectEvents: (() => void) | undefined;
let terminalSessions: TerminalInfo[] = [], terminalError = '', terminalLoaded = false;
let terminalRequest: AbortController | undefined, terminalTimer: ReturnType<typeof setTimeout> | undefined;
let terminalRefresh = Promise.resolve(true);
type Mounted = { ws: Workspace; board: HTMLElement; gridEl: HTMLElement; parked: HTMLElement; grid?: GridStack; compact: boolean; items: Map<string, { owner: Mounted; node: HTMLElement; view: View; tools: HTMLElement; title: HTMLElement }> };
let mounted: Mounted | undefined, outgoing: Mounted | undefined, slide: Animation | undefined;
const warmWorkspaces = new Map<string, Mounted>();
// Creation commands belong to one explicit launch, never to persisted panel state.
const initialFavorites = new WeakMap<Panel, CommandShortcut>();
const MAX_WARM_WORKSPACES = 8, MAX_WORKSPACES = 32;
const windowAnimations = new Map<HTMLElement, () => void>();
const resizeContent = new Map<HTMLElement, () => void>();
let track: HTMLElement, viewportRoot: HTMLElement;
let dragging = false, cancelDrag = () => {};
let chromeDisposers: (() => void)[] = [];
let workspaceTabs: HTMLElement[] = [];
const preview = el('div', 'dock-preview');
const previewFill = el('div', 'dock-preview-fill');
let previewRemoval: ReturnType<typeof setTimeout> | undefined;
type DropTarget = { layout: Panel[]; rect: Rect };
const duration = (ms: number) => reducedMotion() ? 0 : ms;
function showPreview(parent: HTMLElement, rect: Rect, edge: string, invalid: boolean) {
    clearTimeout(previewRemoval);
    const entering = !preview.isConnected || preview.parentElement !== parent || (!preview.classList.contains('visible') && getComputedStyle(preview).opacity === '0');
    if (entering) preview.style.transition = 'none';
    preview.dataset.edge = edge; preview.classList.toggle('invalid', invalid);
    const bounds = { left: `${rect.x}px`, top: `${rect.y}px`, width: `${rect.w}px`, height: `${rect.h}px` };
    Object.assign(preview.style, bounds);
    if (edge !== 'resize' && document.documentElement.hasAttribute('data-fast')) {
        Object.assign(previewFill.style, bounds);
        previewFill.classList.toggle('invalid', invalid);
        if (previewFill.parentElement !== parent) parent.append(previewFill);
    } else previewFill.remove();
    if (preview.parentElement !== parent) parent.append(preview);
    if (entering) { void preview.offsetWidth; preview.style.transition = ''; }
    preview.classList.add('visible');
}
function hidePreview() {
    previewFill.remove();
    if (!preview.isConnected || !preview.classList.contains('visible')) return;
    preview.classList.remove('visible');
    clearTimeout(previewRemoval);
    if (!duration(80)) preview.remove();
    else previewRemoval = setTimeout(() => preview.remove(), 80);
}
const current = () => settings.workspaces.find(ws => ws.id === settings.current)!;
const defaultDirectory = (ws?: Workspace) => directoryPath(ws?.defaultDirectory || settings.defaultDirectory, user.home);
const changed = (immediate = false) => { if (!loggedIn)
    return; clearTimeout(saveTimer); if (immediate)
    return save(); saveTimer = setTimeout(() => save().catch(notify), 250); };
function save() {
    clearTimeout(saveTimer);
    if (!loggedIn)
        return Promise.resolve();
    const value = structuredClone(settings);
    updateMenuWarnings();
    savePromise = savePromise.catch(() => { }).then(() => api('/settings', 'PUT', value)).then(() => { void refreshTerminals(); });
    return savePromise;
}
async function setEditorLineWrap(enabled: boolean) {
    const previous = settings.editorLineWrap;
    settings.editorLineWrap = enabled;
    try { await save(); }
    catch (error) { settings.editorLineWrap = previous; throw error; }
}
function destroyWorkspace(value?: Mounted) {
    if (!value) return;
    warmWorkspaces.delete(value.ws.id);
    value.items.forEach(item => { windowAnimations.get(item.node)?.(); item.node.getAnimations().forEach(a => a.cancel()); resizeContent.get(item.node)?.(); item.view.dispose(); });
    value.grid?.destroy(false);
    value.board.remove();
}
function finishSlide() {
    slide?.cancel(); slide = undefined;
    if (outgoing) {
        // Keep inactive DOM and terminal connections in the bounded cache.
        if (warmWorkspaces.has(outgoing.ws.id)) outgoing.board.remove();
        else destroyWorkspace(outgoing);
    }
    outgoing = undefined;
    if (mounted) mounted.board.style.left = '0';
}
function disposeViews() {
    cancelDrag(); chromeDisposers.splice(0).forEach(dispose => dispose());
    finishSlide();
    warmWorkspaces.forEach(destroyWorkspace); mounted = undefined;
}
function updateTitle() {
    document.title = loggedIn ? t("app.title", { name: settings.serverName || hostname }) : t("app.tuxee");
}
function setColorMarker(color?: string) {
    if (loggedIn && color) document.documentElement.style.setProperty('--server-marker-border', `0.25rem solid ${color}`);
    else document.documentElement.style.removeProperty('--server-marker-border');
    setFaviconColor(loggedIn ? color : undefined);
}
function showLogin() {
    document.querySelector<HTMLDialogElement>('.howto-modal')?.close();
    clearFileCut();
    audio.available(false);
    updates?.dispose(); updates = undefined;
    disconnectEvents?.(); disconnectEvents = undefined;
    inbox?.dispose(); inbox = undefined;
    monitoring?.dispose(); monitoring = undefined;
    stopTerminalPolling();
    terminalSessions = []; terminalError = ''; terminalLoaded = false;
    loggedIn = false;
    trackActivity = false;
    updateTitle();
    setColorMarker();
    applyVisuals('');
    setCSRF('');
    clearTimeout(saveTimer);
    disposeViews();
    cancelTransfers();
    setUploadConcurrency();
    root.replaceChildren();
    location.replace('./');
}
async function load(signal?: AbortSignal) {
    const value = await api<{
        user: User;
        csrf: string;
        settings: Settings;
        audio: boolean;
        i18n: Translations;
        reset?: string;
        twoFactor?: boolean;
    }>('/me', 'GET', undefined, signal);
    if (signal?.aborted) return;
    resetEpoch = value.reset ?? '';
    if (value.i18n) setTranslations(value.i18n);
    user = value.user;
    settings = value.settings;
    twoFactor = value.twoFactor;
    setUploadConcurrency(settings.uploadConcurrency);
    setCSRF(value.csrf);
    loggedIn = true;
    disconnectEvents?.();
    inbox?.dispose(); inbox = new Inbox(openAbout);
    disconnectEvents = connectEvents(new Map([['notifications.changed', () => void inbox?.refresh(true)]]));
    audio.available(value.audio);
    updateTitle();
    setColorMarker(settings.serverColor);
    applyVisuals(settings.wallpaper, settings.uiTransparency);
    monitoring?.dispose();
    monitoring = new Monitoring(settings.monitoring, async preferences => {
        const previous = settings.monitoring;
        settings.monitoring = preferences;
        try { await save(); } catch (error) { settings.monitoring = previous; throw error; }
    });
    if (!settings.workspaces.length) {
        const ws = newWorkspace(t('app.workspaceNumber', { count: 1 }), defaultDirectory());
        settings.workspaces = [ws];
        settings.current = ws.id;
        await save();
    }
    render();
    updates?.dispose(); updates = new Updates(updateMenuWarnings, async () => {
        for (const value of warmWorkspaces.values()) if (!await canLeave(value)) return false;
        await save();
        return true;
    });
    void refreshTerminals();
    prepareDownloads();
    if (!settings.howToSeen) void showHowTo().catch(notify);
}
function isCompact() { return innerWidth < 760 || innerHeight < 480; }
function mountWorkspace(ws: Workspace): Mounted {
    const value: Mounted = { ws, board: el('section', 'board'), gridEl: el('div', 'grid-stack'), parked: el('div'), compact: isCompact(), items: new Map() };
    value.board.dataset.workspace = ws.id;
    value.parked.hidden = true; value.board.append(value.gridEl, value.parked);
    value.board.oncontextmenu = event => {
        if (value.compact || dragging || event.defaultPrevented || (event.target as Element).closest('.panel')) return;
        event.preventDefault(); event.stopPropagation();
        const rect = value.gridEl.getBoundingClientRect();
        const near = { x: (event.clientX - rect.x) / rect.width * ws.columns, y: (event.clientY - rect.y) / rect.height * ws.rows };
        const disabled = ws.panels.length >= MAX_PANELS;
        tabMenu(document.activeElement as HTMLElement, t('app.workspace'), false, [
            [t('app.addTerminal'), 'SquareTerminal', () => addPanel('terminal', defaultDirectory(ws), undefined, near), disabled],
            [t('app.addFileBrowser'), 'FolderPlus', () => addPanel('files', defaultDirectory(ws), undefined, near), disabled],
        ], { x: event.clientX, y: event.clientY });
    };
    warmWorkspaces.set(ws.id, value);
    return value;
}
function render(direction = 0) {
    document.documentElement.dataset.theme = settings.theme;
    const ws = current();
    if (!root.querySelector('.workspace-viewport')) {
        root.replaceChildren();
        viewportRoot = el('main', 'workspace-viewport');
        viewportRoot.setAttribute('aria-label', t("app.workspace"));
        track = el('div', 'workspace-track');
        viewportRoot.append(track); root.append(viewportRoot);
    }
    if (!mounted || mounted.ws.id !== ws.id) {
        finishSlide();
        outgoing = mounted;
        mounted = warmWorkspaces.get(ws.id);
        if (!mounted) {
            if (warmWorkspaces.size >= MAX_WARM_WORKSPACES) {
                const oldest = warmWorkspaces.values().next().value!;
                if (outgoing === oldest) outgoing = undefined;
                destroyWorkspace(oldest);
            }
            mounted = mountWorkspace(ws);
        }
        mounted.board.inert = false;
        mounted.board.style.left = '0';
        track.append(mounted.board);
        if (outgoing && direction) mounted.board.style.left = `${direction * 100}%`;
        syncWorkspace(mounted);
        if (outgoing && direction && duration(220)) {
            outgoing.board.inert = true;
            slide = track.animate([{ transform: 'translateX(0)' }, { transform: `translateX(${-direction * 100}%)` }], { duration: duration(220), easing: 'cubic-bezier(.2,.7,.2,1)', fill: 'forwards' });
            const active = slide;
            active.finished.then(() => { if (slide === active) finishSlide(); }).catch(() => {});
        } else finishSlide();
    } else syncWorkspace(mounted);
    renderChrome();
}
function panelPositions(compact: boolean) {
    const choices = [
        ['top', t('settings.panelTop')], ['bottom', t('settings.panelBottom')],
        ['left', t('settings.panelLeft')], ['right', t('settings.panelRight')],
    ] as const;
    return compact ? choices.slice(0, 2) : choices;
}
function barActions(): (TabAction | TabSubmenu)[] {
    const compact = isCompact();
    const actions: (TabAction | TabSubmenu)[] = [
        [t('bar.addDesktop'), 'Plus', () => createWorkspace(), settings.workspaces.length >= MAX_WORKSPACES],
        [t('bar.closeAll'), 'ListX', () => closeWorkspaces()],
        { label: t('bar.position'), icon: 'LayoutPanelTop', items: panelPositions(compact).map(([edge, label]) => ({
            label, disabled: edge === root.dataset.panelPosition,
            action: async () => {
                const previous = settings.panelPosition, mobile = settings.mobilePanelPosition;
                if (!compact) settings.panelPosition = edge;
                else if (edge === 'top' || edge === 'bottom') settings.mobilePanelPosition = edge;
                try { await save(); }
                catch (error) { settings.panelPosition = previous; settings.mobilePanelPosition = mobile; throw error; }
                renderChrome();
            },
        })) },
    ];
    const monitor = monitoring;
    if (monitor) actions.push([t(monitor.displayed ? 'bar.hideMonitor' : 'bar.showMonitor'), 'Activity', () => monitor.setDisplayed(!monitor.displayed)]);
    return actions;
}
function renderChrome() {
    chromeDisposers.splice(0).forEach(dispose => dispose());
    root.querySelector('.topbar')?.remove();
    root.querySelector('.component-controls')?.remove();
    const ws = current(), compact = isCompact();
    root.classList.toggle('compact', compact);
    // Phones and small screens skip the wallpaper and glass; see wallpaper.css.
    document.documentElement.toggleAttribute('data-compact', compact);
    const preferred = settings.panelPosition || 'top';
    const position = compact ? settings.mobilePanelPosition || (preferred === 'bottom' ? 'bottom' : 'top') : preferred;
    const vertical = position === 'left' || position === 'right';
    root.dataset.panelPosition = position;
    root.classList.toggle('side-panel', vertical);
    const top = el('header', 'topbar');
    const brand = el('img', 'brand');
    const brandLogo = () => vertical ? settings.theme === 'light' ? horizontalLogoLight : horizontalLogo : emblemLogo;
    brand.src = brandLogo();
    brand.alt = t("app.tuxee");
    brand.width = vertical ? 320 : 60;
    brand.height = vertical ? 128 : 64;
    brand.draggable = false;
    let closeStart = () => {};
    const start = button(t('app.tuxeeMenu'), undefined, () => { closeStart = startMenu(start, compact); }, 'brand-button');
    chromeDisposers.push(() => closeStart());
    start.setAttribute('aria-haspopup', 'menu');
    start.replaceChildren(brand);
    top.append(start);
    const tabs = el('nav', 'workspace-tabs');
    tabs.classList.toggle('vertical-tabs', vertical);
    tabs.setAttribute('aria-label', t("app.workspaces"));
    for (const item of settings.workspaces) {
        const group = el('div', 'workspace-tab-item');
        group.dataset.workspace = item.id;
        group.classList.toggle('active', item.id === ws.id);
        const tab = button(item.name, undefined, () => switchWorkspace(item.id), 'workspace-tab');
        tab.classList.toggle('active', item.id === ws.id);
        tab.setAttribute('aria-current', String(item.id === ws.id));
        tab.setAttribute('aria-haspopup', 'menu');
        if (!compact) tab.ondblclick = () => renameWorkspace(item).catch(notify);
        chromeDisposers.push(bindContextMenu(group, position => workspaceMenu(item, tab, position), compact));
        group.append(tab);
        const menu = button(t("app.workspaceMenu"), 'ChevronDown', () => workspaceMenu(item, menu), 'workspace-menu');
        menu.setAttribute('aria-haspopup', 'menu'); group.append(menu);
        tabs.append(group);
    }
    const tabItems = [...tabs.children] as HTMLElement[];
    workspaceTabs = tabItems;
    tabs.replaceChildren();
    const workspaces = el('div', 'workspace-controls');
    const addWorkspace = button(t("app.newWorkspace"), 'Plus', createWorkspace, 'workspace-add');
    workspaces.append(tabs);
    if (!vertical) workspaces.append(addWorkspace);
    top.append(workspaces);
    const right = el('div', 'topbar-right'), additions = el('div', 'panel-additions');
    for (const [kind, label, name] of [['files', t("app.addFileBrowser"), 'FolderPlus'], ['terminal', t("app.addTerminal"), 'SquareTerminal']] as const) {
        const add = button(label, name, () => addPanel(kind), 'add-panel');
        add.disabled = ws.panels.length >= MAX_PANELS;
        add.dataset.kind = kind;
        add.onpointerdown = event => { if (!compact) beginDrag(event, kind); };
        additions.append(add);
    }
    if (!compact) {
        let collapseTimer: ReturnType<typeof setTimeout> | undefined;
        const collapseLater = () => {
            clearTimeout(collapseTimer);
            collapseTimer = setTimeout(() => arrange.classList.remove('expanded'), 2000);
        };
        const arrange = button(t("app.rearrangeWorkspace"), 'LayoutPanelTop', rearrangeWorkspace, 'layout-cycle');
        // Rearranging rebuilds this bar, so the new button reveals the layout name.
        revealLayoutLabel = () => {
            clearTimeout(collapseTimer);
            void arrange.offsetWidth;
            arrange.classList.add('expanded');
            if (!arrange.matches(':hover')) collapseLater();
        };
        arrange.title = t("app.autoLayout");
        const label = el('span', 'layout-label');
        label.setAttribute('aria-hidden', 'true'); arrange.append(label);
        arrange.onpointerenter = () => clearTimeout(collapseTimer);
        arrange.onpointerleave = collapseLater;
        chromeDisposers.push(() => clearTimeout(collapseTimer));
        additions.append(arrange);
    }
    if (!compact) right.append(additions);
    if (!compact && monitoring) {
        const monitor = el('div', 'monitor-controls');
        monitor.append(monitoring.summary(vertical)); right.append(monitor);
    }
    const visuals = visualsControl(() => settings.theme === 'light', light => {
        settings.theme = light ? 'light' : 'dark';
        document.documentElement.dataset.theme = settings.theme; brand.src = brandLogo(); changed();
    });
    right.append(visuals.control); chromeDisposers.push(visuals.dispose);
    const sound = audioControl();
    right.append(sound.control); chromeDisposers.push(sound.dispose);
    const notifications = inbox!.control(compact);
    chromeDisposers.push(notifications.dispose);
    right.append(notifications.button); top.append(right);
    const componentTabs = el('nav', 'component-tabs');
    componentTabs.classList.toggle('vertical-tabs', vertical);
    componentTabs.setAttribute('aria-label', t("app.components"));
    const componentControls = el('div', 'component-controls');
    componentControls.append(componentTabs);
    if (compact) componentControls.append(additions);
    for (const bar of [top, componentControls]) {
        chromeDisposers.push(bindContextMenu(bar, point => {
            const focused = document.activeElement;
            const anchor = focused instanceof HTMLElement && bar.contains(focused) ? focused : bar;
            tabMenu(anchor, t('app.workspaces'), false, barActions(), point);
        }));
    }
    const components: HTMLElement[] = [];
    componentControls.classList.toggle('window-bar', !compact);
    const barPanels = compact ? ws.panels : ws.panels.filter(p => ws.maximized ? p.id !== ws.maximized : p.minimized);
    componentControls.hidden = !compact && !barPanels.length;
    for (const panel of barPanels) {
        const { group, tab, menu, updateTab } = componentTab(panel, () => compact ? activatePanel(panel) : restoreWindow(panel));
        window.addEventListener('tuxee-tabs-changed', updateTab);
        chromeDisposers.push(() => window.removeEventListener('tuxee-tabs-changed', updateTab));
        tab.dataset.componentName = panel.id;
        tab.setAttribute('aria-haspopup', 'menu');
        chromeDisposers.push(bindContextMenu(group, position => compact ? componentMenu(panel, tab, position) : windowMenu(panel, tab, position), compact));
        if (!compact) tab.onpointerdown = event => beginDrag(event, panel.kind, panel);
        menu.onclick = () => compact ? componentMenu(panel, menu) : windowMenu(panel, menu);
        menu.dataset.componentMenu = panel.id;
        components.push(group);
    }
    if (vertical) {
        tabItems.find(item => item.dataset.workspace === ws.id)!.append(componentControls);
        root.prepend(top);
    } else root.prepend(top, componentControls);
    updateLayoutButton();
    chromeDisposers.push(overflowTabs(tabs, tabItems, t("app.moreWorkspaces"), compact ? undefined : items => {
        settings.workspaces = items.map(item => settings.workspaces.find(ws => ws.id === item.dataset.workspace)!);
        changed();
    }, vertical ? addWorkspace : undefined));
    chromeDisposers.push(overflowTabs(componentTabs, components, t("app.moreComponents"), compact ? undefined : items => {
        const ordered = items.map(item => ws.panels.find(p => p.id === item.querySelector<HTMLElement>('[data-component-name]')!.dataset.componentName)!);
        let index = 0; ws.panels = ws.panels.map(p => barPanels.includes(p) ? ordered[index++] : p); changed();
    }));
    mounted?.grid?.cellHeight(cellHeight(mounted));
    mounted?.items.forEach(item => item.view.resize?.());
}
function componentTab(panel: Panel, activate?: () => void) {
    const item = mounted!.items.get(panel.id)!;
    const group = el('div', 'component-tab-item'), tab = button('', undefined, activate, 'component-tab');
    const menu = button(t("app.componentMenu"), 'ChevronDown', undefined, 'component-menu');
    group.classList.toggle('active', panel.id === current().active);
    tab.classList.toggle('active', panel.id === current().active);
    menu.setAttribute('aria-haspopup', 'menu'); group.append(tab, menu);
    const updateTab = () => {
        const label = item.view.tabLabel, name = label?.title || item.title.textContent || panel.kind;
        tab.title = name; tab.setAttribute('aria-label', name);
        tab.replaceChildren(label?.icon.cloneNode(true) || icon(panel.kind === 'files' ? 'Folder' : 'SquareTerminal'), el('span', 'component-tab-title', name));
    };
    updateTab();
    return { group, tab, menu, updateTab };
}
// A lone window covering every cell renders borderless like maximized presentation without entering it.
function borderless(ws: Workspace, compact: boolean) {
    if (compact) return false;
    if (ws.maximized) return true;
    const shown = visiblePanels(ws);
    return shown.length === 1 && shown[0].x === 0 && shown[0].y === 0 && shown[0].w === ws.columns && shown[0].h === ws.rows;
}
function flightFrame(value: Mounted) {
    const flight = el('div', 'grid-stack component-flight');
    flight.classList.toggle('borderless-flight', value.board.classList.contains('borderless-board'));
    return flight;
}
function cellHeight(value: Mounted) { return Math.max(140, value.gridEl.clientHeight / value.ws.rows); }
function syncWorkspace(value: Mounted, previousRects?: Map<string, DOMRect>) {
    const { ws, board, gridEl, items } = value;
    items.forEach(item => windowAnimations.get(item.node)?.());
    const before = previousRects || new Map([...items].map(([id, item]) => [id, item.node.getBoundingClientRect()]));
    const compact = isCompact();
    const rotated = orientWorkspace(ws);
    if (rotated) changed();
    if (compact !== value.compact || rotated) { value.grid?.destroy(false); value.grid = undefined; value.compact = compact; }
    board.classList.toggle('compact-board', compact);
    board.classList.toggle('borderless-board', borderless(ws, compact));
    if (!compact && ws.maximized) ws.active = ws.maximized;
    else if (!compact && ws.panels.find(p => p.id === ws.active)?.minimized) ws.active = visiblePanels(ws)[0]?.id || '';
    if (!ws.panels.some(p => p.id === ws.active)) ws.active = (compact ? ws.panels : visiblePanels(ws))[0]?.id || '';
    for (const [id, item] of items) if (!ws.panels.some(p => p.id === id)) {
        value.grid?.removeWidget(item.node, false, false); item.view.dispose(); item.node.remove(); items.delete(id);
    }
    for (const panel of ws.panels) {
        let item = items.get(panel.id);
        if (!item) {
            const node = el('section', 'grid-stack-item'); node.dataset.panel = panel.id;
            const content = el('div', 'grid-stack-item-content panel'), head = el('header', 'panel-header');
            const title = el('span', 'panel-title', panel.kind === 'files' ? t("common.files") : t("common.terminal"));
            const tools = el('div', 'panel-tools');
            const maximize = button(t("app.maximizeWindow"), 'Square', () => toggleMaximize(panel), 'window-maximize');
            const minimize = button(t("app.minimizeWindow"), 'Minus', () => minimizeWindow(panel), 'window-minimize');
            tools.append(minimize, maximize, button(t("app.closePanel"), 'X', () => closePanel(panel)));
            head.append(icon(panel.kind === 'files' ? 'Folder' : 'SquareTerminal'), title, tools);
            head.ondblclick = event => { if (!item!.owner.ws.maximized && !(event.target as Element).closest('button:not(.terminal-tab)')) { const owner = item!.owner, ws = owner.ws, before = ws.panels.map(p => ({ ...p })); Object.assign(panel, expandPanel(ws, panel)); layoutChanged(ws, before); syncWorkspace(owner); } };
            head.onpointerdown = event => {
                if (!item!.owner.compact && !(event.target as Element).closest('button:not(.terminal-tab)')) beginDrag(event, panel.kind, panel);
            };
            bindContextMenu(head, position => componentMenu(panel, head, position, true));
            scopeNotifications(tools, content);
            tools.onpointerdown = event => event.stopPropagation();
            const body = el('div', 'panel-body');
            content.append(head, body); node.append(content); gridEl.append(node);
            for (const edge of ['e', 's', 'w', 'se', 'sw']) {
                const grip = el('div', `panel-resize panel-resize-${edge}`);
                grip.onpointerdown = event => beginPanelResize(item!.owner, panel, edge, event);
                node.append(grip);
            }
            const hooks = { user, changed, editorLineWrap: () => settings.editorLineWrap !== false, setEditorLineWrap, defaultDirectory: () => defaultDirectory(item?.owner.ws || ws), workspaceDefault: (path: string) => setWorkspaceDirectory(item?.owner.ws || ws, path), createWorkspaceFromFolder: (path: string) => createWorkspace({ directory: path }), close: () => closePanel(panel), openTerminal: (path: string) => addPanel('terminal', path), openFileBrowser: (path: string, line?: number, column?: number) => openFileBrowser(item!.owner, path, line, column), title: (name: string) => { title.textContent = name; window.dispatchEvent(new Event('tuxee-tabs-changed')); } };
            const favorite = initialFavorites.get(panel); initialFavorites.delete(panel);
            const view = panel.kind === 'files' ? new FileView(body, panel, hooks, favorite?.path && directoryPath(favorite.path, user.home)) : new TerminalView(body, panel, hooks, settings.terminalFontSize, settings.terminalFontFamily || TERMINAL_FONT.family, favorite?.command);
            item = { owner: value, node, view, tools, title }; items.set(panel.id, item);
        }
        const shown = compact ? panel.id === ws.active : ws.maximized ? panel.id === ws.maximized : !panel.minimized;
        if (!shown) {
            if (value.grid?.engine.nodes.some(n => n.el === item!.node)) value.grid.removeWidget(item.node, false, false);
            value.parked.append(item.node);
        } else if (item.node.parentElement !== gridEl) gridEl.append(item.node);
        item.node.hidden = !shown;
        const maximize = item.tools.querySelector<HTMLButtonElement>('.window-maximize')!;
        maximize.classList.toggle('active', !!ws.maximized); maximize.setAttribute('aria-pressed', String(!!ws.maximized));
        maximize.title = ws.maximized ? t("app.unmaximizeWindow") : t("app.maximizeWindow"); maximize.setAttribute('aria-label', maximize.title);
        item.tools.querySelector<HTMLButtonElement>('.window-minimize')!.hidden = !!ws.maximized;
        const geometry = !compact && ws.maximized ? { x: 0, y: 0, w: ws.columns, h: ws.rows } : panel;
        for (const key of ['x', 'y', 'w', 'h'] as const) item.node.setAttribute(`gs-${key}`, String(geometry[key]));
        item.node.setAttribute('gs-id', panel.id);
    }
    if (!compact) {
        const panels = ws.maximized ? ws.panels.filter(p => p.id === ws.maximized).map(p => ({ ...p, x: 0, y: 0, w: ws.columns, h: ws.rows })) : visiblePanels(ws);
        if (!value.grid) {
            value.grid = GridStack.init({ rtl: false, column: ws.columns, maxRow: ws.rows, cellHeight: cellHeight(value), margin: 4, float: true, disableDrag: true, disableResize: true, animate: false }, gridEl);
        } else {
            value.grid.load(panels.map(panel => ({ ...panel, minW: 1, minH: 1, noMove: true })), false);
            for (const panel of panels) {
                const node = items.get(panel.id)!.node;
                if (!value.grid.engine.nodes.some(n => n.el === node)) value.grid.makeWidget(node, { ...panel, minW: 1, minH: 1, noMove: true });
            }
        }
        value.grid.cellHeight(cellHeight(value));
    }
    renderVacancies(value);
    renderDividers(value);
    for (const [id, item] of items) {
        const previous = before.get(id), next = item.node.getBoundingClientRect();
        if (!compact && !item.node.dataset.closing && previous?.width && previous.height && next.width && next.height && (previous.x !== next.x || previous.y !== next.y || previous.width !== next.width || previous.height !== next.height))
            animateGeometry(item.node, previous, next);
        item.view.resize?.();
    }
}
function beginPanelResize(value: Mounted, panel: Panel, edge: string, event: PointerEvent) {
    if (event.button !== 0 || dragging || value.compact) return;
    event.preventDefault(); event.stopPropagation(); cancelDrag(); finishSlide();
    const { ws, gridEl, items } = value, trigger = event.currentTarget as HTMLElement;
    const node = items.get(panel.id)!.node, snapshot = { ...ws, panels: ws.panels.map(p => ({ ...p })) };
    const saved = snapshot.panels.find(p => p.id === panel.id)!;
    const origin = ws.maximized ? { ...saved, x: 0, y: 0, w: ws.columns, h: ws.rows, minimized: false } : saved;
    const cellW = gridEl.clientWidth / ws.columns, cellH = cellHeight(value);
    const events = new AbortController(), cursor = document.body.style.cursor;
    let active = false, plan: Panel[] | undefined;
    trigger.setPointerCapture(event.pointerId);
    function finish(cancelled = false) {
        events.abort(); cancelDrag = () => {};
        if (trigger.hasPointerCapture(event.pointerId)) trigger.releasePointerCapture(event.pointerId);
        if (!active) return;
        const released = new Map([...items].map(([id, item]) => [id, item.node.getBoundingClientRect()]));
        dragging = false; hidePreview(); value.board.classList.remove('resizing-panel');
        node.classList.remove('panel-dragging'); document.body.style.cursor = cursor;
        if (!cancelled && plan) {
            delete ws.maximized;
            for (const next of plan) Object.assign(ws.panels.find(p => p.id === next.id)!, next);
            layoutChanged(ws, snapshot.panels);
        }
        for (const property of ['left', 'top', 'width', 'height']) node.style.removeProperty(property);
        syncWorkspace(value, released);
        if (!node.getAnimations().length) resizeContent.get(node)?.();
        if (!cancelled && plan) renderChrome();
    }
    cancelDrag = () => finish(true);
    trigger.addEventListener('pointermove', move => {
        const dx = (move.clientX - event.clientX) / cellW, dy = (move.clientY - event.clientY) / cellH;
        if (!active && Math.hypot(move.clientX - event.clientX, move.clientY - event.clientY) < 3) return;
        if (!active) {
            items.forEach(item => { item.node.getAnimations().forEach(animation => animation.cancel()); resizeContent.get(item.node)?.(); });
            active = dragging = true; value.board.classList.add('resizing-panel'); node.classList.add('panel-dragging');
            holdPanelContent(node);
            document.body.style.cursor = getComputedStyle(trigger).cursor;
        }
        const x = edge.includes('w') ? Math.max(0, Math.min(origin.x + origin.w - 1, origin.x + dx)) : origin.x;
        const right = edge.includes('e') ? Math.max(origin.x + 1, Math.min(ws.columns, origin.x + origin.w + dx)) : origin.x + origin.w;
        const bottom = edge.includes('s') ? Math.max(origin.y + 1, Math.min(ws.rows, origin.y + origin.h + dy)) : origin.y + origin.h;
        const rect = { x: Math.round(x), y: origin.y, w: Math.round(right) - Math.round(x), h: Math.round(bottom) - origin.y };
        plan = dropLayout(snapshot, origin, rect, true);
        Object.assign(node.style, { left: `${x * cellW}px`, top: `${origin.y * cellH}px`, width: `${(right - x) * cellW}px`, height: `${(bottom - origin.y) * cellH}px` });
        showPreview(gridEl, { x: rect.x * cellW, y: rect.y * cellH, w: rect.w * cellW, h: rect.h * cellH }, 'resize', !plan);
    }, { signal: events.signal });
    trigger.addEventListener('pointerup', () => finish(), { signal: events.signal });
    trigger.addEventListener('pointercancel', () => finish(true), { signal: events.signal });
    trigger.addEventListener('lostpointercapture', () => finish(true), { signal: events.signal });
    window.addEventListener('blur', () => finish(true), { signal: events.signal });
    window.addEventListener('resize', () => finish(true), { signal: events.signal });
    document.addEventListener('keydown', key => { if (key.key === 'Escape') { key.preventDefault(); key.stopPropagation(); finish(true); } }, { capture: true, signal: events.signal });
}
function renderDividers(value: Mounted) {
    const { ws, gridEl } = value;
    const focused = (document.activeElement as HTMLElement)?.dataset.divider;
    gridEl.querySelectorAll('.workspace-divider').forEach(node => node.remove());
    if (value.compact || ws.maximized) return;
    const dividers = sharedDividers(ws);
    function handle(axes: Divider[], x: number, y: number, w: number, h: number, junction = false) {
        const movable = axes.filter(d => d.min < d.max);
        if (!movable.length || (junction && movable.length < 2)) return;
        const node = el('div', 'workspace-divider');
        node.dataset.divider = axes.map(d => `${d.axis}:${d.before.join(',')}:${d.after.join(',')}`).join('/');
        node.dataset.axis = movable.length === 2 ? 'both' : movable[0].axis;
        node.classList.toggle('divider-junction', junction);
        node.tabIndex = 0;
        node.setAttribute('role', junction ? 'button' : 'separator');
        node.setAttribute('aria-label', junction ? t("app.resizeAdjoiningPanels") : t("app.resizePanels"));
        if (!junction) {
            const d = movable[0];
            node.setAttribute('aria-orientation', d.axis === 'x' ? 'vertical' : 'horizontal');
            node.setAttribute('aria-valuemin', String(d.min));
            node.setAttribute('aria-valuemax', String(d.max));
            node.setAttribute('aria-valuenow', String(d.at));
        }
        Object.assign(node.style, { left: `${100 * x / ws.columns}%`, top: `${100 * y / ws.rows}%`, width: w ? `${100 * w / ws.columns}%` : junction ? '14px' : '10px', height: h ? `${100 * h / ws.rows}%` : junction ? '14px' : '10px', transform: `translate(${w ? '0' : '-50%'}, ${h ? '0' : '-50%'})` });
        node.onpointerdown = event => beginDividerResize(value, movable, event);
        node.onkeydown = event => {
            const dx = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
            const dy = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
            if ((!dx && !dy) || dragging) return;
            event.preventDefault();
            const before = ws.panels.map(p => ({ ...p })), next = resizeDividers(ws, movable, dx, dy);
            if (next && validGrid({ ...ws, panels: next })) {
                next.forEach(p => Object.assign(ws.panels.find(old => old.id === p.id)!, p));
                layoutChanged(ws, before); syncWorkspace(value);
            }
        };
        gridEl.append(node);
        if (focused === node.dataset.divider) node.focus({ preventScroll: true });
    }
    for (const d of dividers)
        handle([d], d.axis === 'x' ? d.at : d.from, d.axis === 'x' ? d.from : d.at, d.axis === 'x' ? 0 : d.to - d.from, d.axis === 'x' ? d.to - d.from : 0);
    for (const x of dividers.filter(d => d.axis === 'x')) for (const y of dividers.filter(d => d.axis === 'y'))
        if (x.at >= y.from && x.at <= y.to && y.at >= x.from && y.at <= x.to)
            handle([x, y], x.at, y.at, 0, 0, true);
}
function beginDividerResize(value: Mounted, dividers: Divider[], event: PointerEvent) {
    if (event.button !== 0 || dragging || value.compact || value.ws.maximized) return;
    event.preventDefault(); event.stopPropagation(); cancelDrag(); finishSlide();
    const trigger = event.currentTarget as HTMLElement, { ws, gridEl, items } = value;
    const snapshot = { ...ws, panels: ws.panels.map(p => ({ ...p })) };
    const cellW = gridEl.clientWidth / ws.columns, cellH = cellHeight(value);
    const affected = new Set(dividers.flatMap(d => [...d.before, ...d.after]));
    const events = new AbortController();
    let dx = 0, dy = 0;
    items.forEach(item => { item.node.getAnimations().forEach(animation => animation.cancel()); resizeContent.get(item.node)?.(); });
    trigger.setPointerCapture(event.pointerId);
    trigger.classList.add('divider-active');
    dragging = true; value.board.classList.add('resizing-dividers');
    for (const id of affected) holdPanelContent(items.get(id)!.node);
    const cursor = document.body.style.cursor;
    document.body.style.cursor = dividers.length === 2 ? 'move' : dividers[0].axis === 'x' ? 'ew-resize' : 'ns-resize';
    function finish(cancelled = false) {
        const released = new Map([...items].map(([id, item]) => [id, item.node.getBoundingClientRect()]));
        events.abort(); cancelDrag = () => {};
        if (trigger.hasPointerCapture(event.pointerId)) trigger.releasePointerCapture(event.pointerId);
        if (document.activeElement === trigger) trigger.blur();
        trigger.classList.remove('divider-active');
        dragging = false; value.board.classList.remove('resizing-dividers'); document.body.style.cursor = cursor;
        if (!cancelled) {
            const next = resizeDividers(snapshot, dividers, Math.round(dx), Math.round(dy));
            if (next && validGrid({ ...ws, panels: next })) {
                next.forEach(p => Object.assign(ws.panels.find(old => old.id === p.id)!, p));
                layoutChanged(ws, snapshot.panels);
            }
        }
        for (const id of affected) {
            const style = items.get(id)!.node.style;
            for (const property of ['left', 'top', 'width', 'height']) style.removeProperty(property);
        }
        syncWorkspace(value, released);
        for (const id of affected) { const node = items.get(id)!.node; if (!node.getAnimations().length) resizeContent.get(node)?.(); }
    }
    cancelDrag = () => finish(true);
    trigger.addEventListener('pointermove', move => {
        const x = (move.clientX - event.clientX) / cellW, y = (move.clientY - event.clientY) / cellH;
        const next = resizeDividers(snapshot, dividers, x, y);
        if (!next) return;
        dx = x; dy = y;
        for (const divider of dividers) {
            const panel = next.find(p => p.id === divider.after[0])!;
            trigger.style[divider.axis === 'x' ? 'left' : 'top'] = `${panel[divider.axis] * (divider.axis === 'x' ? cellW : cellH)}px`;
        }
        for (const p of next) if (affected.has(p.id)) {
            const item = items.get(p.id)!;
            Object.assign(item.node.style, { left: `${p.x * cellW}px`, top: `${p.y * cellH}px`, width: `${p.w * cellW}px`, height: `${p.h * cellH}px` });
        }
    }, { signal: events.signal });
    trigger.addEventListener('pointerup', () => finish(), { signal: events.signal });
    trigger.addEventListener('pointercancel', () => finish(true), { signal: events.signal });
    trigger.addEventListener('lostpointercapture', () => finish(true), { signal: events.signal });
    window.addEventListener('blur', () => finish(true), { signal: events.signal });
    window.addEventListener('resize', () => finish(true), { signal: events.signal });
    document.addEventListener('keydown', key => { if (key.key === 'Escape') { key.preventDefault(); key.stopPropagation(); finish(true); } }, { capture: true, signal: events.signal });
}
function renderVacancies(value: Mounted, moving?: Panel) {
    const { ws, gridEl, compact } = value;
    gridEl.querySelectorAll('.grid-vacancy').forEach(node => node.remove());
    if (!compact && !ws.maximized) for (let y = 0; y < ws.rows; y++) for (let x = 0; x < ws.columns; x++) {
        if (visiblePanels(ws).some(p => p !== moving && x >= p.x && x < p.x + p.w && y >= p.y && y < p.y + p.h)) continue;
        const cell = el('div', 'grid-vacancy'); cell.setAttribute('aria-hidden', 'true');
        Object.assign(cell.style, { left: `${x / ws.columns * 100}%`, top: `${y / ws.rows * 100}%`, width: `${100 / ws.columns}%`, height: `${100 / ws.rows}%` }); gridEl.append(cell);
    }
}
function holdPanelContent(node: HTMLElement) {
    const held = resizeContent.get(node); if (held) return held;
    const content = node.querySelector<HTMLElement>('.terminal-host > .xterm');
    const style = content ? { width: content.style.width, height: content.style.height, background: content.parentElement!.style.backgroundColor } : undefined;
    if (content && content.checkVisibility()) {
        Object.assign(content.style, { width: `${content.offsetWidth}px`, height: `${content.offsetHeight}px` });
        content.parentElement!.style.backgroundColor = getComputedStyle(content).backgroundColor;
    }
    node.classList.add('resizing-content');
    const release = () => {
        if (resizeContent.get(node) !== release) return;
        resizeContent.delete(node); node.classList.remove('resizing-content');
        if (content && style) {
            Object.assign(content.style, { width: style.width, height: style.height });
            content.parentElement!.style.backgroundColor = style.background;
        }
        for (const value of warmWorkspaces.values()) {
            const item = value.items.get(node.dataset.panel!);
            if (item?.node === node) { item.view.resize?.(); break; }
        }
    };
    resizeContent.set(node, release);
    return release;
}
function animateGeometry(node: HTMLElement, from: DOMRect, to: DOMRect) {
    const previous = node.getAnimations();
    previous.forEach(animation => animation.cancel());
    if (previous.length) resizeContent.get(node)?.();
    if (from.width !== to.width || from.height !== to.height) {
        const release = holdPanelContent(node);
        const animation = node.animate([
            { left: `${node.offsetLeft + from.x - to.x}px`, top: `${node.offsetTop + from.y - to.y}px`, width: `${from.width}px`, height: `${from.height}px` },
            { left: `${node.offsetLeft}px`, top: `${node.offsetTop}px`, width: `${to.width}px`, height: `${to.height}px` }
        ], { duration: duration(180), easing: 'cubic-bezier(.2,.7,.2,1)' });
        animation.finished.finally(release).catch(() => {});
        return animation;
    }
    const animation = node.animate([
        { transformOrigin: 'top left', transform: `translate(${from.x - to.x}px, ${from.y - to.y}px) scale(${from.width / to.width}, ${from.height / to.height})` },
        { transformOrigin: 'top left', transform: 'none' }
    ], { duration: duration(180), easing: 'cubic-bezier(.2,.7,.2,1)' });
    const release = resizeContent.get(node);
    if (release) animation.finished.finally(release).catch(() => {});
    return animation;
}
function beginDrag(event: PointerEvent, kind: Kind, existing?: Panel, favorite?: CommandShortcut) {
    if (event.button !== 0 || dragging || !mounted || mounted.compact) return;
    if (existing && (mounted.items.get(existing.id)?.node.dataset.moving || mounted.items.get(existing.id)?.node.dataset.closing)) return;
    cancelDrag(); finishSlide();
    const value = mounted, ws = value.ws, restoring = !!existing && existing.id !== ws.maximized && (!!existing.minimized || !!ws.maximized);
    const menu = (event.currentTarget as HTMLElement).closest<HTMLElement>('.popover-menu');
    // Menu sources can detach during the gesture; capture on the stable app root.
    const trigger = restoring || menu ? root : (event.target as Element).closest<HTMLElement>('.terminal-tab, .path-input') || event.currentTarget as HTMLElement;
    const panel = restoring || existing && existing.id === ws.maximized ? { ...existing!, minimized: false } : existing || newPanel(kind, defaultDirectory(ws));
    const node = existing && !restoring ? value.items.get(existing.id)!.node : el('section', 'panel new-panel-drag');
    node.getAnimations().forEach(animation => animation.cancel());
    const origin = existing && !restoring ? node.getBoundingClientRect() : new DOMRect(event.clientX, event.clientY, 180, 100);
    const startX = event.clientX, startY = event.clientY;
    const bar = restoring ? (event.currentTarget as HTMLElement).closest<HTMLElement>('.overflow-tabs, .window-bar') : null;
    const sourceTab = restoring ? (event.currentTarget as HTMLElement).closest<HTMLElement>('.component-tab-item') : null;
    const windowBar = root.querySelector<HTMLElement>('.window-bar')!;
    const revealBar = !!existing && windowBar.hidden;
    let tabPreview: ReturnType<typeof overflowTabDrop> | undefined;
    let morph: Animation | undefined;
    const navbar = root.querySelector<HTMLElement>('.topbar')!;
    const barParent = windowBar.parentElement!;
    function showEmptyBar(bounds: DOMRect) {
        const edge = root.dataset.panelPosition;
        const side = edge === 'left' || edge === 'right';
        // Keep the temporary strip out of both the board layout and the nested desktop list.
        if (side) root.append(windowBar);
        windowBar.classList.add('drop-overlay');
        windowBar.style.width = `${bounds.width}px`;
        windowBar.style.left = `${edge === 'left' ? bounds.left + navbar.clientWidth : edge === 'right' ? bounds.left + navbar.clientLeft - bounds.width : bounds.left}px`;
        if (edge === 'bottom') windowBar.style.bottom = `${innerHeight - bounds.top}px`;
        else windowBar.style.top = `${side ? barParent.getBoundingClientRect().top : bounds.bottom}px`;
        windowBar.hidden = false;
    }
    function hideEmptyBar() {
        if (!revealBar || windowBar.hidden) return;
        windowBar.hidden = true;
        windowBar.classList.remove('drop-overlay');
        for (const property of ['width', 'left', 'top', 'bottom']) windowBar.style.removeProperty(property);
        if (windowBar.parentElement !== barParent) barParent.append(windowBar);
    }
    let active = false, where: DropTarget | undefined, workspaceTarget: Workspace | undefined, barTarget: string | null | undefined;
    const dropTabs = workspaceTabs;
    const clearTabs = () => dropTabs.forEach(tab => { delete tab.dataset.componentDrop; });
    const events = new AbortController();
    const pointerEvents = restoring || menu ? window : trigger;
    if (!restoring && !menu) trigger.setPointerCapture(event.pointerId);
    function finish(cancelled = false) {
        events.abort(); cancelDrag = () => {};
        if (trigger.hasPointerCapture(event.pointerId)) trigger.releasePointerCapture(event.pointerId);
        if (!active) return;
        const released = tabPreview?.rect() || node.getBoundingClientRect();
        tabPreview?.dispose(); morph?.cancel(); node.classList.remove('panel-tab-preview');
        sourceTab?.removeAttribute('data-tab-drag-source');
        const stopClick = (click: Event) => { click.preventDefault(); click.stopImmediatePropagation(); };
        trigger.addEventListener('click', stopClick, { capture: true, once: true });
        setTimeout(() => trigger.removeEventListener('click', stopClick, true), 100);
        dragging = false; hidePreview(); value.board.classList.remove('docking'); clearTabs();
        hideEmptyBar();
        document.querySelector<HTMLElement>('.overflow-tabs:popover-open')?.hidePopover();
        if (!cancelled && existing && workspaceTarget && workspaceTarget !== ws && (workspaceTarget.panels.length < MAX_PANELS)) {
            if (restoring) node.remove();
            movePanel(existing, workspaceTarget, released).catch(error => notify(error, node));
            return;
        }
        if (!cancelled && existing && barTarget !== undefined) {
            node.style.transform = ''; node.classList.remove('panel-dragging');
            if (restoring) node.remove();
            ws.panels.splice(ws.panels.indexOf(existing), 1);
            const index = barTarget === null ? ws.panels.length : ws.panels.findIndex(p => p.id === barTarget);
            ws.panels.splice(index < 0 ? ws.panels.length : index, 0, existing);
            if (restoring) { changed(); renderChrome(); }
            else { delete ws.maximized; existing.minimized = false; minimizeWindow(existing, released); }
            return;
        }
        const before = ws.panels.map(p => ({ ...p }));
        let applied = false;
        if (!cancelled && where) {
            for (const next of where.layout) { const old = ws.panels.find(p => p.id === next.id); if (old) Object.assign(old, next); else ws.panels.push(Object.assign(panel, next)); }
            if (!existing && favorite) initialFavorites.set(panel, favorite);
            applied = true;
        }
        node.style.transform = ''; node.classList.remove('panel-dragging');
        if (!existing || restoring) node.remove();
        if (applied) { delete ws.maximized; ws.active = panel.id; layoutChanged(ws, before); render(); }
        else renderVacancies(value);
        if (applied && (!existing || restoring) && kind === 'terminal') focusActivePanel();
        const settled = existing && !restoring ? node : applied ? value.items.get(panel.id)?.node : undefined;
        if (settled) {
            settled.getAnimations().forEach(animation => animation.cancel());
            const destination = settled.getBoundingClientRect();
            settled.classList.add('panel-settling');
            const animation = animateGeometry(settled, released, destination);
            animation.finished.finally(() => settled.classList.remove('panel-settling')).catch(() => {});
        }
    }
    function leaveBar() {
        if (!tabPreview) return;
        const from = tabPreview.rect(); tabPreview.dispose(); tabPreview = undefined;
        node.classList.remove('panel-tab-preview'); morph?.cancel();
        const to = node.getBoundingClientRect(), transform = node.style.transform;
        morph = node.animate([
            { transformOrigin: 'top left', transform: `${transform} translate(${from.x - to.x}px, ${from.y - to.y}px) scale(${from.width / to.width}, ${from.height / to.height})`, opacity: 0 },
            { transformOrigin: 'top left', transform, opacity: getComputedStyle(node).opacity }
        ], { duration: duration(180), easing: 'cubic-bezier(.2,.7,.2,1)' });
    }
    cancelDrag = () => finish(true);
    document.addEventListener('keydown', key => { if (key.key === 'Escape') { key.preventDefault(); finish(true); } }, { capture: true, signal: events.signal });
    pointerEvents.addEventListener('pointercancel', () => finish(true), { signal: events.signal });
    pointerEvents.addEventListener('lostpointercapture', lost => { if (lost.target === trigger) finish(true); }, { signal: events.signal });
    let lastX: number, lastY: number;
    pointerEvents.addEventListener('pointerup', (up: PointerEvent) => {
        if (up.pointerId !== event.pointerId) return;
        // A quick release can cross a snap boundary after the last pointermove.
        if (active && (up.clientX !== lastX || up.clientY !== lastY)) updateDrag(up);
        finish();
    }, { signal: events.signal });
    window.addEventListener('blur', () => finish(true), { signal: events.signal });
    window.addEventListener('resize', () => finish(true), { signal: events.signal });
    pointerEvents.addEventListener('pointermove', updateDrag, { signal: events.signal });
    function updateDrag(move: PointerEvent) {
        if (move.pointerId !== event.pointerId) return;
        lastX = move.clientX; lastY = move.clientY;
        const dx = move.clientX - startX, dy = move.clientY - startY;
        if (!active && Math.hypot(dx, dy) < 5) return;
        if (!active && bar && move.defaultPrevented) return; // Tab reordering owns the bar and its overflow, including the gap.
        if (!active && bar) { const bounds = bar.getBoundingClientRect(); if (move.clientX >= bounds.left && move.clientX < bounds.right && move.clientY >= bounds.top && move.clientY < bounds.bottom) return; }
        move.preventDefault();
        if (!active) {
            if (restoring || menu) trigger.setPointerCapture(event.pointerId);
            if (!existing) menu?.hidePopover();
            active = dragging = true; value.board.classList.add('docking'); node.classList.add('panel-dragging');
            sourceTab?.setAttribute('data-tab-drag-source', '');
            renderVacancies(value, existing);
            if (!existing || restoring) {
                node.append(icon(kind === 'files' ? 'Folder' : 'SquareTerminal'));
                Object.assign(node.style, { position: 'fixed', left: `${origin.x}px`, top: `${origin.y}px`, width: `${origin.width}px`, height: `${origin.height}px` });
                document.body.append(node);
            }
        }
        node.style.transform = `translate(${dx}px, ${dy}px)`;
        workspaceTarget = undefined; barTarget = undefined;
        clearTabs();
        if (existing) {
            const top = navbar.getBoundingClientRect();
            const near = (r: DOMRect) => move.clientX >= r.left - 2 && move.clientX < r.right + 2 && move.clientY >= r.top - 2 && move.clientY < r.bottom + 2;
            const inNavbar = near(top);
            const inHeader = inNavbar || !windowBar.hidden && near(windowBar.getBoundingClientRect());
            const more = document.querySelector<HTMLButtonElement>('.workspace-tabs > .overflow-toggle, .workspace-tab-actions > .overflow-toggle'), bounds = more?.getBoundingClientRect();
            if (more && !more.hidden && bounds && move.clientX >= bounds.left && move.clientX < bounds.right && move.clientY >= bounds.top && move.clientY < bounds.bottom) {
                if (more.getAttribute('aria-expanded') !== 'true') { tabPreview?.float(move); more.click(); tabPreview?.raise(); }
            }
            const tab = dropTabs.find(tab => { const r = tab.getBoundingClientRect(), label = tab.firstElementChild!.getBoundingClientRect(); return tab.checkVisibility() && move.clientX >= r.left && move.clientX < r.right && move.clientY >= label.top && move.clientY < label.bottom; });
            if (tab) {
                workspaceTarget = settings.workspaces.find(ws => ws.id === tab.dataset.workspace);
                tab.dataset.componentDrop = workspaceTarget !== ws && (workspaceTarget!.panels.length < MAX_PANELS) ? 'allowed' : 'blocked';
            }
            const overflow = document.querySelector('.overflow-tabs:popover-open .workspace-tab-item')?.parentElement?.getBoundingClientRect();
            const inWorkspaceMenu = !!overflow && move.clientX >= overflow.left && move.clientX < overflow.right && move.clientY >= overflow.top && move.clientY < overflow.bottom;
            const host = windowBar.querySelector<HTMLElement>('.component-tabs')!;
            if (!tabPreview && (inHeader || inWorkspaceMenu)) {
                if (revealBar && windowBar.hidden) showEmptyBar(top);
                const source = sourceTab || componentTab(existing).group;
                tabPreview = overflowTabDrop(host, source, move, node.getBoundingClientRect());
                const opacity = getComputedStyle(node).opacity;
                node.classList.add('panel-tab-preview');
                morph?.cancel(); morph = node.animate([{ opacity }, { opacity: 0 }], { duration: duration(180) });
            }
            if (tabPreview) {
                const next = tab || inWorkspaceMenu ? undefined : tabPreview.move(move, inNavbar);
                if (next !== undefined) {
                    barTarget = next?.querySelector<HTMLElement>('[data-component-name]')?.dataset.componentName || null;
                    where = undefined; hidePreview(); return;
                }
                if (inHeader || inWorkspaceMenu) {
                    tabPreview.float(move); where = undefined; hidePreview(); return;
                }
                leaveBar();
                hideEmptyBar();
            }
        }
        const grid = value.gridEl.getBoundingClientRect();
        where = undefined;
        const rect = screenSnap(ws, move.clientX - grid.left, move.clientY - grid.top, grid.width, grid.height)
            || gridDrop(ws, move.clientX - grid.left, move.clientY - grid.top, grid.width, grid.height);
        if (!rect) { hidePreview(); return; }
        const layout = dropLayout(ws, panel, rect, true);
        if (layout) where = { layout, rect };
        // Preview where the drop settles: leaving borderless presentation restores the board's padding.
        const inset = value.board.classList.contains('borderless-board') && !(layout && borderless({ ...ws, maximized: undefined, panels: ws.panels.map(p => layout.find(next => next.id === p.id) || p).concat(layout.filter(next => !ws.panels.some(p => p.id === next.id))) }, false))
            ? parseFloat(getComputedStyle(value.board).getPropertyValue('--board-padding')) : 0;
        const width = (grid.width - 2 * inset) / ws.columns, height = (grid.height - 2 * inset) / ws.rows;
        showPreview(value.gridEl, { x: inset + rect.x * width, y: inset + rect.y * height, w: rect.w * width, h: rect.h * height }, 'empty', !layout);
    }
}
function rearrangeWorkspace() {
    if (!mounted) return;
    cycleLayout(current(), mounted.gridEl.clientWidth, mounted.gridEl.clientHeight);
    const turn = root.querySelector<HTMLElement>('.layout-cycle')?.dataset.turn;
    changed(); syncWorkspace(mounted); renderChrome();
    const button = root.querySelector<HTMLElement>('.layout-cycle');
    if (button && turn !== undefined) {
        // Continue the icon's clockwise turn from the button this render replaced.
        const svg = button.querySelector('svg')!;
        button.dataset.turn = turn; svg.style.transform = `rotate(${Number(turn) * 90}deg)`;
        void svg.getBoundingClientRect();
    }
    updateLayoutButton(true); revealLayoutLabel();
}
let revealLayoutLabel = () => {};
function layoutNames() {
    return [t('app.custom'), t('app.balanced'), t('app.terminals'), t('common.files')];
}
function updateLayoutButton(advance = false) {
    const button = root.querySelector<HTMLButtonElement>('.layout-cycle');
    if (!button) return;
    const mode = current().layout?.mode || 0, names = layoutNames();
    const turn = advance ? Number(button.dataset.turn || 0) + 1 : mode;
    button.dataset.mode = String(mode); button.dataset.turn = String(turn);
    button.setAttribute('aria-description', `${names[mode]} → ${names[(mode + 1) % 4]}`);
    const label = button.querySelector<HTMLElement>('.layout-label')!;
    label.textContent = names[mode];
    button.querySelector('svg')!.style.transform = `rotate(${turn * 90}deg)`;
    button.disabled = !current().panels.length && !current().maximized;
}
const maximizedHistory = new WeakMap<Workspace, string[]>();
function selectMaximized(ws: Workspace, id: string) {
    if (ws.maximized === id) return;
    const history = ws.maximized ? [ws.maximized, ...(maximizedHistory.get(ws) || [])] : [];
    maximizedHistory.set(ws, history.filter(previous => previous !== id));
    ws.maximized = id;
}
function layoutChanged(ws: Workspace, before?: Panel[]) {
    if (ws.maximized) {
        const history = maximizedHistory.get(ws)?.filter(id => ws.panels.some(p => p.id === id));
        if (history) maximizedHistory.set(ws, history);
        if (!ws.panels.some(p => p.id === ws.maximized)) ws.maximized = history?.shift() || visiblePanels(ws)[0]?.id || ws.panels[0]?.id;
    }
    const unchanged = before && before.length === ws.panels.length && before.every(previous => {
        const panel = ws.panels.find(p => p.id === previous.id);
        return panel && !!panel.minimized === !!previous.minimized && panel.x === previous.x && panel.y === previous.y && panel.w === previous.w && panel.h === previous.h;
    });
    if (!unchanged) delete ws.layout;
    changed();
    if (ws === current()) updateLayoutButton();
}
function panelSize(panel: Panel) {
    if (!mounted!.compact) return mounted!.items.get(panel.id)!.node.querySelector('.panel')!.getBoundingClientRect();
    // Compact tabs share one screen; measure their saved rectangles in the workspace grid.
    const { width, height } = mounted!.gridEl.getBoundingClientRect(), ws = current();
    return { width: panel.w * width / ws.columns, height: panel.h * height / ws.rows };
}
function splitPanel(target: Panel, panel: Panel) {
    const { width, height } = panelSize(target);
    const edge = target.w > 1 && (target.h === 1 || width >= height) ? 'right' : 'bottom';
    return split(current(), target.id, panel, edge);
}
function addPanel(kind: Kind, path = defaultDirectory(current()), terminal?: TerminalInfo, near?: { x: number; y: number }, favorite?: CommandShortcut) {
    const ws = current(), panel = newPanel(kind, path);
    if (terminal) panel.terminal = terminal.id;
    if (ws.panels.length >= MAX_PANELS) throw new Error(t("app.workspaceFull"));
    if (!addCompact(ws, panel, near, mounted!.gridEl.clientWidth, mounted!.gridEl.clientHeight) && !restorePanel(ws, panel, undefined, mounted!.gridEl.clientWidth, mounted!.gridEl.clientHeight)) throw new Error(t("app.workspaceFull"));
    if (favorite) initialFavorites.set(panel, favorite);
    ws.active = panel.id; if (ws.maximized) selectMaximized(ws, panel.id); layoutChanged(ws); render();
    if (kind === 'terminal') focusActivePanel();
    return panel;
}
async function openFileBrowser(owner: Mounted, path: string, line?: number, column?: number) {
    const { entry } = await api('/files', 'POST', { operation: 'stat', path });
    if (mounted !== owner || current() !== owner.ws) return;
    let panel = owner.ws.panels.find(panel => panel.kind === 'files' && owner.items.get(panel.id)?.view instanceof FileView && !(owner.items.get(panel.id)!.view as FileView).pinned);
    if (!panel) panel = addPanel('files', entry.directory ? entry.path : entry.path.split('/').slice(0, -1).join('/') || '/');
    const view = owner.items.get(panel.id)?.view;
    if (!(view instanceof FileView) || !await view.openPath(entry, line, column)) return;
    if (mounted !== owner || !owner.ws.panels.includes(panel)) return;
    activatePanel(panel);
    view.focusOpened();
}
function addSplitPanel(kind: Kind, target: Panel) {
    const ws = current();
    if (ws.maximized || visiblePanels(ws).length === 8) { addPanel(kind); return; }
    const panel = newPanel(kind, defaultDirectory(ws));
    if (!splitPanel(target, panel)) return;
    ws.active = panel.id; layoutChanged(ws); render();
    if (kind === 'terminal') focusActivePanel();
}
function stopPanel(panel: Panel, value?: Mounted) {
    if (panel.kind !== 'terminal') return;
    const view = value?.items.get(panel.id)?.view;
    (view instanceof TerminalView ? view.close() : terminateTerminal(panel)).catch(notify).finally(() => refreshTerminals());
}
async function movePanel(panel: Panel, target: Workspace, preview?: DOMRect) {
    const source = [...warmWorkspaces.values()].find(value => value.items.has(panel.id)), item = source?.items.get(panel.id);
    if (!source || !item || source.ws === target || item.node.dataset.closing || item.node.dataset.moving) return;
    if (target.panels.length >= MAX_PANELS) throw new Error(t("app.workspaceFull"));
    const node = item.node, style = node.getAttribute('style'), from = node.getBoundingClientRect();
    node.dataset.moving = 'true';
    let flight: HTMLElement | undefined;
    try {
        const tab = [...document.querySelectorAll<HTMLElement>('.workspace-tab-item')].find(tab => tab.dataset.workspace === target.id && tab.checkVisibility())
            || document.querySelector<HTMLElement>('.workspace-tabs > .overflow-toggle, .workspace-tab-actions > .overflow-toggle');
        if (!panel.minimized && tab && from.width && from.height && duration(220)) {
            const to = tab.getBoundingClientRect();
            flight = flightFrame(source);
            Object.assign(flight.style, { left: `${from.x}px`, top: `${from.y}px`, width: `${from.width}px`, height: `${from.height}px` });
            Object.assign(node.style, { left: '0', top: '0', width: '100%', height: '100%', transform: 'none' });
            node.classList.remove('panel-dragging');
            flight.append(node); document.body.append(flight);
            const start = preview ? `translate(${preview.x - from.x}px, ${preview.y - from.y}px) scale(${preview.width / from.width}, ${preview.height / from.height})` : 'none';
            await flight.animate([{ transform: start, opacity: .9 }, { transform: `translate(${to.x - from.x}px, ${to.y - from.y}px) scale(${to.width / from.width}, ${to.height / from.height})`, opacity: 0 }],
                { duration: duration(220), easing: 'cubic-bezier(.2,.7,.2,1)', fill: 'forwards' }).finished.catch(() => {});
        }
        while (!warmWorkspaces.has(target.id) && warmWorkspaces.size >= MAX_WARM_WORKSPACES) {
            const oldest = [...warmWorkspaces.values()].find(value => value !== mounted && value !== source)!;
            if (!await canLeave(oldest)) return;
            if (warmWorkspaces.get(oldest.ws.id) === oldest) destroyWorkspace(oldest);
        }
        if (!loggedIn || warmWorkspaces.get(source.ws.id) !== source || !settings.workspaces.includes(target) || !source.ws.panels.includes(panel)) return;
        const plan = structuredClone(target), incoming = { ...panel }, vacated = { ...panel };
        orientWorkspace(plan);
        if (!(panel.minimized ? restorePanel(plan, incoming, undefined, source.gridEl.clientWidth, source.gridEl.clientHeight) : addCompact(plan, incoming, undefined, source.gridEl.clientWidth, source.gridEl.clientHeight) || restorePanel(plan, incoming, undefined, source.gridEl.clientWidth, source.gridEl.clientHeight))) throw new Error(t("app.workspaceFull"));
        const destination = warmWorkspaces.get(target.id) || mountWorkspace(target);
        if (target.columns !== plan.columns || target.rows !== plan.rows) { destination.grid?.destroy(false); destination.grid = undefined; }
        target.columns = plan.columns; target.rows = plan.rows;
        for (const next of plan.panels) Object.assign(target.panels.find(p => p.id === next.id) || panel, next);
        source.gridEl.append(node); source.grid?.removeWidget(node, false, false); source.items.delete(panel.id);
        source.ws.panels = source.ws.panels.filter(p => p !== panel);
        if (source.ws.active === panel.id) source.ws.active = source.ws.panels[0]?.id || '';
        target.panels.push(panel); target.active = panel.id;
        if (target.maximized) selectMaximized(target, panel.id);
        item.owner = destination; destination.items.set(panel.id, item);
        if (!source.compact && !source.ws.maximized && !vacated.minimized) expandAfterClose(source.ws, vacated, source.ws.panels.filter(p => !source.items.get(p.id)?.node.dataset.closing));
        layoutChanged(source.ws); layoutChanged(target);
    } finally {
        style === null ? node.removeAttribute('style') : node.setAttribute('style', style);
        node.style.transform = ''; node.classList.remove('panel-dragging'); delete node.dataset.moving;
        if (warmWorkspaces.get(item.owner.ws.id) === item.owner) item.owner.gridEl.append(node);
        else node.remove();
        flight?.remove();
        if (loggedIn) render();
    }
}
async function closePanel(panel: Panel) {
    const value = [...warmWorkspaces.values()].find(value => value.items.has(panel.id)), item = value?.items.get(panel.id);
    if (!value || !item || item.node.dataset.closing || item.node.dataset.moving) return;
    if (item.view.canClose && !await item.view.canClose()) return;
    windowAnimations.get(item.node)?.();
    item.node.dataset.closing = 'true';
    const animation = item.node.animate([{ opacity: 1, transform: 'scale(1)', transformOrigin: 'center' }, { opacity: 0, transform: 'scale(.96)', transformOrigin: 'center' }], { duration: duration(160), fill: 'forwards' });
    try {
        stopPanel(panel, value);
        await animation.finished;
        value.ws.panels = value.ws.panels.filter(p => p.id !== panel.id);
        if (!value.compact && !value.ws.maximized && !panel.minimized) expandAfterClose(value.ws, panel,
            value.ws.panels.filter(p => !value.items.get(p.id)?.node.dataset.closing));
        const returnFromMaximized = !value.compact && value.ws.maximized === panel.id;
        layoutChanged(value.ws);
        if (mounted === value) {
            render();
            if (returnFromMaximized) focusActivePanel();
        }
    } catch (error) { animation.cancel(); delete item.node.dataset.closing; throw error; }
}
async function canLeave(value?: Mounted, closing = false) {
    for (const { view } of value?.items.values() || []) {
        const check = closing ? view.canClose : view.canLeave || view.canClose;
        if (check && !await check.call(view)) return false;
    }
    return true;
}
async function switchWorkspace(value: string, checked = false) {
    cancelDrag();
    if (settings.current === value) return;
    if (!checked && !warmWorkspaces.has(value) && warmWorkspaces.size >= MAX_WARM_WORKSPACES && !await canLeave(warmWorkspaces.values().next().value)) return;
    const from = settings.workspaces.findIndex(ws => ws.id === settings.current), to = settings.workspaces.findIndex(ws => ws.id === value);
    settings.current = value; changed(); render(to > from ? 1 : -1);
}
async function createWorkspace({ source, directory }: { source?: Workspace; directory?: string } = {}) {
    if (settings.workspaces.length >= MAX_WORKSPACES) { notify(t("app.workspaceLimitReached")); return; }
    if (warmWorkspaces.size >= MAX_WARM_WORKSPACES && !await canLeave(warmWorkspaces.values().next().value)) return;
    const name = (directory && folderWorkspaceName(directory)) || t("app.workspaceNumber", { count: settings.workspaces.length + 1 });
    const ws = source ? cloneWorkspace(source, defaultDirectory(source), settings.workspaces) : newWorkspace(name, directory ?? defaultDirectory());
    if (directory) ws.defaultDirectory = directory;
    settings.workspaces.push(ws); await switchWorkspace(ws.id, true);
}
async function renameWorkspace(ws: Workspace) {
    const name = await ask(t("app.renameWorkspace"), t("common.name"), ws.name);
    if (!name) return;
    if (name.length > 60) throw new Error(t("app.nameIsTooLong"));
    ws.name = name; changed(); renderChrome();
}
async function setWorkspaceDirectory(ws: Workspace, path: string) {
    const previous = ws.defaultDirectory;
    if (!path || directoryPath(path, user.home) === defaultDirectory()) delete ws.defaultDirectory;
    else ws.defaultDirectory = path;
    try { await save(); }
    catch (error) { ws.defaultDirectory = previous; throw error; }
}
function editWorkspaceDirectory(ws: Workspace) {
    const form = el('form', 'form'), input = el('input'), field = el('label', 'field', t("common.directory"));
    input.dir = 'ltr';
    input.value = ws.defaultDirectory || settings.defaultDirectory || '~';
    input.maxLength = 4096; input.autocomplete = 'off'; input.spellcheck = false;
    field.append(input);
    const description = el('small', 'muted', t("app.usedAsEntryDirectoryForNewTerminalsAndFileManagers"));
    description.id = 'default-directory-description'; input.setAttribute('aria-describedby', description.id);
    const submit = button(t("common.save"), undefined, undefined, 'primary'); submit.type = 'submit';
    const actions = el('div', 'actions');
    actions.append(button(t("common.cancel"), undefined, () => dialog.close()), submit);
    form.append(field, description);
    const dialog = modal(t("app.defaultDirectory"), form);
    dialog.setFooter(actions);
    form.onsubmit = async event => {
        event.preventDefault();
        if (submit.disabled) return;
        submit.disabled = true;
        try { await setWorkspaceDirectory(ws, input.value); dialog.close(); }
        catch (error) { notify(error, form); }
        finally { submit.disabled = false; }
    };
    input.focus(); input.select();
}
function workspaceMenu(ws: Workspace, tab: HTMLElement, position?: { x: number; y: number }) {
    tabMenu(tab, t("app.workspaceLabel", { name: ws.name }), ws.id === settings.current, [
        [t("app.activate"), 'ArrowRight', () => switchWorkspace(ws.id), ws.id === current().id],
        [t("common.rename"), 'Pencil', () => renameWorkspace(ws)],
        [t("app.cloneWorkspace"), 'Copy', () => createWorkspace({ source: ws })],
        [t("app.defaultDirectory"), 'Folder', () => editWorkspaceDirectory(ws)],
        [t("app.archiveWorkspace"), 'Archive', () => archiveWorkspace(ws)],
        [t("common.close"), 'X', () => closeWorkspaces(ws)],
    ], position);
}
function activatePanel(panel: Panel) {
    const ws = current();
    if (!isCompact() && ws.maximized) selectMaximized(ws, panel.id);
    else if (!isCompact() && panel.minimized) {
        if (!restorePanel(ws, panel, undefined, mounted!.gridEl.clientWidth, mounted!.gridEl.clientHeight)) return;
        layoutChanged(ws);
    }
    ws.active = panel.id; changed(); render();
}
function workspaceMoves(panel: Panel): TabSubmenu {
    return { label: t("app.moveToWorkspace"), items: settings.workspaces.map(ws => ({ label: ws.name, disabled: ws === current() || ws.panels.length >= MAX_PANELS, description: ws === current() ? t("app.currentWorkspace") : ws.panels.length >= MAX_PANELS ? t("app.workspaceFull") : '', action: () => movePanel(panel, ws) })) };
}
function windowMenu(panel: Panel, tab: HTMLElement, position?: { x: number; y: number }) {
    const item = mounted!.items.get(panel.id)!;
    const actions: (TabAction | TabSubmenu)[] = [[t("app.restoreWindow"), 'Square', () => restoreWindow(panel)], workspaceMoves(panel)];
    if (item.view.renamePanel) actions.push([t("common.rename"), 'Pencil', () => item.view.renamePanel!()]);
    actions.push([t("common.close"), 'X', () => closePanel(panel)]);
    tabMenu(tab, item.title.textContent || panel.kind, false, actions, position);
}
function restoreWindow(panel: Panel) {
    const item = mounted?.items.get(panel.id);
    if (!item || item.node.dataset.closing || item.node.dataset.moving) return;
    const from = root.querySelector<HTMLElement>(`[data-component-name="${panel.id}"]`)?.getBoundingClientRect();
    activatePanel(panel); focusActivePanel();
    const node = mounted?.items.get(panel.id)?.node;
    if (node && !node.hidden && from?.width) animateGeometry(node, from, node.getBoundingClientRect());
}
function minimizeWindow(panel: Panel, from?: DOMRect) {
    const value = mounted, item = value?.items.get(panel.id);
    if (!value || !item || value.compact || value.ws.maximized || item.node.dataset.closing || item.node.dataset.moving) return;
    windowAnimations.get(item.node)?.();
    const size = item.node.getBoundingClientRect();
    from ||= size;
    panel.minimized = true;
    expandAfterClose(value.ws, panel, value.ws.panels.filter(p => !value.items.get(p.id)?.node.dataset.closing));
    layoutChanged(value.ws); render(); focusActivePanel();
    if (!value.ws.active) root.querySelector<HTMLButtonElement>('.window-bar .component-tab, .window-bar .overflow-toggle')?.focus();
    const tab = root.querySelector<HTMLElement>(`[data-component-name="${panel.id}"]`);
    const to = (tab?.checkVisibility() ? tab : root.querySelector<HTMLElement>('.window-bar .overflow-toggle'))?.getBoundingClientRect();
    if (!to?.width || !from.width || !duration(320)) return;
    const node = item.node, style = node.getAttribute('style'), flight = flightFrame(value);
    Object.assign(flight.style, { left: `${from.x}px`, top: `${from.y}px`, width: `${size.width}px`, height: `${size.height}px` });
    Object.assign(node.style, { left: '0', top: '0', width: '100%', height: '100%' });
    node.hidden = false; node.inert = true; flight.append(node); document.body.append(flight);
    const animation = flight.animate([{ transform: `scale(${from.width / size.width}, ${from.height / size.height})`, opacity: 1 }, { transform: `translate(${to.x - from.x}px, ${to.y - from.y}px) scale(${to.width / size.width}, ${to.height / size.height})`, opacity: 0 }], { duration: duration(320), easing: 'cubic-bezier(.2,.7,.2,1)' });
    const cancel = () => {
        if (windowAnimations.get(node) !== cancel) return;
        windowAnimations.delete(node); animation.cancel(); node.inert = false; node.hidden = true;
        style === null ? node.removeAttribute('style') : node.setAttribute('style', style);
        value.parked.append(node); flight.remove();
    };
    windowAnimations.set(node, cancel);
    animation.finished.then(cancel).catch(() => {});
}
function toggleMaximize(panel: Panel) {
    const item = mounted?.items.get(panel.id);
    if (!item || item.node.dataset.closing || item.node.dataset.moving) return;
    const ws = current();
    if (ws.maximized) delete ws.maximized;
    else { selectMaximized(ws, panel.id); ws.active = panel.id; }
    changed(); render(); focusActivePanel();
}
function componentMenu(panel: Panel, tab: HTMLElement, position?: { x: number; y: number }, header = false) {
    const item = mounted!.items.get(panel.id)!;
    const actions: (TabAction | TabSubmenu)[] = header ? [] : [[t("app.activate"), 'ArrowRight', () => activatePanel(panel), panel.id === current().active]];
    const ws = current(), disabled = ws.panels.length >= MAX_PANELS || !ws.maximized && visiblePanels(ws).length < 8 && (panel.minimized || panel.w === 1 && panel.h === 1);
    for (const [kind, label, name] of [['terminal', t("app.addTerminal"), 'SquareTerminal'], ['files', t("app.addFileBrowser"), 'FolderPlus']] as const)
        actions.push([label, name, () => addSplitPanel(kind, panel), disabled]);
    actions.push(workspaceMoves(panel));
    if (item.view.renamePanel) actions.push([t("common.rename"), 'Pencil', () => item.view.renamePanel!()]);
    actions.push([t("common.close"), 'X', () => closePanel(panel)]);
    const control = item.tools.querySelector<HTMLButtonElement>('[data-action="take-control"]');
    if (!header && control && !control.hidden) actions.splice(1, 0, [t("app.takeControl"), 'Hand', () => control.click()]);
    tabMenu(tab, item.title.textContent || panel.kind, panel.id === current().active, actions, position);
}
type TabAction = [string, Parameters<typeof icon>[0], () => unknown, boolean?];
type TabSubmenu = { label: string; icon?: Parameters<typeof icon>[0]; items: { label: string; icon?: Parameters<typeof icon>[0]; disabled?: boolean; description?: string; action: () => unknown }[] };
function tabMenu(tab: HTMLElement, title: string, active: boolean, actions: (TabAction | TabSubmenu)[], position?: { x: number; y: number }) {
    const content = el('div', 'menu-actions');
    content.setAttribute('aria-label', title);
    const item = mounted?.items.get(tab.dataset.componentName || tab.dataset.componentMenu || tab.closest<HTMLElement>('[data-panel]')?.dataset.panel || '');
    if (item) scopeNotifications(content, item.node.querySelector<HTMLElement>('.panel')!);
    let close = () => {}, reposition = () => {};
    for (const entry of actions) {
        if (!Array.isArray(entry)) {
            const children = el('div', 'menu-actions menu-submenu'); children.hidden = true;
            children.setAttribute('role', 'menu'); children.setAttribute('aria-label', entry.label);
            const toggle = button(entry.label, entry.icon || 'MoveRight');
            toggle.onclick = event => expand(children.hidden, event.detail === 0);
            toggle.append(el('span', '', entry.label), icon('ChevronRight')); toggle.setAttribute('role', 'menuitem'); toggle.setAttribute('aria-haspopup', 'menu'); toggle.setAttribute('aria-expanded', 'false');
            const expand = (open: boolean, keyboard = true) => {
                children.hidden = !open; toggle.setAttribute('aria-expanded', String(open));
                reposition();
                if (!keyboard) return;
                if (open) {
                    children.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
                } else toggle.focus();
            };
            for (const target of entry.items) {
                const choice = button(target.label, target.icon || 'LayoutPanelTop', () => { close(); return target.action(); });
                choice.append(el('span', '', target.label));
                choice.disabled = !!target.disabled; choice.title = target.description || target.label;
                choice.setAttribute('role', 'menuitem'); children.append(choice);
            }
            toggle.addEventListener('keydown', event => { if (event.key === (document.documentElement.dir === 'rtl' ? 'ArrowLeft' : 'ArrowRight')) { event.preventDefault(); expand(true); } });
            children.addEventListener('keydown', event => { if (event.key === (document.documentElement.dir === 'rtl' ? 'ArrowRight' : 'ArrowLeft')) { event.preventDefault(); event.stopPropagation(); expand(false); } });
            content.append(toggle, children); continue;
        }
        const [label, name, action, disabled = false] = entry;
        const control = button(label, name, () => { close(); return action(); });
        control.disabled = disabled;
        control.append(el('span', '', label)); control.setAttribute('role', 'menuitem'); content.append(control);
    }
    const rect = tab.getBoundingClientRect();
    const returnFocus = tab.classList.contains('panel-header') ? document.activeElement as HTMLElement : tab;
    ({ close, reposition } = popover(position || { x: rect.left, y: rect.bottom, opener: tab instanceof HTMLButtonElement ? tab : undefined }, content, returnFocus, { focusMenu: !!position }));
}
async function closeWorkspaces(single?: Workspace) {
    const targets = single ? [single] : [...settings.workspaces];
    const title = single ? t("app.closeNamedWorkspace", { name: single.name }) : t('bar.closeAll');
    const message = single ? t("app.stopAllTerminalsInThisWorkspace") : t('bar.closeAllConfirm');
    if (!single && !await confirmAction(title, message, title)) return;
    if (!await canDiscard(targets)) return;
    if (single && !await confirmAction(title, message, t("app.closeWorkspace"))) return;
    removeWorkspaces(targets);
}
// Closing and archiving both discard editor drafts; unloaded desktops check their persisted drafts.
async function canDiscard(targets: Workspace[]) {
    for (const ws of targets) {
        const value = warmWorkspaces.get(ws.id);
        if (!await canLeave(value, true)) return false;
        if (!value) for (const panel of ws.panels.filter(panel => panel.kind === 'files')) {
            const { editor } = await api('/files', 'POST', { operation: 'editor-load', editorId: panel.id });
            if (editor?.edits.length && !await confirmAction(t('editor.discardChanges'), editor.path, t('editor.discard'))) return false;
        }
    }
    return true;
}
function removeWorkspaces(targets: Workspace[]) {
    const index = settings.workspaces.indexOf(current()), active = targets.includes(current());
    for (const ws of targets) {
        const value = warmWorkspaces.get(ws.id);
        ws.panels.forEach(panel => stopPanel(panel, value));
        warmWorkspaces.delete(ws.id);
        if (value !== mounted && value !== outgoing) destroyWorkspace(value);
    }
    settings.workspaces = settings.workspaces.filter(ws => !targets.includes(ws));
    if (!settings.workspaces.length) settings.workspaces.push(newWorkspace(t('app.workspaceNumber', { count: 1 }), defaultDirectory()));
    if (active) settings.current = settings.workspaces[Math.min(settings.workspaces.length - 1, Math.max(0, index - 1))].id;
    changed(); render(active ? (index ? -1 : 1) : 0);
}
async function archiveWorkspace(ws: Workspace) {
    if (!await canDiscard([ws])) return;
    if (!await confirmAction(t("app.archiveNamedWorkspace", { name: ws.name }), t("app.archiveWorkspaceConfirm"), t("app.archiveWorkspace"))) return;
    // Terminals are terminated now; restoration starts fresh shells in the same panels.
    const archived = structuredClone(ws);
    for (const panel of archived.panels) delete panel.terminal;
    archived.archivedAt = new Date().toISOString();
    settings.archivedWorkspaces = [archived, ...settings.archivedWorkspaces || []];
    removeWorkspaces([ws]);
}
async function restoreWorkspace(ws: Workspace) {
    if (settings.workspaces.length >= MAX_WORKSPACES) throw new Error(t("app.workspaceLimitReached"));
    if (warmWorkspaces.size >= MAX_WARM_WORKSPACES && !await canLeave(warmWorkspaces.values().next().value)) return false;
    const directory = defaultDirectory(ws);
    for (const panel of ws.panels) if (panel.kind === 'terminal') panel.path = directory;
    settings.archivedWorkspaces = settings.archivedWorkspaces?.filter(item => item !== ws);
    delete ws.archivedAt;
    settings.workspaces.push(ws); await switchWorkspace(ws.id, true);
    return true;
}
function archivedWorkspaces() {
    const list = el('div', 'retained-list archived-list');
    const { close } = modal(t("app.archivedWorkspaces"), list);
    const paint = () => {
        const entries = settings.archivedWorkspaces || [];
        list.replaceChildren();
        if (!entries.length) list.append(el('p', 'muted archived-empty', t("app.archivedWorkspacesEmpty")));
        for (const ws of entries) {
            const row = el('div', 'retained-row'), text = el('div'), name = el('strong', 'retained-name');
            row.dataset.workspace = ws.id;
            const directory = el('bdi', 'retained-directory', ws.defaultDirectory || settings.defaultDirectory || '~'); directory.dir = 'ltr';
            name.append(el('span', 'retained-label', ws.name), directory);
            // Desktops archived before timestamps were recorded show no age.
            const archivedAt = Date.parse(ws.archivedAt || '');
            if (archivedAt) {
                const archivedAge = el('bdi', 'retained-age', `• ${age(archivedAt)}`);
                archivedAge.title = formatDateTime(ws.archivedAt!); name.append(archivedAge);
            }
            text.append(name);
            const restore = button(t("app.restoreWorkspace"), undefined, async () => { if (await restoreWorkspace(ws)) close(); });
            const remove = button(t("common.delete"), 'Trash2', async () => {
                if (!await confirmAction(t("app.deleteNamedArchivedWorkspace", { name: ws.name }), t("app.deleteArchivedWorkspaceConfirm"), t("common.delete"))) return;
                settings.archivedWorkspaces = settings.archivedWorkspaces?.filter(item => item !== ws);
                changed(); paint(); updateMenuWarnings();
            });
            row.append(text, restore, remove); list.append(row);
        }
    };
    paint();
}
// Compact localized age: days are the largest unit; future dates clamp to 0m.
function age(timestamp: number) {
    const total = Math.max(0, Math.floor((Date.now() - timestamp) / 60000));
    const days = Math.floor(total / 1440), hours = Math.floor(total / 60) % 24, minutes = total % 60;
    return days ? t('term.ageDays', { days, hours, minutes }) : hours ? t('term.ageHours', { hours, minutes }) : t('term.ageMinutes', { minutes });
}
function unlistedTerminals() {
    const listed = new Set(settings.workspaces.flatMap(ws => ws.panels.filter(panel => panel.kind === 'terminal').map(panel => panel.terminal)));
    return terminalSessions.filter(info => !info.closedAt && (info.exited || !listed.has(info.id)));
}
function stopTerminalPolling() {
    clearTimeout(terminalTimer); terminalRequest?.abort();
}
function refreshTerminals(): Promise<boolean> {
    clearTimeout(terminalTimer);
    if (!loggedIn || document.hidden) { stopTerminalPolling(); return Promise.resolve(false); }
    // Keep post-mutation reads fresh without cancelling a menu's pending read.
    const refresh = async () => {
        clearTimeout(terminalTimer);
        if (!loggedIn || document.hidden) return false;
        const request = terminalRequest = new AbortController();
        try {
            const sessions = await api<TerminalInfo[]>('/terminals', 'GET', undefined, request.signal);
            if (request.signal.aborted) return false;
            terminalSessions = sessions; terminalError = ''; terminalLoaded = true;
        } catch (error) {
            if (request.signal.aborted) return false;
            terminalError = error instanceof Error ? errorText(error) : t("app.retainedUnavailable");
        }
        updateMenuWarnings();
        terminalTimer = setTimeout(() => refreshTerminals(), 10000);
        return !terminalError;
    };
    terminalRefresh = terminalRefresh.then(refresh, refresh);
    return terminalRefresh;
}

async function saveCommandShortcuts(value: CommandShortcut[]) {
    const previous = settings.commandShortcuts;
    settings.commandShortcuts = value;
    try { await save(); }
    catch (error) { settings.commandShortcuts = previous; throw error; }
}
function editCommandShortcut(index?: number) {
    const shortcut = index === undefined ? undefined : settings.commandShortcuts![index];
    const form = el('form', 'form command-shortcut-form');
    const name = el('input'); name.name = 'name'; name.required = true; name.maxLength = 64; name.value = shortcut?.name || '';
    const command = el('textarea'); command.name = 'command'; command.required = true; command.rows = 3; command.dir = 'ltr'; command.value = shortcut?.command || '';
    const nameLabel = el('label', 'field', t('common.name')), commandLabel = el('label', 'field', t('commandShortcuts.command'));
    const type = el('select'); type.name = 'type';
    type.add(new Option(t('commandShortcuts.command'), 'command')); type.add(new Option(t('files.property.path'), 'path'));
    type.value = shortcut?.path ? 'path' : 'command';
    const typeLabel = el('label', 'field', t('files.property.type')); typeLabel.append(type);
    const path = el('input'); path.name = 'path'; path.dir = 'ltr'; path.placeholder = '~/'; path.value = shortcut?.path || '';
    path.autocomplete = 'off'; path.spellcheck = false;
    const pathLabel = el('label', 'field', t('files.property.path')); pathLabel.append(path);
    const updateType = () => {
        commandLabel.hidden = command.disabled = type.value === 'path';
        pathLabel.hidden = path.disabled = !command.disabled;
        path.required = !path.disabled;
    };
    type.onchange = updateType; updateType();
    nameLabel.append(name); commandLabel.append(command); form.append(nameLabel, typeLabel, commandLabel, pathLabel);
    for (const input of [name, command, path]) input.oninput = () => input.setCustomValidity('');
    const dialog = modal(t(shortcut ? 'commandShortcuts.edit' : 'commandShortcuts.add'), form);
    const actions = el('div', 'actions'), submit = button(t('common.save'), undefined, undefined, 'primary'); submit.type = 'submit';
    actions.append(button(t('common.cancel'), undefined, dialog.close), submit); dialog.setFooter(actions);
    form.onsubmit = async event => {
        event.preventDefault();
        if (submit.disabled) return;
        for (const input of [name, type.value === 'path' ? path : command]) {
            input.setCustomValidity(input.value.trim() ? '' : t('validation.required'));
            if (!input.reportValidity()) return;
        }
        if (type.value === 'path' && path.value !== '~' && !/^(~?\/)/.test(path.value)) {
            path.setCustomValidity(t('commandShortcuts.pathFormat')); path.reportValidity(); return;
        }
        const value = { name: name.value.trim(), ...(type.value === 'path' ? { path: path.value } : { command: command.value }) };
        const list = [...settings.commandShortcuts || []];
        if (index === undefined) list.push(value); else list[index] = value;
        submit.disabled = true;
        try { await saveCommandShortcuts(list); dialog.close(); }
        catch (error) { notify(error, form); }
        finally { submit.disabled = false; }
    };
    name.focus(); name.select();
}
function editShortcuts() {
    openShortcuts(() => settings.shortcuts, async value => {
        const previous = settings.shortcuts;
        settings.shortcuts = value;
        try { await save(); }
        catch (error) { settings.shortcuts = previous; throw error; }
    });
}
function focusActivePanel() {
    const view = mounted?.items.get(current().active)?.view;
    if (view instanceof TerminalView) void view.focus();
    else if (view instanceof FileView) view.focus();
}
function shortcutPanel() {
    return document.activeElement?.closest<HTMLElement>('[data-panel]')?.dataset.panel ||
        document.querySelector<HTMLElement>('.terminal-text:popover-open')?.dataset.terminalPanel || current().active;
}
function terminalShortcut(action: string, textOpen: boolean) {
    if (action !== 'terminal.text' && action !== 'terminal.input') return;
    const view = mounted?.items.get(shortcutPanel())?.view;
    if (!(view instanceof TerminalView)) return;
    const control = view.shortcutControl(action);
    if (control && (!textOpen || action === 'terminal.text' && control.getAttribute('aria-expanded') === 'true')) return { view, control };
}
async function runShortcut(action: string) {
    const ws = current();
    const focused = shortcutPanel();
    if (action.startsWith('desktop.') && action !== 'desktop.add' && action !== 'desktop.close') {
        const index = settings.workspaces.indexOf(ws), direction = document.documentElement.dir === 'rtl' ? -1 : 1;
        const target = action === 'desktop.previous' ? index - direction : action === 'desktop.next' ? index + direction : Number(action.split('.')[1]) - 1;
        const next = settings.workspaces[(target + settings.workspaces.length) % settings.workspaces.length];
        if (/^desktop\.\d+$/.test(action) && target >= settings.workspaces.length) return;
        if (next) { await switchWorkspace(next.id); focusActivePanel(); }
        return;
    }
    if (action === 'panel.next' || action === 'panel.previous') {
        const panels = ws.panels.filter(panel => {
            const node = mounted?.items.get(panel.id)?.node;
            return node && (isCompact() || ws.maximized || !panel.minimized) && !node.dataset.closing && !node.dataset.moving;
        }).sort((a, b) => ws.columns > ws.rows ? a.x - b.x || a.y - b.y : a.y - b.y || a.x - b.x);
        if (!panels.length) return;
        const index = panels.findIndex(panel => panel.id === focused);
        activatePanel(panels[(index + (action === 'panel.next' ? 1 : -1) + panels.length) % panels.length]);
        focusActivePanel(); return;
    }
    switch (action) {
        case 'desktop.add': await createWorkspace(); focusActivePanel(); break;
        case 'desktop.close': await closeWorkspaces(ws); focusActivePanel(); break;
        case 'panel.terminal': addPanel('terminal'); break;
        case 'panel.files': addPanel('files'); focusActivePanel(); break;
        case 'panel.close': {
            const panel = ws.panels.find(panel => panel.id === focused);
            if (panel) { await closePanel(panel); focusActivePanel(); }
            break;
        }
        case 'panel.layout':
            root.querySelector<HTMLButtonElement>('.layout-cycle')?.click();
            break;
        case 'terminal.text':
        case 'terminal.input': {
            const textOpen = !!document.querySelector('.terminal-text:popover-open');
            const target = terminalShortcut(action, textOpen);
            if (target) {
                target.control.click();
                if (textOpen) await target.view.focus();
            }
            break;
        }
        case 'audio.mute': toggleMute(); break;
        case 'audio.up': adjustVolume(5); break;
        case 'audio.down': adjustVolume(-5); break;
        case 'app.monitor': monitoring?.open(); break;
        case 'app.about': openAbout(); break;
        case 'app.settings': await openSettings(); break;
        case 'app.retained': await retainedTerminals(); break;
        case 'app.shortcuts': editShortcuts(); break;
        case 'app.restart': await restartTuxee(); break;
        case 'app.logout': await logout(); break;
    }
}
const disposeShortcuts = installShortcuts(() => settings.shortcuts || {}, () => loggedIn && !loggingOut && !dragging,
    (action, textOpen) => action.startsWith('terminal.') ? !!terminalShortcut(action, textOpen) : !textOpen, runShortcut);

// Unknown factor state (failed status read) never warns.
function twoFactorWarning() {
    return twoFactor === false && !settings.twoFactorWarningDismissed && publicAddress(location.hostname);
}
function securityDialog() {
    return openSecurity({
        shown: twoFactorWarning,
        dismiss: async () => {
            const value = settings;
            value.twoFactorWarningDismissed = true;
            try { await save(); } catch (error) { value.twoFactorWarningDismissed = false; throw error; }
            updateMenuWarnings();
        },
        factorChanged: enabled => { twoFactor = enabled; updateMenuWarnings(); },
        openFolder: path => mounted && openFileBrowser(mounted, path).catch(error => notify(error)),
        failuresSeen: () => settings.failedLoginsSeen,
        markFailuresSeen: async time => {
            const value = settings, previous = value.failedLoginsSeen;
            value.failedLoginsSeen = time;
            try { await save(); } catch (error) { value.failedLoginsSeen = previous; throw error; }
        },
        failureNotifications: () => settings.failedLoginNotifications !== false,
        inactivityChanged: minutes => { trackActivity = minutes > 0; },
        loginExpiryDays: () => settings.loginExpiryDays ?? 7,
        saveLoginPreferences: async (days, enabled) => {
            const value = settings, previousDays = value.loginExpiryDays, previousNotifications = value.failedLoginNotifications;
            if (days !== (previousDays ?? 7)) value.loginExpiryDays = days;
            if (enabled) delete value.failedLoginNotifications; else value.failedLoginNotifications = false;
            try { await save(); }
            catch (error) {
                value.loginExpiryDays = previousDays;
                value.failedLoginNotifications = previousNotifications;
                throw error;
            }
        },
    });
}
type MenuCount = { count: number; label: string };
function accountActions(): [string, Parameters<typeof icon>[0], () => unknown, string?, MenuCount?][] {
    // Retained terminals count both tabs: lost plus closed archives.
    const count = unlistedTerminals().filter(info => !info.exited).length, retained = unlistedTerminals().length + terminalSessions.filter(info => info.closedAt).length, archived = settings.archivedWorkspaces?.length || 0;
    const actions: ReturnType<typeof accountActions> = [
        [t("app.settings"), 'Settings', openSettings],
        [t('security.title'), 'ShieldCheck', securityDialog, twoFactorWarning() ? t('security.publicAddressWarning') : ''],
        [t("shortcuts.title"), 'Keyboard', editShortcuts],
        [t("app.retainedTerminals"), 'SquareTerminal', retainedTerminals, terminalError || (count ? t(count === 1 ? 'app.retainedOne' : 'app.retainedMany', { count }) : ''), terminalLoaded && !terminalError ? { count: retained, label: t("app.retainedTerminalsCount", { count: retained }) } : undefined],
        [t("app.archivedWorkspaces"), 'Archive', archivedWorkspaces, '', { count: archived, label: t("app.archivedWorkspacesCount", { count: archived }) }],
        [t("app.about"), 'Info', openAbout, updates?.warning],
        [t("app.restartTuxee"), 'RefreshCw', restartTuxee], [t("app.logOut"), 'LogOut', logout]
    ];
    if (monitoring) actions.unshift([t("app.resourceMonitor"), 'Activity', () => monitoring?.open()]);
    actions.unshift([t('howto.title'), 'BookOpen', showHowTo]);
    return actions;
}
async function showHowTo() {
    const value = settings;
    const dialog = openHowTo(value.shortcuts);
    if (value.howToSeen) return;
    await new Promise<void>(resolve => dialog.addEventListener('close', () => resolve(), { once: true }));
    if (!loggedIn || settings !== value || value.howToSeen) return;
    value.howToSeen = true;
    try { await save(); }
    catch (error) { value.howToSeen = false; throw error; }
}
// Known counts, including zero, show a muted trailing number and name the item with its count.
function setMenuWarning(control: HTMLElement, label: string, warning: string, counted?: MenuCount) {
    control.querySelector('.menu-status')?.remove();
    control.removeAttribute('aria-description');
    control.title = counted?.label || label; control.setAttribute('aria-label', control.title);
    if (!warning && !counted) return;
    // Keep the warning and count together so labels keep their width.
    const status = el('span', 'menu-status'); status.setAttribute('aria-hidden', 'true');
    // Counts precede warnings so warning icons share the trailing edge.
    if (counted) status.append(el('span', 'menu-count', String(counted.count)));
    if (warning) {
        const badge = el('span', 'menu-warning');
        badge.append(icon('TriangleAlert')); status.append(badge);
        control.setAttribute('aria-description', warning); control.title += `: ${warning}`;
    }
    control.append(status);
}
function updateMenuWarnings() {
    if (!loggedIn) return;
    for (const [label, name, , warning, counted] of accountActions()) {
        const control = document.querySelector<HTMLElement>(`.start-menu .start-apps [data-action="${name}"]`);
        if (control) setMenuWarning(control, label, warning || '', counted);
    }
}
function startMenu(anchor: HTMLElement, compact: boolean) {
    const content = el('div', 'start-menu');
    content.dataset.edge = root.dataset.panelPosition;
    content.setAttribute('aria-label', t('app.tuxeeMenu'));
    const body = el('div', 'start-body');
    const apps = el('section', 'start-apps');
    const desktop = el('section', 'start-desktop');
    desktop.setAttribute('aria-label', t('commandShortcuts.favorites'));

    let close = () => {};
    const actionButton = (label: string, name: Parameters<typeof icon>[0], action: () => unknown) => {
        const item = button(label, name, () => { close(); return action(); });
        item.dataset.action = name;
        item.append(el('span', '', label)); item.setAttribute('role', 'menuitem');
        return item;
    };
    const footer = el('footer', 'start-footer');
    const account = el('div', 'start-user');
    const username = el('bdi', '', user.name);
    account.title = user.name;
    account.append(icon('UserRound'), username);
    const session = el('div', 'start-session');
    footer.append(account, session);
    for (const [label, name, action, warning, counted] of accountActions()) {
        const item = actionButton(label, name, action);
        if (name === 'RefreshCw' || name === 'LogOut') session.append(item);
        else { apps.append(item); setMenuWarning(item, label, warning || '', counted); }
    }
    const ws = current(), atCapacity = ws.panels.length >= MAX_PANELS;
    const favorites = el('div', 'start-favorites');
    const heading = el('div', 'start-favorites-heading');
    const addFavorite = button(t('commandShortcuts.add'), 'Plus', () => { close(); return editCommandShortcut(); });
    addFavorite.setAttribute('role', 'menuitem');
    addFavorite.disabled = (settings.commandShortcuts?.length || 0) >= 64;
    heading.append(el('strong', '', t('commandShortcuts.favorites')), addFavorite);
    const rows = el('div', 'start-favorite-rows');
    if (!settings.commandShortcuts?.length) rows.append(el('p', 'muted', t('commandShortcuts.empty')));
    const sorted = [...settings.commandShortcuts || []].sort((a, b) => a.name.localeCompare(b.name, locale()));
    for (const favorite of sorted) {
        const kind = favorite.path ? 'files' : 'terminal';
        const run = () => { close(); return addPanel(kind, defaultDirectory(ws), undefined, undefined, favorite); };
        const launch = button(favorite.name, kind === 'files' ? 'Folder' : 'SquareTerminal', run, 'command-shortcut-run');
        launch.append(el('span', '', favorite.name)); launch.dir = 'auto';
        launch.setAttribute('role', 'menuitem'); launch.disabled = atCapacity;
        launch.onpointerdown = event => beginDrag(event, kind, undefined, favorite);
        const actions = (anchor: HTMLElement, position?: { x: number; y: number }) => tabMenu(anchor, favorite.name, false, [
            [kind === 'files' ? t('files.open') : t('commandShortcuts.run'), kind === 'files' ? 'Folder' : 'Play', run, atCapacity],
            [t('commandShortcuts.edit'), 'Pencil', () => { close(); editCommandShortcut(settings.commandShortcuts!.indexOf(favorite)); }],
            [t('common.delete'), 'Trash2', () => { close(); return saveCommandShortcuts(settings.commandShortcuts!.filter(item => item !== favorite)); }],
        ], position);
        const menu = button(t('commandShortcuts.actions'), 'ChevronDown', () => actions(menu), 'component-menu');
        menu.setAttribute('role', 'menuitem'); menu.setAttribute('aria-haspopup', 'menu');
        const row = el('div', 'command-shortcut-row');
        bindContextMenu(row, position => actions(menu, position));
        row.append(launch, menu); rows.append(row);
    }
    favorites.append(heading, rows);
    desktop.append(favorites);
    bindContextMenu(desktop, position => tabMenu(addFavorite, t('commandShortcuts.favorites'), false, [
        [t('commandShortcuts.add'), 'Plus', () => { close(); return editCommandShortcut(); }, addFavorite.disabled],
    ], position));
    body.append(apps, desktop);
    content.append(body, footer);
    ({ close } = popover(anchor, content, anchor, { alignToPanel: true, fillWorkspace: compact }));
    void refreshTerminals();
    return close;
}
async function openAbout() {
    const content = el('div', 'about-content'), logo = el('img', 'about-logo');
    logo.src = settings.theme === 'light' ? verticalLogoLight : verticalLogo;
    logo.alt = t("app.tuxee");
    logo.width = logo.height = 192; logo.draggable = false;
    const status = el('p', 'muted', t("common.loading"));
    status.setAttribute('role', 'status');
    const table = el('table', 'about-details'), body = el('tbody');
    table.setAttribute('aria-label', t("app.systemInformation"));
    const versionRow = el('tr'), versionHeading = el('th', '', t("app.tuxeeVersion")), version = el('td', '', '—');
    versionHeading.scope = 'row'; versionRow.append(versionHeading, version); body.append(versionRow);
    const githubRow = el('tr'), githubHeading = el('th', '', t("app.github")), githubCell = el('td');
    const github = el('a', '', 'agent0ai/tuxee');
    github.dir = 'ltr'; github.href = 'https://github.com/agent0ai/tuxee'; github.target = '_blank'; github.rel = 'noopener noreferrer';
    githubHeading.scope = 'row'; githubCell.append(github); githubRow.append(githubHeading, githubCell);
    const websiteRow = el('tr'), websiteHeading = el('th', '', t("app.website")), websiteCell = el('td');
    const website = el('a', '', 'tuxee.dev');
    website.dir = 'ltr'; website.href = 'https://tuxee.dev'; website.target = '_blank'; website.rel = 'noopener noreferrer';
    websiteHeading.scope = 'row'; websiteCell.append(website); websiteRow.append(websiteHeading, websiteCell);
    table.append(body);
    content.append(logo, el('p', 'about-tagline muted', t("app.tagline")), table, status);
    const { dialog } = modal(t("app.aboutTuxee"), content);
    dialog.classList.add('about-modal');
    dialog.querySelector('h2')!.remove();
    const controller = new AbortController();
    dialog.addEventListener('close', () => controller.abort(), { once: true });
    if (updates) body.append(updates.view(controller.signal));
    body.prepend(githubRow, websiteRow);
    try {
        const info = await api<{ version: string; os: string; kernel: string; architecture: string; hostname: string; username: string; uid: number; home: string; shell: string }>('/system', 'GET', undefined, controller.signal);
        version.textContent = info.version || t("common.unavailable");
        for (const [label, value] of [
            [t("app.operatingSystem"), info.os], [t("app.kernel"), info.kernel],
            [t("app.architecture"), info.architecture], [t("app.serverName"), info.hostname],
            [t("app.user"), t("app.userIdentity", { name: info.username, uid: info.uid })], [t("app.homeDirectory"), info.home], [t("app.shell"), info.shell],
        ]) {
            const row = el('tr'), heading = el('th', '', label);
            heading.scope = 'row';
            row.append(heading, el('td', '', value || t("common.unavailable"))); body.append(row);
        }
        status.remove();
    } catch (error) {
        if (!controller.signal.aborted) {
            status.setAttribute('role', 'alert');
            status.textContent = error instanceof Error ? errorText(error) : t("app.systemInformationIsUnavailable");
        }
    }
}
async function retainedTerminals() {
    if (!await refreshTerminals()) throw new Error(terminalError || t("app.retainedUnavailable"));
    const content = el('div'), list = el('div', 'retained-list');
    const header = el('div', 'retained-header'), tabs = el('div', 'monitor-tabs');
    tabs.setAttribute('role', 'tablist'); tabs.setAttribute('aria-label', t("app.retainedTerminals"));
    let closed = false, busy = false;
    let displayed: TerminalInfo[] = [];
    // One row at a time shows the end of its terminal's text; the text stays cached while the dialog is open.
    let expanded: string | undefined;
    const texts = new Map<string, string>();
    const latest = (info: TerminalInfo) => Date.parse(info.closedAt || info.terminatedAt || info.foundDeadAt || info.startedAt || '') || 0;
    const activeTab = button('', undefined, () => select(false));
    const closedTab = button('', undefined, () => select(true));
    const all = button('', undefined, () => remove(displayed, true));
    all.dataset.action = 'all-terminals';
    for (const tab of [activeTab, closedTab]) { tab.setAttribute('role', 'tab'); tab.id = id(); tabs.append(tab); }
    list.id = id(); list.setAttribute('role', 'tabpanel');
    for (const tab of [activeTab, closedTab]) tab.setAttribute('aria-controls', list.id);
    tabs.onkeydown = event => {
        if (!busy && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) { event.preventDefault(); select(!closed); (closed ? closedTab : activeTab).focus(); }
    };
    header.append(tabs, all); content.append(header, list);
    const { close } = modal(t("app.retainedTerminals"), content);
    const previewRows = 100;
    const preview = (id: string) => {
        const box = el('div', 'retained-preview'), pre = archiveText(settings.terminalFontFamily || TERMINAL_FONT.family, settings.terminalFontSize ?? TERMINAL_FONT.size);
        pre.textContent = texts.get(id) ?? '';
        box.append(pre);
        return box;
    };
    // Keeps the anchor row where it is on screen while rows above it change height.
    const holdScroll = (anchor: Element, done: Promise<unknown>) => {
        const scroller = list.closest('.modal-body'), start = anchor.getBoundingClientRect().top;
        let running = true;
        const step = () => {
            if (scroller && anchor.isConnected) scroller.scrollTop += anchor.getBoundingClientRect().top - start;
            if (running) requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
        done.finally(() => { running = false; step(); });
    };
    const collapse = async (row: Element, ms: number) => {
        const box = row.querySelector<HTMLElement>('.retained-preview');
        row.querySelector('.retained-expand')?.setAttribute('aria-expanded', 'false');
        updateExpand(row);
        if (!box) return;
        if (ms) await box.animate([{ height: `${box.offsetHeight}px` }, { height: '0px' }], { duration: ms, easing: 'ease-in-out', fill: 'forwards' }).finished.catch(() => {});
        box.remove();
    };
    const updateExpand = (row: Element) => {
        const toggle = row.querySelector<HTMLButtonElement>('.retained-expand');
        if (!toggle) return;
        const label = t(toggle.getAttribute('aria-expanded') === 'true' ? 'term.hideContents' : 'term.showContents');
        toggle.title = label; toggle.setAttribute('aria-label', label);
    };
    const toggle = async (id: string, row: HTMLElement) => {
        const ms = duration(200);
        if (expanded === id) { expanded = undefined; collapse(row, ms); return; }
        expanded = id;
        const scroller = list.closest('.modal-body'), start = row.getBoundingClientRect().top;
        const collapsing = Promise.all([...list.querySelectorAll('.retained-row')].filter(other => other !== row).map(other => collapse(other, ms)));
        // Without animation the other previews are already gone: restore the row's place at once.
        if (!ms && scroller) scroller.scrollTop += row.getBoundingClientRect().top - start;
        else holdScroll(row, collapsing);
        row.querySelector('.retained-expand')!.setAttribute('aria-expanded', 'true'); updateExpand(row);
        const loaded = api<{ text?: string } | null>(`/terminals/${id}/archive?tail=${previewRows}`).then(archive => { texts.set(id, archive?.text ?? ''); });
        if (!texts.has(id)) await loaded;
        if (expanded !== id || !row.isConnected) return;
        const box = preview(id);
        row.append(box);
        const pre = box.querySelector('pre')!;
        pre.scrollTop = pre.scrollHeight;
        // Reveal a preview that opened below the visible part of the list; other rows never scroll it.
        const reveal = () => { if (expanded === id && box.isConnected) box.scrollIntoView({ block: 'nearest', behavior: ms ? 'smooth' : 'auto' }); };
        // After the other previews have collapsed, so holding the row's place cannot cancel the scroll.
        if (ms) Promise.all([box.animate([{ height: '0px' }, { height: `${box.offsetHeight}px` }], { duration: ms, easing: 'ease-in-out' }).finished, collapsing]).then(reveal, () => {});
        else reveal();
        // Live terminals keep writing; refresh the cached text shown first.
        await loaded;
        if (expanded === id && box.isConnected && pre.textContent !== texts.get(id)) { pre.textContent = texts.get(id)!; pre.scrollTop = pre.scrollHeight; }
    };
    const select = (value: boolean) => { closed = value; paint(); };
    const remove = async (entries: TerminalInfo[], bulk = false) => {
        if (busy || !entries.length) return;
        const deleting = closed;
        busy = true; paint();
        try {
            const action = t(deleting ? 'common.delete' : 'common.close');
            if (bulk || deleting) {
                if (!await confirmAction(t(deleting ? 'term.deleteArchives' : 'term.closeAll'), t(deleting ? 'term.deleteArchivesConfirm' : 'term.closeAllConfirm', { count: entries.length }), action)) return;
            } else if (!entries[0].exited && !await confirmAction(t("app.terminateTerminal"), t("terminal.stopNamed", { name: entries[0].name }), action)) return;
            let failure: unknown;
            for (const info of entries) {
                try { await api(`/terminals/${info.id}${deleting ? '/archive' : ''}`, 'DELETE'); }
                catch (error) { failure ??= error; }
            }
            if (!await refreshTerminals()) throw new Error(terminalError || t("app.retainedUnavailable"));
            updateMenuWarnings();
            if (failure) throw failure;
        } finally { busy = false; paint(); }
    };
    const paint = () => {
        const lost = unlistedTerminals(), archives = terminalSessions.filter(info => info.closedAt);
        for (const [tab, text, count, label] of [[activeTab, t('term.lostTab'), lost.length, t('term.lostTerminals', { count: lost.length })], [closedTab, t('term.closedTab'), archives.length, t('term.closedArchives', { count: archives.length })]] as const) {
            tab.replaceChildren(text, el('span', 'tab-count', String(count)));
            tab.title = label; tab.setAttribute('aria-label', label);
        }
        activeTab.setAttribute('aria-selected', String(!closed)); closedTab.setAttribute('aria-selected', String(closed));
        activeTab.tabIndex = closed ? -1 : 0; closedTab.tabIndex = closed ? 0 : -1;
        activeTab.disabled = closedTab.disabled = busy;
        list.setAttribute('aria-labelledby', (closed ? closedTab : activeTab).id);
        list.replaceChildren();
        const entries = displayed = (closed ? archives : lost).sort((a, b) => latest(b) - latest(a) || a.id.localeCompare(b.id));
        const label = t(closed ? 'term.deleteAll' : 'term.closeAll');
        all.title = label; all.setAttribute('aria-label', label);
        all.replaceChildren(icon(closed ? 'Trash2' : 'X'), el('span', '', t('term.all')));
        all.disabled = busy || !entries.length;
        if (!entries.length) list.append(el('p', 'muted', t(closed ? "term.noClosedTerminals" : "term.noLostTerminals")));
        for (const info of entries) {
            const row = el('div', 'retained-row'), text = el('div'), name = el('strong', 'retained-name');
            row.dataset.terminalId = info.id;
            const expand = button(t('term.showContents'), 'ChevronRight', () => toggle(info.id, row), 'retained-expand');
            expand.setAttribute('aria-expanded', String(expanded === info.id));
            const dot = el('span', 'retained-status'); dot.dataset.exited = String(info.exited); dot.setAttribute('aria-hidden', 'true');
            const title = el('span'), directory = el('bdi', 'retained-directory', info.directory); directory.dir = 'ltr';
            title.append(el('span', 'retained-label', info.name), ' ', directory);
            const timestamp = latest(info);
            if (timestamp) title.append(' ', el('bdi', 'retained-age', `• ${age(timestamp)}`));
            name.append(dot, title);
            const times = el('small', 'muted retained-times');
            const stamps = [
                [info.startedAt, 'term.startedAt'],
                info.closedAt ? [info.closedAt, 'term.closedAt'] : info.terminatedAt ? [info.terminatedAt, 'term.terminatedAt'] : [info.foundDeadAt, 'term.foundDeadAt'],
                [info.expiresAt, 'term.expiresAt'],
            ];
            for (const [value, key] of stamps) if (value) {
                if (times.childNodes.length) times.append(', ');
                times.append(el('bdi', '', t(key!, { time: `\u2068${formatDateTime(value)}\u2069` })));
            }
            text.append(name, times);
            if (!info.exited) text.append(el('small', 'muted', t("terminal.summary", { pid: info.pid, state: t(info.attached ? 'terminal.attached' : 'terminal.detached') })));
            const open = button(t('term.placeOnDesktop'), 'SquareArrowOutUpRight', () => {
                const panel = addPanel('terminal', info.directory, info);
                updateMenuWarnings(); close();
                const view = mounted?.items.get(panel.id)?.view;
                if (view instanceof TerminalView) return view.focus();
            });
            const action = button(t(closed ? 'common.delete' : 'common.close'), closed ? 'Trash2' : 'X', () => remove([info]));
            open.disabled = action.disabled = busy;
            row.append(expand, text, open, action); list.append(row);
            updateExpand(row);
            if (expanded === info.id && texts.has(info.id)) { const box = preview(info.id); row.append(box); requestAnimationFrame(() => { const pre = box.querySelector('pre')!; pre.scrollTop = pre.scrollHeight; }); }
        }
    };
    paint();
}

async function openSettings() {
    const content = el('form', 'form settings-form');
    const serverName = el('input');
    serverName.name = 'serverName';
    serverName.maxLength = 64;
    serverName.value = settings.serverName || '';
    serverName.placeholder = hostname;
    const label = el('label', 'field');
    label.append(el('span', 'settings-label', t("app.serverName")));
    label.append(serverName);
    const directory = el('input');
    directory.name = 'defaultDirectory'; directory.value = settings.defaultDirectory || '~';
    directory.maxLength = 4096; directory.autocomplete = 'off'; directory.spellcheck = false;
    const directoryLabel = el('label', 'field');
    directoryLabel.append(el('span', 'settings-label', t("app.defaultDirectory")), directory);
    const shell = el('input');
    shell.name = 'shellCommand'; shell.value = settings.shellCommand || 'bash';
    shell.maxLength = 4096; shell.autocomplete = 'off'; shell.spellcheck = false;
    const shellLabel = el('label', 'field');
    shellLabel.append(el('span', 'settings-label', t("app.shellCommand")), shell);
    const prompt = el('input'); prompt.type = 'checkbox'; prompt.name = 'useTuxeePrompt';
    prompt.setAttribute('role', 'switch'); prompt.checked = settings.useTuxeePrompt !== false;
    const promptLabel = el('label', 'settings-switch');
    promptLabel.append(prompt, el('span', '', t("app.useTuxeeShellPrompt")));
    const fontSize = el('select'); fontSize.name = 'terminalFontSize';
    fontSize.setAttribute('aria-label', t('settings.terminalFontSize'));
    const fontSizes = [...Array.from({ length: 19 }, (_, i) => i + 6), 26, 28, 32, 36, 40, 48, 56, 64, 80, 96, 128];
    const savedFontSize = settings.terminalFontSize ?? TERMINAL_FONT.size;
    if (!fontSizes.includes(savedFontSize)) fontSizes.push(savedFontSize);
    for (const size of fontSizes.sort((a, b) => a - b)) {
        const option = el('option', '', `${size}px`); option.value = String(size); fontSize.append(option);
    }
    fontSize.value = String(savedFontSize);
    const fontFamily = el('input'); fontFamily.name = 'terminalFontFamily';
    fontFamily.value = settings.terminalFontFamily || TERMINAL_FONT.family;
    fontFamily.maxLength = TERMINAL_FONT.maxFamilyLength; fontFamily.autocomplete = 'off'; fontFamily.spellcheck = false;
    fontFamily.setAttribute('aria-label', t('settings.terminalFont'));
    const resetFont = button(t('common.reset'), undefined, () => {
        fontSize.value = String(TERMINAL_FONT.size); fontFamily.value = TERMINAL_FONT.family; updateFont();
    });
    const updateFont = () => {
        const family = fontFamily.value.trim();
        fontFamily.setCustomValidity(family && !CSS.supports('font-family', family) ? t('backend.server.terminalFontFamilyInvalid', { max: TERMINAL_FONT.maxFamilyLength }) : '');
        resetFont.disabled = Number(fontSize.value) === TERMINAL_FONT.size && family === TERMINAL_FONT.family;
    };
    fontSize.onchange = fontFamily.oninput = updateFont; updateFont();
    const fontControls = el('div', 'terminal-font-controls'); fontControls.append(fontSize, fontFamily, resetFont);
    const fontField = el('fieldset', 'field terminal-font');
    fontField.append(el('legend', 'settings-label', t('settings.terminalFont')), fontControls);
    let markerColor = settings.serverColor || '';
    const defaultColor = getComputedStyle(document.documentElement).getPropertyValue('--line-solid').trim();
    const color = el('input');
    color.type = 'color'; color.id = 'server-color'; color.value = markerColor || defaultColor;
    const colorLabel = el('label', 'settings-label', t("app.colorMarker")); colorLabel.htmlFor = color.id;
    const reset = button(t("common.reset"), undefined, () => {
        markerColor = ''; color.value = defaultColor; reset.disabled = true; setColorMarker();
    });
    reset.disabled = !markerColor;
    color.oninput = () => { markerColor = color.value; reset.disabled = false; setColorMarker(markerColor); };
    const colors = el('div', 'settings-color'); colors.append(color, reset);
    const marker = el('div', 'field'); marker.append(colorLabel, colors);
    let positionDraft = settings.panelPosition || 'top', mobilePositionDraft = settings.mobilePanelPosition;
    const panelPosition = el('select'); panelPosition.name = 'panelPosition';
    const updatePositionOptions = () => {
        const compact = isCompact(); panelPosition.replaceChildren();
        for (const [value, text] of panelPositions(compact)) {
            const option = el('option', '', text); option.value = value; panelPosition.append(option);
        }
        panelPosition.value = compact ? mobilePositionDraft || (positionDraft === 'bottom' ? 'bottom' : 'top') : positionDraft;
    };
    panelPosition.onchange = () => {
        if (isCompact()) mobilePositionDraft = panelPosition.value as Settings['mobilePanelPosition'];
        else positionDraft = panelPosition.value as NonNullable<Settings['panelPosition']>;
    };
    updatePositionOptions();
    const positionLabel = el('label', 'field'); positionLabel.append(el('span', 'settings-label', t('settings.panelPosition')), panelPosition);
    const visuals = wallpaperSettings({ wallpaper: settings.wallpaper, transparency: settings.uiTransparency ?? 0 }, path => { dialog.close(); return mounted && openFileBrowser(mounted, path); });
    const terminalColors = { terminalBackground: settings.terminalBackground || '', terminalBackgroundLight: settings.terminalBackgroundLight || '' };
    const backgroundField = el('fieldset', 'field terminal-colors');
    backgroundField.append(el('legend', 'settings-label', t("app.terminalBackground")));
    const backgroundColumns = el('div', 'terminal-color-columns');
    for (const [key, label, fallback] of [
        ['terminalBackground', t("app.dark"), terminalTheme.background],
        ['terminalBackgroundLight', t("app.light"), '#f8f9fc']
    ] as const) {
        const background = el('input');
        background.type = 'color'; background.id = key; background.value = terminalColors[key] || fallback;
        const backgroundLabel = el('label', '', label); backgroundLabel.htmlFor = background.id;
        background.setAttribute('aria-label', t("settings.backgroundLabel", { theme: label }));
        const resetBackground = button(t("settings.backgroundReset", { theme: label.toLowerCase() }), undefined, () => {
            terminalColors[key] = ''; background.value = fallback; resetBackground.disabled = true;
        });
        resetBackground.textContent = t("common.reset"); resetBackground.disabled = !terminalColors[key];
        background.oninput = () => { terminalColors[key] = background.value; resetBackground.disabled = false; };
        const controls = el('div', 'settings-color'); controls.append(backgroundLabel, background, resetBackground);
        backgroundColumns.append(controls);
    }
    backgroundField.append(backgroundColumns);
    const retention = el('input'); retention.type = 'number'; retention.min = '0'; retention.max = '876000'; retention.step = '1'; retention.required = true;
    retention.name = 'closedTerminalHistoryHours'; retention.value = String(settings.closedTerminalHistoryHours ?? 168);
    const retentionLabel = el('label', 'field'); retentionLabel.append(el('span', 'settings-label', t("settings.closedTerminalHistory")), retention);
    const uploads = el('select');
    const uploadOptions = [...new Set([1, 2, 4, 8, 16, 32, 64, settings.uploadConcurrency ?? 4])].sort((a, b) => a - b);
    for (const n of uploadOptions) {
        const option = el('option', '', n === 4 ? t("settings.defaultUploadConcurrency", { count: n }) : String(n));
        option.value = String(n); uploads.append(option);
    }
    uploads.value = String(settings.uploadConcurrency ?? 4);
    const uploadsLabel = el('label', 'field'); uploadsLabel.append(el('span', 'settings-label', t("app.parallelUploads")), uploads);
    const tls = await api('/tls');
    const https = location.protocol === 'https:';
    const certificate = https && (tls.source === 'public' || tls.source === 'local') ? tls.source : undefined;
    const details = el('section', 'tls-status');
    details.append(el('h3', '', t("app.connection")), el('p', '', !https ? t("app.plainHTTP") : certificate === 'public' ? t("settings.certificateExpiry", { date: formatDateTime(tls.expires) }) : certificate === 'local' ? t("app.encryptedWithALocalCertificate") : t("app.encryptedHTTPS")));
    if (certificate === 'local') {
        const link = el('a', 'text-link', t("app.downloadLocalCACertificate"));
        link.href = 'api/tls/ca';
        link.download = 'tuxee-local-ca.crt';
        details.append(link);
    }
    if (certificate && tls.error)
        details.append(el('p', 'muted', errorText(tls)));
    // The standalone recovery page confirms before changing anything.
    const factoryReset = el('section', 'settings-reset');
    factoryReset.append(el('h3', '', t('settings.reset')), el('p', 'muted', t('settings.factoryResetDescription')),
        button(t('settings.factoryReset'), undefined, () => location.assign('reset'), 'settings-factory-reset'));
    const submit = button(t("common.save"));
    submit.type = 'submit'; submit.className = 'primary';
    const actions = el('div', 'actions'); actions.append(submit);
    content.append(label, marker, positionLabel, ...(isCompact() ? [] : [el('hr'), visuals.field]), el('hr'), shellLabel, promptLabel, fontField, backgroundField, directoryLabel, retentionLabel, el('hr'), uploadsLabel, el('hr'), details, el('hr'), factoryReset);
    const dialog = modal(t("app.settings"), content);
    dialog.setFooter(actions);
    window.addEventListener('resize', updatePositionOptions);
    dialog.dialog.addEventListener('close', () => { setColorMarker(settings.serverColor); applyVisuals(settings.wallpaper, settings.uiTransparency); window.removeEventListener('resize', updatePositionOptions); }, { once: true });
    content.onsubmit = async event => {
        event.preventDefault();
        if (submit.disabled) return;
        submit.disabled = true;
        const previous = settings.serverName;
        const previousColor = settings.serverColor;
        const previousPosition = settings.panelPosition;
        const previousMobilePosition = settings.mobilePanelPosition;
        const previousUploads = settings.uploadConcurrency;
        const previousRetention = settings.closedTerminalHistoryHours;
        const previousBackground = settings.terminalBackground;
        const previousLightBackground = settings.terminalBackgroundLight;
        const previousFontSize = settings.terminalFontSize;
        const previousFontFamily = settings.terminalFontFamily;
        const previousDirectory = settings.defaultDirectory;
        const previousShell = settings.shellCommand, previousPrompt = settings.useTuxeePrompt;
        const previousWallpaper = settings.wallpaper, previousTransparency = settings.uiTransparency;
        settings.serverName = serverName.value.trim();
        settings.serverColor = markerColor;
        settings.panelPosition = positionDraft;
        settings.mobilePanelPosition = mobilePositionDraft;
        settings.uploadConcurrency = Number(uploads.value);
        settings.closedTerminalHistoryHours = Number(retention.value);
        settings.terminalFontSize = Number(fontSize.value);
        settings.terminalFontFamily = fontFamily.value.trim();
        settings.defaultDirectory = directory.value || '~';
        settings.shellCommand = shell.value.trim() || 'bash'; settings.useTuxeePrompt = prompt.checked;
        Object.assign(settings, terminalColors);
        const draft = visuals.values();
        settings.wallpaper = draft.wallpaper; settings.uiTransparency = draft.transparency || undefined;
        serverName.value = settings.serverName;
        try {
            await save();
            for (const workspace of warmWorkspaces.values()) for (const { view } of workspace.items.values()) {
                if (view instanceof TerminalView) view.setFont(settings.terminalFontSize, settings.terminalFontFamily || TERMINAL_FONT.family);
            }
            setUploadConcurrency(settings.uploadConcurrency); updateTitle(); dialog.close();
            if (settings.panelPosition !== previousPosition || settings.mobilePanelPosition !== previousMobilePosition) renderChrome();
        }
        catch (error) {
            settings.serverName = previous; settings.serverColor = previousColor; settings.panelPosition = previousPosition; settings.mobilePanelPosition = previousMobilePosition; settings.uploadConcurrency = previousUploads; settings.closedTerminalHistoryHours = previousRetention; settings.terminalBackground = previousBackground; settings.terminalBackgroundLight = previousLightBackground; settings.terminalFontSize = previousFontSize; settings.terminalFontFamily = previousFontFamily; settings.defaultDirectory = previousDirectory; settings.shellCommand = previousShell; settings.useTuxeePrompt = previousPrompt; settings.wallpaper = previousWallpaper; settings.uiTransparency = previousTransparency;
            applyVisuals(previousWallpaper, previousTransparency);
            notify(error, content);
        }
        finally { submit.disabled = false; }
    };
}
async function restartTuxee() {
    for (const value of warmWorkspaces.values()) if (!await canLeave(value)) return;
    if (!await confirmAction(t("app.restartConfirmationTitle"), t("app.restartConsequences"), t("app.restartTuxee"))) return;
    await save();
    try { await api('/restart', 'POST', {}); }
    catch (error) {
        if (error instanceof APIError && error.status === 403 && error.command) {
            const content = el('div');
            content.append(el('p', '', error.message), el('p', 'muted', t("app.restartPermissionHint")));
            content.append(el('code', 'update-command', error.command));
            modal(t("app.cannotRestartTuxee"), content);
            return;
        }
        throw error;
    }
    window.dispatchEvent(new Event('tuxee-connection-lost'));
}
async function logout() {
    for (const value of warmWorkspaces.values()) if (!await canLeave(value)) return;
    await save();
    if (loggingOut) return;
    loggingOut = true;
    try {
        await api('/logout', 'POST', {});
        showLogin();
    } finally { loggingOut = false; }
}
let resizeTimer: ReturnType<typeof setTimeout>;
window.addEventListener('resize', () => {
    windowAnimations.forEach(cancel => cancel());
    warmWorkspaces.forEach(value => value.items.forEach(item => item.node.getAnimations().forEach(a => { if (!item.node.dataset.closing) a.cancel(); })));
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => { if (loggedIn && !dragging) render(); }, 100);
});
function viewport() {
    // Keyboard shrink affects layout; intentional pinch zoom must not resize the workspace.
    const height = visualViewport ? visualViewport.height * visualViewport.scale : innerHeight;
    document.documentElement.style.setProperty('--viewport-height', `${height}px`);
}
window.addEventListener('resize', viewport);
visualViewport?.addEventListener('resize', viewport);
viewport();
// Only defined Tuxee menus, editable text, terminals, links and selected text keep a right-click menu.
document.addEventListener('contextmenu', event => {
    if (event.defaultPrevented) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), .xterm, a[href]')) return;
    const selection = getSelection();
    if (selection && !selection.isCollapsed && target && selection.containsNode(target, true)) return;
    event.preventDefault();
});
document.addEventListener('visibilitychange', () => { void refreshTerminals(); });
window.addEventListener('focus', () => { void refreshTerminals(); });
window.addEventListener('pagehide', () => { disconnectEvents?.(); disposeShortcuts(); clearFileCut(); audio.available(false); updates?.dispose(); inbox?.dispose(); connection?.dispose(); stopTerminalPolling(); monitoring?.dispose(); disposeViews(); cancelTransfers(); });
connection = new BackendConnection(async (session, signal) => {
    trackActivity = session.trackActivity === true;
    if (!loggedIn) await load(signal);
    // A configuration reset replaced this account's state; never save this tab's stale layout.
    else if ((session.reset ?? '') !== resetEpoch) location.reload();
    else if (session.uid === user.uid && (!session.language || session.language === translations().language)) setCSRF(session.csrf);
    else showLogin();
}, () => {
    if (loggingOut) return;
    showLogin();
});
