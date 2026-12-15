/*
 * Midnightcord port of ImageOptimizer for Sunbird.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { ImageMime } from "../../src/midnightcordplugins/imageOptimizer/helpers.ts";
import { resolveSunbirdCommandAccount } from "./command-account.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { type Attachment, hasVisibleMessageFlags, isVisibleAttachment, originalUrl } from "./uncompressed-images.mts";

interface Place { currentUserId?: string | null; channelId?: string | null; }
interface MessageContext extends Place {
    messageId: string;
    message?: { id: string; channel_id: string; flags?: number; attachments?: (Attachment & { size: number; })[]; };
}
interface Page { revoke(): void; }
interface Button { label: string; onPress(): void; }
type Section =
    | { type: "input"; label: string; initial?: string; maxLength: number; onSubmit(text: string): void; }
    | { type: "text"; text: string; }
    | { type: "buttons"; buttons: Button[]; };

export interface ImageOptimizerNativeUi {
    currentPlace?(): Place;
    supportsRevocablePageInput?: true;
    supportsRevocablePageOnClose?: true;
    openRevocablePage?(page: { title: string; sections: Section[]; onClose?(): void; }): Page;
    choose?(sheet: { title: string; options: string[]; }): Promise<number>;
    chooseLocalFile?(options: { maxBytes: number; }): Promise<Uint8Array | null>;
    chooseLocalFiles?(options: { maxBytes: number; maxFiles: 1; }): Promise<ImageOptimizerInput[] | null>;
    addMessageAction?(options: {
        label: string;
        visible(context: MessageContext): boolean;
        onPress(context: MessageContext): void;
    }): () => void;
    toast?(message: string): void;
}

interface NativeHost {
    ui?: ImageOptimizerNativeUi;
    fetchBytes?(url: string, options: { maxBytes: number; }): Promise<{ status: number; body: Uint8Array; }>;
}

export interface ImageOptimizationOptions {
    maximum: number;
    format: ImageMime;
    quality: number;
    background: "#ffffff" | "#000000";
}

export interface ImageOptimizerInput { filename: string; data: Uint8Array; }
export const imageOptimizationDefaults: Readonly<ImageOptimizationOptions> = {
    maximum: 1920, format: "image/webp", quality: 85, background: "#ffffff"
};
export const imageOptimizerPairingCode = /^mci1\.[A-Za-z0-9_-]{43}(?![\s\S])/;
export const maxNativeImageOptimizerBytes = 8 * 1024 * 1024;
const panelTitle = "ImageOptimizer";
const localLabel = "Optimiser une image locale";
const formats = [{ label: "WebP", value: "image/webp" }, { label: "JPEG", value: "image/jpeg" }, { label: "PNG", value: "image/png" }] as const;
const extensions = /\.(png|jpe?g|webp)(?![\s\S])/i;
const unsafeFilename = /[\\/:*?"<>|\p{Cc}\p{Bidi_Control}\uD800-\uDFFF\u2028\u2029]/u;
const deviceName = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])(?![\s\S])/iu;

function localImageName(value: unknown) {
    if (typeof value !== "string" || value.length > 255 || unsafeFilename.test(value)) return "image";
    const name = value.normalize("NFC");
    const extension = extensions.exec(name);
    if (!extension) return "image";
    // Keep the entire last character within the companion's 100-unit stem limit.
    const stem = name.slice(0, extension.index).trim().slice(0, 100).replace(/[\uD800-\uDBFF]$/, "").trim();
    if (!stem || deviceName.test(stem.split(".")[0].trimEnd())) return "image";
    return stem + "." + extension[1].toLowerCase();
}

function attachments({ channelId, messageId, message }: MessageContext) {
    if (!isSnowflake(channelId) || !isSnowflake(messageId) || message?.id !== messageId || message.channel_id !== channelId
        || !hasVisibleMessageFlags(message.flags) || !Array.isArray(message.attachments) || message.attachments.length > 25) return [];
    return message.attachments.flatMap(attachment => {
        if (!isVisibleAttachment(attachment) || attachment.filename.length > 255 || !extensions.test(attachment.filename)
            || !Number.isSafeInteger(attachment.size) || attachment.size < 12 || attachment.size > maxNativeImageOptimizerBytes) return [];
        const url = originalUrl(attachment.url, channelId, attachment);
        return url && url === attachment.url ? [{ id: attachment.id, url, filename: attachment.filename, size: attachment.size }] : [];
    });
}

type Current = () => boolean;
type Run = (code: string, input: ImageOptimizerInput, options: ImageOptimizationOptions, current: Current, report: (text: string) => void) => Promise<void>;
type Load = (current: Current) => Promise<ImageOptimizerInput | undefined>;

export function createNativeImageOptimizer(host: NativeHost, enabled: Current, accountIsCurrent: (account: string) => boolean,
    maximumEdge: number, run: Run, cancel: (current: Current) => void, direct = false) {
    const { ui } = host;
    if (ui?.supportsRevocablePageInput !== true || typeof ui.currentPlace !== "function" || typeof ui.openRevocablePage !== "function"
        || typeof ui.toast !== "function") return;
    const open = ui.openRevocablePage.bind(ui);
    const chooseFile = typeof ui.chooseLocalFile === "function" ? ui.chooseLocalFile.bind(ui) : undefined;
    const chooseFiles = typeof ui.chooseLocalFiles === "function" ? ui.chooseLocalFiles.bind(ui) : undefined;
    const choose = ui.choose?.bind(ui);
    const fetch = ui.addMessageAction && host.fetchBytes?.bind(host);
    if (!chooseFiles && !chooseFile && !fetch) return;

    interface View { page?: Page; frame?: object; forgetCode(): void; }
    let view: View | undefined;
    let running = false;

    const report = (message: string) => { try { ui.toast?.(message); } catch { } };
    const foreground = (context: Place = {}) => {
        const account = resolveSunbirdCommandAccount(ui, context);
        if (account && accountIsCurrent(account)) return account;
    };
    function close(ticket: View | undefined) {
        const page = ticket?.page;
        if (ticket) {
            ticket.frame = undefined;
            ticket.page = undefined;
        }
        try { page?.revoke(); } catch { }
    }
    function invalidate() {
        const previous = view;
        view = undefined;
        previous?.forgetCode();
        close(previous);
    }

    async function localFile(current: Current): Promise<ImageOptimizerInput | undefined> {
        if (!chooseFiles) {
            const data = await chooseFile?.({ maxBytes: maxNativeImageOptimizerBytes });
            if (data instanceof Uint8Array) return { filename: "image", data };
            return;
        }
        const files = await chooseFiles({ maxBytes: maxNativeImageOptimizerBytes, maxFiles: 1 });
        if (files === null) return;
        let accepted: Uint8Array | undefined;
        try {
            if (!current()) return;
            if (!Array.isArray(files) || files.length !== 1) throw new Error();
            const [file] = files;
            const data = file?.data;
            if (!(data instanceof Uint8Array) || !data.byteLength || data.byteLength > maxNativeImageOptimizerBytes) throw new Error();
            const filename = localImageName(file.filename);
            accepted = data;
            return { filename, data };
        } finally {
            if (Array.isArray(files)) {
                for (const file of files) {
                    try {
                        const data = file?.data;
                        if (data instanceof Uint8Array && data !== accepted) data.fill(0);
                    } catch { }
                }
            }
        }
    }

    function prompt(stillHere: Current, load: Load, submitLabel: string) {
        if (!enabled()) return report("Active ImageOptimizer dans les réglages Midnightcord.");
        if (!stillHere() || running) return;
        invalidate();
        let code = "";
        const ticket: View = { forgetCode() { code = ""; } };
        view = ticket;
        const current = () => view === ticket && enabled() && stillHere();
        const options = { ...imageOptimizationDefaults };

        function present(sections: (onView: Current) => Section[]) {
            close(ticket);
            if (!current()) return;
            const frame = {};
            ticket.frame = frame;
            const onView = () => ticket.frame === frame && current();
            const page = open({ title: panelTitle, sections: sections(onView),
                ...(ui.supportsRevocablePageOnClose === true && { onClose() {
                    if (onView()) { invalidate(); cancel(current); }
                } })
            });
            if (onView()) ticket.page = page;
            else page.revoke();
        }

        function showEditor() {
            try {
                present(onView => {
                    const press = (label: string, action: () => void): Button => ({
                        label, onPress() { if (onView()) action(); }
                    });
                    function number(label: string, key: "maximum" | "quality", min: number, max: number): Section {
                        return { type: "input", label, initial: String(options[key]), maxLength: String(max).length, onSubmit(text) {
                            if (!onView()) return;
                            const value = Number(text);
                            if (!/^\d{1,4}(?![\s\S])/.test(text) || value < min || value > max) {
                                return report("Saisis un entier entre " + min + " et " + max + ".");
                            }
                            options[key] = value;
                            showEditor();
                        } };
                    }
                    const sections: Section[] = [
                        ...(!direct ? [{ type: "input" as const, label: code ? "Changer le code du compagnon" : "Code temporaire du compagnon", maxLength: 48, onSubmit(text: string) {
                            if (!onView()) return;
                            const next = text.trim();
                            if (!imageOptimizerPairingCode.test(next)) return report("Saisis le code temporaire affiché par le compagnon.");
                            code = next;
                            showEditor();
                        } }] : []),
                        number("Côté le plus long (px)", "maximum", 64, maximumEdge),
                        { type: "buttons", buttons: formats.map(format => press((format.value === options.format ? "✓ " : "") + format.label, () => {
                            options.format = format.value;
                            showEditor();
                        })) }
                    ];
                    if (options.format !== "image/png") sections.push(number("Qualité (%)", "quality", 10, 100));
                    if (options.format === "image/jpeg") sections.push({ type: "buttons", buttons: [
                        press(options.background === "#ffffff" ? "Fond JPEG : blanc" : "Fond JPEG : noir", () => {
                            options.background = options.background === "#ffffff" ? "#000000" : "#ffffff";
                            showEditor();
                        })
                    ] });
                    sections.push({ type: "buttons", buttons: [press(submitLabel, () => { void submit(); })] });
                    return sections;
                });
            } catch {
                invalidate();
                report("Impossible d’ouvrir l’optimiseur d’images.");
            }
        }

        async function submit() {
            if (!direct && !code) return report("Saisis le code temporaire affiché par le compagnon.");
            if (!current() || running) return;
            running = true;
            const confirmedCode = code;
            code = "";
            let selected: ImageOptimizerInput | undefined;
            try {
                present(onView => [
                    { type: "text", text: "Préparation locale de l’image…" },
                    { type: "buttons", buttons: [{ label: "Annuler", onPress() {
                        if (onView()) { invalidate(); cancel(current); }
                    } }] }
                ]);
                if (!current()) return;
                selected = await load(current);
                if (!current() || !selected) return;
                const image = selected;
                selected = undefined;
                await run(confirmedCode, image, options, current, report);
            } catch {
                if (current()) report("Impossible de lire cette image.");
            } finally {
                selected?.data.fill(0);
                if (view === ticket) invalidate();
                running = false;
            }
        }

        showEditor();
    }

    return {
        label: localLabel,
        openFile: (chooseFiles || chooseFile) && (() => {
            const account = foreground();
            if (!account) return report("Compte Discord actif indisponible.");
            prompt(() => foreground() === account, localFile, "Choisir l’image…");
        }),
        registerMessageAction() {
            if (!fetch) return;
            return ui.addMessageAction?.({
                label: "Optimiser une copie de l’image",
                visible(ctx) {
                    if (!enabled() || !foreground(ctx)) return false;
                    const count = attachments(ctx).length;
                    return count === 1 || (count > 1 && !!choose);
                },
                onPress(ctx) {
                    const account = foreground(ctx);
                    const images = attachments(ctx);
                    if (!account || !images.length || (images.length > 1 && !choose)) return;
                    const { messageId, channelId } = ctx;
                    let image: (typeof images)[number] | undefined;
                    const current = () => foreground(ctx) === account && ctx.messageId === messageId && ctx.channelId === channelId
                        && (!image || attachments(ctx).some(file => file.id === image?.id && file.url === image.url && file.size === image.size));
                    prompt(current, async valid => {
                        const index = images.length === 1 ? 0 : await choose?.({ title: "Image à optimiser", options: images.map(file => file.filename) });
                        image = index === undefined ? undefined : images[index];
                        if (!image || !valid()) return;
                        const { status, body } = await fetch(image.url, { maxBytes: image.size });
                        if (!(body instanceof Uint8Array)) throw new Error();
                        if (status === 200 && body.byteLength === image.size) return { filename: image.filename, data: body };
                        body.fill(0);
                        throw new Error();
                    }, "Préparer une copie");
                }
            });
        },
        invalidate
    };
}
