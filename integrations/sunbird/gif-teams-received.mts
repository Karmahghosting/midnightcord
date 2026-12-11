/*
 * Recipient-side organization of Midnightcord Teams GIF collections.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { TeamDetail, TeamMember } from "../../src/midnightcordplugins/gifTeams/types.js";

function isMemberId(value: unknown): value is string {
    return typeof value === "string" && value.length === 24 && !/[^A-Za-z0-9_-]/.test(value);
}

function collectionTime(timestamp: string) {
    const time = Date.parse(timestamp);
    return Number.isFinite(time) && new Date(time).toISOString() === timestamp ? time : -Infinity;
}

export function getReceivedGifMembers(team: TeamDetail, viewerId: string | null | undefined): TeamMember[] {
    if (!isMemberId(viewerId) || !team.members.some(member => member.id === viewerId)) return [];

    const ranked = team.members
        .filter(member => member.id !== viewerId && isMemberId(member.id) && (member.mode === "auto" || member.mode === "manual")
            && Number.isSafeInteger(member.gifCount) && member.gifCount > 0)
        .map(member => ({ member, timestamp: collectionTime(member.updatedAt) }))
        .sort((a, b) => {
            if (a.timestamp !== b.timestamp) return a.timestamp > b.timestamp ? -1 : 1;
            if (a.member.id === b.member.id) return 0;
            return a.member.id < b.member.id ? -1 : 1;
        });
    const seen = new Set<string>();
    const senders: TeamMember[] = [];
    for (const { member } of ranked) {
        if (seen.has(member.id)) continue;
        seen.add(member.id);
        senders.push(member);
    }
    return senders;
}
