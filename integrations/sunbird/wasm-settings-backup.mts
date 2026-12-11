/* SPDX-License-Identifier: GPL-3.0-or-later */

import { isSnowflake } from "./portable-settings.mjs";
import { isSharedSettingValue, notificationVolumeProvider, wasmSettingsProviders } from "./wasm-settings-providers.mjs";

type Provider = typeof wasmSettingsProviders[number];
type Value = boolean | number;
const volume = notificationVolumeProvider.fields[0];

export type SunbirdVolumeWriteStatus = "applied" | "applied-stale" | "unchanged" | "conflict" | "denied" | "unavailable"
    | "busy" | "save-failed" | "callback-failed";

interface VolumeWrite {
    result: Promise<SunbirdVolumeWriteStatus>;
    close(): void;
}
interface SunbirdVolumeRestore {
    preview: string;
    isUnchanged(): boolean;
    begin(): VolumeWrite | null;
}

export type PrepareSunbirdVolumeRestore = (value: unknown) => SunbirdVolumeRestore | undefined;

export function describeSunbirdVolumeRestore(status: SunbirdVolumeWriteStatus) {
    switch (status) {
        case "applied": return "Le réglage du volume des notifications a été enregistré.";
        case "unchanged": return "Le volume des notifications correspond déjà à la sauvegarde.";
        case "conflict": return "Le volume a changé pendant la confirmation. Rouvre la restauration.";
        case "denied":
        case "applied-stale": return;
        case "busy": return "Le module de volume traite déjà une modification. Réessaie dans un instant.";
        case "save-failed": return "Sunbird n’a pas pu enregistrer le volume. Vérifie le réglage avant de réessayer.";
        case "callback-failed": return "Le volume a été enregistré. Redémarre le module pour terminer l’application.";
        default: return "Le module de volume des notifications est indisponible.";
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
        requestSidecarWrite?(id: string, key: string, expected: number, next: number): VolumeWrite | null;
    };
    ui: { currentPlace?(): { currentUserId?: string | null; }; toast?(message: string): void; };
    onAccountSwitch?(handler: () => void): void;
    onUnload?(handler: () => void): void;
}

export function registerWasmSettingsBackup(host: Host) {
    const request = host.settings.requestSidecarRead?.bind(host.settings);
    const requestWrite = host.settings.requestSidecarWrite?.bind(host.settings);
    if (!request || typeof host.ui.currentPlace !== "function" || typeof host.onAccountSwitch !== "function"
        || typeof host.onUnload !== "function") return;
    let active = true;
    let accountRevision = 0;
    const grants = new Map<string, Access>();
    let pending: Access | undefined;
    let writing: { access: Access; write: VolumeWrite; } | undefined;

    function foreground() {
        if (!active) return;
        try {
            const id = host.ui.currentPlace?.().currentUserId;
            if (isSnowflake(id)) return id;
        } catch { }
    }

    function notify(text: string) { try { host.ui.toast?.(text); } catch { } }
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

    const prepareVolumeRestore: PrepareSunbirdVolumeRestore = value => {
        if (!requestWrite || typeof value !== "number" || !isSharedSettingValue(volume.kind, value)) return;
        const access = grants.get(notificationVolumeProvider.id);
        const previous = read(notificationVolumeProvider)?.[volume.option];
        if (!access || typeof previous !== "number" || previous === value) return;
        const isUnchanged = () => grants.get(notificationVolumeProvider.id) === access && read(notificationVolumeProvider)?.[volume.option] === previous;
        return {
            preview: "Volume des notifications · " + previous + " % → " + value + " %",
            isUnchanged,
            begin() {
                if (writing || !isUnchanged()) return null;
                const write = requestWrite(notificationVolumeProvider.id, volume.option, previous, value);
                if (!write) return null;
                const current = { access, write };
                writing = current;
                if (grants.get(notificationVolumeProvider.id) !== access || foreground() !== access.account) {
                    closeWrite(current);
                    return null;
                }
                return { result: write.result, close: () => closeWrite(current) };
            }
        };
    };

    host.onAccountSwitch(revokeAll);
    host.onUnload(() => { active = false; revokeAll(); });
    return {
        title: "Réglages des modules Rust",
        description: "Autorise les modules à inclure leurs réglages dans les exports locaux et les sauvegardes Cloud en envoi uniquement.",
        prepareVolumeRestore: requestWrite && prepareVolumeRestore,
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
