/*
 * Local port of Midnightcord Classic's AnonymiseFileNames by fawn.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { filenameDateTokens, isFilenameDateFormat, isFilenameRandomLength, isSafeFilenameStem } from "./anonymise-file-names-options.mjs";
import { resolveSunbirdCommandAccount } from "./command-account.mts";

const title = "Anonymiser le nom d’un fichier";
const maxBytes = 8 * 1024 * 1024;
const defaultStem = "image";
const defaultDateFormat = "YYYY-MM-DD_HH-mm-ss-SSS";
const defaultRandomLength = 7;
const randomCharacters = "0123456789bdfhjkmnpqrstvwxz";
const methods = {
    "0": { mode: "random", label: "Caractères aléatoires" },
    "1": { mode: "consistent", label: "Nom fixe" },
    "2": { mode: "timestamp", label: "Horodatage brut" },
    "3": { mode: "date", label: "Date formatée" }
} as const;
type MethodOrdinal = keyof typeof methods;
type Method = typeof methods[MethodOrdinal]["mode"];
const methodOptions = (Object.keys(methods) as MethodOrdinal[]).map(value => ({ value, label: methods[value].label }));

interface NamingOptions { method: Method; consistent: string; dateFormat: string; randomisedLength: number; spoilerMessages: boolean; }
interface Defaults { enabled?: boolean; method?: number; consistent?: string; dateFormat?: string; randomisedLength?: number; spoilerMessages?: boolean; }
interface CommandContext {
    currentUserId?: string | null;
    channelId?: string | null;
    options?: { fichier?: unknown; };
    reply(text: string): void;
}
type DownloadResult = "saved" | "cancelled" | "exists" | "invalid-location" | "unavailable" | "failed";
type Switch = { type: "switch"; title: string; default: boolean; onChange?(enabled: boolean): void; };
type Text = { type: "text"; title: string; description?: string; default: string; };
interface Settings {
    anonymiseFileNamesEnabled: boolean;
    anonymiseFileNamesMethod: MethodOrdinal;
    anonymiseFileNamesConsistent: string;
    anonymiseFileNamesDateFormat: string;
    anonymiseFileNamesRandomisedLength: number;
    anonymiseFileNamesSpoilerMessages: boolean;
}

interface Host {
    platform?: string;
    settings: { define(schema: {
        anonymiseFileNamesEnabled: Switch;
        anonymiseFileNamesSpoilerMessages: Switch;
        anonymiseFileNamesMethod: { type: "select"; title: string; options: typeof methodOptions; default: MethodOrdinal; };
        anonymiseFileNamesConsistent: Text;
        anonymiseFileNamesDateFormat: Text;
        anonymiseFileNamesRandomisedLength: { type: "number"; title: string; default: number; };
    }): Settings; };
    commands: { register(command: {
        name: string;
        description: string;
        options: [{ name: "fichier"; type: "attachment"; description: string; required: true; }];
        execute(args: string, context: CommandContext): Promise<void>;
    }): void; };
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: () => void): void;
    ui: {
        currentPlace?(): { currentUserId?: string | null; channelId?: string | null; };
        offerFileDownload?(file: { filename: string; data: Uint8Array; }): Promise<DownloadResult>;
    };
}

function isMethodOrdinal(value: unknown): value is MethodOrdinal {
    return typeof value === "string" && Object.hasOwn(methods, value);
}

function formatLocalDate(now: Date, template: string) {
    if (!isFilenameDateFormat(template) || !Number.isFinite(now.getTime())) return;
    const parts = {
        YYYY: String(now.getFullYear()).padStart(4, "0"), MM: String(now.getMonth() + 1).padStart(2, "0"),
        DD: String(now.getDate()).padStart(2, "0"), HH: String(now.getHours()).padStart(2, "0"),
        mm: String(now.getMinutes()).padStart(2, "0"), ss: String(now.getSeconds()).padStart(2, "0"),
        SSS: String(now.getMilliseconds()).padStart(3, "0")
    };
    return template.replace(filenameDateTokens, token => parts[token as keyof typeof parts]);
}

function fileExtension(filename: unknown) {
    if (typeof filename !== "string" || !filename.length || filename.length > 255
        || /[<>:"/\\|?*\p{Cc}\p{Bidi_Control}]/u.test(filename) || /[ .](?![\s\S])/u.test(filename)) return;
    const lastDot = filename.lastIndexOf(".");
    if (lastDot < 1) return "";
    const combined = /\.tar\.[a-z0-9]{1,12}(?![\s\S])/iu.exec(filename);
    const extension = combined && combined.index > 0 ? combined[0] : filename.slice(lastDot);
    if (/^\.[a-z0-9]{1,12}(?:\.[a-z0-9]{1,12})?(?![\s\S])/iu.test(extension)) return extension;
}

export function createAnonymisedFilename(filename: unknown, options: NamingOptions, now = new Date(), random = Math.random) {
    const extension = fileExtension(filename);
    if (extension === undefined || typeof filename !== "string") return;
    let stem: string | undefined;
    switch (options.method) {
        case "random":
            if (!isFilenameRandomLength(options.randomisedLength)) return;
            stem = Array.from({ length: options.randomisedLength }, () => randomCharacters[Math.floor(random() * randomCharacters.length)]).join("");
            if (stem.length !== options.randomisedLength) return;
            break;
        case "consistent": stem = options.consistent; break;
        case "timestamp": stem = String(now.getTime()); break;
        case "date": stem = formatLocalDate(now, options.dateFormat); break;
    }
    if (!isSafeFilenameStem(stem) || (options.method === "timestamp" && !Number.isFinite(now.getTime()))) return;
    const spoiler = options.spoilerMessages || filename.startsWith("SPOILER_");
    return (spoiler ? "SPOILER_" : "") + stem + extension;
}

export function registerAnonymiseFileNames(host: Host, defaults: Defaults = {}) {
    const { ui } = host;
    if (host.platform !== "windows" || typeof ui.currentPlace !== "function" || typeof ui.offerFileDownload !== "function"
        || typeof host.commands?.register !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const download = ui.offerFileDownload.bind(ui);
    let active = true;
    let busy = false;
    let generation = 0;
    const defaultOrdinal = String(defaults.method ?? 0);

    const settings = host.settings.define({
        anonymiseFileNamesEnabled: { type: "switch", title, default: defaults.enabled === true, onChange(enabled) { if (!enabled) generation++; } },
        anonymiseFileNamesMethod: {
            type: "select", title: "Nom de la copie", options: methodOptions, default: isMethodOrdinal(defaultOrdinal) ? defaultOrdinal : "0"
        },
        anonymiseFileNamesRandomisedLength: { type: "number", title: "Longueur du nom aléatoire (1 à 32)", default: isFilenameRandomLength(defaults.randomisedLength) ? defaults.randomisedLength : defaultRandomLength },
        anonymiseFileNamesConsistent: { type: "text", title: "Nom fixe", default: isSafeFilenameStem(defaults.consistent) ? defaults.consistent : defaultStem },
        anonymiseFileNamesDateFormat: {
            type: "text", title: "Format du nom par date", description: "Variables disponibles YYYY, MM, DD, HH, mm, ss et SSS.",
            default: isFilenameDateFormat(defaults.dateFormat) ? defaults.dateFormat : defaultDateFormat
        },
        anonymiseFileNamesSpoilerMessages: { type: "switch", title: "Ajouter le préfixe SPOILER_", default: defaults.spoilerMessages === true }
    });
    host.onAccountSwitch(() => { generation++; });
    host.onUnload(() => { active = false; generation++; });

    host.commands.register({
        name: "midnightcord-anonymiser-fichier",
        description: "Enregistrer une copie locale sous un nom anonyme",
        options: [{ name: "fichier", type: "attachment", description: "Fichier local de 8 Mio maximum", required: true }],
        async execute(_args, context) {
            const account = resolveSunbirdCommandAccount(ui, context);
            if (!active || !account) return;
            const reply = (message: string) => { try { context.reply(message); } catch { } };
            if (!settings.anonymiseFileNamesEnabled) return reply("Active l’anonymisation des noms dans les réglages Midnightcord.");
            if (busy) return reply("Une copie est déjà en cours.");
            const file = context.options?.fichier;
            if (!file || typeof file !== "object" || !("filename" in file) || !("data" in file) || !(file.data instanceof Uint8Array)
                || file.data.byteLength === 0 || file.data.byteLength > maxBytes) return reply("Sélectionne un fichier local de 8 Mio maximum.");

            const ordinal = settings.anonymiseFileNamesMethod;
            const filename = isMethodOrdinal(ordinal) && createAnonymisedFilename(file.filename, {
                method: methods[ordinal].mode, consistent: settings.anonymiseFileNamesConsistent,
                dateFormat: settings.anonymiseFileNamesDateFormat, randomisedLength: settings.anonymiseFileNamesRandomisedLength,
                spoilerMessages: settings.anonymiseFileNamesSpoilerMessages
            });
            if (!filename) return reply("Vérifie l’extension du fichier et le format du nom anonyme dans les réglages.");

            const started = generation;
            const current = () => active && started === generation && settings.anonymiseFileNamesEnabled
                && resolveSunbirdCommandAccount(ui, { currentUserId: account, channelId: context.channelId }) === account;
            if (!current()) return;
            busy = true;
            try {
                const result = await download({ filename, data: file.data });
                if (!current() || result === "cancelled") return;
                if (result === "saved") reply(`Copie enregistrée sous « ${filename} ».`);
                else if (result === "exists") reply("Ce nom existe déjà à cet emplacement. Choisis une autre destination.");
                else reply("Impossible d’enregistrer la copie anonyme.");
            } catch {
                if (current()) reply("Impossible d’enregistrer la copie anonyme.");
            } finally { busy = false; }
        }
    });

    return { title, description: "Crée une copie locale sous un nom anonyme avec /midnightcord-anonymiser-fichier." };
}
