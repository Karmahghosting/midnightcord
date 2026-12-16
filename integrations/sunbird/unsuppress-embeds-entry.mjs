/* SPDX-License-Identifier: GPL-3.0-or-later */

import { registerOwnUnsuppressEmbeds, registerUnsuppressEmbeds } from "./unsuppress-embeds.mts";

const preferences = typeof MIDNIGHTCORD_SUNBIRD_UNSUPPRESS_EMBEDS === "undefined" ? undefined : MIDNIGHTCORD_SUNBIRD_UNSUPPRESS_EMBEDS;
if (!registerOwnUnsuppressEmbeds(phoenix, preferences)) registerUnsuppressEmbeds(phoenix, preferences);
