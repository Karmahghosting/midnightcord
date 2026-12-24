/* Midnightcord. SPDX-License-Identifier: GPL-3.0-or-later */

import type { MessageLogPlace } from "./message-log-cache-scope.mts";

type Switch = { type: "switch"; title: string; default: boolean; };
type Options = { noDmWhileStreamingEnabled: Switch; noDmWhileStreamingGroups: Switch; };

export function registerNoDmWhileStreaming(host: {
    settings: { define(schema: Options): Readonly<Record<keyof Options, boolean>>; };
}, defaults: { enabled?: boolean; hideGroups?: boolean; } = {}, isSharing?: (account: string) => boolean) {
    if (!isSharing) return;
    const settings = host.settings.define({
        noDmWhileStreamingEnabled: { type: "switch", title: "Masquer les alertes Midnightcord des MP pendant mon partage d’écran", default: defaults.enabled === true },
        noDmWhileStreamingGroups: { type: "switch", title: "Masquer aussi les alertes des groupes privés", default: defaults.hideGroups === true }
    });
    return {
        suppress(scope: MessageLogPlace, channelKind?: unknown) {
            return settings.noDmWhileStreamingEnabled === true && scope.guildId === null
                && (channelKind === 1 || (channelKind === 3 && settings.noDmWhileStreamingGroups === true))
                && isSharing(scope.accountId);
        },
        module: { title: "NoDMWhileStreaming", description: "Coupe les nouvelles alertes de MP de Midnightcord pendant ton partage Discord." }
    };
}
