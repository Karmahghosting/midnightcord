/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";

import { registerPermissionsViewer } from "../permissions-viewer.mts";

const owner = "222222222222222221";
const otherAccount = "222222222222222222";
const visibleGuild = "222222222222222223";
const foregroundGuild = "222222222222222224";
const foregroundChannel = "222222222222222225";
const context = { id: visibleGuild, guildId: visibleGuild, target: "guild", currentUserId: owner };
const channelContext = { id: foregroundChannel, channelId: foregroundChannel, target: "channel", currentUserId: owner };
const id = index => String(222222222222222230n + BigInt(index));
const everyone = { id: visibleGuild, name: "@everyone", position: 0, permissions: "0" };
const role = (index, permissions = "0") => ({ id: id(index), name: "Rôle " + index, position: index, permissions });
const ok = roles => ({ status: 200, ok: true, text: () => JSON.stringify(roles) });
const buttons = page => page.sections.flatMap(section => section.buttons ?? []);
const namedButton = (page, label) => buttons(page).find(button => button.label === label);
const channel = (permission_overwrites = []) => ({ id: foregroundChannel, guild_id: foregroundGuild, type: 0, permission_overwrites });
const overwrite = (id, type, allow = "0", deny = "0") => ({ id, type, allow, deny });

function fixture({
    responder = async () => ok([everyone]), scopedResponder, enabled, permissionsSortOrder, revocable = true, onOpen, unsupportedChannel = false
} = {}) {
    let schema, sort, switchAccount, unload;
    const actions = new Map(), removed = new Set();
    const place = { channelId: foregroundChannel, guildId: foregroundGuild, currentUserId: owner };
    const settings = { permissionsViewerEnabled: false };
    const requests = [], scopedRequests = [];
    const pages = [];
    const toasts = [];
    const registered = registerPermissionsViewer({
        settings: { define(spec) {
            schema = spec.permissionsViewerEnabled;
            sort = spec.permissionsViewerSortOrder;
            settings.permissionsViewerEnabled = schema.default;
            settings.permissionsViewerSortOrder = sort.default;
            return settings;
        } },
        ui: {
            currentPlace: () => ({ ...place }),
            ...(scopedResponder && { supportsRevocablePageOnClose: true }),
            addMenuAction(spec) {
                if (spec.target === "channel" && unsupportedChannel) throw new Error("Unsupported menu");
                actions.set(spec.target, spec);
                return () => { removed.add(spec.target); };
            },
            ...(revocable && { openRevocablePage(options) {
                const page = { ...options, revoked: false, revoke() { this.revoked = true; } };
                pages.push(page);
                onOpen?.(place);
                return page;
            } }),
            toast: value => toasts.push(value)
        },
        discord: {
            async get(path) { requests.push(path); return responder(path); },
            ...(scopedResponder && { async getForForeground(account, path) { scopedRequests.push([account, path]); return scopedResponder(account, path); } })
        },
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { unload = handler; }
    }, { enabled, permissionsSortOrder });
    const action = actions.get("guild"), channelAction = actions.get("channel"), userAction = actions.get("user");
    return {
        registered, action, channelAction, userAction, settings, place, requests, scopedRequests, pages, toasts, switchAccount, unload,
        get removed() { return removed.has("guild"); },
        get channelRemoved() { return removed.has("channel"); },
        get userRemoved() { return removed.has("user"); },
        disable() { settings.permissionsViewerEnabled = false; schema.onChange(); },
        sort(value) { settings.permissionsViewerSortOrder = value; sort.onChange(); },
        async press(selected = context) { action?.onPress(selected); await setImmediate(); },
        async pressChannel(selected = channelContext) { channelAction?.onPress(selected); await setImmediate(); },
        async pressUser(selected) { userAction?.onPress(selected); await setImmediate(); }
    };
}

