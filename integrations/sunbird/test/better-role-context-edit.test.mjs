/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import { registerBetterRoleContext } from "../better-role-context.mts";

const account = "123456789012345678";
const owner = "223456789012345678";
const guildId = "323456789012345678";
const channelId = "423456789012345678";
const actorRole = "523456789012345678";
const target = "623456789012345678";
const managed = "723456789012345678";
const noColor = "823456789012345678";
const guildPath = `/guilds/${guildId}`;
const rolesPath = `${guildPath}/roles`;
const rolePath = `${rolesPath}/${target}`;
const memberPath = `${guildPath}/members/${account}`;
const manageRoles = "268435456";
const administrator = "8";
const colors = (value, secondary = null, tertiary = null) => ({ primary_color: value, secondary_color: secondary, tertiary_color: tertiary });
const role = (id, name, overrides = {}) => ({ id, name, position: 1, permissions: "0", managed: false, colors: colors(0x334455), ...overrides });
const response = (value, status = 200) => ({ ok: status === 200, status, text: () => JSON.stringify(value) });

function fixture({ input = true, canWrite = true, canPatch } = {}) {
    const place = { currentUserId: account, guildId, channelId };
    const catalog = [
        role(guildId, "@everyone", { position: 0 }),
        role(actorRole, "Gestion", { position: 8, permissions: manageRoles }),
        role(target, "Guide", { position: 4 }),
        role(managed, "Intégration", { position: 3, managed: true }),
        role(noColor, "Sans couleur", { position: 2, colors: colors(0) })
    ];
    const state = { guild: { id: guildId, owner_id: owner, name: "Serveur de test", roles: catalog }, member: { user: { id: account }, roles: [actorRole] } };
    const queries = [], writes = [], pages = [], notices = [];
    const hooks = {};
    const settings = { betterRoleContextEnabled: true };
    let action, switchAccount, unload, schema;
    registerBetterRoleContext({
        discord: {
            async getForForeground(id, path) {
                queries.push([id, path]);
                await hooks.beforeGet?.(path);
                if (path === rolesPath) return response(state.guild.roles);
                if (path === guildPath) return response(state.guild);
                if (path === memberPath) return response(state.member);
                return response({}, 404);
            },
            ...(canPatch && { canPatchForForeground: canPatch }),
            patchForForeground: canWrite ? async (id, path, body) => {
                writes.push([id, path, structuredClone(body)]);
                if (hooks.write) return hooks.write(id, path, body);
                Object.assign(state.guild.roles.find(row => row.id === target), body);
                return response(state.guild.roles.find(row => row.id === target));
            } : undefined
        },
        settings: { define(spec) { schema = spec; return settings; } },
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { unload = handler; },
        ui: {
            supportsRevocablePageOnClose: true,
            supportsRevocablePageInput: input,
            currentPlace: () => ({ ...place }),
            addMenuAction(options) { action = options; return () => { }; },
            openRevocablePage(options) {
                const page = { ...options, revoked: false };
                pages.push(page);
                return { revoke() { page.revoked = true; page.onClose(); } };
            },
            copy() {},
            toast: notice => notices.push(notice)
        }
    });
    function labels() { return pages.at(-1)?.sections.flatMap(section => section.buttons?.map(button => button.label) ?? []) ?? []; }
    function button(label) {
        const found = pages.at(-1)?.sections.flatMap(section => section.buttons ?? []).find(row => row.label === label);
        assert.ok(found, `Missing ${label} in ${labels().join(", ")}`);
        return found;
    }
    return {
        place, state, catalog, queries, writes, hooks, pages, notices, labels, button, switchAccount, unload,
        enable(value) { settings.betterRoleContextEnabled = value; schema.betterRoleContextEnabled.onChange(); },
        async open() {
            const context = { target: "guild", id: guildId, guildId, currentUserId: place.currentUserId };
            assert.equal(action.visible(context), true);
            action.onPress(context);
            await setImmediate();
        },
        async press(label) { button(label).onPress(); await setImmediate(); },
        submit(value) {
            const inputSection = pages.at(-1)?.sections.find(section => section.type === "input");
            assert.ok(inputSection);
            inputSection.onSubmit(value);
        },
        async preset(field = "nom", value = "Guide confirmé") {
            await this.open();
            await this.press("Guide");
            await this.press("Modifier ce rôle");
            await this.press(`Modifier ${field === "nom" ? "le" : "la"} ${field}`);
            this.submit(value);
        }
    };
}

test("a host limited to global profile writes still shows role colors without editing controls", async () => {
    const f = fixture({ canPatch: path => path === "/users/@me" });
    await f.open();
    assert.ok(!f.labels().includes("Modifier un rôle"));
    await f.press("Guide");
    assert.ok(f.labels().includes("Copier #334455"));
    assert.ok(!f.labels().includes("Modifier ce rôle"));
    assert.deepEqual(f.queries, [[account, rolesPath]]);
    assert.deepEqual(f.writes, []);
});

