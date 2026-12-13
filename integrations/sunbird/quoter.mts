/* SPDX-License-Identifier: GPL-3.0-or-later */

import { base64urlnopad } from "@scure/base";

import { resolveSunbirdCommandAccount } from "./command-account.mts";
import { isSnowflake } from "./portable-settings.mjs";
import {
    isQuoteAvatar, isQuoteFont, isRenderedQuoteCard, maxQuoteAvatarBytes, maxQuoteCardBytes, prepareQuoteCard,
    quoteCardCode, quoteCardPort, quoteCardRoute, quoteFonts
} from "./quoter-policy.mjs";
import { hasVisibleMessageFlags } from "./uncompressed-images.mjs";

type Preferences = Partial<Parameters<typeof prepareQuoteCard>[1]> & { enabled?: boolean; };
type Settings = Parameters<typeof prepareQuoteCard>[1];
type SettingSpec = {
    type: "switch" | "select" | "text";
    title: string;
    default: string | boolean;
    options?: { value: string; label: string; }[];
    onChange?(enabled: boolean): void;
} | { type: "button"; title: string; onPress(): void; };
type Place = { currentUserId: string | null; channelId?: string | null; };
type MessageContext = Place & {
    messageId: string;
    message?: Parameters<typeof prepareQuoteCard>[0] & { id: string; channel_id: string; flags?: number; };
};
type CommandContext = Place & { options?: Record<string, unknown>; reply(text: string): void; };
type SaveResult = "saved" | "cancelled" | "exists" | "invalid-location" | "unavailable" | "failed";
type Session = { code: string; account: string; expiry: number; };
type PairingPage = { revoke(): void; };