test("requires a revocable host and calls the exact guild route only on a valid native menu press", async () => {
    const unsupported = fixture({ revocable: false });
    assert.equal(unsupported.registered, undefined);
    assert.equal(unsupported.action, undefined);
    const disabled = fixture({ enabled: false });
    assert.equal(disabled.action.visible(context), false);
    await disabled.press();
    assert.deepEqual(disabled.requests, []);

    const f = fixture();
    assert.equal(f.action.target, "guild");
    assert.equal(f.action.visible(context), true);
    for (const invalid of [
        { ...context, target: "channel" },
        { ...context, id: visibleGuild + "?x=1" },
        { ...context, id: visibleGuild + "\n" },
        { ...context, guildId: foregroundGuild },
        { ...context, currentUserId: otherAccount }
    ]) {
        assert.equal(f.action.visible(invalid), false);
        await f.press(invalid);
    }
    assert.deepEqual(f.requests, []);
    f.place.currentUserId = null;
    await f.press();
    assert.deepEqual(f.requests, []);
    f.place.currentUserId = owner;
    await f.press();
    assert.deepEqual(f.requests, ["/guilds/" + visibleGuild + "/roles"]);
    assert.equal(f.pages.length, 1);
});

test("shows sorted roles, pages locally and decodes each role's declared high and unknown bits", async () => {
    const permissions = (8n | (1n << 11n) | (1n << 52n) | (1n << 61n)).toString();
    const declared = { ...role(12, permissions), name: "  Nom\u202e \nvisible  " };
    const roles = [everyone, ...Array.from({ length: 11 }, (_, i) => role(i + 1)), declared];
    const f = fixture({ responder: async () => ok(roles) });
    await f.press();
    const list = f.pages[0];
    assert.match(list.sections[0].text, /1 à 10 sur 13/);
    const selected = buttons(list)[0];
    assert.match(selected.label, /^Nom +visible$/);
    const next = namedButton(list, "Page suivante");
    selected.onPress();
    assert.equal(list.revoked, true);
    const detail = f.pages[1];
    assert.equal(detail.title, selected.label);
    assert.match(detail.sections[0].text, new RegExp(permissions));
    assert.deepEqual(detail.sections[1].text.split("\n"),
        ["Administrateur", "Envoyer des messages", "Ignorer le mode lent", "Permission non répertoriée (bit 61)"]);
    next.onPress();
    assert.equal(f.pages.length, 2);
    namedButton(detail, "Retour aux rôles").onPress();
    namedButton(f.pages[2], "Page suivante").onPress();
    const second = f.pages[3];
    assert.match(second.sections[0].text, /11 à 13 sur 13/);
    assert.equal(buttons(second)[2].label, "@everyone");
    namedButton(second, "@everyone").onPress();
    assert.equal(f.pages[4].sections[1].text, "Aucune permission déclarée.");
    assert.equal(f.requests.length, 1);
});

test("rejects foreign, duplicate, malformed and inaccessible results without showing raw responses", async () => {
    for (const response of [
        ok([{ ...everyone, id: foregroundGuild }]),
        ok([everyone, everyone]),
        ok([everyone, { ...role(1), permissions: "0\n" }]),
        ok([everyone, { ...role(1), permissions: 9_007_199_254_740_992 }]),
        ok([everyone, { ...role(1), position: null }]),
        { status: 200, ok: true, text: () => "invalid service detail" },
        { status: 403, ok: false, text() { throw new Error("should not read denied response"); } }
    ]) {
        const f = fixture({ responder: async () => response });
        await f.press();
        assert.equal(f.pages.length, 0);
        assert.deepEqual(f.toasts, ["Impossible de lire les rôles de ce serveur."]);
    }
});

