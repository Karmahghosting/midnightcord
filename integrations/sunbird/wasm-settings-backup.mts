/* SPDX-License-Identifier: GPL-3.0-or-later */

import { isSnowflake } from "./portable-settings.mjs";
import type { SunbirdPreferences } from "./preferences.ts";
import { clockText, isSharedSettingValue, projectSharedSettingValue, selectWasmSettingsProviders,
    toSharedSettingValue } from "./wasm-settings-providers.mjs";
import { createWasmSettingsSync, type SunbirdWasmWriteStatus, type SyncConsent } from "./wasm-settings-sync.mts";

type Provider = ReturnType<typeof selectWasmSettingsProviders>[number];
type Value = boolean | number | string;
type Field = Provider["fields"][number];

interface WasmWrite {
    result: Promise<SunbirdWasmWriteStatus>;
    close(): void;
}
export interface SunbirdWasmRestore {
    key: string;
    label: string;
    preview: string;
    readonly previous: Value;
    isUnchanged(): boolean;
    begin(): WasmWrite | null;
}

export type PrepareSunbirdWasmRestore = (preferences: SunbirdPreferences) => SunbirdWasmRestore[];

function describeWrite(status: SunbirdWasmWriteStatus) {
    switch (status) {
        case "applied": return "Le réglage du module Rust a été enregistré.";
        case "unchanged": return "Le réglage correspond déjà à la sauvegarde.";
        case "conflict": return "Le réglage a changé pendant la confirmation. Rouvre la restauration.";
        case "denied":
        case "applied-stale": return;
        case "busy": return "Le module traite déjà une modification. Réessaie dans un instant.";
        case "save-failed": return "Sunbird n’a pas pu enregistrer le réglage. Vérifie sa valeur avant de réessayer.";
        case "callback-failed": return "Le réglage a été enregistré. Redémarre le module pour terminer l’application.";
        default: return "Ce réglage de module Rust est indisponible.";
    }
}

export async function runWasmRestore(
    plan: SunbirdWasmRestore,
    active: () => boolean,
    notice: (message: string) => void,
    setCleanup?: (close: (() => void) | undefined) => void
) {
    let write: WasmWrite | null = null;
    try {
        if (!active()) return;
        const unchanged = plan.isUnchanged();
        if (!active()) return;
        if (!unchanged) return notice("Le réglage a changé pendant l’aperçu. Rouvre la restauration.");
        write = plan.begin();
        if (!active()) return;
        if (!write) return notice("Sunbird ne peut pas ouvrir la confirmation de ce réglage.");
        setCleanup?.(write.close);
        const outcome = await write.result;
        if (!active()) return;
        const message = describeWrite(outcome);
        if (message) notice(message);
    } catch {
        if (active()) notice("Impossible de restaurer ce réglage de module Rust.");
    } finally {
        try { write?.close(); } catch { }
        setCleanup?.(undefined);
    }
}

interface ReadConsent {
    approved: Promise<boolean>;
    read(): Record<string, Value> | null;
    close(): void;
}
interface Access { account: string; lease: ReadConsent; approved: boolean; }

interface Host {
    settings: {
        requestSidecarRead?(id: string): ReadConsent | null;
        requestSidecarWrite?(id: string, key: string, expected: Value, next: Value): WasmWrite | null;
        requestSidecarSync?(id: string): SyncConsent | null;
    };
    ui: { currentPlace?(): { currentUserId?: string | null; }; toast?(message: string): void; };
    onAccountSwitch?(handler: () => void): void;
    onUnload?(handler: () => void): void;
}

