/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { resolveSunbirdCommandAccount } from "./command-account.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { type Attachment, hasVisibleMessageFlags, isVisibleAttachment, originalUrl } from "./uncompressed-images.mts";

export type OcrLanguage = "eng" | "fra" | "fra+eng";
export type OcrResult = { text: string; truncated: boolean; };
export const ocrCodePattern = /^mco1\.[A-Za-z0-9_-]{43}$/;
export const maxOcrImageBytes = 4 * 1024 * 1024;
const label = "Lire le texte d’un PNG";
const languages = ["fra+eng", "fra", "eng"] as const satisfies readonly OcrLanguage[];

interface Place { currentUserId?: string | null; channelId?: string | null; }
interface MessageContext extends Place {
    messageId: string;
    message?: { id: string; channel_id: string; flags?: number; attachments?: (Attachment & { size: number; })[]; };
}
interface Page { revoke(): void; }
type Section =
    | { type: "input"; label: string; maxLength: number; onSubmit(text: string): void; }
    | { type: "code"; text: string; monospace: boolean; }
    | { type: "text"; text: string; }
    | { type: "buttons"; buttons: { label: string; onPress(): void; }[]; };

export interface SunbirdNativeOcrUI {
    currentPlace?(): Place;
    supportsRevocablePageInput?: true;
    openRevocablePage?(page: { title: string; sections: Section[]; }): Page;
    choose?(sheet: { title: string; options: string[]; }): Promise<number>;
    chooseLocalFile?(options: { maxBytes: number; }): Promise<Uint8Array | null>;
    addMessageAction?(action: { label: string; visible(context: MessageContext): boolean; onPress(context: MessageContext): void; }): () => void;
    toast?(message: string): void;
    copy(text: string): void;
}
interface Host {
    ui?: SunbirdNativeOcrUI;
    fetchBytes?(url: string, options: { maxBytes: number; }): Promise<{ status: number; body: Uint8Array; }>;
}

function getAttachments({ channelId, messageId, message }: MessageContext) {
    if (!isSnowflake(channelId) || !isSnowflake(messageId) || message?.id !== messageId || message.channel_id !== channelId
        || !hasVisibleMessageFlags(message.flags) || !Array.isArray(message.attachments) || message.attachments.length > 25) return [];
    return message.attachments.flatMap(attachment => {
        if (!isVisibleAttachment(attachment) || !/\.png$/i.test(attachment.filename) || !Number.isSafeInteger(attachment.size)
            || attachment.size < 33 || attachment.size > maxOcrImageBytes) return [];
        const url = originalUrl(attachment.url, channelId, attachment);
        return url && url === attachment.url ? [{ id: attachment.id, url, size: attachment.size, filename: attachment.filename }] : [];
    });
}

type Run = (code: string, language: OcrLanguage, bytes: Uint8Array, current: () => boolean, report: (text: string) => void) => Promise<OcrResult | undefined>;

