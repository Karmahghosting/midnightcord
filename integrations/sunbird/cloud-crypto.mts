/*
 * Midnightcord Cloud v1 envelope support for Sunbird
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { gcm } from "@noble/ciphers/aes";
import { hkdf } from "@noble/hashes/hkdf";
import { hmac } from "@noble/hashes/hmac";
import { sha256 } from "@noble/hashes/sha2";
import { base64urlnopad } from "@scure/base";

import {
    parseSunbirdGifImportReceipt, parseSunbirdGifPublicationReceipt,
    type SunbirdGifImportReceipt, type SunbirdGifPublicationReceipt
} from "./gif-teams-cloud.mjs";

// Wire values used by the existing WebCrypto client. Keep these stable.
const salt = ascii("Midnightcord Cloud v1");
const authInfo = ascii("authentication");
const keyInfo = ascii("encryption");
const gifTeamsDomain = "midnightcord-gif-teams-v1:";
const gifTeamsConsentInfo = ascii("gif-teams-consent-hmac-v1");
const gifTeamsConsentDomain = "midnightcord-gif-teams-consent-v1:";
const gifTeamsConsentScopes = new Set(["read", "membership", "invitations", "sharing", "management"]);
const gifTeamsPublicationInfo = ascii("gif-teams-publication-hmac-v1");
const gifTeamsPublicationDomain = "midnightcord-gif-teams-publication-v1:";
const gifTeamsImportInfo = ascii("gif-teams-import-hmac-v1");
const gifTeamsImportDomain = "midnightcord-gif-teams-import-v1:";
const uploadCheckpointInfo = ascii("cloud-upload-checkpoint-hmac-v1");
const ivLength = 12;
const tagLength = 16;
const envelopeVersion = 1;
const maxEnvelopeBytes = 2 * 1024 * 1024;
const maxPlaintextBytes = maxEnvelopeBytes - 1 - ivLength - tagLength;

export type SunbirdCloudNonceSource = () => Uint8Array;

function ascii(value: string) {
    return Uint8Array.from(value, char => char.charCodeAt(0));
}

function requireDiscordId(discordId: string) {
    if (typeof discordId !== "string" || discordId.length < 17 || discordId.length > 20
        || discordId[0] === "0" || /\D/.test(discordId)
        || (discordId.length === 20 && discordId > "18446744073709551615")) {
        throw new Error("Compte Discord indisponible.");
    }
}

export function encodeSunbirdBase64Url(bytes: Uint8Array) {
    return base64urlnopad.encode(bytes);
}

export function decodeSunbirdBase64Url(value: string) {
    try {
        const bytes = base64urlnopad.decode(value);
        if (encodeSunbirdBase64Url(bytes) === value) return bytes;
    } catch { }
    throw new Error("Encodage Cloud invalide.");
}

export function checksumSunbirdBytes(bytes: Uint8Array) {
    return encodeSunbirdBase64Url(sha256(bytes));
}

export function decodeSunbirdCloudText(bytes: Uint8Array) {
    if (typeof TextDecoder === "function") return new TextDecoder("utf-8", { fatal: true }).decode(bytes);

    // QuickJS need not provide Web text codecs. URI decoding rejects malformed
    // UTF-8 rather than allowing a damaged backup to change a setting.
    const start = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
    const hex = "0123456789ABCDEF";
    const chunks: string[] = [];
    for (let offset = start; offset < bytes.length;) {
        const cutoff = Math.min(offset + 8_192, bytes.length);
        let end = cutoff;
        // Keep any UTF-8 scalar that straddles the boundary in the next chunk.
        while (end < bytes.length && (bytes[end] & 0xc0) === 0x80 && end > cutoff - 3) end--;
        if (end < bytes.length && (bytes[end] & 0xc0) === 0x80) throw new URIError("UTF-8 invalide.");
        let encoded = "";
        for (let index = offset; index < end; index++) {
            const byte = bytes[index];
            encoded += "%" + hex[byte >>> 4] + hex[byte & 15];
        }
        chunks.push(decodeURIComponent(encoded));
        offset = end;
    }
    return chunks.join("");
}

export function encodeSunbirdText(text: string, maxBytes: number) {
    if (text.length > maxBytes) return;
    if (typeof TextEncoder === "function") {
        const bytes = new TextEncoder().encode(text);
        if (bytes.length <= maxBytes) return bytes;
        bytes.fill(0);
        return;
    }

    // QuickJS only guarantees the ECMAScript URI codecs.
    const encoded = encodeURIComponent(text);
    const bytes = new Uint8Array(Math.min(encoded.length, maxBytes));
    let length = 0;
    for (let index = 0; index < encoded.length; index++) {
        if (length === bytes.length) {
            bytes.fill(0);
            return;
        }
        if (encoded[index] === "%") {
            bytes[length++] = Number.parseInt(encoded.slice(index + 1, index + 3), 16);
            index += 2;
        } else {
            bytes[length++] = encoded.charCodeAt(index);
        }
    }
    return bytes.subarray(0, length);
}

function encodePlaintext(text: string) {
    const bytes = encodeSunbirdText(text, maxPlaintextBytes);
    if (!bytes) throw new Error("La sauvegarde Cloud dépasse la taille maximale.");
    return bytes;
}

function signGifTeamsRecord(encryptionKey: Uint8Array, info: Uint8Array, message: string) {
    const signingKey = hkdf(sha256, encryptionKey, salt, info, 32);
    try {
        const input = ascii(message);
        try {
            const mac = hmac(sha256, signingKey, input);
            try { return encodeSunbirdBase64Url(mac); }
            finally { mac.fill(0); }
        } finally {
            input.fill(0);
        }
    } finally {
        signingKey.fill(0);
    }
}

export function createSunbirdCloudCrypto(cloudKey: string) {
    const key = cloudKey.trim();
    if (!/^mcc1-[A-Za-z0-9_-]{43}$/.test(key)) throw new Error("Clé Cloud invalide.");
    const secret = decodeSunbirdBase64Url(key.slice(5));
    let authorization: string | null = null;
    let encryptionKey: Uint8Array;
    let uploadCheckpointKey: Uint8Array | undefined;
    const usedNonces = new Set<string>();
    try {
        const authBytes = hkdf(sha256, secret, salt, authInfo, 32);
        try {
            authorization = "mc1." + encodeSunbirdBase64Url(authBytes);
            encryptionKey = hkdf(sha256, secret, salt, keyInfo, 32);
        } finally {
            authBytes.fill(0);
        }
    } finally {
        secret.fill(0);
    }

    return {
        getAuthorization: () => authorization,
        getFingerprint() {
            if (!authorization) return null;
            const input = ascii(authorization);
            try {
                const digest = sha256(input);
                try { return Array.from(digest.subarray(0, 5), byte => byte.toString(16).padStart(2, "0")).join("").toUpperCase(); }
                finally { digest.fill(0); }
            } finally { input.fill(0); }
        },
        getGifTeamsAuthorization(discordId: string) {
            if (!authorization) return null;
            requireDiscordId(discordId);
            const input = ascii(gifTeamsDomain + discordId + ":" + authorization);
            try {
                const digest = sha256(input);
                try { return "mc1." + encodeSunbirdBase64Url(digest); }
                finally { digest.fill(0); }
            } finally {
                input.fill(0);
            }
        },
        signGifTeamsConsent(discordId: string, scope: string) {
            if (!authorization) return null;
            requireDiscordId(discordId);
            if (!gifTeamsConsentScopes.has(scope)) throw new Error("Portée Teams GIF invalide.");
            return signGifTeamsRecord(encryptionKey, gifTeamsConsentInfo, gifTeamsConsentDomain + discordId + ":" + scope);
        },
        signGifTeamsPublication(discordId: string, receipt: SunbirdGifPublicationReceipt) {
            if (!authorization) return null;
            requireDiscordId(discordId);
            const record = parseSunbirdGifPublicationReceipt(receipt);
            if (!record) return null;
            const { teamId, folderId, scope, revision, digest, pendingDigest } = record;
            const fields: (string | number | null)[] = [discordId, teamId, folderId, scope, revision, digest];
            if (pendingDigest) fields.push(pendingDigest);
            const message = gifTeamsPublicationDomain + JSON.stringify(fields);
            return signGifTeamsRecord(encryptionKey, gifTeamsPublicationInfo, message);
        },
        signGifTeamsImport(discordId: string, receipt: SunbirdGifImportReceipt) {
            if (!authorization) return null;
            requireDiscordId(discordId);
            const record = parseSunbirdGifImportReceipt(receipt);
            if (!record) return null;
            const { teamId, viewerId, scope } = record;
            const message = gifTeamsImportDomain + JSON.stringify([discordId, teamId, viewerId, scope]);
            return signGifTeamsRecord(encryptionKey, gifTeamsImportInfo, message);
        },
        signUploadCheckpoint(payload: string) {
            if (!authorization) return null;
            uploadCheckpointKey ??= hkdf(sha256, encryptionKey, salt, uploadCheckpointInfo, 32);
            const bytes = encodePlaintext(payload);
            try {
                const proof = hmac(sha256, uploadCheckpointKey, bytes);
                try { return encodeSunbirdBase64Url(proof); }
                finally { proof.fill(0); }
            } finally {
                bytes.fill(0);
            }
        },
        decrypt(bytes: Uint8Array) {
            if (!authorization) throw new Error("Session Cloud fermée.");
            const start = 1 + ivLength;
            if (bytes.length < start + tagLength || bytes.length > maxEnvelopeBytes || bytes[0] !== envelopeVersion) {
                throw new Error("Sauvegarde Cloud invalide.");
            }
            try {
                return gcm(encryptionKey, bytes.subarray(1, start), salt).decrypt(bytes.subarray(start));
            } catch {
                throw new Error("Impossible d’authentifier la sauvegarde Cloud.");
            }
        },
        encrypt(text: string, nonceSource: SunbirdCloudNonceSource) {
            if (!authorization) throw new Error("Session Cloud fermée.");
            const plaintext = encodePlaintext(text);
            try {
                const nonce = nonceSource();
                if (!(nonce instanceof Uint8Array) || nonce.length !== ivLength || nonce.every(byte => byte === 0)) {
                    throw new Error("La source d’aléa Cloud est indisponible.");
                }
                const nonceId = encodeSunbirdBase64Url(nonce);
                if (usedNonces.has(nonceId)) throw new Error("La source d’aléa Cloud a renvoyé un nonce déjà utilisé.");
                usedNonces.add(nonceId);
                const ciphertext = gcm(encryptionKey, nonce, salt).encrypt(plaintext);
                const payload = new Uint8Array(1 + ivLength + ciphertext.length);
                payload[0] = envelopeVersion;
                payload.set(nonce, 1);
                payload.set(ciphertext, 1 + ivLength);
                return payload;
            } finally {
                plaintext.fill(0);
            }
        },
        close() {
            authorization = null;
            encryptionKey.fill(0);
            uploadCheckpointKey?.fill(0);
            uploadCheckpointKey = undefined;
            usedNonces.clear();
        }
    };
}
