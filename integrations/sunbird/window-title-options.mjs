/* SPDX-License-Identifier: GPL-3.0-or-later */

export const maxWindowCaptionBrandLength = 64;

/** @param {unknown} value */
export function isWindowCaptionBrand(value) {
    return typeof value === "string" && value.length <= maxWindowCaptionBrandLength
        && !/[\p{Cc}\p{Bidi_Control}\uD800-\uDFFF\u2028\u2029]/u.test(value)
        && !value.trim().endsWith(" - Discord");
}
