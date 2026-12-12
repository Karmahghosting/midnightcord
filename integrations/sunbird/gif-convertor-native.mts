/* SPDX-License-Identifier: GPL-3.0-or-later */

import { resolveSunbirdCommandAccount } from "./command-account.mts";
import { gifConversionCode, maxGifConversionBytes } from "./gif-convertor-policy.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { type Attachment, hasVisibleMessageFlags, isVisibleAttachment, originalUrl } from "./uncompressed-images.mts";

type Place = { currentUserId?: string | null; channelId?: string | null; };
type MessageContext = Place & {
    messageId: string;
    message?: { id: string; channel_id: string; flags?: number; attachments?: (Attachment & { size: number; })[]; };
};
type Page = { revoke(): void; };
type Section =
    | { type: "text"; text: string; }
    | { type: "input"; label: string; maxLength: number; onSubmit(text: string): void; }
    | { type: "buttons"; buttons: { label: string; onPress(): void; }[]; };

export interface GifConvertorNativeUi {
    currentPlace?(): Place;
    supportsRevocablePageInput?: true;
    openRevocablePage?(page: { title: string; sections: Section[]; }): Page;
    choose?(sheet: { title: string; options: string[]; }): Promise<number>;
    chooseLocalFile?(options: { maxBytes: number; }): Promise<Uint8Array | null>;
    chooseLocalFiles?(options: { maxBytes: number; maxFiles: number; }): Promise<Input[] | null>;
    addMessageAction?(options: {
        label: string;
        visible(context: MessageContext): boolean;
        onPress(context: MessageContext): void;
    }): () => void;
    toast?(message: string): void;
}

interface Host {
    ui?: GifConvertorNativeUi;
    fetchBytes?(url: string, options: { maxBytes: number; }): Promise<{ status: number; body: Uint8Array; }>;
}

type Input = { filename: string; data: Uint8Array; };
type Current = () => boolean;
type Report = (text: string) => void;
type Load = (current: Current) => Promise<Input | undefined>;
type Convert = (code: string, input: Input, current: Current, report: Report) => Promise<void>;
type View = { page?: Page; frame?: object; forgetCode(): void; };

const localLabel = "Convertir un fichier local en GIF";
const attachmentExtension = /\.(?:png|jpe?g|webp|mp4|webm)(?![\s\S])/i;
const unsafeFilename = /[<>:"/\\|?*\p{Cc}\p{Bidi_Control}\uD800-\uDFFF\u2028\u2029]/u;
const reservedFilename = /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\s*\.|$)/i;

function isLocalBasename(name: unknown): name is string {
    return typeof name === "string" && name.length > 0 && name.length <= 255 && name === name.trim()
        && !name.endsWith(".") && !unsafeFilename.test(name) && !reservedFilename.test(name);
}

function visibleFiles({ channelId, messageId, message }: MessageContext) {
    if (!isSnowflake(channelId) || !isSnowflake(messageId) || message?.id !== messageId || message.channel_id !== channelId
        || !hasVisibleMessageFlags(message.flags) || !Array.isArray(message.attachments) || message.attachments.length > 25) return [];
    return message.attachments.flatMap(attachment => {
        if (!isVisibleAttachment(attachment) || attachment.filename.length > 255 || !attachmentExtension.test(attachment.filename)
            || /[\p{Cc}\p{Bidi_Control}]/u.test(attachment.filename)
            || !Number.isSafeInteger(attachment.size) || attachment.size < 12 || attachment.size > maxGifConversionBytes) return [];
        const url = originalUrl(attachment.url, channelId, attachment);
        return url && url === attachment.url ? [{ id: attachment.id, url, filename: attachment.filename, size: attachment.size }] : [];
    });
}

