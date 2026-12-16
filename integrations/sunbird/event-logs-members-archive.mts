/* SPDX-License-Identifier: GPL-3.0-or-later */

import type { MessageLogArchiveStorage } from "./message-logger-archive.mts";
import { isSnowflake } from "./portable-settings.mjs";

export type MemberEventStamp = { id: string; at: number; } & ({ kind: "joined"; joinedAt: number; } | { kind: "left"; });
export type MemberHistoryGuild = { guildId: string; entries: MemberEventStamp[]; };
export type MemberHistory = { original?: string; guilds: MemberHistoryGuild[]; pruned: boolean; };
export type MemberHistoryStorage = Pick<MessageLogArchiveStorage, "get" | "set" | "delete">;

export const membersPerHistory = 48;
export const memberHistoryLifetimeMs = 24 * 60 * 60_000;
const guildsPerAccount = 8;
const maxLength = 64 * 1024;
const maxDate = 8_640_000_000_000_000;
const skew = 5_000;
const maxJoinDelay = 30 * 60_000;

export function memberHistoryKey(accountId: string) { return `midnightcord.event-logs-members.v1:${accountId}`; }

function timestamp(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= maxDate;
}

function stamp(value: unknown, now: number): MemberEventStamp | undefined {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const { id, at, kind, joinedAt } = value as Record<string, unknown>;
    if (!isSnowflake(id) || !timestamp(at) || at > now + skew) return;
    const fields = Object.keys(value).length;
    if (kind === "left" && fields === 3) return { id, at, kind };
    if (kind === "joined" && fields === 4 && timestamp(joinedAt) && joinedAt >= at - maxJoinDelay && joinedAt <= at + skew) {
        return { id, at, kind, joinedAt };
    }
}

export function memberStampKey({ id, at, kind }: MemberEventStamp) { return `${id}:${at}:${kind}`; }

export function readMemberHistory(original: unknown, accountId: string, now: number): MemberHistory | undefined {
    if (!timestamp(now) || !isSnowflake(accountId)) return;
    if (original === undefined) return { guilds: [], pruned: false };
    if (typeof original !== "string" || original.length > maxLength) return;
    try {
        const document = JSON.parse(original);
        if (!document || document.version !== 1 || document.accountId !== accountId || !Array.isArray(document.guilds)
            || Object.keys(document).length !== 3 || document.guilds.length > guildsPerAccount) return;
        const seenGuilds = new Set<string>();
        const guilds: MemberHistoryGuild[] = [];
        let pruned = false;
        for (const guild of document.guilds) {
            if (!guild || !isSnowflake(guild.guildId) || seenGuilds.has(guild.guildId) || !Array.isArray(guild.entries)
                || Object.keys(guild).length !== 2 || !guild.entries.length || guild.entries.length > membersPerHistory) return;
            seenGuilds.add(guild.guildId);
            const entries: MemberEventStamp[] = [];
            const seenEntries = new Set<string>();
            for (const stored of guild.entries) {
                const entry = stamp(stored, now);
                if (!entry || entry.id === accountId) return;
                const key = memberStampKey(entry);
                if (seenEntries.has(key)) return;
                seenEntries.add(key);
                if (entry.at + memberHistoryLifetimeMs <= now) pruned = true;
                else entries.push(entry);
            }
            if (entries.length) guilds.push({ guildId: guild.guildId, entries: entries.sort((a, b) => b.at - a.at) });
        }
        return { original, guilds, pruned };
    } catch { }
}

export function writeMemberHistory(storage: MemberHistoryStorage, accountId: string, history: MemberHistory,
    guilds: MemberHistoryGuild[], stillAllowed: () => boolean
) {
    const key = memberHistoryKey(accountId);
    const value = guilds.length ? JSON.stringify({ version: 1, accountId, guilds }) : undefined;
    if (value !== undefined && value.length > maxLength) throw new Error("Member history exceeds its size limit");
    if (storage.get(key) !== history.original || !stillAllowed()) throw new Error("Member history changed");
    if (value !== history.original) {
        if (value === undefined) storage.delete(key);
        else storage.set(key, value);
    }
    if (storage.get(key) !== value) throw new Error("Member history could not be written");
    return { original: value, guilds, pruned: false };
}

export function archiveMemberEvent(history: MemberHistory, guildId: string, event: MemberEventStamp, now: number) {
    const key = memberStampKey(event);
    const previous = history.guilds.find(guild => guild.guildId === guildId)?.entries ?? [];
    const elapsed = (entry: MemberEventStamp) => entry.at + memberHistoryLifetimeMs <= now;
    const entries = [event, ...previous.filter(entry => memberStampKey(entry) !== key)]
        .filter(entry => !elapsed(entry)).sort((a, b) => b.at - a.at).slice(0, membersPerHistory);
    const others = history.guilds.filter(guild => guild.guildId !== guildId)
        .map(guild => ({ guildId: guild.guildId, entries: guild.entries.filter(entry => !elapsed(entry)) }))
        .filter(guild => guild.entries.length);
    return (entries.length ? [{ guildId, entries }, ...others] : others).slice(0, guildsPerAccount);
}
