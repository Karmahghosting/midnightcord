/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import * as stateModule from "../../src/midnightcordplugins/messageReminders/state.js";
import type { Reminder } from "../../src/midnightcordplugins/messageReminders/state.js";

import { decodeSunbirdCloudText, encodeSunbirdText } from "./cloud-crypto.mts";
import { isSnowflake } from "./portable-settings.mjs";

const fallback: Pick<typeof stateModule, "MAX_DELAY" | "MAX_REMINDERS" | "readReminders" | "storageKey"> | undefined = Reflect.get(stateModule, "default");
const { MAX_DELAY, MAX_REMINDERS, readReminders, storageKey } = fallback ?? stateModule;
export const reminderBackupLimit = 8 * 1024 * 1024;

function withoutMessageText(reminder: Reminder): Reminder {
    const { id, channelId, messageId, guildId, dueAt, createdAt, notifiedAt } = reminder;
    return { id, channelId, messageId, guildId, dueAt, createdAt, notifiedAt, author: "", preview: "" };
}

export function readReminderBackup(bytes: Uint8Array, account: string, now: number): Reminder[] | undefined {
    if (bytes.length === 0 || bytes.length > reminderBackupLimit) return;
    let entries: unknown;
    try { entries = JSON.parse(decodeSunbirdCloudText(bytes))?.dataStore; }
    catch { return; }
    if (!Array.isArray(entries)) return;
    const key = storageKey(account);
    const matches = entries.filter(entry => Array.isArray(entry) && entry[0] === key);
    if (matches.length !== 1 || matches[0].length !== 2) return;
    const data = matches[0][1];
    if (!data || !Array.isArray(data.reminders) || data.reminders.length > MAX_REMINDERS) return;
    const records = readReminders(data);
    if (records.length !== data.reminders.length || data.version !== 1
        || records.some(reminder => reminder.dueAt > now + MAX_DELAY || !isSnowflake(reminder.channelId)
            || !isSnowflake(reminder.messageId) || (reminder.guildId !== null && !isSnowflake(reminder.guildId)))) return;
    return records.map(withoutMessageText);
}

export function encodeReminderBackup(records: readonly Reminder[], account: string) {
    return encodeSunbirdText(JSON.stringify({
        dataStore: [[storageKey(account), { version: 1, reminders: records.map(withoutMessageText) }]]
    }), 128 * 1024);
}

export function planReminderImport(existing: readonly Reminder[], incoming: readonly Reminder[], now: number) {
    const messageKey = (reminder: Reminder) => reminder.channelId + ":" + reminder.messageId;
    const messages = new Set(existing.map(messageKey));
    const ids = new Set(existing.map(reminder => reminder.id));
    const additions = incoming.filter(reminder => !messages.has(messageKey(reminder)));
    if (existing.length + additions.length > MAX_REMINDERS) return;
    let sequence = 0;
    const newRecords = additions.map(reminder => {
        let { id } = reminder;
        if (ids.has(id)) {
            do id = "import-" + ++sequence;
            while (ids.has(id));
        }
        ids.add(id);
        const notifiedAt = reminder.notifiedAt ?? (reminder.dueAt <= now ? now : null);
        return { ...reminder, id, notifiedAt };
    });
    return {
        added: newRecords.length,
        existing: incoming.length - newRecords.length,
        reminders: [...existing, ...newRecords].sort((a, b) => a.dueAt - b.dueAt)
    };
}