export function createNativeGifConvertor(host: Host, enabled: Current, accountIsCurrent: (account: string) => boolean,
    hasPendingConversion: Current, convert: Convert, cancel: (current: Current) => void) {
    const { ui } = host;
    if (ui?.supportsRevocablePageInput !== true || typeof ui.currentPlace !== "function" || typeof ui.openRevocablePage !== "function"
        || typeof ui.toast !== "function") return;
    const open = ui.openRevocablePage.bind(ui);
    const chooseFile = typeof ui.chooseLocalFile === "function" ? ui.chooseLocalFile.bind(ui) : undefined;
    const chooseNamedFile = typeof ui.chooseLocalFiles === "function" ? ui.chooseLocalFiles.bind(ui) : undefined;
    const choose = ui.choose?.bind(ui);
    const fetch = ui.addMessageAction && host.fetchBytes?.bind(host);
    if (!chooseNamedFile && !chooseFile && !fetch) return;

    let view: View | undefined;
    let running = false;

    const report: Report = text => { try { ui.toast?.(text); } catch { } };
    const accountFor = (context: Place = {}) => {
        const account = resolveSunbirdCommandAccount(ui, context);
        return account && accountIsCurrent(account) ? account : null;
    };

    function close(ticket: View) {
        const page = ticket.page;
        ticket.page = undefined;
        ticket.frame = undefined;
        try { page?.revoke(); } catch { }
    }

    function invalidate() {
        const previous = view;
        view = undefined;
        if (previous) {
            previous.forgetCode();
            close(previous);
        }
    }

    async function loadLocal(current: Current): Promise<Input | undefined> {
        if (!chooseNamedFile) {
            const data = await chooseFile?.({ maxBytes: maxGifConversionBytes });
            if (data instanceof Uint8Array) return { filename: "fichier", data };
            return;
        }

        const selected = await chooseNamedFile({ maxBytes: maxGifConversionBytes, maxFiles: 1 });
        if (selected === null) return;
        if (!Array.isArray(selected)) throw new Error();
        const file = selected.length === 1 ? selected[0] : undefined;
        const valid = file?.data instanceof Uint8Array && isLocalBasename(file.filename);
        const stillHere = current();
        if (stillHere && valid) return { filename: file.filename, data: file.data };
        for (const item of selected) if (item?.data instanceof Uint8Array) item.data.fill(0);
        if (stillHere) throw new Error();
    }

    function prompt(stillHere: Current, load: Load, submitLabel: string) {
        if (!enabled()) return report("Active GifConvertor dans les réglages Midnightcord.");
        if (!stillHere()) return;
        if (running || hasPendingConversion()) return report("Une conversion GIF est déjà en cours.");
        invalidate();
        let code = "";
        const ticket: View = { forgetCode() { code = ""; } };
        view = ticket;
        const current = () => view === ticket && enabled() && stillHere();

        function present(sections: (onView: Current) => Section[]) {
            close(ticket);
            if (!current()) return;
            const frame = {};
            ticket.frame = frame;
            const onView = () => ticket.frame === frame && current();
            const page = open({ title: "GifConvertor", sections: sections(onView) });
            if (onView()) ticket.page = page;
            else page.revoke();
        }

        function editor() {
            try {
                present(onView => [
                    { type: "text", text: "Image PNG, JPEG ou WebP statique, ou vidéo MP4/WebM de 15 secondes maximum. Taille maximale de 8 Mio." },
                    { type: "input", label: code ? "Changer le code du compagnon" : "Code temporaire du compagnon", maxLength: 48, onSubmit(text) {
                        if (!onView()) return;
                        if (!gifConversionCode.test(text.trim())) return report("Saisis le code temporaire affiché par le compagnon GIF.");
                        code = text.trim();
                        editor();
                    } },
                    { type: "buttons", buttons: [
                        { label: submitLabel, onPress() { if (onView()) void submit(); } },
                        { label: "Annuler", onPress() { if (onView()) invalidate(); } }
                    ] }
                ]);
            } catch {
                invalidate();
                report("Impossible d’ouvrir GifConvertor.");
            }
        }

        async function submit() {
            if (!code) return report("Saisis le code temporaire affiché par le compagnon GIF.");
            if (running || hasPendingConversion()) return report("Une conversion GIF est déjà en cours.");
            const confirmedCode = code;
            code = "";
            running = true;
            let input: Input | undefined;
            try {
                present(onView => [
                    { type: "text", text: "Préparation locale du GIF…" },
                    { type: "buttons", buttons: [{ label: "Annuler", onPress() {
                        if (onView()) {
                            invalidate();
                            cancel(current);
                        }
                    } }] }
                ]);
                if (!current()) return;
                input = await load(current);
                if (input && current()) await convert(confirmedCode, input, current, report);
            } catch {
                if (current()) report("Impossible de lire ce fichier.");
            } finally {
                input?.data.fill(0);
                if (view === ticket) invalidate();
                running = false;
            }
        }

        editor();
    }

    return {
        label: localLabel,
        isRunning: () => running,
        openFile: (chooseNamedFile || chooseFile) && (() => {
            const account = accountFor();
            if (!account) return report("Compte Discord actif indisponible.");
            prompt(() => accountFor() === account, loadLocal, "Choisir le fichier…");
        }),
        registerMessageAction() {
            if (!fetch) return;
            return ui.addMessageAction?.({
                label: "Convertir une pièce jointe en GIF",
                visible(context) {
                    if (!enabled() || !accountFor(context)) return false;
                    const count = visibleFiles(context).length;
                    return count === 1 || (count > 1 && !!choose);
                },
                onPress(context) {
                    const account = accountFor(context);
                    const files = visibleFiles(context);
                    if (!account || !files.length || (files.length > 1 && !choose)) return;
                    const { messageId, channelId } = context;
                    let selected: (typeof files)[number] | undefined;
                    const stillHere = () => accountFor(context) === account && context.messageId === messageId && context.channelId === channelId
                        && (!selected || visibleFiles(context).some(file => file.id === selected?.id && file.url === selected.url && file.size === selected.size));
                    prompt(stillHere, async current => {
                        const index = files.length === 1 ? 0 : await choose?.({ title: "Pièce jointe à convertir", options: files.map(file => file.filename) });
                        selected = index === undefined ? undefined : files[index];
                        if (!selected || !current()) return;
                        const { status, body } = await fetch(selected.url, { maxBytes: selected.size });
                        if (!(body instanceof Uint8Array)) throw new Error();
                        if (status === 200 && body.byteLength === selected.size) return { filename: selected.filename, data: body };
                        body.fill(0);
                        throw new Error();
                    }, "Préparer le GIF");
                }
            });
        },
        invalidate
    };
}
