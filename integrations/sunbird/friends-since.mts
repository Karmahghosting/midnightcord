/*
 * Midnightcord port of FriendsSince by Elvyra and Antti.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";

type MenuContext = {
    target: string;
    id: string;
    userId?: string;
    currentUserId?: string | null;
};
type Selection = { account: string; user: string; };
type Section = { type: "text"; text: string; };
type Page = { revoke(): void; };

interface Host {
    settings: { define(schema: {
        friendsSinceEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
    }): { readonly friendsSinceEnabled: boolean; }; };
    stores?: { sql<T>(query: string, ...args: string[]): Promise<T[]>; };
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
    ui: {
        supportsRevocablePageOnClose?: boolean;
        currentPlace?(): { currentUserId?: string | null; };
        addMenuAction?(options: {
            target: "user";
            label: string;
            visible(context: MenuContext): boolean;
            onPress(context: MenuContext): void;
        }): () => void;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        toast?(text: string): void;
    };
}

const title = "Date d’amitié";
const noDate = "Aucune date d’amitié disponible pour ce profil.";
const unavailable = "Impossible de vérifier la date d’amitié dans le cache de Discord.";
const discordEpoch = 1420070400000;
const timestamp = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/u;
const months = ["janvier", "février", "mars", "avril", "mai", "juin", "juillet", "août", "septembre", "octobre", "novembre", "décembre"];

// Phoenix exposes its per-account relationship rows as JSON. Return only the selected friend's date.
const friendDateSql = `
WITH account AS (
    SELECT 1 FROM meta WHERE k = 'me' AND CASE WHEN json_valid(CAST(v AS TEXT))
        THEN json_extract(CAST(v AS TEXT), '$.id') END = ?1
), documents AS (
    SELECT CASE WHEN LENGTH(v) <= 8192 AND json_valid(CAST(v AS TEXT)) THEN CAST(v AS TEXT) END AS doc
    FROM relationships WHERE EXISTS (SELECT 1 FROM account)
), matching AS (
    SELECT doc FROM documents
    WHERE json_type(doc, '$.id') = 'text' AND json_extract(doc, '$.id') = ?2
    LIMIT 2
)
SELECT CASE WHEN json_type(doc, '$.type') = 'integer'
    AND json_extract(doc, '$.type') = 1
    AND (json_type(doc, '$.user') IS NULL OR (
        json_type(doc, '$.user') = 'object'
        AND json_type(doc, '$.user.id') = 'text' AND json_extract(doc, '$.user.id') = ?2
    ))
    AND json_type(doc, '$.since') = 'text' AND LENGTH(json_extract(doc, '$.since')) <= 32
    THEN json_extract(doc, '$.since') END AS since
FROM matching;`;

function formatDate(value: unknown, now: number) {
    if (typeof value !== "string" || value.length > 32 || !timestamp.test(value)) return;
    const year = Number(value.slice(0, 4));
    const month = Number(value.slice(5, 7));
    const day = Number(value.slice(8, 10));
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    if (day > lastDay) return;
    const ms = Date.parse(value);
    if (!Number.isFinite(ms) || !Number.isFinite(now) || ms < discordEpoch || ms > now) return;
    return "Amis depuis le " + day + " " + months[month - 1] + " " + year + ".";
}

export function registerFriendsSince(host: Host, defaults: { enabled?: boolean; } = {}, now = Date.now) {
    const { ui, stores } = host;
    if (ui.supportsRevocablePageOnClose !== true || typeof ui.currentPlace !== "function"
        || typeof ui.addMenuAction !== "function" || typeof ui.openRevocablePage !== "function"
        || typeof stores?.sql !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const addAction = ui.addMenuAction.bind(ui);
    const getPlace = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const sql = stores.sql.bind(stores);
    let active = true;
    let lastAccount: string | null | undefined;
    let offered: Selection | undefined;
    let pending: Selection | undefined;
    let page: Page | undefined;
    const settings = host.settings.define({
        friendsSinceEnabled: { type: "switch", title: "Date d’amitié dans le menu utilisateur", default: defaults.enabled === true, onChange: invalidate }
    });

    function foreground() {
        if (!active || settings.friendsSinceEnabled !== true) return;
        try {
            const account = getPlace().currentUserId;
            if (isSnowflake(account) && (lastAccount === undefined || lastAccount === account)) return account;
        } catch { }
    }

    function selected(context: MenuContext) {
        const account = foreground();
        const { target, id: user, currentUserId, userId } = context;
        if (account && target === "user" && isSnowflake(user) && user !== account
            && (userId === undefined || userId === user) && (currentUserId == null || currentUserId === account)) return { account, user };
    }

    function invalidate() {
        offered = undefined;
        pending = undefined;
        const previous = page;
        page = undefined;
        try { previous?.revoke(); } catch { }
    }

    function notice(text: string) { try { ui.toast?.(text); } catch { } }

    async function lookup(selection: Selection) {
        const current = () => pending === selection && foreground() === selection.account;
        let pane: Page | undefined;
        try {
            const rows = await sql<{ since?: unknown; }>(friendDateSql, selection.account, selection.user);
            if (!current()) return;
            const date = rows.length === 1 ? formatDate(rows[0]?.since, now()) : undefined;
            if (!date) return notice(noDate);
            pane = open({
                title, sections: [{ type: "text", text: date }],
                onClose() { if (pane && page === pane) page = undefined; }
            });
            if (current()) page = pane;
            else pane.revoke();
        } catch {
            if (current()) notice(unavailable);
        } finally {
            if (pending === selection) pending = undefined;
        }
    }

    const removeAction = addAction({
        target: "user", label: title,
        visible(context) {
            offered = selected(context);
            return offered !== undefined;
        },
        onPress(context) {
            const fromMenu = offered;
            const fromClick = selected(context);
            if (!fromMenu || !fromClick || fromMenu.account !== fromClick.account || fromMenu.user !== fromClick.user || pending) return;
            invalidate();
            pending = fromMenu;
            void lookup(fromMenu);
        }
    });
    host.onAccountSwitch(account => { lastAccount = account; invalidate(); });
    host.onUnload(() => {
        active = false;
        invalidate();
        try { removeAction(); } catch { }
    });
    return { title: "FriendsSince", description: "Affiche la date d’amitié enregistrée par Discord depuis le menu de la personne." };
}