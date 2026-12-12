/*
 * Midnightcord port of ServerSearch by camila314.
 * Copyright (c) 2023 Vendicated, camila314 and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";

type Button = { label: string; onPress(): void; };
type Section =
    | { type: "text"; text: string; }
    | { type: "buttons"; buttons: Button[]; }
    | { type: "input"; label: string; maxLength: number; initial: string; onSubmit(text: string): void; };
type Page = { revoke(): void; };
type Guild = { id: string; name: string; searchName: string; };
type CacheRow = { account?: unknown; id?: unknown; name?: unknown; };
type View = { account: string; query: string; guilds: Guild[]; };

interface Host {
    settings: { define(schema: {
        serverSearchEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
        serverSearchOpen: { type: "button"; title: string; onPress(): void; };
    }): { readonly serverSearchEnabled: boolean; }; };
    stores?: { sql<T>(query: string, ...args: string[]): Promise<T[]>; };
    ui: {
        supportsRevocablePageInput?: boolean;
        supportsRevocablePageOnClose?: boolean;
        currentPlace?(): { currentUserId?: string | null; };
        addServerListButton?(options: Button): () => void;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        openUrl?(url: string): void;
        toast?(message: string): void;
    };
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Rechercher un serveur";
const unavailable = "Impossible de lire les serveurs dans le cache du compte actif.";
const maxGuilds = 500;
const maxQuery = 100;
const pageSize = 9;
const unsafeText = /[\p{Cc}\p{Bidi_Control}\uD800-\uDFFF\u2028\u2029]/u;

function guildQuery(exact: boolean) {
    // Both current zero-padded keys and older raw keys exist in the SQLite cache.
    // The owner row distinguishes an empty cache from one attached to another account.
    return `
WITH owner AS (
    SELECT CAST(json_extract(CASE WHEN json_valid(CAST(v AS TEXT)) THEN CAST(v AS TEXT) END, '$.id') AS TEXT) AS account
    FROM meta WHERE k = 'me' AND account = ?1
), documents AS (
    SELECT k, CASE WHEN json_valid(CAST(v AS TEXT)) THEN CAST(v AS TEXT) END AS doc
    FROM guilds WHERE EXISTS (SELECT 1 FROM owner)
        ${exact ? "AND k IN (?2, ?3)" : ""}
        AND LENGTH(k) BETWEEN 17 AND 20 AND k NOT GLOB '*[^0-9]*'
), canonical AS (
    SELECT LTRIM(k, '0') AS id, doc,
        ROW_NUMBER() OVER (PARTITION BY LTRIM(k, '0') ORDER BY LENGTH(k) DESC) AS priority
    FROM documents
), fields AS (
    SELECT id,
        COALESCE(json_extract(doc, '$.properties.name'), json_extract(doc, '$.name')) AS name,
        COALESCE(json_extract(doc, '$.properties.id'), json_extract(doc, '$.id')) AS stored_id
    FROM canonical
    WHERE priority = 1 AND COALESCE(json_type(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(json_type(doc, '$.deleted_at'), 'null') = 'null'
), limited AS (
    SELECT id, name
    FROM fields
    WHERE LENGTH(id) BETWEEN 17 AND 20 AND (LENGTH(id) < 20 OR id <= '18446744073709551615')
        AND (stored_id IS NULL OR CAST(stored_id AS TEXT) = id)
        AND typeof(name) = 'text' AND LENGTH(name) BETWEEN 1 AND 100
    ORDER BY id LIMIT ${exact ? 1 : maxGuilds + 1}
)
SELECT account, NULL AS id, NULL AS name FROM owner
UNION ALL
SELECT NULL, id, name FROM limited`;
}

const listGuildsSql = guildQuery(false);
const selectedGuildSql = guildQuery(true);

function searchable(text: string) {
    return text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
}

function parseGuilds(rows: CacheRow[], account: string) {
    if (!Array.isArray(rows) || rows.length < 1 || rows[0]?.account !== account
        || rows[0].id !== null || rows[0].name !== null || rows.length > maxGuilds + 1) return;
    const guilds: Guild[] = [];
    for (const row of rows.slice(1)) {
        if (!isSnowflake(row?.id) || typeof row.name !== "string" || row.name.length > 200 || unsafeText.test(row.name)) continue;
        const name = row.name.trim();
        if (name) guilds.push({ id: row.id, name, searchName: searchable(name) });
    }
    return guilds.sort((a, b) => a.searchName < b.searchName ? -1 : a.searchName > b.searchName ? 1 : a.id.localeCompare(b.id));
}

export function registerServerSearch(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { ui, stores } = host;
    if (ui.supportsRevocablePageInput !== true || ui.supportsRevocablePageOnClose !== true
        || typeof ui.currentPlace !== "function" || typeof ui.addServerListButton !== "function"
        || typeof ui.openRevocablePage !== "function" || typeof ui.openUrl !== "function"
        || typeof stores?.sql !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const getPlace = ui.currentPlace.bind(ui);
    const addButton = ui.addServerListButton.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const openUrl = ui.openUrl.bind(ui);
    const sql = stores.sql.bind(stores);
    let active = true;
    let notedAccount: string | null | undefined;
    let view: View | undefined;
    let page: Page | undefined;
    let removeButton: (() => void) | undefined;
    const settings = host.settings.define({
        serverSearchEnabled: { type: "switch", title: "Recherche rapide dans les serveurs", default: defaults.enabled === true, onChange: refresh },
        serverSearchOpen: { type: "button", title, onPress: browse }
    });

    function foreground() {
        if (!active || settings.serverSearchEnabled !== true) return;
        try {
            const id = getPlace()?.currentUserId;
            if (isSnowflake(id) && (notedAccount === undefined || id === notedAccount)) return id;
        } catch { }
    }

    function notice(text: string) { try { ui.toast?.(text); } catch { } }

    function closePage() {
        const previous = page;
        page = undefined;
        try { previous?.revoke(); } catch { }
    }

    function invalidate() {
        view = undefined;
        closePage();
    }

    function refresh() {
        if (active && settings.serverSearchEnabled === true) {
            removeButton ??= addButton({ label: title, onPress: browse });
        } else {
            invalidate();
            const remove = removeButton;
            removeButton = undefined;
            try { remove?.(); } catch { }
        }
    }

    function current(selected: View) {
        return view === selected && foreground() === selected.account;
    }

    async function select(selected: View, panel: Page, id: string) {
        const valid = () => current(selected) && page === panel;
        try {
            const guilds = parseGuilds(await sql<CacheRow>(selectedGuildSql, selected.account, id.padStart(20, "0"), id), selected.account);
            if (!valid()) return;
            if (guilds?.[0]?.id !== id) return notice("Ce serveur n’est plus disponible dans le cache du compte actif.");
            openUrl(`discord://-/channels/${id}`);
            invalidate();
        } catch { if (valid()) notice("Impossible d’ouvrir le serveur."); }
    }

    function show(selected: View, offset: number) {
        if (!current(selected)) return;
        const terms = searchable(selected.query).split(/\s+/u).filter(Boolean);
        const matched = selected.guilds.filter(guild => terms.every(term => guild.searchName.includes(term) || guild.id.includes(term)));
        const duplicates = new Map<string, number>();
        for (const guild of matched) duplicates.set(guild.searchName, (duplicates.get(guild.searchName) ?? 0) + 1);
        closePage();
        let panel: Page | undefined;
        let selecting = false;
        const canInteract = () => Boolean(panel && current(selected) && page === panel);
        const sections: Section[] = [
            { type: "input", label: "Nom ou identifiant du serveur", maxLength: maxQuery, initial: selected.query, onSubmit(text) {
                if (!canInteract()) return;
                if (typeof text !== "string" || text.length > maxQuery || unsafeText.test(text)) return notice("Saisis une recherche sur une seule ligne.");
                selected.query = text.trim();
                show(selected, 0);
            } },
            { type: "text", text: matched.length
                ? `${matched.length} ${matched.length === 1 ? "serveur" : "serveurs"} · page ${offset / pageSize + 1}/${Math.ceil(matched.length / pageSize)}`
                : selected.query ? "Aucun serveur ne correspond à cette recherche." : "Aucun serveur disponible dans le cache de ce compte." }
        ];
        for (const guild of matched.slice(offset, offset + pageSize)) {
            const label = duplicates.get(guild.searchName) === 1 ? guild.name : `${guild.name} · ${guild.id}`;
            sections.push({ type: "buttons", buttons: [{ label, onPress() {
                if (!panel || !canInteract() || selecting) return;
                selecting = true;
                void select(selected, panel, guild.id).finally(() => { selecting = false; });
            } }] });
        }
        const nav: Button[] = [];
        if (offset > 0) nav.push({ label: "Précédente", onPress() { if (canInteract()) show(selected, offset - pageSize); } });
        if (offset + pageSize < matched.length) nav.push({ label: "Suivante", onPress() { if (canInteract()) show(selected, offset + pageSize); } });
        if (nav.length) sections.push({ type: "buttons", buttons: nav });
        try {
            panel = page = open({ title, sections, onClose() { if (panel && page === panel) invalidate(); } });
        } catch {
            if (current(selected)) {
                invalidate();
                notice("Impossible d’afficher la recherche de serveurs.");
            }
        }
    }

    async function load(selected: View) {
        try {
            const guilds = parseGuilds(await sql<CacheRow>(listGuildsSql, selected.account), selected.account);
            if (!current(selected)) return;
            if (!guilds) { invalidate(); return notice(unavailable); }
            selected.guilds = guilds;
            show(selected, 0);
        } catch {
            if (current(selected)) { invalidate(); notice(unavailable); }
        }
    }

    function browse() {
        if (!active) return;
        if (settings.serverSearchEnabled !== true) return notice("Active la recherche de serveurs dans les réglages Midnightcord.");
        const account = foreground();
        if (!account) return notice("Compte Discord actif indisponible.");
        if (view?.account === account) return;
        invalidate();
        const selected = view = { account, query: "", guilds: [] };
        void load(selected);
    }

    host.onAccountSwitch(accountId => {
        notedAccount = isSnowflake(accountId) ? accountId : null;
        invalidate();
    });
    host.onUnload(() => { active = false; refresh(); });
    return {
        title: "ServerSearch",
        description: "Recherche les serveurs du compte actif depuis la liste des serveurs ou Backpack.",
        enabledSetting: "serverSearchEnabled" as const,
        buttons: [{ label: title, onPress: browse }],
        refresh
    };
}
