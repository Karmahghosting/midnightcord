/*
 * Midnightcord PreviewMessage for the Sunbird plugin host.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { registerPreviewMessage } from "./preview-message.mts";

const preferences = typeof MIDNIGHTCORD_SUNBIRD_PREVIEW_MESSAGE === "undefined" ? undefined : MIDNIGHTCORD_SUNBIRD_PREVIEW_MESSAGE;
registerPreviewMessage(phoenix, preferences);