export function registerWasmSettingsBackup(host: Host, shareChoices = false) {
    const providers = selectWasmSettingsProviders(shareChoices);
    const request = host.settings.requestSidecarRead?.bind(host.settings);
    const requestWrite = host.settings.requestSidecarWrite?.bind(host.settings);
    const requestSync = host.settings.requestSidecarSync?.bind(host.settings);
    if (!request || typeof host.ui.currentPlace !== "function" || typeof host.onAccountSwitch !== "function"
        || typeof host.onUnload !== "function") return;
    let active = true;
    let accountRevision = 0;
    const grants = new Map<string, Access>();
    let pending: Access | undefined;
    let writing: { access: Access; write: WasmWrite; } | undefined;

    function foreground() {
        if (!active) return;
        try {
            const id = host.ui.currentPlace?.().currentUserId;
            if (isSnowflake(id)) return id;
        } catch { }
    }

    function notify(text: string) { try { host.ui.toast?.(text); } catch { } }
    const automatic = requestSync && createWasmSettingsSync(requestSync, foreground, notify);
    function closeWrite(current: NonNullable<typeof writing>) {
        if (writing !== current) return;
        writing = undefined;
        try { current.write.close(); } catch { }
    }

    function revoke(providerId: string) {
        const previous = grants.get(providerId);
        if (!previous) return;
        grants.delete(providerId);
        if (previous === pending) pending = undefined;
        if (writing?.access === previous) closeWrite(writing);
        try { previous.lease.close(); } catch { }
    }

    function revokeAll() {
        accountRevision++;
        automatic?.setScope();
        for (const id of grants.keys()) revoke(id);
    }

    function read(provider: Provider) {
        const current = grants.get(provider.id);
        if (!current?.approved) return;
        if (foreground() === current.account) {
            try {
                const values = current.lease.read();
                if (values && grants.get(provider.id) === current && foreground() === current.account
                    && provider.fields.every(field => Object.hasOwn(values, field.option)
                        && isSharedSettingValue(field, values[field.option]))) return values;
            } catch { }
        }
        if (grants.get(provider.id) === current) revoke(provider.id);
    }

    async function authorize(provider: Provider) {
        if (grants.has(provider.id) || pending) return;
        const account = foreground();
        if (!account) return;
        const revision = accountRevision;
        let requested: Access | undefined;
        try {
            const lease = request?.(provider.id);
            if (!lease) { notify(provider.title + " · module indisponible."); return; }
            requested = { account, lease, approved: false };
            if (foreground() !== account || accountRevision !== revision) { lease.close(); return; }
            pending = requested;
            grants.set(provider.id, requested);
            const approved = await lease.approved;
            if (grants.get(provider.id) !== requested) return;
            if (approved !== true || foreground() !== account) { revoke(provider.id); return; }
            pending = undefined;
            requested.approved = true;
            if (read(provider)) notify(provider.title + " · disponible pour les sauvegardes.");
        } catch {
            if (grants.get(provider.id) !== requested) return;
            revoke(provider.id);
            if (foreground() === account && accountRevision === revision) notify("Impossible d’autoriser la lecture de ce module.");
        }
    }

    function planRestore(provider: Provider, field: Field, access: Access, previous: Value, value: Value): SunbirdWasmRestore | undefined {
        if (!requestWrite || previous === value) return;
        const recoveryValue = projectSharedSettingValue(field, previous);
        if (recoveryValue === undefined) return;
        const label = provider.fields.length === 1 ? field.title : provider.title + " · " + field.title;
        const showValue = (setting: Value) => {
            if (field.kind.type === "local-time") return clockText(setting);
            if (typeof setting === "string") return field.labels?.[setting] ?? setting;
            if (typeof setting === "number") return String(setting) + (field.unit ?? "");
            return setting ? "activé" : "désactivé";
        };
        const isUnchanged = () => grants.get(provider.id) === access && read(provider)?.[field.option] === previous;
        return {
            key: field.key,
            label,
            preview: label + " · " + showValue(previous) + " → " + showValue(value),
            previous: recoveryValue,
            isUnchanged,
            begin() {
                if (writing || !isUnchanged()) return null;
                const write = requestWrite(provider.id, field.option, previous, value);
                if (!write) return null;
                const current = { access, write };
                writing = current;
                if (grants.get(provider.id) !== access || foreground() !== access.account) {
                    closeWrite(current);
                    return null;
                }
                return { result: write.result, close: () => closeWrite(current) };
            }
        };
    }

    const prepareWasmRestore: PrepareSunbirdWasmRestore = preferences => {
        const plans = [];
        for (const provider of providers) {
            if (!Object.hasOwn(preferences, provider.plugin)) continue;
            const requested = preferences[provider.plugin];
            if (!requested || typeof requested !== "object") continue;
            const access = grants.get(provider.id);
            const current = access && read(provider);
            if (!access || !current) continue;
            for (const field of provider.fields) {
                if (!field.writable || !Object.hasOwn(requested, field.option)) continue;
                const next = toSharedSettingValue(field, requested[field.option]);
                if (next === undefined) continue;
                const plan = planRestore(provider, field, access, current[field.option], next);
                if (plan) plans.push(plan);
            }
        }
        return plans;
    };

    host.onAccountSwitch(revokeAll);
    host.onUnload(() => { active = false; revokeAll(); });
    return {
        title: "Réglages des modules Rust",
        description: "Autorise les modules à inclure leurs réglages dans les exports locaux et les modes Cloud qui envoient les modifications.",
        prepareWasmRestore: requestWrite && prepareWasmRestore,
        automaticWasmSettings: automatic,
        readOnlySettings: Object.fromEntries(providers.flatMap(provider =>
            provider.fields.map(field => [field.key, {
                title: field.title,
                default: projectSharedSettingValue(field, field.default),
                read: () => {
                    const value = read(provider)?.[field.option] ?? automatic?.read(field.key);
                    return value === undefined ? undefined : projectSharedSettingValue(field, value);
                }
            }])
        )),
        get buttons() {
            if (!foreground()) return [];
            const controls = providers.map(provider => {
                if (grants.get(provider.id)?.approved && read(provider)) {
                    return { label: "Retirer " + provider.consentLabel + " des sauvegardes", onPress: () => revoke(provider.id) };
                }
                return { label: "Inclure " + provider.consentLabel + " dans mes sauvegardes", onPress() { void authorize(provider); } };
            });
            return [...controls, ...automatic?.buttons ?? []];
        }
    };
}
