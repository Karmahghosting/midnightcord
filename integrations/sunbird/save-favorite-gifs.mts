/*
 * Midnightcord port of Vencord SaveFavoriteGIFs by thororen and contributors.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { sunbirdAccountLocation } from "./command-account.mts";
import {
    maxSunbirdNativeFavoriteRows,
    readSunbirdNativeGifRows,
    sunbirdNativeGifReader,
    type SunbirdGifReadHost
} from "./gif-teams-native-favorites.mjs";
import { isSnowflake } from "./portable-settings.mjs";

type Switch = { type: "switch"; title: string; default: boolean; onChange?(): void; };
type DownloadResult = "saved" | "cancelled" | "exists" | "invalid-location" | "unavailable" | "failed";
type CommandContext = { currentUserId: string | null; reply(text: string): void; };
type Report = (text: string) => unknown;

interface Host {
    platform?: string;
    settings: {
        define(schema: {
            saveFavoriteGifsEnabled: Switch;
            saveFavoriteGifsShowToolboxButton: Switch;
            saveFavoriteGifsExport?: { type: "button"; title: string; onPress(): void; };
        }): { readonly saveFavoriteGifsEnabled: boolean; readonly saveFavoriteGifsShowToolboxButton: boolean; };
    };
    commands?: {
        register(command: {
            name: string; description: string; execute(text: string, context: CommandContext): Promise<void>;
        }): () => void;
    };
    ui: {
        currentPlace?(): { currentUserId: string | null; };
        offerFileDownload?(options: { filename: string; data: Uint8Array; }): Promise<DownloadResult>;
        toast?(text: string): void;
    };
    discord?: SunbirdGifReadHost;
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const maxExportBytes = 8 * 1024 * 1024;
const unavailable = "Impossible d’exporter les GIF favoris.";

function exportBytes(gifs: readonly { url: string; }[]) {
    const length = gifs.reduce((total, gif) => total + gif.url.length + 1, -1);
    if (length > maxExportBytes) return;
    const bytes = new Uint8Array(length);
    let offset = 0;
    // The shared native GIF reader normalizes URLs to ASCII.
    for (const { url } of gifs) {
        if (offset > 0) bytes[offset++] = 10;
        for (let index = 0; index < url.length; index++) bytes[offset++] = url.charCodeAt(index);
    }
    return bytes;
}

export function registerSaveFavoriteGifs(host: Host, defaults: { enabled?: boolean; showToolboxButton?: boolean; } = {}, now = Date.now) {
    const { ui, commands } = host;
    const nativeReader = sunbirdNativeGifReader(host.discord);
    const accountLocation = sunbirdAccountLocation(host);
    const registerCommand = typeof commands?.register === "function" ? commands.register.bind(commands) : undefined;
    const toast = typeof ui.toast === "function" ? ui.toast.bind(ui) : undefined;
    if ((host.platform !== undefined && host.platform !== "windows") || typeof accountLocation.currentPlace !== "function"
        || typeof ui.offerFileDownload !== "function" || (!registerCommand && !toast)
        || !nativeReader
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const reader = nativeReader;
    const currentPlace = accountLocation.currentPlace.bind(accountLocation);
    const offer = ui.offerFileDownload.bind(ui);
    let active = true;
    let account: string | null | undefined;
    let pending: object | undefined;
    const exportFromNative = toast && function () {
        if (!active) return;
        const id = foreground();
        if (id) void save(id, toast);
        else toast("Le compte Discord actif est indisponible.");
    };
    const settings = host.settings.define({
        saveFavoriteGifsEnabled: {
            type: "switch", title: "Autoriser l’export des GIF favoris", default: defaults.enabled === true,
            onChange() { pending = undefined; }
        },
        saveFavoriteGifsShowToolboxButton: {
            type: "switch", title: "Afficher le bouton d’export dans Backpack", default: defaults.showToolboxButton !== false
        },
        ...(exportFromNative && {
            saveFavoriteGifsExport: { type: "button" as const, title: "Exporter mes GIF favoris", onPress: exportFromNative }
        })
    });

    function foreground() {
        if (!active) return;
        try {
            const id = currentPlace()?.currentUserId;
            if (isSnowflake(id) && (account === undefined || account === id)) return id;
        } catch { }
    }

    async function save(id: unknown, report: Report) {
        if (!isSnowflake(id) || foreground() !== id) return;
        if (!settings.saveFavoriteGifsEnabled) {
            report("Active l’export des GIF favoris dans les réglages Midnightcord.");
            return;
        }
        if (pending) {
            report("Un export de GIF est déjà en cours.");
            return;
        }
        const job = pending = {};
        const valid = () => pending === job && settings.saveFavoriteGifsEnabled === true && foreground() === id;
        let bytes: Uint8Array | undefined;
        try {
            const rows = await readSunbirdNativeGifRows(reader, id, valid, maxSunbirdNativeFavoriteRows);
            if (!valid()) return;
            if (!rows) {
                report(unavailable);
                return;
            }
            if (!rows.gifs.length) {
                report("Tu n’as aucun GIF favori à exporter.");
                return;
            }
            bytes = exportBytes(rows.gifs);
            if (!bytes) {
                report("Le fichier des GIF favoris dépasse la limite de 8 Mio.");
                return;
            }
            const date = new Date(now()).toISOString().slice(0, 10);
            if (!valid()) return;
            const result = await offer({ filename: `favorite-gifs-${date}.txt`, data: bytes });
            if (!valid() || result === "cancelled") return;
            if (result === "saved") {
                const count = rows.gifs.length;
                let message = `${count} GIF ${count === 1 ? "favori exporté" : "favoris exportés"}.`;
                const ignored = rows.skipped + rows.duplicates;
                if (ignored) message += ` ${ignored} ${ignored === 1 ? "lien ignoré" : "liens ignorés"}.`;
                report(message);
            } else if (result === "exists") {
                report("Ce fichier existe déjà. Choisis un nouveau nom pour l’exporter.");
            } else {
                report(unavailable);
            }
        } catch {
            if (valid()) report(unavailable);
        } finally {
            bytes?.fill(0);
            if (pending === job) pending = undefined;
        }
    }

    const removeCommand = registerCommand?.({
        name: "midnightcord-exporter-gifs",
        description: "Enregistre tes GIF favoris dans un fichier texte.",
        execute(_text, context) {
            return save(context.currentUserId ?? foreground(), text => context.reply(text));
        }
    });
    host.onAccountSwitch(id => {
        account = isSnowflake(id) ? id : null;
        pending = undefined;
    });
    host.onUnload(() => {
        active = false;
        pending = undefined;
        try { removeCommand?.(); } catch { }
    });

    return {
        title: "Exporter les GIF favoris",
        description: "Enregistre la liste de tes favoris Discord dans un fichier texte.",
        get buttons() {
            if (settings.saveFavoriteGifsEnabled !== true || !settings.saveFavoriteGifsShowToolboxButton || !exportFromNative) return;
            return [{
                label: "Exporter mes GIF favoris",
                onPress() {
                    if (settings.saveFavoriteGifsShowToolboxButton) exportFromNative();
                }
            }];
        }
    };
}
