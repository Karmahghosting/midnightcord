/*
 * Midnightcord port of MutualGroupDMs by amia.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";
import { inspectSecretText } from "./secret-guard-detector.mts";

type ProfileContext = { currentUserId: string | null; userId?: string; };
type Button = { label: string; onPress(): void; };
type ButtonBlock = { type: "buttons"; buttons: Button[]; };
type Section = ButtonBlock | { type: "text"; text: string; };
type CacheRow = { id?: unknown; name?: unknown; fallback?: unknown; memberCount?: unknown; };
type Group = { id: string; name: string; memberCount: number; };
type Selection = { account: string; user: string; generation: number; };

interface Host {
    settings: { define(schema: { mutualGroupDmsEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; }; }):
        { readonly mutualGroupDmsEnabled: boolean; }; };
    stores?: { sql<T>(query: string, ...args: string[]): Promise<T[]>; };
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: () => void): void;
    ui: {
        currentPlace?(): { currentUserId: string | null; };
        addProfileTab?(options: { title: string; render(context: ProfileContext): ButtonBlock[]; }): () => void;
        openRevocablePage?(options: { title: string; sections: Section[]; }): { revoke(): void; };
        copy?(text: string): void;
        toast?(message: string): void;
    };
}

const title = "Groupes en commun";
const maxGroups = 100;
const maxRecipients = 32;
const pageSize = 8;
const noGroup = "Aucun groupe de DM en commun dans le cache de ce compte.";
const unavailable = "Impossible de vérifier les groupes en commun dans le cache de ce compte.";
const privatePrefix = "00000000000000000000:";

function groupQuery(exact: boolean) {
    return `
WITH owner AS (
    SELECT 1 FROM meta WHERE k = 'me' AND CASE WHEN json_valid(CAST(v AS TEXT))
        THEN CAST(json_extract(CAST(v AS TEXT), '$.id') AS TEXT) END = ?1
), channels_in_cache AS (
    SELECT k, CASE WHEN json_valid(CAST(v AS TEXT)) THEN CAST(v AS TEXT) END AS doc
    FROM channels WHERE ${exact ? "k = ?3" : "k >= '00000000000000000000:' AND k < '00000000000000000000;'"}
        AND LENGTH(k) = 41 AND SUBSTR(k, 22) NOT GLOB '*[^0-9]*'
        AND EXISTS (SELECT 1 FROM owner)
), groups_in_cache AS (
    SELECT k, doc, CASE WHEN json_type(doc, '$.recipients') = 'array'
        AND json_array_length(doc, '$.recipients') BETWEEN 1 AND ${maxRecipients}
        THEN json_extract(doc, '$.recipients') END AS recipients
    FROM channels_in_cache
    WHERE CAST(json_extract(doc, '$.id') AS TEXT) = LTRIM(SUBSTR(k, 22), '0')
        AND json_type(doc, '$.type') = 'integer' AND json_extract(doc, '$.type') = 3
        AND COALESCE(json_type(doc, '$.guild_id'), 'null') = 'null'
        AND COALESCE(json_type(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(json_type(doc, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(json_type(doc, '$.redacted'), 'null') IN ('null', 'false')
        AND (json_type(doc, '$.flags') IS NULL OR (json_type(doc, '$.flags') = 'integer'
            AND json_extract(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (json_extract(doc, '$.flags') & 131072) = 0))
), recipients AS (
    SELECT k, doc, CASE WHEN item.type = 'object' THEN item.value END AS recipient
    FROM groups_in_cache CROSS JOIN json_each(groups_in_cache.recipients) AS item
), identified AS (
    SELECT k, doc, recipient, CAST(json_extract(recipient, '$.id') AS TEXT) AS recipient_id
    FROM recipients WHERE json_type(recipient, '$.id') = 'text'
)
SELECT LTRIM(SUBSTR(k, 22), '0') AS id,
    CASE WHEN json_type(doc, '$.name') = 'text' AND LENGTH(json_extract(doc, '$.name')) <= 100
        THEN json_extract(doc, '$.name') END AS name,
    GROUP_CONCAT(CASE WHEN recipient_id <> ?1 THEN SUBSTR(COALESCE(
        json_extract(recipient, '$.global_name'), json_extract(recipient, '$.username')), 1, 32) END, ', ') AS fallback,
    COUNT(DISTINCT recipient_id) + CASE WHEN MAX(recipient_id = ?1) = 1 THEN 0 ELSE 1 END AS memberCount
FROM identified
WHERE LENGTH(recipient_id) BETWEEN 17 AND 20 AND SUBSTR(recipient_id, 1, 1) <> '0'
    AND recipient_id NOT GLOB '*[^0-9]*'
GROUP BY k
HAVING MAX(CASE WHEN recipient_id = ?2 AND COALESCE(json_type(recipient, '$.bot'), 'false') = 'false' THEN 1 ELSE 0 END) = 1
ORDER BY SUBSTR('00000000000000000000' || COALESCE(NULLIF(CAST(json_extract(doc, '$.last_message_id') AS TEXT), ''), SUBSTR(k, 22, 20)), -20) DESC, k DESC
LIMIT ${exact ? 1 : maxGroups + 1}`;
}

const cachedGroupsSql = groupQuery(false);
const cachedGroupSql = groupQuery(true);

function cleanName(value: unknown) {
    if (typeof value !== "string") return;
    const text = value.replace(/[\p{Cc}\p{Bidi_Control}\uD800-\uDFFF\u2028\u2029]/gu, " ").trim().slice(0, 100);
    if (!text || /\b(?:mcc1-|mc1\.|mct1\.|mct-link\.)[A-Za-z0-9_-]{22,}\b/u.test(text)) return;
    const detected = inspectSecretText(text);
    if (detected !== "tooLong" && !detected.length) return text;
}

function parseGroup(row: CacheRow): Group | undefined {
    const { id, name, fallback, memberCount } = row;
    if (!isSnowflake(id) || typeof memberCount !== "number" || !Number.isInteger(memberCount) || memberCount < 2
        || memberCount > maxRecipients + 1) return;
    return { id, name: cleanName(name) ?? cleanName(fallback) ?? "Groupe sans nom", memberCount };
}

export function registerMutualGroupDms(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { ui, stores } = host;
    if (typeof ui.currentPlace !== "function" || typeof ui.addProfileTab !== "function" || typeof ui.openRevocablePage !== "function"
        || typeof ui.copy !== "function" || typeof stores?.sql !== "function" || typeof host.onUnload !== "function"
        || typeof host.onAccountSwitch !== "function") return;
    const getPlace = ui.currentPlace.bind(ui);
    const addTab = ui.addProfileTab.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const copy = ui.copy.bind(ui);
    const sql = stores.sql.bind(stores);
    let active = true;
    let generation = 0;
    let profileSelection: Selection | undefined;
    let operation: object | undefined;
    let page: ReturnType<typeof open> | undefined;
    let removeTab: ReturnType<typeof addTab> | undefined;
    const settings = host.settings.define({
        mutualGroupDmsEnabled: { type: "switch", title: "Afficher les groupes de DM en commun dans les profils", default: defaults.enabled === true, onChange: refresh }
    });

    function current(selected: Selection) {
        if (!active || settings.mutualGroupDmsEnabled !== true || generation !== selected.generation) return false;
        try { return getPlace()?.currentUserId === selected.account; } catch { return false; }
    }

    function closePage() {
        const previous = page;
        page = undefined;
        try { previous?.revoke(); } catch { }
    }

    function clearSelection() {
        profileSelection = undefined;
        operation = undefined;
        closePage();
    }

    function clear() {
        generation++;
        clearSelection();
        const previous = removeTab;
        removeTab = undefined;
        try { previous?.(); } catch { }
    }

    function refresh() {
        if (!active || settings.mutualGroupDmsEnabled !== true) clear();
        else if (!removeTab) {
            try { removeTab = addTab({ title, render: profile }); } catch { }
        }
    }

    function notify(text: string) {
        try { ui.toast?.(text); } catch { }
    }

    function profile(context: ProfileContext): ButtonBlock[] {
        const { currentUserId: account, userId: user } = context;
        if (!isSnowflake(account) || !isSnowflake(user) || user === account || !current({ account, user, generation })) {
            clearSelection();
            return [];
        }
        if (profileSelection?.account !== account || profileSelection.user !== user) {
            clearSelection();
            profileSelection = { account, user, generation };
        }
        const selected = profileSelection;
        return [{ type: "buttons", buttons: [{ label: "Voir les groupes en commun", onPress() { void find(selected); } }] }];
    }

    async function find(selected: Selection) {
        if (profileSelection !== selected || !current(selected)) return;
        const ticket = operation = {};
        closePage();
        const valid = () => operation === ticket && profileSelection === selected && current(selected);
        try {
            const rows = await sql<CacheRow>(cachedGroupsSql, selected.account, selected.user);
            if (!valid()) return;
            const groups = rows.slice(0, maxGroups).flatMap(row => {
                const group = parseGroup(row);
                return group ? [group] : [];
            });
            show(0);

            function show(offset: number) {
                if (!valid()) return;
                closePage();
                let shown: ReturnType<typeof open> | undefined;
                const buttons: Button[] = [];
                if (offset > 0) buttons.push({ label: "Page précédente", onPress() { if (shown === page) show(offset - pageSize); } });
                if (offset + pageSize < groups.length) buttons.push({ label: "Page suivante", onPress() { if (shown === page) show(offset + pageSize); } });
                const sections: Section[] = [{ type: "text", text: groups.length
                    ? `${groups.length}${rows.length > maxGroups ? "+" : ""} groupe${groups.length > 1 ? "s" : ""} en commun` : noGroup }];
                if (buttons.length) sections.push({ type: "buttons", buttons });
                for (const group of groups.slice(offset, offset + pageSize)) {
                    sections.push({ type: "buttons", buttons: [{ label: `Copier le lien · ${group.name} · ${group.memberCount} membres`,
                        onPress() {
                            if (!valid() || shown !== page) return;
                            void copyGroup(group.id, () => valid() && shown === page);
                        }
                    }] });
                }
                try {
                    shown = open({ title, sections });
                    if (valid()) page = shown;
                    else shown.revoke();
                } catch { if (valid()) notify(unavailable); }
            }
        } catch { if (valid()) notify(unavailable); }

        async function copyGroup(id: string, validGroup: () => boolean) {
            try {
                const rows = await sql<CacheRow>(cachedGroupSql, selected.account, selected.user, privatePrefix + id.padStart(20, "0"));
                if (!validGroup()) return;
                if (rows.length !== 1 || parseGroup(rows[0])?.id !== id) { notify(unavailable); return; }
                copy(`https://discord.com/channels/@me/${id}`);
                if (validGroup()) notify("Lien du groupe copié.");
            } catch { if (validGroup()) notify(unavailable); }
        }
    }

    host.onAccountSwitch(() => { clear(); refresh(); });
    host.onUnload(() => { active = false; clear(); });
    refresh();
    return { title: "Groupes de DM en commun", description: "Ouvre les groupes de DM partagés avec un utilisateur depuis son profil.", refresh };
}
