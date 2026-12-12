/*
 * Midnightcord port of CursorMacOS.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

type Library = { url: string; sha256: string; };
type Option = { value: string; label: string; };
type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type Select = { type: "select"; title: string; options: Option[]; default: string; onChange(): void; };
type Button = { type: "button"; title: string; onPress(): void; };
type Grant = { library: number; token: string; };
type State = { account: string; grant?: Grant; };

interface Host {
    platform?: string;
    native?: {
        load?(url: string, sha256: string): Promise<number>;
        call?(id: number, entry: string, arg?: string): string | undefined;
    };
    settings: { define(schema: {
        cursorMacOsEnabled: Switch;
        cursorMacOsStyle: Select;
        cursorMacOsSize: Select;
        cursorMacOsApply: Button;
        cursorMacOsRestore: Button;
    }): {
        readonly cursorMacOsEnabled: boolean;
        readonly cursorMacOsStyle: string;
        readonly cursorMacOsSize: string;
    }; };
    ui?: {
        currentPlace?(): { currentUserId?: string | null; };
        choose?(options: { title: string; message: string; options: string[]; }): Promise<number>;
        toast?(message: string): void;
    };
    sleep?(milliseconds: number): Promise<void>;
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Curseurs macOS";
const styles: Option[] = [
    { value: "modern_shadow", label: "Sierra et ultérieur, avec ombre" },
    { value: "modern_no_shadow", label: "Sierra et ultérieur, sans ombre" },
    { value: "classic_shadow", label: "El Capitan et antérieur, avec ombre" },
    { value: "classic_no_shadow", label: "El Capitan et antérieur, sans ombre" }
];
const sizes: Option[] = [
    { value: "normal", label: "Normal" },
    { value: "large", label: "Grand" },
    { value: "xl", label: "Très grand" }
];
const statusText = new Map([
    ["restored", "Schéma de curseurs Windows restauré."],
    ["cancelled", "Préparation des curseurs macOS annulée."],
    ["timeout", "La préparation des curseurs macOS a dépassé le délai."],
    ["busy", "Une autre session utilise déjà les curseurs macOS."],
    ["invalid_assets", "Windows n’a pas pu lire tous les curseurs du pack."],
    ["apply_failed", "Windows a interrompu l’application. Le schéma Windows a été rechargé."],
    ["restore_failed", "La restauration du schéma Windows a échoué."],
    ["unavailable", "Le processus de restauration indépendant est indisponible sur ce système."]
]);

const validId = (id: unknown): id is string => typeof id === "string" && /^[1-9]\d{16,19}$/.test(id);

export function registerCursorMacOs(host: Host, library: Library | null | undefined, defaults: { style?: string; size?: string; } = {}) {
    const { ui, native } = host;
    if (host.platform !== "windows" || !library
        || !/^https:\/\/[a-z\d][a-z\d.-]*\/(?:[^\s\\?#]*\/)?midnightcord-native-cursors-x64\.dll(?![\s\S])/i.test(library.url)
        || !/^[a-f0-9]{64}$/.test(library.sha256)
        || typeof ui?.currentPlace !== "function" || typeof ui.choose !== "function"
        || typeof native?.load !== "function" || typeof native.call !== "function"
        || typeof host.sleep !== "function" || typeof host.onUnload !== "function"
        || typeof host.onAccountSwitch !== "function") return;

    const choose = ui.choose.bind(ui);
    const load = native.load.bind(native);
    const call = native.call.bind(native);
    const sleep = host.sleep.bind(host);
    const libraryUrl = library.url;
    const libraryHash = library.sha256;
    let active = true;
    let observed: string | null | undefined;
    let lease: State | undefined;
    let nativeId: number | undefined;
    let loading: Promise<number> | undefined;
    let closing: Grant | undefined;

    function account() {
        try {
            const id = ui?.currentPlace?.().currentUserId;
            if (validId(id) && (observed === undefined || observed === id)) return id;
        } catch { }
    }

    function notice(message: string) {
        try { ui?.toast?.(message); } catch { }
    }

    function report(status: string | undefined) {
        notice(statusText.get(status ?? "") ?? "Impossible de vérifier l’état des curseurs Windows.");
    }

    const settings = host.settings.define({
        cursorMacOsEnabled: { type: "switch", title: "Autoriser les curseurs macOS", default: false, onChange: () => release() },
        cursorMacOsStyle: { type: "select", title: "Style des curseurs macOS", options: styles,
            default: styles.find(option => option.value === defaults.style)?.value ?? styles[0].value, onChange: () => release() },
        cursorMacOsSize: { type: "select", title: "Taille des curseurs macOS", options: sizes,
            default: sizes.find(option => option.value === defaults.size)?.value ?? sizes[0].value, onChange: () => release() },
        cursorMacOsApply: { type: "button", title: "Appliquer les curseurs macOS pour cette session", onPress: () => { void apply(); } },
        cursorMacOsRestore: { type: "button", title: "Restaurer les curseurs Windows", onPress: () => release(true) }
    });

    function current(state: State) {
        return active && lease === state && settings.cursorMacOsEnabled === true && account() === state.account;
    }

function followRestore(grant: Grant, show: boolean) {
        closing = grant;
        if (active) void watchRestore(grant, show);
    }

    async function watchRestore(grant: Grant, show: boolean) {
        try {
            for (let attempt = 0; attempt < 40 && active && closing === grant; attempt++) {
                await sleep(250);
                if (!active || closing !== grant) return;
                const status = call(grant.library, "midnightcord_cursor_poll", grant.token);
                if (status === "restoring") continue;
                if (show) report(status);
                return;
            }
            if (show && active && closing === grant) report(undefined);
        } catch {
            if (show && active && closing === grant) report(undefined);
        } finally {
            if (closing === grant) closing = undefined;
        }
    }

    function stopGrant(grant: Grant, show: boolean) {
        try {
            const status = call(grant.library, "midnightcord_cursor_stop", grant.token);
            if (status === "restoring") followRestore(grant, show);
            else if (show) report(status);
        } catch {
            if (show) report(undefined);
        }
    }

    function release(show = false) {
        const grant = lease?.grant;
        lease = undefined;
        if (grant) stopGrant(grant, show);
    }

    function handleStatus(state: State, grant: Grant, status: string | undefined) {
        if (status === "restoring") {
            state.grant = undefined;
            followRestore(grant, true);
        } else {
            if (status && statusText.has(status)) state.grant = undefined;
            report(status);
        }
    }

    async function prepare(state: State, grant: Grant) {
        let armed = false;
        for (let attempt = 0; attempt < 250 && current(state); attempt++) {
            await sleep(40);
            if (!current(state)) return false;
            const status = call(grant.library, "midnightcord_cursor_poll", grant.token);
            if (!current(state)) return false;
            if (status === "preparing" || (armed && status === "applying")) continue;
            if (status === "ready" && !armed) {
                // Poll never arms. This turn rechecks the exact foreground Settings approval.
                const answer = call(grant.library, "midnightcord_cursor_arm", grant.token);
                if (answer === "applying") {
                    armed = true;
                    continue;
                }
                handleStatus(state, grant, answer);
                return false;
            }
            if (status === "active" && armed) return true;
            handleStatus(state, grant, status);
            return false;
        }
        if (current(state)) report("timeout");
        return false;
    }

    async function watchActive(state: State, grant: Grant) {
        try {
            while (current(state)) {
                await sleep(1_000);
                if (!current(state)) break;
                const status = call(grant.library, "midnightcord_cursor_poll", grant.token);
                if (!current(state)) break;
                if (status === "active") continue;
                handleStatus(state, grant, status);
                break;
            }
        } catch {
            if (current(state)) report(undefined);
        } finally {
            if (lease === state) release();
        }
    }

    async function libraryId() {
        if (nativeId !== undefined) return nativeId;
        loading ??= load(libraryUrl, libraryHash).then(id => {
            if (!Number.isSafeInteger(id) || id < 0) throw new Error();
            nativeId = id;
            return id;
        }).finally(() => { loading = undefined; });
        return loading;
    }

    async function apply() {
        const owner = account();
        if (!active || lease || closing || !owner) return;
        if (settings.cursorMacOsEnabled !== true) {
            notice("Active d’abord le réglage Curseurs macOS.");
            return;
        }
        const style = styles.find(option => option.value === settings.cursorMacOsStyle);
        const size = sizes.find(option => option.value === settings.cursorMacOsSize);
        if (!style || !size) return;
        const state: State = lease = { account: owner };
        let activated = false;
        try {
            const choice = await choose({
                title,
                message: style.label + " · " + size.label + "\nLes curseurs changent pour toutes les applications de cette session Windows. Le schéma enregistré est restauré à l’arrêt du module, à la fermeture de Discord ou via Restaurer les curseurs Windows.",
                options: ["Appliquer pour cette session", "Annuler"]
            });
            if (choice !== 0 || !current(state)) return;
            const id = await libraryId();
            if (!current(state)) return;
            const status = call(id, "midnightcord_cursor_start", style.value + "/" + size.value);
            const token = /^preparing:([a-f0-9]{32})$/.exec(status ?? "")?.[1];
            if (!token) {
                report(status);
                return;
            }
            const grant = { library: id, token };
            if (!current(state)) {
                stopGrant(grant, false);
                return;
            }
            state.grant = grant;
            activated = await prepare(state, grant);
            if (activated && current(state)) {
                notice("Curseurs macOS appliqués pour cette session Windows.");
                void watchActive(state, grant);
                return;
            }
            activated = false;
        } catch {
            if (current(state)) report(undefined);
        } finally {
            if (!activated && lease === state) release();
        }
    }

    host.onAccountSwitch(id => {
        observed = validId(id) ? id : null;
        release();
    });
    host.onUnload(() => {
        active = false;
        closing = undefined;
        release();
    });
}