test("discards stale and duplicate reads and revokes details on account switch, disable or unload", async () => {
    let resolve, responseRead = false;
    const pending = fixture({ responder: () => new Promise(settle => { resolve = settle; }) });
    pending.action.onPress(context);
    pending.action.onPress(context);
    assert.equal(pending.requests.length, 1);
    pending.switchAccount(otherAccount);
    pending.place.currentUserId = otherAccount;
    resolve({ ...ok([everyone]), text() { responseRead = true; return JSON.stringify([everyone]); } });
    await setImmediate();
    assert.equal(responseRead, false);
    assert.equal(pending.pages.length, 0);

    const opened = fixture();
    await opened.press();
    const detail = namedButton(opened.pages[0], "@everyone");
    detail.onPress();
    opened.switchAccount(otherAccount);
    opened.place.currentUserId = otherAccount;
    assert.equal(opened.pages[1].revoked, true);
    detail.onPress();
    assert.equal(opened.pages.length, 2);
    opened.unload();
    assert.equal(opened.removed, true);

    const disabled = fixture();
    await disabled.press();
    disabled.disable();
    assert.equal(disabled.pages[0].revoked, true);
    const duringOpen = fixture({ onOpen: place => { place.currentUserId = otherAccount; } });
    await duringOpen.press();
    assert.equal(duringOpen.pages[0].revoked, true);
});

test("the salon menu reads only the native menu's currently open guild channel in the foreground account", async () => {
    const f = fixture({ responder: async () => ok(channel()) });
    assert.equal(f.channelAction.target, "channel");
    assert.equal(f.channelAction.visible(channelContext), true);
    for (const invalid of [
        { ...channelContext, target: "guild" },
        { ...channelContext, id: foregroundChannel + "?query=1" },
        { ...channelContext, channelId: id(1) },
        { ...channelContext, id: id(1), channelId: id(1), guildId: foregroundGuild },
        { ...channelContext, guildId: visibleGuild },
        { ...channelContext, currentUserId: otherAccount }
    ]) {
        assert.equal(f.channelAction.visible(invalid), false);
        await f.pressChannel(invalid);
    }
    f.place.guildId = null;
    assert.equal(f.channelAction.visible(channelContext), false);
    await f.pressChannel();
    assert.deepEqual(f.requests, []);
    f.place.guildId = foregroundGuild;
    await f.pressChannel();
    assert.deepEqual(f.requests, ["/channels/" + foregroundChannel]);
    assert.equal(f.pages[0].title, "Permissions du salon");
    assert.match(f.pages[0].sections[0].text, /aucune règle spécifique/);
    assert.equal(buttons(f.pages[0]).length, 0);
    f.unload();
    assert.equal(f.channelRemoved, true);
    assert.equal(f.pages[0].revoked, true);

    const unsupported = fixture({ unsupportedChannel: true });
    assert.equal(unsupported.channelAction, undefined);
    await unsupported.press();
    assert.equal(unsupported.pages.length, 1);
});

test("lists and paginates only declared overwrites, keeping role and member IDs, allowed and denied bits distinct", async () => {
    const memberId = id(20);
    const roleId = id(1);
    const unknownBit = (1n << 61n).toString();
    const values = [
        { ...overwrite(memberId, 1, "2048", unknownBit), name: "private member detail" },
        overwrite(roleId, 0, "0", "16"),
        overwrite(foregroundGuild, 0, "1024", "2048"),
        ...Array.from({ length: 10 }, (_, i) => overwrite(id(i + 2), 0))
    ];
    const f = fixture({ responder: async () => ok(channel(values)) });
    await f.pressChannel();
    const first = f.pages[0];
    assert.match(first.sections[0].text, /1 à 10 sur 13/);
    assert.equal(buttons(first)[0].label, "@everyone");
    assert.equal(buttons(first)[1].label, "Rôle · " + roleId);
    namedButton(first, "@everyone").onPress();
    assert.equal(first.revoked, true);
    assert.deepEqual(f.pages[1].sections.slice(0, 2), [
        { type: "text", title: "Autorisations déclarées", text: "Voir les salons" },
        { type: "text", title: "Refus déclarés", text: "Envoyer des messages" }
    ]);
    namedButton(f.pages[1], "Retour aux règles").onPress();
    namedButton(f.pages[2], "Page suivante").onPress();
    const second = f.pages[3];
    assert.match(second.sections[0].text, /11 à 13 sur 13/);
    namedButton(second, "Membre · " + memberId).onPress();
    assert.deepEqual(f.pages[4].sections.slice(0, 2).map(section => section.text),
        ["Envoyer des messages", "Permission non répertoriée (bit 61)"]);
    assert.equal(f.requests.length, 1);
});

