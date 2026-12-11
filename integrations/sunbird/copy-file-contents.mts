/*
 * Midnightcord port of the CopyFileContents preview and copy action.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { resolveSunbirdCommandAccount } from "./command-account.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { type Attachment, hasVisibleMessageFlags, isVisibleAttachment, originalUrl } from "./uncompressed-images.mts";

const maxBytes = 24 * 1024;
const maxAttachments = 25;
const binaryControls = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const escapedBytes = Array.from({ length: 256 }, (_, byte) => "%" + byte.toString(16).padStart(2, "0"));
const textType = /^(?:text\/[a-z\d][a-z\d.+-]*|application\/(?:json|xml|javascript|x-ndjson|yaml))(?:[ \t]*;|$)/i;
const textExtension = /\.(?:txt|log|md|csv|tsv|jsonl?|xml|ya?ml|toml|ini|cfg|conf|html?|css|js|ts|jsx|tsx|py|rs|sh|ps1|sql)$/i;

interface Place {
    currentUserId?: string | null;
    channelId?: string | null;
}
interface CommandContext extends Place {
    options?: Record<string, unknown>;
    reply(text: string): void;
}
interface TextAttachment extends Attachment { size: number; }
interface MessageContext extends Place {
    messageId: string;
    message?: { id: string; channel_id: string; flags?: number; attachments?: TextAttachment[]; };
}
interface Button { label: string; onPress(): void; }
type Section = { type: "text"; title?: string; text: string; } | { type: "buttons"; buttons: Button[]; };
interface RevocablePage { revoke(): void; }

interface Host {
    platform?: string;
    fetchBytes?(url: string, options: { maxBytes: number; }): Promise<{ readonly status: number; readonly body: Uint8Array; }>;
    settings: {
        define(schema: { copyFileContentsEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; }; }):
        { readonly copyFileContentsEnabled: boolean; };
    };
    commands?: {
        register(command: {
            name: string;
            description: string;
            options: { name: string; description: string; type: "attachment"; required: boolean; }[];
            execute(args: string, context: CommandContext): Promise<void>;
        }): () => void;
    };
    ui: {
        currentPlace?(): Place;
        addMessageAction?(options: {
            label: string;
            visible(context: MessageContext): boolean;
            onPress(context: MessageContext): void;
        }): () => void;
        choose?(options: { title: string; options: string[]; }): Promise<number>;
        openRevocablePage?(options: { title: string; sections: Section[]; }): RevocablePage;
        showSheet?(options: { title: string; text: string; monospace: boolean; highlight: boolean; options: string[]; }): Promise<number>;
        copy?(text: string): void;
        toast?(text: string): void;
    };
    onUnload?(cleanup: () => void): void;
    onAccountSwitch?(handler: (accountId: string) => void): void;
}

function decodeText(data: Uint8Array) {
    if (typeof TextDecoder === "function") return new TextDecoder("utf-8", { fatal: true }).decode(data);
    // The pinned QuickJS runtime has no TextDecoder. This path remains strict
    // about UTF-8 rather than turning binary bytes into a plausible text file.
    const bytes = Array.from(data, byte => escapedBytes[byte]).join("");
    return decodeURIComponent(bytes).replace(/^\uFEFF/, "");
}

function fileText(data: Uint8Array) {
    const text = decodeText(data);
    if (binaryControls.test(text)) throw new Error("Invalid file text");
    return text;
}

function isTextAttachment({ content_type: mime, filename }: TextAttachment) {
    if (typeof mime === "string" && textType.test(mime)) return true;
    return (mime === undefined || mime === "application/octet-stream") && textExtension.test(filename);
}

function textAttachments({ messageId, message, channelId }: MessageContext) {
    if (!isSnowflake(messageId) || message?.id !== messageId || !isSnowflake(channelId) || message.channel_id !== channelId
        || !hasVisibleMessageFlags(message.flags) || !Array.isArray(message.attachments)) return [];

    const files = [];
    for (const attachment of message.attachments.slice(0, maxAttachments)) {
        if (!isVisibleAttachment(attachment) || attachment.filename === "." || attachment.filename === ".."
            || !Number.isSafeInteger(attachment.size) || attachment.size < 1 || attachment.size > maxBytes
            || !isTextAttachment(attachment)) continue;
        const address = originalUrl(attachment.url, channelId, attachment);
        // The byte reader uses only the exact original URL and its existing signed query.
        if (address && address === attachment.url) files.push({ id: attachment.id, label: attachment.filename, address, size: attachment.size });
    }
    return files;
}

export function registerCopyFileContents(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { ui } = host;
    if (!["windows", "linux", "macos"].includes(host.platform ?? "")
        || typeof ui.copy !== "function" || typeof host.onUnload !== "function") return;
    const open = typeof ui.openRevocablePage === "function" ? ui.openRevocablePage.bind(ui) : undefined;
    const showSheet = typeof ui.showSheet === "function" ? ui.showSheet.bind(ui) : undefined;
    const register = (open || showSheet) && typeof host.commands?.register === "function"
        ? host.commands.register.bind(host.commands) : undefined;
    const fetchBytes = typeof host.fetchBytes === "function" && typeof ui.currentPlace === "function"
        && open && typeof ui.addMessageAction === "function" && typeof host.onAccountSwitch === "function"
        ? host.fetchBytes.bind(host) : undefined;
    if (!register && !fetchBytes) return;
    const choose = typeof ui.choose === "function" ? ui.choose.bind(ui) : undefined;
    const copy = ui.copy.bind(ui);
    let active = true;
    let activeAccount: string | undefined;
    let previewRevision = 0;
    let page: RevocablePage | undefined;
    let download: object | undefined;
    let unregister: (() => void) | undefined;

    function removeCommand() {
        const remove = unregister;
        unregister = undefined;
        remove?.();
    }

    const settings = host.settings.define({
        copyFileContentsEnabled: {
            type: "switch", title: "Activer la copie des fichiers texte", default: defaults.enabled === true, onChange: refresh
        }
    });

    function canUse(account: string | null): account is string {
        return active && settings.copyFileContentsEnabled === true
            && account !== null && (activeAccount === undefined || activeAccount === account);
    }

    function invalidatePreview() {
        previewRevision++;
        download = undefined;
        const previous = page;
        page = undefined;
        try { previous?.revoke(); } catch { }
    }

    function toast(text: string) {
        try { ui.toast?.(text); } catch { }
    }

    function copyText(text: string, report: (message: string) => void) {
        try { copy(text); }
        catch { report("La copie n’a pas abouti."); return; }
        toast("Contenu copié.");
    }

    function showPreview(text: string, revision: number, valid: () => boolean, report: (message: string) => void, filename?: string) {
        if (!open || !valid()) return;
        const preview = open({
            title: "Contenu du fichier texte",
            sections: [
                { type: "text", ...(filename && { title: filename }), text },
                { type: "buttons", buttons: [
                    { label: "Copier le texte", onPress() {
                        if (valid()) copyText(text, report);
                        else if (revision === previewRevision) invalidatePreview();
                    } },
                    { label: "Fermer", onPress() { if (revision === previewRevision) invalidatePreview(); } }
                ] }
            ]
        });
        if (valid()) page = preview;
        else preview.revoke();
    }

    async function inspect(_args: string, context: CommandContext) {
        const account = resolveSunbirdCommandAccount(ui, context);
        if (!canUse(account)) return;
        const file = context.options?.fichier;
        if (!file || typeof file !== "object" || !("data" in file) || !(file.data instanceof Uint8Array)) {
            context.reply("Choisis un fichier texte local.");
            return;
        }
        if (file.data.byteLength > maxBytes) {
            context.reply("L’aperçu accepte les fichiers de 24 Kio au maximum.");
            return;
        }

        let text: string;
        try {
            text = fileText(file.data);
        } catch {
            context.reply("Ce fichier ne contient pas de texte UTF-8 lisible.");
            return;
        }
        if (!text) {
            context.reply("Ce fichier ne contient aucun texte.");
            return;
        }

        invalidatePreview();
        const revision = previewRevision;
        const valid = () => previewRevision === revision && canUse(account) && resolveSunbirdCommandAccount(ui, context) === account;
        const report = (message: string) => context.reply(message);
        try {
            if (open) showPreview(text, revision, valid, report);
            else if (showSheet) {
                const choice = await showSheet({
                    title: "Contenu du fichier texte",
                    text,
                    monospace: true,
                    highlight: false,
                    options: ["Copier le texte", "Fermer"]
                });
                if (choice === 0 && valid()) copyText(text, report);
            }
        } catch {
            if (valid()) report("L’aperçu du fichier n’a pas pu s’ouvrir.");
        }
    }

    function messageAccount(context: MessageContext) {
        if (!isSnowflake(context.currentUserId) || !isSnowflake(context.channelId)) return null;
        return resolveSunbirdCommandAccount(ui, context);
    }

    async function inspectAttachment(context: MessageContext) {
        const account = messageAccount(context);
        if (!fetchBytes || download || !canUse(account)) return;
        const files = textAttachments(context);
        if (!files.length || (files.length > 1 && !choose)) return;
        const { messageId, channelId } = context;
        invalidatePreview();
        const revision = previewRevision;
        const current = () => previewRevision === revision && canUse(account) && messageAccount(context) === account
            && context.messageId === messageId && context.channelId === channelId;
        const job = download = {};
        try {
            const index = files.length > 1 && choose ? await choose({ title: "Choisir la pièce jointe texte", options: files.map(file => file.label) }) : 0;
            const selected = Number.isInteger(index) ? files[index] : undefined;
            if (!selected) return;
            const valid = () => current() && textAttachments(context).some(file => file.id === selected.id
                && file.address === selected.address && file.size === selected.size);
            if (!valid()) return;
            const response = await fetchBytes(selected.address, { maxBytes: selected.size });
            if (!valid()) return;
            if (response.status !== 200 || !(response.body instanceof Uint8Array) || response.body.byteLength !== selected.size) {
                toast("Impossible de lire la pièce jointe complète.");
                return;
            }
            let text: string;
            try { text = fileText(response.body); }
            catch { toast("Cette pièce jointe ne contient pas de texte UTF-8 lisible."); return; }
            if (!text) { toast("Cette pièce jointe ne contient aucun texte."); return; }
            showPreview(text, revision, valid, toast, selected.label);
        } catch {
            if (current()) toast("Impossible d’afficher la pièce jointe.");
        } finally { if (download === job) download = undefined; }
    }

    const removeAction = fetchBytes && ui.addMessageAction?.({
        label: "Copier le texte d’une pièce jointe",
        visible(context) {
            if (!canUse(messageAccount(context))) return false;
            const count = textAttachments(context).length;
            return count === 1 || (count > 1 && choose !== undefined);
        },
        onPress(context) { void inspectAttachment(context); }
    });

    function refresh() {
        if (!active || settings.copyFileContentsEnabled !== true) {
            invalidatePreview();
            removeCommand();
            return;
        }
        if (!register) return;
        unregister ??= register({
            name: "midnightcord-copier-fichier",
            description: "Prévisualiser et copier un fichier texte local",
            options: [{ name: "fichier", type: "attachment", required: true, description: "Fichier texte UTF-8 à ouvrir" }],
            execute: inspect
        });
    }

    host.onAccountSwitch?.(accountId => {
        activeAccount = accountId;
        invalidatePreview();
    });
    host.onUnload(() => {
        active = false;
        invalidatePreview();
        removeCommand();
        removeAction?.();
    });
    return {
        title: "Copier le contenu d’un fichier",
        description: fetchBytes
            ? "Prévisualise et copie le texte d’une pièce jointe Discord depuis le menu du message."
            : "Avec /midnightcord-copier-fichier, choisis et prévisualise un fichier texte de cet appareil avant de le copier.",
        refresh
    };
}
