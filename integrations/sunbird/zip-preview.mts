/*
 * Midnightcord port of the ZipPreview archive listing.
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { strFromU8 } from "fflate";

import { resolveSunbirdCommandAccount } from "./command-account.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { type Attachment, hasVisibleMessageFlags, isVisibleAttachment, originalUrl } from "./uncompressed-images.mts";

const maxArchiveBytes = 16 * 1024 * 1024;
const maxNativeFileBytes = 8 * 1024 * 1024;
const maxMessageAttachments = 25;
const maxEntries = 1_000;
const maxDisplayLength = 28_000;
const maxNameBytes = 4_096;
const endSignature = 0x06054b50;
const directorySignature = 0x02014b50;
const localSignature = 0x04034b50;
const zip64Value = 0xffffffff;
const previewTitle = "Contenu de l’archive ZIP";
const openArchiveLabel = "Ouvrir une archive ZIP";

interface PageHandle { close(): void; revoke?(): void; }
interface PreviewPage {
    title: string;
    sections: { type: "code"; text: string; monospace: boolean; highlight: boolean; }[];
}
interface Place { currentUserId?: string | null; channelId?: string | null; }
interface MessageContext extends Place {
    messageId: string;
    message?: { id: string; channel_id: string; flags?: number; attachments?: (Attachment & { size: number; })[]; };
}
interface ZipAttachment { id: string; name: string; address: string; size: number; }

interface Host {
    platform?: string;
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
        showSheet?(options: { title: string; text: string; monospace: boolean; highlight: boolean; options: string[]; }): Promise<number>;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

interface Entry {
    name: string;
    size: number;
}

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
function readDirectory(data: Uint8Array): Entry[] {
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
        const compressedSize = view.getUint32(offset + 20, true);
        const originalSize = view.getUint32(offset + 24, true);
        const nameLength = view.getUint16(offset + 28, true);
        const extraLength = view.getUint16(offset + 30, true);
        const commentLength = view.getUint16(offset + 32, true);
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
        if (!name.endsWith("/")) entries.push({ name, size: originalSize });
        offset = nextOffset;
    }
    if (offset !== end) throw new Error();
    return entries.sort((left, right) => left.name.localeCompare(right.name));
}

function displayName(name: string) {
    const clean = name.replace(/[\p{C}\u2028\u2029]/gu, "\uFFFD");
    const characters = Array.from(clean);
    return characters.length > 200 ? characters.slice(0, 199).join("") + "…" : clean;
}

function renderDirectory(entries: Entry[]) {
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

function archiveText(data: Uint8Array, report: (text: string) => void) {
    try { return renderDirectory(readDirectory(data)); }
    catch (error) {
        report(error instanceof ArchiveLimit
            ? "Cet aperçu accepte les ZIP classiques en un seul fichier, avec 1 000 entrées au maximum."
            : "L’archive ZIP est illisible.");
    }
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

export function registerZipPreview(host: Host, defaults: { enabled?: boolean; } = {}) {
    if (!["windows", "linux", "macos"].includes(host.platform ?? "") || typeof host.onUnload !== "function") return;
    const { ui } = host;
    const showSheet = typeof ui.showSheet === "function" ? ui.showSheet.bind(ui) : undefined;
    const register = showSheet && typeof host.commands?.register === "function" ? host.commands.register.bind(host.commands) : undefined;
    const openRevocable = typeof ui.openRevocablePage === "function" ? ui.openRevocablePage.bind(ui) : undefined;
    const open = openRevocable ?? (typeof ui.openPage === "function" ? ui.openPage.bind(ui) : undefined);
    const followsAccount = typeof ui.currentPlace === "function" && typeof host.onAccountSwitch === "function" && typeof ui.toast === "function";
    const chooseFile = followsAccount && open && typeof ui.chooseLocalFile === "function" ? ui.chooseLocalFile.bind(ui) : undefined;
    const fetchArchive = followsAccount && openRevocable && typeof ui.addMessageAction === "function" && typeof host.fetchBytes === "function"
        ? host.fetchBytes.bind(host) : undefined;
    if (!register && !chooseFile && !fetchArchive) return;
    let active = true;
    let activeAccount: string | undefined;
    let revision = 0;
    let pending = false;
    let page: PageHandle | undefined;
    let unregister: (() => void) | undefined;

    function closePage(handle: PageHandle | undefined) {
        try {
            if (handle?.revoke) handle.revoke();
            else handle?.close();
        } catch { }
    }

    function invalidatePreview() {
        revision++;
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

    async function openLocalArchive() {
        if (!chooseFile || !open || !active || pending) return;
        if (!settings.zipPreviewEnabled) return notify("Active l’aperçu ZIP dans les réglages Midnightcord.");
        const account = resolveSunbirdCommandAccount(ui, {});
        if (!canPreview(account)) return notify("Compte Discord actif indisponible.");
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
                text = archiveText(data, notify);
            } finally {
                if (data instanceof Uint8Array) data.fill(0);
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
