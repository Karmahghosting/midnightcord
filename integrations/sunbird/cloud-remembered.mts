/*
 * Account-scoped storage for a Cloud key protected by the local Windows user.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

const profilePrefix = "cloudDirectProfile.v1.";
export const originalCheckpointLength = 32 * 1024;
export const maxSettingsCheckpointLength = 64 * 1024;
export const maxPinDmsCheckpointLength = 1024;
export const maxBaseThemeCheckpointLength = 160;

export type SunbirdCloudMode = "receive" | "css" | "cssOnly" | "write" | "writeCss" | "push" | "pushCss" | "writeCssOnly" | "pushCssOnly";
export type SunbirdCloudCheckpointItem = "settings" | "quickCss" | "pinDms" | "baseTheme";

export interface CloudKeyProtection {
    supportsQuickCssOnly?(): Promise<boolean>;
    supportsQuickCssOnlyWrite?(): Promise<boolean>;
    protect(accountId: string, mode: SunbirdCloudMode, cloudKey: string, isCurrent: () => boolean): Promise<string>;
    unprotect(accountId: string, mode: SunbirdCloudMode, blob: string, isCurrent: () => boolean): Promise<string>;
}

export interface SunbirdCloudProfile {
    mode: SunbirdCloudMode;
    protectedKey: string;
    paused?: true;
    checkpoints?: Partial<Record<SunbirdCloudCheckpointItem, string>>;
}

interface Storage {
    get(key: string): unknown;
    set(key: string, value: unknown): void;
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
        || value === "push" || value === "pushCss" || isQuickCssOnlyMode(value);
}

export function isQuickCssOnlyMode(value: unknown): value is "cssOnly" | "writeCssOnly" | "pushCssOnly" {
    return value === "cssOnly" || value === "writeCssOnly" || value === "pushCssOnly";
}

function allowsCheckpoint(mode: SunbirdCloudMode, item: SunbirdCloudCheckpointItem) {
    if (item === "pinDms") return mode === "receive" || mode === "css";
    if (item === "baseTheme") return mode === "receive" || mode === "css" || mode === "write" || mode === "writeCss";
    if (isQuickCssOnlyMode(mode)) return item === "quickCss";
    if (mode === "writeCss" || mode === "pushCss") return item === "settings" || item === "quickCss";
    return item === "settings" && (mode === "write" || mode === "push");
}

function isCheckpoint(value: unknown, item: SunbirdCloudCheckpointItem): value is string {
    const limit = item === "pinDms" ? maxPinDmsCheckpointLength
        : item === "baseTheme" ? maxBaseThemeCheckpointLength
            : item === "settings" ? maxSettingsCheckpointLength : originalCheckpointLength;
    return typeof value === "string" && value.length > 0 && value.length <= limit && !/[^!-~]/.test(value);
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
        const { mode, protectedKey } = value;
        const profile: SunbirdCloudProfile = { mode, protectedKey };
        if (Object.hasOwn(value, "paused") && "paused" in value && value.paused === true) profile.paused = true;
        const checkpoints = "checkpoints" in value ? value.checkpoints : undefined;
        if (checkpoints && typeof checkpoints === "object" && !Array.isArray(checkpoints)) {
            for (const item of ["settings", "quickCss", "pinDms", "baseTheme"] as const) {
                if (!allowsCheckpoint(mode, item) || !Object.hasOwn(checkpoints, item)) continue;
                const checkpoint: unknown = Reflect.get(checkpoints, item);
                if (isCheckpoint(checkpoint, item)) (profile.checkpoints ??= {})[item] = checkpoint;
            }
        }
        return profile;
    }

    const currentAccount = async () => {
        const user = await getAccount();
        return isCloudAccountId(user?.id) ? user.id : undefined;
    };

    return {
        anyConfigured({ activeOnly = false }: { activeOnly?: boolean; } = {}) {
            return keys().some(key => {
                if (!key.startsWith(profilePrefix)) return false;
                const accountId = key.slice(profilePrefix.length);
                if (!isCloudAccountId(accountId)) return false;
                if (!activeOnly) return true;
                const profile = read(accountId);
                return Boolean(profile && !profile.paused);
            });
        },
        currentAccount,
        read,
        async supportsQuickCssOnly(write = false) {
            try {
                return (write ? await protection.supportsQuickCssOnlyWrite?.() : await protection.supportsQuickCssOnly?.()) === true;
            } catch { return false; }
        },
        async setPaused(accountId: string, expected: SunbirdCloudProfile, paused: boolean, isCurrent: () => boolean) {
            if (!isCloudAccountId(accountId) || !isCurrent()) return false;
            const { mode, protectedKey, paused: wasPaused } = expected;
            if (await currentAccount() !== accountId || !isCurrent()) return false;
            const stored = read(accountId);
            if (stored?.mode !== mode || stored.protectedKey !== protectedKey || stored.paused !== wasPaused) return false;
            if (Boolean(stored.paused) === paused) return true;
            if (paused) stored.paused = true;
            else delete stored.paused;
            set(profilePrefix + accountId, stored);
            const saved = read(accountId);
            return saved?.mode === mode && saved.protectedKey === protectedKey && saved.paused === stored.paused;
        },
        // Checkpoints are opaque authenticated envelopes produced by the sync controller.
        async persistCheckpoint(
            accountId: string,
            expected: Pick<SunbirdCloudProfile, "mode" | "protectedKey">,
            item: SunbirdCloudCheckpointItem,
            checkpoint: string | undefined,
            isCurrent: () => boolean,
            previous?: { checkpoint: string | undefined; paused?: true; }
        ) {
            if (!expected || !isCloudAccountId(accountId)) return false;
            const { mode, protectedKey } = expected;
            if (!allowsCheckpoint(mode, item) || !isProtectedCloudKey(protectedKey)
                || (checkpoint !== undefined && !isCheckpoint(checkpoint, item)) || !isCurrent()) return false;
            if (await currentAccount() !== accountId || !isCurrent()) return false;

            // Re-read after the await. The other item may have been saved while the account was being checked.
            const current = read(accountId);
            if (current?.mode !== mode || current.protectedKey !== protectedKey || current.paused !== previous?.paused || !isCurrent()) return false;
            if (previous && current.checkpoints?.[item] !== previous.checkpoint) return false;
            if (current.checkpoints?.[item] === checkpoint) return true;

            const checkpoints = { ...current.checkpoints };
            if (checkpoint === undefined) delete checkpoints[item];
            else checkpoints[item] = checkpoint;
            set(profilePrefix + accountId, {
                mode, protectedKey, ...(current.paused && { paused: true }), ...(Object.keys(checkpoints).length ? { checkpoints } : {})
            });
            const saved = read(accountId);
            return saved?.mode === mode && saved.protectedKey === protectedKey && saved.paused === current.paused
                && saved.checkpoints?.[item] === checkpoint;
        },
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
        async remember(accountId: string, mode: SunbirdCloudMode, cloudKey: string, isCurrent: () => boolean, onlyIfUnlinked = false) {
            if (!isCloudAccountId(accountId) || !isSunbirdCloudMode(mode) || !isRememberableCloudKey(cloudKey)) throw new Error("Association Cloud invalide.");
            if (!isCurrent()) return false;
            const protectedKey = await protection.protect(accountId, mode, cloudKey, isCurrent);
            if (!isCurrent()) return false;
            if (!isProtectedCloudKey(protectedKey)) throw new Error("Impossible de protéger la clé Cloud.");
            if (await currentAccount() !== accountId || !isCurrent()) return false;
            const key = profilePrefix + accountId;
            if (onlyIfUnlinked && get(key) !== undefined) return false;
            set(key, { mode, protectedKey });
            const profile = read(accountId);
            if (profile?.mode !== mode || profile.protectedKey !== protectedKey) throw new Error("Impossible d’enregistrer l’association Cloud.");
            return profile;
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
