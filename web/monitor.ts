import { errorText, t } from './i18n';
import { api, button, el, icon, modal, size } from './ui';
import { id, type MonitoringPreferences } from './model';
import { compactNumber, compactSize } from './monitor-values';
import { Processes } from './processes';

type Capacity = { total: number; used: number; available: number; percent: number | null; cache?: number; external?: number };
type Disk = Partial<Capacity> & { path: string; device: string; type: string };
type Network = { name: string; state: string; received: number; sent: number; receiveRate: number | null; sendRate: number | null };
type Snapshot = { time: string; scope: 'host' | 'container'; cpu: { percent: number | null; cores: number }; memory: Capacity | null; swap: Capacity | null; disks: Disk[]; networks: Network[] };
type Metric = { label: string; kind: 'cpu' | 'memory' | 'disk' | 'network'; percent?: number | null; value: string; detail: string; extra?: string; cache?: { percent: number; text: string }; external?: { percent: number; local: string; text: string }; network?: { uploadText: string; downloadText: string } };
const allNetworks = '/all', maxDevices = 8;
const networkLabel = (name: string) => name === allNetworks ? t('network.net') : name;
const defaults: MonitoringPreferences = { cpu: true, memory: true, swap: false, disks: ['/'], networks: [allNetworks], interval: 2 };
const percentage = (value?: number | null) => value == null ? '—' : `${compactNumber(value)}%`;
const rate = (value: number | null | undefined) => value == null ? '—' : `${size(value, 1000)}/s`;

export class Monitoring {
    private preferences: MonitoringPreferences;
    private data?: Snapshot;
    private error = '';
    private timer?: ReturnType<typeof setTimeout>;
    private request?: AbortController;
    private events = new AbortController();
    private header?: HTMLButtonElement;
    private verticalHeader = false;
    private headerSize = new ResizeObserver(() => this.fitSummary());
    private dialog?: HTMLDialogElement;
    private details?: HTMLElement;
    private configuring = false;
    private processes?: Processes;
    private showingProcesses = false;

