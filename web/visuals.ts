import { t } from './i18n';
import { button, el, popover } from './ui';

// Fast mode describes this browser's rendering path (slow hardware, a streamed screen), so it stays in this browser.
const fastKey = 'tuxee-fast-mode';
let fast = false;
try { fast = localStorage.getItem(fastKey) === '1'; } catch { /* storage is unavailable */ }
const applyFast = () => { document.documentElement.toggleAttribute('data-fast', fast); };
applyFast();

export const reducedMotion = () => fast || matchMedia('(prefers-reduced-motion: reduce)').matches;

export function visualsControl(sunlight: () => boolean, setSunlight: (value: boolean) => void) {
    let close = () => {};
    const content = el('div', 'visuals-popover');
    content.setAttribute('role', 'dialog'); content.setAttribute('aria-label', t("visuals.visuals"));
    const row = (name: string, label: string, checked: boolean, change: (value: boolean) => void) => {
        const line = el('label', 'visuals-row'), input = el('input');
        input.type = 'checkbox'; input.setAttribute('role', 'switch'); input.dataset.visual = name; input.checked = checked;
        input.onchange = () => change(input.checked);
        line.append(el('span', '', label), input); content.append(line);
        return input;
    };
    const first = row('sunlight', t("visuals.sunlightMode"), sunlight(), setSunlight);
    row('fast', t("visuals.fastMode"), fast, value => {
        fast = value; applyFast();
        try { if (fast) localStorage.setItem(fastKey, '1'); else localStorage.removeItem(fastKey); } catch { /* applies until reload */ }
    });
    const control = button(t("visuals.visuals"), 'Monitor', () => {
        if (control.getAttribute('aria-expanded') === 'true') { close(); return; }
        ({ close } = popover(control, content, control, { centerOn: first }));
    }, 'visuals-toggle');
    control.setAttribute('aria-haspopup', 'dialog'); control.setAttribute('aria-expanded', 'false');
    return { control, dispose: () => close() };
}
