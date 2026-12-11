/* SPDX-License-Identifier: GPL-3.0-or-later */

/** @typedef {"user" | "display" | "nick" | "friend" | "custom"} NameKind */
/** @typedef {{ prefix: string; suffix: string; names: NameKind[] }} NamePart */

const kinds = new Set(["user", "display", "nick", "friend", "custom"]);
const affix = /^[\p{S}\p{P}]{0,3}(?![\s\S])/u;

/** @param {unknown} value @param {number} limit @returns {value is string} */
export function isSafeAuthorNameText(value, limit) {
    return typeof value === "string" && value.length <= limit && !/[\p{Cc}\p{Bidi_Control}\uD800-\uDFFF\u2028\u2029]/u.test(value);
}

/** @param {unknown} value @returns {NamePart[] | undefined} */
export function parseAuthorNameTemplate(value) {
    if (!isSafeAuthorNameText(value, 256)) return;
    const text = value.trim();
    if (!text) return;
    /** @type {NamePart[]} */
    const parts = [];
    let end = 0;
    for (const match of text.matchAll(/([^\s{}]*)\{([^{}]+)\}([^\s{}]*)/gu)) {
        const [full, prefix, source, suffix] = match;
        const gap = text.slice(end, match.index);
        if (gap.trim() || (parts.length && !gap) || parts.length === 4
            || prefix.length > 3 || suffix.length > 3 || !affix.test(prefix) || !affix.test(suffix)) return;
        const names = source.split(",").map(item => item.trim());
        if (names.length > 5 || names.some(item => !kinds.has(item))) return;
        parts.push({ prefix, suffix, names: /** @type {NameKind[]} */ (names) });
        end = match.index + full.length;
    }
    if (parts.length && end === text.length) return parts;
}

/** @param {unknown} value @returns {value is string} */
export function isAuthorNameTemplate(value) {
    return value === "" || parseAuthorNameTemplate(value) !== undefined;
}

/** @param {unknown} value @returns {value is string} */
export function isAuthorNameSeparator(value) {
    return isSafeAuthorNameText(value, 16);
}