test("rejects foreign, redacted, unsupported or denied channels without following another resource", async () => {
    let readDenied = false;
    const denied = status => ({ status, ok: false, text() { readDenied = true; return "sensitive error data"; } });
    for (const response of [
        ok({ ...channel(), id: id(1) }),
        ok({ ...channel(), guild_id: visibleGuild }),
        ok({ ...channel(), guild_id: null }),
        ok({ ...channel(), type: 12, parent_id: id(1) }),
        ok({ ...channel(), type: 1 }),
        ok({ ...channel([overwrite(foregroundGuild, 0, "0", "1024")]), flags: 1 << 17 }),
        ok({ ...channel(), permission_overwrites: undefined }),
        ok(channel([overwrite(id(1), 0, "32\n")])),
        ok(channel([overwrite(id(1), 0, 32)])),
        ok(channel([overwrite(id(1), 2)])),
        ok(channel([overwrite(id(1), 0), overwrite(id(1), 1)])),
        ok(channel([overwrite(foregroundGuild, 1)])),
        denied(403),
        denied(404)
    ]) {
        const f = fixture({ responder: async () => response });
        await f.pressChannel();
        assert.deepEqual(f.requests, ["/channels/" + foregroundChannel]);
        assert.deepEqual(f.pages, []);
        assert.deepEqual(f.toasts, ["Impossible de lire les permissions de ce salon."]);
    }
    assert.equal(readDenied, false);
});

test("throws away delayed channel data after navigation or a switch and revokes the previous native page", async () => {
    for (const leave of [
        f => { f.place.channelId = id(1); },
        f => { f.place.guildId = visibleGuild; },
        f => { f.switchAccount(otherAccount); f.place.currentUserId = otherAccount; }
    ]) {
        let settle, responseRead = false;
        const f = fixture({ responder: () => new Promise(resolve => { settle = resolve; }) });
        f.channelAction.onPress(channelContext);
        leave(f);
        settle({ ...ok(channel()), text() { responseRead = true; return JSON.stringify(channel()); } });
        await setImmediate();
        assert.equal(responseRead, false);
        assert.deepEqual(f.pages, []);
    }
    const f = fixture({ responder: async () => ok(channel([overwrite(foregroundGuild, 0)])) });
    await f.pressChannel();
    const old = namedButton(f.pages[0], "@everyone");
    f.switchAccount(otherAccount);
    f.place.currentUserId = otherAccount;
    old.onPress();
    assert.equal(f.pages.length, 1);
    assert.equal(f.pages[0].revoked, true);
});

const selectedUser = id(20);
const memberContext = { id: selectedUser, userId: selectedUser, currentUserId: owner, channelId: foregroundChannel, target: "user", guildId: foregroundGuild };
const memberPath = "/guilds/" + foregroundGuild + "/members/" + selectedUser;
const guildPath = "/guilds/" + foregroundGuild;
const guildEveryone = { ...everyone, id: foregroundGuild, permissions: "1024" };
const member = { user: { id: selectedUser, username: "test" }, nick: " Membre\u202e visible ", roles: [id(1), id(2)] };
const guild = {
    id: foregroundGuild, owner_id: owner,
    roles: [guildEveryone, role(1, "2048"), role(2, "3072"), role(3, "8")]
};

