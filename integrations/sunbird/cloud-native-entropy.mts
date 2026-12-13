/*
 * Use the opt-in Midnightcord Cloud library through Sunbird's native API.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { SunbirdCloudNonceSource } from "./cloud-crypto.mjs";
import { isCloudAccountId, isProtectedCloudKey, isRememberableCloudKey, isSunbirdCloudMode, type SunbirdCloudMode } from "./cloud-remembered.mjs";
import { isEncryptedMessageIterations } from "./encrypted-message-options.mjs";

interface HostNative {
    load(url: string, sha256: string): Promise<number>;
    call(library: number, name: string, argument?: string): string | undefined;
}

interface EntropyLibrary {
    url: string;
    sha256: string;
}

const hexDigits = "0123456789abcdef";

function encodeHex(bytes: Uint8Array) {
    let result = "";
    for (const byte of bytes) result += hexDigits[byte >>> 4] + hexDigits[byte & 15];
    return result;
}

function decodeHex(value: string | undefined, length: number) {
    if (typeof value !== "string" || value.length !== length * 2 || /[^a-f0-9]/.test(value)) return;
    const bytes = new Uint8Array(length);
    for (let index = 0; index < length; index++) bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
    return bytes;
}

export function createSunbirdNativeCloud(native: Partial<HostNative> | undefined, library: EntropyLibrary | null | undefined) {
    if (!library || typeof native?.load !== "function" || typeof native.call !== "function") return;
    const { url, sha256 } = library;
    if (!/^https:\/\/[a-z\d][a-z\d.-]+\/[^\s\\?#]+\.dll$/i.test(url) || !/^[a-f0-9]{64}$/.test(sha256)) return;
    const load = native.load.bind(native);
    const call = native.call.bind(native);
    let loaded: Promise<number> | undefined;

    function libraryId() {
        loaded ??= load(url, sha256).then(id => {
            if (!Number.isSafeInteger(id) || id < 0) throw new Error("Bibliothèque d’aléa Cloud invalide.");
            return id;
        }).catch(error => {
            loaded = undefined;
            throw error;
        });
        return loaded;
    }

    function randomNonce(id: number) {
        const nonce = decodeHex(call(id, "midnightcord_cloud_nonce"), 12);
        if (!nonce) throw new Error("La source d’aléa Cloud est indisponible.");
        return nonce;
    }

    return {
        async supportsQuickCssOnly() {
            try { return call(await libraryId(), "midnightcord_cloud_supports_quickcss_only") === "1"; }
            catch { return false; }
        },
        async supportsQuickCssOnlyWrite() {
            try { return call(await libraryId(), "midnightcord_cloud_supports_quickcss_only_write") === "1"; }
            catch { return false; }
        },
        async createKey(isCurrent: () => boolean) {
            if (!isCurrent()) throw new Error("Création de la clé Cloud annulée.");
            const id = await libraryId();
            if (!isCurrent()) throw new Error("Création de la clé Cloud annulée.");
            const key = call(id, "midnightcord_cloud_key");
            if (!isCurrent()) throw new Error("Création de la clé Cloud annulée.");
            if (!isRememberableCloudKey(key)) throw new Error("La création de clés Cloud est indisponible sur cet appareil.");
            return key;
        },
        async prepareNonceSource(): Promise<SunbirdCloudNonceSource> {
            const id = await libraryId();
            return () => randomNonce(id);
        },
        async prepareBookmarksCrypto() {
            const id = await libraryId();
            return {
                randomBytes(length: number) {
                    if (length === 12) return randomNonce(id);
                    if (length !== 16) throw new Error("Longueur d’aléa des favoris invalide.");
                    const salt = new Uint8Array(length);
                    salt.set(randomNonce(id));
                    salt.set(randomNonce(id).subarray(0, 4), 12);
                    return salt;
                },
                deriveKey(password: Uint8Array, salt: Uint8Array) {
                    if (password.length < 1 || password.length > 1024 || salt.length !== 16) throw new Error("Mot de passe des favoris invalide.");
                    const input = encodeHex(salt) + ":" + encodeHex(password);
                    const key = decodeHex(call(id, "midnightcord_bookmarks_derive", input), 32);
                    if (!key) throw new Error("Le chiffrement des favoris est indisponible sur cet appareil.");
                    return key;
                }
            };
        },
        async prepareEncryptedMessageCrypto() {
            const id = await libraryId();
            function callBytes(symbol: string, length: number, argument?: string) {
                try {
                    const bytes = decodeHex(call(id, symbol, argument), length);
                    if (bytes) return bytes;
                } catch {
                    // Report a fixed error even if the native host includes the argument.
                }
                throw new Error("Le chiffrement des messages est indisponible sur cet appareil.");
            }
            return {
                randomBytes(length: 12 | 32) {
                    if (length === 12) return callBytes("midnightcord_cloud_nonce", 12);
                    if (length === 32) return callBytes("midnightcord_encrypted_message_salt", 32);
                    throw new Error("Longueur d’aléa des messages invalide.");
                },
                deriveKey(password: Uint8Array, salt: Uint8Array, iterations: number) {
                    if (!(password instanceof Uint8Array) || password.length < 1 || password.length > 1024
                        || !(salt instanceof Uint8Array) || salt.length !== 32 || !isEncryptedMessageIterations(iterations)) {
                        throw new Error("Paramètres de chiffrement du message invalides.");
                    }
                    const argument = `${iterations}:${encodeHex(salt)}:${encodeHex(password)}`;
                    return callBytes("midnightcord_encrypted_message_derive", 32, argument);
                }
            };
        },
        async protect(accountId: string, mode: SunbirdCloudMode, cloudKey: string, isCurrent: () => boolean) {
            if (!isCloudAccountId(accountId) || !isSunbirdCloudMode(mode) || !isRememberableCloudKey(cloudKey)) throw new Error("Association Cloud invalide.");
            if (!isCurrent()) throw new Error("Association Cloud annulée.");
            const id = await libraryId();
            if (!isCurrent()) throw new Error("Association Cloud annulée.");
            const blob = call(id, "midnightcord_cloud_protect", accountId + ":" + mode + ":" + cloudKey);
            if (!isCurrent()) throw new Error("Association Cloud annulée.");
            if (!isProtectedCloudKey(blob)) throw new Error("Windows n’a pas pu protéger la clé Cloud.");
            return blob;
        },
        async unprotect(accountId: string, mode: SunbirdCloudMode, blob: string, isCurrent: () => boolean) {
            if (!isCloudAccountId(accountId) || !isSunbirdCloudMode(mode) || !isProtectedCloudKey(blob)) throw new Error("Association Cloud invalide.");
            if (!isCurrent()) throw new Error("Association Cloud annulée.");
            const id = await libraryId();
            if (!isCurrent()) throw new Error("Association Cloud annulée.");
            const cloudKey = call(id, "midnightcord_cloud_unprotect", accountId + ":" + mode + ":" + blob);
            if (!isCurrent()) throw new Error("Association Cloud annulée.");
            if (!isRememberableCloudKey(cloudKey)) throw new Error("Windows n’a pas pu déverrouiller la clé Cloud.");
            return cloudKey;
        }
    };
}
