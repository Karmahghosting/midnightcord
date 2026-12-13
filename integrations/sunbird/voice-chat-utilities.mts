/*
 * Midnightcord port of the VoiceChatUtilities draft mention action.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { createMemberVoiceCount, type MemberVoiceCountHost } from "./member-count-voice.mts";
import { isSnowflake } from "./portable-settings.mjs";

type Place = { accountId: string; guildId: string; channelId: string; };
type MenuContext = { currentUserId?: unknown; guildId?: unknown; channelId?: unknown; target?: unknown; id?: unknown; };
type Section =
    | { type: "text"; text: string; }
    | { type: "code"; text: string; monospace: boolean; }
    | { type: "buttons"; buttons: { label: string; onPress(): void; }[]; };
type Page = { revoke(): void; };
type Preview = { place: Place; room: string; members: string[]; expiresAt: number; page?: Page; };

interface Host extends Omit<MemberVoiceCountHost, "ui"> {
    settings: { define(schema: { voiceChatUtilitiesEnabled: {
        type: "switch"; title: string; default: boolean; onChange(): void;
    }; }): { readonly voiceChatUtilitiesEnabled: boolean; }; };
    ui: Omit<MemberVoiceCountHost["ui"], "currentPlace"> & {
        currentPlace?(): { currentUserId?: unknown; guildId?: unknown; channelId?: unknown; };
        supportsRevocablePageOnClose?: boolean;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        addMenuAction?(options: {
            target: "channel"; label: string; visible(context: MenuContext): boolean; onPress(context: MenuContext): void;
        }): (() => void) | undefined;
        insertComposerForForeground?(draft: { accountId: string; channelId: string; text: string; }): Promise<boolean>;
        toast?(text: string): void;
    };
}

const label = "Préparer les mentions du salon vocal";
// At most 24 UTF-16 units per mention including the separator, below the standard message limit.
const memberLimit = 80;
const previewLifetime = 45_000;

export function registerVoiceChatUtilities(host: Host, defaults: { enabled?: boolean; } = {}, now = Date.now) {
    const { ui } = host;
    if (ui.supportsRevocablePageOnClose !== true || typeof ui.currentPlace !== "function"
        || typeof ui.openRevocablePage !== "function" || typeof ui.addMenuAction !== "function"
        || typeof ui.insertComposerForForeground !== "function" || typeof host.sleep !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const readPlace = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const addMenu = ui.addMenuAction.bind(ui);
    const insert = ui.insertComposerForForeground.bind(ui);
    const sleep = host.sleep.bind(host);
    const roster = createMemberVoiceCount(host, enabled, false);
    if (!roster) return;

    let active = true;
    let account: string | null | undefined;
    let menu: (() => void) | undefined;
    let preview: Preview | undefined;
    let inserting = false;
    const settings = host.settings.define({
        voiceChatUtilitiesEnabled: {
            type: "switch", title: "Préparer les mentions depuis le menu vocal", default: defaults.enabled === true, onChange: refresh
        }
    });

    function enabled() { return active && settings.voiceChatUtilitiesEnabled === true; }

    function foreground(): Place | undefined {
        if (!enabled()) return;
        try {
            const { currentUserId, guildId, channelId } = readPlace();
            if (isSnowflake(currentUserId) && isSnowflake(guildId) && isSnowflake(channelId)
                && (account === undefined || account === currentUserId)) return { accountId: currentUserId, guildId, channelId };
        } catch { }
    }

    function samePlace(place: Place) {
        const current = foreground();
        return place.accountId === current?.accountId && place.guildId === current.guildId && place.channelId === current.channelId;
    }

    function selection(context: MenuContext) {
        const place = foreground();
        if (!place || context.target !== "channel" || !isSnowflake(context.id) || context.currentUserId !== place.accountId
            || (context.guildId != null && context.guildId !== place.guildId)
            || (context.channelId != null && context.channelId !== context.id)) return;
        const room = context.id;
        const state = roster?.occupancy(place, room);
        if (state?.joined && state.count > 1 && state.count <= memberLimit + 1) return { place, room };
    }

    function notify(text: string) { try { ui.toast?.(text); } catch { } }

    function close(expected = preview) {
        if (preview !== expected) return false;
        preview = undefined;
        try { expected?.page?.revoke(); return true; } catch { return false; }
    }

    function current(expected: Preview) {
        return preview === expected && samePlace(expected.place) && now() < expected.expiresAt;
    }

    async function watch(expected: Preview) {
        while (current(expected)) await sleep(1_000);
        close(expected);
    }

    async function confirm(expected: Preview) {
        if (inserting || !expected.page) return;
        const valid = current(expected);
        const dismissed = close(expected);
        if (!valid || !dismissed || !samePlace(expected.place) || now() >= expected.expiresAt) return;
        const members = roster?.joinedRoomMembers(expected.place, expected.room, memberLimit);
        if (!members || members.length !== expected.members.length || members.some((member, index) => member !== expected.members[index])) {
            notify("Les participants ont changé. Rouvre le menu vocal pour vérifier la nouvelle liste.");
            return;
        }
        inserting = true;
        const { accountId, channelId } = expected.place;
        const text = members.map(member => "<@" + member + ">").join(" ") + " ";
        try {
            const applied = await insert({ accountId, channelId, text });
            if (samePlace(expected.place)) notify(applied ? "Mentions insérées dans le brouillon." : "Impossible d’insérer les mentions dans ce brouillon.");
        } catch {
            if (samePlace(expected.place)) notify("Impossible d’insérer les mentions dans ce brouillon.");
        } finally { inserting = false; }
    }

    function press(context: MenuContext) {
        const selected = selection(context);
        if (!selected || inserting) return;
        const { place, room } = selected;
        const members = roster?.joinedRoomMembers(place, room, memberLimit);
        if (!members?.length || !close()) return;
        const expected: Preview = { place, room, members, expiresAt: now() + previewLifetime };
        preview = expected;
        const mentions = members.map(member => "<@" + member + ">");
        const lines: string[] = [];
        for (let index = 0; index < mentions.length; index += 2) lines.push(mentions.slice(index, index + 2).join(" "));
        try {
            expected.page = open({
                title: label,
                sections: [
                    { type: "text", text: `${members.length} ${members.length === 1 ? "participant" : "participants"} du salon vocal. Les mentions seront insérées dans le brouillon du salon affiché.` },
                    { type: "code", text: lines.join("\n"), monospace: true },
                    { type: "buttons", buttons: [{ label: "Insérer dans le brouillon", onPress: () => { void confirm(expected); } }] }
                ],
                onClose() { if (preview === expected) preview = undefined; }
            });
            if (current(expected)) void watch(expected).catch(() => close(expected));
            else expected.page.revoke();
        } catch { close(expected); }
    }

    function refresh() {
        roster?.refresh();
        if (!enabled()) {
            close();
            const previous = menu;
            menu = undefined;
            try { previous?.(); } catch { }
        } else if (!menu) {
            try { menu = addMenu({ target: "channel", label, visible: context => Boolean(selection(context)), onPress: press }); } catch { }
        }
    }

    host.onAccountSwitch(value => { account = isSnowflake(value) ? value : null; close(); });
    host.onUnload(() => { active = false; refresh(); });
    refresh();
    return { title: "VoiceChatUtilities", description: "Prépare dans le brouillon les mentions des personnes connectées avec toi en vocal.", refresh };
}
