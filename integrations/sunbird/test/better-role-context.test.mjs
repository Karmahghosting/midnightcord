/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { registerBetterRoleContext } from "../better-role-context.mts";

const account = "123456789012345678";
const guild = "223456789012345678";
const channel = "323456789012345678";
const roleId = "423456789012345678";
const other = "523456789012345678";
const icon = "0123456789abcdef0123456789abcdef";
const role = (extras = {}) => ({ id: roleId, name: "Guide", position: 3, color: 0x1234, icon, ...extras });
const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture({ enabled = true, showIcons = true, readGate, status = 200, roles = [role()], format = "png", stores } = {}) {
    const place = { currentUserId: account, guildId: guild, channelId: channel };
    const queries = [];
    const pages = [];
    const copies = [];
    const notices = [];
    const settings = { betterRoleContextEnabled: enabled, betterRoleContextIconFormat: format };
    let schema, action, switchAccount, unload, removed;
    const module = registerBetterRoleContext({
        stores,
        discord: { async getForForeground(account, path) {
            queries.push({ account, path });
            await readGate?.();
            return { status, ok: status === 200, text: () => typeof roles === "string" ? roles : JSON.stringify(roles) };
        } },
        settings: { define(value) { schema = value; return settings; } },
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { unload = handler; },
        ui: {
            supportsRevocablePageOnClose: true,
            supportsPageImages: showIcons,
            currentPlace: () => ({ ...place }),
            addMenuAction(options) {
                action = options;
                return () => { removed = true; };
            },
            openRevocablePage(options) {
                const shown = { ...options, revoked: false };
                pages.push(shown);
                return { revoke() { shown.revoked = true; shown.onClose(); } };
            },
            copy: text => copies.push(text),
            toast: text => notices.push(text)
        }
    }, { enabled, roleIconFileFormat: format });
    const context = (patch = {}) => ({ target: "guild", id: guild, guildId: guild, currentUserId: place.currentUserId, ...patch });
    return {
        module, action, place, context, queries, pages, copies, notices, schema, unload, switchAccount, settings,
        get removed() { return removed; },
        async open() {
            const row = context();
            assert.equal(action.visible(row), true);
            action.onPress(row);
            await flush();
        },
        press(label) {
            const button = pages.at(-1)?.sections.flatMap(section => section.buttons ?? []).find(button => button.label === label);
            assert.ok(button, "Missing " + label);
            button.onPress();
        }
    };
}

test("the guild menu lists cached holders only, even when I do not have the selected role", async t => {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    for (const table of ["meta", "guilds", "members", "users"]) db.exec("CREATE TABLE " + table + " (k TEXT PRIMARY KEY, v TEXT)");
    const put = (table, key, item) => db.prepare("INSERT INTO " + table + " VALUES (?,?)").run(key, JSON.stringify(item));
    const padded = guild.padStart(20, "0");
    put("meta", "me", { id: account });
    put("guilds", padded, { id: guild, roles: [role()] });
    for (const [user_id, roles, nick] of [[account, [], "Moi"], [other, [roleId], "Lou"], [channel, [], "Hors rôle"]])
        put("members", padded + ":" + user_id.padStart(20, "0"), { user_id, guild_id: guild, roles, nick });
    const f = fixture({ stores: { async sql(query, ...args) {
        return db.prepare(query).all(Object.fromEntries(args.map((a, i) => ["?" + (i + 1), a])));
    } } });
    await f.open();
    f.press("Guide");
    f.press("Voir les membres en cache");
    await flush();
    assert.equal(f.pages.at(-1).sections[0].text, "Lou");
    f.press("Retour au rôle");
    db.exec("DELETE FROM meta");
    f.press("Voir les membres en cache");
    await flush();
    assert.equal(f.pages.at(-1).sections[0].text, "Guide");
    assert.match(f.notices.at(-1), /Impossible/u);
});

test("copies the color and opens the exact Discord icon only after explicit native actions", async () => {
    const f = fixture({ format: "webp", roles: [role({ colors: { primary_color: 0xa2b4c6, secondary_color: 0xfedcba } })] });
    assert.equal(f.module.title, "BetterRoleContext");
    assert.equal(f.schema.betterRoleContextEnabled.default, true);
    assert.equal(f.schema.betterRoleContextIconFormat.default, "webp");
    assert.equal(f.action.visible(f.context()), true);
    assert.deepEqual(f.queries, []);
    await f.open();
    assert.deepEqual(f.queries, [{ account, path: "/guilds/" + guild + "/roles" }]);
    assert.deepEqual(f.copies, []);
    f.press("Guide");
    assert.equal(f.pages[0].revoked, true);
    assert(f.pages.at(-1).sections.every(section => section.type !== "image"));
    f.press("Copier #A2B4C6");
    assert.deepEqual(f.copies, ["#A2B4C6"]);
    f.press("Voir l’icône");
    assert.deepEqual(f.pages.at(-1).sections.find(section => section.type === "image"), {
        type: "image", title: "Icône du rôle", url: "https://cdn.discordapp.com/role-icons/" + roleId + "/" + icon + ".webp?size=128",
        width: 128, height: 128
    });
    assert.equal(f.queries.length, 1);
});

test("supports a color-only host without exposing the image setting", async () => {
    const f = fixture({ showIcons: false, roles: [role(), role({ id: other, name: "Icône seule", color: 0 })] });
    assert.equal(f.schema.betterRoleContextIconFormat, undefined);
    await f.open();
    assert.deepEqual(f.pages[0].sections[0].buttons.map(button => button.label), ["Guide"]);
    f.press("Guide");
    assert.deepEqual(f.pages.at(-1).sections[1].buttons.map(button => button.label), ["Copier #001234", "Retour aux rôles"]);
    f.press("Copier #001234");
    assert.deepEqual(f.copies, ["#001234"]);
});

