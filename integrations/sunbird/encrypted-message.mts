/* SPDX-License-Identifier: GPL-3.0-or-later */

import { decodeSunbirdCloudText } from "./cloud-crypto.mjs";
import { decryptMessageBytes, encryptMessageBytes, type EncryptedMessageCrypto, parseEncryptedMessage } from "./encrypted-message-codec.mts";
import { defaultEncryptedMessageIterations, encryptedMessageIterations, isEncryptedMessageIterations } from "./encrypted-message-options.mjs";
import { takeLocalPassphrase } from "./local-passphrase.mts";
import { isSnowflake } from "./portable-settings.mjs";

interface Context { currentUserId?: string | null; channelId?: string | null; }
interface MessageContext extends Context {
    messageId: string;
    message?: { id: string; channel_id: string; flags?: number; content?: string; };
}
interface CommandContext extends Context {
    subcommand?: string[];
    options?: { fichier?: unknown; };
    reply(text: string): void;
}
type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type IterationSelect = { type: "select"; title: string; default: string; options: { label: string; value: string; }[]; };
type Page = { revoke(): void; };
type Section = { type: "text"; text: string; } | { type: "buttons"; buttons: { label: string; onPress(): void; }[]; };
type Unregister = (() => void) | void;
interface Host {
    settings: {
        define(schema: {
            encryptedMessageEnabled: Switch;
            encryptedMessageIterations: IterationSelect;
            encryptedMessageUrlSafeBase64: Switch;
            encryptedMessageAcceptLegacy: Switch;
        }): {
            readonly encryptedMessageEnabled: boolean;
            readonly encryptedMessageIterations: string;
            readonly encryptedMessageUrlSafeBase64: boolean;
            readonly encryptedMessageAcceptLegacy: boolean;
        };
    };
    commands?: {
        register(options: {
            name: string;
            description: string;
            subcommands: { name: string; description: string; options?: { name: string; description: string; type: "attachment"; required: true; }[]; }[];
            execute(args: string, context: CommandContext): Promise<void>;
        }): Unregister;
    };
    ui: {
        currentPlace?(): Context;
        addMessageAction(options: { label: string; visible(context: MessageContext): boolean; onPress(context: MessageContext): void; }): Unregister;
        openRevocablePage?(options: { title: string; sections: Section[]; }): Page;
        copy?(text: string): void;
        toast?(message: string): void;
    };
    sleep?(milliseconds: number): Promise<void>;
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(handler: () => void): void;
}

interface Scope { account: string; channel: string; }
interface Lease { openedAt: number; password: Uint8Array; crypto: EncryptedMessageCrypto; }
interface ChannelGuard extends Scope {
    pending?: { password: Uint8Array; };
    lease?: Lease;
}
interface Preferences { enabled?: boolean; pbkdf2Iterations?: number; urlSafeBase64?: boolean; acceptLegacyPayloads?: boolean; }

const commandName = "midnightcord-message-secret";
const sessionMs = 10 * 60_000;
const pageMs = 30_000;
const maxArmedChannels = 8;
const maxMessageBytes = 1400;
const ephemeral = 1 << 6;

function scopeFrom(context?: Context): Scope | undefined {
    if (isSnowflake(context?.currentUserId) && isSnowflake(context?.channelId)) {
        return { account: context.currentUserId, channel: context.channelId };
    }
}

function scopeMatches(place: Context | undefined, { channel, account }: Scope) {
    return place?.channelId === channel && place.currentUserId === account;
}

function takeLocalMessage(file: unknown) {
    if (!file || typeof file !== "object" || !("data" in file) || !(file.data instanceof Uint8Array)) return;
    const data = file.data;
    try {
        if (data.length > maxMessageBytes + 3 || !("filename" in file) || typeof file.filename !== "string" || !/\.txt$/i.test(file.filename)) return;
        const start = data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf ? 3 : 0;
        const body = data.subarray(start);
        if (!body.length || body.length > maxMessageBytes || body.includes(0)) return;
        try { decodeSunbirdCloudText(body); } catch { return; }
        return Uint8Array.from(body);
    } finally { data.fill(0); }
}