test("previews an exact current name and writes only the confirmed role name once", async () => {
    const f = fixture();
    await f.preset();
    assert.deepEqual(f.queries, [[account, rolesPath], [account, memberPath], [account, guildPath]]);
    assert.deepEqual(f.writes, []);
    assert.equal(f.pages.at(-1).title, "Confirmer la modification du rôle");
    assert.deepEqual(f.pages.at(-1).sections.slice(0, 2).map(row => row.text), ["Serveur de test · Guide", "Guide → Guide confirmé"]);
    const confirm = f.button("Appliquer la modification");
    confirm.onPress();
    confirm.onPress();
    await setImmediate();
    assert.deepEqual(f.writes, [[account, rolePath, { name: "Guide confirmé" }]]);
    assert.deepEqual(f.queries.slice(3), [[account, memberPath], [account, guildPath], [account, rolesPath]]);
    assert.match(f.notices.at(-1), /Rôle modifié/u);
    assert.ok(f.labels().includes("Guide confirmé"));
});

test("writes a documented simple color and handles color labels and invalid values", async () => {
    const f = fixture();
    await f.preset("couleur", "#Ab12cD");
    assert.equal(f.pages.at(-1).sections[1].text, "#334455 → #AB12CD");
    await f.press("Appliquer la modification");
    assert.deepEqual(f.writes, [[account, rolePath, { colors: colors(0xab12cd) }]]);

    const invalid = fixture();
    await invalid.preset("couleur", "#FFF");
    assert.match(invalid.notices.at(-1), /#RRGGBB/u);
    invalid.submit("#334455");
    assert.match(invalid.notices.at(-1), /déjà appliquée/u);
    assert.deepEqual(invalid.writes, []);

    const enhanced = fixture();
    enhanced.catalog[2].colors = colors(0x223344, 0x445566);
    await enhanced.open();
    await enhanced.press("Guide");
    await enhanced.press("Modifier ce rôle");
    assert.deepEqual(enhanced.labels(), ["Modifier le nom", "Retour aux rôles modifiables"]);
});

test("only exposes editable unmanaged roles below a permitted actor and supports the verified guild owner", async () => {
    const f = fixture();
    await f.open();
    await f.press("Modifier un rôle");
    assert.deepEqual(f.labels(), ["Guide", "Sans couleur", "Retour aux rôles"]);
    for (const adjust of [
        tester => { tester.catalog[1].permissions = "0"; },
        tester => { tester.catalog[1].position = 4; tester.catalog[1].permissions = administrator; },
        tester => { tester.state.member.user.id = owner; },
        tester => { tester.state.guild.id = owner; },
        tester => { tester.state.member.roles = [managed, managed]; },
        tester => { tester.state.member.pending = true; },
        tester => { tester.state.member.communication_disabled_until = "2199-01-01T00:00:00Z"; }
    ]) {
        const denied = fixture();
        adjust(denied);
        await denied.open();
        await denied.press("Guide");
        await denied.press("Modifier ce rôle");
        assert.ok(!denied.labels().includes("Modifier le nom"));
        assert.deepEqual(denied.writes, []);
    }
    const exactOwner = fixture();
    exactOwner.state.guild.owner_id = account;
    exactOwner.state.member.roles = [];
    await exactOwner.open();
    await exactOwner.press("Modifier un rôle");
    assert.deepEqual(exactOwner.labels(), ["Gestion", "Guide", "Sans couleur", "Retour aux rôles"]);
});

test("refuses stale target fields, permission changes and changed hierarchy before dispatch", async () => {
    for (const change of [
        fixture => { fixture.catalog[2].name = "Renommé ailleurs"; },
        fixture => { fixture.catalog[2].colors = colors(7); },
        fixture => { fixture.catalog[2].position = 8; },
        fixture => { fixture.catalog[2].managed = true; },
        fixture => { fixture.catalog[1].permissions = administrator; },
        fixture => { fixture.state.member.roles = []; },
        fixture => { fixture.state.guild.owner_id = account; }
    ]) {
        const f = fixture();
        await f.preset();
        change(f);
        await f.press("Appliquer la modification");
        assert.deepEqual(f.writes, []);
        assert.match(f.notices.at(-1), /ont changé/u);
    }
});

test("invalidates an in-flight confirmation on foreground channel, account, page or settings changes", async () => {
    for (const invalidate of [
        fixture => { fixture.place.channelId = owner; },
        fixture => { fixture.switchAccount(owner); fixture.switchAccount(account); },
        fixture => { fixture.pages.at(-1).onClose(); },
        fixture => { fixture.enable(false); },
        fixture => { fixture.unload(); }
    ]) {
        const f = fixture();
        await f.preset();
        const wait = Promise.withResolvers();
        f.hooks.beforeGet = path => path === guildPath ? wait.promise : undefined;
        await f.press("Appliquer la modification");
        assert.equal(f.queries.at(-1)[1], guildPath);
        invalidate(f);
        wait.resolve();
        await setImmediate();
        assert.deepEqual(f.writes, []);
    }
});

test("reports Discord rejections without retrying and does not offer writes on unsupported hosts", async () => {
    for (const [status, message] of [[403, /refuse/u], [429, /limite/u], [200, /n’a pas confirmé/u]]) {
        const f = fixture();
        f.hooks.write = () => response({ id: owner, name: "Guide confirmé" }, status);
        await f.preset();
        await f.press("Appliquer la modification");
        assert.equal(f.writes.length, 1);
        assert.match(f.notices.at(-1), message);
    }
    for (const options of [{ canWrite: false }, { input: false }]) {
        const f = fixture(options);
        await f.open();
        assert.ok(!f.labels().includes("Modifier un rôle"));
        await f.press("Guide");
        assert.ok(!f.labels().includes("Modifier ce rôle"));
        assert.deepEqual(f.writes, []);
    }
});
