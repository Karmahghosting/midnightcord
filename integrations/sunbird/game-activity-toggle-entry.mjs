/* SPDX-License-Identifier: GPL-3.0-or-later */

import { registerGameActivityToggle } from "./game-activity-toggle.mts";

const preferences = typeof MIDNIGHTCORD_SUNBIRD_GAME_ACTIVITY_TOGGLE === "undefined"
    ? undefined : MIDNIGHTCORD_SUNBIRD_GAME_ACTIVITY_TOGGLE;
registerGameActivityToggle(phoenix, preferences);