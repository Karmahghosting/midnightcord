/* SPDX-License-Identifier: GPL-3.0-or-later */

import { registerMessageFetchTimer } from "./message-fetch-timer.mts";

const preferences = typeof MIDNIGHTCORD_SUNBIRD_MESSAGE_FETCH_TIMER === "undefined" ? undefined : MIDNIGHTCORD_SUNBIRD_MESSAGE_FETCH_TIMER;
registerMessageFetchTimer(phoenix, preferences)?.refresh();