    constructor(preferences: MonitoringPreferences | undefined, private save: (value: MonitoringPreferences) => Promise<void>) {
        this.preferences = structuredClone(preferences || defaults);
        document.addEventListener('visibilitychange', () => this.poll(), { signal: this.events.signal });
        this.poll();
    }
    get displayed() { return !this.preferences.hidden; }
    async setDisplayed(displayed: boolean) {
        const preferences = { ...this.preferences, hidden: !displayed };
        await this.save(preferences);
        this.preferences = preferences;
        this.paint();
        void this.poll();
    }
    private async poll() {
        clearTimeout(this.timer); this.request?.abort();
        if (this.events.signal.aborted || document.hidden || (!this.displayed && !this.dialog?.isConnected)) return;
        const request = this.request = new AbortController();
        try {
            const data = await api<Snapshot>('/metrics', 'GET', undefined, request.signal);
            if (request.signal.aborted) return;
            this.data = data; this.error = '';
        }
        catch (error) { if (request.signal.aborted) return; this.error = error instanceof Error ? errorText(error) : t("monitor.unavailable"); }
        if (request.signal.aborted || this.events.signal.aborted) return;
        this.paint();
        this.timer = setTimeout(() => this.poll(), this.preferences.interval * 1000);
    }
    summary(vertical = false): HTMLButtonElement {
        this.verticalHeader = vertical;
        const control = button(t("app.resourceMonitor"), undefined, () => this.open(), 'monitor-summary');
        control.setAttribute('aria-haspopup', 'dialog');
        this.header = control;
        this.headerSize.disconnect(); this.headerSize.observe(control);
        this.paintSummary(control);
        return control;
    }
    private metrics(): Metric[] {
        const data = this.error ? undefined : this.data, prefs = this.preferences, items: Metric[] = [];
        if (prefs.cpu) items.push({ label: t("monitor.cpu"), kind: 'cpu', percent: data?.cpu.percent, value: percentage(data?.cpu.percent), detail: data ? t("monitor.cores", { count: Number(data.cpu.cores.toFixed(2)) }) : t("common.unavailable") });
        const memory = (label: string, value: Capacity | null | undefined): Metric => {
            if (!value) return { label, kind: 'memory', value: compactSize(undefined, 1024), detail: t("common.unavailable") };
            const used = value.used + (value.external ?? 0);
            return {
                label, kind: 'memory', percent: value.percent, value: value.total === 0 ? t("monitor.off") : compactSize(used, 1024),
                detail: t("monitor.used", { used: size(used), total: size(value.total) }),
                extra: t("monitor.available", { size: size(value.available) }),
                external: value.external ? {
                    percent: value.external / value.total * 100,
                    local: t("monitor.localMemory", { size: size(value.used) }),
                    text: t("monitor.externalMemory", { size: size(value.external) }),
                } : undefined,
                cache: value.cache != null ? { percent: value.total > 0 ? value.cache / value.total * 100 : 0, text: t("monitor.cache", { size: size(value.cache) }) } : undefined,
            };
        };
        if (prefs.memory) items.push(memory(t('monitor.ram'), data?.memory));
        if (prefs.swap) items.push(memory(t('monitor.swapLabel'), data?.swap));
        for (const path of prefs.disks) {
            const disk = data?.disks.find(disk => disk.path === path);
            items.push({ label: path === '/' ? t("monitor.disk") : path, kind: 'disk', percent: disk?.percent, value: compactSize(disk?.used), detail: disk?.total ? `${size(disk.used, 1000)} / ${size(disk.total, 1000)}` : t("common.unavailable"), extra: disk?.total ? t("monitor.diskAvailable", { size: size(disk.available, 1000), type: disk.type }) : undefined });
        }
        for (const name of prefs.networks) {
            const network = data?.networks.find(network => network.name === name);
            const downloadText = compactSize(network?.receiveRate), uploadText = compactSize(network?.sendRate);
            items.push({ label: networkLabel(name), kind: 'network', value: `↓${downloadText} ↑${uploadText}`, detail: network ? t("monitor.networkRates", { download: rate(network.receiveRate), upload: rate(network.sendRate) }) : t("common.unavailable"), extra: network ? t("monitor.networkTotal", { received: size(network.received, 1000), sent: size(network.sent, 1000), state: networkState(network.state) }) : undefined, network: { uploadText, downloadText } });
        }
        return items;
    }
    private reading(value: string) {
        const reading = el('strong', 'monitor-value'), parts = value.match(/^(\d+(?:\.\d)?)([%BKMGTPEZ])$/);
        if (parts) reading.append(el('span', 'monitor-number', parts[1]), el('span', 'monitor-unit', parts[2]));
        else reading.textContent = value;
        return reading;
    }
    private widget(metric: Metric, detailed = false) {
        const chip = el('span', 'monitor-chip'), text = el('span', 'monitor-chip-text');
        chip.dataset.kind = metric.kind;
        text.append(el(detailed ? 'h3' : 'span', 'monitor-label', metric.label));
        if (metric.network) {
            const reading = el('span', 'monitor-network-value');
            reading.setAttribute('aria-label', metric.detail);
            for (const direction of ['download', 'upload'] as const) {
                const value = el('span', `monitor-${direction}`), arrow = icon(direction === 'download' ? 'MoveDown' : 'MoveUp');
                arrow.setAttribute('viewBox', '6 0 12 24');
                arrow.setAttribute('aria-hidden', 'true');
                value.append(arrow, this.reading(metric.network[`${direction}Text`])); reading.append(value);
            }
            text.append(reading);
        } else {
            const gauge = el('span', 'monitor-gauge');
            gauge.style.setProperty('--usage', String(metric.percent ?? 0));
            gauge.style.setProperty('--external', String(metric.external?.percent ?? 0));
            gauge.style.setProperty('--cache', String(metric.cache?.percent ?? 0));
            gauge.setAttribute('aria-hidden', 'true'); chip.append(gauge);
            const reading = this.reading(metric.value);
            if (detailed && metric.cache) reading.title = t("monitor.estimatedNonReclaimableMemory");
            text.append(reading);
        }
        chip.append(text);
        return chip;
    }
    private paintSummary(control: HTMLButtonElement) {
        const metrics = this.metrics();
        control.hidden = !this.displayed;
        control.replaceChildren();
        control.dataset.state = this.error ? 'error' : this.data ? 'ready' : 'loading';
        control.title = this.error || metrics.map(item => [
            `${item.label}: ${item.kind === 'cpu' ? item.value : item.detail}`,
            item.external?.local, item.cache?.text, item.external?.text,
        ].filter(Boolean).join(' · ')).join(' · ') || t("app.resourceMonitor");
        control.setAttribute('aria-description', control.title);
        const strip = el('span', 'monitor-strip');
        const visible = this.verticalHeader || innerWidth > 1100 ? 4 : 3;
        for (const item of metrics.slice(0, visible)) strip.append(this.widget(item));
        if (!metrics.length) strip.append(icon('Activity'));
        if (metrics.length > visible) strip.append(el('span', 'monitor-more', `+${metrics.length - visible}`));
        control.append(strip);
        this.fitSummary();
    }
    private fitSummary() {
        const strip = this.header?.querySelector<HTMLElement>('.monitor-strip');
        if (!this.verticalHeader || !strip?.clientWidth) return;
        // Keep fixed reading slots stable, but fit wider system fonts inside the sidebar.
        strip.style.removeProperty('--monitor-scale');
        if (strip.scrollWidth > strip.clientWidth)
            strip.style.setProperty('--monitor-scale', String((strip.clientWidth - 1) / strip.scrollWidth));
    }
    private paint() {
        if (this.header?.isConnected) this.paintSummary(this.header);
        if (this.details?.isConnected && !this.configuring && !this.showingProcesses) this.paintDetails();
    }
    private paintDetails() {
        const content = this.details!;
        content.replaceChildren();
        if (this.error) { const error = el('p', 'monitor-error', this.error); error.setAttribute('role', 'alert'); content.append(error); }
        const grid = el('div', 'monitor-grid');
        for (const item of this.metrics()) {
            const card = el('section', 'monitor-card');
            card.append(this.widget(item, true), el('p', '', item.detail));
            if (item.cache) {
                const breakdown = el('div', 'monitor-breakdown');
                const cache = el('span', 'monitor-cache', item.cache.text);
                cache.title = t("monitor.estimatedReclaimableMemory");
                if (item.external) breakdown.append(el('span', 'monitor-local', item.external.local));
                breakdown.append(cache);
                if (item.external) breakdown.append(el('span', 'monitor-external', item.external.text));
                if (item.extra) breakdown.append(el('span', 'muted', item.extra));
                card.append(breakdown);
            } else if (item.extra) card.append(el('small', 'muted', item.extra));
            grid.append(card);
        }
        if (!grid.childElementCount) grid.append(el('p', 'muted', t("monitor.noMetricsSelected")));
        content.append(grid);
    }
    open() {
        if (this.dialog?.isConnected) { this.dialog.focus(); return; }
        this.configuring = false; this.showingProcesses = false;
        const content = el('div', 'monitor-content'), controls = el('div');
        const display = el('label', 'monitor-display'), toggle = el('input'), error = el('p', 'monitor-error');
        toggle.type = 'checkbox'; toggle.setAttribute('role', 'switch'); toggle.checked = this.displayed;
        display.append(el('span', '', t("monitor.displayResourceMonitorWidget")), toggle);
        error.setAttribute('role', 'alert'); controls.append(display, error);
        const resourcePanel = el('section'), processPanel = el('section');
        this.details = el('div', 'monitor-content'); resourcePanel.append(controls, this.details);
        processPanel.hidden = true; content.append(resourcePanel, processPanel);
        const { dialog, setFooter } = modal(t("app.resourceMonitor"), content);
        this.dialog = dialog; dialog.classList.add('monitor-modal');
        const tabs = el('div', 'monitor-tabs'); tabs.setAttribute('role', 'tablist'); tabs.setAttribute('aria-label', t("app.resourceMonitor"));
        const resources = button(t("monitor.resources"), undefined, () => selectTab(false));
        const processes = button(t("monitor.processes"), undefined, () => selectTab(true));
        for (const [tab, panel] of [[resources, resourcePanel], [processes, processPanel]]) {
            tab.id = id(); panel.id = id(); tab.setAttribute('role', 'tab'); panel.setAttribute('role', 'tabpanel');
            tab.setAttribute('aria-controls', panel.id); panel.setAttribute('aria-labelledby', tab.id); tabs.append(tab);
        }
        resources.setAttribute('aria-selected', 'true'); processes.setAttribute('aria-selected', 'false');
        tabs.onkeydown = event => { if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') { event.preventDefault(); selectTab(!this.showingProcesses); (this.showingProcesses ? processes : resources).focus(); } };
        content.prepend(tabs);
        const selectTab = (show: boolean) => {
            if (show === this.showingProcesses) return;
            this.showingProcesses = show;
            resources.setAttribute('aria-selected', String(!show)); processes.setAttribute('aria-selected', String(show));
            resources.tabIndex = show ? -1 : 0; processes.tabIndex = show ? 0 : -1;
            resourcePanel.hidden = show; processPanel.hidden = !show; cog.hidden = show;
            dialog.classList.toggle('monitor-processes', show);
            if (show) {
                if (!this.processes) { this.processes = new Processes(); processPanel.append(this.processes.element); void this.processes.load(); }
            } else this.paintDetails();
        };
        processes.tabIndex = -1;
        const cog = button(t("monitor.configureResourceMonitor"), 'Settings', () => {
            this.configuring = !this.configuring;
            controls.hidden = this.configuring; tabs.hidden = this.configuring;
            cog.replaceChildren(icon(this.configuring ? 'ArrowLeft' : 'Settings'));
            cog.setAttribute('aria-label', this.configuring ? t("monitor.backToResourceMonitor") : t("monitor.configureResourceMonitor"));
            cog.title = cog.getAttribute('aria-label')!;
            if (this.configuring) this.configure(() => { setFooter(); this.configuring = false; controls.hidden = false; tabs.hidden = false; cog.replaceChildren(icon('Settings')); cog.setAttribute('aria-label', t("monitor.configureResourceMonitor")); cog.title = t("monitor.configureResourceMonitor"); this.paint(); cog.focus(); }, setFooter);
            else { setFooter(); this.paintDetails(); }
        });
        toggle.onchange = async () => {
            toggle.disabled = cog.disabled = true; error.textContent = '';
            try {
                await this.setDisplayed(toggle.checked);
            } catch (value) {
                toggle.checked = this.displayed;
                error.textContent = value instanceof Error ? errorText(value) : t("monitor.cannotSaveResourceMonitor");
            } finally { toggle.disabled = cog.disabled = false; }
        };
        dialog.querySelector('.modal-head')!.insertBefore(cog, dialog.querySelector('.modal-head button'));
        dialog.addEventListener('close', () => { this.processes?.dispose(); this.processes = undefined; this.showingProcesses = false; this.details = undefined; this.dialog = undefined; if (!this.displayed) this.poll(); }, { once: true });
        this.paintDetails(); this.poll();
    }
    private configure(done: () => void, setFooter: ReturnType<typeof modal>['setFooter']) {
        const draft = structuredClone(this.preferences), form = el('form', 'monitor-config'), content = this.details!;
        const section = (title: string) => { const group = el('fieldset'); group.append(el('legend', '', title)); form.append(group); return group; };
        const choice = (group: HTMLElement, label: string, checked: boolean, change: (checked: boolean) => void, detail = '') => {
            const row = el('label', 'monitor-choice'), input = el('input'), text = el('span');
            input.type = 'checkbox'; input.checked = checked; input.setAttribute('aria-label', label); input.onchange = () => change(input.checked);
            text.append(el('span', '', label)); if (detail) text.append(el('small', 'muted', detail));
            row.append(input, text); group.append(row);
        };
        const system = section(t("monitor.system"));
        for (const [key, label] of [['cpu', t("monitor.cpu")], ['memory', t("monitor.ram")], ['swap', t("monitor.swap")]] as const) choice(system, label, draft[key], checked => { draft[key] = checked; });
        const disks = section(t("monitor.disks"));
        const select = (key: 'disks' | 'networks', value: string, checked: boolean) => { draft[key] = checked ? [...draft[key], value] : draft[key].filter(item => item !== value); };
        for (const path of new Set([...(this.data?.disks.map(disk => disk.path) || []), ...draft.disks])) {
            const disk = this.data?.disks.find(disk => disk.path === path);
            choice(disks, path, draft.disks.includes(path), checked => select('disks', path, checked), disk ? `${disk.type} · ${disk.total ? size(disk.total, 1000) : t("common.unavailable")}` : t("common.unavailable"));
        }
        const networks = section(t("monitor.networks"));
        for (const name of new Set([allNetworks, ...(this.data?.networks.map(network => network.name) || []), ...draft.networks])) {
            const network = this.data?.networks.find(network => network.name === name);
            choice(networks, networkLabel(name), draft.networks.includes(name), checked => select('networks', name, checked), name === allNetworks ? t("monitor.allInterfaces") : network ? networkState(network.state) : t('common.unavailable'));
        }
        const field = el('label', 'field', t("common.refresh")), interval = el('select'); interval.setAttribute('aria-label', t("monitor.resourceMonitorRefresh"));
        for (const seconds of [2, 5, 10]) { const option = el('option', '', t("monitor.seconds", { count: seconds })); option.value = String(seconds); interval.append(option); }
        interval.value = String(draft.interval); field.append(interval); form.append(field);
        const error = el('p', 'monitor-error'), actions = el('div', 'actions'), submit = button(t("monitor.saveResourceMonitor"), undefined, undefined, 'primary');
        error.setAttribute('role', 'alert'); submit.type = 'submit';
        actions.append(button(t("common.cancel"), undefined, done), submit); form.append(error);
        setFooter(actions, form);
        form.onsubmit = async event => {
            event.preventDefault(); error.textContent = ''; submit.disabled = true;
            try {
                if (draft.disks.length > maxDevices || draft.networks.length > maxDevices) throw new Error(t("monitor.deviceSelectionLimit", { maxDisks: maxDevices, maxNetworks: maxDevices }));
                draft.interval = Number(interval.value); await this.save(draft); this.preferences = draft; done(); this.poll();
            } catch (value) { error.textContent = value instanceof Error ? errorText(value) : t("monitor.cannotSaveResourceMonitor"); }
            finally { submit.disabled = false; }
        };
        content.replaceChildren(form);
    }
    dispose() { this.headerSize.disconnect(); this.processes?.dispose(); this.processes = undefined; this.events.abort(); clearTimeout(this.timer); this.request?.abort(); this.dialog?.close(); }
}

function networkState(state?: string) {
    const keys: Record<string, string> = { up: 'network.up', down: 'network.down', unknown: 'network.unknown', dormant: 'network.dormant', lowerlayerdown: 'network.lowerlayerdown', testing: 'network.testing', notpresent: 'network.notpresent' };
    return t(keys[state || 'unknown'] || 'network.unknown');
}
