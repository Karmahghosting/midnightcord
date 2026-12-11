/*
 * Reconcile the persisted QuickCSS overlay with its encrypted Cloud item.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { CloudManifestEntry } from "../../src/api/SettingsSync/types.js";
import type { createSunbirdCloudCrypto, SunbirdCloudNonceSource } from "./cloud-crypto.mjs";
import { type createSunbirdCloudJsonClient, SunbirdCloudJsonError } from "./cloud-json-client.mjs";
import { readSunbirdCloudJsonQuickCss, writeSunbirdCloudJsonQuickCss } from "./cloud-json-restore.mjs";
import type { SunbirdUploadItem } from "./cloud-upload-progress.mjs";

export interface SunbirdQuickCssHost {
    supported(): boolean;
    quickCss(): string;
    setQuickCss?(css: string, expected?: string): boolean;
}

interface Snapshot {
    revision: string | null;
    css: string | null;
}

type SyncQuickCss = (
    cloud: Pick<ReturnType<typeof createSunbirdCloudJsonClient>, "getQuickCss" | "putQuickCss">,
    crypto: Pick<ReturnType<typeof createSunbirdCloudCrypto>, "encrypt" | "decrypt">,
    entry: CloudManifestEntry | null,
    nonceSource: SunbirdCloudNonceSource | undefined,
    isCurrent: () => boolean,
    restoredCss?: string,
    checkpoint?: SunbirdUploadItem
) => Promise<void>;

function normalize(css: string) {
    return css.trim() ? css : "";
}

function prepareUploadOnlyQuickCss(themes: Partial<SunbirdQuickCssHost> | undefined, notify: (message: string) => void): SyncQuickCss | undefined {
    if (typeof themes?.quickCss !== "function") return;
    const quickCss = themes.quickCss.bind(themes);
    let baseline: string;
    try { baseline = normalize(quickCss()); } catch { return; }

    let last: { revision: string; css: string; } | undefined;
    let unacknowledged: typeof last;
    let conflict = false;

    return async function uploadQuickCss(cloud, crypto, entry, nonceSource, isCurrent, _restoredCss, checkpoint) {
        if (!isCurrent()) return;
        if (!entry) {
            // A missing item can only be created again through the explicit upload flow.
            last = undefined;
            unacknowledged = undefined;
            checkpoint?.progress.clear();
            if (checkpoint && !await checkpoint.save()) throw new SunbirdCloudJsonError("credential_changed");
            return;
        }

        const revision = entry.etag;
        let previous = last;
        const incoming = previous?.revision === revision ? previous : {
            revision, css: await readSunbirdCloudJsonQuickCss(cloud, crypto, entry)
        };
        if (!isCurrent()) return;
        const local = normalize(quickCss());

        const reseeded = checkpoint?.progress.begin(revision);
        if (!reseeded && unacknowledged && revision !== unacknowledged.revision && incoming.css === unacknowledged.css) {
            // A write can succeed even when we lose the reply. Verify the Cloud copy before
            // treating the attempted value as the new local baseline.
            baseline = unacknowledged.css;
            previous = incoming;
            checkpoint?.progress.record("quickCss", incoming.css);
        }
        unacknowledged = undefined;
        last = incoming;

        const divergence = "Le QuickCSS a divergé. La feuille locale et la sauvegarde Cloud sont conservées.";
        if (checkpoint) {
            const action = checkpoint.progress.observe("quickCss", local, incoming.css, baseline);
            if (action === "unverified" || action === "conflict") notify(divergence);
            if (!await checkpoint.save(revision)) throw new SunbirdCloudJsonError("credential_changed");
            if (action !== "send" || !nonceSource || !isCurrent()) return;
        } else {
            if (local === incoming.css) {
                baseline = local;
                conflict = false;
                return;
            }
            if (local === baseline || conflict || !nonceSource) return;
            if (!previous || previous.css !== incoming.css) {
                conflict = true;
                notify(divergence);
                return;
            }
        }

        unacknowledged = { revision, css: local };
        try {
            const saved = await writeSunbirdCloudJsonQuickCss(cloud, crypto, entry, local, nonceSource, isCurrent);
            if (!isCurrent()) return;
            baseline = local;
            last = { revision: saved, css: local };
            if (checkpoint) {
                checkpoint.progress.record("quickCss", local);
                if (!await checkpoint.save(saved)) throw new SunbirdCloudJsonError("credential_changed");
            }
        } catch (error) {
            if (!(error instanceof SunbirdCloudJsonError) || error.code !== "version_conflict") throw error;
        }
        unacknowledged = undefined;
    };
}

export function prepareSunbirdQuickCss(
    themes: Partial<SunbirdQuickCssHost> | undefined,
    notify: (message: string) => void,
    options: { uploadOnly?: boolean; } = {}
): SyncQuickCss | undefined {
    if (options.uploadOnly) return prepareUploadOnlyQuickCss(themes, notify);
    if (typeof themes?.supported !== "function" || typeof themes.quickCss !== "function" || typeof themes.setQuickCss !== "function") return;
    const supported = themes.supported.bind(themes);
    const quickCss = themes.quickCss.bind(themes);
    const setQuickCss = themes.setQuickCss.bind(themes);
    let baseline: string;
    try {
        if (!supported()) return;
        baseline = normalize(quickCss());
    } catch { return; }

    let last: Snapshot | undefined;
    let unacknowledged: { revision: string | null; css: string; } | undefined;
    let conflict = false;
    let detached = false;

    function keepLocal(canWrite: boolean) {
        if (canWrite) {
            if (!conflict) notify("Le QuickCSS a divergé. La feuille locale et la sauvegarde Cloud sont conservées.");
            conflict = true;
        } else {
            detached = true;
            notify("QuickCSS modifié sur cet appareil. Il sera conservé jusqu’à la prochaine association.");
        }
    }

    return async function syncQuickCss(cloud, crypto, entry, nonceSource, isCurrent, restoredCss) {
        if (detached || !isCurrent() || !supported()) return;
        const revision = entry?.etag ?? null;
        const incoming = last?.revision === revision ? last : {
            revision, css: restoredCss ?? (entry ? await readSunbirdCloudJsonQuickCss(cloud, crypto, entry) : null)
        };
        if (!isCurrent()) return;

        let previous = last;
        if (unacknowledged && revision !== unacknowledged.revision && incoming.css === unacknowledged.css) {
            baseline = unacknowledged.css;
            previous = incoming;
        }
        unacknowledged = undefined;

        const rawLocal = quickCss();
        const local = normalize(rawLocal);
        const localEdited = local !== baseline;
        if (local === incoming.css) {
            baseline = local;
            conflict = false;
            last = incoming;
            return;
        }
        if (localEdited && (!nonceSource || !previous || previous.css !== incoming.css)) keepLocal(Boolean(nonceSource));
        if (conflict || detached) {
            last = incoming;
            return;
        }
        if (localEdited && nonceSource) {
            last = incoming;
            unacknowledged = { revision, css: local };
            try {
                const saved = await writeSunbirdCloudJsonQuickCss(cloud, crypto, entry, local, nonceSource, isCurrent);
                if (!isCurrent()) return;
                baseline = local;
                last = { revision: saved, css: local };
            } catch (error) {
                if (!(error instanceof SunbirdCloudJsonError) || error.code !== "version_conflict") throw error;
            }
            unacknowledged = undefined;
            return;
        }
        if (incoming.css !== null) {
            if (setQuickCss(incoming.css, rawLocal)) baseline = incoming.css;
            else keepLocal(Boolean(nonceSource));
        }
        last = incoming;
    };
}
