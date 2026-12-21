/*
 * Midnightcord port of UnlockedAvatarZoom for Sunbird Desktop.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { base64 } from "@scure/base";

import { bindNativeLibrary, type NativeLibrary, type NativeLibraryLoader } from "./native-library.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { avatarBounds, type AvatarImage, cropAvatarPng, decodeAvatarPng, type Frame, maxAvatarFile } from "./unlocked-avatar-zoom-png.mts";

type Button = { label: string; onPress(): void; };
type Section = { type: "text"; text: string; } | { type: "buttons"; buttons: Button[]; };
type Page = { revoke(): void; };
type Editor = { page?: Page; image?: AvatarImage; preview?: { library: number; id: string; }; };
type Schema = {
    unlockedAvatarZoomEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
    unlockedAvatarZoomMultiplier: { type: "number"; title: string; min: number; max: number; default: number; onChange(): void; };
};

interface Host {
    platform?: string;
    discord?: { foregroundUser?(): string | null; };
    native?: NativeLibraryLoader & { call?(id: number, entry: string, input: string): string | undefined; };
    settings: { define(schema: Schema): { readonly [K in keyof Schema]: Schema[K]["default"]; }; };
    ui: {
        supportsRevocablePageOnClose?: true;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        chooseLocalFile?(options: { maxBytes: number; }): Promise<Uint8Array | null>;
        offerFileDownload?(file: { filename: string; data: Uint8Array; }): Promise<string>;
        toast?(text: string): void;
    };
    sleep?(ms: number): Promise<void>;
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const label = "Recadrer un avatar PNG";
const invalid = "Choisis un PNG statique de 1 Mio et 1 048 576 pixels maximum, en 8 bits, sans palette ni entrelacement.";
const multiplier = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 2 && value <= 16 ? value : 4;

export function registerUnlockedAvatarZoom(host: Host, library?: NativeLibrary | null, defaults: { enabled?: boolean; zoomMultiplier?: number; } = {}) {
    const { discord, ui, native } = host;
    if (host.platform !== "windows" || typeof discord?.foregroundUser !== "function" || ui.supportsRevocablePageOnClose !== true
        || typeof ui.openRevocablePage !== "function" || typeof ui.chooseLocalFile !== "function" || typeof ui.offerFileDownload !== "function"
        || typeof ui.toast !== "function" || typeof host.sleep !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const owner = discord.foregroundUser.bind(discord);
    const open = ui.openRevocablePage.bind(ui);
    const choose = ui.chooseLocalFile.bind(ui);
    const save = ui.offerFileDownload.bind(ui);
    const sleep = host.sleep.bind(host);
    const load = bindNativeLibrary(native, library,
        url => /^https:\/\/[a-z\d][a-z\d.-]*\/(?:[^\s\\?#]*\/)?midnightcord-native-image-viewer-x64\.dll(?![\s\S])/i.test(url));
    const call = typeof native?.call === "function" ? native.call.bind(native) : undefined;
    let loaded: number | undefined;
    let session: Editor | undefined;
    let expected: string | null | undefined;
    let active = true;
    const settings = host.settings.define({
        unlockedAvatarZoomEnabled: { type: "switch", title: "Recadrage local des avatars", default: defaults.enabled === true, onChange: reset },
        unlockedAvatarZoomMultiplier: {
            type: "number", title: "Zoom maximal de l’avatar (2 à 16×)", min: 2, max: 16,
            default: multiplier(defaults.zoomMultiplier), onChange: reset
        }
    });

    function notify(text: string) { try { ui.toast?.(text); } catch { } }
    function account() {
        try {
            const id = owner();
            if (isSnowflake(id) && (expected === undefined || expected === id)) return id;
        } catch { }
    }
    function closePreview(editor: Editor) {
        const previous = editor.preview;
        editor.preview = undefined;
        if (previous) try { call?.(previous.library, "midnightcord_image_close", previous.id); } catch { }
    }
    function reset() {
        const previous = session;
        session = undefined;
        if (!previous) return;
        closePreview(previous);
        previous.image?.rows.fill(0);
        previous.image = undefined;
        try { previous.page?.revoke(); } catch { }
        previous.page = undefined;
    }

    async function start() {
        if (!active || settings.unlockedAvatarZoomEnabled !== true) return;
        const id = account();
        if (!id) return notify("Compte Discord actif indisponible.");
        reset();
        const editor: Editor = {};
        session = editor;
        const current = () => session === editor && active && settings.unlockedAvatarZoomEnabled === true && account() === id;
        let busy = false;
        let generation = 0;
        const frame: Frame = { zoom: 1, horizontal: 5, vertical: 5 };
        const maximum = multiplier(settings.unlockedAvatarZoomMultiplier);
        async function pause() {
            await sleep(1);
            if (!current()) throw new Error();
        }

        async function preview(output: Uint8Array) {
            if (!load || !call) return;
            loaded ??= await load();
            if (!current()) return;
            if (!Number.isSafeInteger(loaded) || loaded < 0 || loaded > 0xffffffff) {
                loaded = undefined;
                throw new Error();
            }
            const result = call(loaded, "midnightcord_image_open", "IZ1 1 50 0.5 0\n" + base64.encode(output));
            const ticket = result && result.length <= 200 && JSON.parse(result)?.id;
            if (typeof ticket !== "string" || !/^[1-9][0-9]{0,19}(?![\s\S])/u.test(ticket)
                || (ticket.length === 20 && ticket > "18446744073709551615")) throw new Error();
            editor.preview = { library: loaded, id: ticket };
            if (!current()) closePreview(editor);
        }

        async function render(exportFile: boolean) {
            if (busy || !current() || !editor.image) return;
            busy = true;
            closePreview(editor);
            let output: Uint8Array | undefined;
            try {
                output = await cropAvatarPng(editor.image, frame, pause);
                await pause();
                if (!exportFile) return await preview(output);
                const result = await save({ filename: "avatar.png", data: output });
                if (!current() || result === "cancelled") return;
                if (result === "saved") {
                    reset();
                    notify("Avatar enregistré sur cet appareil. Ton profil Discord reste inchangé.");
                } else notify("Impossible d’enregistrer l’avatar. Choisis un nouveau nom de fichier.");
            } catch {
                if (current()) notify(exportFile ? "Impossible d’enregistrer ce PNG." : "Aperçu indisponible. Ferme la loupe si elle est ouverte.");
            } finally {
                output?.fill(0);
                busy = false;
                if (session === editor && !current()) reset();
            }
        }

        function show() {
            if (!current() || !editor.image) return;
            const own = ++generation;
            const valid = () => generation === own && current();
            const { width, height } = editor.image;
            const { x, y, size } = avatarBounds(editor.image, frame);
            const action = (label: string, run: () => void): Button => ({
                label, onPress() { if (valid() && !busy) run(); }
            });
            function adjust(label: string, values: Partial<Frame>) {
                return action(label, () => {
                    closePreview(editor);
                    Object.assign(frame, values);
                    show();
                });
            }
            const zoom = [
                ...(frame.zoom > 1 ? [adjust("Zoom −", { zoom: frame.zoom - 1 })] : []),
                ...(frame.zoom < maximum ? [adjust("Zoom +", { zoom: frame.zoom + 1 }), adjust("Zoom " + maximum + "×", { zoom: maximum })] : []),
                adjust("Réinitialiser", { zoom: 1, horizontal: 5, vertical: 5 })
            ];
            const move = [
                ...(x > 0 ? [adjust("Gauche", { horizontal: frame.horizontal - 1 })] : []),
                ...(x + size < width ? [adjust("Droite", { horizontal: frame.horizontal + 1 })] : []),
                ...(y > 0 ? [adjust("Haut", { vertical: frame.vertical - 1 })] : []),
                ...(y + size < height ? [adjust("Bas", { vertical: frame.vertical + 1 })] : []),
                adjust("Centrer", { horizontal: 5, vertical: 5 })
            ];
            try {
                editor.page?.revoke();
                if (!valid()) return;
                const page = open({
                    title: label,
                    sections: [
                        { type: "text", text: "Source " + width + " × " + height + " px · Zoom " + frame.zoom + "×\n"
                            + "Carré de " + size + " × " + size + " px · Position " + x + ", " + y + "\n"
                            + "Seule une copie locale est créée. Tu peux ensuite la choisir dans ton profil Discord." },
                        { type: "buttons", buttons: zoom },
                        { type: "buttons", buttons: move },
                        { type: "buttons", buttons: [
                            ...(load && call ? [action("Aperçu du cadrage", () => void render(false))] : []),
                            action("Enregistrer le PNG", () => void render(true)),
                            action("Fermer", reset)
                        ] }
                    ],
                    onClose() { if (session === editor && generation === own) reset(); }
                });
                if (valid()) editor.page = page;
                else page.revoke();
            } catch {
                if (valid()) { reset(); notify("Impossible d’ouvrir le recadrage."); }
            }
        }

        let source: Uint8Array | null = null;
        try {
            source = await choose({ maxBytes: maxAvatarFile });
            if (!current() || !source) return;
            const image = await decodeAvatarPng(source, pause);
            if (!current()) return void image.rows.fill(0);
            editor.image = image;
            show();
        } catch {
            if (current()) notify(invalid);
        } finally {
            source?.fill(0);
            if (session === editor && !editor.page) reset();
        }
    }

    host.onAccountSwitch(accountId => { expected = accountId; reset(); });
    host.onUnload(() => { active = false; reset(); });
    return {
        title: "UnlockedAvatarZoom",
        description: "Recadre un PNG statique de 1 Mio maximum avec un zoom jusqu’à 16× et enregistre une copie locale.",
        buttons: [{ label, onPress() { void start(); } }]
    };
}