test("the member menu reads exactly the selected account's member and guild, with a choice of attribution order", async () => {
    const f = fixture({ scopedResponder: (_account, path) => path === memberPath ? ok(member) : ok(guild) });
    assert.equal(f.userAction.visible(memberContext), true);
    assert.deepEqual(f.scopedRequests, []);
    await f.pressUser(memberContext);
    assert.deepEqual(f.scopedRequests, [[owner, memberPath], [owner, guildPath]]);
    assert.deepEqual(f.requests, []);
    const summary = f.pages[0];
    assert.equal(summary.title, "Permissions du membre");
    assert.match(summary.sections[0].title, /^Membre +visible$/u);
    namedButton(summary, "Origine des permissions").onPress();
    const high = f.pages[1];
    assert.match(high.sections[0].text, /Envoyer des messages · Rôle 2/u);
    assert.match(high.sections[0].text, /Voir les salons · Rôle 2/u);
    assert.doesNotMatch(high.sections[0].text, /Administrateur|Rôle 3/u);
    f.sort("1");
    assert.equal(high.revoked, true);
    await f.pressUser(memberContext);
    namedButton(f.pages.at(-1), "Origine des permissions").onPress();
    const low = f.pages.at(-1);
    assert.match(low.sections[0].text, /Envoyer des messages · Rôle 1/u);
    assert.match(low.sections[0].text, /Voir les salons · @everyone/u);
    namedButton(low, "Retour au membre").onPress();
    namedButton(f.pages.at(-1), "Rôles attribués").onPress();
    const roles = f.pages.at(-1);
    assert.deepEqual(buttons(roles).map(button => button.label), ["Rôle 2", "Rôle 1", "@everyone", "Retour au membre"]);
    roles.onClose();
    assert.equal(roles.revoked, true);
    f.unload();
    assert.equal(f.userRemoved, true);
});

test("member details recognize proprietor and administrator and refuse unknown roles or a wrong member", async () => {
    const proprietor = fixture({ scopedResponder: (_account, path) =>
        path === memberPath ? ok(member) : ok({ ...guild, owner_id: selectedUser }) });
    await proprietor.pressUser(memberContext);
    assert.match(proprietor.pages[0].sections[0].text, /Propriétaire/u);
    const admin = fixture({ permissionsSortOrder: 1, scopedResponder: (_account, path) =>
        path === memberPath ? ok({ ...member, roles: [id(3)] }) : ok(guild) });
    assert.equal(admin.settings.permissionsViewerSortOrder, "1");
    await admin.pressUser(memberContext);
    assert.match(admin.pages[0].sections[0].text, /Administrateur/u);
    for (const invalid of [
        { ...member, user: { id: owner } }, { ...member, guild_id: visibleGuild },
        { ...member, roles: [id(4), id(4)] }, { ...member, roles: [id(4)] }, { ...member, roles: [foregroundGuild] }
    ]) {
        const f = fixture({ scopedResponder: (_account, path) => path === memberPath ? ok(invalid) : ok(guild) });
        await f.pressUser(memberContext);
        assert.equal(f.pages.length, 0);
        assert.match(f.toasts[0], /Impossible de vérifier/u);
    }
});

test("member workflow stays hidden outside the active guild and discards a pending response after an account switch", async () => {
    assert.equal(fixture().userAction, undefined);
    const waiting = Promise.withResolvers();
    let consumed = false;
    const f = fixture({ scopedResponder: () => waiting.promise });
    for (const invalid of [
        { ...memberContext, id: selectedUser + "?query=1" }, { ...memberContext, currentUserId: otherAccount },
        { ...memberContext, userId: owner }, { ...memberContext, guildId: visibleGuild }, { ...memberContext, channelId: id(1) }
    ]) {
        assert.equal(f.userAction.visible(invalid), false);
        await f.pressUser(invalid);
    }
    assert.deepEqual(f.scopedRequests, []);
    f.userAction.onPress(memberContext);
    f.userAction.onPress(memberContext);
    assert.deepEqual(f.scopedRequests, [[owner, memberPath]]);
    f.switchAccount(otherAccount);
    f.place.currentUserId = otherAccount;
    waiting.resolve({ status: 200, ok: true, text() { consumed = true; return JSON.stringify(member); } });
    await setImmediate();
    assert.equal(consumed, false);
    assert.equal(f.pages.length, 0);
});

