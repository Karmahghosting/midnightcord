/*
 * Midnightcord port of the FriendCodes invite list by HypedDomi.
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { resolveSunbirdCommandAccount, sunbirdAccountLocation } from "./command-account.mts";

type Button = { label: string; onPress(): void; };
type Section = { type: "text"; title?: string; text: string; } | { type: "buttons"; title?: string; buttons: Button[]; };
type Page = { revoke(): void; };
type Screen = { page?: Page; };
type Invite = { code: string; expiresAt: number | null; uses: number; maxUses: number; };
type Source = { title: string; enabled(): boolean; };
type Intent = "list" | "create" | "revoke";
type View = { accountId: string; source: Source; invites: Invite[]; screen?: Screen; busy: boolean; };
type Response = { status: number; ok: boolean; text(): string; };

interface Host {
    settings: { define(schema: {
        friendCodesEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
        friendCodesOpen: { type: "button"; title: string; onPress(): void; };
    }): { readonly friendCodesEnabled: boolean; }; };
    discord?: {
        foregroundUser?(): string | null;
        getForForeground?(accountId: string, path: string): Promise<Response>;
        canReadForForeground?(path: string): boolean;
        createFriendInviteForForeground?(accountId: string): Promise<boolean>;
        revokeFriendInvitesForForeground?(accountId: string): Promise<boolean>;
    };
    ui: {
        currentPlace?(): { currentUserId?: string | null; };
        addServerListButton?(button: Button): () => void;
        supportsRevocablePageOnClose?: true;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        copy?(text: string): void;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Mes codes d’ami";
const path = "/users/@me/invites";
const unavailable = "Impossible de consulter tes codes d’ami.";
const maxBodyLength = 32 * 1024;
const maxRows = 50;
const pageSize = 5;
const inviteCode = /^[a-zA-Z0-9_-]{2,32}(?![\s\S])/u;
const isoTimestamp = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)(?![\s\S])/u;

function record(value: unknown): Record<string, unknown> | undefined {
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function expiration(value: unknown) {
    if (value === null) return null;
    if (typeof value !== "string") return;
    const calendar = isoTimestamp.exec(value)?.[1];
    if (!calendar) return;
    const day = new Date(calendar + "T00:00:00Z");
    const stamp = Date.parse(value);
    if (Number.isFinite(stamp) && Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === calendar) return stamp;
}

function isCount(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function readInvite(raw: unknown, accountId: string, now: number): Invite | undefined {
    const row = record(raw);
    if (row?.type !== 2 || record(row.inviter)?.id !== accountId || typeof row.code !== "string" || !inviteCode.test(row.code)
        || !isCount(row.uses) || !isCount(row.max_uses) || (row.max_uses > 0 && row.uses >= row.max_uses)) return;
    const expiresAt = expiration(row.expires_at);
    if (expiresAt === undefined || (expiresAt !== null && expiresAt <= now)) return;
    return { code: row.code, expiresAt, uses: row.uses, maxUses: row.max_uses };
}

function readInvites(text: string, accountId: string, now: number) {
    if (typeof text !== "string" || text.length > maxBodyLength || !Number.isFinite(now)) throw new Error(unavailable);
    const rows: unknown = JSON.parse(text);
    if (!Array.isArray(rows) || rows.length > maxRows) throw new Error(unavailable);
    const invites = new Map<string, Invite>();
    for (const raw of rows) {
        const invite = readInvite(raw, accountId, now);
        if (!invite) continue;
        if (invites.has(invite.code)) throw new Error(unavailable);
        invites.set(invite.code, invite);
    }
    return [...invites.values()];
}

function remaining(ms: number) {
    if (ms < 60_000) return "moins d’une minute";
    if (ms < 3_600_000) return Math.floor(ms / 60_000) + " min";
    if (ms < 86_400_000) return Math.floor(ms / 3_600_000) + " h";
    const days = Math.floor(ms / 86_400_000);
    return days + (days === 1 ? " jour" : " jours");
}

function describe({ expiresAt, uses, maxUses }: Invite, time: number) {
    const date = expiresAt === null ? "Sans expiration"
        : "Expire dans " + remaining(expiresAt - time) + " (" + new Date(expiresAt).toISOString().slice(0, 16).replace("T", " à ") + " UTC)";
    const usage = maxUses > 0 ? `${uses}/${maxUses} utilisations`
        : `${uses} utilisation${uses === 1 ? "" : "s"} · sans limite`;
    return date + " · " + usage;
}

export function registerFriendCodes(host: Host, defaults: { enabled?: boolean; } = {}, now = Date.now) {
    const { discord, ui } = host;
    const location = sunbirdAccountLocation(host);
    if (typeof discord?.getForForeground !== "function" || typeof location.currentPlace !== "function"
        || ui.supportsRevocablePageOnClose !== true || typeof ui.openRevocablePage !== "function" || typeof ui.copy !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    try { if (discord.canReadForForeground && !discord.canReadForForeground(path)) return; }
    catch { return; }
    const get = discord.getForForeground.bind(discord);
    const create = discord.createFriendInviteForForeground?.bind(discord);
    const revokeAll = discord.revokeFriendInvitesForForeground?.bind(discord);
    const open = ui.openRevocablePage.bind(ui);
    const copy = ui.copy.bind(ui);
    let active = true;
    let switchedAccount: string | null | undefined;
    let view: View | undefined;
    let removeShortcut: (() => void) | undefined;
    const changing = new Set<string>();

    const settings = host.settings.define({
        friendCodesEnabled: { type: "switch", title: "Afficher mes codes d’ami", default: defaults.enabled === true, onChange: syncShortcut },
        friendCodesOpen: { type: "button", title, onPress: browse }
    });

    const codes: Source = { title, enabled: () => settings.friendCodesEnabled === true };

    function foreground(source: Source) {
        if (!active || !source.enabled()) return;
        const id = resolveSunbirdCommandAccount(location, {});
        if (id && (switchedAccount === undefined || switchedAccount === id)) return id;
    }

    function current(panel: View, screen?: Screen) {
        if (view !== panel || (screen !== undefined && panel.screen !== screen)) return false;
        if (foreground(panel.source) === panel.accountId) return true;
        close();
        return false;
    }

    function unmount(panel: View) {
        const previous = panel.screen;
        panel.screen = undefined;
        try { previous?.page?.revoke(); } catch { }
    }

    function close() {
        const previous = view;
        view = undefined;
        if (!previous) return;
        previous.invites = [];
        unmount(previous);
    }

    function syncShortcut() {
        if (view?.source === codes) close();
        const previous = removeShortcut;
        removeShortcut = undefined;
        try { previous?.(); } catch { }
        if (!active || settings.friendCodesEnabled !== true || !ui.addServerListButton) return;
        try {
            const mounted = ui.addServerListButton({
                label: title, onPress() { if (removeShortcut === mounted) browse(); }
            });
            removeShortcut = mounted;
        } catch { /* Older hosts can still open the panel from settings and Backpack. */ }
    }

    function notice(message: string) { try { ui.toast?.(message); } catch { } }

    function mount(panel: View, sections: (screen: Screen) => Section[]) {
        if (!current(panel)) return;
        unmount(panel);
        if (!current(panel)) return;
        const screen: Screen = panel.screen = {};
        try {
            const page = open({
                title: panel.source.title, sections: sections(screen),
                onClose() { if (view === panel && panel.screen === screen) close(); }
            });
            if (current(panel, screen)) {
                screen.page = page;
                return screen;
            }
            page.revoke();
        } catch { if (current(panel, screen)) notice(unavailable); }
        if (view === panel && panel.screen === screen) close();
    }

    function showText(panel: View, text: string) {
        return mount(panel, () => [{ type: "text", text }]);
    }

    function showInvites(panel: View, start: number) {
        const time = now();
        panel.invites = panel.invites.filter(invite => invite.expiresAt === null || invite.expiresAt > time);
        const offset = Math.max(0, Math.min(start, Math.floor((panel.invites.length - 1) / pageSize) * pageSize));
        mount(panel, screen => {
            const sections: Section[] = [];
            if (!panel.invites.length) sections.push({ type: "text", text: "Aucun code d’ami actif disponible." });
            for (const [index, invite] of panel.invites.slice(offset, offset + pageSize).entries()) {
                sections.push({ type: "text", title: panel.source === codes ? invite.code : "https://discord.gg/" + invite.code,
                    text: describe(invite, time) });
                sections.push({ type: "buttons", buttons: [{ label: "Copier le lien", onPress() {
                    if (current(panel, screen)) {
                        const selected = panel.invites[offset + index];
                        if (selected) void refresh(panel, screen, offset, selected.code);
                    }
                } }] });
            }
            const buttons: Button[] = [];
            function turn(next: number) {
                if (!panel.busy && current(panel, screen)) showInvites(panel, next);
            }
            if (offset > 0) buttons.push({ label: "Page précédente", onPress() { turn(offset - pageSize); } });
            if (offset + pageSize < panel.invites.length) buttons.push({ label: "Page suivante", onPress() { turn(offset + pageSize); } });
            buttons.push({ label: "Actualiser", onPress() { void refresh(panel, screen, offset); } });
            const count = panel.invites.length;
            const pages = Math.ceil(count / pageSize);
            sections.push({ type: "buttons",
                title: (count === 1 ? "1 code actif" : count + " codes actifs")
                    + (pages > 1 ? ` · Page ${offset / pageSize + 1}/${pages}` : ""),
                buttons });
            const actions: Button[] = [];
            if (create) actions.push({ label: "Créer un code", onPress() { void change(panel, screen, "create"); } });
            if (revokeAll && panel.invites.length) actions.push({ label: "Révoquer tous les codes", onPress() {
                if (!current(panel, screen) || panel.busy) return;
                confirmChange(panel, offset, "revoke");
            } });
            if (actions.length) sections.push({ type: "buttons", buttons: actions });
            return sections;
        });
    }

    function confirmChange(panel: View, offset: number, action: "create" | "revoke") {
        const revoke = action === "revoke";
        mount(panel, confirm => [
            { type: "text", title: revoke ? "Révoquer toutes les invitations d’ami ?" : "Créer une invitation d’ami ?",
                text: revoke
                    ? `Tous les liens de ce compte cesseront de fonctionner, y compris ceux déjà partagés. Nombre de codes actifs : ${panel.invites.length}. Cette action est définitive.`
                    : "Discord créera un nouveau lien pour ce compte. Tu pourras le copier et choisir avec qui le partager." },
            { type: "buttons", buttons: [
                { label: "Annuler", onPress() { if (current(panel, confirm) && !panel.busy) showInvites(panel, offset); } },
                { label: revoke ? "Confirmer la révocation" : "Confirmer la création", onPress() { void change(panel, confirm, action); } }
            ] }
        ]);
    }

    async function change(panel: View, screen: Screen, action: "create" | "revoke") {
        const write = action === "create" ? create : revokeAll;
        if (!write || panel.busy || !current(panel, screen) || changing.has(panel.accountId)) return;
        changing.add(panel.accountId);
        panel.busy = true;
        const known = new Set(panel.invites.map(invite => invite.code));
        try {
            if (action === "revoke") {
                // Discord revokes all codes in one call. Ask again if another device changed the list.
                const check = await get(panel.accountId, path);
                if (!current(panel, screen)) return;
                if (!check.ok || check.status !== 200) return showText(panel, unavailable);
                const latest = readInvites(check.text(), panel.accountId, now());
                if (!current(panel, screen)) return;
                if (!known.size || known.size !== latest.length || latest.some(invite => !known.has(invite.code))) {
                    panel.invites = latest;
                    notice("La liste a changé. Vérifie les codes avant de confirmer à nouveau.");
                    return showInvites(panel, 0);
                }
            }
            const waiting = showText(panel, action === "create" ? "Création du code…" : "Révocation des codes…");
            if (!waiting || !current(panel, waiting)) return;
            let confirmed = false;
            try { confirmed = await write(panel.accountId) === true; }
            catch { /* A lost response can still mean success. Only retry the read. */ }
            if (!current(panel, waiting)) return;
            const uncertain = "Impossible de confirmer la modification. Vérifie tes codes avant de réessayer.";
            try {
                const response = await get(panel.accountId, path);
                if (!current(panel, waiting)) return;
                if (!response.ok || response.status !== 200) return showText(panel, uncertain);
                const latest = readInvites(response.text(), panel.accountId, now());
                if (!current(panel, waiting)) return;
                const created = latest.find(invite => !known.has(invite.code));
                const matches = action === "create" ? !!created : latest.length === 0;
                panel.invites = latest;
                showInvites(panel, action === "create" && created ? Math.floor(latest.indexOf(created) / pageSize) * pageSize : 0);
                if (current(panel)) notice(confirmed && matches
                    ? (action === "create" ? "Code d’ami créé." : "Tous les codes d’ami ont été révoqués.")
                    : uncertain);
            } catch { if (current(panel, waiting)) showText(panel, uncertain); }
        } catch { if (current(panel, screen)) showText(panel, unavailable); }
        finally {
            changing.delete(panel.accountId);
            panel.busy = false;
        }
    }

    async function refresh(panel: View, screen: Screen, offset: number, code?: string, intent: Intent = "list") {
        if (panel.busy || !current(panel, screen)) return;
        panel.busy = true;
        const failed = (message: string) => {
            if (!current(panel, screen)) return;
            if (code === undefined && !panel.invites.length) showText(panel, message);
            else notice(message);
        };
        try {
            const response = await get(panel.accountId, path);
            if (!current(panel, screen)) return;
            if (!response.ok || response.status !== 200) return failed(response.status === 429
                ? "Discord limite la consultation des codes d’ami. Réessaie dans un moment." : unavailable);
            const invites = readInvites(response.text(), panel.accountId, now());
            if (!current(panel, screen)) return;
            if (code !== undefined) {
                const invite = invites.find(invite => invite.code === code);
                if (!invite || (invite.expiresAt !== null && invite.expiresAt <= now())) notice("Ce code d’ami n’est plus actif.");
                else {
                    copy("https://discord.gg/" + invite.code);
                    if (current(panel, screen)) notice("Lien d’invitation copié.");
                }
            }
            if (!current(panel, screen)) return;
            panel.invites = invites;
            if (intent === "create" || (intent === "revoke" && invites.length)) return confirmChange(panel, offset, intent);
            showInvites(panel, offset);
        } catch { failed(unavailable); }
        finally { panel.busy = false; }
    }

    function browse() {
        openPanel(codes, "list");
    }

    function openPanel(source: Source, intent: Intent) {
        if ((intent === "create" && !create) || (intent === "revoke" && !revokeAll)) return;
        const accountId = foreground(source);
        if (!accountId || view?.accountId === accountId || changing.has(accountId)) return;
        close();
        const panel: View = view = { accountId, source, invites: [], busy: false };
        const screen = showText(panel, "Chargement de tes codes d’ami…");
        if (screen) void refresh(panel, screen, 0, undefined, intent);
    }

    host.onAccountSwitch(accountId => { switchedAccount = accountId; close(); syncShortcut(); });
    host.onUnload(() => { active = false; close(); syncShortcut(); });
    syncShortcut();
    return {
        title: "FriendCodes",
        description: create && revokeAll ? "Crée, copie et révoque tes invitations d’ami Discord." : "Consulte et copie les invitations d’ami de ton compte Discord.",
        enabledSetting: "friendCodesEnabled" as const,
        buttons: [{ label: title, onPress: browse }],
        // Both modules use a single revocable view and one in-flight write per account.
        panel: {
            canCreate: !!create, canRevoke: !!revokeAll, open: openPanel,
            close(source: Source) { if (view?.source === source) close(); }
        }
    };
}
