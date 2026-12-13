/* Midnightcord port of MicLoopbackTester by benjii. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type SettingsButton = { type: "button"; title: string; onPress(): void; };
type Visual = { icon: string; label: string; tint: number | null; };
type Button = (() => void) & { update(patch: Visual): void; };
type Library = { url: string; sha256: string; };
type Session = { playback?: { library: number; ticket: string; }; playing: boolean; };

interface Host {
    platform?: string;
    native?: {
        load(url: string, sha256: string): Promise<number>;
        call(library: number, name: string, argument: string): string | undefined;
    };
    settings: { define(schema: { micLoopbackTesterEnabled: Switch; micLoopbackTesterToggle: SettingsButton; }):
        { readonly micLoopbackTesterEnabled: boolean; }; };
    ui: {
        choose?(options: { title: string; message: string; options: string[]; }): Promise<number>;
        showSheet?(options: { title: string; text: string; options: string[]; }): Promise<number>;
        addAccountButton?(options: { icon: string; label: string; onPress(): void; }): Button;
        toast?(text: string): void;
    };
    sleep?(milliseconds: number): Promise<void>;
    onUnload?(cleanup: () => void): void;
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
}

const icon = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24"><path fill="currentColor" d="M12 2a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Zm-5 9H5a7 7 0 0 0 6 6.93V21H8v2h8v-2h-3v-3.07A7 7 0 0 0 19 11h-2a5 5 0 0 1-10 0Z"/></svg>';
const title = "Test du microphone";
const startSymbol = "midnightcord_mic_loopback_start";
const statusSymbol = "midnightcord_mic_loopback_status";
const stopSymbol = "midnightcord_mic_loopback_stop";
const intervalMs = 200;
const maxPolls = 60;
const ticketPattern = /^[1-9][0-9]{0,19}(?![\s\S])/u;
const maxTicket = "18446744073709551615";
const disclosure = "Écoute ton microphone jusqu’à dix secondes avec les périphériques audio Windows par défaut. Utilise un casque pour éviter le larsen.";
const consentOptions = ["Écouter le micro jusqu’à dix secondes", "Annuler"];

function isTicket(value: unknown): value is string {
    return typeof value === "string" && ticketPattern.test(value)
        && (value.length < maxTicket.length || value <= maxTicket);
}

export function registerMicLoopbackTester(host: Host, library: Library | null | undefined, defaults: { enabled?: boolean; } = {}) {
    const { native, ui } = host;
    if (host.platform !== "windows" || !library
        || !/^https:\/\/[a-z\d][a-z\d.-]*\/(?:[^\s\\?#]*\/)?midnightcord-mic-loopback-x64\.dll(?![\s\S])/i.test(library.url)
        || !/^[a-f0-9]{64}(?![\s\S])/.test(library.sha256)
        || typeof native?.load !== "function" || typeof native.call !== "function"
        || typeof host.sleep !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const sheet = typeof ui.showSheet === "function" ? ui.showSheet.bind(ui) : undefined;
    const choose = typeof ui.choose === "function" ? ui.choose.bind(ui) : undefined;
    const availableConfirm = sheet ? () => sheet({ title, text: disclosure, options: consentOptions })
        : choose ? () => choose({ title, message: disclosure, options: consentOptions }) : undefined;
    if (!availableConfirm) return;
    const confirm: () => Promise<number> = availableConfirm;
    const sleep = host.sleep.bind(host);
    const load = native.load.bind(native);
    const call = native.call.bind(native);
    let active = true;
    let loaded: Promise<number> | undefined;
    let mounted: Button | undefined;
    let session: Session | undefined;

    const settings = host.settings.define({
        micLoopbackTesterEnabled: {
            type: "switch", title: "Test du microphone près du contrôle vocal", default: defaults.enabled === true, onChange: refresh
        },
        micLoopbackTesterToggle: { type: "button", title: "Démarrer ou arrêter le test du microphone", onPress: toggle }
    });

    function present(expected: Session) {
        return active && settings.micLoopbackTesterEnabled === true && session === expected;
    }

    function updateButton() {
        try {
            mounted?.update({
                icon,
                label: session?.playback ? "Arrêter le test du microphone" : session ? "Annuler le test du microphone" : title,
                tint: session?.playing ? 0xfff23f42 : null
            });
        } catch { }
    }

    function announce(text: string) { try { ui.toast?.(text); } catch { } }

    function stop() {
        const playback = session?.playback;
        session = undefined;
        if (playback) {
            try { call(playback.library, stopSymbol, playback.ticket); } catch { }
        }
        updateButton();
    }

    function libraryId(config: Library) {
        loaded ??= load(config.url, config.sha256).then(id => {
            if (!Number.isSafeInteger(id) || id < 0) throw new Error("Bibliothèque audio indisponible.");
            return id;
        }).catch(error => {
            loaded = undefined;
            throw error;
        });
        return loaded;
    }

    async function listen(expected: Session, config: Library) {
        try {
            const choice = await confirm();
            if (choice !== 0 || !present(expected)) return;
            const libraryIdReady = await libraryId(config);
            if (!present(expected)) return;
            const ticket = call(libraryIdReady, startSymbol, "listen");
            if (!isTicket(ticket)) {
                announce(ticket === "busy" ? "Le test précédent se termine. Réessaie dans un instant." : "Impossible de démarrer le test du microphone.");
                return;
            }
            expected.playback = { library: libraryIdReady, ticket };
            updateButton();
            for (let poll = 0; poll < maxPolls && present(expected); poll++) {
                const status = call(libraryIdReady, statusSymbol, ticket);
                if (status === "stopping" || status === "stopped") return;
                if (status !== "starting" && status !== "playing") {
                    announce("Impossible d’utiliser les périphériques audio Windows par défaut.");
                    return;
                }
                if (!expected.playing && status === "playing") {
                    expected.playing = true;
                    updateButton();
                }
                await sleep(intervalMs);
            }
        } catch {
            if (present(expected)) announce("Le test du microphone est indisponible.");
        } finally {
            if (session === expected) stop();
        }
    }

    function toggle() {
        if (!active || settings.micLoopbackTesterEnabled !== true || !library) return;
        if (session) return stop();
        const expected: Session = { playing: false };
        session = expected;
        updateButton();
        void listen(expected, library);
    }

    function refresh() {
        if (!active || settings.micLoopbackTesterEnabled !== true) {
            stop();
            const previous = mounted;
            mounted = undefined;
            try { previous?.(); } catch { }
            return;
        }
        if (mounted || typeof ui.addAccountButton !== "function") return;
        try { mounted = ui.addAccountButton({ icon, label: title, onPress: toggle }); } catch { }
    }

    host.onAccountSwitch(stop);
    host.onUnload(() => { active = false; refresh(); });
    refresh();
    return { title: "MicLoopbackTester", description: "Écoute ton microphone près du contrôle vocal ou depuis les réglages.", refresh };
}
