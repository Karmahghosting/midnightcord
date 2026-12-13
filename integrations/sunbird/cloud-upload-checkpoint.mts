/*
 * Authenticate the portable baseline of a remembered Cloud session that can upload.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { createSunbirdCloudCrypto } from "./cloud-crypto.mjs";
import { isCloudAccountId, isProtectedCloudKey, maxPinDmsCheckpointLength, maxSettingsCheckpointLength, originalCheckpointLength } from "./cloud-remembered.mjs";
import { portableSettingFields } from "./portable-settings.mjs";
import { tagField } from "./custom-command-tags.mts";
import { pinDmsCloudField } from "./pin-dms-archive.mts";
import { textRuleFields } from "./text-replace-rule-settings.mts";

type UploadCheckpointCrypto = Pick<ReturnType<typeof createSunbirdCloudCrypto>, "signUploadCheckpoint">;

export type UploadCheckpointMode = "push" | "pushCss" | "write" | "writeCss" | "cssOnly" | "receive" | "css";
export type UploadCheckpointItem = "settings" | "quickCss" | "pinDms";

export interface UploadCheckpointBinding {
    accountId: string;
    mode: UploadCheckpointMode;
    protectedKey: string;
    item?: UploadCheckpointItem;
}

export interface UploadCheckpointField {
    local: string;
    remote: string;
    conflict?: true;
}

export interface UploadCheckpointSnapshot {
    etag: string;
    fields: Record<string, UploadCheckpointField>;
}

const legacyVersion = 1;
const compactVersion = 2;
const denseVersion = 3;
type CheckpointVersion = typeof legacyVersion | typeof compactVersion | typeof denseVersion;
const fingerprintLength = 43;
const maxValueLength = 256 * 1024;
const settingsKeys = new Set([...portableSettingFields, ...textRuleFields, tagField, pinDmsCloudField].map(({ key }) => key));
const quickCssKeys = new Set(["quickCss"]);
const pinDmsKeys = new Set<string>([pinDmsCloudField.key]);

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isProof(value: unknown): value is string {
    return typeof value === "string" && value.length === fingerprintLength && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value);
}

function equalProofs(first: string, second: string) {
    let difference = 0;
    for (let index = 0; index < first.length; index++) difference |= first.charCodeAt(index) ^ second.charCodeAt(index);
    return difference === 0;
}

function isEtag(value: unknown): value is string {
    if (typeof value !== "string" || value.length > 62) return false;
    const match = /^"([1-9]\d{0,15})-[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]"(?![\s\S])/.exec(value);
    return match !== null && Number.isSafeInteger(Number(match[1]));
}

function readSnapshot(value: unknown, allowed: ReadonlySet<string>): UploadCheckpointSnapshot | null {
    if (!isRecord(value) || Object.keys(value).length !== 2 || !Object.hasOwn(value, "etag") || !Object.hasOwn(value, "fields")) return null;
    const { etag, fields } = value;
    if (!isEtag(etag) || !isRecord(fields)) return null;

    const keys = Object.keys(fields);
    if (keys.length > allowed.size) return null;
    const normalized: UploadCheckpointSnapshot["fields"] = {};
    for (const key of keys.sort()) {
        const field = fields[key];
        if (!allowed.has(key) || !isRecord(field) || !Object.hasOwn(field, "local") || !Object.hasOwn(field, "remote")) return null;
        const { local, remote, conflict } = field;
        const hasConflict = Object.hasOwn(field, "conflict");
        if (!isProof(local) || !isProof(remote) || Object.keys(field).length !== (hasConflict ? 3 : 2)
            || (hasConflict && conflict !== true)) return null;
        normalized[key] = hasConflict ? { local, remote, conflict: true } : { local, remote };
    }
    return { etag, fields: normalized };
}

function packFields(fields: UploadCheckpointSnapshot["fields"]) {
    return Object.fromEntries(Object.entries(fields).map(([key, { local, remote, conflict }]) =>
        [key, conflict ? [local, remote, true] : [local, remote]]));
}

function packDenseFields(fields: UploadCheckpointSnapshot["fields"]) {
    return Object.fromEntries(Object.entries(fields).map(([key, { local, remote, conflict }]) =>
        [key, local + (local === remote ? "" : remote) + (conflict ? "!" : "")]));
}

function unpackDenseField(field: unknown): UploadCheckpointField | undefined {
    if (typeof field !== "string") return;
    const conflict = field.endsWith("!");
    const end = field.length - Number(conflict);
    if (end !== fingerprintLength && end !== 2 * fingerprintLength) return;
    const local = field.slice(0, fingerprintLength);
    const remote = end === fingerprintLength ? local : field.slice(fingerprintLength, end);
    if (!isProof(local) || !isProof(remote)) return;
    return conflict ? { local, remote, conflict: true } : { local, remote };
}

function unpackFields(fields: unknown, allowed: ReadonlySet<string>, version: typeof compactVersion | typeof denseVersion) {
    if (!isRecord(fields)) return;
    const entries = Object.entries(fields);
    if (entries.length > allowed.size) return;
    const unpacked: Record<string, unknown> = {};
    for (const [key, field] of entries) {
        if (!allowed.has(key)) return;
        if (version === denseVersion) {
            const unpackedField = unpackDenseField(field);
            if (!unpackedField) return;
            unpacked[key] = unpackedField;
            continue;
        }
        if (!Array.isArray(field) || (field.length !== 2 && !(field.length === 3 && field[2] === true))) return;
        const [local, remote, conflict] = field;
        unpacked[key] = conflict === true ? { local, remote, conflict } : { local, remote };
    }
    return unpacked;
}

function isValue(value: unknown): value is boolean | number | string | null {
    return value === null || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))
        || (typeof value === "string" && value.length <= maxValueLength);
}

export function createUploadCheckpoint(cloudCrypto: UploadCheckpointCrypto, binding: UploadCheckpointBinding) {
    const { accountId, mode, protectedKey, item = "settings" } = binding;
    const includesCss = mode === "cssOnly" || mode === "pushCss" || mode === "writeCss";
    const includesSettings = mode === "push" || mode === "write" || (includesCss && mode !== "cssOnly");
    const pinReceive = item === "pinDms" && (mode === "receive" || mode === "css");
    if (!isCloudAccountId(accountId) || !isProtectedCloudKey(protectedKey)
        || !((item === "settings" && includesSettings) || (item === "quickCss" && includesCss) || pinReceive)) {
        throw new Error("Association Cloud invalide.");
    }
    // DPAPI randomizes its blob, so re-pairing the same Cloud key cannot reuse this checkpoint.
    const scope = JSON.stringify([accountId, mode, protectedKey, item]);
    const allowed = pinReceive ? pinDmsKeys : item === "settings" ? settingsKeys : quickCssKeys;
    const maxLength = pinReceive ? maxPinDmsCheckpointLength : item === "settings" ? maxSettingsCheckpointLength : originalCheckpointLength;

    function sign(kind: "value" | "snapshot", payload: string) {
        return cloudCrypto.signUploadCheckpoint(kind + ":" + scope + ":" + payload);
    }

    function canonical(snapshot: UploadCheckpointSnapshot, version: CheckpointVersion) {
        const fields = version === legacyVersion ? snapshot.fields
            : version === compactVersion ? packFields(snapshot.fields) : packDenseFields(snapshot.fields);
        return { version, etag: snapshot.etag, fields };
    }

    function encodeRecord(record: ReturnType<typeof canonical>) {
        const proof = sign("snapshot", JSON.stringify(record));
        if (!isProof(proof)) throw new Error("Session Cloud fermée.");
        return JSON.stringify({ ...record, proof });
    }

    return {
        fingerprint(fieldId: string, value: boolean | number | string | null) {
            if (!allowed.has(fieldId) || !isValue(value)) throw new Error("Valeur Cloud invalide.");
            const proof = sign("value", JSON.stringify([fieldId, value]));
            if (!isProof(proof)) throw new Error("Session Cloud fermée.");
            return proof;
        },
        encode(snapshot: UploadCheckpointSnapshot) {
            const normalized = readSnapshot(snapshot, allowed);
            if (!normalized) throw new Error("Point de reprise Cloud invalide.");
            // Keep existing receipts compatible while the named-field format fits on disk.
            const legacy = encodeRecord(canonical(normalized, legacyVersion));
            if (legacy.length <= originalCheckpointLength) return legacy;
            const compact = encodeRecord(canonical(normalized, compactVersion));
            if (compact.length <= originalCheckpointLength) return compact;
            const dense = encodeRecord(canonical(normalized, denseVersion));
            if (dense.length > maxLength) throw new Error("Point de reprise Cloud trop volumineux.");
            return dense;
        },
        decode(stored: unknown): UploadCheckpointSnapshot | null {
            if (typeof stored !== "string" || stored.length > maxLength) return null;
            try {
                const value: unknown = JSON.parse(stored);
                if (!isRecord(value) || !isProof(value.proof)) return null;
                const { etag, fields, proof, version } = value;
                if (version !== legacyVersion && version !== compactVersion && version !== denseVersion) return null;
                const normalized = readSnapshot({ etag, fields: version === legacyVersion ? fields : unpackFields(fields, allowed, version) }, allowed);
                if (!normalized) return null;
                const record = canonical(normalized, version);
                if (JSON.stringify({ ...record, proof }) !== stored) return null;
                const expected = sign("snapshot", JSON.stringify(record));
                return isProof(expected) && equalProofs(expected, proof) ? normalized : null;
            } catch {
                return null;
            }
        }
    };
}
