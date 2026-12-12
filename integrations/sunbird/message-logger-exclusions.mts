/* SPDX-License-Identifier: GPL-3.0-or-later */

import { isSnowflake } from "./portable-settings.mjs";

export const messageLoggerExclusionFields = [
    { key: "ignoreUsers", label: "Auteurs à exclure" },
    { key: "ignoreChannels", label: "Salons ou catégories à exclure" },
    { key: "ignoreGuilds", label: "Serveurs à exclure" }
] as const;

export type MessageLoggerExclusionKey = typeof messageLoggerExclusionFields[number]["key"];

export const messageLoggerMaxExcludedIds = 40;
export const messageLoggerMaxExclusionLength = messageLoggerMaxExcludedIds * 22;

export function parseMessageLoggerExclusions(value: unknown) {
    if (typeof value !== "string" || value.length > messageLoggerMaxExclusionLength || /[^0-9, \t\r\n]/u.test(value)) return;
    const trimmed = value.trim();
    const ids = trimmed ? trimmed.split(",").map(id => id.trim()) : [];
    if (ids.length > messageLoggerMaxExcludedIds || !ids.every(isSnowflake)) return;
    const ordered = [...new Set(ids)].sort();
    return { ids: new Set(ordered), value: ordered.join(", ") };
}
