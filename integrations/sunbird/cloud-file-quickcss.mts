/*
 * Plan a local QuickCSS restore from a Midnightcord or Vencord export.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import * as migrationEngine from "../../src/midnightcordplugins/vencordMigration/engine.ts";
import { decodeSunbirdCloudText } from "./cloud-crypto.mjs";
import type { SunbirdQuickCssHost } from "./cloud-direct-css.mjs";
import { maxSunbirdCloudQuickCssBytes } from "./cloud-json-client.mjs";

const { MAX_JSON_BYTES, parseBackupObject } =
    (Reflect.get(migrationEngine, "default") as typeof migrationEngine | undefined) ?? migrationEngine;

export const maxVencordExportBytes = MAX_JSON_BYTES;
const maxPreviewLength = 1_200;

function normalizeCss(value: string) {
    let bytes = 0;
    for (const character of value) {
        const code = character.codePointAt(0)!;
        if (code === 0 || (code >= 0xd800 && code <= 0xdfff)) throw new Error("Le QuickCSS contient des caractères invalides.");
        if (code <= 0x7f) bytes += 1;
        else if (code <= 0x7ff) bytes += 2;
        else if (code <= 0xffff) bytes += 3;
        else bytes += 4;
        if (bytes > maxSunbirdCloudQuickCssBytes) throw new Error("Le QuickCSS dépasse 256 Kio en UTF-8.");
    }

    const css = value.replace(/^\uFEFF/, "");
    return css.trim() ? css : "";
}

export function isQuickCssOnlyExport(data: unknown): data is { quickCss: string; } {
    return data !== null && typeof data === "object" && !Array.isArray(data) && Object.hasOwn(data, "quickCss")
        && Object.keys(data).length === 1 && typeof (data as { quickCss: unknown; }).quickCss === "string";
}

export function readVencordExportQuickCss(data: unknown): string | undefined {
    if (data === null || typeof data !== "object" || !Object.hasOwn(data, "quickCss")) return;
    if (isQuickCssOnlyExport(data)) return normalizeCss(data.quickCss);
    return normalizeCss(parseBackupObject(data).quickCss);
}

export type VencordSettingsFile = { filename: string; data: Uint8Array; };

export function readVencordInstallationFiles(files: readonly VencordSettingsFile[]) {
    if (!Array.isArray(files) || files.length < 1 || files.length > 2) throw new Error("Fichiers Vencord invalides.");
    let configuration: Uint8Array | undefined;
    let stylesheet: Uint8Array | undefined;
    let total = 0;
    for (const { filename, data } of files) {
        if (typeof filename !== "string" || !(data instanceof Uint8Array)) throw new Error("Fichier Vencord illisible.");
        total += data.byteLength;
        if (total > maxVencordExportBytes) throw new Error("Les fichiers Vencord dépassent 8 Mio.");
        const name = filename.toLowerCase();
        if (name === "settings.json" && !configuration && data.byteLength) configuration = data;
        else if (name === "quickcss.css" && !stylesheet && data.byteLength <= maxSunbirdCloudQuickCssBytes) stylesheet = data;
        else throw new Error("Sélectionne settings.json et, si tu le souhaites, quickCss.css.");
    }
    if (!configuration) throw new Error("Le fichier settings.json est requis.");

    const source = JSON.parse(decodeSunbirdCloudText(configuration).replace(/^\uFEFF/, ""));
    const { settings } = parseBackupObject(source);
    if (!stylesheet) return source;
    if (Object.hasOwn(source, "quickCss")) throw new Error("Deux feuilles QuickCSS ont été sélectionnées.");
    return {
        settings,
        quickCss: normalizeCss(decodeSunbirdCloudText(stylesheet)),
        ...(Object.hasOwn(source, "dataStore") && { dataStore: source.dataStore })
    };
}

type ApplyOutcome = "applied" | "stale" | "failed";
type RollbackOutcome = "restored" | "stale" | "failed";

type QuickCssPlan = {
    kind: "ready";
    preview: string;
    isUnchanged(): boolean;
    apply(): ApplyOutcome;
    rollback(): RollbackOutcome;
};

function previewQuickCss(css: string) {
    if (!css) return "L’export contient une feuille vide. Ce choix effacera le QuickCSS enregistré.";
    const excerpt = css.slice(0, maxPreviewLength).replace(/[\p{Bidi_Control}\p{Cc}\uD800-\uDFFF]/gu,
        character => "\n\r\t".includes(character) ? character : "�");
    const heading = css.length > maxPreviewLength ? "Début de la feuille importée" : "Feuille importée";
    return "Cette feuille remplacera ton QuickCSS enregistré.\n\n" + heading + "\n\n" + excerpt;
}

export function prepareVencordQuickCssImport(
    themes: Partial<SunbirdQuickCssHost> | undefined,
    css: string,
    active: () => boolean,
    accountId?: string
): QuickCssPlan | { kind: "unsupported" | "unchanged" | "failed"; } {
    if (typeof themes?.supported !== "function" || typeof themes.quickCss !== "function"
        || typeof themes.setQuickCss !== "function") return { kind: "unsupported" };

    const supported = themes.supported.bind(themes);
    const read = themes.quickCss.bind(themes);
    const write = themes.setQuickCss.bind(themes);

    let previous: string;
    let next: string;
    try {
        if (!active()) return { kind: "failed" };
        if (!supported()) return { kind: "unsupported" };
        next = normalizeCss(css);
        previous = read();
        if (typeof previous !== "string" || !active()) return { kind: "failed" };
    } catch {
        return { kind: "failed" };
    }
    if ((previous.trim() ? previous : "") === next) return { kind: "unchanged" };

    function replace(expected: string, value: string): ApplyOutcome {
        try {
            if (!active() || !supported() || read() !== expected || !active()) return "stale";
            const applied = write(value, expected, accountId);
            if (!active()) return "stale";
            const current = read();
            if (!active()) return "stale";
            if (current !== value) return current === expected ? "failed" : "stale";
            return applied ? "applied" : "stale";
        } catch {
            return "failed";
        }
    }

    let attempted = false;
    let applied = false;
    return {
        kind: "ready",
        preview: previewQuickCss(next),
        isUnchanged() {
            try { return !attempted && active() && supported() && read() === previous && active(); }
            catch { return false; }
        },
        apply() {
            if (attempted) return "stale";
            attempted = true;
            const outcome = replace(previous, next);
            applied = outcome === "applied";
            return outcome;
        },
        rollback() {
            if (!applied) return "stale";
            const outcome = replace(next, previous);
            if (outcome !== "applied") return outcome;
            applied = false;
            return "restored";
        }
    };
}
