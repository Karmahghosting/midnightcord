/*
 * Midnightcord port of the SecureBookmarks message menu and vault.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { resolveSunbirdCommandAccount } from "./command-account.mts";
import { maxLocalPassphraseFileBytes, takeLocalPassphrase, takeLocalPassphraseBytes } from "./local-passphrase.mts";
import { isSnowflake } from "./portable-settings.mjs";
import type { createSecureBookmarksStore } from "./secure-bookmarks-store.mjs";

type Store = ReturnType<typeof createSecureBookmarksStore>;
type Session = Awaited<ReturnType<Store["unlock"]>>;
type Payload = Parameters<Session["add"]>[0];
type Bookmark = ReturnType<Session["list"]>[number];

interface AccountContext { currentUserId: string | null; }
interface MessageContext extends AccountContext {
    messageId: string;
    channelId: string | null;
    message?: {
        id: string;
        channel_id: string;
        guild_id?: string | null;
        channel_type?: number;
        flags?: number;
        timestamp?: string;
        author?: { id?: string; global_name?: string | null; username?: string; };
        content?: string;
        attachments?: { filename?: string; flags?: number; }[];
        embeds?: unknown[];
    };
}
interface CommandContext extends AccountContext {
    channelId?: string | null;
    subcommand?: string[];
    options?: { fichier?: unknown; };
    reply(text: string): string;
}
type Button = { label: string; onPress(): void; danger?: boolean; };
type Section = { type: "text"; text: string; title?: string; } | { type: "buttons"; buttons: Button[]; };
type PageOptions = { title: string; sections: Section[]; };
type Page = { close(): void; };
type RevocablePage = Page & { revoke(): void; };
interface Host {
    currentAccount(): string | null | undefined | Promise<string | null | undefined>;
    sleep?(milliseconds: number): Promise<void>;
    settings: {
        define(schema: {
            secureBookmarksEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
            secureBookmarksManage?: { type: "button"; title: string; onPress(): void; };
        }): { readonly secureBookmarksEnabled: boolean; };
    };
    commands: {
        register(command: {
            name: string;
            description: string;
            subcommands: { name: string; description: string; options: { name: string; description: string; type: "attachment"; required: true; }[]; }[];
            execute(args: string, context: CommandContext): Promise<void>;
        }): void;
    };
    ui: {
        currentPlace?(): { channelId: string | null; currentUserId: string | null; };
        chooseLocalFile?(options: { maxBytes: number; }): Promise<Uint8Array | null>;
        addMessageAction(options: {
            label: string; visible(context: MessageContext): boolean; onPress(context: MessageContext): void;
        }): (() => void) | undefined;
        choose(options: { title: string; options: string[]; }): Promise<number>;
        showSheet(options: { title: string; text: string; options: string[]; }): Promise<number>;
        openPage(options: PageOptions): Page;
        openRevocablePage?(options: PageOptions): RevocablePage;
        copy?(text: string): void;
        openUrl?(url: string): void;
        toast?(message: string): void;
    };
    onAccountSwitch(handler: (accountId: string) => void): void;
    onUnload(handler: () => void): void;
}

const title = "Favoris chiffrés";
const commandName = "midnightcord-favoris";
const pageSize = 6;
const ephemeral = 1 << 6;
const locked = "Ouvre ton coffre avec /midnightcord-favoris ouvrir, ou crée-le avec /midnightcord-favoris creer. Sélectionne un fichier texte local contenant uniquement le mot de passe.";
const invalidPassphrase = "Choisis un fichier texte contenant le mot de passe sur une seule ligne.";
const durations = [
    { value: "forever", label: "Sans expiration" }, { value: "30m", label: "30 minutes" },
    { value: "1h", label: "1 heure" }, { value: "2h", label: "2 heures" },
    { value: "1d", label: "1 jour" }, { value: "1w", label: "1 semaine" }
] as const;

function boundedText(value: unknown, limit: number) {
    return typeof value === "string" ? value.slice(0, limit).replace(/[\uD800-\uDFFF\p{Bidi_Control}]/gu, "").replaceAll("\0", "") : "";
}

function selectedMessage({ message, messageId, channelId }: MessageContext): Payload | undefined {
    if (!isSnowflake(messageId) || !isSnowflake(channelId) || message?.id !== messageId
        || message.channel_id !== channelId || !isSnowflake(message.author?.id)
        || (typeof message.flags === "number" && (message.flags & ephemeral) !== 0)) return;
    const guildId = isSnowflake(message.guild_id) ? message.guild_id
        : message.guild_id == null && (message.channel_type === 1 || message.channel_type === 3) ? null : undefined;
    const timestamp = typeof message.timestamp === "string" ? Date.parse(message.timestamp) : Number.NaN;
    return {
        messageId, channelId, ...(guildId !== undefined && { guildId }), authorId: message.author.id,
        authorName: boundedText(message.author.global_name ?? message.author.username, 128).trim() || "Auteur Discord",
        content: boundedText(message.content, 8192),
        attachmentNames: Array.isArray(message.attachments) ? message.attachments.slice(0, 10)
            .filter(attachment => typeof attachment?.filename === "string")
            .map(attachment => boundedText(attachment.filename, 256).replace(/[\r\n]/g, " ").trim()).filter(Boolean) : [],
        embedCount: Array.isArray(message.embeds) ? Math.min(message.embeds.length, 10) : 0,
        ...(Number.isSafeInteger(timestamp) && timestamp > 0 && { messageTimestamp: timestamp })
    };
}

function vaultError(error: unknown) {
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    switch (code) {
        case "exists": return "Un coffre existe déjà pour ce compte. Ouvre le coffre existant.";
        case "missing": return "Ce compte n’a pas encore de coffre. Crée un coffre pour continuer.";
        case "password": return "Mot de passe incorrect ou coffre illisible.";
        case "capacity": return "Ce coffre a atteint sa limite de favoris.";
        case "changed": return "Le coffre a changé. Verrouille-le puis rouvre-le pour actualiser la liste.";
        default: return "Impossible d’accéder aux favoris chiffrés.";
    }
}

interface Lease { account: string; native?: true; password?: Uint8Array; session?: Session; }

export function registerSecureBookmarks(host: Host, prepareStore: () => Store | Promise<Store>, defaults: { enabled?: boolean; } = {}) {
    const { ui } = host;
    if (typeof host.currentAccount !== "function" || typeof host.commands?.register !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function"
        || typeof ui.addMessageAction !== "function" || typeof ui.choose !== "function"
        || typeof ui.openPage !== "function" || typeof ui.showSheet !== "function") return;
    const openRevocablePage = typeof ui.openRevocablePage === "function" ? ui.openRevocablePage.bind(ui) : undefined;
    const chooseFile = typeof ui.chooseLocalFile === "function" && typeof ui.currentPlace === "function"
        ? ui.chooseLocalFile.bind(ui) : undefined;
    const sleep = typeof host.sleep === "function" ? host.sleep.bind(host) : undefined;
    let active = true;
    let account: string | undefined;
    let lease: Lease | undefined;
    let dialog: object | undefined;
    let page: Page | undefined;
    let privatePage: RevocablePage | undefined;
    let view = 0;
    const rowIds = new Map<number, string>();
    const settings = host.settings.define({
        secureBookmarksEnabled: {
            type: "switch", title: "Activer les favoris chiffrés locaux", default: defaults.enabled === true,
            onChange: lock
        },
        ...(chooseFile && {
            secureBookmarksManage: { type: "button" as const, title: "Gérer le coffre des favoris chiffrés", onPress: openBookmarks }
        })
    });

    function enabled() { return active && settings.secureBookmarksEnabled === true; }
    function current(expected: Lease) {
        return enabled() && lease === expected && (account === undefined || account === expected.account)
            && (!expected.native || resolveSunbirdCommandAccount(ui, { currentUserId: expected.account }) === expected.account);
    }
    async function checkAccount(expected: Lease) {
        if (!current(expected)) return false;
        const owner = await host.currentAccount();
        return current(expected) && owner === expected.account;
    }
    function notify(text: string) {
        try { ui.toast?.(text); } catch { }
    }
    function closePage() {
        view++;
        rowIds.clear();
        const preview = privatePage;
        const previous = page;
        privatePage = undefined;
        page = undefined;
        try { preview?.revoke(); } catch { }
        try { previous?.close(); } catch { }
    }
    function lock() {
        const previous = lease;
        lease = undefined;
        dialog = undefined;
        closePage();
        previous?.password?.fill(0);
        previous?.session?.close();
    }
    async function ask(valid: () => boolean, open: () => Promise<number>) {
        if (!valid() || dialog) return -1;
        const pending = dialog = {};
        try {
            const choice = await open();
            return dialog === pending && valid() ? choice : -1;
        } catch {
            if (dialog === pending && valid()) notify("Impossible d’afficher les favoris.");
            return -1;
        } finally { if (dialog === pending) dialog = undefined; }
    }
    async function guarded(expected: Lease, task: () => void | Promise<void>) {
        try {
            if (await checkAccount(expected) && current(expected)) await task();
        } catch (error) {
            if (current(expected)) notify(vaultError(error));
        }
    }

    function messageLink(item: Bookmark) {
        if (typeof item.link !== "string" || !isSnowflake(item.channelId) || !isSnowflake(item.messageId)
            || (item.guildId !== null && !isSnowflake(item.guildId))) return;
        const canonical = `https://discord.com/channels/${item.guildId ?? "@me"}/${item.channelId}/${item.messageId}`;
        if (item.link === canonical) return canonical;
    }

    function bookmarkText(item: Bookmark) {
        return item.content || item.attachmentNames.join("\n") || (item.embedCount ? `${item.embedCount} aperçu(s) intégré(s)` : "Message sans texte");
    }

    function pageLease(expectedView: number) {
        const expected = lease;
        if (expected?.session && view === expectedView && current(expected) && !dialog) return expected;
    }

    function withRow(expectedView: number, position: number, index: number, run: (item: Bookmark, expected: Lease) => void) {
        const expected = pageLease(expectedView);
        if (!expected) return;
        void guarded(expected, () => {
            if (pageLease(expectedView) !== expected) return;
            const id = rowIds.get(position);
            const item = expected.session?.list().find(bookmark => bookmark.id === id);
            if (item) run(item, expected);
            else manager(expected, index);
        });
    }

    async function revokeExpired(preview: RevocablePage, deadline: number) {
        if (!sleep) return;
        try {
            while (privatePage === preview) {
                const remaining = deadline - Date.now();
                if (remaining <= 0) break;
                await sleep(Math.min(remaining, 3_600_000));
            }
        } finally {
            if (privatePage === preview) closePage();
        }
    }

    function showPreview(item: Bookmark, expected: Lease, index: number) {
        if (!openRevocablePage || (item.expiresAt !== null && !sleep)) return;
        closePage();
        const opened = view;
        if (pageLease(opened) !== expected) return;
        const sections: Section[] = [{ type: "text", title: item.authorName, text: bookmarkText(item) }];
        if (item.content && item.attachmentNames.length) {
            sections.push({ type: "text", title: "Pièces jointes", text: item.attachmentNames.join("\n") });
        }
        sections.push({ type: "buttons", buttons: [
            { label: "Retour aux favoris", onPress() {
                if (!privatePage || pageLease(opened) !== expected) return;
                void guarded(expected, () => { if (pageLease(opened) === expected) manager(expected, index); });
            } },
            { label: "Verrouiller", onPress() { if (privatePage && pageLease(opened) === expected) lock(); } }
        ] });
        const preview = openRevocablePage({ title: "Favori chiffré", sections });
        if (pageLease(opened) !== expected) {
            preview.revoke();
            return;
        }
        privatePage = preview;
        if (item.expiresAt !== null) void revokeExpired(preview, item.expiresAt).catch(() => undefined);
    }

    function removeFromPage(expectedView: number, index: number, position?: number) {
        const expected = pageLease(expectedView);
        if (!expected?.session) return;
        const { session } = expected;
        void guarded(expected, async () => {
            if (pageLease(expectedView) !== expected) return;
            const id = position === undefined ? undefined : rowIds.get(position);
            if (position !== undefined && (!id || !session.list().some(item => item.id === id))) {
                manager(expected, index);
                return;
            }
            closePage();
            const confirming = view;
            const canConfirm = () => current(expected) && view === confirming;
            const choice = await ask(canConfirm, () => ui.showSheet({
                title: id ? "Supprimer ce favori" : "Effacer tous les favoris",
                text: id ? "Ce favori sera retiré du coffre local." : "Tous les favoris de ce compte seront retirés du coffre local.",
                options: [id ? "Supprimer" : "Tout effacer", "Annuler"]
            }));
            if (!canConfirm()) return;
            await guarded(expected, () => {
                if (!canConfirm()) return;
                if (choice === 0) {
                    if (id) session.remove(id);
                    else session.clear();
                }
                manager(expected, index);
            });
        });
    }

    function rowButtons(opened: number, position: number, index: number, hasLink: boolean, canPreview: boolean): Button[] {
        const buttons: Button[] = [];
        if (canPreview) buttons.push({ label: "Voir le favori", onPress() {
            withRow(opened, position, index, (item, expected) => showPreview(item, expected, index));
        } });
        if (typeof ui.copy === "function") {
            buttons.push({ label: "Copier le texte", onPress() { withRow(opened, position, index, item => ui.copy?.(bookmarkText(item))); } });
            if (hasLink) buttons.push({ label: "Copier le lien", onPress() {
                withRow(opened, position, index, item => {
                    const link = messageLink(item);
                    if (link) ui.copy?.(link);
                });
            } });
        }
        if (hasLink && typeof ui.openUrl === "function") buttons.push({ label: "Ouvrir le message", onPress() {
            withRow(opened, position, index, item => {
                const link = messageLink(item);
                if (link) ui.openUrl?.(link);
            });
        } });
        buttons.push({ label: "Supprimer", danger: true, onPress() { removeFromPage(opened, index, position); } });
        return buttons;
    }

    function pageButtons(opened: number, index: number, count: number): Button[] {
        function navigate(next: number) {
            const expected = pageLease(opened);
            if (expected) void guarded(expected, () => { if (pageLease(opened) === expected) manager(expected, next); });
        }
        const buttons: Button[] = [{ label: "Verrouiller", onPress() { if (pageLease(opened)) lock(); } }];
        if (index > 0) buttons.push({ label: "Page précédente", onPress() { navigate(index - 1); } });
        if ((index + 1) * pageSize < count) buttons.push({ label: "Page suivante", onPress() { navigate(index + 1); } });
        if (count) buttons.push({ label: "Tout effacer", danger: true, onPress() { removeFromPage(opened, index); } });
        return buttons;
    }

    function manager(expected: Lease, requestedPage: number) {
        const { session } = expected;
        if (!session || !current(expected) || dialog) return;
        const records = session.list();
        const index = Math.min(requestedPage, Math.max(0, Math.ceil(records.length / pageSize) - 1));
        const sections: Section[] = [];
        closePage();
        const opened = view;
        const offset = index * pageSize;
        // A stock native modal can restore a suspended page. Keep the whole
        // page free of message text, names and identifiers.
        records.slice(offset, offset + pageSize).forEach((item, row) => {
            const position = offset + row + 1;
            const expiry = item.expiresAt === null ? "Sans expiration" : "Expire le " + new Date(item.expiresAt).toLocaleString("fr-FR");
            const canPreview = openRevocablePage !== undefined && (item.expiresAt === null || sleep !== undefined);
            rowIds.set(position, item.id);
            sections.push({ type: "text", title: `Favori ${position}`, text: expiry });
            sections.push({ type: "buttons", buttons: rowButtons(opened, position, index, messageLink(item) !== undefined, canPreview) });
        });
        if (!records.length) sections.push({ type: "text", text: "Aucun favori enregistré." });
        sections.push({ type: "buttons", buttons: pageButtons(opened, index, records.length) });
        page = ui.openPage({ title, sections });
    }

    function eligible(context: MessageContext) {
        if (enabled() && isSnowflake(context.currentUserId) && (account === undefined || account === context.currentUserId)) return selectedMessage(context);
    }

    const removeAction = ui.addMessageAction({
        label: "Enregistrer dans les favoris chiffrés",
        visible: context => eligible(context) !== undefined,
        onPress(context) {
            const source = eligible(context);
            if (!source) return;
            const expected = lease;
            if (!expected?.session || expected.account !== context.currentUserId) {
                return notify(chooseFile ? "Ouvre le coffre des favoris chiffrés dans les réglages Midnightcord." : locked);
            }
            void guarded(expected, async () => {
                if (dialog) return;
                closePage();
                const choosing = view;
                const sameView = () => current(expected) && view === choosing;
                const index = await ask(sameView, () => ui.choose({ title: "Durée du favori", options: durations.map(({ label }) => label) }));
                const duration = durations[index];
                if (!duration || !await checkAccount(expected) || !sameView()) return;
                expected.session?.add(source, duration.value);
                notify("Favori enregistré.");
            });
        }
    });

    async function unlock(expected: Lease, password: Uint8Array, mode: "create" | "open") {
        expected.password = password;
        let opened: Session | undefined;
        try {
            if (!await checkAccount(expected)) return false;
            const store = await prepareStore();
            if (!await checkAccount(expected)) return false;
            opened = await store.unlock(expected.account, password, () => current(expected), mode, () => checkAccount(expected));
            if (!await checkAccount(expected)) return false;
            expected.session = opened;
            opened = undefined;
            return true;
        } finally {
            password.fill(0);
            delete expected.password;
            opened?.close();
        }
    }

    async function chooseVaultFile(choose: NonNullable<typeof chooseFile>) {
        const owner = resolveSunbirdCommandAccount(ui, { currentUserId: null });
        if (!owner || (account !== undefined && owner !== account)) return notify("Compte Discord actif indisponible.");
        const expected: Lease = lease = { account: owner, native: true };
        try {
            if (!await checkAccount(expected)) return;
            const choice = await ask(() => current(expected), () => ui.showSheet({
                title, text: "Sélectionne un fichier texte local contenant uniquement le mot de passe du coffre.",
                options: ["Ouvrir mon coffre", "Créer un coffre", "Fermer"]
            }));
            if ((choice !== 0 && choice !== 1) || !await checkAccount(expected)) return;
            const data = await choose({ maxBytes: maxLocalPassphraseFileBytes });
            if (!current(expected)) {
                if (data instanceof Uint8Array) data.fill(0);
                return;
            }
            if (data === null) return;
            const password = takeLocalPassphraseBytes(data);
            if (!password) return notify(invalidPassphrase);
            if (await unlock(expected, password, choice === 1 ? "create" : "open") && current(expected)) manager(expected, 0);
        } catch (error) {
            if (current(expected)) notify(vaultError(error));
        } finally {
            if (lease === expected && (!current(expected) || !expected.session)) lock();
        }
    }

    function openBookmarks() {
        if (!enabled()) return notify("Active les favoris chiffrés dans les réglages Midnightcord.");
        const expected = lease;
        if (expected?.session) { void guarded(expected, () => manager(expected, 0)); return; }
        if (expected || dialog) return;
        if (chooseFile) void chooseVaultFile(chooseFile);
        else void ask(enabled, () => ui.showSheet({ title, text: locked, options: ["Fermer"] }));
    }

    const passwordOption = { name: "fichier", description: "Fichier texte local contenant le mot de passe", type: "attachment", required: true } as const;
    host.commands.register({
        name: commandName, description: "Créer ou ouvrir le coffre de favoris chiffrés",
        subcommands: [
            { name: "creer", description: "Créer le coffre de ce compte", options: [passwordOption] },
            { name: "ouvrir", description: "Déverrouiller le coffre de ce compte", options: [passwordOption] }
        ],
        async execute(_args, context) {
            const password = takeLocalPassphrase(context.options?.fichier);
            let expected: Lease | undefined;
            try {
                let owner = context.currentUserId;
                if (owner == null && isSnowflake(context.channelId)) {
                    const place = ui.currentPlace?.();
                    if (place?.channelId === context.channelId) owner = place.currentUserId;
                }
                if (!enabled() || !isSnowflake(owner) || (account !== undefined && account !== owner)) return;
                const [operation] = context.subcommand ?? [];
                if (context.subcommand?.length !== 1 || (operation !== "creer" && operation !== "ouvrir")) return;
                if (!password) { context.reply(invalidPassphrase); return; }
                lock();
                expected = lease = { account: owner };
                if (await unlock(expected, password, operation === "creer" ? "create" : "open") && current(expected)) {
                    context.reply("Coffre ouvert. Retrouve tes favoris dans Backpack.");
                }
            } catch (error) {
                if (expected && current(expected)) context.reply(vaultError(error));
            } finally {
                password?.fill(0);
                if (expected && lease === expected && !expected.session) lock();
            }
        }
    });
    host.onAccountSwitch(id => { account = id; lock(); });
    host.onUnload(() => { active = false; lock(); removeAction?.(); });

    return {
        title,
        description: "Enregistre des messages dans un coffre chiffré sur cet appareil.",
        buttons: [{ label: "Mes favoris chiffrés", onPress: openBookmarks }]
    };
}
