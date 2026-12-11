/* SPDX-License-Identifier: GPL-3.0-or-later */

export const encryptedMessageIterations = Object.freeze([100_000, 200_000, 310_000, 600_000]);
export const defaultEncryptedMessageIterations = 200_000;

/** @param {unknown} value @returns {value is number} */
export function isEncryptedMessageIterations(value) {
    return typeof value === "number" && encryptedMessageIterations.includes(value);
}
