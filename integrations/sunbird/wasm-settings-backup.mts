/* SPDX-License-Identifier: GPL-3.0-or-later */

import { isSnowflake } from "./portable-settings.mjs";
import { isSharedSettingValue, wasmSettingsProviders } from "./wasm-settings-providers.mjs";

type Provider = typeof wasmSettingsProviders[number];
type Value = boolean | number;

interface ReadConsent {
    approved: Promise<boolean>;
    read(): Record<string, Value> | null;
    close(): void;
}
interface Access { account: string; lease: ReadConsent; approved: boolean; }

interface Host {
    settings: { requestSidecarRead?(id: string): ReadConsent | null; };
    ui: { currentPlace?(): { currentUserId?: string | null; }; toast?(message: string): void; };
    onAccountSwitch?(handler: () => void): void;
    onUnload?(handler: () => void): void;
}

export function registerWasmSettingsBackup(host: Host) {
    const request = host.settings.requestSidecarRead?.bind(host.settings);
    if (!request || typeof host.ui.currentPlace !== "function" || typeof host.onAccountSwitch !== "function"
        || typeof host.onUnload !== "function") return;
    let active = true;
    let accountRevision = 0;
    const grants = new Map<string, Access>();
    let pending: Access | undefined;

    function foreground() {
        if (!active) return;
        try {
            const id = host.ui.currentPlace?.().currentUserId;
            if (isSnowflake(id)) return id;
        } catch { }
    }

    function notify(text: string) { try { host.ui.toast?.(text); } catch { } }
    function revoke(providerId: string) {
        const previous = grants.get(providerId);
        if (!previous) return;
        grants.delete(providerId);
        if (previous === pending) pending = undefined;
        try { previous.lease.close(); } catch { }
    }

    function revokeAll() {
        accountRevision++;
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
                        && isSharedSettingValue(field.kind, values[field.option]))) return values;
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

    host.onAccountSwitch(revokeAll);
    host.onUnload(() => { active = false; revokeAll(); });
    return {
        title: "Réglages des modules Rust",
        description: "Autorise les modules à inclure leurs réglages dans les exports locaux et les sauvegardes Cloud en envoi uniquement.",
        readOnlySettings: Object.fromEntries(wasmSettingsProviders.flatMap(provider =>
            provider.fields.map(field => [field.key, {
                title: field.title,
                default: field.default,
                read: () => read(provider)?.[field.option]
            }])
        )),
        get buttons() {
            if (!foreground()) return [];
            return wasmSettingsProviders.map(provider => {
                if (grants.get(provider.id)?.approved && read(provider)) {
                    return { label: "Retirer " + provider.consentLabel + " des sauvegardes", onPress: () => revoke(provider.id) };
                }
                return { label: "Inclure " + provider.consentLabel + " dans mes sauvegardes", onPress() { void authorize(provider); } };
            });
        }
    };
}
