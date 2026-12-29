import { api, button, confirmAction, el, icon, modal, notify } from './ui';
import { t, errorText, formatDateTime } from './i18n';
import './security.css';

type Factor = { enabled: boolean; recoveryRemaining: number; recoveryCodes?: string[] };
type Protection = {
    passwordAttempts: number; challengeAttempts: number; challengeMinutes: number; factorFailures: number; cooldownMinutes: number;
    dummyChallenges: boolean; showTimeouts: boolean;
};
type Network = { allowedNetworks: string[]; trustedProxies: string[] };
type Warning = {
    shown: () => boolean;
    dismiss: () => Promise<void>;
    factorChanged: (enabled: boolean) => void;
    openFolder: (path: string) => unknown;
    failuresSeen: () => string | undefined;
    markFailuresSeen: (time: string) => Promise<void>;
    failureNotifications: () => boolean;
    loginExpiryDays: () => number;
    saveLoginPreferences: (days: number, notifications: boolean) => Promise<void>;
    inactivityChanged: (minutes: number) => void;
};
type ActiveLogin = { id: string; created: string; expires?: string; ip: string; agent: string; current: boolean };
type LoginEvent = { time: string; name: string; ip?: string; agent?: string; detail?: string };
type History = { history?: LoginEvent[]; historyDays?: number; historyTotals?: Record<string, number>; historyTruncated?: boolean; historyVersion?: string };
type Logins = History & { logins?: ActiveLogin[]; logs?: string };
type Status = { user: Factor; canAdmin: boolean; clientIP: string; protection?: Protection; protectionDefaults?: Protection; protectionMaxima?: Protection; network?: Network; networkRecoveryCommand?: string; logs?: string; globalLogs?: string; logins?: ActiveLogin[]; inactivityMinutes: number } & History;

