/*
 * Midnightcord port of BetterBlockedUsers by TheArmagan.
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";
import { safeProfileName } from "./save-profile-fields.mts";

type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type Button = { label: string; onPress(): void; };
type Section = { type: "text"; title?: string; text: string; }
    | { type: "input"; label: string; initial: string; maxLength: number; onSubmit(text: string): void; }
    | { type: "buttons"; title?: string; buttons: Button[]; };
type Page = { revoke(): void; };
type CacheRow = { kind?: unknown; id?: unknown; username?: unknown; globalName?: unknown; };
type Entry = { id: string; username?: string; globalName?: string; label: string; searchable: string; };
type Snapshot = { entries: Entry[]; truncated: boolean; };
type View = { account: string; snapshot: Snapshot; query: string; offset: number; exact?: Entry; };

interface Host {
    settings: { define(schema: {
        betterBlockedUsersEnabled: Switch;
        betterBlockedUsersOpen: { type: "button"; title: string; onPress(): void; };
    }): { readonly betterBlockedUsersEnabled: boolean; }; };
    stores?: { sql<T>(query: string, ...args: string[]): Promise<T[]>; };
    ui: {
        supportsRevocablePageOnClose?: boolean;
        supportsRevocablePageInput?: boolean;
        currentPlace?(): { currentUserId?: string | null; };
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        copy?(text: string): void;
        openUrl?(url: string): void;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Utilisateurs bloqués";
const openTitle = "Rechercher dans les utilisateurs bloqués";
const unavailable = "Impossible de vérifier les utilisateurs bloqués dans le cache du compte actif.";
const maxEntries = 1_024;
const maxQuery = 80;
const perPage = 7;

// A projection from the foreground account's SQLite cache. Entries for friends, pending or
// ignored-only users never leave SQL. A conflicting duplicate is not proof of a block.
const blockedRows = `
WITH verified AS (
    SELECT ?1 AS id FROM meta WHERE k = 'me' AND CASE
        WHEN LENGTH(CAST(v AS BLOB)) <= 65536 AND JSON_VALID(CAST(v AS TEXT))
        THEN JSON_EXTRACT(CAST(v AS TEXT), '$.id') END = ?1
), records AS (
    SELECT CASE WHEN LENGTH(CAST(v AS BLOB)) <= 65536 AND JSON_VALID(CAST(v AS TEXT))
        THEN CAST(v AS TEXT) END AS doc FROM relationships WHERE EXISTS (SELECT 1 FROM verified)
), identities AS (
    SELECT doc, JSON_EXTRACT(doc, '$.id') AS id FROM records WHERE JSON_TYPE(doc, '$.id') = 'text'
), unique_relationships AS (
    SELECT id, doc, COUNT(*) OVER (PARTITION BY id) AS count FROM identities
    WHERE id <> ?1 AND (?2 = '' OR id = ?2) AND LENGTH(id) BETWEEN 17 AND 20
        AND id NOT GLOB '*[^0-9]*' AND SUBSTR(id, 1, 1) <> '0'
), blocked AS (
    SELECT id, doc FROM unique_relationships
    WHERE count = 1 AND JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') = 2
        AND (COALESCE(JSON_TYPE(doc, '$.user'), 'null') = 'null' OR (
            JSON_TYPE(doc, '$.user') = 'object' AND JSON_TYPE(doc, '$.user.id') = 'text'
                AND JSON_EXTRACT(doc, '$.user.id') = id
        ))
    ORDER BY id LIMIT ${maxEntries + 1}
), profiles AS (
    SELECT blocked.id, blocked.doc, CASE WHEN LENGTH(CAST(users.v AS BLOB)) <= 65536 AND JSON_VALID(CAST(users.v AS TEXT))
        THEN CAST(users.v AS TEXT) END AS profile
    FROM blocked LEFT JOIN users ON users.k = SUBSTR('00000000000000000000' || blocked.id, -20)
), names AS (
    SELECT id,
        CASE WHEN JSON_EXTRACT(profile, '$.id') = id AND JSON_TYPE(profile, '$.username') IS NOT NULL THEN CASE
            WHEN JSON_TYPE(profile, '$.username') = 'text' AND LENGTH(JSON_EXTRACT(profile, '$.username')) <= 64
                THEN JSON_EXTRACT(profile, '$.username') END
            WHEN JSON_TYPE(doc, '$.user.username') = 'text' AND LENGTH(JSON_EXTRACT(doc, '$.user.username')) <= 64
                THEN JSON_EXTRACT(doc, '$.user.username') END AS username,
        CASE WHEN JSON_EXTRACT(profile, '$.id') = id AND JSON_TYPE(profile, '$.global_name') IS NOT NULL THEN CASE
            WHEN JSON_TYPE(profile, '$.global_name') = 'text' AND LENGTH(JSON_EXTRACT(profile, '$.global_name')) <= 64
                THEN JSON_EXTRACT(profile, '$.global_name') END
            WHEN JSON_TYPE(doc, '$.user.global_name') = 'text' AND LENGTH(JSON_EXTRACT(doc, '$.user.global_name')) <= 64
                THEN JSON_EXTRACT(doc, '$.user.global_name') END AS globalName
    FROM profiles
)
SELECT 'owner' AS kind, id, NULL AS username, NULL AS globalName FROM verified
UNION ALL SELECT 'blocked', id, username, globalName FROM names;`;

function normalize(value: string) {
    return value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().trim();
}

function project(row: CacheRow): Entry | undefined {
    if (row?.kind !== "blocked" || !isSnowflake(row.id)) return;
    const username = safeProfileName(row.username)?.trim() || undefined;
    const globalName = safeProfileName(row.globalName)?.trim() || undefined;
    const label = globalName && username && globalName !== username ? `${globalName} · @${username}` : globalName || username || row.id;
    return { id: row.id, username, globalName, label, searchable: normalize(`${username ?? ""} ${globalName ?? ""}`) };
}

async function snapshot(store: NonNullable<Host["stores"]>, account: string, id = ""): Promise<Snapshot> {
    const rows = await store.sql<CacheRow>(blockedRows, account, id);
    if (!Array.isArray(rows) || rows[0]?.kind !== "owner" || rows[0].id !== account || rows.length > maxEntries + 2) throw new Error();
    const entries = [];
    const seen = new Set<string>();
    for (const row of rows.slice(1, maxEntries + 1)) {
        const entry = project(row);
        if (!entry || entry.id === account || (id && entry.id !== id) || seen.has(entry.id)) throw new Error();
        seen.add(entry.id);
        entries.push(entry);
    }
    entries.sort((first, second) => first.searchable < second.searchable ? -1 : first.searchable > second.searchable ? 1 : 0);
    return { entries, truncated: rows.length === maxEntries + 2 };
}

export function registerBetterBlockedUsers(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { ui, stores } = host;
    if (ui.supportsRevocablePageOnClose !== true || ui.supportsRevocablePageInput !== true
        || typeof ui.currentPlace !== "function" || typeof ui.openRevocablePage !== "function"
        || typeof ui.copy !== "function" || typeof stores?.sql !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const cache = stores;
    const getPlace = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const copy = ui.copy.bind(ui);
    const openProfile = typeof ui.openUrl === "function" ? ui.openUrl.bind(ui) : undefined;
    let loaded = true;
    let account: string | null | undefined;
    let view: View | undefined;
    let pending: object | undefined;
    let panel: { page?: Page; } | undefined;
    const settings = host.settings.define({
        betterBlockedUsersEnabled: {
            type: "switch", default: defaults.enabled === true, title: "Activer la recherche des utilisateurs bloqués", onChange: reset
        },
        betterBlockedUsersOpen: { type: "button", title: openTitle, onPress: openSearch }
    });

    function foreground() {
        if (!loaded || settings.betterBlockedUsersEnabled !== true) return;
        try {
            const id = getPlace().currentUserId;
            if (isSnowflake(id) && (account === undefined || account === id)) return id;
        } catch { }
    }

    function close() {
        const previous = panel;
        panel = undefined;
        try { previous?.page?.revoke(); } catch { }
    }

    function reset() {
        view = undefined;
        pending = undefined;
        close();
    }

    function notice(text: string) { try { ui.toast?.(text); } catch { } }

    function present(current: View, sections: (valid: () => boolean) => Section[]) {
        if (view !== current || foreground() !== current.account) return;
        close();
        const opening: NonNullable<typeof panel> = panel = {};
        const valid = () => panel === opening && view === current && foreground() === current.account;
        try {
            const page = open({ title, sections: sections(valid), onClose() { if (panel === opening) reset(); } });
            if (valid()) opening.page = page;
            else page.revoke();
        } catch {
            if (valid()) { reset(); notice(unavailable); }
        }
    }

    function openSearch() {
        const id = foreground();
        if (!id || pending) return;
        reset();
        const ticket = pending = {};
        void snapshot(cache, id).then(result => {
            if (pending !== ticket || foreground() !== id) return;
            const current: View = view = { account: id, snapshot: result, query: "", offset: 0 };
            list(current);
        }).catch(() => {
            if (pending === ticket && foreground() === id) notice(unavailable);
        }).finally(() => { if (pending === ticket) pending = undefined; });
    }

    function list(current: View) {
        present(current, valid => {
            const { entries, truncated } = current.snapshot;
            const terms = normalize(current.query).split(/\s+/u).filter(Boolean);
            const results = current.exact ? [current.exact] : entries.filter(entry => entry.id === current.query
                || terms.every(term => entry.searchable.includes(term)));
            const controls: Button[] = [];
            if (current.offset > 0) controls.push({ label: "Page précédente", onPress() { if (valid()) { current.offset -= perPage; list(current); } } });
            if (current.offset + perPage < results.length) controls.push({ label: "Page suivante", onPress() { if (valid()) { current.offset += perPage; list(current); } } });
            controls.push({ label: "Actualiser", onPress() { if (valid()) openSearch(); } });
            const sections: Section[] = [{ type: "input", label: "Rechercher par nom ou identifiant", initial: current.query,
                maxLength: maxQuery, onSubmit(text) {
                    if (!valid() || pending || typeof text !== "string" || text.length > maxQuery || /[\p{Cc}\p{Bidi_Control}]/u.test(text)) return;
                    current.query = text.trim();
                    current.offset = 0;
                    current.exact = undefined;
                    if (truncated && isSnowflake(current.query) && !entries.some(entry => entry.id === current.query)) {
                        void verifiedEntry(current, valid, current.query, entry => {
                            current.exact = entry;
                            list(current);
                        });
                    } else list(current);
                }
            }];
            if (results.length) sections.push({ type: "buttons", buttons: results.slice(current.offset, current.offset + perPage).map(entry => ({
                label: entry.label, onPress() { if (valid()) void verifiedEntry(current, valid, entry.id, fresh => detail(current, fresh)); }
            })) });
            else sections.push({ type: "text", text: "Aucun utilisateur bloqué trouvé." });
            if (truncated && !current.exact) sections.push({ type: "text", text: `La liste affiche jusqu’à ${maxEntries} comptes du cache. Recherche un autre compte par son identifiant.` });
            sections.push({ type: "buttons", buttons: controls });
            return sections;
        });
    }

    async function verifiedEntry(current: View, valid: () => boolean, id: string, use: (entry: Entry) => void) {
        if (pending || !valid()) return;
        const ticket = pending = {};
        try {
            const result = await snapshot(cache, current.account, id);
            if (pending !== ticket || !valid()) return;
            const entry = result.entries[0];
            if (entry) use(entry);
            else {
                current.snapshot.entries = current.snapshot.entries.filter(item => item.id !== id);
                if (current.exact?.id === id) current.exact = undefined;
                current.offset = 0;
                list(current);
                notice("Aucun blocage confirmé pour cet utilisateur dans le cache.");
            }
        } catch {
            if (pending === ticket && valid()) notice(unavailable);
        } finally {
            if (pending === ticket) pending = undefined;
        }
    }

    function detail(current: View, entry: Entry) {
        present(current, valid => {
            function copyVerified(field: "username" | "globalName" | "id") {
                if (!valid()) return;
                void verifiedEntry(current, valid, entry.id, fresh => {
                    const value = fresh[field];
                    if (value) {
                        copy(value);
                        notice(field === "id" ? "Identifiant copié." : "Nom copié.");
                    } else detail(current, fresh);
                });
            }
            const buttons: Button[] = [];
            if (entry.username || entry.globalName) buttons.push({ label: "Copier le nom", onPress() { copyVerified(entry.username ? "username" : "globalName"); } });
            buttons.push({ label: "Copier l’identifiant", onPress() { copyVerified("id"); } });
            if (openProfile) buttons.push({ label: "Ouvrir le profil Discord", onPress() {
                void verifiedEntry(current, valid, entry.id, fresh => {
                    try { openProfile(`https://discord.com/users/${fresh.id}`); }
                    catch { notice("Impossible d’ouvrir ce profil Discord."); }
                });
            } });
            buttons.push({ label: "Retour à la liste", onPress() { if (valid()) list(current); } });
            return [{ type: "text", title: entry.label, text: entry.id }, { type: "buttons", buttons }];
        });
    }

    host.onAccountSwitch(id => { account = id; reset(); });
    host.onUnload(() => { loaded = false; reset(); });
    return {
        title: "BetterBlockedUsers", description: "Recherche les utilisateurs bloqués dans le cache du compte actif.",
        get buttons() { return foreground() ? [{ label: openTitle, onPress: openSearch }] : []; }
    };
}
