/*
 * Account-scoped storage for a Cloud key protected by the local Windows user.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

const profilePrefix = "cloudDirectProfile.v1.";

export type SunbirdCloudMode = "receive" | "css" | "write" | "writeCss" | "push" | "pushCss";

export interface CloudKeyProtection {
    protect(accountId: string, mode: SunbirdCloudMode, cloudKey: string, isCurrent: () => boolean): Promise<string>;
    unprotect(accountId: string, mode: SunbirdCloudMode, blob: string, isCurrent: () => boolean): Promise<string>;
}

export interface SunbirdCloudProfile {
    mode: SunbirdCloudMode;
    protectedKey: string;
}

interface Storage {
    get(key: string): unknown;
    set(key: string, value: SunbirdCloudProfile): void;
    delete(key: string): void;
    keys(): string[];
}

export function isCloudAccountId(value: unknown): value is string {
    return typeof value === "string" && /^[1-9]\d{16,19}$/.test(value) && !/\D/.test(value)
        && (value.length < 20 || value <= "18446744073709551615");
}

export function isRememberableCloudKey(value: unknown): value is string {
    return typeof value === "string" && value.length === 48 && /^mcc1-[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value);
}

export function isProtectedCloudKey(value: unknown): value is string {
    return typeof value === "string" && value.length >= 2 && value.length <= 2048
        && value.length % 2 === 0 && !/[^0-9a-f]/.test(value);
}

export function isSunbirdCloudMode(value: unknown): value is SunbirdCloudMode {
    return value === "receive" || value === "css" || value === "write" || value === "writeCss"
        || value === "push" || value === "pushCss";
}

export function createSunbirdRememberedCloud(
    storage: Partial<Storage> | undefined,
    protection: CloudKeyProtection,
    getAccount: (() => Promise<{ id: unknown; } | null>) | undefined
) {
    if (!getAccount || typeof storage?.get !== "function" || typeof storage.set !== "function"
        || typeof storage.delete !== "function" || typeof storage.keys !== "function") return;
    const get = storage.get.bind(storage);
    const set = storage.set.bind(storage);
    const remove = storage.delete.bind(storage);
    const keys = storage.keys.bind(storage);

    function read(accountId: string): SunbirdCloudProfile | undefined {
        if (!isCloudAccountId(accountId)) return;
        const value = get(profilePrefix + accountId);
        if (!value || typeof value !== "object" || !("mode" in value) || !isSunbirdCloudMode(value.mode)
            || !("protectedKey" in value) || !isProtectedCloudKey(value.protectedKey)) return;
        return { mode: value.mode, protectedKey: value.protectedKey };
    }

    return {
        anyConfigured() {
            return keys().some(key => key.startsWith(profilePrefix) && isCloudAccountId(key.slice(profilePrefix.length)));
        },
        async currentAccount() {
            const user = await getAccount();
            return isCloudAccountId(user?.id) ? user.id : undefined;
        },
        read,
        async unlock(accountId: string, profile: SunbirdCloudProfile, isCurrent: () => boolean) {
            if (!isCloudAccountId(accountId) || !isSunbirdCloudMode(profile?.mode) || !isProtectedCloudKey(profile?.protectedKey)) {
                throw new Error("Association Cloud invalide.");
            }
            if (!isCurrent()) throw new Error("Association Cloud annulée.");
            const key = await protection.unprotect(accountId, profile.mode, profile.protectedKey, isCurrent);
            if (!isCurrent()) throw new Error("Association Cloud annulée.");
            if (!isRememberableCloudKey(key)) throw new Error("Clé Cloud enregistrée invalide.");
            return key;
        },
        async remember(accountId: string, mode: SunbirdCloudMode, cloudKey: string, isCurrent: () => boolean) {
            if (!isCloudAccountId(accountId) || !isSunbirdCloudMode(mode) || !isRememberableCloudKey(cloudKey)) throw new Error("Association Cloud invalide.");
            if (!isCurrent()) return false;
            const protectedKey = await protection.protect(accountId, mode, cloudKey, isCurrent);
            if (!isCurrent()) return false;
            if (!isProtectedCloudKey(protectedKey)) throw new Error("Impossible de protéger la clé Cloud.");
            set(profilePrefix + accountId, { mode, protectedKey });
            return true;
        },
        forget(accountId: string, expected?: SunbirdCloudProfile) {
            if (!isCloudAccountId(accountId)) return false;
            if (expected) {
                const current = read(accountId);
                if (current?.mode !== expected.mode || current.protectedKey !== expected.protectedKey) return false;
            } else if (get(profilePrefix + accountId) === undefined) return false;
            remove(profilePrefix + accountId);
            return true;
        }
    };
}
