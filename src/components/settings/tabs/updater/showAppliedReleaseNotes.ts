/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import * as DataStore from "@api/DataStore";
import { UpdateLogger } from "@utils/updater";

import { openReleaseNotesModal } from "./ReleaseNotes";

declare const VERSION: string;

const installedTag = "v" + VERSION;
const seenKey = "Midnightcord_ReleaseNotesSeen:" + installedTag;
let startupTask: Promise<void> | undefined;

async function showOnce() {
    if (IS_WEB || IS_UPDATER_DISABLED) return;

    let dismissed: Promise<void> | undefined;
    try {
        if (await DataStore.get<boolean>(seenKey)) return;

        const result = await VencordNative.updater.getReleaseNotes();
        if (!result.ok) throw result.error;
        const entry = result.value;
        if (entry?.hash !== installedTag) return;

        // Opening and claiming the note in one transaction prevents duplicate popups across windows.
        await DataStore.update<boolean>(seenKey, seen => {
            if (seen) return true;

            let onClose!: () => void;
            const closed = new Promise<void>(resolve => { onClose = resolve; });
            if (!openReleaseNotesModal(entry, onClose)) return false;

            dismissed = closed;
            return true;
        });
    } catch (error) {
        UpdateLogger.warn("Could not show installed release notes", error);
    }

    await dismissed;
}

export function showAppliedReleaseNotes(): Promise<void> {
    return startupTask ??= showOnce();
}
