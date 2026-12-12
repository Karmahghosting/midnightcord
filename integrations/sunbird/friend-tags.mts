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
type Input = { type: "input"; label: string; initial?: string; maxLength: number; onSubmit(text: string): void; };
type Section = { type: "text"; text: string; } | { type: "buttons"; buttons: Button[]; } | Input;
type Page = { revoke(): void; };
type Guard = <Args extends unknown[]>(action: (...args: Args) => void) => (...args: Args) => void;
type TagMutation = "creer" | "renommer" | "supprimer";
type Option = { name: string; description: string; type: "text"; maxLength: number; required: true; };
type Setting = { type: "switch"; title: string; default: boolean; onChange(): void; };

interface Host {
    settings: {
        define(schema: { friendTagsEnabled: Setting; friendTagsManage: { type: "button"; title: string; onPress(): void; }; }):
        { readonly friendTagsEnabled: boolean; };
    };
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
        supportsRevocablePageInput?: true;
        copy?(text: string): void;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (accountId?: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Étiquettes de contacts";
const managerLabel = "Gérer les étiquettes de contacts";
const storagePrefix = "midnightcord.friend-tags.v1:";
const unavailable = "Impossible de charger ou d’enregistrer les étiquettes.";
const maxTags = 24;
const maxUsers = 64;
const maxName = 32;
const maxSearch = 128;
const maxIdInput = 1_024;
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

function userIds(value: unknown) {
    if (typeof value !== "string" || value.length > maxIdInput || unsafeDisplay.test(value)) return;
    const ids = value.split(",").map(id => id.trim());
    if (ids.length > maxUsers || !ids.every(isSnowflake)) return;
    return new Set(ids);
}

function sameTag(first: Tag, second: Tag) {
    return first.name === second.name && first.users.length === second.users.length
        && first.users.every((id, index) => id === second.users[index]);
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
    if (typeof ui.currentPlace !== "function" || typeof ui.openRevocablePage !== "function"
        || typeof ui.copy !== "function" || typeof storage?.get !== "function"
        || typeof storage.set !== "function" || typeof host.onAccountSwitch !== "function" || typeof host.onUnload !== "function") return;
    const open = ui.openRevocablePage.bind(ui);
    const copy = ui.copy.bind(ui);
    const records = storage;
    let active = true;
    let observedAccount: string | undefined;
    let menu: Site | undefined;
    let view: object | undefined;
    let page: Page | undefined;
    const settings = host.settings.define({
        friendTagsEnabled: { type: "switch", default: preferences.enabled === true, title: "Activer les étiquettes locales de contacts", onChange: reset },
        friendTagsManage: { type: "button", title: managerLabel, onPress: openManager }
    });

    function current(account: string) {
        if (!active || settings.friendTagsEnabled !== true || (observedAccount && observedAccount !== account)) return false;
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
        const content = sections(action => (...args) => {
            if (opened && page === opened && view === ticket && current(account)) action(...args);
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

    function updateTag(account: string, operation: TagMutation, label: unknown, replacement: unknown,
        report: (text: string) => void, expected?: Tag) {
        if (!current(account)) return;
        const text = name(label);
        if (!text) { report("Utilise 1 à 32 lettres, chiffres, espaces, apostrophes, tirets ou underscores."); return; }
        try {
            const all = tags(account);
            const position = all.findIndex(tag => key(tag.name) === key(text));
            let saved = text;
            if (operation === "creer") {
                if (position !== -1) { report("Cette étiquette existe déjà."); return; }
                if (all.length >= maxTags) { report("Ce compte a déjà 24 étiquettes."); return; }
                all.push({ name: text, users: [] });
            } else {
                const selected = all[position];
                if (!selected || (expected && !sameTag(selected, expected))) {
                    report(expected ? "Cette étiquette a changé. Ouvre-la à nouveau." : "Cette étiquette n’existe pas.");
                    return;
                }
                if (operation === "supprimer") all.splice(position, 1);
                else {
                    const next = name(replacement);
                    if (!next || all.some((tag, index) => index !== position && key(tag.name) === key(next))) {
                        report("Le nouveau nom est invalide ou déjà utilisé.");
                        return;
                    }
                    selected.name = saved = next;
                }
            }
            records.set(storagePrefix + account, all);
            report(operation === "supprimer" ? "Étiquette supprimée." : "Étiquette enregistrée.");
            return saved;
        } catch { if (current(account)) report(unavailable); }
    }

    function search(account: string, value: unknown, report: (text: string) => void, back?: () => void) {
        const wanted = searchKeys(value);
        if (!wanted) return report("Indique un à huit noms d’étiquettes séparés par &.");
        try {
            const users = [...new Set(tags(account).filter(tag => wanted.has(key(tag.name))).flatMap(tag => tag.users))];
            void showUsers(account, users, wanted, 0, back);
        } catch { if (current(account)) report(unavailable); }
    }

    function openManager() {
        if (!active) return;
        const account = resolveSunbirdCommandAccount(ui, {});
        if (!account || !current(account)) {
            if (!settings.friendTagsEnabled) notify("Active les étiquettes de contacts dans les réglages Midnightcord.");
            return;
        }
        showManager(account);
    }

    function showManager(account: string, offset = 0) {
        if (!current(account)) return;
        revoke();
        const ticket = view = {};
        try {
            const list = tags(account);
            const lastOffset = Math.max(0, Math.ceil(list.length / pageSize) - 1) * pageSize;
            const start = Math.min(offset, lastOffset);
            show(ticket, account, guard => [
                ...(!list.length ? [{ type: "text" as const, text: "Aucune étiquette créée." }] : []),
                ...list.slice(start, start + pageSize).map((tag): Section => ({
                    type: "buttons",
                    buttons: [{ label: tag.name + " · " + tag.users.length, onPress: guard(() => showTag(account, tag.name, start)) }]
                })),
                ...pagination(start, list.length, guard, next => showManager(account, next)),
                ...(ui.supportsRevocablePageInput === true ? [
                    { type: "input" as const, label: "Créer une étiquette", maxLength: maxName, onSubmit: guard(text => {
                        const saved = updateTag(account, "creer", text, undefined, notify);
                        if (saved) showTag(account, saved, start);
                    }) },
                    { type: "input" as const, label: "Rechercher des contacts par étiquette", maxLength: maxSearch,
                        onSubmit: guard(text => search(account, text, notify, () => showManager(account, start))) }
                ] : [])
            ]);
        } catch { if (current(account)) notify(unavailable); }
    }

    function showTag(account: string, label: string, offset: number) {
        if (!current(account)) return;
        revoke();
        const ticket = view = {};
        try {
            const tag = tags(account).find(item => item.name === label);
            if (!tag) return showManager(account, offset);
            const back = () => showManager(account, offset);
            show(ticket, account, guard => [
                { type: "text", text: tag.name + " · " + tag.users.length + (tag.users.length === 1 ? " contact" : " contacts") },
                { type: "buttons", buttons: [
                    { label: "Voir les contacts", onPress: guard(() => {
                        void showUsers(account, tag.users, new Set([key(tag.name)]), 0, () => showTag(account, tag.name, offset));
                    }) },
                    { label: "Supprimer cette étiquette", onPress: guard(() => confirmDelete(account, tag, offset)) },
                    { label: "Retour aux étiquettes", onPress: guard(back) }
                ] },
                ...(ui.supportsRevocablePageInput === true ? [
                    { type: "input" as const, label: "Renommer cette étiquette", initial: tag.name, maxLength: maxName, onSubmit: guard(text => {
                        const saved = updateTag(account, "renommer", tag.name, text, notify, tag);
                        if (saved) showTag(account, saved, offset);
                    }) },
                    { type: "input" as const, label: "Ajouter des identifiants séparés par des virgules", maxLength: maxIdInput,
                        onSubmit: guard((text: string) => editUsers(account, tag, text, false, offset)) },
                    { type: "input" as const, label: "Retirer des identifiants séparés par des virgules", maxLength: maxIdInput,
                        onSubmit: guard((text: string) => editUsers(account, tag, text, true, offset)) }
                ] : [])
            ]);
        } catch { if (current(account)) notify(unavailable); }
    }

    function confirmDelete(account: string, tag: Tag, offset: number) {
        if (!current(account)) return;
        revoke();
        const ticket = view = {};
        try {
            show(ticket, account, guard => [
                { type: "text", text: "Supprimer « " + tag.name + " » et ses associations de contacts ?" },
                { type: "buttons", buttons: [
                    { label: "Confirmer la suppression", onPress: guard(() => {
                        updateTag(account, "supprimer", tag.name, undefined, notify, tag);
                        showManager(account, offset);
                    }) },
                    { label: "Annuler", onPress: guard(() => showTag(account, tag.name, offset)) }
                ] }
            ]);
        } catch { if (current(account)) notify(unavailable); }
    }

    function editUsers(account: string, expected: Tag, raw: string, remove: boolean, offset: number) {
        const ids = userIds(raw);
        if (!ids || (!remove && ids.has(account))) return notify("Indique des identifiants Discord de contacts, séparés par des virgules.");
        try {
            const all = tags(account);
            const selected = all.find(tag => tag.name === expected.name);
            if (!selected || !sameTag(selected, expected)) {
                notify("Cette étiquette a changé. Vérifie ses contacts.");
                return showTag(account, expected.name, offset);
            }
            const next = remove ? selected.users.filter(id => !ids.has(id)) : [...new Set([...selected.users, ...ids])];
            if (next.length > maxUsers) return notify("Cette étiquette ne peut pas contenir plus de 64 contacts.");
            if (next.length !== selected.users.length) {
                selected.users = next;
                records.set(storagePrefix + account, all);
                notify("Contacts mis à jour.");
                showTag(account, selected.name, offset);
            }
        } catch { if (current(account)) notify(unavailable); }
    }

    function edit(site: Site, offset = 0) {
        revoke();
        const ticket = view = {};
        try {
            const list = tags(site.account);
            show(ticket, site.account, guard => [
                { type: "text", text: list.length ? "Ajoute ou retire une étiquette à ce contact."
                    : ui.supportsRevocablePageInput === true ? "Aucune étiquette créée." : "Crée une étiquette avec /midnightcord-etiquettes creer." },
                ...(list.length ? [] : [{ type: "buttons" as const, buttons: [
                    { label: managerLabel, onPress: guard(() => showManager(site.account)) }
                ] }]),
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

    async function showUsers(account: string, users: string[], selected: Set<string>, offset = 0, back?: () => void) {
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
                ...pagination(offset, users.length, guard, next => { void showUsers(account, users, selected, next, back); }),
                ...(back ? [{ type: "buttons" as const, buttons: [{ label: "Retour", onPress: guard(back) }] }] : [])
            ]);
        } catch { if (current(account)) notify(unavailable); }
    }

    const option = (field: string, description: string, maxLength = maxName): Option => ({ name: field, description, type: "text", maxLength, required: true });
    const label = option("etiquette", "Nom de l’étiquette");
    if (typeof commands?.register === "function") commands.register({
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
                if (command === "liste") return showNames(account, tags(account));
                if (command === "chercher") return search(account, context.options?.etiquettes, reply);
                if (command === "creer" || command === "renommer" || command === "supprimer") {
                    updateTag(account, command, context.options?.etiquette, context.options?.nouveau, reply);
                }
            } catch { reply(unavailable); }
        }
    });

    const removeAction = typeof ui.addMenuAction === "function" ? ui.addMenuAction({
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
    }) : undefined;
    host.onAccountSwitch(accountId => {
        observedAccount = isSnowflake(accountId) ? accountId : undefined;
        reset();
    });
    host.onUnload(() => { active = false; reset(); removeAction?.(); });
    return {
        title,
        description: "Organise les contacts de ce compte avec des étiquettes locales.",
        buttons: [{ label: managerLabel, onPress: openManager }]
    };
}
