/* SPDX-License-Identifier: GPL-3.0-or-later */

export const autoZipperDefaultExtensions = ".psd,.blend,.exe,.dmg,.app,.apk,.iso";

/** Parse the Classic comma-separated list used by AutoZipper's optional filter.
 * @param {unknown} value
 * @returns {Set<string> | undefined}
 */
export function parseAutoZipperExtensions(value) {
    if (typeof value !== "string" || value.length > 512) return;
    const tokens = value.toLowerCase().split(",").map(token => token.trim()).filter(Boolean);
    if (tokens.length > 32 || tokens.some(token => !/^\.?[\p{L}0-9][\p{L}0-9_+-]{0,15}$/u.test(token))) return;
    return new Set(tokens.map(token => token.startsWith(".") ? token : "." + token));
}
