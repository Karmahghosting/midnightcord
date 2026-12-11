/*
 * Midnightcord port of Vencord's FriendTags by Samwich.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { resolveSunbirdCommandAccount } from "./command-account.mts";
import { isSnowflake } from "./portable-settings.mjs";

type Context = { currentUserId: string | null; channelId: string | null; };
type MenuContext = { currentUserId: string | null; target: string; id: string; userId?: string; };
type CommandContext = Context & { subcommand?: string[]; options?: Record<string, unknown>; reply(text: string): string; };
type Site = { account: string; user: string; };
type Tag = { name: string; users: string[]; };
type Button = { label: string; onPress(): void; };
type Section = { type: "text"; text: string; } | { type: "buttons"; buttons: Button[]; };
type Page = { revoke(): void; };
type Guard = (action: () => void) => () => void;
type Option = { name: string; description: string; type: "text"; maxLength: number; required: true; };
type Setting = { type: "switch"; title: string; default: boolean; onChange(): void; };

interface Host {
    settings: { define(schema: { friendTagsEnabled: Setting; }): { readonly friendTagsEnabled: boolean; }; };
    storage?: { get(key: string): unknown; set(key: string, value: unknown): void; };
    stores?: { sql<T>(query: string, ...args: string[]): Promise<T[]>; };
    commands?: { register(command: {
        name: string;
        description: string;
        subcommands: { name: string; description: string; options?: Option[]; }[];
        execute(args: string, context: CommandContext): void;
    }): void; };
    ui: {
        currentPlace?(): Context;
        addMenuAction?(options: { target: "user"; label: string; visible(context: MenuContext): boolean; onPress(context: MenuContext): void; }): () => void;
        openRevocablePage?(options: { title: string; sections: Section[]; }): Page;
        copy?(text: string): void;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: () => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Étiquettes de contacts";
const storagePrefix = "midnightcord.friend-tags.v1:";
const unavailable = "Impossible de charger ou d’enregistrer les étiquettes.";
const maxTags = 24;
const maxUsers = 64;
const maxName = 32;
const maxSearch = 128;
const pageSize = 8;
const namePattern = /^[\p{L}\p{N}][\p{L}\p{M}\p{N} '’_-]*(?![\s\S])/u;
const unsafeDisplay = /[\p{Cc}\p{Bidi_Control}\uD800-\uDFFF\u2028\u2029]/u;

function name(value: unknown) {
    if (typeof value !== "string" || value.length > maxName || unsafeDisplay.test(value)) return;
    const text = value.trim().normalize("NFC");
    if (text.length <= maxName && namePattern.test(text)) return text;
}

function key(text: string) {
    return text.toLowerCase().normalize("NFC");
}

function readTags(value: unknown): Tag[] {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > maxTags) throw new Error();
    const tags: Tag[] = [];
    const keys = new Set<string>();
    for (const row of value) {
        const label = name(row?.name);
        if (!label || label !== row.name || keys.has(key(label)) || !Array.isArray(row.users) || row.users.length > maxUsers) throw new Error();
        const users = [...row.users];
        if (!users.every(isSnowflake) || new Set(users).size !== users.length) throw new Error();
        keys.add(key(label));
        tags.push({ name: label, users });
    }
    return tags;
}

function searchKeys(value: unknown) {
    if (typeof value !== "string" || value.length > maxSearch || unsafeDisplay.test(value)) return;
    const labels = value.trim().replace(/^&/, "").split("&").map(name);
    if (labels.length <= 8 && labels.every(label => label !== undefined)) return new Set(labels.map(key));
}

function userFromMenu(context: MenuContext) {
    const { target, id, userId } = context;
    if (target === "user" && isSnowflake(id) && (userId === undefined || userId === id)) return id;
}

function displayName(value: unknown) {
    return typeof value === "string" && value.length <= 64 && !unsafeDisplay.test(value) ? value.trim() : "";
}

// Select only explicitly tagged users, and only from the same foreground account's cache.
function cachedNamesSql(count: number) {
    const keys = Array.from({ length: count }, (_, index) => "?" + (index + 2)).join(", ");
    return "WITH selected AS (SELECT CASE WHEN json_valid(CAST(v AS TEXT)) THEN CAST(v AS TEXT) END AS doc FROM users"
        + " WHERE k IN (" + keys + ") AND EXISTS (SELECT 1 FROM meta WHERE k = 'me' AND CASE WHEN json_valid(CAST(v AS TEXT))"
        + " THEN json_extract(CAST(v AS TEXT), '$.id') END = ?1))"
        + " SELECT json_extract(doc, '$.id') AS id,"
        + " CASE WHEN json_type(doc, '$.global_name') = 'text' AND LENGTH(json_extract(doc, '$.global_name')) <= 64"
        + " THEN json_extract(doc, '$.global_name') END AS globalName,"
        + " CASE WHEN json_type(doc, '$.username') = 'text' AND LENGTH(json_extract(doc, '$.username')) <= 64"
        + " THEN json_extract(doc, '$.username') END AS username FROM selected LIMIT " + count;
}

export function registerFriendTags(host: Host, preferences: { enabled?: boolean; } = {}) {
    const { ui, storage, commands } = host;
    if (typeof ui.currentPlace !== "function" || typeof ui.addMenuAction !== "function" || typeof ui.openRevocablePage !== "function"
        || typeof ui.copy !== "function" || typeof commands?.register !== "function" || typeof storage?.get !== "function"
        || typeof storage.set !== "function" || typeof host.onAccountSwitch !== "function" || typeof host.onUnload !== "function") return;
    const open = ui.openRevocablePage.bind(ui);
    const copy = ui.copy.bind(ui);
    const records = storage;
    let active = true;
    let menu: Site | undefined;
    let view: object | undefined;
    let page: Page | undefined;
    const settings = host.settings.define({
        friendTagsEnabled: { type: "switch", default: preferences.enabled === true, title: "Activer les étiquettes locales de contacts", onChange: reset }
    });

    function current(account: string) {
        if (!active || settings.friendTagsEnabled !== true) return false;
        try { return ui.currentPlace?.().currentUserId === account; } catch { return false; }
    }

    function revoke() {
        view = undefined;
        const previous = page;
        page = undefined;
        try { previous?.revoke(); } catch { }
    }

    function reset() {
        menu = undefined;
        revoke();
    }

    function show(ticket: object, account: string, sections: (guard: Guard) => Section[]) {
        if (view !== ticket || !current(account)) return;
        let opened: Page | undefined;
        const content = sections(action => () => {
            if (opened && page === opened && view === ticket && current(account)) action();
        });
        opened = open({ title, sections: content });
        if (view === ticket && current(account)) page = opened;
        else opened.revoke();
    }

    function tags(account: string) {
        return readTags(records.get(storagePrefix + account));
    }

    function notify(text: string) {
        try { ui.toast?.(text); } catch { }
    }

    function pagination(offset: number, size: number, guard: Guard, move: (offset: number) => void): Section[] {
        const buttons: Button[] = [];
        if (offset > 0) buttons.push({ label: "Page précédente", onPress: guard(() => move(offset - pageSize)) });
        if (offset + pageSize < size) buttons.push({ label: "Page suivante", onPress: guard(() => move(offset + pageSize)) });
        return buttons.length ? [{ type: "buttons", buttons }] : [];
    }

    function edit(site: Site, offset = 0) {
        revoke();
        const ticket = view = {};
        try {
            const list = tags(site.account);
            show(ticket, site.account, guard => [
                { type: "text", text: list.length ? "Ajoute ou retire une étiquette à ce contact."
                    : "Crée une étiquette avec /midnightcord-etiquettes creer." },
                ...list.slice(offset, offset + pageSize).map((tag): Section => {
                    const included = tag.users.includes(site.user);
                    return { type: "buttons", buttons: [{ label: `${included ? "Retirer de" : "Ajouter à"} ${tag.name}`,
                        onPress: guard(() => changeTag(site, tag.name, included, offset)) }] };
                }),
                ...pagination(offset, list.length, guard, next => edit(site, next))
            ]);
        } catch { if (current(site.account)) notify(unavailable); }
    }

    function changeTag(site: Site, name: string, expected: boolean, offset: number) {
        try {
            const all = tags(site.account);
            const tag = all.find(entry => entry.name === name);
            if (!tag || tag.users.includes(site.user) !== expected) return edit(site, offset);
            if (!expected && tag.users.length >= maxUsers) return notify("Cette étiquette contient déjà 64 contacts.");
            tag.users = expected ? tag.users.filter(user => user !== site.user) : [...tag.users, site.user];
            records.set(storagePrefix + site.account, all);
            edit(site, offset);
        } catch { if (current(site.account)) notify(unavailable); }
    }

    function showNames(account: string, list: Tag[], offset = 0) {
        revoke();
        const ticket = view = {};
        show(ticket, account, guard => [
            { type: "text", text: list.length ? list.slice(offset, offset + pageSize).map(tag => `${tag.name} · ${tag.users.length}`).join("\n")
                : "Aucune étiquette créée." },
            ...pagination(offset, list.length, guard, next => showNames(account, list, next))
        ]);
    }

    async function showUsers(account: string, users: string[], selected: Set<string>, offset = 0) {
        revoke();
        const ticket = view = {};
        const visible = users.slice(offset, offset + pageSize);
        const names = new Map<string, string>();
        try {
            if (visible.length && host.stores) {
                const rows = await host.stores.sql<{ id: unknown; globalName?: unknown; username?: unknown; }>(
                    cachedNamesSql(visible.length), account, ...visible.map(id => id.padStart(20, "0"))
                );
                for (const row of rows.slice(0, pageSize)) {
                    if (isSnowflake(row.id) && visible.includes(row.id)) names.set(row.id, displayName(row.globalName) || displayName(row.username));
                }
            }
        } catch { }
        try {
            show(ticket, account, guard => [
                { type: "text", text: users.length ? `${users.length} contact${users.length === 1 ? "" : "s"}. Choisis un contact pour copier le lien de son profil.`
                    : "Aucun contact pour ces étiquettes." },
                ...visible.map((id): Section => ({ type: "buttons", buttons: [{ label: names.get(id) || id, onPress: guard(() => {
                    try {
                        if (!tags(account).some(tag => selected.has(key(tag.name)) && tag.users.includes(id))) return revoke();
                        copy(`https://discord.com/users/${id}`);
                        notify("Lien du profil copié.");
                    } catch { notify(unavailable); }
                }) }] })),
                ...pagination(offset, users.length, guard, next => { void showUsers(account, users, selected, next); })
            ]);
        } catch { if (current(account)) notify(unavailable); }
    }

    const option = (field: string, description: string, maxLength = maxName): Option => ({ name: field, description, type: "text", maxLength, required: true });
    const label = option("etiquette", "Nom de l’étiquette");
    commands.register({
        name: "midnightcord-etiquettes", description: "Organiser ses contacts avec des étiquettes locales",
        subcommands: [
            { name: "creer", description: "Créer une étiquette", options: [label] },
            { name: "renommer", description: "Renommer une étiquette", options: [label, option("nouveau", "Nouveau nom")] },
            { name: "supprimer", description: "Supprimer une étiquette et ses associations", options: [label] },
            { name: "liste", description: "Afficher ses étiquettes" },
            { name: "chercher", description: "Chercher les contacts d’une ou plusieurs étiquettes", options: [option("etiquettes", "Noms séparés par &", maxSearch)] }
        ],
        execute(_args, context) {
            const account = resolveSunbirdCommandAccount(ui, context);
            if (!account || !current(account)) return;
            revoke();
            const command = context.subcommand?.[0];
            const reply = (text: string) => { if (current(account)) context.reply(text); };
            try {
                const all = tags(account);
                if (command === "liste") return showNames(account, all);
                if (command === "chercher") {
                    const wanted = searchKeys(context.options?.etiquettes);
                    if (!wanted) return reply("Indique un à huit noms d’étiquettes séparés par &.");
                    const users = [...new Set(all.filter(tag => wanted.has(key(tag.name))).flatMap(tag => tag.users))];
                    void showUsers(account, users, wanted);
                    return;
                }
                if (command !== "creer" && command !== "renommer" && command !== "supprimer") return;
                const text = name(context.options?.etiquette);
                if (!text) return reply("Utilise 1 à 32 lettres, chiffres, espaces, apostrophes, tirets ou underscores.");
                const position = all.findIndex(tag => key(tag.name) === key(text));
                if (command === "creer") {
                    if (position !== -1) return reply("Cette étiquette existe déjà.");
                    if (all.length >= maxTags) return reply("Ce compte a déjà 24 étiquettes.");
                    all.push({ name: text, users: [] });
                } else {
                    if (position === -1) return reply("Cette étiquette n’existe pas.");
                    if (command === "supprimer") all.splice(position, 1);
                    else {
                        const next = name(context.options?.nouveau);
                        if (!next || all.some((tag, index) => index !== position && key(tag.name) === key(next)))
                            return reply("Le nouveau nom est invalide ou déjà utilisé.");
                        all[position].name = next;
                    }
                }
                records.set(storagePrefix + account, all);
                reply(command === "supprimer" ? "Étiquette supprimée." : "Étiquette enregistrée.");
            } catch { reply(unavailable); }
        }
    });

    const removeAction = ui.addMenuAction({
        target: "user", label: "Étiquettes de ce contact",
        visible(context) {
            const user = userFromMenu(context);
            const account = context.currentUserId;
            menu = user && isSnowflake(account) && user !== account && current(account) ? { account, user } : undefined;
            return menu !== undefined;
        },
        onPress(context) {
            const site = menu;
            menu = undefined;
            if (site && context.currentUserId === site.account && userFromMenu(context) === site.user && current(site.account)) edit(site);
        }
    });
    host.onAccountSwitch(reset);
    host.onUnload(() => { active = false; reset(); removeAction(); });
    return { title, description: "Associe des étiquettes locales à des contacts et retrouve-les avec /midnightcord-etiquettes." };
}
