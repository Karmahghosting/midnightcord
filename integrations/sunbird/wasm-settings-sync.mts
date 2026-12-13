/* SPDX-License-Identifier: GPL-3.0-or-later */

import { isSharedSettingValue, wasmSettingsProviders } from "./wasm-settings-providers.mjs";

type Provider = typeof wasmSettingsProviders[number];
type Value = boolean | number;
export interface PendingWasmSetting {
    key: string;
    previous: Value;
    next: Value;
    consent: object;
    acknowledge(): void;
    conflict(): void;
}
export type SunbirdWasmWriteStatus = "applied" | "applied-stale" | "unchanged" | "conflict" | "denied" | "unavailable"
    | "busy" | "save-failed" | "callback-failed";

export interface SyncConsent {
    approved: Promise<boolean>;
    read(): Readonly<Record<string, Value>> | null;
    compareAndSet(key: string, expected: Value, next: Value): Promise<SunbirdWasmWriteStatus>;
    close(): void;
}

interface Scope { accountId: string; active(): boolean; }
interface Grant { scope: Scope; lease: SyncConsent; approved: boolean; token: object; writing: boolean; }

export function createWasmSettingsSync(
    request: (id: string) => SyncConsent | null,
    foreground: () => string | undefined,
    notify: (message: string) => void
) {
    let scope: Scope | undefined;
    let pending: Grant | undefined;
    const grants = new Map<string, Grant>();
    const fields = new Map(wasmSettingsProviders.flatMap(provider =>
        provider.fields.filter(field => field.syncable).map(field => [field.key, { provider, field }] as const)
    ));

    function close(providerId: string) {
        const grant = grants.get(providerId);
        if (!grant) return;
        grants.delete(providerId);
        if (pending === grant) pending = undefined;
        try { grant.lease.close(); } catch { }
    }

    function setScope(next?: Scope) {
        if (scope === next) return;
        scope = undefined;
        for (const id of grants.keys()) close(id);
        scope = next;
    }

    function currentScope() {
        const current = scope;
        if (current?.active() && foreground() === current.accountId && scope === current) return current;
    }

    function readyGrant(provider: Provider) {
        const grant = grants.get(provider.id);
        return grant?.approved && currentScope() === grant.scope ? grant : undefined;
    }

    function readProvider(provider: Provider) {
        const grant = readyGrant(provider);
        if (!grant) return;
        try {
            const values = grant.lease.read();
            if (values && readyGrant(provider) === grant) return values;
            if (grant.writing && readyGrant(provider) === grant) return;
        } catch { }
        if (grants.get(provider.id) === grant) close(provider.id);
    }

    function read(key: string) {
        const match = fields.get(key);
        if (!match) return;
        const { provider, field } = match;
        const snapshot = readProvider(provider);
        if (!snapshot || !Object.hasOwn(snapshot, field.option)) return;
        const value = snapshot[field.option];
        if (isSharedSettingValue(field.kind, value)) return value;
    }

    async function compareAndSet(key: string, expected: Value, next: Value, consent?: object): Promise<SunbirdWasmWriteStatus> {
        const match = fields.get(key);
        if (!match) return "unavailable";
        const { provider, field } = match;
        if (!isSharedSettingValue(field.kind, expected) || !isSharedSettingValue(field.kind, next)) return "unavailable";
        const grant = readyGrant(provider);
        if (!grant || (consent && grant.token !== consent)) return "unavailable";
        if (grant.writing) return "busy";
        const local = read(key);
        if (readyGrant(provider) !== grant || local === undefined) return "unavailable";
        if (local !== expected) return "conflict";
        grant.writing = true;
        try {
            const status = await grant.lease.compareAndSet(field.option, expected, next);
            if (readyGrant(provider) === grant) return status;
            return status === "applied" || status === "applied-stale" || status === "callback-failed"
                ? "applied-stale" : "unavailable";
        } catch {
            if (grants.get(provider.id) === grant) close(provider.id);
            return "unavailable";
        } finally {
            grant.writing = false;
        }
    }

    async function authorize(provider: Provider) {
        if (pending || grants.has(provider.id)) return;
        const activeScope = currentScope();
        if (!activeScope) return;
        let grant: Grant | undefined;
        try {
            const lease = request(provider.id);
            if (!lease) { notify(provider.title + " · synchronisation automatique indisponible."); return; }
            if (currentScope() !== activeScope) { lease.close(); return; }
            grant = pending = { lease, scope: activeScope, approved: false, token: {}, writing: false };
            grants.set(provider.id, grant);
            const approved = await lease.approved;
            if (grants.get(provider.id) !== grant) return;
            if (!approved || currentScope() !== activeScope) { close(provider.id); return; }
            pending = undefined;
            grant.approved = true;
            if (readProvider(provider)) notify(provider.title + " · synchronisation automatique autorisée.");
        } catch {
            if (grants.get(provider.id) !== grant) return;
            close(provider.id);
            if (currentScope() === activeScope) notify("Impossible d’autoriser la synchronisation de ce module.");
        }
    }

    function consentFor(key: string) {
        const match = fields.get(key);
        return match && readyGrant(match.provider)?.token;
    }

    return {
        setScope,
        read,
        consentFor,
        canReceive(key: string, consent?: object) {
            const current = consentFor(key);
            return current !== undefined && (!consent || current === consent);
        },
        anyReady() {
            if (!currentScope()) return false;
            return [...grants.values()].some(grant => grant.approved);
        },
        compareAndSet,
        get buttons() {
            if (!currentScope()) return [];
            return wasmSettingsProviders.filter(provider => provider.fields.some(field => field.syncable)).map(provider => {
                if (grants.has(provider.id)) return {
                    label: (readyGrant(provider) ? "Arrêter la synchronisation automatique · " : "Annuler la demande · ") + provider.title,
                    onPress() { close(provider.id); }
                };
                return {
                    label: "Synchroniser automatiquement · " + provider.title,
                    onPress() { void authorize(provider); }
                };
            });
        }
    };
}

export type SunbirdWasmAutomaticSettings = ReturnType<typeof createWasmSettingsSync>;
