/*
 * Midnightcord MemberCount for the Sunbird plugin API.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { registerMemberCount } from "./member-count.mts";

const preferences = typeof MIDNIGHTCORD_SUNBIRD_MEMBER_COUNT === "undefined" ? undefined : MIDNIGHTCORD_SUNBIRD_MEMBER_COUNT;
registerMemberCount(phoenix, preferences);
