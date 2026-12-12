/* SPDX-License-Identifier: GPL-3.0-or-later */

import { registerStreamProof } from "./stream-proof.mts";

const library = typeof MIDNIGHTCORD_SUNBIRD_NATIVE_STREAM_PROOF === "undefined"
    ? undefined : MIDNIGHTCORD_SUNBIRD_NATIVE_STREAM_PROOF;
registerStreamProof(phoenix, library);
