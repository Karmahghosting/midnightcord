/*
 * Track local edits against previously verified Cloud values without storing either value.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { createUploadCheckpoint, UploadCheckpointSnapshot } from "./cloud-upload-checkpoint.mjs";

type Codec = ReturnType<typeof createUploadCheckpoint>;
type Value = boolean | number | string | null;

export type SunbirdUploadProgress = ReturnType<typeof createSunbirdUploadProgress>;
export interface SunbirdUploadItem {
    progress: SunbirdUploadProgress;
    fresh: boolean;
    checkOwner(): Promise<boolean>;
    save(etag?: string): Promise<boolean>;
}

export function createSunbirdUploadProgress(codec: Codec, saved: string | undefined) {
    const restored = codec.decode(saved);
    let revision = restored?.etag;
    let fields: UploadCheckpointSnapshot["fields"] = restored?.fields ?? Object.create(null);
    let reseeding = false;

    function clear() {
        fields = Object.create(null);
        revision = undefined;
        reseeding = true;
    }

    return {
        begin(etag: string) {
            // After a Cloud item is deleted, a new item can start again at version 1.
            const version = (value: string) => Number(value.slice(1, value.indexOf("-")));
            if (revision && revision !== etag && version(etag) <= version(revision)) {
                clear();
                return true;
            }
            return false;
        },
        observe(field: string, localValue: Value, remoteValue: Value, initialValue: Value | undefined, receive = false, receiveCurrent = false) {
            const local = codec.fingerprint(field, localValue);
            const remote = codec.fingerprint(field, remoteValue);
            const previous = fields[field];
            if (local === remote) {
                fields[field] = { local, remote };
                return;
            }
            if (!previous) {
                if (!reseeding && initialValue !== undefined && local !== codec.fingerprint(field, initialValue)) {
                    fields[field] = { local, remote, conflict: true };
                    return "unverified";
                }
                if (!reseeding && receive && initialValue !== undefined && remoteValue !== null) return "receive";
                fields[field] = { local, remote };
                return;
            }
            if (previous.conflict) return;
            if (previous.local === local) {
                if (receive && (receiveCurrent || previous.remote !== remote) && remoteValue !== null) return "receive";
                fields[field] = { local, remote };
                return;
            }
            if (previous.remote !== remote) {
                fields[field] = { ...previous, conflict: true };
                return "conflict";
            }
            return "send";
        },
        has(field: string) { return Object.hasOwn(fields, field); },
        record(field: string, local: Value, remote: Value = local, conflict = false) {
            const fingerprint = codec.fingerprint(field, local);
            fields[field] = {
                local: fingerprint, remote: local === remote ? fingerprint : codec.fingerprint(field, remote),
                ...(conflict && { conflict: true })
            };
        },
        omit(field: string) {
            delete fields[field];
        },
        clear,
        snapshot(etag: string) {
            const snapshot = codec.encode({ etag, fields });
            revision = etag;
            reseeding = false;
            return snapshot;
        }
    };
}
