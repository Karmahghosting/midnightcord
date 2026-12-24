/* SPDX-License-Identifier: GPL-3.0-or-later */

import { decodeSunbirdCloudText, encodeSunbirdText } from "./cloud-crypto.mjs";
import { decryptMessageBytes, encryptMessageBytes, type EncryptedMessageCrypto, parseEncryptedMessage } from "./encrypted-message-codec.mts";
import { defaultEncryptedMessageIterations, encryptedMessageIterations, isEncryptedMessageIterations } from "./encrypted-message-options.mjs";
import { maxLocalPassphraseFileBytes, takeLocalPassphrase, takeLocalPassphraseBytes } from "./local-passphrase.mts";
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
type SettingButton = { type: "button"; title: string; onPress(): void; };
type FileAction = "ouvrir" | "chiffrer";
type Page = { revoke(): void; };
type Button = { label: string; onPress(): void; };
type Section =
    | { type: "text"; text: string; }
    | { type: "buttons"; buttons: Button[]; }
    | { type: "input"; label: string; maxLength: number; onSubmit(text: string): void; };
type Unregister = (() => void) | void;
interface Host {
    settings: {
        define(schema: {
            encryptedMessageEnabled: Switch;
            encryptedMessageIterations: IterationSelect;
            encryptedMessageUrlSafeBase64: Switch;
            encryptedMessageAcceptLegacy: Switch;
            encryptedMessageOpenSession?: SettingButton;
            encryptedMessageEncryptFile?: SettingButton;
            encryptedMessageCompose?: SettingButton;
            encryptedMessageComposerButton?: Switch;
            encryptedMessageAutoEncrypt?: Switch;
            encryptedMessageCloseSession: SettingButton;
        }): {
            readonly encryptedMessageEnabled: boolean;
            readonly encryptedMessageComposerButton?: boolean;
            readonly encryptedMessageAutoEncrypt?: boolean;
            readonly encryptedMessageIterations: string;
            readonly encryptedMessageUrlSafeBase64: boolean;
            readonly encryptedMessageAcceptLegacy: boolean;
        };
    };
    messages?: { onSend?(interceptor: (text: string, context?: Context) => string | false | void): () => void; };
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
        addComposerButton?(options: { icon: string; label: string; backpackId: string; backpackLabel: string; onPress(context: Context): void; }): () => void;
        chooseLocalFile?(options: { maxBytes: number; }): Promise<Uint8Array | null>;
        insertComposerForForeground?(options: { accountId: string; channelId: string; text: string; }): Promise<boolean>;
        addMessageAction(options: { label: string; visible(context: MessageContext): boolean; onPress(context: MessageContext): void; }): Unregister;
        supportsRevocablePageInput?: true;
        supportsRevocablePageOnClose?: true;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose?(): void; }): Page;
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
const composePageMs = 2 * 60_000;
const composeMaxLength = 1024;
const maxArmedChannels = 8;
const maxMessageBytes = 1400;
const maxMessageFileBytes = maxMessageBytes + 3;
const ephemeral = 1 << 6;

function scopeFrom(context?: Context): Scope | undefined {
    if (isSnowflake(context?.currentUserId) && isSnowflake(context?.channelId)) {
        return { account: context.currentUserId, channel: context.channelId };
    }
}

function scopeMatches(place: Context | undefined, { channel, account }: Scope) {
    return place?.channelId === channel && place.currentUserId === account;
}

function takeLocalMessageBytes(data: unknown) {
    if (!(data instanceof Uint8Array)) return;
    try {
        if (data.length > maxMessageFileBytes) return;
        const start = data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf ? 3 : 0;
        const body = data.subarray(start);
        if (!body.length || body.length > maxMessageBytes || body.includes(0)) return;
        try { decodeSunbirdCloudText(body); } catch { return; }
        return Uint8Array.from(body);
    } finally { data.fill(0); }
}

