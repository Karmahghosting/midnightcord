/* SPDX-License-Identifier: GPL-3.0-or-later */

export const urlHighlighterLimits = { rules: 24, patternLength: 128, serializedLength: 6_144, companionBytes: 10 * 1024 };
export const urlPatternField = {
    plugin: "UrlHighlighter", option: "patterns", key: "urlHighlighterPatterns",
    label: "Motifs de liens UrlHighlighter",
    /** @param {unknown} value */
    validateText(value) {
        return typeof value === "string" && readNativeUrlPatterns(value) !== undefined && fitsCompanionEnvelope(value);
    }
};

const hexColor = /^#[\da-f]{6}(?![\s\S])/i;
const forbiddenPatternCharacters = /[\p{Cc}\p{Cf}\p{Surrogate}]/u;

/** @param {unknown} value */
function readUrlPatternRow(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)
        || !Object.hasOwn(value, "pattern") || !Object.hasOwn(value, "color")) return;
    const { pattern, color } = /** @type {{ pattern?: unknown, color?: unknown }} */ (value);
    if (typeof pattern !== "string" || pattern.length > urlHighlighterLimits.patternLength || forbiddenPatternCharacters.test(pattern)
        || typeof color !== "string" || !hexColor.test(color)) return;
    return { pattern: pattern.trim(), color: color.toLowerCase() };
}

/** @param {unknown} value */
export function readClassicUrlPatterns(value) {
    if (!Array.isArray(value) || value.length > urlHighlighterLimits.rules) return;
    const rows = [];
    for (const raw of value) {
        const row = readUrlPatternRow(raw);
        if (!row || Object.keys(raw).some(key => key !== "pattern" && key !== "color")) return;
        const pattern = row.pattern.toLowerCase();
        if (pattern.length > urlHighlighterLimits.patternLength) return;
        rows.push({ pattern, color: row.color });
    }
    const serialized = JSON.stringify(rows);
    if (serialized.length <= urlHighlighterLimits.serializedLength && fitsCompanionEnvelope(serialized)) return { rows, serialized };
}

/** @param {unknown} value */
export function readNativeUrlPatterns(value) {
    if (typeof value !== "string" || value.length > urlHighlighterLimits.serializedLength) return;
    try { return readClassicUrlPatterns(JSON.parse(value)); } catch { }
}

/** @param {string} serialized */
function fitsCompanionEnvelope(serialized) {
    // The companion nests the native JSON as a UTF-8 string inside its preferences envelope.
    let remaining = urlHighlighterLimits.companionBytes;
    for (const character of JSON.stringify(serialized)) {
        const code = character.codePointAt(0) ?? 0;
        if (code <= 0x7f) remaining -= 1;
        else if (code <= 0x7ff) remaining -= 2;
        else if (code <= 0xffff) remaining -= 3;
        else remaining -= 4;
        if (remaining < 0) return false;
    }
    return true;
}

/** @param {unknown} backup */
export function readClassicUrlPatternSetting(backup) {
    const outer = record(backup);
    const settings = outer && Object.hasOwn(outer, "settings") ? record(outer.settings) : outer;
    const plugin = record(record(settings?.plugins)?.[urlPatternField.plugin]);
    if (plugin && Object.hasOwn(plugin, urlPatternField.option)) return { incoming: readClassicUrlPatterns(plugin[urlPatternField.option]) };
}

/** @param {unknown} value @returns {Record<string, unknown> | undefined} */
function record(value) {
    if (value !== null && typeof value === "object" && !Array.isArray(value)) return /** @type {Record<string, unknown>} */ (value);
}
