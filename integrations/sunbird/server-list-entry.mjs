/*
 * Midnightcord ServerListIndicators for the Sunbird plugin API.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { registerServerListIndicators } from "./server-list-indicators.mts";

/** @param {unknown} result */
function countRows(result) {
    return Array.isArray(result) ? result.length : null;
}

if (typeof phoenix.discord?.command === "function") {
    registerServerListIndicators({
        ui: phoenix.ui,
        settings: phoenix.settings,
        sleep: milliseconds => phoenix.sleep(milliseconds),
        onAccountSwitch: listener => phoenix.onAccountSwitch(listener),
        onUnload: cleanup => phoenix.onUnload(cleanup),
        async getOnlineFriendCount() {
            return countRows(await phoenix.discord.command("list_relationships", { filter: "online" }));
        },
        async getServerCount() {
            return countRows(await phoenix.discord.command("list_guilds", {}));
        }
    })?.refresh();
}
