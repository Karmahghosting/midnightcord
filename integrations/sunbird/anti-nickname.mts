/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";

type Scope = { accountId: string; guildId: string; };
type Place = { currentUserId?: string | null; guildId?: string | null; };
type MenuContext = { target: string; id: string; guildId?: string | null; currentUserId?: string | null; };
type Response = { ok: boolean; status: number; text(): string; };
type Switch = { type: "switch"; title: string; default: boolean; onChange?(): void; };
type Selection = { scope: Scope; nick: string; writing?: boolean; };

interface Host {
    settings: { define(schema: {
        antiNicknameEnabled: Switch;
        antiNicknameShowToast: Switch;
        antiNicknameConfigureGuild: { type: "button"; title: string; onPress(): void; };
    }): { readonly antiNicknameEnabled: boolean; readonly antiNicknameShowToast: boolean; }; };
    storage?: { get(key: string): unknown; set(key: string, value: unknown): void; };
    discord?: {
        getForForeground?(accountId: string, path: string): Promise<Response>;
        patchForForeground?(accountId: string, path: string, body: { nick: null; }): Promise<Response>;
    };
    gateway?: { guildMemberUpdate?: unknown; };
    on?(signal: unknown, handler: (data: unknown) => void): void;
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
    ui: {
        currentPlace?(): Place;
        addMenuAction?(options: {
            target: "guild"; label: string; visible(context: MenuContext): boolean; onPress(context: MenuContext): void;
        }): () => void;
        showSheet?(options: { title: string; text: string; options: string[]; }): Promise<number>;
        toast?(text: string): void;
    };
}

const title = "AntiNickname";
const configureLabel = "Configurer AntiNickname pour ce serveur";
const maxGuilds = 64;
const maxBody = 128 * 1024;
const interval = 3_000;
const windowMs = 60_000;
const maxReads = 4;

function field(data: unknown, key: string): unknown {
    return data !== null && typeof data === "object" && !Array.isArray(data) && Object.hasOwn(data, key) ? Reflect.get(data, key) : undefined;
}

function sameScope(first: Scope, second: Scope | undefined) {
    return first.accountId === second?.accountId && first.guildId === second.guildId;
}

function storageKey(account: string) { return `anti-nickname:v1:${account}`; }

function readMember(response: Response, scope: Scope): string | null | undefined {
    if (response.ok !== true || response.status !== 200) return;
    const text = response.text();
    if (typeof text !== "string" || text.length > maxBody) return;
    const data: unknown = JSON.parse(text);
    const guild = field(data, "guild_id");
    if (field(field(data, "user"), "id") !== scope.accountId || (guild !== undefined && guild !== scope.guildId)) return;
    const nick = field(data, "nick");
    if (nick === null || (typeof nick === "string" && nick.length <= 128)) return nick;
}

