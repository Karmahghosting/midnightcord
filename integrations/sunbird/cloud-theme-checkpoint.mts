/*
 * Account-bound consent and local baseline for automatic theme reception.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { CloudManifestEntry } from "../../src/api/SettingsSync/types.js";
import type { createSunbirdCloudCrypto } from "./cloud-crypto.mjs";
import { maxBaseThemeCheckpointLength, type SunbirdCloudProfile } from "./cloud-remembered.mjs";

export type ThemeRevision = Pick<CloudManifestEntry, "version" | "etag">;
export type SavedThemeFollow = ThemeRevision & { localProof: string; checkpoint: string; };

const checkpointPattern = /^1\.([1-9]\d{0,15}-[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048])\.([A-Za-z0-9_-]{42}[AEIMQUYcgkosw048])\.([A-Za-z0-9_-]{42}[AEIMQUYcgkosw048])(?![\s\S])/u;

function sameProof(left: string, right: string | null) {
    if (right === null || left.length !== right.length) return false;
    let difference = 0;
    for (let index = 0; index < left.length; index++) difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
    return difference === 0;
}

export function createCloudThemeCheckpoint(
    crypto: Pick<ReturnType<typeof createSunbirdCloudCrypto>, "signUploadCheckpoint">,
    accountId: string,
    profile: Pick<SunbirdCloudProfile, "mode" | "protectedKey">
) {
    const scope = JSON.stringify([accountId, profile.mode, profile.protectedKey, "baseTheme"]);
    const sign = (kind: "local" | "record", value: string) => crypto.signUploadCheckpoint(kind + ":" + scope + ":" + value);
    const signLocal = (id: string | null) => sign("local", JSON.stringify(id));

    function decode(checkpoint: string | undefined): SavedThemeFollow | undefined {
        if (!checkpoint || checkpoint.length > maxBaseThemeCheckpointLength) return;
        const parsed = checkpointPattern.exec(checkpoint);
        if (!parsed) return;
        const [, revision, localProof, signature] = parsed;
        const version = Number(revision.slice(0, revision.indexOf("-")));
        if (!Number.isSafeInteger(version) || !sameProof(signature, sign("record", revision + "." + localProof))) return;
        return { version, etag: '"' + revision + '"', localProof, checkpoint };
    }

    return {
        decode,
        encode(revision: ThemeRevision, local: string | null) {
            const localProof = signLocal(local);
            if (!localProof) return;
            const encoded = revision.etag.slice(1, -1) + "." + localProof;
            const signature = sign("record", encoded);
            const checkpoint = signature ? decode("1." + encoded + "." + signature) : undefined;
            if (checkpoint?.version === revision.version && checkpoint.etag === revision.etag) return checkpoint;
        },
        matchesLocal(selected: SavedThemeFollow, local: string | null) {
            return sameProof(selected.localProof, signLocal(local));
        }
    };
}
