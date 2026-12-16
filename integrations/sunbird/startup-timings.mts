/*
 * Midnightcord port of StartupTimings by Megu.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

type Section = { type: "text"; title: string; text: string; };
type Page = { revoke(): void; };

type Settings = {
    startupTimingsEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
    startupTimingsOpen: { type: "button"; title: string; onPress(): void; };
};

interface Host {
    startupTimings?(): unknown;
    settings: { define(schema: Settings): { readonly startupTimingsEnabled: boolean; }; };
    ui: {
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        supportsRevocablePageOnClose?: true;
        toast?(text: string): void;
    };
    onUnload?(cleanup: () => void): void;
    onAccountSwitch?(handler: () => void): void;
}

const title = "Temps de démarrage de Sunbird";
const phases = [
    ["engineMs", "Initialisation du moteur JavaScript"],
    ["pluginsPreparedMs", "Préparation des extensions"],
    ["javascriptMs", "Démarrage des extensions JavaScript"],
    ["wasmMs", "Démarrage des composants Rust"],
    ["totalMs", "Finalisation de Sunbird"]
] as const;

function formatMs(ms: number) {
    return Math.round(ms) + " ms";
}

function renderTimings(value: unknown): Section[] | undefined {
    if (!value || typeof value !== "object") return;
    const timings = value as Record<string, unknown>;
    if (typeof timings.wasmAvailable !== "boolean") return;
    const sections: Section[] = [];
    let previous = 0;
    for (const [field, label] of phases) {
        const elapsed = timings[field];
        if (typeof elapsed !== "number" || !Number.isFinite(elapsed) || elapsed < previous) return;
        const text = `${formatMs(elapsed - previous)} · depuis le démarrage ${formatMs(elapsed)}`;
        sections.push({ type: "text", title: label, text: field === "wasmMs" && !timings.wasmAvailable
            ? text + " · composants indisponibles" : text });
        previous = elapsed;
    }
    return sections;
}

export function registerStartupTimings(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { ui } = host;
    if (typeof host.startupTimings !== "function" || typeof ui.openRevocablePage !== "function"
        || ui.supportsRevocablePageOnClose !== true || typeof ui.toast !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;

    const read = host.startupTimings.bind(host);
    const open = ui.openRevocablePage.bind(ui);
    const toast = ui.toast.bind(ui);
    let active = true;
    let page: Page | undefined;
    let selection: object | undefined;

    function close() {
        selection = undefined;
        const previous = page;
        page = undefined;
        try { previous?.revoke(); } catch { }
    }

    const settings = host.settings.define({
        startupTimingsEnabled: { type: "switch", title: "Afficher les temps de démarrage", default: defaults.enabled === true, onChange: close },
        startupTimingsOpen: { type: "button", title: "Voir les temps de démarrage", onPress: show }
    });

    function show() {
        if (!active || settings.startupTimingsEnabled !== true) return;
        close();
        const ticket = selection = {};
        const current = () => selection === ticket && active && settings.startupTimingsEnabled === true;
        try {
            const sections = renderTimings(read());
            if (!current()) return;
            if (!sections) {
                close();
                return toast("Les mesures de démarrage ne sont pas disponibles.");
            }
            const shown = open({ title, sections, onClose() { if (selection === ticket) close(); } });
            if (current()) page = shown;
            else shown.revoke();
        } catch {
            if (current()) {
                close();
                toast("Impossible d’afficher les temps de démarrage.");
            }
        }
    }

    host.onAccountSwitch(close);
    host.onUnload(() => { active = false; close(); });
    return {
        title: "StartupTimings",
        description: "Durées des étapes locales du démarrage de Sunbird",
        buttons: [{ label: "Voir les temps de démarrage", onPress: show }]
    };
}