const activeChannelPath = "/channels/" + foregroundChannel;
const mask = (...bits) => bits.reduce((value, bit) => value | (1n << BigInt(bit)), 0n).toString();
const clickChannelSummary = async f => {
    namedButton(f.pages.at(-1), "Permissions dans ce salon").onPress();
    await setImmediate();
};

test("computes the selected member's current text permissions using everyone, combined roles and member overrides", async () => {
    const specific = [
        overwrite(id(2), 0, "0", mask(11, 16)),
        overwrite(foregroundGuild, 0, "0", mask(11, 15, 16)),
        overwrite(selectedUser, 1, mask(16), "0"),
        overwrite(id(1), 0, mask(11, 15), "0")
    ];
    let ruleReads = 0;
    const data = { ...member, communication_disabled_until: null };
    const f = fixture({ scopedResponder: (_account, path) => {
        if (path === memberPath) return ok(data);
        if (path === guildPath) return ok(guild);
        assert.equal(path, activeChannelPath);
        return ok(channel(++ruleReads === 1 ? specific : [...specific].reverse()));
    } });
    await f.pressUser(memberContext);
    await clickChannelSummary(f);
    const summary = f.pages.at(-1);
    assert.equal(summary.title, "Permissions dans ce salon");
    const allowed = summary.sections.find(section => section.title === "Autorisées").text;
    assert.match(allowed, /Voir les salons/u);
    assert.match(allowed, /Envoyer des messages/u);
    assert.match(allowed, /Joindre des fichiers/u);
    assert.match(allowed, /Lire l’historique des messages/u);
    assert.deepEqual(f.scopedRequests.map(([, path]) => path), [
        memberPath, guildPath, activeChannelPath, memberPath, guildPath, activeChannelPath
    ]);
    assert.ok(f.scopedRequests.every(([actor]) => actor === owner));
    namedButton(summary, "Retour au membre").onPress();
    assert.equal(f.pages.at(-1).title, "Permissions du membre");
});

test("applies implicit write dependencies, timeouts and the administrator exemption", async t => {
    const baseGuild = {
        ...guild, roles: [guildEveryone, role(1, mask(11, 12, 14, 15, 16, 17)), role(2, mask(6)), role(3, mask(3))]
    };
    const until = new Date(Date.now() + 120_000).toISOString();
    const cases = [
        { name: "no send suppresses supported dependent actions", data: { ...member, communication_disabled_until: null },
            rules: [overwrite(selectedUser, 1, "0", mask(11))], expected: "Voir les salons\nLire l’historique des messages\nAjouter des réactions" },
        { name: "no view suppresses all text actions", data: { ...member, communication_disabled_until: null },
            rules: [overwrite(selectedUser, 1, "0", mask(10))], expected: undefined },
        { name: "timeout leaves only view and history", data: { ...member, communication_disabled_until: until },
            rules: [], expected: "Voir les salons\nLire l’historique des messages", note: /Exclusion temporaire active/u },
        { name: "admin ignores timeout and overwrites", data: { ...member, roles: [id(3)], communication_disabled_until: until },
            rules: [overwrite(selectedUser, 1, "0", mask(10))], note: /Administrateur/u, admin: true }
    ];
    for (const { name, data, rules, expected, note, admin } of cases) await t.test(name, async () => {
        const f = fixture({ scopedResponder: (_account, path) =>
            path === memberPath ? ok(data) : path === guildPath ? ok(baseGuild) : ok(channel(rules)) });
        await f.pressUser(memberContext);
        await clickChannelSummary(f);
        const summary = f.pages.at(-1);
        assert.equal(summary.title, "Permissions dans ce salon");
        const allowed = summary.sections.find(section => section.title === "Autorisées")?.text;
        if (admin) {
            assert.match(allowed, /Joindre des fichiers/u);
            assert.equal(summary.sections.some(section => section.title === "Refusées"), false);
        } else assert.equal(allowed, expected);
        if (note) assert.match(summary.sections[0].text, note);
    });
});

