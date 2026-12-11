/*
 * Midnightcord MessageNotifier for the Sunbird plugin API.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { registerMessageNotifier } from "./message-notifier.mts";

const preferences = typeof MIDNIGHTCORD_SUNBIRD_MESSAGE_NOTIFIER === "undefined" ? undefined : MIDNIGHTCORD_SUNBIRD_MESSAGE_NOTIFIER;
registerMessageNotifier(phoenix, preferences);
