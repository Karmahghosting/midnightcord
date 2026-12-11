/*
 * Use the opt-in Midnightcord Cloud library through Sunbird's native API.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { SunbirdCloudNonceSource } from "./cloud-crypto.mjs";
import { isCloudAccountId, isProtectedCloudKey, isRememberableCloudKey, isSunbirdCloudMode, type SunbirdCloudMode } from "./cloud-remembered.mjs";

interface HostNative {
    load(url: string, sha256: string): Promise<number>;
    call(library: number, name: string, argument?: string): string | undefined;
}

interface EntropyLibrary {
    url: string;
    sha256: string;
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

    return {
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
            return () => {
                const result = call(id, "midnightcord_cloud_nonce");
                if (typeof result !== "string" || result.length !== 24 || !/^[a-f0-9]{24}$/.test(result)) {
                    throw new Error("La source d’aléa Cloud est indisponible.");
                }
                const nonce = new Uint8Array(12);
                for (let index = 0; index < nonce.length; index++) {
                    nonce[index] = Number.parseInt(result.slice(index * 2, index * 2 + 2), 16);
                }
                return nonce;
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
