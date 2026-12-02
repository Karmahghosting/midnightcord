/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

export interface UpdateEntry {
    hash: string;
    author: string;
    message: string;
    releaseNotes?: string;
    releaseUrl?: string;
}
