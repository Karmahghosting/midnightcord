/*
 * Portable filename options shared with the Rust desktop suite.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

export const filenameDateTokens = /YYYY|MM|DD|HH|mm|ss|SSS/g;

/** @param {unknown} value @returns {value is string} */
export function isSafeFilenameStem(value) {
    return typeof value === "string" && value.length >= 1 && value.length <= 64
        && /^[\p{L}\p{M}\p{N}_][\p{L}\p{M}\p{N}_. -]*(?![\s\S])/u.test(value)
        && !/[ .](?![\s\S])/u.test(value)
        && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(value);
}

/** @param {unknown} value @returns {value is number} */
export function isFilenameRandomLength(value) {
    return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 32;
}

/** @param {unknown} value @returns {value is string} */
export function isFilenameDateFormat(value) {
    return typeof value === "string" && value.length <= 64
        && isSafeFilenameStem(value.replace(filenameDateTokens, token => "0".repeat(token.length)));
}

/** @param {number} value */
export function isFilenameMethod(value) {
    return Number.isInteger(value) && value >= 0 && value <= 3;
}