const activeMemberPermissionsPath = `${activeChannelPath}/permissions/member/${selectedUser}?implicit=true`;

test("uses Discord’s exact computed permissions for the active voice or stage channel", async t => {
    for (const [type, bits, title, labels] of [
        [2, mask(10, 11, 16, 20, 21, 42, 48, 32), "salon vocal", ["Parler dans les salons vocaux", "Utiliser la boîte à sons", "Définir le statut d’un salon vocal"]],
        [13, mask(10, 20, 32, 4, 22, 24, 21, 42), "scène", ["Demander à parler", "Gérer les salons", "Déplacer les membres en vocal"]]
    ]) await t.test(title, async () => {
        const f = fixture({ scopedResponder: (_account, path) => {
            if (path === memberPath) return ok({ ...member, communication_disabled_until: null });
            if (path === guildPath) return ok(guild);
            if (path === activeMemberPermissionsPath) return ok({ permissions: bits });
            assert.equal(path, activeChannelPath);
            return ok({ ...channel(), type });
        } });
        await f.pressUser(memberContext);
        await clickChannelSummary(f);
        const summary = f.pages.at(-1);
        assert.equal(summary.title, "Permissions dans ce salon");
        assert.match(summary.sections[0].text, new RegExp(title, "u"));
        const allowed = summary.sections.find(section => section.title === "Autorisées").text;
        for (const label of labels) assert.ok(allowed.split("\n").includes(label), label);
        const shown = summary.sections.map(section => section.text).join("\n");
        if (type === 2) {
            assert.doesNotMatch(shown, /Demander à parler/u);
            assert.ok(!summary.sections.some(section => section.title === "Modération de scène"));
        } else {
            assert.doesNotMatch(shown, /Parler dans les salons vocaux|Utiliser la boîte/u);
            assert.match(summary.sections.find(section => section.title === "Modération de scène").text, /Gérer les salons/u);
            assert.match(summary.sections[0].text, /état vocal du membre/u);
        }
        assert.deepEqual(f.scopedRequests.map(([, path]) => path), [
            memberPath, guildPath, activeChannelPath, memberPath, guildPath, activeChannelPath, activeMemberPermissionsPath
        ]);
        assert.ok(f.scopedRequests.every(([actor]) => actor === owner));
    });
});

test("voice permissions honor Discord’s reported denies and qualify pending, timeout and bot cases", async t => {
    const until = new Date(Date.now() + 120_000).toISOString();
    for (const item of [
        { name: "no connect", data: { ...member, communication_disabled_until: null }, value: mask(10, 16), expected: "Voir les salons\nLire l’historique des messages" },
        { name: "timed out", data: { ...member, communication_disabled_until: until }, value: mask(10, 16, 20, 21), expected: "Voir les salons\nLire l’historique des messages", notice: /Exclusion temporaire active/u },
        { name: "unmasked bot", data: { ...member, user: { ...member.user, bot: true }, communication_disabled_until: null },
            value: mask(10, 9), expected: "Diffuser une vidéo ou un écran\nVoir les salons", notice: /conditions implicites/u, bot: true },
        { name: "pending member", data: { ...member, pending: true }, value: mask(10, 20), unavailable: true }
    ]) await t.test(item.name, async () => {
        const f = fixture({ scopedResponder: (_account, path) => {
            if (path === memberPath) return ok(item.data);
            if (path === guildPath) return ok(guild);
            if (path === activeMemberPermissionsPath) return ok({ permissions: item.value });
            return ok({ ...channel(), type: 2 });
        } });
        await f.pressUser(memberContext);
        await clickChannelSummary(f);
        const summary = f.pages.at(-1);
        if (item.unavailable) {
            assert.equal(summary.title, "Permissions du membre");
            assert.match(f.toasts.at(-1), /Impossible de confirmer/u);
        } else {
            assert.equal(summary.title, "Permissions dans ce salon");
            const label = item.bot ? "Autorisées selon les rôles et le salon" : "Autorisées";
            assert.equal(summary.sections.find(section => section.title === label).text, item.expected);
            assert.match(summary.sections.find(section => section.title === "Refusées").text, /Se connecter aux salons vocaux/u);
            if (item.notice) assert.match(summary.sections[0].text, item.notice);
        }
    });
});

