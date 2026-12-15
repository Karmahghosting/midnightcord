/*
 * Select an installed Sunbird theme referenced by a Vencord export.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import * as migrationEngine from "../../src/midnightcordplugins/vencordMigration/engine.ts";
import type { VencordSettingsFile } from "./cloud-file-quickcss.mts";
import { readSunbirdThemeSelection } from "./theme-library.mjs";

const { MAX_THEMES, parseBackupObject, safeThemeName } =
    (Reflect.get(migrationEngine, "default") as typeof migrationEngine | undefined) ?? migrationEngine;
const pageSize = 8;
const maxNativeSourceFilenameLength = 128;
const reservedDeviceStem = /^(?:aux|con|conin\$|conout\$|nul|prn|(?:com|lpt)[1-9¹²³])$/i;

export function sunbirdThemeDestination(filename: unknown) {
    if (!safeThemeName(filename) || filename.trim() !== filename || filename.includes("..")
        || /[\p{Cc}\p{Bidi_Control}\u2028\u2029\uD800-\uDFFF]/u.test(filename)
        || reservedDeviceStem.test(filename.slice(0, filename.indexOf(".")).trimEnd())) return;
    const lower = filename.toLowerCase();
    if (lower === "quickcss.css") return;
    if (lower.endsWith(".theme.css")) return filename;
    if (filename.length <= maxNativeSourceFilenameLength) return `${filename.slice(0, -4)}.theme.css`;
}

interface InstalledTheme { id: string; name: string; active: boolean; }
export interface VencordInstalledThemeHost {
    supported(): boolean;
    list(): InstalledTheme[];
    apply(id: string): void;
    clear?(): void;
}
type InstallResult = "installed" | "exists" | "cancelled" | "invalid" | "failed";
export type InstallLocalCss = (accountId: string, filename: string, css: Uint8Array) => Promise<InstallResult>;
type Sheet = { title: string; text: string; options: string[]; };
type Outcome = "applied" | "cancelled" | "stale" | "failed";

export function prepareCloudBaseTheme(themes: Partial<VencordInstalledThemeHost> | undefined) {
    if (typeof themes?.supported !== "function" || typeof themes.list !== "function" || typeof themes.apply !== "function") return;
    const supported = themes.supported.bind(themes);
    const list = themes.list.bind(themes);
    const apply = themes.apply.bind(themes);
    const clear = typeof themes.clear === "function" ? themes.clear.bind(themes) : undefined;

    function read(active: () => boolean) {
        if (!active() || !supported()) return;
        const rows = list();
        if (!Array.isArray(rows) || !active()) return;
        const installed = new Set<string>();
        let current: string | null = null;
        for (const row of rows) {
            if (!row || typeof row.id !== "string" || typeof row.active !== "boolean" || installed.has(row.id)) return;
            installed.add(row.id);
            if (!row.active) continue;
            if (current !== null || !readSunbirdThemeSelection([row.id])?.length) return;
            current = row.id;
        }
        return { current, installed };
    }

    return {
        read,
        apply(expected: string | null, id: string | null, active: () => boolean) {
            const latest = read(active);
            if (!latest || !active()) return "stale";
            if (latest.current !== expected) return "local_changed";
            if (id === expected) return "applied";
            if (id === null ? !clear : !latest.installed.has(id)) return "unavailable";
            if (id === null) clear!();
            else apply(id);
            return read(active)?.current === id ? "applied" : "unconfirmed";
        }
    };
}

export async function installVencordLocalThemes(
    files: readonly VencordSettingsFile[],
    accountId: string,
    install: InstallLocalCss,
    showSheet: (sheet: Sheet) => Promise<number>,
    active: () => boolean,
    reply: (message: string) => void
) {
    try {
        if (!active()) return;
        if (!Array.isArray(files) || files.length < 1 || files.length > 16) {
            return reply("Sélectionne jusqu’à 16 fichiers de thèmes CSS.");
        }
        const names = new Set<string>();
        let total = 0;
        for (const { filename, data } of files) {
            const destination = sunbirdThemeDestination(filename);
            if (!destination || filename.length > maxNativeSourceFilenameLength
                || !(data instanceof Uint8Array) || data.byteLength < 1 || data.byteLength > 1_048_576) {
                return reply("Vérifie les fichiers de thèmes CSS sélectionnés. Chaque thème peut peser jusqu’à 1 Mio.");
            }
            const name = destination.toLowerCase();
            total += data.byteLength;
            if (names.has(name) || total > 8_388_608) return reply("Choisis des thèmes distincts de 8 Mio au total maximum.");
            names.add(name);
        }
        const picked = await showSheet({
            title: "Installer les thèmes Vencord",
            text: ["Les thèmes compatibles seront ajoutés à la bibliothèque sans activation.", ...files.map(({ filename }) => filename)].join("\n"),
            options: ["Installer les thèmes sélectionnés", "Annuler"]
        });
        if (picked !== 0 || !active()) return;
        const counts = { installed: 0, exists: 0, invalid: 0, failed: 0 };
        for (const { filename, data } of files) {
            if (!active()) return;
            let result: InstallResult;
            try { result = await install(accountId, filename, data); }
            catch { result = "failed"; }
            if (!active() || result === "cancelled") return;
            counts[result]++;
        }
        reply([
            `${counts.installed} thème(s) installé(s).`,
            counts.exists && `${counts.exists} fichier(s) de même nom conservé(s).`,
            counts.invalid && `${counts.invalid} thème(s) incompatible(s).`,
            counts.failed && `${counts.failed} fichier(s) impossible(s) à enregistrer.`
        ].filter(Boolean).join(" "));
    } finally {
        if (Array.isArray(files)) for (const file of files) if (file?.data instanceof Uint8Array) file.data.fill(0);
    }
}

export function readVencordExportThemeSelection(data: unknown) {
    const { settings } = parseBackupObject(data);
    const enabledThemes: unknown = settings.enabledThemes;
    const malformed = enabledThemes !== undefined && (!Array.isArray(enabledThemes) || enabledThemes.length > MAX_THEMES);
    const files = Array.isArray(enabledThemes) && !malformed ? enabledThemes.map(sunbirdThemeDestination) : [];
    const ids = readSunbirdThemeSelection(files) ?? [];
    const online = [settings.themeLinks, settings.enabledThemeLinks].some(links => Array.isArray(links) && links.length);
    if (!malformed && !online && (!Array.isArray(enabledThemes) || !enabledThemes.length)) return;
    return { ids, malformed, online };
}

function displayName(name: unknown, fallback: string) {
    if (typeof name !== "string") return fallback;
    return name.slice(0, 100).replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029\uD800-\uDFFF]/gu, " ").trim() || fallback;
}

export function prepareVencordThemeImport(
    themes: Partial<VencordInstalledThemeHost> | undefined,
    selection: NonNullable<ReturnType<typeof readVencordExportThemeSelection>> & { baseThemeDisabled?: true; },
    active: () => boolean
) {
    const notes = [];
    const clearBaseTheme = selection.baseThemeDisabled === true && !selection.ids.length && !selection.malformed && !selection.online;
    if (selection.online) notes.push("La sélection utilise les fichiers déjà installés dans Sunbird.");
    if (selection.malformed) notes.push("La liste des thèmes locaux dans l’export est invalide.");
    if (!selection.ids.length && !clearBaseTheme) {
        if (!selection.malformed && !selection.online) notes.push("L’export ne référence aucun fichier de thème compatible.");
        return { kind: "unavailable" as const, preview: notes.join("\n") };
    }
    if (typeof themes?.supported !== "function" || typeof themes.list !== "function" || typeof themes.apply !== "function") {
        notes.push("Cette version de Sunbird ne permet pas de choisir un thème installé.");
        return { kind: "unavailable" as const, preview: notes.join("\n") };
    }
    const supported = themes.supported.bind(themes);
    const list = themes.list.bind(themes);
    const apply = themes.apply.bind(themes);
    const clear = typeof themes.clear === "function" ? themes.clear.bind(themes) : undefined;
    if (clearBaseTheme && !clear) {
        return { kind: "unavailable" as const, preview: "Cette version de Sunbird ne permet pas de désactiver le thème de base." };
    }

    function snapshot() {
        if (!active() || !supported()) return;
        const catalogue = list();
        const selected = catalogue.filter(theme => theme?.active === true);
        if (selected.length > 1 || (selected.length === 1 && typeof selected[0].id !== "string")) return;
        const activeId = selected[0]?.id;
        if (clearBaseTheme && activeId !== undefined && catalogue.filter(theme => theme?.id === activeId).length !== 1) return;
        const candidates = [];
        for (const id of selection.ids) {
            const matches = catalogue.filter(theme => theme?.id === id);
            if (matches.length === 1) candidates.push({ id, name: displayName(matches[0].name, id) });
        }
        if (!active()) return;
        return {
            activeId, candidates,
            activeName: selected.length ? displayName(selected[0].name, "Thème installé") : "Aucun thème installé actif"
        };
    }

    let before;
    try { before = snapshot(); } catch { }
    if (!before) {
        notes.push("Impossible de vérifier les thèmes installés sur cette version de Sunbird.");
        return { kind: "unavailable" as const, preview: notes.join("\n") };
    }
    const { activeId, activeName, candidates } = before;
    const missing = selection.ids.length - candidates.length;
    if (missing) notes.push(`${missing} référence(s) à un fichier absent du dossier des thèmes Sunbird.`);
    const choices: { id?: string; name: string; }[] = candidates.filter(({ id }) => id !== activeId);
    if (clearBaseTheme) {
        if (activeId === undefined) {
            return { kind: "unavailable" as const, preview: "Aucun thème de base n’est actif sur cet appareil." };
        }
        choices.push({ name: "Aucun thème de base" });
        notes.push("La sauvegarde n’active aucun thème de base. L’action conserve le QuickCSS local.");
    }
    if (!choices.length) {
        if (candidates.length) notes.push("Le thème de l’export déjà installé est actif.");
        else notes.push("Aucun thème de cet export n’est installé dans Sunbird.");
        return { kind: "unavailable" as const, preview: notes.join("\n") };
    }
    if (!clearBaseTheme) {
        notes.push(`${choices.length} thème(s) de l’export sont disponibles dans Sunbird. Tu peux choisir un seul thème de base.`);
        notes.push("Cette action active un fichier déjà installé dans Sunbird.");
    }

    return {
        kind: "ready" as const,
        preview: notes.join("\n"),
        async choose(showSheet: (sheet: Sheet) => Promise<number>, verifyAccount: () => boolean, verifyRevision?: () => Promise<boolean>): Promise<Outcome> {
            let chosen: typeof choices[number] | undefined;
            try {
                let offset = 0;
                while (verifyAccount() && active()) {
                    const visible = choices.slice(offset, offset + pageSize);
                    const options = visible.map(({ id }) => id === undefined ? "Désactiver le thème de base" : `Activer ${id}`);
                    const previous = offset ? options.push("Page précédente") - 1 : -1;
                    const next = offset + pageSize < choices.length ? options.push("Page suivante") - 1 : -1;
                    const picked = await showSheet({
                        title: "Thèmes déjà installés",
                        text: [`Thème de base actuel · ${activeName}`, ...visible.map(({ id, name }) => !id || name === id ? name : `${name} (${id})`)].join("\n"),
                        options: [...options, "Annuler"]
                    });
                    if (!active()) return "cancelled";
                    if (previous !== -1 && picked === previous) { offset -= pageSize; continue; }
                    if (next !== -1 && picked === next) { offset += pageSize; continue; }
                    chosen = Number.isSafeInteger(picked) ? visible[picked] : undefined;
                    break;
                }
                if (!chosen || !verifyAccount() || !active()) return "cancelled";
            } catch {
                return active() ? "failed" : "cancelled";
            }
            if (verifyRevision && !await verifyRevision()) return "cancelled";
            try {
                if (!verifyAccount() || !active()) return "cancelled";
                // The native API exposes no conditional theme setter. Revalidate immediately
                // before this independent action and never force a rollback over another edit.
                const current = snapshot();
                const { id, name } = chosen;
                if (!current || current.activeId !== activeId || current.activeName !== activeName
                    || (id !== undefined && !current.candidates.some(theme => theme.id === id && theme.name === name))) return "stale";
                if (id !== undefined) apply(id);
                else clear?.();
                if (!active()) return "cancelled";
                const applied = snapshot();
                return applied && applied.activeId === id ? "applied" : "failed";
            } catch {
                return active() ? "failed" : "cancelled";
            }
        }
    };
}
