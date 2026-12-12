/*
 * Local port of Midnightcord Classic’s FixFileExtensions by thororen.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import * as imagePolicy from "../../src/midnightcordplugins/imageOptimizer/helpers.ts";
import { resolveSunbirdCommandAccount } from "./command-account.mts";

const { inspectBytes } = (Reflect.get(imagePolicy, "default") as typeof imagePolicy | undefined) ?? imagePolicy;
const title = "Corriger l’extension d’un fichier";
const localLabel = "Corriger un fichier local";
const maxBytes = 8 * 1024 * 1024;
const aliases = {
    ogg: ["ogv", "oga", "ogx", "ogm", "spx", "aac", "wma"],
    jpg: ["jpe", "jif", "jfi", "pjpeg", "pjp", "bmp", "tiff", "tif"],
    svg: ["svgz", "ai", "eps"],
    mp4: ["m4v", "m4r", "m4p", "avi", "mkv", "wmv", "flv", "3gp"],
    m4a: ["m4b", "aiff"],
    mov: ["movie", "qt", "asf", "rm", "rmvb"],
    png: ["ico", "cur"]
} as const;
type Target = keyof typeof aliases;
const knownAliases = new Map<string, Target>((Object.keys(aliases) as Target[]).flatMap(target => aliases[target].map(alias => [alias, target])));
const mp4Brands = new Set(["isom", "iso2", "iso3", "iso4", "iso5", "iso6", "iso7", "iso8", "iso9", "mp41", "mp42", "avc1", "M4V "]);

type Correction = { kind: "corrected"; filename: string; } | { kind: "unsafe-name" | "unchanged" | "unverified"; };
type DownloadResult = "saved" | "cancelled" | "exists" | "invalid-location" | "unavailable" | "failed";
type LocalFile = { filename: string; data: Uint8Array; };
type Current = () => boolean;
type Report = (message: string) => void;
interface Context { currentUserId?: string | null; channelId?: string | null; options?: { fichier?: unknown; }; reply(text: string): void; }
interface Host {
    platform?: string;
    settings: { define(schema: {
        fixFileExtensionsEnabled: { type: "switch"; title: string; default: boolean; onChange(enabled: boolean): void; };
        fixFileExtensionsOpen?: { type: "button"; title: string; onPress(): void; };
    }): { readonly fixFileExtensionsEnabled: boolean; }; };
    commands?: { register(command: {
        name: string; description: string;
        options: [{ name: "fichier"; type: "attachment"; description: string; required: true; }];
        execute(args: string, context: Context): Promise<void>;
    }): void; };
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: () => void): void;
    ui: {
        currentPlace?(): { currentUserId?: string | null; channelId?: string | null; };
        chooseLocalFiles?(options: { maxBytes: number; maxFiles: 1; }): Promise<LocalFile[] | null>;
        offerFileDownload?(file: LocalFile): Promise<DownloadResult>;
        toast?(message: string): void;
    };
}

function safeFilename(filename: unknown): filename is string {
    return typeof filename === "string" && filename.length > 0 && filename.length <= 255
        && !/[<>:"/\\|?*\p{Cc}\p{Bidi_Control}\uD800-\uDFFF\u2028\u2029]/u.test(filename)
        && !/^[ .]|[ .](?![\s\S])/u.test(filename)
        && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(filename);
}

function isOgg(bytes: Uint8Array) {
    if (bytes.length < 28 || String.fromCharCode(...bytes.subarray(0, 4)) !== "OggS" || bytes[4] !== 0
        || (bytes[5] & 3) !== 2 || (bytes[5] & ~7) !== 0) return false;
    const header = 27 + bytes[26];
    if (header >= bytes.length || header === 27) return false;
    let payload = 0;
    for (let offset = 27; offset < header; offset++) payload += bytes[offset];
    return payload > 0 && header + payload <= bytes.length;
}

function isoMediaTarget(bytes: Uint8Array) {
    if (bytes.length < 16 || String.fromCharCode(...bytes.subarray(4, 8)) !== "ftyp") return;
    const size = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
    if (size < 16 || size > bytes.length || size % 4 !== 0) return;
    const brand = String.fromCharCode(...bytes.subarray(8, 12));
    if (brand === "qt  ") return "mov";
    if (brand === "M4A " || brand === "M4B ") return "m4a";
    if (mp4Brands.has(brand)) return "mp4";
}

function hasSvgRoot(bytes: Uint8Array) {
    const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
    const prefix = String.fromCharCode(...bytes.subarray(bom, bom + 4_096));
    const root = /^[\t\n\r ]*(?:<\?xml[\t\n\r ][^<>?]*\?>[\t\n\r ]*)?<svg(?=[\t\n\r />])/u.exec(prefix);
    if (!root) return false;
    const attribute = /[\t\n\r ]+([a-zA-Z_][\w.:-]*)[\t\n\r ]*=[\t\n\r ]*(?:"([^"<>]*)"|'([^'<>]*)')/uy;
    attribute.lastIndex = root[0].length;
    let namespace = false;
    for (let pair = attribute.exec(prefix); pair; pair = attribute.exec(prefix)) {
        if (pair[1] === "xmlns") {
            if (namespace || (pair[2] ?? pair[3]) !== "http://www.w3.org/2000/svg") return false;
            namespace = true;
        }
        if (namespace && /^[\t\n\r ]*\/?>/u.test(prefix.slice(attribute.lastIndex))) return true;
    }
    return false;
}

function matchesTarget(data: Uint8Array, target: Target) {
    switch (target) {
        case "jpg":
        case "png": {
            try { return inspectBytes(data).mime === (target === "jpg" ? "image/jpeg" : "image/png"); }
            catch { return false; }
        }
        case "svg": return hasSvgRoot(data);
        case "ogg": return isOgg(data);
        case "mp4":
        case "m4a":
        case "mov": return isoMediaTarget(data) === target;
    }
}

export function prepareFileExtensionCorrection(filename: unknown, data: Uint8Array): Correction {
    if (!safeFilename(filename)) return { kind: "unsafe-name" };
    const suffix = /\.([a-z0-9]{1,12})(?![\s\S])/iu.exec(filename);
    const target = suffix && !/\.tar\.[a-z0-9]+$/iu.test(filename) ? knownAliases.get(suffix[1].toLowerCase()) : undefined;
    if (!suffix || !target) return { kind: "unchanged" };
    const output = filename.slice(0, suffix.index) + "." + target;
    if (!safeFilename(output)) return { kind: "unsafe-name" };
    if (!data.byteLength || data.byteLength > maxBytes || !matchesTarget(data, target)) return { kind: "unverified" };
    return { kind: "corrected", filename: output };
}

function fileBytes(value: unknown) {
    if (!value || typeof value !== "object" || !("data" in value)) return;
    const { data } = value;
    if (data instanceof Uint8Array) return data;
}

export function registerFixFileExtensions(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { ui } = host;
    if (host.platform !== "windows" || typeof ui.currentPlace !== "function" || typeof ui.offerFileDownload !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const download = ui.offerFileDownload.bind(ui);
    const pick = typeof ui.toast === "function" && typeof ui.chooseLocalFiles === "function" ? ui.chooseLocalFiles.bind(ui) : undefined;
    const register = typeof host.commands?.register === "function" ? host.commands.register.bind(host.commands) : undefined;
    if (!pick && !register) return;
    let active = true;
    let busy = false;
    let generation = 0;
    let cleanupPick: (() => void) | undefined;
    const action = { label: localLabel, onPress() { void choose(); } };
    const settings = host.settings.define({
        fixFileExtensionsEnabled: { type: "switch", title, default: defaults.enabled === true, onChange(enabled) { if (!enabled) invalidate(); } },
        ...(pick && { fixFileExtensionsOpen: { type: "button", title: localLabel, onPress: action.onPress } })
    });
    host.onAccountSwitch(invalidate);
    host.onUnload(() => { active = false; invalidate(); });

    function invalidate() {
        generation++;
        // The native save dialog already owns its own copy when a save is pending.
        cleanupPick?.();
    }

    function currentScope(account: string, channelId?: string | null) {
        const started = generation;
        return () => active && started === generation && settings.fixFileExtensionsEnabled
            && resolveSunbirdCommandAccount(ui, { currentUserId: account, channelId }) === account;
    }

    function ready(report: Report) {
        if (!settings.fixFileExtensionsEnabled) {
            report("Active la correction des extensions dans les réglages Midnightcord.");
            return false;
        }
        if (busy) {
            report("Une copie est déjà en cours.");
            return false;
        }
        return true;
    }

    async function correct(file: unknown, current: Current, report: Report) {
        if (!current()) return;
        const data = fileBytes(file);
        if (!file || typeof file !== "object" || !("filename" in file) || !data?.byteLength || data.byteLength > maxBytes) {
            return report("Sélectionne un fichier local de 8 Mio maximum.");
        }
        const result = prepareFileExtensionCorrection(file.filename, data);
        if (result.kind !== "corrected") return report({
            "unsafe-name": "Le nom du fichier est invalide pour l’enregistrement.",
            unchanged: "Aucune correction n’est prévue pour cette extension.",
            unverified: "Le contenu du fichier ne correspond pas au format de l’extension proposée."
        }[result.kind]);
        if (!current()) return;
        try {
            const saved = await download({ filename: result.filename, data });
            if (!current() || saved === "cancelled") return;
            if (saved === "saved") report("La copie a été enregistrée avec l’extension corrigée.");
            else if (saved === "exists") report("Un fichier porte déjà ce nom. Choisis une autre destination.");
            else report("Impossible d’enregistrer la copie.");
        } catch {
            if (current()) report("Impossible d’enregistrer la copie.");
        }
    }

    async function choose() {
        if (!active || !pick) return;
        const report = (message: string) => { try { ui.toast?.(message); } catch { } };
        const account = resolveSunbirdCommandAccount(ui, {});
        if (!account) return report("Compte Discord actif indisponible.");
        if (!ready(report)) return;
        const current = currentScope(account);
        if (!current()) return;
        busy = true;
        let files: LocalFile[] | null | undefined;
        try {
            files = await pick({ maxBytes, maxFiles: 1 });
            cleanupPick = erase;
            if (!current() || files === null) return;
            if (!Array.isArray(files) || files.length !== 1) return report("Sélectionne un seul fichier local.");
            await correct(files[0], current, report);
        } catch {
            if (current()) report("Impossible de lire le fichier sélectionné.");
        } finally {
            erase();
            busy = false;
        }

        function erase() {
            const selected = files;
            files = undefined;
            if (cleanupPick === erase) cleanupPick = undefined;
            if (!Array.isArray(selected)) return;
            for (const file of selected) {
                try { fileBytes(file)?.fill(0); } catch { }
            }
        }
    }

    register?.({
        name: "midnightcord-corriger-extension",
        description: "Enregistrer une copie locale avec une extension correspondant au format détecté",
        options: [{ name: "fichier", type: "attachment", description: "Fichier local de 8 Mio maximum", required: true }],
        async execute(_args, context) {
            const account = resolveSunbirdCommandAccount(ui, context);
            if (!active || !account) return;
            const reply = (message: string) => { try { context.reply(message); } catch { } };
            if (!ready(reply)) return;
            const current = currentScope(account, context.channelId);
            if (!current()) return;
            busy = true;
            try { await correct(context.options?.fichier, current, reply); }
            finally { busy = false; }
        }
    });

    return {
        title,
        description: pick ? "Vérifie le format du fichier choisi avant d’enregistrer une copie avec la bonne extension."
            : "Vérifie le format et enregistre une copie avec /midnightcord-corriger-extension.",
        ...(pick && { buttons: [action] })
    };
}
