/*
 * Midnightcord FindReply for the Sunbird plugin API.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { registerFindReply } from "./find-reply.mts";

const preferences = typeof MIDNIGHTCORD_SUNBIRD_FIND_REPLY === "undefined" ? undefined : MIDNIGHTCORD_SUNBIRD_FIND_REPLY;
registerFindReply(phoenix, preferences);