export function registerEncryptedMessage(host: Host, prepareCrypto: () => Promise<EncryptedMessageCrypto>, defaults: Preferences = {}) {
    const { ui, commands, sleep } = host;
    if (typeof commands?.register !== "function" || typeof ui.currentPlace !== "function"
        || typeof ui.openRevocablePage !== "function" || typeof ui.toast !== "function" || typeof ui.copy !== "function"
        || typeof sleep !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const currentPlace = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const toast = ui.toast.bind(ui);
    const copy = ui.copy.bind(ui);
    const wait = sleep.bind(host);
    const guards: ChannelGuard[] = [];
    let active = true;
    let account: string | null | undefined;
    let view: { guard: ChannelGuard; page: Page; } | undefined;
    const settings = host.settings.define({
        encryptedMessageEnabled: { type: "switch", title: "Messages chiffrés", default: defaults.enabled === true, onChange: reset },
        encryptedMessageIterations: {
            type: "select", title: "Itérations PBKDF2",
            default: String(isEncryptedMessageIterations(defaults.pbkdf2Iterations) ? defaults.pbkdf2Iterations : defaultEncryptedMessageIterations),
            options: encryptedMessageIterations.map(value => ({ label: (value / 1000) + " 000", value: String(value) }))
        },
        encryptedMessageUrlSafeBase64: {
            type: "switch", title: "Utiliser le format Base64 URL", default: defaults.urlSafeBase64 !== false, onChange: clearPage
        },
        encryptedMessageAcceptLegacy: {
            type: "switch", title: "Accepter les messages chiffrés en version 1", default: defaults.acceptLegacyPayloads !== false, onChange: clearPage
        }
    });

    function enabled() { return active && settings.encryptedMessageEnabled === true; }
    function getPlace() { try { return currentPlace(); } catch { } }
    function isHere(scope: Scope) {
        return enabled() && (account === undefined || account === scope.account) && scopeMatches(getPlace(), scope);
    }
    function notify(message: string) { try { toast(message); } catch { } }

    function clearPage() {
        const previous = view;
        view = undefined;
        try { previous?.page.revoke(); } catch { }
    }

    function lock(guard: ChannelGuard) {
        if (view?.guard === guard) clearPage();
        guard.pending?.password.fill(0);
        guard.pending = undefined;
        guard.lease?.password.fill(0);
        guard.lease = undefined;
        const index = guards.indexOf(guard);
        if (index !== -1) guards.splice(index, 1);
    }

    function reset() {
        for (const guard of [...guards]) lock(guard);
    }

    function getGuard(scope: Scope) {
        return guards.find(guard => guard.channel === scope.channel && guard.account === scope.account);
    }

    function currentLease(guard: ChannelGuard) {
        const { lease } = guard;
        if (!lease) return;
        const elapsed = Date.now() - lease.openedAt;
        if (elapsed < 0 || elapsed >= sessionMs) { lock(guard); return; }
        return lease;
    }

    function present(guard: ChannelGuard, lease: Lease, title: string, sections: Section[]) {
        if (!isHere(guard) || currentLease(guard) !== lease) return;
        clearPage();
        const page = open({ title, sections });
        if (!isHere(guard) || currentLease(guard) !== lease) { page.revoke(); return; }
        const displayed = view = { guard, page };
        const expire = () => { if (view === displayed) clearPage(); };
        void wait(pageMs).then(expire, expire);
        return displayed;
    }

    function prepareMessage(guard: ChannelGuard, lease: Lease, plaintext: Uint8Array) {
        const selected = Number(settings.encryptedMessageIterations);
        const encrypted = encryptMessageBytes(lease.crypto, lease.password, plaintext, {
            iterations: isEncryptedMessageIterations(selected) ? selected : defaultEncryptedMessageIterations,
            urlSafe: settings.encryptedMessageUrlSafeBase64 !== false
        });
        let page: typeof view;
        page = present(guard, lease, "Message chiffré", [
            { type: "text", text: "Copie le texte chiffré pour l’envoyer depuis le composeur Discord." },
            { type: "buttons", buttons: [{ label: "Copier le texte chiffré", onPress() {
                if (!page || view !== page || !isHere(guard) || currentLease(guard) !== lease) return;
                try { copy(encrypted); notify("Message chiffré copié."); }
                catch { notify("Impossible de copier le message chiffré."); }
            } }] }
        ]);
    }

    function selected(context: MessageContext) {
        const scope = scopeFrom(context);
        if (!scope || !isHere(scope)) return;
        const guard = getGuard(scope);
        const lease = guard && currentLease(guard);
        const message = context.message;
        if (!guard || !lease || !isSnowflake(context.messageId) || message?.id !== context.messageId
            || message.channel_id !== scope.channel || (typeof message.flags === "number" && (message.flags & ephemeral) !== 0)
            || typeof message.content !== "string" || !parseEncryptedMessage(message.content, settings.encryptedMessageAcceptLegacy !== false)) return;
        return { guard, lease, content: message.content };
    }

    const removeAction = ui.addMessageAction({
        label: "Déchiffrer le texte",
        visible: context => selected(context) !== undefined,
        onPress(context) {
            const message = selected(context);
            if (!message) return;
            clearPage();
            let plaintext: Uint8Array | undefined;
            try {
                plaintext = decryptMessageBytes(message.lease.crypto, message.lease.password, message.content, settings.encryptedMessageAcceptLegacy !== false);
                if (!isHere(message.guard) || currentLease(message.guard) !== message.lease) return;
                present(message.guard, message.lease, "Message déchiffré", [{ type: "text", text: decodeSunbirdCloudText(plaintext) }]);
            } catch {
                if (isHere(message.guard)) notify("Impossible de déchiffrer ce message avec le mot de passe du salon.");
            } finally { plaintext?.fill(0); }
        }
    });

    const removeCommand = commands.register({
        name: commandName,
        description: "Ouvrir une session locale ou préparer un message chiffré",
        subcommands: [
            { name: "ouvrir", description: "Ouvrir une session de chiffrement dans le salon", options: [{
                name: "fichier", description: "Fichier .txt local contenant le mot de passe", type: "attachment", required: true
            }] },
            { name: "chiffrer", description: "Chiffrer le contenu d’un fichier texte local", options: [{
                name: "fichier", description: "Fichier .txt local contenant le texte du message", type: "attachment", required: true
            }] },
            { name: "fermer", description: "Fermer la session locale dans ce salon" }
        ],
        async execute(_args, context) {
            const operation = context.subcommand?.length === 1 ? context.subcommand[0] : undefined;
            const plaintext = operation === "chiffrer" ? takeLocalMessage(context.options?.fichier) : undefined;
            const password = operation === "chiffrer" ? undefined : takeLocalPassphrase(context.options?.fichier);
            let transferred = false;
            try {
                const place = getPlace();
                // Desktop command contexts can omit the cached account, but must still identify the open channel.
                const scope = scopeFrom(place);
                if (!scope || context.channelId !== scope.channel
                    || (context.currentUserId != null && context.currentUserId !== scope.account) || !isHere(scope)) return;
                let guard = getGuard(scope);
                if (operation === "fermer") {
                    if (guard) lock(guard);
                    context.reply("Session de chiffrement fermée pour ce salon.");
                    return;
                }
                if (operation === "chiffrer") {
                    if (!plaintext) { context.reply("Choisis un fichier .txt UTF-8 contenant jusqu’à 1 400 octets de texte."); return; }
                    const lease = guard && currentLease(guard);
                    if (!guard || !lease) { context.reply("Ouvre d’abord une session de chiffrement dans ce salon."); return; }
                    try { prepareMessage(guard, lease, plaintext); }
                    catch { if (isHere(scope)) context.reply("Impossible de chiffrer le texte."); }
                    return;
                }
                if (operation !== "ouvrir") return;
                if (!password) { context.reply("Choisis un fichier .txt contenant le mot de passe sur une seule ligne."); return; }
                if (!guard) {
                    if (guards.length >= maxArmedChannels) {
                        context.reply("Ferme le chiffrement dans un autre salon avant d’en ouvrir un de plus.");
                        return;
                    }
                    guard = { ...scope };
                    guards.push(guard);
                }
                if (guard.lease || guard.pending) {
                    lock(guard);
                    guard = { ...scope };
                    guards.push(guard);
                }
                const channel = guard;
                const pending = channel.pending = { password };
                try {
                    const crypto = await prepareCrypto();
                    if (channel.pending !== pending || !isHere(channel)) return;
                    const probe = crypto.randomBytes(32);
                    probe.fill(0);
                    if (probe.length !== 32) throw new Error("Aléa natif indisponible.");
                    const lease = channel.lease = { password, crypto, openedAt: Date.now() };
                    channel.pending = undefined;
                    transferred = true;
                    const expire = () => { if (channel.lease === lease) lock(channel); };
                    void wait(sessionMs).then(expire, expire);
                    context.reply("Session ouverte pour dix minutes. Utilise /midnightcord-message-secret chiffrer pour préparer un message à partir d’un fichier texte local.");
                } catch {
                    if (channel.pending === pending && isHere(channel)) context.reply("Le chiffrement natif est indisponible.");
                } finally {
                    if (channel.pending === pending) lock(channel);
                }
            } finally {
                if (!transferred) password?.fill(0);
                plaintext?.fill(0);
            }
        }
    });

    host.onAccountSwitch(id => {
        account = id;
        reset();
    });
    host.onUnload(() => {
        active = false;
        reset();
        removeAction?.();
        removeCommand?.();
    });

    return {
        title: "EncryptedMessage",
        description: "Prépare des messages chiffrés depuis un fichier local et les déchiffre depuis le menu d’un message.",
        enabledSetting: "encryptedMessageEnabled"
    };
}