interface Host {
    platform?: string;
    settings: { define(schema: Record<string, SettingSpec>): Record<string, unknown>; };
    commands?: { register?(options: {
        name: string; description: string;
        options: { name: string; description: string; type: "text"; required: boolean; minLength: number; maxLength: number; }[];
        execute(args: string, context: CommandContext): void;
    }): (() => void) | void; };
    fetch?(url: string, options: { method: "POST"; headers: Record<string, string>; body: string; }): Promise<{
        status: number; ok: boolean; text(): string;
    }>;
    fetchBytes?(url: string, options: { maxBytes: number; }): Promise<{ status: number; body: Uint8Array; }>;
    ui: {
        currentPlace?(): Place;
        supportsRevocablePageInput?: boolean;
        supportsRevocablePageOnClose?: boolean;
        openRevocablePage?(options: {
            title: string;
            sections: { type: "input"; label: string; maxLength: number; onSubmit(code: string): void; }[];
            onClose(): void;
        }): PairingPage;
        addMessageAction?(options: { label: string; visible(context: MessageContext): boolean; onPress(context: MessageContext): void; }): (() => void) | void;
        showSheet?(sheet: { title: string; text: string; options: string[]; }): Promise<number>;
        offerFileDownload?(file: { filename: string; data: Uint8Array; }): Promise<SaveResult>;
        toast?(message: string): void;
    };
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Créer une citation";
const endpoint = "http://127.0.0.1:" + quoteCardPort + quoteCardRoute;
const maxOutputText = Math.ceil(maxQuoteCardBytes * 4 / 3) + 32;
const sessionLifetime = 30 * 60_000;
const pairingTitle = "Associer le compagnon de citation";
const pairingSuccess = "Code local enregistré pour cette session. Utilise le menu d’un message pour créer une citation.";

export function registerQuoter(host: Host, preferences: Preferences = {}, now = Date.now) {
    const { commands, ui } = host;
    const openPairingPage = ui.supportsRevocablePageInput === true && ui.supportsRevocablePageOnClose === true
        && typeof ui.openRevocablePage === "function" ? ui.openRevocablePage.bind(ui) : undefined;
    if ((host.platform && host.platform !== "windows") || typeof ui.currentPlace !== "function" || typeof ui.addMessageAction !== "function"
        || typeof ui.showSheet !== "function" || typeof ui.offerFileDownload !== "function"
        || (!openPairingPage && typeof commands?.register !== "function") || typeof host.fetch !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const fetch = host.fetch.bind(host);
    const show = ui.showSheet.bind(ui);
    const offer = ui.offerFileDownload.bind(ui);
    let active = true;
    let pending: object | undefined;
    let session: Session | undefined;
    let pairing: { page?: PairingPage; } | undefined;
    function closePairing() {
        const previous = pairing;
        pairing = undefined;
        try { previous?.page?.revoke(); } catch { }
    }
    const reset = () => { session = undefined; pending = undefined; closePairing(); };
    const settings = host.settings.define({
        quoterEnabled: { type: "switch", title, default: preferences.enabled === true, onChange(enabled) { if (!enabled) reset(); } },
        quoterFont: { type: "select", title: "Police de la citation",
            default: isQuoteFont(preferences.quoteFont) ? preferences.quoteFont : quoteFonts[0],
            options: quoteFonts.map(value => ({ value, label: value })) },
        quoterGrayscale: { type: "switch", title: "Portrait de citation en noir et blanc", default: preferences.grayscale !== false },
        quoterShowWatermark: { type: "switch", title: "Afficher un crédit sur la citation", default: preferences.showWatermark === true },
        quoterWatermark: { type: "text", title: "Crédit de la citation", default: preferences.watermark ?? "Midnightcord" },
        quoterSaveAsGif: { type: "switch", title: "Préférer le format GIF pour les citations", default: preferences.saveAsGif === true },
        ...(openPairingPage && { quoterPairCompanion: { type: "button", title: pairingTitle, onPress: openPairing } })
    });

    function selected(context: MessageContext) {
        const { message, messageId, channelId } = context;
        const account = active && settings.quoterEnabled ? resolveSunbirdCommandAccount(ui, context) : null;
        if (!account || !isSnowflake(channelId) || !isSnowflake(messageId) || message?.id !== messageId
            || message.channel_id !== channelId || !hasVisibleMessageFlags(message.flags)) return;
        return { account, channelId, messageId, message };
    }

    function snapshotSettings(): Settings {
        return {
            quoteFont: isQuoteFont(settings.quoterFont) ? settings.quoterFont : quoteFonts[0],
            grayscale: settings.quoterGrayscale !== false, showWatermark: settings.quoterShowWatermark === true,
            watermark: typeof settings.quoterWatermark === "string" ? settings.quoterWatermark : "", saveAsGif: settings.quoterSaveAsGif === true
        };
    }

    const notice = (message: string) => { try { ui.toast?.(message); } catch { } };
    function connect(account: string | null, code: unknown) {
        if (!account || typeof code !== "string" || !quoteCardCode.test(code)) return false;
        reset();
        session = { code, account, expiry: now() + sessionLifetime };
        return true;
    }

    function openPairing() {
        if (!openPairingPage || !active) return;
        if (settings.quoterEnabled !== true) return notice("Active les citations dans les réglages Midnightcord.");
        const currentAccount = () => resolveSunbirdCommandAccount(ui, { currentUserId: null });
        const account = currentAccount();
        if (!account) return notice("Compte Discord indisponible.");
        closePairing();
        const expected: NonNullable<typeof pairing> = pairing = {};
        const current = () => active && settings.quoterEnabled === true && pairing === expected && currentAccount() === account;
        try {
            const page = openPairingPage({
                title: pairingTitle,
                sections: [{
                    type: "input", label: "Code de citation local", maxLength: 48, onSubmit(code) {
                        if (!current()) return;
                        if (connect(account, code)) notice(pairingSuccess);
                        else notice("Ce code local est invalide.");
                    }
                }],
                onClose() { if (pairing === expected) pairing = undefined; }
            });
            if (current()) expected.page = page;
            else page.revoke();
        } catch { if (current()) { closePairing(); notice("Impossible d’ouvrir l’association du compagnon."); } }
    }

    async function save(context: MessageContext) {
        const target = selected(context);
        if (!target || pending) return;
        const lease = session;
        if (!lease || lease.account !== target.account || now() >= lease.expiry) return notice(openPairingPage
            ? "Associe le compagnon de citation dans les réglages Midnightcord."
            : "Associe le compagnon local avec /midnightcord-quoter-local.");
        const quote = prepareQuoteCard(target.message, snapshotSettings());
        if (!quote) return notice("Ce texte ne peut pas être utilisé pour une citation.");
        const token = pending = {};
        const snapshot = JSON.stringify(quote);
        const authorId = target.message.author.id;
        const content = target.message.content;
        const current = () => {
            if (pending !== token || session !== lease || now() >= lease.expiry) return false;
            const latest = selected(context);
            return latest?.account === lease.account && latest.channelId === target.channelId && latest.messageId === target.messageId
                && latest.message.author?.id === authorId && latest.message.content === content
                && JSON.stringify(prepareQuoteCard(latest.message, snapshotSettings())) === snapshot;
        };
        let output: Uint8Array | undefined;
        try {
            const formats = quote.settings.format === "gif" ? ["gif", "png"] as const : ["png", "gif"] as const;
            const description = [
                "– " + quote.settings.displayName + " (@" + quote.settings.username + ")",
                quote.settings.watermark && "Crédit affiché · " + quote.settings.watermark,
                quote.avatar && host.fetchBytes && "Le portrait peut être chargé depuis le CDN Discord."
            ].filter(Boolean).join("\n");
            const choice = await show({
                title, text: quote.settings.text + "\n\n" + description,
                options: [...formats.map(format => "Enregistrer en " + format.toUpperCase()), "Annuler"]
            });
            const format = formats[choice];
            if (!format || !current()) return;
            let avatar: string | undefined;
            if (quote.avatar && host.fetchBytes) {
                try {
                    const image = await host.fetchBytes(quote.avatar, { maxBytes: maxQuoteAvatarBytes });
                    if (image.status === 200 && isQuoteAvatar(image.body)) avatar = base64urlnopad.encode(image.body);
                } catch { }
            }
            if (!current()) return;
            const response = await fetch(endpoint, {
                method: "POST",
                headers: { Authorization: "Bearer " + lease.code, "Content-Type": "application/json" },
                body: JSON.stringify({ ...quote.settings, format, ...(avatar && { avatar }) })
            });
            if (!current()) return;
            if (response.status === 401) {
                reset();
                return notice("Le code du compagnon a expiré. Associe-le à nouveau avant d’enregistrer une citation.");
            }
            if (!response.ok || response.status !== 200) return notice("Le compagnon local n’a pas pu générer cette citation.");
            const body = response.text();
            if (typeof body !== "string" || body.length > maxOutputText) return notice("Le compagnon a renvoyé une image invalide.");
            const { data } = JSON.parse(body);
            if (typeof data !== "string") return notice("Le compagnon a renvoyé une image invalide.");
            output = base64urlnopad.decode(data);
            if (!isRenderedQuoteCard(output, format)) return notice("Le compagnon a renvoyé une image invalide.");
            if (!current()) return;
            const result = await offer({ filename: "midnightcord-citation." + format, data: output });
            if (!current() || result === "cancelled") return;
            notice(result === "saved" ? "Citation enregistrée." : "Impossible d’enregistrer la citation dans ce dossier.");
        } catch { if (current()) notice("Impossible de créer la citation avec le compagnon local."); }
        finally {
            output?.fill(0);
            if (pending === token) pending = undefined;
        }
    }

    const removeCommand = commands?.register?.({
        name: "midnightcord-quoter-local",
        description: "Associer le compagnon local qui crée les images de citation",
        options: [{ name: "code", description: "Code temporaire donné par le compagnon local", type: "text", required: true, minLength: 48, maxLength: 48 }],
        execute(_args, context) {
            if (!active || settings.quoterEnabled !== true) return context.reply("Active les citations dans les réglages Midnightcord.");
            const account = resolveSunbirdCommandAccount(ui, context);
            if (!connect(account, context.options?.code)) return context.reply("Ce code local est invalide.");
            context.reply(pairingSuccess);
        }
    });
    const removeAction = ui.addMessageAction({
        label: title,
        visible(context) {
            const content = selected(context)?.message.content;
            return typeof content === "string" && Boolean(content.trim());
        },
        onPress(context) { void save(context); }
    });
    host.onAccountSwitch(reset);
    host.onUnload(() => { active = false; reset(); removeCommand?.(); removeAction?.(); });
    return {
        title, description: "Transforme le texte d’un message choisi en image PNG ou GIF avec le compagnon local.",
        ...(openPairingPage && { buttons: [{ label: pairingTitle, onPress: openPairing }] })
    };
}
