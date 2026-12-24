/*
 * Midnightcord port of the ReviewDB profile tab.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { decodeSunbirdCloudText } from "./cloud-crypto.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { type ReviewAuthHost, reviewLimit, reviewLogin, type ReviewSession, validReview } from "./review-db-auth.mts";

type Place = { currentUserId: string | null; channelId: string | null; guildId: string | null; };
type Profile = { userId?: string; currentUserId?: string | null; };
type Selection = { place: Place; user: string; };
type Access = { selection: Selection; expiresAt: number; };
type Button = { label: string; onPress(): void; };
type Buttons = { type: "buttons"; buttons: Button[]; };
type Text = { type: "text"; title?: string; text: string; };
type Input = { type: "input"; label: string; maxLength: number; onSubmit(value: string): void; };
type Review = { id: number; sender?: string; name: string; title: string; text: string; replies: unknown[]; };
type Row = Pick<Review, "id" | "sender"> & { section: Text; };
type Page = { revoke(): void; };
type View = { handle?: Page; };

interface Host extends ReviewAuthHost {
    settings: { define(schema: { reviewDbEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; }; }):
        { readonly reviewDbEnabled: boolean; }; };
    fetchBytes?(url: string, options: { maxBytes: number; }): Promise<{ status: number; body: Uint8Array; }>;
    sleep?(milliseconds: number): Promise<void>;
    ui: {
        currentPlace?(): Place;
        addProfileTab?(options: { title: string; render(profile: Profile): Buttons[]; }): () => void;
        supportsRevocablePageOnClose?: true;
        supportsRevocablePageInput?: true;
        openRevocablePage?(options: { title: string; sections: (Text | Buttons | Input)[]; onClose(): void; }): Page;
        showSheet?(options: { title: string; text: string; options: string[]; }): Promise<number>;
        toast?(message: string): void;
    };
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "ReviewDB";
const endpoint = "https://manti.vendicated.dev/api/reviewdb/users/";
const size = 6;
const maxOffset = 996;
const maxReplyDepth = 2;
const maxBytes = 64 * 1024;
const accessMs = 120_000;
const errorText = "Impossible de charger les avis ReviewDB.";

function record(value: unknown): Record<string, unknown> | undefined {
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function clean(value: unknown, limit: number, multiline = false) {
    if (typeof value !== "string" || value.length > maxBytes) return;
    const text = value.replace(/\r\n?/gu, "\n")
        .replace(/[\p{Cc}\p{Bidi_Control}\uD800-\uDFFF\u2028\u2029]/gu, char => multiline && char === "\n" ? "\n" : " ")
        .trim();
    if (text.length <= limit) return text || undefined;
    return text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/u, "") + "…";
}

function readReview(raw: unknown): Review | undefined {
    const row = record(raw);
    if (!row || (row.type !== undefined && row.type !== 0) || typeof row.id !== "number"
        || !Number.isSafeInteger(row.id) || row.id <= 0 || row.missing === true) return;
    const author = record(row.sender);
    const sender = author?.discordID;
    const name = clean(author?.username, 64) ?? "Auteur ReviewDB";
    const text = clean(row.comment, 1_000, true);
    if (!text) return;
    const stars = typeof row.star === "number" && Number.isInteger(row.star) && row.star >= 1 && row.star <= 5 && "★ " + row.star + "/5";
    const date = typeof row.timestamp === "number" && Number.isSafeInteger(row.timestamp)
        && row.timestamp > 0 && row.timestamp < 253_402_300_800 && new Date(row.timestamp * 1000).toISOString().slice(0, 10);
    const score = typeof row.score === "number" && Number.isSafeInteger(row.score) && "Score " + row.score;
    return {
        id: row.id, sender: typeof sender === "string" && isSnowflake(sender) ? sender : undefined,
        name, title: [name, stars, date, score].filter(Boolean).join(" · "), text,
        replies: Array.isArray(row.replies) ? row.replies.slice(0, size) : []
    };
}

function reviewSections(rows: unknown[]): Row[] {
    const roots = new Map<number, Review>();
    for (const raw of rows) {
        const review = readReview(raw);
        if (review && !roots.has(review.id)) roots.set(review.id, review);
        if (roots.size === size) break;
    }

    const sections: Row[] = [];
    function append({ id, sender, text, title }: Review, prefix = "") {
        sections.push({ id, sender, section: { type: "text", title: prefix + title, text } });
    }
    const seen = new Set(roots.keys());
    let remainingReplies = size;
    function addReplies(parent: Review, depth: number) {
        for (const raw of parent.replies) {
            if (!remainingReplies) break;
            const reply = readReview(raw);
            if (!reply || seen.has(reply.id)) continue;
            seen.add(reply.id);
            remainingReplies--;
            append(reply, "Réponse à " + parent.name + " · ");
            if (depth < maxReplyDepth) addReplies(reply, depth + 1);
        }
    }
    for (const review of roots.values()) {
        append(review);
        addReplies(review, 1);
    }
    return sections;
}

function readPage(bytes: Uint8Array) {
    if (!(bytes instanceof Uint8Array) || bytes.byteLength < 1 || bytes.byteLength > maxBytes) throw new Error(errorText);
    const data = record(JSON.parse(decodeSunbirdCloudText(bytes)));
    if (!data || data.success !== true || typeof data.hasOptedOut !== "boolean" || typeof data.hasNextPage !== "boolean"
        || typeof data.reviewCount !== "number" || !Number.isSafeInteger(data.reviewCount) || data.reviewCount < 0
        || !Array.isArray(data.reviews) || data.reviews.length > size + 2) throw new Error(errorText);
    return {
        optedOut: data.hasOptedOut,
        count: data.reviewCount,
        reviews: data.hasOptedOut ? [] : reviewSections(data.reviews)
    };
}

function samePlace(before: Place, after: Place | undefined) {
    return before.currentUserId === after?.currentUserId && before.channelId === after?.channelId && before.guildId === after?.guildId;
}

export function registerReviewDb(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { ui } = host;
    if (typeof ui.currentPlace !== "function" || typeof ui.addProfileTab !== "function"
        || ui.supportsRevocablePageOnClose !== true || typeof ui.openRevocablePage !== "function" || typeof ui.showSheet !== "function"
        || typeof host.fetchBytes !== "function" || typeof host.sleep !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;

    const getPlace = ui.currentPlace.bind(ui);
    const addTab = ui.addProfileTab.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const confirm = ui.showSheet.bind(ui);
    const fetch = host.fetchBytes.bind(host);
    const sleep = host.sleep.bind(host);
    const login = reviewLogin(host);
    let session: ReviewSession | undefined;
    let active = true;
    let selected: Selection | undefined;
    let account: string | undefined;
    let access: Access | undefined;
    let busy: object | undefined;
    let page: View | undefined;
    let removeTab: ReturnType<typeof addTab> | undefined;
    const settings = host.settings.define({
        reviewDbEnabled: { type: "switch", title: "Afficher les avis ReviewDB dans les profils", default: defaults.enabled === true, onChange: refresh }
    });

    function selectedPlace() {
        if (!active || settings.reviewDbEnabled !== true) return;
        try {
            const place = getPlace();
            if (isSnowflake(place?.currentUserId) && (account === undefined || account === place.currentUserId)
                && (place.channelId === null || isSnowflake(place.channelId)) && (place.guildId === null || isSnowflake(place.guildId))) return { ...place };
        } catch { }
    }

    function closePage() {
        const previous = page;
        page = undefined;
        try { previous?.handle?.revoke(); } catch { }
    }

    function revokeAccess() {
        access = undefined;
        busy = undefined;
        session?.close();
        session = undefined;
        closePage();
    }

    function clear() {
        selected = undefined;
        revokeAccess();
    }

    function current(selection: Selection) {
        if (selected !== selection) return false;
        if (samePlace(selection.place, selectedPlace())) return true;
        clear();
        return false;
    }

    function canRead(granted: Access) {
        return access === granted && Date.now() < granted.expiresAt && current(granted.selection);
    }

    async function watch(granted: Access) {
        try {
            while (canRead(granted)) await sleep(Math.min(1_000, Math.max(1, granted.expiresAt - Date.now())));
        } catch { }
        if (access === granted) revokeAccess();
    }

    function notify(text: string) {
        try { ui.toast?.(text); } catch { }
    }

    function draw(granted: Access, offset: number, data: ReturnType<typeof readPage>) {
        if (!canRead(granted)) return;
        closePage();
        if (!canRead(granted)) return;
        const view: View = {};
        const sections: (Text | Buttons | Input)[] = [];
        const { selection } = granted;
        const me = selection.place.currentUserId;
        const signedIn = session;
        const here = () => page === view && canRead(granted);

        async function connect() {
            if (!login || !me || busy || !here() || session) return;
            const ticket = busy = {};
            try {
                const choice = await confirm({
                    title,
                    text: "ReviewDB recevra ton identité Discord et chargera tes votes sur ce profil. "
                        + "La connexion dure le temps de ce panneau, deux minutes maximum. Chaque envoi te demandera confirmation.",
                    options: ["Continuer avec Discord", "Annuler"]
                });
                if (choice !== 0 || busy !== ticket || !here()) return;
                const result = await login(me, selection.user, () => canRead(granted));
                if (busy !== ticket || !here()) return result.close();
                session = result;
                draw(granted, offset, data);
            } catch {
                if (busy === ticket && here()) notify("Connexion à ReviewDB annulée ou impossible.");
            } finally { if (busy === ticket) busy = undefined; }
        }

        async function submit(label: string, preview: string, action: (auth: ReviewSession) => Promise<void>) {
            if (!signedIn || session !== signedIn || busy || !here()) return;
            const ticket = busy = {};
            try {
                const choice = await confirm({
                    title: "ReviewDB · " + label,
                    text: "Profil Discord " + selection.user + "\n\n" + preview,
                    options: [label, "Annuler"]
                });
                if (choice !== 0 || busy !== ticket || !here() || session !== signedIn) return;
                await action(signedIn);
                if (busy !== ticket || !here()) return;
                notify("Modification enregistrée sur ReviewDB.");
                busy = undefined;
                await load(selection, offset, granted);
                // A failed refresh must still invalidate the old vote buttons.
                if (here()) draw(granted, offset, data);
            } catch {
                if (busy === ticket && here()) notify("Envoi non confirmé. Vérifie l’avis avant de réessayer.");
            } finally { if (busy === ticket) busy = undefined; }
        }

        function voteButton(row: Row, up: boolean): Button {
            const remove = signedIn?.voteOf(row.id) === up;
            const label = remove ? "Retirer mon vote" : up ? "Vote positif" : "Vote négatif";
            return { label, onPress() {
                void submit(label, row.section.title + "\n" + row.section.text, auth => auth.vote(row.id, remove ? null : up));
            } };
        }

        if (data.optedOut) sections.push({ type: "text", text: "Ce profil n’accepte pas les avis ReviewDB." });
        else {
            const count = data.count === 1 ? "1 publication publique" : String(data.count) + " publications publiques";
            sections.push({ type: "text", text: data.count ? count : "Aucun avis public." });
            if (signedIn) {
                sections.push({ type: "buttons", buttons: [{ label: "Se déconnecter de ReviewDB", onPress() {
                    if (!here() || session !== signedIn) return;
                    revokeAccess();
                } }] });
                if (me !== selection.user && ui.supportsRevocablePageInput === true) sections.push({
                    type: "input", label: "Écrire ou modifier mon avis", maxLength: reviewLimit,
                    onSubmit(text) {
                        if (!here() || busy) return;
                        if (!validReview(text)) return notify("Écris un avis de 1 à " + reviewLimit + " caractères sur une ligne.");
                        void submit("Publier mon avis", "Cet avis sera public et remplacera ton avis précédent sur ce profil.\n\n" + text,
                            auth => auth.publish(text));
                    }
                });
            } else if (login) sections.push({ type: "buttons", buttons: [
                { label: "Se connecter à ReviewDB", onPress() { void connect(); } }
            ] });
            for (const row of data.reviews) {
                sections.push(row.section);
                if (signedIn && row.sender && row.sender !== me) {
                    sections.push({ type: "buttons", buttons: [voteButton(row, true), voteButton(row, false)] });
                }
            }
            if (data.count && !data.reviews.length) sections.push({ type: "text", text: "Aucun avis visible sur cette page." });
        }

        const buttons: Button[] = [];
        function turn(next: number) {
            if (view === page && canRead(granted)) void load(granted.selection, next, granted);
        }
        if (offset > 0 && !data.optedOut) buttons.push({ label: "Page précédente", onPress() { turn(offset - size); } });
        // ServerGo counts matching rows before nesting replies, and its hasNextPage flag assumes a limit of 51.
        if (data.count > offset + size && offset + size <= maxOffset && !data.optedOut) {
            buttons.push({ label: "Page suivante", onPress() { turn(offset + size); } });
        }
        if (buttons.length) sections.push({ type: "buttons", buttons });
        page = view;
        try {
            const shown = open({ title, sections, onClose() { if (page === view) revokeAccess(); } });
            if (page === view && canRead(granted)) view.handle = shown;
            else shown.revoke();
        } catch (error) {
            if (page === view) revokeAccess();
            throw error;
        }
    }

    async function load(selection: Selection, offset: number, existing?: Access) {
        if (busy || !current(selection)) return;
        if (!existing) revokeAccess();
        const ticket = busy = {};
        const ready = () => busy === ticket && current(selection);
        let granted = existing;
        try {
            if (!granted) {
                const choice = await confirm({
                    title,
                    text: "L’identifiant Discord de ce profil sera transmis à ReviewDB pour charger ses avis publics.",
                    options: ["Afficher les avis", "Annuler"]
                });
                if (choice !== 0 || !ready()) return;
                granted = { selection, expiresAt: Date.now() + accessMs };
                access = granted;
                void watch(granted);
            }
            if (!canRead(granted)) return;
            // Keep the address and all query parameters under our control. No session credential is sent.
            const url = endpoint + selection.user + "/reviews?limit=" + size + "&offset=" + offset + "&flags=2";
            const { status, body } = await fetch(url, { maxBytes });
            try {
                if (!ready() || !canRead(granted)) return;
                if (status === 429) return notify("ReviewDB limite les demandes. Réessaie dans quelques instants.");
                if (status !== 200) return notify(errorText);
                const data = readPage(body);
                if (data.optedOut) {
                    session?.close();
                    session = undefined;
                }
                draw(granted, offset, data);
            } finally { if (body instanceof Uint8Array) body.fill(0); }
        } catch { if (ready() && (!granted || canRead(granted))) notify(errorText); }
        finally { if (busy === ticket) busy = undefined; }
    }

    function profile(context: Profile): Buttons[] {
        const { userId, currentUserId } = context;
        const place = selectedPlace();
        if (!isSnowflake(userId) || !place || (currentUserId != null && place.currentUserId !== currentUserId)) {
            clear();
            return [];
        }
        if (selected?.user !== userId || !samePlace(selected.place, place)) {
            clear();
            selected = { place, user: userId };
        }
        const target = selected;
        return [{ type: "buttons", buttons: [{ label: "Consulter les avis publics", onPress() { void load(target, 0); } }] }];
    }

    function refresh() {
        if (!active || settings.reviewDbEnabled !== true) {
            clear();
            const previous = removeTab;
            removeTab = undefined;
            try { previous?.(); } catch { }
        } else if (!removeTab) {
            try { removeTab = addTab({ title, render: profile }); } catch { }
        }
    }

    host.onAccountSwitch(id => {
        account = id;
        clear();
    });
    host.onUnload(() => { active = false; refresh(); });
    refresh();
    return { title, description: login
        ? "Consulte les avis d’un profil. Connecte-toi à ReviewDB pour publier et voter."
        : "Consulte les avis publics ReviewDB dans un onglet de profil.", refresh };
}
