/*
 * Midnightcord port of UnlockedAvatarZoom for Sunbird Desktop.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { base64 } from "@scure/base";

import { type DiscordImageReply, parseDiscordImageReply } from "./discord-attached-image.mts";
import { bindNativeLibrary, type NativeLibrary, type NativeLibraryLoader } from "./native-library.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { encodeProfileSetsImage, maxProfileSetsImageBytes } from "./profile-sets-import.mts";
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
    discord?: {
        foregroundUser?(): string | null;
        canPatchForForeground?(path: string): boolean;
        patchForForeground?(account: string, path: "/users/@me", body: { avatar: string; }): Promise<DiscordImageReply>;
    };
    native?: NativeLibraryLoader & { call?(id: number, entry: string, input: string): string | undefined; };
    settings: { define(schema: Schema): { readonly [K in keyof Schema]: Schema[K]["default"]; }; };
    ui: {
        supportsRevocablePageOnClose?: true;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        chooseLocalFile?(options: { maxBytes: number; }): Promise<Uint8Array | null>;
        choose?(options: { title: string; message: string; options: (string | { label: string; danger: boolean; })[]; }): Promise<number>;
        offerFileDownload?(file: { filename: string; data: Uint8Array; }): Promise<string>;
        toast?(text: string): void;
    };
    sleep?(ms: number): Promise<void>;
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const label = "Recadrer un avatar PNG";
const profilePath = "/users/@me";
const notConfirmed = "Discord n’a pas confirmé le changement d’avatar. Vérifie ton profil avant de réessayer.";
const invalid = "Choisis un PNG statique de 1 Mio et 1 048 576 pixels maximum, en 8 bits, sans palette ni entrelacement.";
const multiplier = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 2 && value <= 16 ? value : 4;

export function registerUnlockedAvatarZoom(host: Host, library?: NativeLibrary | null, defaults: { enabled?: boolean; zoomMultiplier?: number; } = {}) {
    const { discord, ui, native } = host;
    if (host.platform !== "windows" || typeof discord?.foregroundUser !== "function" || ui.supportsRevocablePageOnClose !== true
        || typeof ui.openRevocablePage !== "function" || typeof ui.chooseLocalFile !== "function" || typeof ui.offerFileDownload !== "function"
        || typeof ui.toast !== "function" || typeof host.sleep !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const owner = discord.foregroundUser.bind(discord);
    const patch = discord.patchForForeground?.bind(discord);
    const confirm = ui.choose?.bind(ui);
    function canApply() {
        try { return !!patch && !!confirm && discord?.canPatchForForeground?.(profilePath) === true; }
        catch { return false; }
    }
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
    let updating = false;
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

        async function applyAvatar(output: Uint8Array) {
            if (!patch || !confirm || !id || !canApply() || updating) return;
            if (output.length > maxProfileSetsImageBytes)
                return notify("Ce PNG dépasse 190 Kio. Augmente le zoom ou enregistre le fichier pour l’importer dans Discord.");
            const avatar = encodeProfileSetsImage(output, "png");
            if (!avatar) return notify("Le PNG recadré ne peut pas être utilisé comme avatar.");
            const decision = await confirm({
                title: "Remplacer ton avatar Discord ?",
                message: "Le recadrage à " + frame.zoom + "× remplacera l’avatar global du compte " + id + ".",
                options: ["Annuler", { label: "Remplacer mon avatar", danger: true }]
            });
            if (decision !== 1 || !current() || !canApply() || updating) return;
            updating = true;
            try {
                const reply = await patch(id, profilePath, { avatar });
                if (!current()) return;
                if (reply.status === 429) return notify("Discord limite les changements d’avatar. Réessaie dans un moment.");
                const profile = parseDiscordImageReply(reply, 65_536);
                if (profile?.id !== id || typeof profile.avatar !== "string" || !/^[a-f0-9]{32}(?![\s\S])/u.test(profile.avatar))
                    return notify(notConfirmed);
                reset();
                notify("Avatar Discord mis à jour.");
            } finally { updating = false; }
        }

        async function render(action: "export" | "preview" | "apply") {
            if (busy || !current() || !editor.image) return;
            busy = true;
            closePreview(editor);
            let output: Uint8Array | undefined;
            try {
                output = await cropAvatarPng(editor.image, frame, pause);
                await pause();
                if (action === "preview") return await preview(output);
                if (action === "apply") return await applyAvatar(output);
                const result = await save({ filename: "avatar.png", data: output });
                if (!current() || result === "cancelled") return;
                if (result === "saved") {
                    reset();
                    notify("Avatar enregistré sur cet appareil. Ton profil Discord reste inchangé.");
                } else notify("Impossible d’enregistrer l’avatar. Choisis un nouveau nom de fichier.");
            } catch {
                if (current()) notify(action === "apply" ? notConfirmed : action === "export"
                    ? "Impossible d’enregistrer ce PNG." : "Aperçu indisponible. Ferme la loupe si elle est ouverte.");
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
            const supported = canApply();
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
                            + (supported ? "Tu peux enregistrer une copie ou remplacer ton avatar Discord après confirmation."
                                : "Seule une copie locale est créée. Tu peux ensuite la choisir dans ton profil Discord.") },
                        { type: "buttons", buttons: zoom },
                        { type: "buttons", buttons: move },
                        { type: "buttons", buttons: [
                            ...(load && call ? [action("Aperçu du cadrage", () => void render("preview"))] : []),
                            action("Enregistrer le PNG", () => void render("export")),
                            ...(supported ? [action("Appliquer à mon profil", () => void render("apply"))] : []),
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
        description: canApply()
            ? "Recadre un PNG jusqu’à 16× et applique-le à ton profil Discord après confirmation ou enregistre une copie."
            : "Recadre un PNG statique de 1 Mio maximum avec un zoom jusqu’à 16× et enregistre une copie locale.",
        buttons: [{ label, onPress() { void start(); } }]
    };
}
