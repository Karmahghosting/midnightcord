/* Midnightcord. SPDX-License-Identifier: GPL-3.0-or-later */

import type { MessageLogPlace } from "./message-log-cache-scope.mts";
import type { PrivateNotificationFilter } from "./private-notifications.mts";

type Switch = { type: "switch"; title: string; default: boolean; onChange?(): void; };
type Options = {
    noDmWhileStreamingEnabled: Switch;
    noDmWhileStreamingGroups: Switch;
    noDmWhileStreamingManual: Switch;
    noDmWhileStreamingSidebar?: Switch;
};

export function registerNoDmWhileStreaming(host: {
    settings: { define(schema: Options): Readonly<Partial<Record<keyof Options, boolean>>>; };
    ui?: { supportsHiddenConversations?: boolean; hide?(target: string): () => void; };
    onUnload?(callback: () => void): void;
}, defaults: { enabled?: boolean; hideGroups?: boolean; } = {}, isSharing?: (account: string) => boolean,
onSharingChange?: (listener: (account?: string) => void) => () => void) {
    if (!isSharing) return;
    let active = true;
    let sharingAccount: string | undefined;
    const listeners = new Set<() => void>();
    let restore: (() => void) | undefined;
    const hide = host.ui?.supportsHiddenConversations === true ? host.ui.hide?.bind(host.ui) : undefined;
    const enabled = () => active && settings.noDmWhileStreamingEnabled === true;
    const streaming = (account?: string) => settings.noDmWhileStreamingManual === true || (!!account && isSharing(account));
    const suppress = (account: string, kind: unknown) => enabled()
        && (kind === 1 || (kind === 3 && settings.noDmWhileStreamingGroups === true)) && streaming(account);

    function refreshSidebar() {
        if (enabled() && settings.noDmWhileStreamingSidebar === true && streaming(sharingAccount)) {
            try { restore ??= hide?.("dm.conversations"); } catch { }
        } else if (restore) {
            try { restore(); } catch { }
            restore = undefined;
        }
        for (const listener of listeners) listener();
    }
    const settings = host.settings.define({
        noDmWhileStreamingEnabled: { type: "switch", title: "Masquer les alertes des MP pendant mon partage d’écran", default: defaults.enabled === true, onChange: refreshSidebar },
        noDmWhileStreamingGroups: { type: "switch", title: "Masquer aussi les alertes des groupes privés", default: defaults.hideGroups === true },
        noDmWhileStreamingManual: { type: "switch", title: "Activer le mode Streamer de Midnightcord même hors partage", default: false, onChange: refreshSidebar },
        ...(hide && onSharingChange ? { noDmWhileStreamingSidebar: {
            type: "switch" as const, title: "Masquer la liste des MP, groupes compris, en mode Streamer", default: false, onChange: refreshSidebar
        } } : {})
    });
    const unsubscribe = onSharingChange?.(account => {
        sharingAccount = account;
        refreshSidebar();
    });
    host.onUnload?.(() => {
        active = false;
        listeners.clear();
        unsubscribe?.();
        refreshSidebar();
    });
    const native: PrivateNotificationFilter = {
        enabled: () => enabled() && streaming(sharingAccount),
        suppress: state => suppress(state.accountId, state.kind)
    };
    return {
        native,
        // Other plugins can follow the share even when MP filtering is off.
        isStreaming: (account: string) => active && (isSharing(account) || (enabled() && settings.noDmWhileStreamingManual === true)),
        onStreamerChange(listener: () => void) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        suppress(scope: MessageLogPlace, channelKind?: unknown) {
            return scope.guildId === null && suppress(scope.accountId, channelKind);
        },
        module: {
            title: "NoDMWhileStreaming", refresh: refreshSidebar,
            description: "Masque les nouvelles alertes de MP pendant ton partage Discord ou en mode Streamer manuel."
        }
    };
}