test("rejects foreign menus, stale selections, disabled access and arbitrary routes", async () => {
    const f = fixture({ enabled: false });
    assert.equal(f.action.visible(f.context()), false);
    f.action.onPress(f.context());
    f.settings.betterRoleContextEnabled = true;
    f.schema.betterRoleContextEnabled.onChange();
    for (const patch of [{ id: other }, { guildId: other }, { target: "channel" }, { currentUserId: other }, { id: "1/roles" }]) {
        assert.equal(f.action.visible(f.context(patch)), false);
        f.action.onPress(f.context(patch));
    }
    assert.equal(f.action.visible(f.context()), true);
    f.place.channelId = other;
    f.action.onPress(f.context());
    assert.deepEqual(f.queries, []);
});

test("does not display synthetic URLs, @everyone or invalid role data", async () => {
    const f = fixture({ roles: [
        role({ id: guild, name: "@everyone" }),
        role({ name: "Sûr", icon: "https://evil.invalid/x", color: 7 }),
        role({ id: other, name: "Pas de couleur", colors: { primary_color: 0 }, color: 0xff0000, icon: null }),
        role({ id: "623456789012345678", name: "usurpation\u202e", color: 7 }),
        role({ id: "723456789012345678", name: "Couleur invalide", icon: null, color: 0x1000000 })
    ] });
    await f.open();
    assert.deepEqual(f.pages[0].sections[0].buttons.map(button => button.label), ["Sûr"]);
    f.press("Sûr");
    assert.deepEqual(f.pages.at(-1).sections[1].buttons.map(button => button.label), ["Copier #000007", "Retour aux rôles"]);
    assert.doesNotMatch(JSON.stringify(f.pages), /evil|usurpation|@everyone/u);
});

test("keeps an icon-only role and does not fall back through a declared unset primary color", async () => {
    const f = fixture({ roles: [role({ colors: { primary_color: 0 }, color: 0xff0000 })] });
    await f.open();
    f.press("Guide");
    assert.deepEqual(f.pages.at(-1).sections[1].buttons.map(button => button.label), ["Voir l’icône", "Retour aux rôles"]);
    f.press("Voir l’icône");
    assert.equal(f.pages.at(-1).sections.find(section => section.type === "image").width, 128);
    assert.deepEqual(f.copies, []);
});

test("recognizes ambiguous, oversized and rejected results", async () => {
    for (const options of [{ roles: [role(), role({ position: 99 })] }, { roles: "[" + " ".repeat(1_048_576) + "]" },
        { roles: "{oops" }, { status: 403 }, { status: 429 }, { roles: Array(513).fill(role()) }]) {
        const f = fixture(options);
        await f.open();
        assert.deepEqual(f.pages, []);
        assert.equal(f.notices.length, 1);
        assert.doesNotMatch(f.notices[0], /oops|429|403/u);
    }
});

test("paginates bounded role choices and preserves the former list page after viewing a role", async () => {
    const f = fixture({ roles: Array.from({ length: 10 }, (_, index) => role({
        id: "62345678901234567" + index, name: "Rôle " + index, position: 10 - index
    })) });
    await f.open();
    assert.equal(f.pages[0].sections[0].buttons.length, 8);
    f.press("Rôles suivants");
    assert.deepEqual(f.pages.at(-1).sections[0].buttons.map(button => button.label), ["Rôle 8", "Rôle 9"]);
    f.press("Rôle 9");
    f.press("Retour aux rôles");
    assert.deepEqual(f.pages.at(-1).sections[0].buttons.map(button => button.label), ["Rôle 8", "Rôle 9"]);
});

test("suppresses duplicate reads and revokes an account-switched request", async () => {
    let finish;
    const gate = new Promise(resolve => { finish = resolve; });
    const f = fixture({ readGate: () => gate });
    await f.open();
    await f.open();
    assert.equal(f.queries.length, 1);
    f.place.currentUserId = other;
    f.switchAccount(other);
    f.place.currentUserId = account;
    f.switchAccount(account);
    finish();
    await flush();
    assert.deepEqual(f.pages, []);
    assert.deepEqual(f.notices, []);
    await f.open();
    assert.equal(f.pages.length, 1);
});

test("revokes old native buttons on navigation, close, account switch, setting change and unload", async () => {
    const f = fixture();
    await f.open();
    f.press("Guide");
    const button = f.pages.at(-1).sections[1].buttons[0];
    f.place.guildId = other;
    button.onPress();
    assert.equal(f.pages.at(-1).revoked, true);
    f.place.guildId = guild;
    await f.open();
    f.press("Guide");
    f.pages.at(-1).onClose();
    f.press("Copier #001234");
    await f.open();
    f.press("Guide");
    f.switchAccount(other);
    f.press("Copier #001234");
    f.switchAccount(account);
    await f.open();
    f.press("Guide");
    f.schema.betterRoleContextIconFormat.onChange();
    f.press("Copier #001234");
    await f.open();
    f.press("Guide");
    f.unload();
    f.press("Copier #001234");
    assert.deepEqual(f.copies, []);
    assert.equal(f.removed, true);
});

test("skips hosts without the documented active-account GET and revocable pages", () => {
    assert.equal(registerBetterRoleContext({ settings: { define() { assert.fail(); } }, ui: {} }), undefined);
});
