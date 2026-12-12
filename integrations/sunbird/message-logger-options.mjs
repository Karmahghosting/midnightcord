/* SPDX-License-Identifier: GPL-3.0-or-later */

export const messageLoggerPageSizes = Object.freeze([3, 5, 10, 20]);

/** @param {unknown} value @returns {value is number} */
export function isMessageLoggerPageSize(value) {
    return messageLoggerPageSizes.some(size => size === value);
}
