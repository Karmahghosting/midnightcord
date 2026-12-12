/* SPDX-License-Identifier: GPL-3.0-or-later */

import { registerCursorMacOs } from "./cursor-macos.mts";

const cursorLibrary = typeof MIDNIGHTCORD_SUNBIRD_NATIVE_CURSORS === "undefined"
    ? undefined : MIDNIGHTCORD_SUNBIRD_NATIVE_CURSORS;
registerCursorMacOs(phoenix, cursorLibrary);