export function createSunbirdNativeOcr(host: Host, enabled: () => boolean, accountIsCurrent: (accountId: string) => boolean, run: Run) {
    const { ui } = host;
    if (ui?.supportsRevocablePageInput !== true || typeof ui.currentPlace !== "function" || typeof ui.openRevocablePage !== "function"
        || typeof ui.choose !== "function" || typeof ui.toast !== "function") return;
    const open = ui.openRevocablePage.bind(ui);
    const choose = ui.choose.bind(ui);
    const pickFile = ui.chooseLocalFile?.bind(ui);
    const fetch = ui.addMessageAction && host.fetchBytes?.bind(host);
    if (!pickFile && !fetch) return;
    const copy = ui.copy.bind(ui);

    const foreground = (context: Place = {}) => {
        const account = resolveSunbirdCommandAccount(ui, context);
        if (account && accountIsCurrent(account)) return account;
    };

    interface View { page?: Page; }
    let view: View | undefined;
    let pending = false;
    function toast(message: string) { try { ui?.toast?.(message); } catch { } }
    function close(ticket: View | undefined) {
        const page = ticket?.page;
        if (ticket) ticket.page = undefined;
        try { page?.revoke(); } catch { }
    }
    function invalidate() {
        const previous = view;
        view = undefined;
        close(previous);
    }

    function prompt(title: string, stillHere: () => boolean, loadImage: (valid: () => boolean) => Promise<Uint8Array | null>) {
        if (!enabled()) return toast("Active LocalOCR dans les réglages Midnightcord pour utiliser le compagnon.");
        if (!stillHere() || pending) return;
        invalidate();
        const ticket: View = {};
        view = ticket;
        const valid = () => view === ticket && enabled() && stillHere();
        let acceptingCode = true;
        function present(pageTitle: string, sections: Section[]) {
            if (!valid()) return;
            close(ticket);
            if (!valid()) return;
            const page = open({ title: pageTitle, sections });
            if (valid()) ticket.page = page;
            else page.revoke();
        }

        async function submit(value: string) {
            if (!valid() || !acceptingCode || pending) return;
            const code = value.trim();
            if (!ocrCodePattern.test(code)) return toast("Entre le code temporaire affiché par le compagnon OCR.");
            acceptingCode = false;
            pending = true;
            close(ticket);
            let image: Uint8Array | null | undefined;
            try {
                const selection = await choose({ title: "Langue du texte à reconnaître", options: ["Français et anglais", "Français", "Anglais"] });
                const language = languages[selection];
                if (!language || !valid()) return;
                image = await loadImage(valid);
                if (!image || !valid()) return;
                let reading = true;
                present("OCR local", [
                    { type: "text", text: "Lecture de l’image sur cet appareil…" },
                    { type: "buttons", buttons: [{ label: "Annuler la lecture", onPress() {
                        if (reading && valid()) invalidate();
                    } }] }
                ]);
                if (!valid()) return;
                const ownedImage = image;
                image = undefined;
                const result = await run(code, language, ownedImage, valid, toast);
                reading = false;
                if (!valid()) return;
                if (!result) { close(ticket); return; }
                present(result.truncated ? "Texte détecté (tronqué)" : "Texte détecté", [
                    { type: "code", text: result.text, monospace: true },
                    { type: "buttons", buttons: [{ label: "Copier le texte", onPress() {
                        if (valid()) {
                            try { copy(result.text); toast("Texte copié."); }
                            catch { toast("Impossible de copier le texte."); }
                        }
                    } }] }
                ]);
            } catch {
                if (valid()) { close(ticket); toast("Impossible d’ouvrir cette image PNG."); }
            } finally {
                if (image instanceof Uint8Array) image.fill(0);
                if (view === ticket && !valid()) invalidate();
                pending = false;
            }
        }

        try { present(title, [{ type: "input", label: "Code temporaire du compagnon OCR", maxLength: 48, onSubmit(text) { void submit(text); } }]); }
        catch { if (valid()) toast("Impossible d’ouvrir la reconnaissance locale."); }
    }

    return {
        label,
        openFile: pickFile && (() => {
            const account = foreground();
            if (!account) return toast("Compte Discord actif indisponible.");
            prompt(label, () => foreground() === account, () => pickFile({ maxBytes: maxOcrImageBytes }));
        }),
        registerMessageAction() {
            if (!fetch) return;
            return ui.addMessageAction?.({
                label: "Extraire le texte de l’image PNG",
                visible(ctx) { return enabled() && Boolean(foreground(ctx) && getAttachments(ctx).length); },
                onPress(ctx) {
                    const account = foreground(ctx);
                    const images = getAttachments(ctx);
                    if (!account || !images.length) return;
                    const { messageId, channelId } = ctx;
                    let image: (typeof images)[number] | undefined;
                    const stillHere = () => foreground(ctx) === account && ctx.messageId === messageId && ctx.channelId === channelId
                        && (!image || getAttachments(ctx).some(file => file.id === image?.id && file.url === image.url && file.size === image.size));
                    prompt("OCR local", stillHere, async valid => {
                        const index = images.length === 1 ? 0 : await choose({ title: "Image PNG à lire", options: images.map(file => file.filename) });
                        image = images[index];
                        if (!image || !valid()) return null;
                        const { status, body } = await fetch(image.url, { maxBytes: image.size });
                        if (!(body instanceof Uint8Array)) throw new Error();
                        if (status === 200 && body.byteLength === image.size) return body;
                        body.fill(0);
                        throw new Error();
                    });
                }
            });
        },
        invalidate
    };
}
