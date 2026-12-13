/* SPDX-License-Identifier: GPL-3.0-or-later */

import { decodeSunbirdCloudText } from "./cloud-crypto.mts";
import type { InstallLocalCss } from "./cloud-file-themes.mts";
import { resolveSunbirdCommandAccount } from "./command-account.mts";

type Kind = "theme" | "snippet";
type Filter = "all" | Kind | "dark" | "light" | "popular" | "active" | "inactive";
type Theme = {
    id: string; name: string; kind: Kind; description: string; authors: string[]; tags: string[]; releasedAt: number;
    updatedAt?: number; likes?: number; thumbnail?: string; version?: string;
};
type Button = { label: string; onPress(): void; };
type Section = { type: "text"; title?: string; text: string; } | { type: "buttons"; buttons: Button[]; }
    | { type: "image"; title: string; url: string; width: number; height: number; }
    | { type: "input"; label: string; initial: string; maxLength: number; onSubmit(text: string): void; };
type SaveResult = "saved" | "cancelled" | "exists" | "invalid-location" | "unavailable" | "failed";
export interface ThemeCatalogueHost {
    fetchBytes?(url: string, options: { maxBytes: number; }): Promise<{ status: number; body: Uint8Array; }>;
    ui: {
        currentPlace?(): { currentUserId?: string | null; };
        openRevocablePage?(options: { title: string; sections: Section[]; onClose?(): void; }): { revoke(): void; };
        supportsRevocablePageInput?: true;
        supportsRevocablePageOnClose?: true;
        supportsPageImages?: true;
        showSheet?(options: { title: string; text: string; options: string[]; }): Promise<number>;
        offerFileDownload?(file: { filename: string; data: Uint8Array; }): Promise<SaveResult>;
        openUrl?(url: string): void;
        toast?(text: string): void;
    };
}

const origin = "https://themes.equicord.org";
const maxCatalogueBytes = 8 * 1024 * 1024;
const maxCssBytes = 1024 * 1024;
const equicordThemeId = /^[1-9]\d{0,14}(?![\s\S])/u;
const pageSize = 6;
const maxQuery = 80;
const categories: [string, Filter][] = [["Tout", "all"], ["Thèmes", "theme"], ["Extraits CSS", "snippet"], ["Les plus aimés", "popular"]];
const colorFilters: [string, Filter][] = [["Sombres", "dark"], ["Clairs", "light"]];
const activationFilters: [string, Filter][] = [["Actifs", "active"], ["Inactifs", "inactive"]];

