/* SPDX-License-Identifier: GPL-3.0-or-later */

/** @param {unknown} value @param {number} limit @returns {value is string} */
function isSignatureText(value, limit) {
    return typeof value === "string" && value.length <= limit && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\uD800-\uDFFF]/u.test(value);
}

/** @param {unknown} value @returns {value is string} */
export function isSignatureName(value) {
    return isSignatureText(value, 256);
}

/** @param {unknown} value @returns {value is string} */
export function isSignatureHeader(value) {
    return isSignatureText(value, 32);
}
