/* SPDX-License-Identifier: GPL-3.0-or-later */

import { registerUnsuppressEmbeds } from "./unsuppress-embeds.mts";

const preferences = typeof MIDNIGHTCORD_SUNBIRD_UNSUPPRESS_EMBEDS === "undefined" ? undefined : MIDNIGHTCORD_SUNBIRD_UNSUPPRESS_EMBEDS;
registerUnsuppressEmbeds(phoenix, preferences);
