/*
 * Midnightcord ChannelBadges for the Sunbird plugin API.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { registerChannelBadges } from "./channel-badges.mts";

const preferences = typeof MIDNIGHTCORD_SUNBIRD_CHANNEL_BADGES === "undefined" ? undefined : MIDNIGHTCORD_SUNBIRD_CHANNEL_BADGES;
registerChannelBadges(phoenix, preferences)?.refresh();
