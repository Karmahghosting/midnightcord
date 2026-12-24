/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerFriendCodes } from "../friend-codes.mts";
import { registerFriendInvites } from "../friend-invites.mts";
import { portableSettingFields } from "../portable-settings.mjs";

const account = "123456789012345678";
const other = "223456789012345678";
const now = Date.parse("2026-12-20T11:00:00Z");
const invite = code => ({ type: 2, code, inviter: { id: account }, expires_at: "2026-12-20T13:00:00Z", uses: 1, max_uses: 5 });

function fixture({ codes = false, invites = true, writable = true, read = true, create } = {}) {
    let active = account, onSwitch, unload;
    const schema = {}, settings = {}, pages = [], reads = [], writes = [], copies = [], notices = [], home = [];
    const host = {
        settings: { define(spec) {
            for (const [key, value] of Object.entries(spec)) {
                assert.equal(schema[key], undefined);
                schema[key] = value;
                if (value.type === "switch") settings[key] = value.default;
            }
            return settings;
        } },
        discord: {
            foregroundUser: () => active,
            canReadForForeground: () => read,
            getForForeground(id, path) {
                const pending = Promise.withResolvers();
                reads.push({ id, path, pending });
                return pending.promise;
            },
            ...(writable && {
                async createFriendInviteForForeground(id) { writes.push(["create", id]); return create ? create() : true; },
                async revokeFriendInvitesForForeground(id) { writes.push(["revoke", id]); return true; }
            })
        },
        ui: {
            supportsRevocablePageOnClose: true,
            addServerListButton(spec) { home.push(spec); return () => home.splice(home.indexOf(spec), 1); },
            openRevocablePage(spec) {
                const page = { ...spec, revoked: false };
                pages.push(page);
                return { revoke() { page.revoked = true; page.onClose(); } };
            },
            toast: message => notices.push(message),
            copy: text => copies.push(text)
        },
        onAccountSwitch(fn) { onSwitch = fn; },
        onUnload(fn) { unload = fn; }
    };
    const friendCodes = registerFriendCodes(host, { enabled: codes }, () => now);
    const module = registerFriendInvites(host, { enabled: invites }, friendCodes?.panel);
    return {
        module, schema, settings, pages, reads, writes, copies, notices, home, unload,
        set(key, value) { settings[key] = value; schema[key].onChange(); },
        switchTo(id) { active = id; onSwitch(id); },
        button(label) {
            const button = pages.at(-1).sections.flatMap(row => row.buttons ?? []).find(button => button.label === label);
            assert.ok(button, "Missing " + label);
            return button;
        },
        async answer(rows) {
            const { id, path, pending } = reads.at(-1);
            assert.equal(id, account);
            assert.equal(path, "/users/@me/invites");
            pending.resolve({ ok: true, status: 200, text: () => JSON.stringify(rows) });
            await setImmediate();
        }
    };
}

test("native settings expose each supported action without commands or a second Home shortcut", async () => {
    assert.equal(fixture({ read: false }).module, undefined);
    const f = fixture({ writable: false, invites: false });
    assert.equal(f.module.title, "FriendInvites");
    assert.equal(f.module.enabledSetting, "friendInvitesEnabled");
    assert.equal(f.schema.friendInvitesCreate, undefined);
    assert.equal(f.schema.friendInvitesRevoke, undefined);
    assert.equal(f.module.buttons.length, 1);
    f.schema.friendInvitesOpen.onPress();
    f.set("friendInvitesEnabled", true);
    f.schema.friendCodesOpen.onPress();
    assert.deepEqual(f.reads, []);
    assert.deepEqual(f.home, []);
    f.module.buttons[0].onPress();
    await f.answer([invite("valid"), { ...invite("foreign"), inviter: { id: other } }]);
    const page = f.pages.at(-1);
    assert.equal(page.title, "Mes invitations d’ami");
    assert.equal(page.sections[0].title, "https://discord.gg/valid");
    assert.match(page.sections[0].text, /dans 2 h.*1\/5 utilisations/u);
    assert.doesNotMatch(JSON.stringify(page), /foreign/u);
    assert.deepEqual(f.copies, []);
    f.button("Copier le lien").onPress();
    await f.answer([invite("valid")]);
    assert.deepEqual(f.copies, ["https://discord.gg/valid"]);
    assert.deepEqual(portableSettingFields.filter(field => field.plugin === "FriendInvites"), [
        { plugin: "FriendInvites", option: "enabled", key: "friendInvitesEnabled" }
    ]);
});

