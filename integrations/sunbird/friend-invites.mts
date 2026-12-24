/*
 * Midnightcord port of Vencord FriendInvites by afn and Dziurwa.
 * Copyright (c) 2023 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { registerFriendCodes } from "./friend-codes.mts";

type Panel = NonNullable<ReturnType<typeof registerFriendCodes>>["panel"];
type Action = { type: "button"; title: string; onPress(): void; };
interface Host {
    settings: { define(schema: {
        friendInvitesEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
        friendInvitesOpen: Action;
        friendInvitesCreate?: Action;
        friendInvitesRevoke?: Action;
    }): { readonly friendInvitesEnabled: boolean; }; };
}

export function registerFriendInvites(host: Host, defaults: { enabled?: boolean; } = {}, panel?: Panel) {
    if (!panel) return;
    const source = { title: "Mes invitations d’ami", enabled: (): boolean => settings.friendInvitesEnabled === true };
    const list: Action = { type: "button", title: "Voir mes liens d’amitié", onPress: () => panel.open(source, "list") };
    const create: Action = { type: "button", title: "Créer un lien d’amitié", onPress: () => panel.open(source, "create") };
    const revoke: Action = { type: "button", title: "Révoquer tous mes liens d’amitié", onPress: () => panel.open(source, "revoke") };
    const settings = host.settings.define({
        friendInvitesEnabled: {
            type: "switch", title: "Gérer mes invitations d’ami", default: defaults.enabled === true,
            onChange() { panel.close(source); }
        },
        friendInvitesOpen: list,
        ...(panel.canCreate && { friendInvitesCreate: create }),
        ...(panel.canRevoke && { friendInvitesRevoke: revoke })
    });
    const actions = [list, ...(panel.canCreate ? [create] : []), ...(panel.canRevoke ? [revoke] : [])];
    return {
        title: "FriendInvites", enabledSetting: "friendInvitesEnabled" as const,
        description: "Consulte tes liens d’amitié, leur échéance et leur nombre d’utilisations.",
        buttons: actions.map(({ title, onPress }) => ({ label: title, onPress }))
    };
}
