/*
 * Midnightcord port of the AutoZipper archive workflow.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { strToU8, Zip, ZipDeflate } from "fflate";

import { autoZipperDefaultExtensions, parseAutoZipperExtensions } from "./auto-zipper-options.mjs";
import { resolveSunbirdCommandAccount } from "./command-account.mts";
import { isSnowflake } from "./portable-settings.mjs";

type Place = { currentUserId?: string | null; channelId?: string | null; };
type CommandContext = Place & { options?: Record<string, unknown>; subcommand?: string[]; reply(text: string): string; };
type Attachment = { filename: string; data: Uint8Array; };
type FileDownloadResult = "saved" | "cancelled" | "exists" | "invalid-location" | "unavailable" | "failed";
type Option = { name: string; description: string; type: "attachment" | "boolean"; required?: boolean; };
type Subcommand = { name: string; description: string; options: Option[]; };
type Section = { type: "text"; text: string; } | { type: "buttons"; buttons: { label: string; onPress(): void; }[]; };
type Page = { revoke(): void; };

interface Host {
    platform?: string;
    commands?: { register(command: { name: string; description: string; subcommands: Subcommand[];
        execute(args: string, context: CommandContext): Promise<void>; }): (() => void) | void; };
    settings: { define(schema: {
        autoZipperEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
        autoZipperExtensions: { type: "text"; title: string; default: string; onChange(): void; };
        autoZipperOpen?: { type: "button"; title: string; onPress(): void; };
    }): { readonly autoZipperEnabled: boolean; readonly autoZipperExtensions: string; }; };
    ui?: {
        currentPlace?(): Place;
        offerFileDownload?(file: Attachment): Promise<FileDownloadResult>;
        chooseLocalFiles?(options: { maxBytes: number; maxFiles: number; }): Promise<Attachment[] | null>;
        openRevocablePage?(options: { title: string; sections: Section[]; }): Page;
        toast?(text: string): void;
    };
    sleep?(milliseconds: number): Promise<void>;
    onAccountSwitch?(listener: (account: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const maxArchiveBytes = 8 * 1024 * 1024;
const maxNativeFiles = 3;
const maxFilenameBytes = 180;
const maxSuggestedName = 128;
const defaultArchiveName = "archive-midnightcord.zip";
const openLabel = "Préparer une archive ZIP";
const missingExtensions = "Renseigne les extensions à inclure dans les réglages AutoZipper.";
// The desktop JavaScript engine bounds each job to a second.
const chunkBytes = 32 * 1024;
const subcommands = ["un-fichier", "deux-fichiers", "trois-fichiers"];
const reservedFilename = /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\s*\.|$)/i;
const unsafeFilename = /[\\/<>:"|?*\p{Cc}\p{Bidi_Control}\uD800-\uDFFF\u2028\u2029]/u;
const archiveDate = new Date(1980, 0, 1);

class ArchiveLimit extends Error { }

function safeAttachment(value: unknown): Attachment | undefined {
    if (!value || typeof value !== "object" || !("filename" in value) || !("data" in value) || !(value.data instanceof Uint8Array)) return;
    const { filename } = value;
    if (typeof filename !== "string" || !filename.length || filename.length > maxFilenameBytes || filename !== filename.trim()
        || unsafeFilename.test(filename) || filename.endsWith(".") || reservedFilename.test(filename)
        || ["__proto__", "constructor", "prototype"].includes(filename.toLowerCase()) || strToU8(filename).length > maxFilenameBytes) return;
    return { filename, data: value.data };
}

function uniqueNames(files: readonly Attachment[]) {
    const key = (name: string) => name.normalize("NFC").toUpperCase();
    const originals = new Set(files.map(({ filename }) => key(filename)));
    const taken = new Set<string>();
    return files.map(({ filename }) => {
        let name = filename;
        if (taken.has(key(name))) {
            const dot = name.lastIndexOf(".");
            const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
            let index = 2;
            do { name = stem + "_" + index++ + ext; }
            while (taken.has(key(name)) || originals.has(key(name)));
        }
        taken.add(key(name));
        return name;
    });
}

async function makeArchive(files: readonly Attachment[], current: () => boolean, sleep: (milliseconds: number) => Promise<void>) {
    const chunks: Uint8Array[] = [];
    let length = 0;
    let finished = false;
    const zip = new Zip((error, chunk, done) => {
        if (error) throw error;
        if (length + chunk.byteLength > maxArchiveBytes) throw new ArchiveLimit();
        chunks.push(chunk);
        length += chunk.byteLength;
        finished = done;
    });
    try {
        const names = uniqueNames(files);
        for (const [index, { data }] of files.entries()) {
            const stream = new ZipDeflate(names[index], { level: 3 });
            stream.mtime = archiveDate;
            zip.add(stream);
            if (!data.byteLength) stream.push(data, true);
            for (let offset = 0; offset < data.byteLength; offset += chunkBytes) {
                if (offset > 0 || index > 0) await sleep(0);
                if (!current()) return;
                const end = Math.min(offset + chunkBytes, data.byteLength);
                stream.push(data.subarray(offset, end), end === data.byteLength);
            }
        }
        zip.end();
        if (!finished || !current()) return;
        const archive = new Uint8Array(length);
        let offset = 0;
        for (const chunk of chunks) {
            archive.set(chunk, offset);
            offset += chunk.byteLength;
        }
        return archive;
    } finally { zip.terminate(); }
}

function archiveName(files: readonly Attachment[]) {
    if (files.length !== 1) return defaultArchiveName;
    const name = files[0].filename;
    const dot = name.lastIndexOf(".");
    const suggested = (dot > 0 ? name.slice(0, dot) : name) + ".zip";
    return suggested.length <= maxSuggestedName ? suggested : defaultArchiveName;
}

export function registerAutoZipper(host: Host, defaults: { enabled?: boolean; extensions?: string; } = {}) {
    const { ui, commands } = host;
    if (host.platform !== "windows" || typeof ui?.currentPlace !== "function" || typeof ui.offerFileDownload !== "function"
        || typeof host.sleep !== "function" || typeof host.onUnload !== "function"
        || typeof host.onAccountSwitch !== "function") return;
    const register = typeof commands?.register === "function" ? commands.register.bind(commands) : undefined;
    const open = typeof ui.openRevocablePage === "function" && typeof ui.toast === "function" ? ui.openRevocablePage.bind(ui) : undefined;
    const choose = open && typeof ui.chooseLocalFiles === "function" ? ui.chooseLocalFiles.bind(ui) : undefined;
    if (!register && !choose) return;
    const activeUi = ui;
    const place = ui.currentPlace.bind(ui);
    const offer = ui.offerFileDownload.bind(ui);
    const sleep = host.sleep.bind(host);
    let active = true;
    let pending: object | undefined;
    let generation = 0;
    let expectedAccount: string | null | undefined;
    let view: { page?: Page; } | undefined;
    function closeView() {
        const page = view?.page;
        view = undefined;
        try { page?.revoke(); } catch { }
    }

    function invalidate() {
        generation++;
        closeView();
    }

    function accountFor(context: Place = {}) {
        const account = resolveSunbirdCommandAccount(activeUi, context);
        if (account && (expectedAccount === undefined || account === expectedAccount)) return account;
    }

    const imported = parseAutoZipperExtensions(defaults.extensions);
    const settings = host.settings.define({
        autoZipperEnabled: {
            type: "switch", title: "Activer AutoZipper", default: defaults.enabled === true, onChange: invalidate
        },
        autoZipperExtensions: {
            type: "text", title: "Extensions à inclure lorsqu’un filtre est demandé",
            default: imported ? [...imported].join(",") : autoZipperDefaultExtensions, onChange: invalidate
        },
        ...(choose && { autoZipperOpen: { type: "button", title: openLabel, onPress: openConfigurator } })
    });

    function report(message: string) { try { activeUi.toast?.(message); } catch { } }

    function openConfigurator() {
        if (!active || !open || !choose) return;
        if (!settings.autoZipperEnabled) return report("Active AutoZipper dans les réglages Midnightcord.");
        const account = accountFor();
        if (!account) return report("Le compte Discord actif n’a pas pu être identifié.");
        if (pending) return report("Une archive est déjà en cours.");
        const openedIn = generation;
        const inScope = () => active && settings.autoZipperEnabled && generation === openedIn && accountFor() === account;
        const pick = choose;
        const render = open;
        let filter = false;
        function show() {
            closeView();
            if (!inScope()) return;
            const ticket: NonNullable<typeof view> = {};
            view = ticket;
            const current = () => view === ticket && inScope();
            function select(next: boolean) {
                if (!current()) return;
                filter = next;
                show();
            }
            const extensions = parseAutoZipperExtensions(settings.autoZipperExtensions);
            try {
                const page = render({
                    title: "AutoZipper",
                    sections: [
                        { type: "text", text: "Choisis jusqu’à trois fichiers, pour un total de 8 Mio maximum." },
                        { type: "buttons", buttons: [
                            { label: "Tous les fichiers" + (!filter ? " ✓" : ""), onPress() { select(false); } },
                            { label: "Extensions configurées" + (filter ? " ✓" : ""), onPress() { select(true); } }
                        ] },
                        ...(filter ? [{ type: "text" as const, text: extensions?.size ? [...extensions].join(", ") : missingExtensions }] : []),
                        { type: "buttons", buttons: [
                            { label: "Choisir les fichiers…", onPress() {
                                if (!current()) return;
                                if (pending) return report("Une archive est déjà en cours.");
                                if (filter && !extensions?.size) return report(missingExtensions);
                                // The page holds no selection. The picker owns it until this operation settles.
                                closeView();
                                void archiveSelection(inScope, report, filter, () => pick({ maxBytes: maxArchiveBytes, maxFiles: maxNativeFiles }));
                            } },
                            { label: "Annuler", onPress() { if (current()) closeView(); } }
                        ] }
                    ]
                });
                if (current()) ticket.page = page;
                else page.revoke();
            } catch {
                if (current()) {
                    closeView();
                    report("Impossible d’ouvrir AutoZipper.");
                }
            }
        }
        show();
    }

    async function archiveSelection(scope: () => boolean, reply: (message: string) => void, filter: boolean,
        load: () => unknown, commandCount?: number) {
        if (!scope() || !active || !settings.autoZipperEnabled) return;
        if (pending) return reply("Une archive est déjà en cours.");
        const ticket = pending = {};
        const openedIn = generation;
        const current = () => active && pending === ticket && generation === openedIn && settings.autoZipperEnabled && scope();
        const localPicker = commandCount === undefined;
        let ownedFiles: unknown[] | undefined;
        function clearFiles() {
            const selected = ownedFiles;
            ownedFiles = undefined;
            for (const file of selected ?? []) {
                if (file && typeof file === "object" && "data" in file && file.data instanceof Uint8Array) file.data.fill(0);
            }
        }

        let archive: Uint8Array | undefined;
        try {
            let selected: unknown;
            try { selected = await load(); }
            catch { if (current()) reply("Impossible d’ouvrir la sélection de fichiers."); return; }
            if (localPicker && Array.isArray(selected)) ownedFiles = selected;
            if (!current() || selected === null) return;
            if (!Array.isArray(selected) || selected.length < 1 || selected.length > maxNativeFiles
                || (commandCount !== undefined && selected.length !== commandCount)) {
                return reply("Choisis un à trois fichiers.");
            }
            let files = selected.map(safeAttachment).filter(file => file !== undefined);
            if (files.length !== selected.length) return reply("Choisis des fichiers avec des noms simples compatibles Windows.");
            selected = undefined;
            const tooLarge = () => files.reduce((length, file) => length + file.data.byteLength, 0) > maxArchiveBytes;
            const sourceSizeError = "Les fichiers sélectionnés dépassent 8 Mio au total.";
            if (localPicker && tooLarge()) return reply(sourceSizeError);
            if (filter) {
                const extensions = parseAutoZipperExtensions(settings.autoZipperExtensions);
                if (!extensions?.size) return reply(missingExtensions);
                files = files.filter(({ filename }) => {
                    const dot = filename.lastIndexOf(".");
                    return dot >= 0 && extensions.has(filename.slice(dot).toLowerCase());
                });
                if (!files.length) return reply("Aucun fichier sélectionné ne correspond aux extensions AutoZipper.");
            }
            if (!localPicker && tooLarge()) return reply(sourceSizeError);
            const filename = archiveName(files);
            const count = files.length;
            archive = await makeArchive(files, current, sleep);
            clearFiles();
            files = [];
            if (!archive || !current()) return;
            const outcome = await offer({ filename, data: archive });
            if (!current() || outcome === "cancelled") return;
            if (outcome === "saved") reply("Archive ZIP enregistrée (" + count + (count === 1 ? " fichier)." : " fichiers)."));
            else if (outcome === "exists") reply("Ce fichier existe déjà. Choisis un autre nom.");
            else reply("Impossible d’enregistrer l’archive avec le sélecteur Sunbird.");
        } catch (error) {
            if (current()) reply(error instanceof ArchiveLimit ? "L’archive ZIP dépasse la limite de 8 Mio."
                : "Impossible de préparer cette archive ZIP.");
        } finally {
            clearFiles();
            archive?.fill(0);
            if (pending === ticket) pending = undefined;
        }
    }

    host.onAccountSwitch(account => {
        expectedAccount = isSnowflake(account) ? account : null;
        invalidate();
    });
    const registered = register?.({
        name: "midnightcord-zipper",
        description: "Compresser des fichiers choisis sur cet appareil dans un ZIP",
        subcommands: subcommands.map((name, offset) => ({
            name, description: "Créer une archive de " + (offset + 1) + (offset ? " fichiers" : " fichier"),
            options: [
                ...Array.from({ length: offset + 1 }, (_, index): Option => ({
                    name: "fichier-" + (index + 1), type: "attachment", required: true, description: "Fichier à ajouter à l’archive"
                })),
                { name: "filtrer", type: "boolean", description: "Inclure uniquement les extensions AutoZipper configurées" }
            ]
        })),
        async execute(_args, context) {
            const account = accountFor(context);
            if (!active || !account) return;
            let channel: string | null | undefined;
            try {
                const where = place();
                if (where.currentUserId !== account || !isSnowflake(where.channelId)) return;
                channel = where.channelId;
            } catch { return; }
            const reply = (message: string) => { try { context.reply(message); } catch { } };
            if (!settings.autoZipperEnabled) { reply("Active AutoZipper dans les réglages Midnightcord."); return; }
            if (pending) { reply("Une archive est déjà en cours."); return; }
            const kind = context.subcommand?.length === 1 ? context.subcommand[0] : "";
            const count = subcommands.indexOf(kind) + 1;
            const requested = context.options ?? {};
            if (!count || (requested.filtrer !== undefined && typeof requested.filtrer !== "boolean")) return;
            const scope = () => {
                try {
                    const where = place();
                    return where.currentUserId === account && where.channelId === channel;
                } catch { return false; }
            };
            await archiveSelection(scope, reply, requested.filtrer === true,
                () => Array.from({ length: count }, (_, index) => requested["fichier-" + (index + 1)]), count);
        }
    });
    host.onUnload(() => {
        active = false;
        invalidate();
        registered?.();
    });
    return {
        title: "AutoZipper",
        description: "Compresse une sélection de fichiers locaux dans une archive ZIP.",
        ...(choose && { buttons: [{ label: openLabel, onPress: openConfigurator }] })
    };
}