function takeLocalMessage(file: unknown) {
    if (!file || typeof file !== "object" || !("data" in file) || !(file.data instanceof Uint8Array)) return;
    if (!("filename" in file) || typeof file.filename !== "string" || !/\.txt$/i.test(file.filename)) {
        file.data.fill(0);
        return;
    }
    return takeLocalMessageBytes(file.data);
}

export function registerEncryptedMessage(host: Host, prepareCrypto: () => Promise<EncryptedMessageCrypto>, defaults: Preferences = {}) {
    const { ui, commands, sleep } = host;
    const onSend = typeof host.messages?.onSend === "function" ? host.messages.onSend.bind(host.messages) : undefined;
    const registerCommand = typeof commands?.register === "function" ? commands.register.bind(commands) : undefined;
    const chooseFile = typeof ui.chooseLocalFile === "function" ? ui.chooseLocalFile.bind(ui) : undefined;
    const insertComposer = ui.supportsRevocablePageOnClose === true && typeof ui.insertComposerForForeground === "function"
        ? ui.insertComposerForForeground.bind(ui) : undefined;
    if ((!registerCommand && !chooseFile) || typeof ui.currentPlace !== "function"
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
    let picker: { scope: Scope; } | undefined;
    let inserting = false;
    let removeComposer: (() => void) | undefined;
    const compose = ui.supportsRevocablePageInput === true
        ? { label: "Composer un message chiffré", onPress: openComposer }
        : undefined;
    const settings = host.settings.define({
        encryptedMessageEnabled: { type: "switch", title: "Messages chiffrés", default: defaults.enabled === true, onChange() { reset(); refresh(); } },
        ...(compose && ui.addComposerButton && ui.supportsRevocablePageOnClose && { encryptedMessageComposerButton: {
            type: "switch" as const, title: "Afficher le cadenas dans la barre de saisie", default: false, onChange: refresh
        } }),
        ...(onSend && { encryptedMessageAutoEncrypt: {
            type: "switch" as const, title: "Chiffrer automatiquement mes messages dans les salons dont la session est ouverte",
            default: false, onChange() { }
        } }),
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
        },
        ...(chooseFile && {
            encryptedMessageOpenSession: {
                type: "button" as const, title: "Ouvrir une session de chiffrement dans le salon actif", onPress() { void selectFile("ouvrir"); }
            },
            encryptedMessageEncryptFile: {
                type: "button" as const, title: "Chiffrer un fichier texte pour le salon actif", onPress() { void selectFile("chiffrer"); }
            }
        }),
        ...(compose && { encryptedMessageCompose: { type: "button", title: compose.label, onPress: compose.onPress } }),
        encryptedMessageCloseSession: {
            type: "button", title: "Fermer la session de chiffrement dans le salon actif",
            onPress() {
                const scope = scopeFrom(getPlace());
                if (scope && isHere(scope)) closeSession(scope, notify);
            }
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
        picker = undefined;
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

    function present(guard: ChannelGuard, lease: Lease, title: string, sections: Section[], duration = pageMs) {
        if (!isHere(guard) || currentLease(guard) !== lease) return;
        clearPage();
        let displayed: typeof view;
        let dismissed = false;
        const expire = () => { if (displayed && view === displayed) clearPage(); };
        const page = open({
            title, sections,
            ...(ui.supportsRevocablePageOnClose === true && { onClose() { dismissed = true; expire(); } })
        });
        if (dismissed || !isHere(guard) || currentLease(guard) !== lease) { page.revoke(); return; }
        displayed = view = { guard, page };
        void wait(duration).then(expire, expire);
        return displayed;
    }

    function refresh() {
        removeComposer?.();
        removeComposer = undefined;
        if (!enabled() || !compose || !ui.addComposerButton || !ui.supportsRevocablePageOnClose
            || !settings.encryptedMessageComposerButton) return;
        const mounted = ui.addComposerButton({
            label: compose.label, backpackId: "EncryptedMessage", backpackLabel: "Message chiffré",
            icon: '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="4" y="10" width="16" height="11" rx="2"/><path d="M7 10V7a5 5 0 0 1 10 0v3M12 14v3"/></svg>',
            onPress(ctx) {
                const scope = scopeFrom(getPlace());
                if (mounted !== removeComposer || !scope || !isHere(scope)
                    || (ctx?.channelId != null && ctx.channelId !== scope.channel)
                    || (ctx?.currentUserId != null && ctx.currentUserId !== scope.account)) return;
                openComposer();
            }
        });
        removeComposer = mounted;
    }

    function openComposer() {
        if (!enabled()) return;
        const scope = scopeFrom(getPlace());
        if (!scope || !isHere(scope)) { notify("Ouvre le salon dans lequel tu veux préparer ton message."); return; }
        const guard = getGuard(scope);
        const lease = guard && currentLease(guard);
        if (!guard || !lease) { notify("Ouvre d’abord une session de chiffrement dans ce salon."); return; }
        let page: typeof view;
        try {
            page = present(guard, lease, "Composer un message chiffré", [
                { type: "text", text: insertComposer
                    ? "Saisis ton texte sur une seule ligne. Tu pourras insérer le résultat chiffré dans un brouillon ou le copier."
                    : "Saisis ton texte sur une seule ligne. Tu pourras copier le résultat chiffré pour l’envoyer." },
                { type: "input", label: "Saisir le texte à chiffrer", maxLength: composeMaxLength, onSubmit(text) {
                    if (!page || view !== page) return;
                    if (!isHere(guard) || currentLease(guard) !== lease) { clearPage(); return; }
                    if (typeof text !== "string" || text.length > composeMaxLength || !text.trim()
                        || /[\0\r\n\u0085\u2028\u2029\uD800-\uDFFF]/u.test(text)) {
                        notify("Saisis une seule ligne de texte ou choisis un fichier texte.");
                        return;
                    }
                    const bytes = encodeSunbirdText(text, maxMessageBytes);
                    if (!bytes) {
                        notify("Le texte dépasse 1 400 octets. Raccourcis-le et réessaie.");
                        return;
                    }
                    try { prepareMessage(guard, lease, bytes); }
                    catch { if (isHere(scope)) notify("Impossible de chiffrer le texte."); }
                    finally { bytes.fill(0); }
                } }
            ], composePageMs);
        } catch { if (isHere(scope)) notify("Impossible d’ouvrir la saisie du message chiffré."); }
    }

    function encrypt(lease: Lease, plaintext: Uint8Array) {
        const selected = Number(settings.encryptedMessageIterations);
        return encryptMessageBytes(lease.crypto, lease.password, plaintext, {
            iterations: isEncryptedMessageIterations(selected) ? selected : defaultEncryptedMessageIterations,
            urlSafe: settings.encryptedMessageUrlSafeBase64 !== false
        });
    }

    function prepareMessage(guard: ChannelGuard, lease: Lease, plaintext: Uint8Array) {
        const encrypted = encrypt(lease, plaintext);
        let page: typeof view;
        const current = () => page !== undefined && view === page && isHere(guard) && currentLease(guard) === lease;
        const buttons: Button[] = [{ label: "Copier le texte chiffré", onPress() {
            if (!current()) return;
            try { copy(encrypted); notify("Message chiffré copié."); }
            catch { notify("Impossible de copier le message chiffré."); }
        } }];
        if (insertComposer) {
            let attempted = false;
            const insert = insertComposer;
            async function insertEncryptedDraft() {
                if (attempted || inserting || !current()) return;
                attempted = inserting = true;
                try {
                    const inserted = await insert({ accountId: guard.account, channelId: guard.channel, text: encrypted });
                    if (!current()) return;
                    if (inserted === true) {
                        clearPage();
                        notify("Texte chiffré inséré. Vérifie le brouillon avant d’envoyer.");
                    } else if (inserted === false) {
                        attempted = false;
                        notify("Le composeur actif n’a pas confirmé l’insertion. Tu peux aussi copier le texte chiffré.");
                    } else {
                        notify("Impossible de confirmer l’insertion. Vérifie le brouillon.");
                    }
                } catch {
                    if (current()) notify("Impossible de confirmer l’insertion. Vérifie le brouillon.");
                } finally { inserting = false; }
            }
            buttons.unshift({ label: "Insérer le texte chiffré dans le brouillon", onPress() { void insertEncryptedDraft(); } });
        }
        page = present(guard, lease, "Message chiffré", [
            { type: "text", text: insertComposer
                ? "Insère le texte chiffré dans un brouillon vide pour que le message soit déchiffrable. Vérifie le brouillon avant d’envoyer."
                : "Copie le texte chiffré pour l’envoyer depuis le composeur Discord." },
            { type: "buttons", buttons }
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

    const removeSend = onSend?.((text, context) => {
        if (!enabled() || settings.encryptedMessageAutoEncrypt !== true || typeof text !== "string" || !text.trim()) return;
        const scope = scopeFrom(getPlace());
        if (!scope || !isHere(scope) || (context?.channelId != null && context.channelId !== scope.channel)
            || (context?.currentUserId != null && context.currentUserId !== scope.account)) return;
        const guard = getGuard(scope);
        const lease = guard && currentLease(guard);
        if (!lease || parseEncryptedMessage(text, settings.encryptedMessageAcceptLegacy !== false)) return;
        const bytes = encodeSunbirdText(text, maxMessageBytes);
        if (!bytes) {
            notify("Message non envoyé : il dépasse 1 400 octets et ne peut pas être chiffré.");
            return false;
        }
        try { return encrypt(lease, bytes); }
        catch {
            notify("Message non envoyé : le chiffrement a échoué.");
            return false;
        } finally { bytes.fill(0); }
    });

    function cancelPicker(scope: Scope) {
        if (picker?.scope.account === scope.account && picker.scope.channel === scope.channel) picker = undefined;
    }

    function closeSession(scope: Scope, report: (message: string) => void) {
        cancelPicker(scope);
        const guard = getGuard(scope);
        if (guard) lock(guard);
        report("Session de chiffrement fermée pour ce salon.");
    }

    async function openSession(scope: Scope, password: Uint8Array | undefined, report: (message: string) => void, instructions: string) {
        if (!password) { report("Choisis un fichier .txt contenant le mot de passe sur une seule ligne."); return; }
        let retained = false;
        try {
            if (!isHere(scope)) return;
            cancelPicker(scope);
            const previous = getGuard(scope);
            if (previous) lock(previous);
            if (guards.length >= maxArmedChannels) {
                report("Ferme le chiffrement dans un autre salon avant d’en ouvrir un de plus.");
                return;
            }
            const pending = { password };
            const channel: ChannelGuard = { ...scope, pending };
            guards.push(channel);
            try {
                const crypto = await prepareCrypto();
                if (channel.pending !== pending || !isHere(channel)) return;
                const probe = crypto.randomBytes(32);
                probe.fill(0);
                if (probe.length !== 32) throw new Error("Aléa natif indisponible.");
                if (channel.pending !== pending || !isHere(channel)) return;
                const lease = { password, crypto, openedAt: Date.now() };
                const expire = () => { if (channel.lease === lease) lock(channel); };
                void wait(sessionMs).then(expire, expire);
                channel.lease = lease;
                channel.pending = undefined;
                retained = true;
                report("Session ouverte pour dix minutes. " + instructions);
            } catch {
                if (channel.pending === pending && isHere(channel)) report("Le chiffrement natif est indisponible.");
            } finally {
                if (channel.pending === pending) lock(channel);
            }
        } finally {
            if (!retained) password.fill(0);
        }
    }

    function encryptFile(scope: Scope, plaintext: Uint8Array | undefined, report: (message: string) => void, expectedLease?: Lease) {
        try {
            if (!isHere(scope)) return;
            if (!plaintext) { report("Choisis un fichier .txt UTF-8 contenant jusqu’à 1 400 octets de texte."); return; }
            const guard = getGuard(scope);
            const lease = guard && currentLease(guard);
            if (expectedLease && lease !== expectedLease) return;
            if (!guard || !lease) { report("Ouvre d’abord une session de chiffrement dans ce salon."); return; }
            try { prepareMessage(guard, lease, plaintext); }
            catch { if (isHere(scope)) report("Impossible de chiffrer le texte."); }
        } finally { plaintext?.fill(0); }
    }

    async function selectFile(operation: FileAction) {
        if (!chooseFile || picker || !enabled()) return;
        const scope = scopeFrom(getPlace());
        if (!scope || !isHere(scope)) { notify("Ouvre le salon à utiliser avant de choisir un fichier."); return; }
        const guard = operation === "chiffrer" ? getGuard(scope) : undefined;
        const lease = guard && currentLease(guard);
        if (operation === "chiffrer" && !lease) { notify("Ouvre d’abord une session de chiffrement dans ce salon."); return; }
        const ticket = picker = { scope };
        const stillSelected = () => picker === ticket && isHere(scope) && (!guard || currentLease(guard) === lease);
        let data: Uint8Array | null = null;
        try {
            data = await chooseFile({ maxBytes: operation === "ouvrir" ? maxLocalPassphraseFileBytes : maxMessageFileBytes });
            if (data === null || !stillSelected()) return;
            if (operation === "ouvrir") {
                const action = compose?.label ?? "Chiffrer un fichier texte pour le salon actif";
                await openSession(scope, takeLocalPassphraseBytes(data), notify, `Utilise « ${action} » dans les paramètres.`);
            } else {
                encryptFile(scope, takeLocalMessageBytes(data), notify, lease);
            }
        } catch {
            if (stillSelected()) notify("Impossible de lire le fichier local.");
        } finally {
            if (data instanceof Uint8Array) data.fill(0);
            if (picker === ticket) picker = undefined;
        }
    }

    const removeCommand = registerCommand?.({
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
            const file = context.options?.fichier;
            const data = operation === "chiffrer" ? takeLocalMessage(file) : takeLocalPassphrase(file);
            const scope = scopeFrom(getPlace());
            // Desktop command contexts can omit the cached account, but must still identify the open channel.
            if (!scope || context.channelId !== scope.channel
                || (context.currentUserId != null && context.currentUserId !== scope.account) || !isHere(scope)) {
                data?.fill(0);
                return;
            }
            const reply = (message: string) => context.reply(message);
            if (operation === "ouvrir") {
                await openSession(scope, data, reply, "Utilise /midnightcord-message-secret chiffrer pour préparer un message à partir d’un fichier texte local.");
            } else if (operation === "chiffrer") {
                encryptFile(scope, data, reply);
            } else {
                data?.fill(0);
                if (operation === "fermer") closeSession(scope, reply);
            }
        }
    });

    host.onAccountSwitch(id => {
        account = id;
        reset();
        refresh();
    });
    host.onUnload(() => {
        active = false;
        reset();
        refresh();
        removeAction?.();
        removeCommand?.();
        removeSend?.();
    });

    return {
        title: "EncryptedMessage",
        description: compose
            ? "Prépare des messages chiffrés depuis la saisie native ou un fichier local. Déchiffre-les depuis le menu d’un message."
            : "Prépare des messages chiffrés depuis un fichier local et les déchiffre depuis le menu d’un message.",
        enabledSetting: "encryptedMessageEnabled",
        refresh,
        ...(compose && { buttons: [compose] })
    };
}
