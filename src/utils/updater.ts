/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Settings } from "@api/Settings";
import type { UpdateEntry } from "@shared/updateInfo";

import { Logger } from "./Logger";
import { IpcRes } from "./types";

export const UpdateLogger = /* #__PURE__ */ new Logger("Updater", "white");
export let isOutdated = false;
export const isNewer = false;
export let updateError: any;
export let changes: UpdateEntry[] = [];

async function Unwrap<T>(promise: Promise<IpcRes<T>>): Promise<T> {
    const result = await promise;
    if (result.ok) return result.value as T;
    updateError = result.error;
    throw result.error;
}

export async function checkForUpdates(): Promise<boolean> {
    changes = await Unwrap(VencordNative.updater.getUpdates());
    return (isOutdated = changes.length > 0);
}

export async function update(expectedTag?: string): Promise<boolean> {
    if (expectedTag === undefined && !isOutdated) return true;
    return Unwrap(VencordNative.updater.update(expectedTag));
}

export async function rebuild(expectedTag?: string): Promise<boolean> {
    const staged = await Unwrap(VencordNative.updater.rebuild(expectedTag));
    if (staged) isOutdated = false;
    return staged;
}

export const getRepo = () => Unwrap(VencordNative.updater.getRepo());

export async function stageAutomaticUpdate(): Promise<boolean> {
    if (IS_WEB || IS_UPDATER_DISABLED || Settings.disableAutoUpdate) return false;

    try {
        if (!await checkForUpdates()) return false;
        if (!await update()) return false;
        const staged = await rebuild();
        if (staged) UpdateLogger.info("Update verified and staged for the next launch.");
        return staged;
    } catch (error) {
        UpdateLogger.error("Automatic GitHub update failed", error);
        return false;
    }
}

export async function maybePromptToUpdate(_confirmMessage: string, checkForDev = false) {
    if (IS_WEB || IS_UPDATER_DISABLED || Settings.disableAutoUpdate) return;
    if (checkForDev && IS_DEV) return;

    try {
        if (!await checkForUpdates()) return;
        if (await update()) await rebuild();
    } catch (error) {
        UpdateLogger.error(error);
        alert("La vérification des mises à jour a échoué. Vérifie ta connexion ou réinstalle Midnightcord.");
    }
}
