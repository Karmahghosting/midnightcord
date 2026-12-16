/* SPDX-License-Identifier: GPL-3.0-or-later */

import { registerVcNarrator } from "./vc-narrator.mts";

const library = typeof MIDNIGHTCORD_SUNBIRD_NATIVE_VC_NARRATOR === "undefined"
    ? undefined : MIDNIGHTCORD_SUNBIRD_NATIVE_VC_NARRATOR;
const preferences = typeof MIDNIGHTCORD_SUNBIRD_VC_NARRATOR === "undefined"
    ? undefined : MIDNIGHTCORD_SUNBIRD_VC_NARRATOR;
registerVcNarrator(phoenix, library, preferences);
