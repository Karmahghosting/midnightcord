/* SPDX-License-Identifier: GPL-3.0-or-later */

const maxKeywords = 32;
const maxKeywordLength = 80;
const unsafeText = /[\p{Cc}\p{Bidi_Control}\uD800-\uDFFF\u2028\u2029]/u;

/** @param {unknown} value */
export function parseSmartPingKeywords(value) {
    if (typeof value !== "string" || value.length > 1024 || unsafeText.test(value)) return;
    const parts = value.split(",");
    if (parts.length > maxKeywords) return;
    const valid = parts.map(part => part.trim().toLowerCase()).filter(Boolean);
    if (valid.every(part => part.length <= maxKeywordLength)) return new Set(valid);
}

/** @param {unknown} value @returns {value is string} */
export function isPortableSmartPingKeywords(value) {
    return parseSmartPingKeywords(value) !== undefined;
}