test("does not show unverified voice permissions on a denied route, a malformed response or a changed foreground", async t => {
    for (const variant of ["denied", "malformed", "channel-changed", "account-changed"]) await t.test(variant, async () => {
        const wait = Promise.withResolvers();
        let consumed = false;
        const f = fixture({ scopedResponder: (_account, path) => {
            if (path === memberPath) return ok({ ...member, communication_disabled_until: null });
            if (path === guildPath) return ok(guild);
            if (path === activeMemberPermissionsPath) {
                if (variant === "denied") return { status: 403, ok: false, text() { assert.fail(); } };
                if (variant === "malformed") return ok({ permissions: "10extra" });
                return wait.promise;
            }
            return ok({ ...channel(), type: 13 });
        } });
        await f.pressUser(memberContext);
        await clickChannelSummary(f);
        if (variant === "channel-changed" || variant === "account-changed") {
            if (variant === "channel-changed") f.place.channelId = id(4);
            else { f.place.currentUserId = otherAccount; f.switchAccount(otherAccount); }
            wait.resolve({ status: 200, ok: true, text() { consumed = true; return JSON.stringify({ permissions: mask(10, 20) }); } });
            await setImmediate();
            assert.equal(consumed, false);
        } else assert.equal(f.toasts.length, 1);
        assert.equal(f.pages.length, 1);
    });
});

test("declines a changed or unverified channel and never displays stale permissions after leaving the view", async t => {
    for (const variant of ["wrong-channel", "changed", "thread", "pending", "member-as-role",
        "role-as-member", "closed-during-request"]) await t.test(variant, async () => {
        let ruleReads = 0;
        let consumed = false;
        const pending = Promise.withResolvers();
        const normal = { ...member, pending: variant === "pending", communication_disabled_until: null };
        const f = fixture({ scopedResponder: (_account, path) => {
            if (path === memberPath) return ok(normal);
            if (path === guildPath) return ok(guild);
            ruleReads++;
            if (variant === "closed-during-request") return pending.promise;
            if (variant === "wrong-channel") return ok({ ...channel(), id: id(15) });
            if (variant === "thread") return ok({ ...channel(), type: 11 });
            if (variant === "member-as-role") return ok(channel([overwrite(selectedUser, 0, "0", mask(11))]));
            if (variant === "role-as-member") return ok(channel([overwrite(id(1), 1, "0", mask(11))]));
            return ok(channel(ruleReads === 2 && variant === "changed" ? [overwrite(selectedUser, 1, "0", mask(11))] : []));
        } });
        await f.pressUser(memberContext);
        const old = f.pages[0];
        await clickChannelSummary(f);
        if (variant === "closed-during-request") {
            old.onClose();
            pending.resolve({ ...ok(channel()), text() { consumed = true; return JSON.stringify(channel()); } });
            await setImmediate();
            assert.equal(old.revoked, true);
            assert.equal(consumed, false);
        } else assert.equal(f.toasts.length, 1);
        assert.equal(f.pages.length, 1);
    });
});
