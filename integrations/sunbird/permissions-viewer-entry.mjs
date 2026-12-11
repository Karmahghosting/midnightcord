/*
 * Midnightcord PermissionsViewer for the Sunbird plugin host.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { registerPermissionsViewer } from "./permissions-viewer.mts";

const preferences = typeof MIDNIGHTCORD_SUNBIRD_PERMISSIONS_VIEWER === "undefined" ? undefined : MIDNIGHTCORD_SUNBIRD_PERMISSIONS_VIEWER;
registerPermissionsViewer(phoenix, preferences);