function fields(value: unknown) {
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function readEquicordThemeReferences(...sources: unknown[]) {
    const ids = new Set<string>();
    for (const list of sources) {
        if (!Array.isArray(list) || list.length > 100) continue;
        for (const url of list) {
            if (typeof url !== "string" || url.length > 80) continue;
            const match = /^https:\/\/themes\.equicord\.org\/api\/(?:download\/)?([1-9]\d{0,14})(?![\s\S])/u.exec(url);
            if (match) ids.add(match[1]);
            if (ids.size >= 100) return [...ids];
        }
    }
    return [...ids];
}

export async function fetchEquicordThemeCss(
    fetchBytes: NonNullable<ThemeCatalogueHost["fetchBytes"]>, id: string, active: () => boolean
) {
    if (!active() || !equicordThemeId.test(id)) return;
    const { status, body } = await fetchBytes(origin + "/api/download/" + id, { maxBytes: maxCssBytes });
    if (!active() || status !== 200 || !(body instanceof Uint8Array) || !body.length || body.length > maxCssBytes) return;
    const text = decodeSunbirdCloudText(body).trim();
    if (!text || text.includes("\0") || text.startsWith("<")) return;
    return body;
}

function displayText(value: unknown, limit: number) {
    return typeof value === "string" ? value.slice(0, limit)
        .replace(/[\p{Cc}\p{Bidi_Control}\p{Surrogate}\u2028\u2029]/gu, " ").trim() : "";
}

function date(value: unknown) {
    if (typeof value !== "string" || value.length > 35) return;
    const time = Date.parse(value);
    if (Number.isFinite(time)) return time;
}

function firstPartyPreview(value: unknown, id: string) {
    if (typeof value !== "string" || value.length > 240) return;
    const match = /^https:\/\/themes\.equicord\.org\/thumbnails\/[A-Za-z0-9_.-]*_([1-9]\d{0,14})\.(?:png|webp|jpe?g)(?![\s\S])/u.exec(value);
    if (match?.[1] === id) return value;
}

function newest(left: Theme, right: Theme) {
    return right.releasedAt - left.releasedAt || left.name.localeCompare(right.name);
}

function catalogueMatches(theme: Theme, filter: Filter, active: ReadonlySet<string> | undefined) {
    if (filter === "all" || filter === "popular") return true;
    if (filter === "theme" || filter === "snippet") return theme.kind === filter;
    if (filter === "active" || filter === "inactive") return active?.has("equicord-" + theme.id + ".theme.css") === (filter === "active");
    return theme.tags.some(tag => fold(tag) === filter);
}

function readCatalogue(bytes: Uint8Array) {
    const body: unknown = JSON.parse(decodeSunbirdCloudText(bytes).replace(/^\uFEFF/, ""));
    const mapped = fields(body);
    const entries = Array.isArray(body) ? body : mapped && Object.values(mapped);
    if (!entries || entries.length > 2_000) throw new Error();
    const catalogue = new Map<string, Theme>();
    for (const row of entries) {
        const data = fields(row);
        if (!data) continue;
        const id = typeof data.id === "number" && Number.isSafeInteger(data.id) ? String(data.id) : data.id;
        const name = displayText(data.name, 100);
        const kind = data.type;
        if (typeof id !== "string" || !/^[1-9]\d{0,14}$/.test(id) || !name || catalogue.has(id)
            || (kind !== "theme" && kind !== "snippet")) continue;
        const sources = Array.isArray(data.author) ? data.author.slice(0, 5) : [data.author];
        const authors = sources.map(source => {
            const author = fields(source);
            return displayText(author?.discord_name, 60) || displayText(author?.github_name, 60);
        }).filter(Boolean);
        const tags = Array.isArray(data.tags) ? data.tags.slice(0, 16).map(tag => displayText(tag, 30)).filter(Boolean) : [];
        const likes = typeof data.likes === "number" && Number.isSafeInteger(data.likes) && data.likes >= 0 ? data.likes : undefined;
        catalogue.set(id, {
            id, name, kind, description: displayText(data.description, 420), authors, tags,
            releasedAt: date(data.release_date) ?? 0, updatedAt: date(data.last_updated), version: displayText(data.version, 48),
            likes, thumbnail: firstPartyPreview(data.thumbnail_url, id)
        });
    }
    if (entries.length && !catalogue.size) throw new Error();
    return [...catalogue.values()].sort(newest);
}

function fold(value: string) {
    return value.normalize("NFC").toLowerCase();
}

export function createSunbirdThemeCatalogue(
    host: ThemeCatalogueHost, enabled: () => boolean, installCss?: InstallLocalCss, readActiveThemes?: () => ReadonlySet<string> | undefined
) {
    const { ui } = host;
    if (typeof host.fetchBytes !== "function" || typeof ui.openRevocablePage !== "function") return;
    const fetch = host.fetchBytes.bind(host);
    const open = ui.openRevocablePage.bind(ui);
    const offer = ui.offerFileDownload?.bind(ui);
    const confirmInstall = installCss && ui.supportsRevocablePageOnClose === true && typeof ui.currentPlace === "function"
        && typeof ui.showSheet === "function" ? ui.showSheet.bind(ui) : undefined;
    let currentSession: object | undefined;
    let page: { revoke(): void; } | undefined;
    let view = 0;
    let loading = false;

    function clearPage() {
        view++;
        const previous = page;
        page = undefined;
        try { previous?.revoke(); } catch { }
    }

    function close() {
        currentSession = undefined;
        loading = false;
        clearPage();
    }

    async function openCatalogue() {
        if (!enabled() || loading) return;
        close();
        const session = currentSession = {};
        const account = confirmInstall ? resolveSunbirdCommandAccount(ui, {}) : null;
        const current = () => currentSession === session && enabled()
            && (!account || resolveSunbirdCommandAccount(ui, { currentUserId: account }) === account);
        let pendingDownload = false;
        loading = true;
        try {
            const { status, body } = await fetch(origin + "/api/themes", { maxBytes: maxCatalogueBytes });
            if (!current()) return;
            if (status !== 200 || !(body instanceof Uint8Array) || !body.length || body.length > maxCatalogueBytes) throw new Error();
            const catalogue = readCatalogue(body);
            showList("", "all", 0);

            function show(build: (valid: () => boolean) => { title: string; sections: Section[]; }) {
                if (!current()) return;
                clearPage();
                const expected = view;
                const visible = () => current() && view === expected;
                try {
                    const shown = open({
                        ...build(visible),
                        ...(ui.supportsRevocablePageOnClose === true && {
                            onClose() { if (visible()) close(); }
                        })
                    });
                    if (visible()) page = shown;
                    else shown.revoke();
                } catch { if (visible()) ui.toast?.("Impossible d’afficher le catalogue de thèmes."); }
            }

            function showList(query: string, selected: Filter, requested: number) {
                const key = fold(query);
                const activeThemes = readActiveThemes?.();
                const filter = (selected === "active" || selected === "inactive") && !activeThemes ? "all" : selected;
                const rows = catalogue.filter(theme => catalogueMatches(theme, filter, activeThemes) && (!key
                    || [theme.name, theme.description, ...theme.authors, ...theme.tags].some(text => fold(text).includes(key))));
                const matches = filter === "popular" ? rows.sort((a, b) => (b.likes ?? 0) - (a.likes ?? 0) || newest(a, b)) : rows;
                const index = Math.min(requested, Math.floor(Math.max(0, matches.length - 1) / pageSize));
                show(visible => {
                    const sections: Section[] = [];
                    if (ui.supportsRevocablePageInput === true) sections.push({
                        type: "input", label: "Rechercher un thème ou un extrait CSS", initial: query, maxLength: maxQuery,
                        onSubmit(value) {
                            if (visible() && typeof value === "string" && value.length <= maxQuery) showList(displayText(value, maxQuery), filter, 0);
                        }
                    });
                    for (const options of [categories, activeThemes ? [...colorFilters, ...activationFilters] : colorFilters]) {
                        sections.push({ type: "buttons", buttons: options.map(([label, option]) => ({
                            label, onPress() { if (visible()) showList(query, option, 0); }
                        })) });
                    }
                    if (!matches.length) sections.push({ type: "text", text: "Aucun résultat." });
                    const detailReturn = () => showList(query, filter, index);
                    for (const theme of matches.slice(index * pageSize, (index + 1) * pageSize)) {
                        sections.push({ type: "buttons", buttons: [{
                            label: theme.name, onPress() { if (visible()) detail(theme, detailReturn); }
                        }] });
                    }
                    const navigation: Button[] = [];
                    if (index > 0) navigation.push({ label: "Page précédente", onPress() { if (visible()) showList(query, filter, index - 1); } });
                    if ((index + 1) * pageSize < matches.length) navigation.push({ label: "Page suivante", onPress() { if (visible()) showList(query, filter, index + 1); } });
                    if (navigation.length) sections.push({ type: "buttons", buttons: navigation });
                    return { title: "Catalogue de thèmes Equicord", sections };
                });
            }

            function detail(theme: Theme, back: () => void) {
                show(visible => {
                    const sections: Section[] = [];
                    if (theme.thumbnail && ui.supportsPageImages === true) {
                        sections.push({ type: "image", title: "Aperçu du thème", url: theme.thumbnail, width: 512, height: 288 });
                    }
                    if (theme.description) sections.push({ type: "text", text: theme.description });
                    if (theme.authors.length) sections.push({ type: "text", title: "Création", text: theme.authors.join(", ") });
                    if (theme.tags.length) sections.push({ type: "text", title: "Tags", text: theme.tags.join(", ") });
                    const info: string[] = [];
                    if (theme.version) info.push("Version " + theme.version);
                    if (theme.likes !== undefined) info.push(theme.likes + (theme.likes === 1 ? " mention J’aime" : " mentions J’aime"));
                    if (theme.updatedAt !== undefined) info.push("Mis à jour le " + new Date(theme.updatedAt).toISOString().slice(0, 10));
                    if (info.length) sections.push({ type: "text", text: info.join(" · ") });
                    const buttons: Button[] = [{ label: "Retour au catalogue", onPress() { if (visible()) back(); } }];
                    if (ui.openUrl) buttons.unshift({ label: "Voir la fiche en ligne", onPress() {
                        if (visible()) ui.openUrl?.(origin + "/theme/" + theme.id);
                    } });
                    if (offer) buttons.unshift({ label: "Enregistrer le CSS", onPress() {
                        if (visible()) void download(theme, visible);
                    } });
                    if (account && confirmInstall && installCss) buttons.unshift({ label: "Installer dans les thèmes", onPress() {
                        if (visible()) void download(theme, visible, account);
                    } });
                    sections.push({ type: "buttons", buttons });
                    return { title: theme.name, sections };
                });
            }

            async function download(theme: Theme, visible: () => boolean, installFor?: string) {
                if (pendingDownload || !visible()) return;
                const install = installFor && confirmInstall && installCss ? { account: installFor, confirm: confirmInstall, run: installCss } : undefined;
                if (!install && !offer) return;
                pendingDownload = true;
                try {
                    if (install && (await install.confirm({
                        title: "Installer dans les thèmes",
                        text: "Ajouter « " + theme.name + " » à la bibliothèque de thèmes installés ? Tu pourras l’activer depuis cette bibliothèque.",
                        options: ["Installer", "Annuler"]
                    }) !== 0 || !visible())) return;
                    const body = await fetchEquicordThemeCss(fetch, theme.id, visible);
                    if (!visible()) return;
                    if (!body) throw new Error();
                    const filename = "equicord-" + theme.id + ".theme.css";
                    if (install) {
                        const result = await install.run(install.account, filename, body);
                        if (!visible() || result === "cancelled") return;
                        ui.toast?.({
                            installed: "Thème installé. Tu peux l’activer depuis la bibliothèque.",
                            exists: "Un thème est déjà installé sous ce nom.",
                            invalid: "Ce fichier CSS n’est pas compatible avec Sunbird.",
                            failed: "Impossible d’installer le thème."
                        }[result]);
                        return;
                    }
                    const result = await offer?.({ filename, data: body });
                    if (!visible() || result === "cancelled") return;
                    ui.toast?.(result === "saved" ? "Fichier CSS enregistré." : "Impossible d’enregistrer le fichier CSS.");
                } catch { if (visible()) ui.toast?.(install ? "Impossible d’installer le thème." : "Impossible de télécharger le fichier CSS."); }
                finally { pendingDownload = false; }
            }
        } catch { if (current()) ui.toast?.("Le catalogue de thèmes Equicord est indisponible."); }
        finally { if (currentSession === session) loading = false; }
    }

    return { openCatalogue, close };
}