test("create from settings confirms once and displays the newly read link without sending or copying it", async () => {
    const f = fixture();
    assert.equal(f.module.buttons.length, 3);
    assert.equal(f.module.buttons[1].onPress, f.schema.friendInvitesCreate.onPress);
    f.schema.friendInvitesCreate.onPress();
    f.schema.friendInvitesCreate.onPress();
    assert.equal(f.reads.length, 1);
    await f.answer([]);
    assert.deepEqual(f.writes, []);
    const confirm = f.button("Confirmer la création");
    confirm.onPress();
    confirm.onPress();
    await setImmediate();
    assert.deepEqual(f.writes, [["create", account]]);
    assert.equal(f.reads.length, 2);
    await f.answer([invite("fresh")]);
    assert.equal(f.pages.at(-1).sections[0].title, "https://discord.gg/fresh");
    assert.match(f.notices.at(-1), /créé/u);
    assert.deepEqual(f.copies, []);
});

test("revoke from settings rechecks the list and demands fresh confirmation on a change", async () => {
    const f = fixture();
    f.schema.friendInvitesRevoke.onPress();
    await f.answer([invite("first")]);
    f.button("Confirmer la révocation").onPress();
    await f.answer([invite("changed")]);
    assert.deepEqual(f.writes, []);
    assert.match(f.notices.at(-1), /changé/u);
    f.button("Révoquer tous les codes").onPress();
    const confirm = f.button("Confirmer la révocation");
    confirm.onPress();
    confirm.onPress();
    await f.answer([invite("changed")]);
    assert.deepEqual(f.writes, [["revoke", account]]);
    await f.answer([]);
    assert.match(f.notices.at(-1), /révoqués/u);
});

test("empty lists, cancellation, stale settings, switched accounts and closed views cannot revoke links", async () => {
    for (const stop of [null, f => f.button("Annuler").onPress(), f => f.set("friendInvitesEnabled", false),
        f => f.pages.at(-1).onClose(), f => { f.switchTo(other); f.switchTo(account); }, f => f.unload()]) {
        const f = fixture();
        f.schema.friendInvitesRevoke.onPress();
        await f.answer(stop ? [invite("sample")] : []);
        if (stop) {
            const stale = f.button("Confirmer la révocation");
            stop(f);
            stale.onPress();
        } else assert.match(f.pages.at(-1).sections[0].text, /Aucun code/u);
        assert.equal(f.reads.length, 1);
        assert.deepEqual(f.writes, []);
    }
});

test("both plugins share one panel but toggling one revokes only its own view", async () => {
    const f = fixture({ codes: true });
    assert.equal(f.home.length, 1);
    f.schema.friendInvitesOpen.onPress();
    f.home[0].onPress();
    f.set("friendCodesEnabled", false);
    assert.equal(f.reads.length, 1);
    await f.answer([invite("shared")]);
    assert.equal(f.pages.at(-1).revoked, false);
    f.set("friendInvitesEnabled", false);
    assert.equal(f.pages.at(-1).revoked, true);
    f.set("friendCodesEnabled", true);
    f.home[0].onPress();
    f.set("friendInvitesEnabled", true);
    await f.answer([invite("shared")]);
    assert.equal(f.pages.at(-1).title, "Mes codes d’ami");
    assert.equal(f.pages.at(-1).sections[0].title, "shared");
    assert.equal(f.home.length, 1);
    assert.deepEqual(f.writes, []);
});

test("closing the panel during creation cannot start a second concurrent write across plugins", async () => {
    const wait = Promise.withResolvers();
    const f = fixture({ create: () => wait.promise, codes: true });
    f.schema.friendInvitesCreate.onPress();
    await f.answer([]);
    f.button("Confirmer la création").onPress();
    f.pages.at(-1).onClose();
    f.schema.friendCodesOpen.onPress();
    f.schema.friendInvitesCreate.onPress();
    assert.equal(f.reads.length, 1);
    assert.deepEqual(f.writes, [["create", account]]);
    wait.resolve(true);
    await setImmediate();
    assert.equal(f.reads.length, 1);
    assert.deepEqual(f.notices, []);
    f.schema.friendCodesOpen.onPress();
    assert.equal(f.reads.length, 2);
});
