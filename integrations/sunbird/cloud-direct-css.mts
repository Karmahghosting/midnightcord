/*
 * Reconcile the persisted QuickCSS overlay with its encrypted Cloud item.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { CloudManifestEntry } from "../../src/api/SettingsSync/types.js";
import type { createSunbirdCloudCrypto, SunbirdCloudNonceSource } from "./cloud-crypto.mjs";
import { type createSunbirdCloudJsonClient, SunbirdCloudJsonError } from "./cloud-json-client.mjs";
import { readSunbirdCloudJsonQuickCss, writeSunbirdCloudJsonQuickCss } from "./cloud-json-restore.mjs";

export interface SunbirdQuickCssHost {
    supported(): boolean;
    quickCss(): string;
    setQuickCss?(css: string, expected?: string): boolean;
}

interface Snapshot {
    revision: string | null;
    css: string | null;
}

function normalize(css: string) {
    return css.trim() ? css : "";
}

export function prepareSunbirdQuickCss(themes: Partial<SunbirdQuickCssHost> | undefined, notify: (message: string) => void) {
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

    return async function syncQuickCss(
        cloud: ReturnType<typeof createSunbirdCloudJsonClient>,
        crypto: ReturnType<typeof createSunbirdCloudCrypto>,
        entry: CloudManifestEntry | null,
        nonceSource: SunbirdCloudNonceSource | undefined,
        isCurrent: () => boolean,
        restoredCss?: string
    ) {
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
