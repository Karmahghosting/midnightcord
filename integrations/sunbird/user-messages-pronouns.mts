/*
 * Midnightcord port of UserMessagesPronouns by Tyman, TheKodeToad, Ven and Elvyra.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { nonVisibleLogMessageFlags } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";

type Format = "LOWERCASE" | "CAPITALIZED";
type Place = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
type Scope = { accountId: string; channelId: string; guildId: string | null; };
type Context = Place & {
    messageId: string;
    message?: {
        id: string; channel_id: string; guild_id?: string | null; type?: number; flags?: number; webhook_id?: string | null;
        author?: { id?: string; bot?: boolean; system?: boolean; };
        deleted?: boolean; redacted?: boolean; deleted_at?: string | null;
    };
};
type Selection = { scope: Scope; messageId: string; author: string; };
type Profile = { value?: string; notice?: string; expires: number; };
type View = { scope: Scope; profiles: Map<string, Profile>; };
type Lookup = { view: View; selection: Selection; requested: boolean; };
type Remover = (() => void) & { update?(): void; };
type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type ReadResponse = { ok: boolean; status: number; text(): string; };

interface Host {
    settings: { define(schema: {
        userMessagesPronounsEnabled: Switch;
        userMessagesPronounsShowSelf: Switch;
        userMessagesPronounsAutoLookup: Switch;
        userMessagesPronounsFormat: { type: "select"; title: string; default: Format; options: { value: Format; label: string; }[]; onChange(): void; };
    }): {
        readonly userMessagesPronounsEnabled: boolean;
        readonly userMessagesPronounsShowSelf: boolean;
        readonly userMessagesPronounsAutoLookup: boolean;
        readonly userMessagesPronounsFormat: Format;
    }; };
    discord?: { getForForeground?(accountId: string, path: string): Promise<ReadResponse>; };
    ui: {
        supportsMessageAccessoryHeader?: boolean;
        currentPlace?(): Place;
        addMessageAccessory?(options: {
            placement: "header"; shouldHydrate(context: Context): boolean; render(context: Context): { text: string; } | undefined;
        }): Remover;
        addMessageAction?(options: { label: string; visible(context: Context): boolean; onPress(context: Context): void; }): () => void;
        wasNativeMessageDeleted?(accountId: string, messageId: string): boolean;
        toast?(text: string): void;
    };
    sleep?(milliseconds: number): Promise<void>;
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const profileLifetime = 5 * 60_000;
const missingLifetime = 60_000;
const requestWindow = 60_000;
const requestsPerWindow = 8;
const maxProfiles = 48;
const maxResponse = 1_048_576;
const maxPronouns = 40;
const unavailable = "Impossible de lire les pronoms de ce profil.";
const missing = "Ce profil n’affiche aucun pronom.";
const rateLimited = "La lecture des profils Discord est en pause. Réessaie dans un moment.";
const hiddenFlags = nonVisibleLogMessageFlags | (1 << 3) | (1 << 9) | (1 << 17);

function sameScope(first: Scope, second: Scope | undefined) {
    return first.accountId === second?.accountId && first.channelId === second.channelId && first.guildId === second.guildId;
}

function field(value: unknown, key: string): unknown {
    return value !== null && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined;
}

function formatPronouns(value: unknown) {
    if (typeof value !== "string" || value.length > maxPronouns) return;
    const text = value.trim().replace(/[\r\n]+/gu, "");
    if (text && !/[\p{Cc}\p{Bidi_Control}\uD800-\uDFFF\u2028\u2029]/u.test(text)) return text;
}

function profilePronouns(response: ReadResponse, author: string, guild: string | null): { value?: string; } | undefined {
    if (!response.ok || response.status !== 200) return;
    const text = response.text();
    if (typeof text !== "string" || text.length > maxResponse) return;
    const data: unknown = JSON.parse(text);
    const user = field(data, "user");
    if (field(user, "id") !== author || field(user, "bot") === true || field(user, "system") === true) return;
    if (field(data, "private") === true) return {};
    const member = field(data, "guild_member_profile");
    const server = guild !== null && field(member, "guild_id") === guild ? formatPronouns(field(member, "pronouns")) : undefined;
    return { value: server ?? formatPronouns(field(field(data, "user_profile"), "pronouns")) };
}

export function registerUserMessagesPronouns(host: Host, defaults: { enabled?: boolean; showSelf?: boolean; pronounsFormat?: Format; } = {}, now = Date.now) {
    const { ui, discord } = host;
    if (ui.supportsMessageAccessoryHeader !== true || typeof ui.currentPlace !== "function" || typeof ui.addMessageAccessory !== "function"
        || typeof ui.addMessageAction !== "function" || typeof discord?.getForForeground !== "function" || typeof host.sleep !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const get = discord.getForForeground.bind(discord);
    const place = ui.currentPlace.bind(ui);
    const sleep = host.sleep.bind(host);
    let active = true;
    let account: string | null | undefined;
    let view: View | undefined;
    let offered: Selection | undefined;
    let pending: Lookup | undefined;
    let accessory: Remover | undefined;
    let watching = false;
    let cooldown = 0;
    let requests: number[] = [];

    const settings = host.settings.define({
        userMessagesPronounsEnabled: {
            type: "switch", title: "Afficher les pronoms Discord dans l’en-tête des messages", default: defaults.enabled === true, onChange: invalidate
        },
        userMessagesPronounsShowSelf: {
            type: "switch", title: "Afficher mes pronoms sur mes messages", default: defaults.showSelf !== false, onChange: redraw
        },
        userMessagesPronounsAutoLookup: {
            type: "switch", title: "Lire automatiquement les profils Discord des auteurs visibles", default: false, onChange: redraw
        },
        userMessagesPronounsFormat: {
            type: "select", title: "Casse des pronoms dans les messages", default: defaults.pronounsFormat === "CAPITALIZED" ? "CAPITALIZED" : "LOWERCASE",
            options: [{ value: "LOWERCASE", label: "Minuscules" }, { value: "CAPITALIZED", label: "Casse du profil" }], onChange: redraw
        }
    });

    function foreground(): Scope | undefined {
        if (!active || settings.userMessagesPronounsEnabled !== true) return;
        try {
            const { currentUserId, channelId, guildId } = place();
            if (isSnowflake(currentUserId) && isSnowflake(channelId) && (guildId == null || isSnowflake(guildId))
                && (account === undefined || currentUserId === account)) return { accountId: currentUserId, channelId, guildId: guildId ?? null };
        } catch { }
    }

    function selection(context: Context): Selection | undefined {
        const scope = foreground();
        const { message, messageId, currentUserId, channelId, guildId } = context;
        if (!scope || scope.accountId !== currentUserId || scope.channelId !== channelId || (guildId != null && guildId !== scope.guildId)
            || !message || message.id !== messageId || !isSnowflake(messageId) || message.channel_id !== scope.channelId
            || (message.guild_id != null && message.guild_id !== scope.guildId) || (message.type !== 0 && message.type !== 19)
            || message.deleted || message.redacted || message.deleted_at != null || message.webhook_id != null
            || (message.flags !== undefined && (!Number.isInteger(message.flags) || message.flags < 0 || message.flags > 0xffffffff
                || (message.flags & hiddenFlags) !== 0))
            || message.author?.bot === true || message.author?.system === true || !isSnowflake(message.author?.id)
            || (message.author.id === scope.accountId && settings.userMessagesPronounsShowSelf !== true)
            || ui.wasNativeMessageDeleted?.(scope.accountId, messageId)) return;
        return { scope, messageId, author: message.author.id };
    }

    function redraw() { try { accessory?.update?.(); } catch { } }
    function notice(text: string) { try { ui.toast?.(text); } catch { } }

    function invalidate() {
        offered = undefined;
        view = undefined;
        redraw();
    }

    async function watchProfiles() {
        if (watching) return;
        watching = true;
        try {
            while (active && view?.profiles.size) {
                await sleep(5_000);
                if (!active || !view) break;
                if (!sameScope(view.scope, foreground())) { invalidate(); break; }
                let expired = false;
                for (const [author, entry] of view.profiles) {
                    if (entry.expires <= now()) { view.profiles.delete(author); expired = true; }
                }
                if (expired) redraw();
            }
        } catch { if (active) invalidate(); }
        finally { watching = false; }
    }

    function cached(scope: Scope, author: string) {
        const entry = view && sameScope(view.scope, scope) ? view.profiles.get(author) : undefined;
        if (entry && entry.expires > now()) return entry;
    }

    function remember(target: View, author: string, value: string | undefined, feedback?: string) {
        target.profiles.delete(author);
        if (target.profiles.size >= maxProfiles) {
            const oldest = target.profiles.keys().next().value;
            if (oldest) target.profiles.delete(oldest);
        }
        target.profiles.set(author, { value, notice: feedback, expires: now() + (value ? profileLifetime : missingLifetime) });
        void watchProfiles();
    }

    async function read(item: Lookup) {
        const { scope, author } = item.selection;
        const current = () => view === item.view && sameScope(scope, foreground())
            && (item.requested || settings.userMessagesPronounsAutoLookup === true)
            && (author !== scope.accountId || settings.userMessagesPronounsShowSelf === true)
            && !ui.wasNativeMessageDeleted?.(scope.accountId, item.selection.messageId);
        try {
            const query = "?with_mutual_guilds=false" + (scope.guildId ? `&guild_id=${scope.guildId}` : "");
            const response = await get(scope.accountId, `/users/${author}/profile${query}`);
            if (!current()) return;
            if (response.status === 429) cooldown = now() + requestWindow;
            const profile = profilePronouns(response, author, scope.guildId);
            const feedback = profile?.value ? undefined : response.status === 429 ? rateLimited : profile ? missing : unavailable;
            remember(item.view, author, profile?.value, feedback);
            if (item.requested && feedback) notice(feedback);
        } catch {
            if (current()) {
                remember(item.view, author, undefined, unavailable);
                if (item.requested) notice(unavailable);
            }
        } finally {
            if (pending === item) pending = undefined;
            if (active) redraw();
        }
    }

    function request(selected: Selection, requested: boolean) {
        if (!sameScope(selected.scope, foreground())) return;
        if (!view || !sameScope(view.scope, selected.scope)) view = { scope: selected.scope, profiles: new Map() };
        const ready = cached(selected.scope, selected.author);
        if (ready) {
            if (requested && ready.notice) notice(ready.notice);
            return;
        }
        if (pending) {
            if (pending.view === view && pending.selection.author === selected.author) {
                if (requested) { pending.requested = true; pending.selection = selected; }
            }
            else if (requested) notice("Une lecture de profil est déjà en cours.");
            return;
        }
        const time = now();
        requests = requests.filter(previous => time - previous < requestWindow);
        if (time < cooldown || requests.length >= requestsPerWindow) {
            if (requested) notice(rateLimited);
            return;
        }
        requests.push(time);
        void read(pending = { view, selection: selected, requested });
    }

    accessory = ui.addMessageAccessory({
        placement: "header",
        shouldHydrate() {
            const scope = foreground();
            return !!scope && (settings.userMessagesPronounsAutoLookup === true
                || !!view && sameScope(view.scope, scope) && view.profiles.size > 0);
        },
        render(context) {
            const selected = selection(context);
            if (!selected) return;
            const entry = cached(selected.scope, selected.author);
            if (entry?.value) return { text: "• " + (settings.userMessagesPronounsFormat === "CAPITALIZED" ? entry.value : entry.value.toLowerCase()) };
            if (!entry && settings.userMessagesPronounsAutoLookup === true) request(selected, false);
        }
    });
    const removeAction = ui.addMessageAction({
        label: "Afficher les pronoms de cet auteur",
        visible(context) { offered = selection(context); return offered !== undefined; },
        onPress(context) {
            const shown = offered;
            offered = undefined;
            if (!shown) return;
            const selected = selection(context);
            if (!selected || shown.author !== selected.author || shown.messageId !== selected.messageId || !sameScope(shown.scope, selected.scope)) return;
            request(selected, true);
        }
    });
    host.onAccountSwitch(id => { account = isSnowflake(id) ? id : null; invalidate(); });
    host.onUnload(() => {
        active = false;
        view = undefined;
        offered = undefined;
        try { removeAction(); } catch { }
        try { accessory?.(); } catch { }
        accessory = undefined;
    });
    return { title: "UserMessagesPronouns", description: "Affiche les pronoms du profil Discord de l’auteur dans l’en-tête des messages visibles." };
}
