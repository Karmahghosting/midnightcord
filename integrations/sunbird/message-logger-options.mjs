/* SPDX-License-Identifier: GPL-3.0-or-later */

export const messageLoggerPageSizes = Object.freeze([3, 5, 10, 20]);
export const messageLoggerDefaultCacheLimit = 128;
export const messageLoggerCacheLimits = Object.freeze([32, 64, messageLoggerDefaultCacheLimit]);

/** @param {unknown} value @returns {value is number} */
export function isMessageLoggerPageSize(value) {
    return messageLoggerPageSizes.some(size => size === value);
}

/** @param {unknown} value @returns {value is number} */
export function isMessageLoggerCacheLimit(value) {
    return messageLoggerCacheLimits.some(limit => limit === value);
}
