/*
 * Securecord wire format used by Midnightcord's EncryptedMessage plugin.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { gcm } from "@noble/ciphers/aes";
import { base64, base64urlnopad } from "@scure/base";

export interface EncryptedMessageCrypto {
    deriveKey(password: Uint8Array, salt: Uint8Array, iterations: number): Uint8Array;
    randomBytes(length: 12 | 32): Uint8Array;
}

const legacyVersion = 1;
const currentVersion = 2;
const marker = ["SC:", ":SC"] as const;
const legacyMarker = ["🔒SECURE:", ":ENDSECURE"] as const;
const legacyIterations = 200_000;
const saltLength = 32;
const nonceLength = 12;
const tagLength = 16;
const passwordLimit = 1024;
const messageLimit = 2000;
const headerLength = 5 + saltLength + nonceLength;
const additionalData = Uint8Array.from("Securecord:v2", character => character.charCodeAt(0));
export const encryptedMessageIterations = [100_000, 200_000, 310_000, 600_000] as const;
type Iterations = typeof encryptedMessageIterations[number];

function supportedIterations(value: unknown): value is Iterations {
    return encryptedMessageIterations.includes(value as Iterations);
}

function markerValue(text: string) {
    if (text.length > messageLimit) return;
    const trimmed = text.trim();
    for (const [prefix, suffix] of [marker, legacyMarker]) {
        if (trimmed.startsWith(prefix) && trimmed.endsWith(suffix)) {
            return trimmed.slice(prefix.length, -suffix.length);
        }
    }
}

export function parseEncryptedMessage(text: string, acceptLegacy = true) {
    const encoded = markerValue(text);
    if (!encoded) return;
    let bytes;
    try {
        if (/^[A-Za-z0-9_-]+(?![\s\S])/.test(encoded)) {
            bytes = base64urlnopad.decode(encoded);
            if (base64urlnopad.encode(bytes) !== encoded) return;
        } else if (/^[A-Za-z0-9+/]+={0,2}(?![\s\S])/.test(encoded)) {
            bytes = base64.decode(encoded);
            if (base64.encode(bytes) !== encoded) return;
        } else return;
    } catch { return; }
    const version = bytes[0];
    const current = version === currentVersion;
    if (!current && (version !== legacyVersion || !acceptLegacy)) return;
    const saltOffset = current ? 5 : 1;
    const nonceOffset = saltOffset + saltLength;
    const ciphertextOffset = nonceOffset + nonceLength;
    if (bytes.length < ciphertextOffset + tagLength) return;
    const iterations = current ? new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(1) : legacyIterations;
    if (!supportedIterations(iterations)) return;
    return {
        version, iterations,
        salt: bytes.subarray(saltOffset, nonceOffset),
        nonce: bytes.subarray(nonceOffset, ciphertextOffset),
        ciphertext: bytes.subarray(ciphertextOffset)
    };
}

function withKey<T>(crypto: EncryptedMessageCrypto, password: Uint8Array, salt: Uint8Array, iterations: number, run: (key: Uint8Array) => T) {
    if (!password.length || password.length > passwordLimit) throw new RangeError("Mot de passe invalide.");
    const key = crypto.deriveKey(password, salt, iterations);
    try {
        if (key.length !== 32) throw new Error("Le chiffrement des messages est indisponible.");
        return run(key);
    } finally { key.fill(0); }
}

export function encryptMessageBytes(
    crypto: EncryptedMessageCrypto, password: Uint8Array, plaintext: Uint8Array,
    { iterations = legacyIterations, urlSafe = true, allowEmpty = false }: { iterations?: number; urlSafe?: boolean; allowEmpty?: boolean; } = {}
) {
    if (!supportedIterations(iterations)) throw new RangeError("Nombre d’itérations de chiffrement invalide.");
    if (!plaintext.length && !allowEmpty) throw new RangeError("Le message est vide.");
    const length = headerLength + plaintext.length + tagLength;
    const encodedLength = urlSafe ? Math.ceil(4 * length / 3) : 4 * Math.ceil(length / 3);
    if (encodedLength + marker[0].length + marker[1].length > messageLimit) throw new RangeError("Le message chiffré dépasserait la taille autorisée.");
    const salt = crypto.randomBytes(32);
    const nonce = crypto.randomBytes(12);
    if (salt.length !== saltLength || nonce.length !== nonceLength) throw new Error("L’aléa de chiffrement est indisponible.");
    return withKey(crypto, password, salt, iterations, key => {
        const payload = new Uint8Array(length);
        payload[0] = currentVersion;
        new DataView(payload.buffer).setUint32(1, iterations);
        payload.set(salt, 5);
        payload.set(nonce, 5 + saltLength);
        payload.set(gcm(key, nonce, additionalData).encrypt(plaintext), headerLength);
        return marker[0] + (urlSafe ? base64urlnopad : base64).encode(payload) + marker[1];
    });
}

export function decryptMessageBytes(crypto: EncryptedMessageCrypto, password: Uint8Array, text: string, acceptLegacy = true) {
    const payload = parseEncryptedMessage(text, acceptLegacy);
    if (!payload) throw new Error("Format de message chiffré invalide.");
    return withKey(crypto, password, payload.salt, payload.iterations, key => {
        const aad = payload.version === currentVersion ? additionalData : undefined;
        return gcm(key, payload.nonce, aad).decrypt(payload.ciphertext);
    });
}