export function registerAntiNickname(host: Host, defaults: { enabled?: boolean; showToast?: boolean; } = {}, now = Date.now) {
    const { ui, discord, storage, gateway } = host;
    if (typeof ui.currentPlace !== "function" || typeof ui.addMenuAction !== "function" || typeof ui.showSheet !== "function"
        || typeof discord?.getForForeground !== "function" || typeof discord.patchForForeground !== "function"
        || typeof storage?.get !== "function" || typeof storage.set !== "function" || gateway?.guildMemberUpdate == null
        || typeof host.on !== "function" || typeof host.onAccountSwitch !== "function" || typeof host.onUnload !== "function") return;

    const get = discord.getForForeground.bind(discord);
    const patch = discord.patchForForeground.bind(discord);
    const place = ui.currentPlace.bind(ui);
    const confirm = ui.showSheet.bind(ui);
    const readStorage = storage.get.bind(storage);
    const writeStorage = storage.set.bind(storage);
    let active = true;
    let account: string | null | undefined;
    let offered: Scope | undefined;
    let dialog: object | undefined;
    let selected: Selection | undefined;
    let busy = false;
    let cooldown = 0;
    let recent: { scope: Scope; time: number; }[] = [];

    const settings = host.settings.define({
        antiNicknameEnabled: {
            type: "switch", title: "Activer AntiNickname", default: defaults.enabled === true, onChange: invalidate
        },
        antiNicknameShowToast: {
            type: "switch", title: "Notifier les réinitialisations de pseudo", default: defaults.showToast !== false
        },
        antiNicknameConfigureGuild: {
            type: "button", title: configureLabel, onPress() {
                const scope = foreground();
                if (scope) void configure(scope);
                else notice("Active AntiNickname et ouvre un serveur pour le configurer.");
            }
        }
    });

    function foreground(): Scope | undefined {
        if (!active || settings.antiNicknameEnabled !== true) return;
        try {
            const { currentUserId, guildId } = place();
            if (isSnowflake(currentUserId) && isSnowflake(guildId) && (account === undefined || account === currentUserId)) {
                return { accountId: currentUserId, guildId };
            }
        } catch { }
    }

    function menuScope(context: MenuContext) {
        const scope = foreground();
        if (scope && context.target === "guild" && context.id === scope.guildId && context.currentUserId === scope.accountId
            && (context.guildId == null || context.guildId === scope.guildId)) return scope;
    }

    function enrollment(owner: string): string[] | undefined {
        try {
            const stored = readStorage(storageKey(owner));
            if (stored === undefined) return [];
            const ids = field(stored, "guilds");
            if (field(stored, "version") === 1 && Array.isArray(ids) && ids.length <= maxGuilds
                && ids.every(isSnowflake) && new Set(ids).size === ids.length) return [...ids];
        } catch { }
    }

    function notice(text: string) { try { ui.toast?.(text); } catch { } }
    function resetNotice(text: string) { if (settings.antiNicknameShowToast === true) notice(text); }

    function invalidate() { offered = undefined; dialog = undefined; selected = undefined; }

    async function configure(scope: Scope) {
        if (dialog || !sameScope(scope, foreground())) return;
        const current = enrollment(scope.accountId);
        if (!current) return notice("Impossible de relire la configuration AntiNickname de ce compte.");
        const enrolled = current.includes(scope.guildId);
        if (!enrolled && current.length >= maxGuilds) return notice("La limite de 64 serveurs configurés est atteinte.");
        const ticket = dialog = {};
        const valid = () => dialog === ticket && sameScope(scope, foreground());
        try {
            const answer = await confirm({
                title,
                text: enrolled ? "Arrêter la réinitialisation de ton pseudo sur ce serveur ?"
                    : "Sur ce serveur, lorsque Discord signale un pseudo non vide pour ton compte, Midnightcord le retire si Discord l’autorise. "
                    + "Cela inclut les pseudos que tu modifies toi-même. Le réglage s’applique uniquement pendant que ce serveur est actif.",
                options: [enrolled ? "Désactiver ici" : "Activer ici", "Annuler"]
            });
            if (answer !== 0 || !valid()) return;
            const latest = enrollment(scope.accountId);
            if (!latest || latest.includes(scope.guildId) !== enrolled || (!enrolled && latest.length >= maxGuilds)) {
                return notice("La configuration AntiNickname a changé. Rouvre ce menu pour vérifier son état.");
            }
            const guilds = enrolled ? latest.filter(id => id !== scope.guildId) : [...latest, scope.guildId];
            if (!valid()) return;
            writeStorage(storageKey(scope.accountId), { version: 1, guilds });
            if (selected && sameScope(selected.scope, scope)) selected = undefined;
            notice(enrolled ? "AntiNickname désactivé sur ce serveur." : "AntiNickname activé sur ce serveur.");
        } catch { if (valid()) notice("Impossible d’enregistrer la configuration AntiNickname."); }
        finally { if (dialog === ticket) dialog = undefined; }
    }

    function authorized(selection: Selection) {
        return selected === selection && sameScope(selection.scope, foreground())
            && enrollment(selection.scope.accountId)?.includes(selection.scope.guildId) === true;
    }

    async function apply(selection: Selection) {
        if (busy) return;
        if (!authorized(selection)) {
            if (selected === selection) selected = undefined;
            return;
        }
        const time = now();
        recent = recent.filter(entry => time - entry.time < windowMs);
        const { scope } = selection;
        if (time < cooldown || recent.length >= maxReads || recent.some(entry => sameScope(scope, entry.scope) && time - entry.time < interval)) {
            if (selected === selection) selected = undefined;
            return;
        }
        recent.push({ scope, time });
        busy = true;
        try {
            const target = `/guilds/${scope.guildId}/members/`;
            const member = await get(scope.accountId, target + scope.accountId);
            if (member.status === 429) cooldown = now() + windowMs;
            if (!authorized(selection) || readMember(member, scope) !== selection.nick) return;
            selection.writing = true;
            const answer = await patch(scope.accountId, target + "@me", { nick: null });
            if (answer.status === 429) cooldown = now() + windowMs;
            if (!authorized(selection)) return;
            const nick = readMember(answer, scope);
            if (nick === null || nick === "") resetNotice("Pseudo de serveur réinitialisé.");
            else if (answer.status === 403) resetNotice("Discord ne t’autorise pas à modifier ton pseudo sur ce serveur.");
            else resetNotice("Discord n’a pas confirmé la réinitialisation du pseudo.");
        } catch { if (authorized(selection)) resetNotice("Impossible de vérifier la réinitialisation du pseudo de serveur."); }
        finally {
            busy = false;
            if (selected === selection) selected = undefined;
            if (selected) void apply(selected);
        }
    }

    function memberUpdated(data: unknown) {
        const scope = foreground();
        if (!scope || field(data, "guild_id") !== scope.guildId || field(field(data, "user"), "id") !== scope.accountId
            || enrollment(scope.accountId)?.includes(scope.guildId) !== true) return;
        const nick = field(data, "nick");
        if (nick === null || nick === "") {
            if (selected && sameScope(selected.scope, scope) && !selected.writing) selected = undefined;
            return;
        }
        if (typeof nick !== "string" || nick.length > 128 || (selected?.nick === nick && sameScope(selected.scope, scope))) return;
        selected = { scope, nick };
        if (!busy) void apply(selected);
    }

    const removeAction = ui.addMenuAction({
        target: "guild", label: configureLabel,
        visible(context) { offered = menuScope(context); return offered !== undefined; },
        onPress(context) {
            const shown = offered;
            offered = undefined;
            if (shown && sameScope(shown, menuScope(context))) void configure(shown);
        }
    });
    host.on(gateway.guildMemberUpdate, memberUpdated);
    host.onAccountSwitch(id => { account = isSnowflake(id) ? id : null; invalidate(); });
    host.onUnload(() => { active = false; invalidate(); try { removeAction(); } catch { } });
    return { title, description: "Réinitialise ton pseudo lorsque Discord le signale dans un serveur actif que tu as configuré." };
}