// A short product and system name; the full user agent stays in the tooltip.
function browserName(agent: string) {
    const product = /(Edg|OPR|SamsungBrowser|Firefox|FxiOS|CriOS|Chrome)\/(\d+)/.exec(agent) || (/Safari\//.test(agent) ? /(Version)\/(\d+)/.exec(agent) : null);
    const names: Record<string, string> = { Edg: 'Edge', OPR: 'Opera', SamsungBrowser: 'Samsung Internet', FxiOS: 'Firefox', CriOS: 'Chrome', Version: 'Safari' };
    const system = /Android/.test(agent) ? 'Android' : /iPhone|iPad|iPod/.test(agent) ? 'iOS' : /Windows/.test(agent) ? 'Windows' : /CrOS/.test(agent) ? 'ChromeOS' : /Mac OS X|Macintosh/.test(agent) ? 'macOS' : /Linux/.test(agent) ? 'Linux' : '';
    if (!product) return agent;
    return `${names[product[1]] || product[1]} ${product[2]}${system ? ' · ' + system : ''}`;
}

const field = (key: string, input: HTMLInputElement | HTMLTextAreaElement, vars?: Parameters<typeof t>[1]) => {
    const label = el('label', 'field'); label.append(el('span', '', t(key, vars)), input); return label;
};
const password = () => { const input = el('input'); input.type = 'password'; input.autocomplete = 'current-password'; input.name = 'password'; input.required = true; return input; };
const code = () => { const input = el('input'); input.name = 'code'; input.autocomplete = 'one-time-code'; input.required = true; input.spellcheck = false; input.autocapitalize = 'off'; return input; };

// Resolves to the seconds the server grants an open Security modal, or 0 when cancelled.
function authenticateSecurity(): Promise<number> {
    return new Promise(resolve => {
        const form = el('form', 'security-settings security-form'), pass = password(), otp = code();
        const notice = el('p', 'error'); notice.setAttribute('role', 'alert');
        const { dialog, close, setFooter } = modal(t('security.title'), form);
        const controller = new AbortController();
        const next = button(t('common.continue'), undefined, undefined, 'primary');
        next.type = 'submit';
        const actions = el('div', 'actions'); actions.append(button(t('common.cancel'), undefined, close), next);
        setFooter(actions, form);
        let challenge = '';
        dialog.addEventListener('close', () => {
            controller.abort(); form.replaceChildren(); resolve(0);
        }, { once: true });
        form.append(field('login.password', pass), notice);
        pass.focus();
        form.onsubmit = async event => {
            event.preventDefault();
            if (next.disabled) return;
            next.disabled = true;
            notice.textContent = '';
            const input = challenge ? { challenge, code: otp.value } : { password: pass.value };
            pass.value = ''; otp.value = '';
            try {
                const result = await api<{ authorized?: boolean; remaining?: number; challenge?: string }>('/security/unlock', 'POST', input, controller.signal);
                if (!dialog.open) return;
                if (result.authorized) { resolve(result.remaining || 0); close(); return; }
                if (!result.challenge) throw Error(t('common.failed'));
                challenge = result.challenge;
                otp.inputMode = 'numeric'; otp.pattern = '[0-9]{6}'; otp.maxLength = 6;
                form.replaceChildren(field('security.authenticatorCode', otp), notice);
                otp.focus();
            } catch (error) {
                if (!controller.signal.aborted) notice.textContent = errorText(error);
            } finally { next.disabled = false; }
        };
    });
}

// Reopening shortly after closing resumes the server grant without a password;
// an open modal returns to the password prompt when its grant runs out.
const loginsRefreshMs = 5000;

export async function openSecurity(warning: Warning, resume = true) {
    const resumed = resume ? await api<{ authorized: boolean; remaining: number }>('/security/open', 'POST', {}) : undefined;
    const remaining = resumed?.authorized ? resumed.remaining : await authenticateSecurity();
    if (!remaining) return;
    const status = await api<Status>('/security');
    const content = el('div', 'security-settings'), tabs = el('div', 'monitor-tabs'), panel = el('div');
    const controller = new AbortController();
    tabs.setAttribute('role', 'tablist'); tabs.setAttribute('aria-label', t('security.title'));
    panel.id = 'security-panel'; panel.setAttribute('role', 'tabpanel');
    content.append(tabs, panel);
    const dialog = modal(t('security.title'), content);
    let expired = false;
    // Fire a second early so the prompt never trails the server's expiry.
    const expiry = setTimeout(() => { expired = true; dialog.close(); openSecurity(warning, false).catch(() => {}); }, Math.max(0, remaining - 1) * 1000);
    let busy = false, current = 'user';
    const tabButtons: HTMLButtonElement[] = [];
    for (const name of status.canAdmin ? ['global', 'user'] : ['user']) {
        const tab = button(t(name === 'global' ? 'security.global' : 'security.user'), undefined, () => select(name));
        tab.id = `security-tab-${name}`; tab.dataset.tab = name;
        tab.setAttribute('role', 'tab'); tab.setAttribute('aria-controls', panel.id);
        tabButtons.push(tab); tabs.append(tab);
    }
    tabs.onkeydown = event => {
        if (!busy && ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
            event.preventDefault();
            const next = event.key === 'Home' ? tabButtons[0] : event.key === 'End' ? tabButtons.at(-1)! : tabButtons.find(tab => tab.dataset.tab !== current) || tabButtons[0];
            select(next.dataset.tab!); next.focus();
        }
    };
    function select(name: string) {
        if (busy) return;
        current = name;
        for (const tab of tabButtons) {
            const selected = tab.dataset.tab === name;
            tab.setAttribute('aria-selected', String(selected)); tab.tabIndex = selected ? 0 : -1;
            tab.classList.toggle('active', selected);
        }
        panel.setAttribute('aria-labelledby', `security-tab-${name}`);
        name === 'global' ? globalSettings() : userSettings();
    }
    function form(action: string, submit: () => Promise<void>, target = panel, modalView = dialog, signal = controller.signal) {
        const form = el('form', 'security-form'), notice = el('p', 'error');
        notice.setAttribute('role', 'alert');
        const save = button(action, undefined, undefined, 'primary'); save.type = 'submit';
        const actions = el('div', 'actions'); actions.append(button(t('common.cancel'), undefined, modalView.close), save);
        modalView.setFooter(actions, form);
        const main = target === panel;
        let submitting = false;
        form.onsubmit = async event => {
            event.preventDefault(); if (submitting) return;
            submitting = true; notice.textContent = ''; save.disabled = true;
            if (main) { busy = true; for (const tab of tabButtons) tab.disabled = true; }
            try { await submit(); }
            catch (error) { if (!signal.aborted) notice.textContent = errorText(error); }
            finally {
                submitting = false; save.disabled = false;
                if (main) { busy = false; for (const tab of tabButtons) tab.disabled = false; }
            }
        };
        form.append(notice); target.replaceChildren(form);
        return form;
    }
    // A titled block of the Security tabs, separated from its neighbours by a line.
    function section(title: string, ...children: Node[]) {
        const block = el('section', 'security-section');
        block.append(el('h3', '', title), ...children);
        return block;
    }
    // An icon-and-label button whose label states the current value.
    function stateButton(target: HTMLButtonElement, label: string, name: 'CircleCheck' | 'CircleAlert' | 'Monitor' | 'TriangleAlert' | 'FolderOpen' | 'ShieldAlert' | 'ShieldCheck', tone = '') {
        target.title = label; target.setAttribute('aria-label', label);
        target.replaceChildren(icon(name), label);
        target.dataset.tone = tone;
        return target;
    }
    let loginsButton: HTMLButtonElement | undefined, failedButton: HTMLButtonElement | undefined;
    const renderers = new Set<() => void>();
    const failedLogins = () => (status.history || []).filter(event => event.name !== 'login.succeeded');
    const failedTotal = () => Math.max(failedLogins().length, (status.historyTotals?.['login.failed'] ?? 0) + (status.historyTotals?.['security.unlockFailed'] ?? 0));
    // The newest failure; the warning shows only while it is newer than the one last seen in Failed logins.
    const newestFailure = () => failedLogins().reduce((newest, event) => event.time > newest ? event.time : newest, '');
    const unseenFailures = () => { const newest = newestFailure(), seen = warning.failuresSeen(); return !!newest && (!seen || Date.parse(newest) > Date.parse(seen)); };
    function updateLoginsButtons() {
        if (loginsButton?.isConnected) stateButton(loginsButton, t('security.activeLogins', { count: (status.logins || []).length }), 'Monitor');
        if (failedButton?.isConnected) {
            const count = failedTotal(), unseen = unseenFailures();
            stateButton(failedButton, t('security.failedLogins', { count }), unseen ? 'TriangleAlert' : count ? 'ShieldAlert' : 'ShieldCheck', unseen ? 'warning' : '');
        }
    }
    // Active logins come from memory and change without notice; poll while they are visible.
    async function refreshLogins() {
        // An unchanged log answers with its version only and keeps the current history.
        const value = await api<Logins>(`/security/logins?history=${encodeURIComponent(status.historyVersion || '')}`, 'GET', undefined, controller.signal);
        const before = JSON.stringify([status.logins, status.history, status.historyTotals]);
        Object.assign(status, value);
        if (JSON.stringify([status.logins, status.history, status.historyTotals]) === before) return;
        for (const render of renderers) render();
        updateLoginsButtons();
    }
    const poll = setInterval(() => {
        if (!busy && (renderers.size || current === 'user')) refreshLogins().catch(() => {});
    }, loginsRefreshMs);
    type Row = { time: string; ip?: string; agent?: string; note?: string; id?: string; severe?: boolean };
    // A titled list of login rows; total above the row count says that only the newest are shown.
    function loginList(body: HTMLElement, title: string, rows: Row[], warn = false, total = rows.length, notice?: HTMLElement) {
        const heading = el('h3');
        if (warn) heading.append(icon('TriangleAlert'));
        heading.append(title);
        const count = total > rows.length ? el('p', 'muted security-login-count', t(status.historyTruncated ? 'security.showingAtLeast' : 'security.showing', { shown: rows.length, total })) : undefined;
        const items = el('ul', 'security-login-list');
        for (const row of rows) {
            const item = el('li', row.severe ? 'security-login-severe' : ''), details = el('div', 'security-login-details');
            const time = el('time', '', formatDateTime(row.time)), address = el('span', 'security-login-address', row.ip || '');
            time.dateTime = row.time; address.dir = 'ltr';
            details.append(time, address);
            if (row.note) details.append(el('span', 'security-login-note', row.note));
            if (row.agent) { const agent = el('span', 'muted security-login-agent', browserName(row.agent)); agent.title = row.agent; agent.dir = 'ltr'; details.append(agent); }
            item.append(details);
            if (row.id) {
                const label = t('security.logOutSession'), id = row.id;
                const revoke = button(label, 'LogOut', async () => {
                    revoke.disabled = true;
                    try { await api('/security/logins', 'DELETE', { id }, controller.signal); await refreshLogins(); }
                    finally { revoke.disabled = false; }
                }, 'security-login-revoke');
                revoke.append(label);
                item.append(revoke);
            }
            items.append(item);
        }
        const block = section(title, ...[notice, count, rows.length ? items : el('p', 'muted', t('security.noEntries'))].filter((part): part is HTMLElement => part !== undefined));
        block.firstElementChild!.replaceWith(heading);
        body.append(block);
    }
    // A modal that re-renders in place while polling, preserving list scroll.
    function loginsModal(title: string, fill: (body: HTMLElement) => void) {
        const body = el('div', 'security-settings security-logins');
        const view = modal(title, body);
        const render = () => {
            const scroll = [...body.querySelectorAll('.security-login-list')].map(list => list.scrollTop);
            body.replaceChildren(); fill(body);
            body.querySelectorAll('.security-login-list').forEach((list, index) => { list.scrollTop = scroll[index] || 0; });
        };
        render();
        renderers.add(render);
        refreshLogins().catch(() => {});
        view.dialog.addEventListener('close', () => renderers.delete(render), { once: true });
        dialog.dialog.addEventListener('close', view.close, { once: true });
    }
    // Active logins plus the last days' sign-ins that are no longer active.
    function showLogins() {
        loginsModal(t('security.activeLoginsTitle'), body => {
            const days = status.historyDays || 7, history = status.history || [];
            loginList(body, t('security.activeLogins', { count: (status.logins || []).length }), (status.logins || []).map(login => ({ time: login.created, ip: login.ip, agent: login.agent, note: login.current ? t('security.thisBrowser') : '', id: login.current ? undefined : login.id })));
            // A sign-in that is still active already appears above.
            const active = (event: LoginEvent) => (status.logins || []).some(login => login.ip === (event.ip || '') && Math.abs(Date.parse(login.created) - Date.parse(event.time)) < 5000);
            const signIns = history.filter(event => event.name === 'login.succeeded'), recent = signIns.filter(event => !active(event));
            loginList(body, t('security.recentLogins', { days }), recent, false, (status.historyTotals?.['login.succeeded'] ?? signIns.length) - (signIns.length - recent.length));
        });
    }
    // Failed attempts from the account's log. Viewing them marks the newest as seen, which clears the warning.
    function showFailedLogins() {
        loginsModal(t('security.failedLoginsTitle'), body => {
            const days = status.historyDays || 7, failed = failedLogins();
            // A wrong 2FA code means the password was right: those come first, under the warning.
            const code = failed.filter(event => event.detail === 'second factor'), password = failed.filter(event => event.detail !== 'second factor');
            let notice: HTMLElement | undefined;
            if (code.length) {
                notice = el('p', 'security-login-warning', t('security.passwordKnownWarning'));
                notice.setAttribute('role', 'status');
            }
            const rows = [...code.map(event => ({ ...event, note: t('security.wrongCode'), severe: true })), ...password.map(event => ({ ...event, note: t('security.wrongPassword') }))];
            loginList(body, t('security.failedAttempts', { days }), rows, code.length > 0, failedTotal(), notice);
            if (unseenFailures()) warning.markFailuresSeen(newestFailure()).then(updateLoginsButtons, () => {});
        });
    }
    // Opens the daily security-log folder in a file browser.
    function logsSection(path: string) {
        const open = stateButton(button('', undefined, () => { dialog.close(); return warning.openFolder(path); }, 'security-action security-logs'), t('security.openLogs'), 'FolderOpen');
        return section(t('security.logsHeading'), open);
    }
    function loginPreferences() {
        const form = el('form', 'security-login-preferences'), save = button(t('common.save'), undefined, undefined, 'primary');
        const actions = el('div', 'actions'), error = el('p', 'error');
        const never = 0;
        function timeout(name: string, value: number) {
            const input = el('input');
            input.type = 'number'; input.name = name; input.min = String(never);
            input.max = String(Number.MAX_SAFE_INTEGER); input.step = '1'; input.required = true;
            input.value = String(value);
            return input;
        }
        let savedDays = warning.loginExpiryDays(), savedNotifications = warning.failureNotifications();
        const days = timeout('loginExpiryDays', savedDays);
        const minutes = timeout('loginInactivityMinutes', status.inactivityMinutes);
        const notifications = el('input'); notifications.type = 'checkbox'; notifications.name = 'failedLoginNotifications';
        notifications.setAttribute('role', 'switch'); notifications.checked = savedNotifications;
        const notifyLabel = el('label', 'settings-switch');
        notifyLabel.append(notifications, el('span', '', t('security.failedLoginNotifications')));
        error.setAttribute('role', 'alert');
        form.append(field('security.loginExpiryDays', days, { never }), field('security.inactivityMinutes', minutes, { never }), notifyLabel, error);
        save.type = 'submit';
        actions.append(save);
        const dirty = () => days.valueAsNumber !== savedDays || notifications.checked !== savedNotifications;
        const refresh = () => { save.disabled = busy || (!dirty() && minutes.valueAsNumber === status.inactivityMinutes); };
        form.oninput = refresh;
        form.onsubmit = async event => {
            event.preventDefault();
            if (save.disabled) return;
            error.textContent = '';
            const daysValue = days.valueAsNumber, minutesValue = minutes.valueAsNumber, notifyValue = notifications.checked;
            busy = true;
            for (const control of [days, minutes, notifications, ...tabButtons]) control.disabled = true;
            refresh();
            try {
                if (dirty()) {
                    await warning.saveLoginPreferences(daysValue, notifyValue);
                    savedDays = daysValue;
                    savedNotifications = notifyValue;
                }
                if (minutesValue !== status.inactivityMinutes) {
                    const result = await api<{ minutes: number }>('/security/inactivity', 'PUT', { minutes: minutesValue }, controller.signal);
                    status.inactivityMinutes = result.minutes;
                    warning.inactivityChanged(result.minutes);
                }
            } catch (failure) {
                if (!controller.signal.aborted) error.textContent = errorText(failure);
            } finally {
                busy = false;
                for (const control of [days, minutes, notifications, ...tabButtons]) control.disabled = false;
                refresh();
            }
        };
        refresh();
        return { form, actions };
    }
    const preferences = loginPreferences();
    function userSettings() {
        const enabled = status.user.enabled;
        const row = el('div', 'security-status-row');
        const state = el('p', 'security-factor-state');
        state.append(icon(enabled ? 'CircleCheck' : 'CircleAlert'), t(enabled ? 'security.enabled' : 'security.disabled'));
        const action = button(t(enabled ? 'security.disable' : 'security.enable'), undefined, () => changeFactor(enabled), 'primary');
        row.append(state, action);
        const factor = section(t('security.twoFactor'), row);
        if (enabled) factor.append(el('p', 'muted', t('security.recoveryRemaining', { count: status.user.recoveryRemaining })));
        panel.replaceChildren(factor);
        loginsButton = failedButton = undefined;
        if (status.logins) {
            loginsButton = button('', undefined, showLogins, 'security-action security-logins-button');
            failedButton = button('', undefined, showFailedLogins, 'security-action security-failed-button');
            const buttons = el('div', 'security-actions');
            buttons.append(loginsButton, failedButton);
            panel.append(section(t('security.logins'), buttons, preferences.form));
            updateLoginsButtons();
        }
        if (status.logs) panel.append(logsSection(status.logs));
        if (!enabled && warning.shown()) {
            const banner = el('div', 'security-banner'), text = el('p', '', t('security.publicAddressBanner'));
            banner.setAttribute('role', 'status');
            const dismiss = button(t('security.dismissPublicAddressWarning'), 'X', async () => {
                dismiss.disabled = true;
                try { await warning.dismiss(); banner.remove(); action.focus(); }
                catch (error) { if (!controller.signal.aborted) text.textContent = errorText(error); }
                finally { dismiss.disabled = false; }
            }, 'security-banner-dismiss');
            banner.append(icon('TriangleAlert'), text, dismiss);
            panel.prepend(banner);
        }
        dialog.setFooter(preferences.actions, preferences.form);
    }
    async function changeFactor(enabled: boolean) {
        if (busy) return;
        busy = true;
        let enrollment: { secret: string; qr: string } | undefined;
        try {
            if (!enabled) enrollment = await api('/security/setup', 'POST', {}, controller.signal);
        } finally { busy = false; }
        if (!dialog.dialog.open) return;
        const step = el('div', 'security-settings');
        const action = t(enabled ? 'security.disable' : 'security.enable');
        const flow = modal(action, step);
        const flowController = new AbortController(), signal = flowController.signal;
        let changed = false;
        dialog.dialog.addEventListener('close', flow.close, { once: true });
        flow.dialog.addEventListener('close', () => {
            flowController.abort();
            step.replaceChildren();
            if (changed) dialog.close();
        }, { once: true });
        if (enrollment) enroll(enrollment);
        else {
            const body = form(action, async () => {
                status.user = await api<Factor>('/security/disable', 'POST', {}, signal);
                changed = true; warning.factorChanged(false);
                flow.close();
            }, step, flow, signal);
            body.prepend(el('p', '', t('security.enabled')));
        }

        function enroll(enrollment: { secret: string; qr: string }) {
            const otp = code(); otp.inputMode = 'numeric'; otp.pattern = '[0-9]{6}'; otp.maxLength = 6;
            const body = form(action, async () => {
                status.user = await api<Factor>('/security/enable', 'POST', { code: otp.value }, signal);
                changed = true; warning.factorChanged(true);
                if (!signal.aborted) showRecovery(status.user.recoveryCodes!);
                delete status.user.recoveryCodes;
            }, step, flow, signal);
            const google = el('a', '', 'Google Authenticator');
            google.href = 'https://support.google.com/accounts/answer/1066447';
            const microsoft = el('a', '', 'Microsoft Authenticator');
            microsoft.href = 'https://www.microsoft.com/en-us/security/mobile-authenticator-app';
            for (const link of [google, microsoft]) {
                link.target = '_blank'; link.rel = 'noopener noreferrer';
            }
            const instructions = el('p', 'security-instructions');
            for (const part of t('security.scanAuthenticator', { google: '\uFFF0', microsoft: '\uFFF1' }).split(/([\uFFF0\uFFF1])/)) {
                instructions.append(part === '\uFFF0' ? google.cloneNode(true) : part === '\uFFF1' ? microsoft.cloneNode(true) : part);
            }
            const qr = el('img', 'security-qr'); qr.src = enrollment.qr; qr.alt = t('security.setupKey'); qr.width = qr.height = 256;
            const secret = el('input'); secret.readOnly = true; secret.value = enrollment.secret; secret.dir = 'ltr';
            body.prepend(instructions, qr, field('security.setupKey', secret), field('security.authenticatorCode', otp));
            instructions.tabIndex = -1;
            instructions.focus();
        }

        function showRecovery(codes: string[]) {
            const block = el('pre', 'security-recovery', codes.join('\n'));
            const download = button(t('security.saveRecovery'), 'Download', () => {
                const url = URL.createObjectURL(new Blob([codes.join('\n') + '\n'], { type: 'text/plain' }));
                const link = el('a'); link.href = url; link.download = 'tuxee-recovery-codes.txt'; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
            });
            const recovery = el('div', 'security-form');
            recovery.append(el('h3', '', t('security.recoveryCodes')), el('p', '', t('security.recoveryHelp')), block, download);
            step.replaceChildren(recovery);
            // The header X and outside click close it; there is nothing left to submit.
            flow.setFooter();
            download.focus();
        }
    }
    function globalSettings() {
        const enabled = status.network!.allowedNetworks.length > 0;
        const configure = stateButton(button('', undefined, editNetwork, 'security-action security-network-button'),
            t(enabled ? 'security.networkFilterEnabled' : 'security.networkFilterDisabled'), enabled ? 'CircleCheck' : 'CircleAlert', enabled ? 'on' : '');
        panel.replaceChildren(section(t('security.networkFilter'), configure));
        if (status.protection) {
            const settings = stateButton(button('', undefined, editProtection, 'security-action security-protection-button'), t('app.settings'), 'ShieldCheck');
            panel.append(section(t('security.loginProtection'), settings));
        }
        if (status.globalLogs) panel.append(logsSection(status.globalLogs));
        dialog.setFooter();
    }
    function editProtection() {
        const step = el('div', 'security-settings security-protection');
        const view = modal(t('security.loginProtection'), step);
        const scope = new AbortController(), signal = scope.signal;
        view.dialog.addEventListener('close', () => scope.abort(), { once: true });
        dialog.dialog.addEventListener('close', view.close, { once: true, signal });
        const draft = { ...status.protection! };
        const body = form(t('common.save'), async () => {
            status.protection = await api<Protection>('/security/protection', 'PUT', draft, signal);
            view.close();
        }, step, view, signal);
        function number(name: Exclude<keyof Protection, 'dummyChallenges' | 'showTimeouts'>, label: string) {
            const input = el('input');
            input.type = 'number'; input.name = name; input.required = true; input.min = '1';
            input.max = String(status.protectionMaxima![name]); input.value = String(draft[name]);
            input.oninput = () => { draft[name] = input.valueAsNumber; };
            const row = el('label', 'security-limit');
            row.append(el('span', '', label), input);
            return row;
        }
        function toggle(name: 'dummyChallenges' | 'showTimeouts', text: HTMLElement) {
            const row = el('label', 'settings-switch'), input = el('input');
            input.type = 'checkbox'; input.setAttribute('role', 'switch'); input.name = name; input.checked = draft[name];
            input.onchange = () => { draft[name] = input.checked; updateTimeoutLabel(); };
            row.append(text, input);
            return row;
        }
        const timeoutLabel = el('span');
        function updateTimeoutLabel() {
            timeoutLabel.textContent = t(draft.dummyChallenges ? 'security.showIPTimeouts' : 'security.showTimeouts');
        }
        const fields = el('div');
        function render() {
            updateTimeoutLabel();
            fields.replaceChildren(
                section(t('security.logins'),
                    number('passwordAttempts', t('security.passwordAttempts')),
                    toggle('dummyChallenges', el('span', '', t('security.dummyChallenges'))),
                    toggle('showTimeouts', timeoutLabel)),
                section(t('security.twoFactor'),
                    number('challengeAttempts', t('security.challengeAttempts')),
                    number('challengeMinutes', t('security.challengeMinutes')),
                    number('factorFailures', t('security.factorFailures')),
                    number('cooldownMinutes', t('security.cooldownMinutes'))));
        }
        render();
        const restore = button(t('security.restoreDefaults'), undefined, () => { Object.assign(draft, status.protectionDefaults); render(); }, 'security-action');
        body.prepend(fields, restore);
    }
    // The network filter edits in its own dialog; saving returns to the Global tab.
    function editNetwork() {
        if (busy) return;
        const step = el('div', 'security-settings');
        const view = modal(t('security.networkFilter'), step);
        const viewController = new AbortController(), signal = viewController.signal;
        view.dialog.addEventListener('close', () => { viewController.abort(); step.replaceChildren(); }, { once: true });
        dialog.dialog.addEventListener('close', view.close, { once: true });
        const network = status.network!, allowed = el('textarea'), proxies = el('textarea');
        allowed.name = 'allowedNetworks'; proxies.name = 'trustedProxies';
        for (const input of [allowed, proxies]) { input.rows = 4; input.dir = 'ltr'; input.spellcheck = false; input.maxLength = 8192; }
        allowed.value = network.allowedNetworks.join('\n'); proxies.value = network.trustedProxies.join('\n');
        allowed.placeholder = '10.8.0.0/24\n203.0.113.42\n2001:db8::/64';
        const lines = (input: HTMLTextAreaElement) => input.value.split('\n').map(line => line.trim()).filter(Boolean);
        const draft = () => ({ allowedNetworks: lines(allowed), trustedProxies: lines(proxies) });
        const body = form(t('common.save'), async () => {
            const value = draft();
            let result = await api<{ saved: boolean }>('/security/network', 'PUT', value, signal);
            if (!result.saved) {
                if (!await confirmAction(t('security.networkFilter'), t('security.confirmNetworkDisconnect'), t('common.save'), signal)) return;
                result = await api<{ saved: boolean }>('/security/network', 'PUT', { ...value, confirmDisconnect: true }, signal);
            }
            if (!result.saved) throw Error(t('common.failed'));
            status.network = value; view.close();
            if (current === 'global') globalSettings();
        }, step, view, signal);
        const testIP = el('input');
        testIP.id = 'security-test-ip'; testIP.name = 'testIP'; testIP.dir = 'ltr'; testIP.maxLength = 64;
        testIP.autocomplete = 'off'; testIP.spellcheck = false;
        testIP.placeholder = status.clientIP;
        const result = el('p', 'muted security-network-result');
        result.setAttribute('role', 'status');
        let revision = 0;
        const testLabel = t('security.testNetwork');
        const test = button(testLabel, 'Search', async () => {
            const tested = ++revision;
            result.textContent = '';
            test.disabled = true;
            try {
                const { allowed } = await api<{ allowed: boolean }>('/security/network', 'POST', { ...draft(), ip: testIP.value }, signal);
                if (tested === revision) {
                    const indicator = icon(allowed ? 'CircleCheck' : 'CircleAlert');
                    indicator.classList.add(allowed ? 'allowed' : 'blocked');
                    result.replaceChildren(indicator, t(allowed ? 'security.testAllowed' : 'security.testBlocked'));
                }
            } catch (error) {
                if (tested === revision && !signal.aborted) result.textContent = errorText(error);
            } finally { test.disabled = false; }
        });
        test.append(testLabel);
        for (const input of [allowed, proxies, testIP]) input.addEventListener('input', () => {
            revision++;
            result.textContent = '';
        });
        testIP.addEventListener('keydown', event => {
            if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); test.click(); }
        });
        const tester = el('div', 'security-network-test');
        const label = el('label', 'field', t('security.testIP'));
        label.htmlFor = testIP.id;
        const testRow = el('div', 'security-network-test-row');
        testRow.append(testIP, test);
        tester.append(label, testRow, result);
        const recovery = el('p', 'muted');
        t('security.networkWarning', { command: '\uFFFC' }).split('\uFFFC').forEach((part, index) => {
            if (index) { const command = el('code', 'update-command', status.networkRecoveryCommand || ''); command.dir = 'ltr'; recovery.append(command); }
            recovery.append(document.createTextNode(part));
        });
        body.prepend(el('p', '', t('security.currentIP', { address: status.clientIP })),
            field('security.allowedNetworks', allowed), el('p', 'muted', t('security.networkHelp')),
            field('security.trustedProxies', proxies), el('p', 'muted', t('security.proxyHelp')),
            tester, recovery);
        allowed.focus();
    }
    dialog.dialog.addEventListener('close', () => {
        clearTimeout(expiry); clearInterval(poll); controller.abort(); content.replaceChildren();
        if (!expired) api('/security/close', 'POST', {}).catch(() => {});
    }, { once: true });
    select('user');
}
