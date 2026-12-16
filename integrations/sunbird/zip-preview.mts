/*
 * Midnightcord port of the ZipPreview archive listing.
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { strFromU8 } from "fflate";

import { resolveSunbirdCommandAccount } from "./command-account.mts";
import { fileText } from "./copy-file-contents.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { type Attachment, hasVisibleMessageFlags, isVisibleAttachment, originalUrl } from "./uncompressed-images.mts";
import { maxZipCompressedBytes, maxZipTextBytes, type InflateZipMember } from "./zip-preview-native.mts";

const maxArchiveBytes = 16 * 1024 * 1024;
const maxNativeFileBytes = 8 * 1024 * 1024;
const maxMessageAttachments = 25;
const maxEntries = 1_000;
const maxDisplayLength = 28_000;
const maxNameBytes = 4_096;
const filesPerPage = 6;
const localPreviewSeconds = 60;
const endSignature = 0x06054b50;
const directorySignature = 0x02014b50;
const localSignature = 0x04034b50;
const descriptorSignature = 0x08074b50;
const zip64Value = 0xffffffff;
const previewTitle = "Contenu de l’archive ZIP";
const openArchiveLabel = "Ouvrir une archive ZIP";

interface PageHandle { close(): void; revoke?(): void; }
interface PreviewButton { label: string; onPress(): void; }
interface PreviewPage {
    title: string;
    sections: ({ type: "code"; text: string; monospace: boolean; highlight: boolean; }
        | { type: "text"; text: string; }
        | { type: "buttons"; buttons: PreviewButton[]; })[];
    onClose?(): void;
}
interface Place { currentUserId?: string | null; channelId?: string | null; }
interface LocalPlace { account: string; channel: string | null; }
interface MessageContext extends Place {
    messageId: string;
    message?: { id: string; channel_id: string; flags?: number; attachments?: (Attachment & { size: number; })[]; };
}
interface ZipAttachment { id: string; name: string; address: string; size: number; }

interface Host {
    platform?: string;
    sleep?(milliseconds: number): Promise<void>;
    fetchBytes?(url: string, options: { maxBytes: number; }): Promise<{ readonly status: number; readonly body: Uint8Array; }>;
    settings: {
        define(schema: {
            zipPreviewEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
            zipPreviewOpen?: { type: "button"; title: string; onPress(): void; };
        }): { readonly zipPreviewEnabled: boolean; };
    };
    commands?: {
        register(command: {
            name: string;
            description: string;
            options: { name: string; description: string; type: "attachment"; required: boolean; }[];
            execute(args: string, context: { options?: Record<string, unknown>; reply(text: string): string; }): Promise<void>;
        }): () => void;
    };
    ui: {
        currentPlace?(): Place;
        addMessageAction?(options: {
            label: string;
            visible(context: MessageContext): boolean;
            onPress(context: MessageContext): void;
        }): () => void;
        chooseLocalFile?(options: { maxBytes: number; }): Promise<Uint8Array | null>;
        choose?(options: { title: string; options: string[]; }): Promise<number>;
        openPage?(options: PreviewPage): PageHandle;
        openRevocablePage?(options: PreviewPage): PageHandle & { revoke(): void; };
        supportsRevocablePageOnClose?: boolean;
        copy?(text: string): void;
        showSheet?(options: { title: string; text: string; monospace: boolean; highlight: boolean; options: string[]; }): Promise<number>;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

interface Entry {
    name: string;
    size: number;
    nameStart: number;
    nameLength: number;
    localOffset: number;
    localStart: number;
    compressedSize: number;
    flags: number;
    method: number;
    crc: number;
    attributes: number;
}
interface Directory { start: number; entries: Entry[]; }

class ArchiveLimit extends Error { }

function findEnd(view: DataView) {
    const earliest = Math.max(0, view.byteLength - 22 - 0xffff);
    for (let offset = view.byteLength - 22; offset >= earliest; offset--) {
        if (view.getUint32(offset, true) === endSignature && offset + 22 + view.getUint16(offset + 20, true) === view.byteLength) {
            return offset;
        }
    }
    throw new Error();
}

// Walk only validated ZIP32 directory headers. Compressed file data is never
// inflated, even for an archive advertising a huge size after decompression.
function readDirectory(data: Uint8Array): Directory {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const end = findEnd(view);
    const count = view.getUint16(end + 10, true);
    const size = view.getUint32(end + 12, true);
    const start = view.getUint32(end + 16, true);
    if (view.getUint16(end + 4, true) !== 0 || view.getUint16(end + 6, true) !== 0
        || view.getUint16(end + 8, true) !== count || size === zip64Value || start === zip64Value || count > maxEntries) {
        throw new ArchiveLimit();
    }
    if (start + size !== end) throw new Error();

    let offset = start;
    const entries: Entry[] = [];
    for (let index = 0; index < count; index++) {
        if (offset + 46 > end || view.getUint32(offset, true) !== directorySignature) throw new Error();
        const flags = view.getUint16(offset + 8, true);
        const method = view.getUint16(offset + 10, true);
        const crc = view.getUint32(offset + 16, true);
        const compressedSize = view.getUint32(offset + 20, true);
        const originalSize = view.getUint32(offset + 24, true);
        const nameLength = view.getUint16(offset + 28, true);
        const extraLength = view.getUint16(offset + 30, true);
        const commentLength = view.getUint16(offset + 32, true);
        const attributes = view.getUint32(offset + 38, true);
        const localOffset = view.getUint32(offset + 42, true);
        if (view.getUint16(offset + 34, true) !== 0 || compressedSize === zip64Value || originalSize === zip64Value
            || localOffset === zip64Value || nameLength > maxNameBytes) throw new ArchiveLimit();
        const nameStart = offset + 46;
        const nextOffset = nameStart + nameLength + extraLength + commentLength;
        if (!nameLength || nextOffset > end || localOffset + 30 > start
            || view.getUint32(localOffset, true) !== localSignature) throw new Error();
        const localStart = localOffset + 30 + view.getUint16(localOffset + 26, true) + view.getUint16(localOffset + 28, true);
        if (localStart + compressedSize > start) throw new Error();

        const name = strFromU8(data.subarray(nameStart, nameStart + nameLength), (flags & 0x0800) === 0)
            .replaceAll("\\", "/");
        entries.push({ name, size: originalSize, nameStart, nameLength, localOffset, localStart, compressedSize, flags, method, crc, attributes });
        offset = nextOffset;
    }
    if (offset !== end) throw new Error();
    return { start, entries: entries.sort((left, right) => left.name.localeCompare(right.name)) };
}

function verifiedTextMembers(data: Uint8Array, { start, entries }: Directory, allowDeflate: boolean) {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const ranges = [...entries].sort((left, right) => left.localOffset - right.localOffset);
    let previousEnd = 0;
    for (const entry of ranges) {
        const { localOffset, localStart, compressedSize, size, flags, method, crc, nameStart, nameLength } = entry;
        const supportedFlags = method === 8 ? 0x080e : 0x0808;
        if (localOffset < previousEnd || (method !== 0 && method !== 8) || (flags & ~supportedFlags)
            || (method === 0 && compressedSize !== size)
            || view.getUint16(localOffset + 6, true) !== flags || view.getUint16(localOffset + 8, true) !== method
            || view.getUint16(localOffset + 26, true) !== nameLength
            || !data.subarray(nameStart, nameStart + nameLength).every((byte, index) => byte === data[localOffset + 30 + index])) return [];
        const localCrc = view.getUint32(localOffset + 14, true);
        const localPacked = view.getUint32(localOffset + 18, true);
        const localSize = view.getUint32(localOffset + 22, true);
        const localMatches = localCrc === crc && localPacked === compressedSize && localSize === size;
        const dataEnd = localStart + compressedSize;
        if (flags & 8) {
            if ((!localMatches && (localCrc !== 0 || localPacked !== 0 || localSize !== 0))
                || dataEnd + 16 > start || view.getUint32(dataEnd, true) !== descriptorSignature
                || view.getUint32(dataEnd + 4, true) !== crc || view.getUint32(dataEnd + 8, true) !== compressedSize
                || view.getUint32(dataEnd + 12, true) !== size) return [];
            previousEnd = dataEnd + 16;
        } else {
            if (!localMatches) return [];
            previousEnd = dataEnd;
        }
    }
    return entries.filter(({ name, size, method, compressedSize, attributes }) => {
        const unixType = (attributes >>> 16) & 0xf000;
        return (method === 0 || (allowDeflate && compressedSize > 0 && compressedSize <= maxZipCompressedBytes))
            && size > 0 && size <= maxZipTextBytes
            && (attributes & 0x10) === 0 && (unixType === 0 || unixType === 0x8000)
            && !/[:\p{C}\u2028\u2029]/u.test(name) && name.split("/").every(part => part && part !== "." && part !== "..");
    });
}

function readMemberText(bytes: Uint8Array, entry: Entry) {
    if (bytes.length !== entry.size) throw new Error();
    let crc = 0xffffffff;
    for (const byte of bytes) {
        crc ^= byte;
        for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    if (((crc ^ 0xffffffff) >>> 0) !== entry.crc) throw new Error();
    return fileText(bytes);
}

function displayName(name: string) {
    const clean = name.replace(/[\p{C}\u2028\u2029]/gu, "\uFFFD");
    const characters = Array.from(clean);
    return characters.length > 200 ? characters.slice(0, 199).join("") + "…" : clean;
}

function renderDirectory(directory: Directory) {
    const entries = directory.entries.filter(entry => !entry.name.endsWith("/"));
    if (!entries.length) return "L’archive ne contient aucun fichier.";
    let text = entries.length === 1 ? "1 fichier" : entries.length + " fichiers";
    for (const [index, entry] of entries.entries()) {
        const line = "\n" + displayName(entry.name) + "  ·  " + entry.size + " o";
        if (text.length + line.length > maxDisplayLength) {
            return text + "\n… " + (entries.length - index) + " entrées masquées.";
        }
        text += line;
    }
    return text;
}

function archiveDirectory(data: Uint8Array, report: (text: string) => void) {
    try { return readDirectory(data); }
    catch (error) {
        report(error instanceof ArchiveLimit
            ? "Cet aperçu accepte les ZIP classiques en un seul fichier, avec 1 000 entrées au maximum."
            : "L’archive ZIP est illisible.");
    }
}

function archiveText(data: Uint8Array, report: (text: string) => void) {
    const directory = archiveDirectory(data, report);
    return directory && renderDirectory(directory);
}

function messageArchives({ channelId, messageId, message }: MessageContext) {
    if (!isSnowflake(channelId) || !isSnowflake(messageId) || message?.id !== messageId || message.channel_id !== channelId
        || !hasVisibleMessageFlags(message.flags) || !Array.isArray(message.attachments)
        || message.attachments.length > maxMessageAttachments) return [];
    const files: ZipAttachment[] = [];
    const ids = new Set<string>();
    for (const attachment of message.attachments) {
        if (!isVisibleAttachment(attachment) || !/\.zip$/i.test(attachment.filename)
            || !Number.isSafeInteger(attachment.size) || attachment.size < 22 || attachment.size > maxNativeFileBytes) continue;
        const address = originalUrl(attachment.url, channelId, attachment);
        if (address && address === attachment.url) {
            if (ids.has(attachment.id)) return [];
            ids.add(attachment.id);
            files.push({ id: attachment.id, name: attachment.filename, address, size: attachment.size });
        }
    }
    return files;
}

export function registerZipPreview(host: Host, defaults: { enabled?: boolean; } = {}, inflate?: InflateZipMember) {
    if (!["windows", "linux", "macos"].includes(host.platform ?? "") || typeof host.onUnload !== "function") return;
    const { ui } = host;
    const showSheet = typeof ui.showSheet === "function" ? ui.showSheet.bind(ui) : undefined;
    const register = showSheet && typeof host.commands?.register === "function" ? host.commands.register.bind(host.commands) : undefined;
    const openRevocable = typeof ui.openRevocablePage === "function" ? ui.openRevocablePage.bind(ui) : undefined;
    const open = openRevocable ?? (typeof ui.openPage === "function" ? ui.openPage.bind(ui) : undefined);
    const followsAccount = typeof ui.currentPlace === "function" && typeof host.onAccountSwitch === "function" && typeof ui.toast === "function";
    const chooseFile = followsAccount && open && typeof ui.chooseLocalFile === "function" ? ui.chooseLocalFile.bind(ui) : undefined;
    const wait = typeof host.sleep === "function" ? host.sleep.bind(host) : undefined;
    const openLocalText = ui.supportsRevocablePageOnClose === true && wait ? openRevocable : undefined;
    const copy = typeof ui.copy === "function" ? ui.copy.bind(ui) : undefined;
    const fetchArchive = followsAccount && openRevocable && typeof ui.addMessageAction === "function" && typeof host.fetchBytes === "function"
        ? host.fetchBytes.bind(host) : undefined;
    if (!register && !chooseFile && !fetchArchive) return;
    let active = true;
    let activeAccount: string | undefined;
    let revision = 0;
    let pending = false;
    let page: PageHandle | undefined;
    let localPage = 0;
    let retainedData: Uint8Array | undefined;
    let unregister: (() => void) | undefined;

    function closePage(handle: PageHandle | undefined) {
        try {
            if (handle?.revoke) handle.revoke();
            else handle?.close();
        } catch { }
    }

    function invalidatePreview() {
        revision++;
        const data = retainedData;
        retainedData = undefined;
        data?.fill(0);
        const previous = page;
        page = undefined;
        closePage(previous);
    }

    function removeCommand() {
        const remove = unregister;
        unregister = undefined;
        remove?.();
    }

    const settings = host.settings.define({
        zipPreviewEnabled: {
            type: "switch", title: "Activer l’aperçu local des archives ZIP", default: defaults.enabled === true, onChange: refresh
        },
        ...(chooseFile && { zipPreviewOpen: { type: "button", title: openArchiveLabel, onPress: openLocalArchive } })
    });

    function notify(message: string) { try { ui.toast?.(message); } catch { } }

    function canPreview(account: string | null): account is string {
        return active && settings.zipPreviewEnabled === true && account !== null && (activeAccount === undefined || account === activeAccount);
    }

    function showNativePreview(openPage: (spec: PreviewPage) => PageHandle, text: string | undefined, current: () => boolean) {
        if (text === undefined || !current()) return;
        const result = openPage({ title: previewTitle, sections: [{ type: "code", text, monospace: true, highlight: false }] });
        if (current()) page = result;
        else closePage(result);
    }

    function localPlace(): LocalPlace | undefined {
        try {
            const place = ui.currentPlace?.();
            if (isSnowflake(place?.currentUserId) && (place.channelId == null || isSnowflake(place.channelId))) {
                return { account: place.currentUserId, channel: place.channelId ?? null };
            }
        } catch { }
    }

    function localCurrent(expected: number, scope: LocalPlace) {
        const current = localPlace();
        return revision === expected && canPreview(scope.account) && current?.account === scope.account && current.channel === scope.channel;
    }

    async function watchLocalPreview(expected: number, scope: LocalPlace) {
        if (!wait) return;
        try {
            for (let seconds = 0; seconds < localPreviewSeconds && localCurrent(expected, scope); seconds++) await wait(1_000);
        } catch { }
        if (revision === expected) invalidatePreview();
    }

    async function showSelectedText(scope: LocalPlace, entry: Entry, data: Uint8Array) {
        if (!openLocalText) return;
        const expected = revision + 1;
        let text: string | undefined;
        if (entry.method === 0) {
            try { text = readMemberText(data.subarray(entry.localStart, entry.localStart + entry.size), entry); }
            catch { }
            finally { invalidatePreview(); }
        } else if (inflate) {
            const input = data.slice(entry.localStart, entry.localStart + entry.compressedSize);
            invalidatePreview();
            if (!localCurrent(expected, scope)) { input.fill(0); return; }
            retainedData = input;
            const current = () => retainedData === input && localCurrent(expected, scope);
            void watchLocalPreview(expected, scope);
            let output: Uint8Array | undefined;
            try {
                output = await inflate(input, entry.size, current);
                if (!current()) return;
                if (output) text = readMemberText(output, entry);
            } catch { }
            finally {
                if (retainedData === input) retainedData = undefined;
                input.fill(0);
                output?.fill(0);
            }
        }
        if (!localCurrent(expected, scope)) return;
        if (!text) {
            invalidatePreview();
            return notify("Impossible de lire ce fichier ZIP en texte UTF-8.");
        }

        const dismiss = () => { if (revision === expected) invalidatePreview(); };
        const buttons: PreviewButton[] = [{ label: "Fermer", onPress: dismiss }];
        if (copy) buttons.unshift({ label: "Copier le texte", onPress() {
            if (!localCurrent(expected, scope)) return dismiss();
            try { copy(text); notify("Contenu copié."); }
            catch { notify("La copie n’a pas abouti."); }
        } });
        try {
            const result = openLocalText({ title: displayName(entry.name), onClose: dismiss, sections: [
                { type: "code", text, monospace: true, highlight: false }, { type: "buttons", buttons }
            ] });
            if (localCurrent(expected, scope)) {
                page = result;
                if (entry.method === 0) void watchLocalPreview(expected, scope);
            } else closePage(result);
        } catch { if (localCurrent(expected, scope)) notify("Impossible d’afficher le fichier texte."); }
    }

    function showLocalDirectory(scope: LocalPlace, data: Uint8Array, directory: string, entries: readonly Entry[], expected: number, offset = 0) {
        if (!openLocalText || !localCurrent(expected, scope) || retainedData !== data) return;
        const marker = ++localPage;
        const previous = page;
        page = undefined;
        closePage(previous);
        const samePage = () => localPage === marker && revision === expected && retainedData === data;
        const current = () => samePage() && localCurrent(expected, scope);
        const dismiss = () => { if (samePage()) invalidatePreview(); };
        const buttons: PreviewButton[] = [];
        if (offset > 0) buttons.push({ label: "Page précédente", onPress() {
            if (current()) showLocalDirectory(scope, data, directory, entries, expected, offset - filesPerPage);
            else dismiss();
        } });
        if (offset + filesPerPage < entries.length) buttons.push({ label: "Page suivante", onPress() {
            if (current()) showLocalDirectory(scope, data, directory, entries, expected, offset + filesPerPage);
            else dismiss();
        } });
        buttons.push({ label: "Fermer", onPress: dismiss });
        try {
            const result = openLocalText({ title: previewTitle, onClose: dismiss, sections: [
                { type: "code", text: directory, monospace: true, highlight: false },
                { type: "text", text: inflate ? "Ouvre un fichier texte de 24 Kio maximum."
                    : "Ouvre un fichier texte non compressé de 24 Kio maximum." },
                ...entries.slice(offset, offset + filesPerPage).map(entry => ({
                    type: "buttons" as const, buttons: [{ label: displayName(entry.name), onPress() {
                        if (current()) void showSelectedText(scope, entry, data);
                        else dismiss();
                    } }]
                })),
                { type: "buttons", buttons }
            ] });
            if (current()) page = result;
            else { closePage(result); dismiss(); }
        } catch {
            if (current()) notify("Impossible d’afficher les fichiers texte de cette archive.");
            dismiss();
        }
    }

    async function openLocalArchive() {
        if (!chooseFile || !open || !active || pending) return;
        if (!settings.zipPreviewEnabled) return notify("Active l’aperçu ZIP dans les réglages Midnightcord.");
        const account = resolveSunbirdCommandAccount(ui, {});
        if (!canPreview(account)) return notify("Compte Discord actif indisponible.");
        const scope = openLocalText ? localPlace() : undefined;
        invalidatePreview();
        const expected = revision;
        const current = () => revision === expected && canPreview(account) && resolveSunbirdCommandAccount(ui, {}) === account;
        pending = true;
        try {
            const data = await chooseFile({ maxBytes: maxNativeFileBytes });
            let text: string | undefined;
            try {
                if (!current() || data === null) return;
                if (!(data instanceof Uint8Array) || data.byteLength > maxNativeFileBytes) {
                    return notify("Sélectionne une archive ZIP de 8 Mio maximum.");
                }
                const directory = archiveDirectory(data, notify);
                if (!directory) return;
                text = renderDirectory(directory);
                if (scope && scope.account === account && localCurrent(expected, scope)) {
                    const entries = verifiedTextMembers(data, directory, Boolean(inflate));
                    if (entries.length) {
                        retainedData = data;
                        showLocalDirectory(scope, data, text, entries, expected);
                        if (retainedData === data) void watchLocalPreview(expected, scope);
                        return;
                    }
                }
            } finally {
                if (data instanceof Uint8Array && retainedData !== data) data.fill(0);
            }
            showNativePreview(open, text, current);
        } catch {
            if (current()) notify("Impossible d’ouvrir l’archive ZIP. Sélectionne un fichier local de 8 Mio maximum.");
        } finally {
            pending = false;
        }
    }

    function messageAccount(context: MessageContext) {
        if (!isSnowflake(context.currentUserId) || !isSnowflake(context.channelId)) return null;
        return resolveSunbirdCommandAccount(ui, context);
    }

    async function openMessageArchive(context: MessageContext) {
        const account = messageAccount(context);
        if (!fetchArchive || !openRevocable || pending || !canPreview(account)) return;
        const files = messageArchives(context);
        const choose = typeof ui.choose === "function" ? ui.choose.bind(ui) : undefined;
        if (!files.length || (files.length > 1 && !choose)) return;
        const { channelId, messageId } = context;
        invalidatePreview();
        const expected = revision;
        const current = () => revision === expected && canPreview(account) && messageAccount(context) === account
            && context.channelId === channelId && context.messageId === messageId;
        pending = true;
        try {
            const index = files.length > 1 && choose ? await choose({
                title: "Choisir l’archive ZIP", options: files.map(file => displayName(file.name))
            }) : 0;
            const selected = Number.isInteger(index) ? files[index] : undefined;
            if (!selected) return;
            const valid = () => current() && messageArchives(context).some(file =>
                file.id === selected.id && file.address === selected.address && file.size === selected.size && file.name === selected.name);
            if (!valid()) return;

            const { status, body } = await fetchArchive(selected.address, { maxBytes: selected.size });
            let text: string | undefined;
            try {
                if (!valid()) return;
                if (status !== 200 || !(body instanceof Uint8Array) || body.byteLength !== selected.size) {
                    return notify("Impossible de lire la pièce jointe complète.");
                }
                text = archiveText(body, notify);
            } finally {
                if (body instanceof Uint8Array) body.fill(0);
            }
            showNativePreview(openRevocable, text, valid);
        } catch {
            if (current()) notify("Impossible d’afficher cette archive ZIP.");
        } finally {
            pending = false;
        }
    }

    const removeAction = fetchArchive && ui.addMessageAction?.({
        label: "Aperçu d’une archive ZIP",
        visible(context) {
            if (!canPreview(messageAccount(context))) return false;
            const count = messageArchives(context).length;
            return count === 1 || (count > 1 && typeof ui.choose === "function");
        },
        onPress(context) { void openMessageArchive(context); }
    });

    function refresh() {
        if (!active || settings.zipPreviewEnabled !== true) {
            invalidatePreview();
            removeCommand();
            return;
        }
        if (!register || !showSheet) return;
        unregister ??= register({
            name: "midnightcord-zip",
            description: "Lister localement les fichiers d’une archive ZIP",
            options: [{ name: "fichier", type: "attachment", required: true, description: "Archive ZIP locale à examiner" }],
            async execute(_args, context) {
                if (!active || settings.zipPreviewEnabled !== true) return;
                const file = context.options?.fichier;
                if (!file || typeof file !== "object" || !("data" in file) || !(file.data instanceof Uint8Array)
                    || !("filename" in file) || typeof file.filename !== "string" || !/\.zip$/i.test(file.filename)) {
                    context.reply("Choisis un fichier ZIP local.");
                    return;
                }
                if (file.data.byteLength > maxArchiveBytes) {
                    context.reply("L’archive dépasse 16 Mio.");
                    return;
                }

                const text = archiveText(file.data, message => context.reply(message));
                if (text === undefined) return;
                try {
                    await showSheet({
                        title: previewTitle,
                        text,
                        monospace: true,
                        highlight: false,
                        options: ["Fermer"]
                    });
                } catch {
                    if (active && settings.zipPreviewEnabled === true) context.reply("L’aperçu ZIP n’a pas pu s’ouvrir.");
                }
            }
        });
    }

    host.onAccountSwitch?.(account => {
        activeAccount = account;
        invalidatePreview();
    });
    host.onUnload(() => {
        active = false;
        invalidatePreview();
        removeCommand();
        removeAction?.();
    });
    return {
        title: "Aperçu ZIP",
        description: fetchArchive ? "Liste les fichiers d’une archive ZIP depuis le menu d’un message."
            : chooseFile ? "Liste les fichiers d’une archive ZIP choisie depuis les réglages ou Backpack."
                : "La commande /midnightcord-zip liste le contenu d’une archive choisie sur cet appareil.",
        buttons: chooseFile ? [{ label: openArchiveLabel, onPress: openLocalArchive }] : [],
        refresh
    };
}
