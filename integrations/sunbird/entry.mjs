/*
 * Midnightcord integration for the Sunbird plugin API
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { startMidnightcord } from "./index.mjs";

const nativeEntropy = typeof MIDNIGHTCORD_SUNBIRD_NATIVE_ENTROPY === "undefined" ? null : MIDNIGHTCORD_SUNBIRD_NATIVE_ENTROPY;
const enableNativeGifSharing = typeof MIDNIGHTCORD_SUNBIRD_NATIVE_GIFS !== "undefined" && MIDNIGHTCORD_SUNBIRD_NATIVE_GIFS;
const installedVersion = typeof MIDNIGHTCORD_SUNBIRD_VERSION === "string" ? MIDNIGHTCORD_SUNBIRD_VERSION : undefined;
startMidnightcord(phoenix, MIDNIGHTCORD_SUNBIRD_PREFERENCES, nativeEntropy, enableNativeGifSharing, undefined, installedVersion);
