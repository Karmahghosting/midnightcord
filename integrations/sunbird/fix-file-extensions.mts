/*
 * Local port of Midnightcord Classic’s FixFileExtensions by thororen.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import * as imagePolicy from "../../src/midnightcordplugins/imageOptimizer/helpers.ts";
import { resolveSunbirdCommandAccount } from "./command-account.mts";

const { inspectBytes } = (Reflect.get(imagePolicy, "default") as typeof imagePolicy | undefined) ?? imagePolicy;
const title = "Corriger l’extension d’un fichier";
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
interface Context { currentUserId?: string | null; channelId?: string | null; options?: { fichier?: unknown; }; reply(text: string): void; }
interface Host {
    platform?: string;
    settings: { define(schema: { fixFileExtensionsEnabled: { type: "switch"; title: string; default: boolean; onChange(enabled: boolean): void; }; }):
        { readonly fixFileExtensionsEnabled: boolean; }; };
    commands: { register(command: {
        name: string; description: string;
        options: [{ name: "fichier"; type: "attachment"; description: string; required: true; }];
        execute(args: string, context: Context): Promise<void>;
    }): void; };
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: () => void): void;
    ui: {
        currentPlace?(): { currentUserId?: string | null; channelId?: string | null; };
        offerFileDownload?(file: { filename: string; data: Uint8Array; }): Promise<DownloadResult>;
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

export function registerFixFileExtensions(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { ui } = host;
    if (host.platform !== "windows" || typeof ui.currentPlace !== "function" || typeof ui.offerFileDownload !== "function"
        || typeof host.commands?.register !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const download = ui.offerFileDownload.bind(ui);
    let active = true;
    let busy = false;
    let generation = 0;
    const settings = host.settings.define({
        fixFileExtensionsEnabled: { type: "switch", title, default: defaults.enabled === true, onChange(enabled) { if (!enabled) generation++; } }
    });
    host.onAccountSwitch(() => { generation++; });
    host.onUnload(() => { active = false; generation++; });

    host.commands.register({
        name: "midnightcord-corriger-extension",
        description: "Enregistrer une copie locale avec une extension correspondant au format détecté",
        options: [{ name: "fichier", type: "attachment", description: "Fichier local de 8 Mio maximum", required: true }],
        async execute(_args, context) {
            const account = resolveSunbirdCommandAccount(ui, context);
            if (!active || !account) return;
            const reply = (message: string) => { try { context.reply(message); } catch { } };
            if (!settings.fixFileExtensionsEnabled) return reply("Active la correction des extensions dans les réglages Midnightcord.");
            if (busy) return reply("Une copie est déjà en cours.");
            const file = context.options?.fichier;
            if (!file || typeof file !== "object" || !("filename" in file) || !("data" in file) || !(file.data instanceof Uint8Array)
                || !file.data.byteLength || file.data.byteLength > maxBytes) return reply("Sélectionne un fichier local de 8 Mio maximum.");
            const result = prepareFileExtensionCorrection(file.filename, file.data);
            if (result.kind !== "corrected") return reply({
                "unsafe-name": "Le nom du fichier est invalide pour l’enregistrement.",
                unchanged: "Aucune correction n’est prévue pour cette extension.",
                unverified: "Le contenu du fichier ne correspond pas au format de l’extension proposée."
            }[result.kind]);

            const started = generation;
            const current = () => active && started === generation && settings.fixFileExtensionsEnabled
                && resolveSunbirdCommandAccount(ui, { currentUserId: account, channelId: context.channelId }) === account;
            if (!current()) return;
            busy = true;
            try {
                const saved = await download({ filename: result.filename, data: file.data });
                if (!current() || saved === "cancelled") return;
                if (saved === "saved") reply("La copie a été enregistrée avec l’extension corrigée.");
                else if (saved === "exists") reply("Un fichier porte déjà ce nom. Choisis une autre destination.");
                else reply("Impossible d’enregistrer la copie.");
            } catch {
                if (current()) reply("Impossible d’enregistrer la copie.");
            } finally { busy = false; }
        }
    });

    return { title, description: "Vérifie le format et enregistre une copie avec /midnightcord-corriger-extension." };
}
