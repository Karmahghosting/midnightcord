/*
 * Midnightcord port of the ShowMeYourName plugin.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { registerShowMeYourName } from "../show-me-your-name.mts";

const messageId = "123456789012345679";
const author = { id: "123456789012345678", username: "fixture", global_name: "Fixture Name", discriminator: "1234", bot: true };
const account = "123456789012345680";
const channelId = "123456789012345681";
const guildId = "123456789012345682";
const elsewhere = "123456789012345683";
const initialPlace = { currentUserId: account, channelId, guildId };
const contextFor = cachedAuthor => ({ messageId, message: { id: messageId, author: cachedAuthor } });
const guildContext = (nick, message = {}) => ({
    ...initialPlace, messageId,
    message: { id: messageId, channel_id: channelId, guild_id: guildId, author, member: { nick }, ...message }
});

function fixture(defaults, native = false, decorators) {
    let action;
    let unload;
    let switchAccount;
    let place = initialPlace;
    let removed = false;
    const sheets = [];
    const pages = [];
    const settings = {};
    const definitions = {};
    const host = {
        ui: {
            addMessageAction(options) { action = options; return () => { removed = true; }; },
            async showSheet(options) { sheets.push(options); return -1; },
            ...(native && {
                currentPlace: () => place,
                openRevocablePage(spec) {
                    const page = { spec, revoked: false, revoke() { this.revoked = true; } };
                    pages.push(page);
                    return page;
                }
            })
        },
        settings: {
            define(schema) {
                Object.assign(definitions, schema);
                for (const [key, spec] of Object.entries(schema)) settings[key] = spec.default;
                return settings;
            }
        },
        onAccountSwitch(listener) { switchAccount = listener; },
        onUnload: cleanup => { unload = cleanup; }
    };
    if (decorators) {
        host.platform = "windows";
        host.stores = { sql: decorators.sql };
        host.sleep = decorators.sleep ?? (() => new Promise(() => {}));
        host.ui.addMessageHeaderDecoration = decorators.addHeader;
        host.ui.addMemberDecoration = decorators.addMember;
    }
    const module = registerShowMeYourName(host, defaults);
    return {
        module, host, action, settings, sheets, pages, unload: () => unload(),
        get removed() { return removed; },
        setPlace(next) { place = next; },
        switchTo(next) { place = next; switchAccount(next.currentUserId); },
        change(key, value) { settings[key] = value; definitions[key].onChange(); }
    };
}

function decorationFixture(defaults, sql, sleep, { headers = true, members = true } = {}) {
    const decorations = [];
    const memberDecorations = [];
    const addTo = list => ({ render }) => {
        const decoration = { render, updates: [], removed: false };
        list.push(decoration);
        return Object.assign(() => { decoration.removed = true; }, {
            update: id => decoration.updates.push(id)
        });
    };
    const f = fixture(defaults, true, { sql, sleep,
        addHeader: headers ? addTo(decorations) : undefined,
        addMember: members ? addTo(memberDecorations) : undefined });
    const flush = () => new Promise(resolve => setImmediate(resolve));
    return { ...f, decorations, memberDecorations, flush };
}

test("shows cached names only after opt-in and an explicit menu action", async () => {
    const { action, settings, sheets } = fixture();
    assert.equal(settings.showMeYourNameEnabled, false);
    assert.equal(action.visible(contextFor(author)), false);
    await action.onPress(contextFor(author));
    assert.deepEqual(sheets, []);
    settings.showMeYourNameEnabled = true;
    assert.equal(action.visible(contextFor(author)), true);
    assert.deepEqual(sheets, []);
    await action.onPress(contextFor(author));
    assert.deepEqual(sheets, [{
        title: "Noms de l’auteur", text: "Nom d’utilisateur · @fixture#1234\nNom d’affichage · Fixture Name",
        highlight: false, options: ["Fermer"]
    }]);
    assert.equal(fixture({ enabled: true, messages: false }).settings.showMeYourNameEnabled, false);
});

test("supports bot suffix and duplicate display-name preferences without mutating cached data", async () => {
    const { action, settings, sheets } = fixture({ enabled: true, discriminators: false });
    const sameName = Object.freeze({ ...author, global_name: "Fixture" });
    await action.onPress(contextFor(sameName));
    assert.equal(sheets[0].text, "Nom d’utilisateur · @fixture");
    settings.showMeYourNameDiscriminators = true;
    settings.showMeYourNameRemoveDuplicates = false;
    await action.onPress(contextFor(sameName));
    assert.equal(sheets[1].text, "Nom d’utilisateur · @fixture#1234\nNom d’affichage · Fixture");
    await action.onPress(contextFor({ ...sameName, bot: false }));
    assert.equal(sheets[2].text, "Nom d’utilisateur · @fixture\nNom d’affichage · Fixture");
    assert.equal(sameName.global_name, "Fixture");
});

test("ignores uncached, mismatched, webhook and spoofed names", async () => {
    const { action, sheets } = fixture({ enabled: true });
    const context = contextFor(author);
    for (const invalid of [
        { messageId }, { ...context, messageId: author.id },
        { ...context, message: { ...context.message, webhook_id: messageId } },
        contextFor({ ...author, id: "invalid" }),
        contextFor({ ...author, username: "fixture\nInjected label" }),
        contextFor({ ...author, username: "fixture\u202e" })
    ]) {
        assert.equal(action.visible(invalid), false);
        await action.onPress(invalid);
    }
    assert.deepEqual(sheets, []);
    await action.onPress(contextFor({ ...author, global_name: "frame\u2066fake" }));
    assert.equal(sheets[0].text, "Nom d’utilisateur · @fixture#1234");
});

test("gates repeat opens and disables the action on unload", async () => {
    const { host, action, unload } = fixture({ enabled: true });
    let finish;
    let opened = 0;
    host.ui.showSheet = () => {
        opened++;
        return new Promise(resolve => { finish = resolve; });
    };
    const opening = action.onPress(contextFor(author));
    await action.onPress(contextFor(author));
    unload();
    finish(-1);
    await opening;
    await action.onPress(contextFor(author));
    assert.equal(opened, 1);
    assert.equal(action.visible(contextFor(author)), false);
    assert.equal(registerShowMeYourName({ ...host, ui: {}, settings: { define: assert.fail } }), undefined);
});

test("the cached nickname opens only in the matching guild channel on a revocable native page", async () => {
    const f = fixture({ enabled: true }, true);
    const context = guildContext("Surnom du serveur");
    assert.equal(f.action.visible(context), true);
    assert.equal(f.pages.length, 0);
    await f.action.onPress(context);
    const page = f.pages[0];
    assert.deepEqual(page.spec, { title: "Noms de l’auteur", sections: [{ type: "text",
        text: "Nom d’utilisateur · @fixture#1234\nNom d’affichage · Fixture Name\nSurnom sur le serveur · Surnom du serveur" }] });
    assert.equal(f.sheets.length, 0);
    f.switchTo({ ...initialPlace, currentUserId: elsewhere });
    assert.equal(page.revoked, true);
    await f.action.onPress(context);
    assert.equal(f.pages.length, 1);
    assert.doesNotMatch(f.sheets.at(-1).text, /Surnom du serveur/);

    f.switchTo(initialPlace);
    await f.action.onPress(context);
    f.change("showMeYourNameEnabled", false);
    assert.equal(f.pages[1].revoked, true);
    assert.equal(f.action.visible(context), false);
    f.unload();
    assert.equal(f.removed, true);
});

test("unverified channels or guilds, invisible messages and a missing revocable page never disclose a nickname", async () => {
    const context = guildContext("Surnom du serveur");
    const stock = fixture({ enabled: true });
    await stock.action.onPress(context);
    assert.doesNotMatch(stock.sheets[0].text, /Surnom du serveur/);

    const f = fixture({ enabled: true }, true);
    for (const place of [{ ...initialPlace, channelId: elsewhere }, { ...initialPlace, guildId: elsewhere }, { ...initialPlace, currentUserId: null }]) {
        f.setPlace(place);
        await f.action.onPress(context);
        assert.doesNotMatch(f.sheets.at(-1).text, /Surnom du serveur/);
    }
    f.setPlace(initialPlace);
    await f.action.onPress(guildContext("Surnom du serveur", { guild_id: undefined }));
    assert.doesNotMatch(f.sheets.at(-1).text, /Surnom du serveur/);
    const hidden = guildContext("Surnom du serveur", { flags: 1 << 6 });
    assert.equal(f.action.visible(hidden), false);
    await f.action.onPress(hidden);
    await f.action.onPress(guildContext("Un\u202eNom"));
    assert.equal(f.pages.length, 0);
    assert.equal(f.sheets.at(-1).text, "Nom d’utilisateur · @fixture#1234\nNom d’affichage · Fixture Name");
});

test("Classic name templates preserve fallbacks, affixes, ordering, separator and username deduplication", async () => {
    const f = fixture({ enabled: true, discriminators: false,
        includedNames: "{custom, friend, nick} [{display}] (@{user})", nameSeparator: " · " }, true);
    await f.action.onPress(guildContext("Surnom"));
    assert.equal(f.pages.at(-1).spec.sections[0].text, "Surnom · [Fixture Name] · (@fixture)");
    await f.action.onPress(guildContext("Fixture"));
    assert.equal(f.pages.length, 1);
    assert.equal(f.pages[0].revoked, true);
    assert.equal(f.sheets.at(-1).text, "[Fixture Name] · (@fixture)");

    f.change("showMeYourNameRemoveDuplicates", false);
    await f.action.onPress(guildContext("Fixture"));
    assert.equal(f.pages.at(-1).spec.sections[0].text, "Fixture · [Fixture Name] · (@fixture)");
    f.change("showMeYourNameIncludedNames", "{custom, friend, nick}");
    await f.action.onPress(contextFor(author));
    assert.equal(f.sheets.at(-1).text, "fixture");
    f.change("showMeYourNameIncludedNames", "intrus {nick}{user}");
    await f.action.onPress(contextFor(author));
    assert.equal(f.sheets.at(-1).text, "Nom d’utilisateur · @fixture\nNom d’affichage · Fixture Name");
});

test("adds text in the native message header only after enabling the new setting", async () => {
    const calls = [];
    const f = decorationFixture({ enabled: true }, async (sql, ...args) => {
        calls.push(args);
        return [{ ...author, bot: 1 }];
    });
    assert.equal(f.settings.showMeYourNameInChat, false);
    assert.equal(f.decorations.length, 0);
    assert.equal(fixture({ enabled: true }).settings.showMeYourNameInChat, undefined);
    f.change("showMeYourNameInChat", true);
    const decoration = f.decorations[0];
    assert.equal(decoration.render({ userId: "unknown" }), null);
    assert.equal(decoration.render({ userId: author.id }), null);
    assert.equal(decoration.render({ userId: author.id }), null);
    await f.flush();
    assert.deepEqual(calls, [[account, author.id.padStart(20, "0")]]);
    assert.deepEqual(decoration.updates, [author.id]);
    assert.equal(decoration.render({ userId: author.id }), "(@fixture#1234)");

    f.change("showMeYourNameEnabled", false);
    assert.equal(decoration.removed, true);
    assert.equal(decoration.render({ userId: author.id }), null);
    f.change("showMeYourNameEnabled", true);
    assert.equal(f.decorations.length, 2);
    f.unload();
    assert.equal(f.decorations[1].removed, true);
    assert.equal(f.decorations[1].render({ userId: author.id }), null);
});

test("projects only the requested public names from the exact selected account’s cache", async t => {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta (k TEXT PRIMARY KEY, v BLOB); CREATE TABLE users (k TEXT PRIMARY KEY, v BLOB)");
    const setAccount = id => db.prepare("INSERT OR REPLACE INTO meta VALUES (?, ?)").run("me", JSON.stringify({ id }));
    const setAuthor = (id, value) => db.prepare("INSERT OR REPLACE INTO users VALUES (?, ?)").run(id.padStart(20, "0"), JSON.stringify(value));
    const unrelated = "123456789012345684";
    setAuthor(author.id, { ...author, nick: "Sur un autre serveur", private: "not projected" });
    setAuthor(unrelated, { ...author, id: elsewhere, username: "Ne pas afficher" });
    setAccount(elsewhere);
    const f = decorationFixture({ enabled: true, includedNames: "{custom, friend, nick} [{display}] (@{user})", nameSeparator: " · " },
        async (query, ...args) => db.prepare(query).all(...args));
    f.change("showMeYourNameInChat", true);
    const { render } = f.decorations[0];
    render({ userId: author.id });
    await f.flush();
    assert.equal(render({ userId: author.id }), null);

    setAccount(account);
    f.module.refresh();
    render({ userId: author.id });
    render({ userId: unrelated });
    await f.flush();
    assert.equal(render({ userId: author.id }), "[Fixture Name] · (@fixture#1234)");
    assert.equal(render({ userId: unrelated }), null);
    f.change("showMeYourNameIncludedNames", "{custom, friend, nick}");
    render({ userId: author.id });
    await f.flush();
    assert.equal(render({ userId: author.id }), null);
});

test("suppresses stale read results and clears decorations on account switch and expiration", async () => {
    const fromPrevious = Promise.withResolvers();
    const expiration = Promise.withResolvers();
    const f = decorationFixture({ enabled: true, discriminators: false }, async (query, selected) => (
        selected === account ? fromPrevious.promise : [{ ...author, username: "current", global_name: "Current" }]
    ), () => expiration.promise);
    f.change("showMeYourNameInChat", true);
    const decoration = f.decorations[0];
    decoration.render({ userId: author.id });
    await f.flush();
    f.switchTo({ ...initialPlace, currentUserId: elsewhere });
    fromPrevious.resolve([author]);
    await f.flush();
    assert.deepEqual(decoration.updates, [undefined]);
    assert.equal(decoration.render({ userId: author.id }), null);
    await f.flush();
    assert.equal(decoration.render({ userId: author.id }), null, "same-name labels are suppressed by default");
    f.change("showMeYourNameRemoveDuplicates", false);
    decoration.render({ userId: author.id });
    await f.flush();
    assert.equal(decoration.render({ userId: author.id }), "(@current)");
    expiration.resolve();
    await f.flush();
    assert.equal(decoration.updates.at(-1), undefined);
    f.unload();
});

test("the native member and DM list names are independently opt-in and use the first available public name", async () => {
    const f = decorationFixture({ includedNames: "[{nick, display}] (@{user})" }, async () => [{
        ...author, nick: "Un autre serveur", bot: 1
    }], undefined, { headers: false });
    assert.equal(f.settings.showMeYourNameInChat, undefined);
    assert.equal(f.settings.showMeYourNameInMemberList, false);
    assert.equal(fixture({ enabled: true }).settings.showMeYourNameInMemberList, undefined);
    f.change("showMeYourNameInMemberList", true);
    assert.equal(f.memberDecorations.length, 0);
    f.change("showMeYourNameEnabled", true);
    assert.equal(f.memberDecorations.length, 1);
    const members = f.memberDecorations[0];
    assert.equal(members.render({ userId: author.id }), null);
    await f.flush();
    assert.deepEqual(members.updates, [author.id]);
    assert.equal(members.render({ userId: author.id }), "[Fixture Name]");
    f.setPlace({ ...initialPlace, guildId: null });
    assert.equal(members.render({ userId: author.id }), "[Fixture Name]");
    f.setPlace({ ...initialPlace, channelId: null });
    assert.equal(members.render({ userId: author.id }), null);
    f.unload();
    assert.equal(members.removed, true);
    assert.equal(members.render({ userId: author.id }), null);
});

test("member rows share the account read with message headers and refresh only the waiting decorations", async () => {
    const otherAuthor = { id: "123456789012345684", username: "other", global_name: "Other Name", bot: 0 };
    const calls = [];
    const f = decorationFixture({ enabled: true }, async (query, selected, ...ids) => {
        calls.push([selected, ...ids]);
        return [{ ...author, bot: 1 }, otherAuthor].filter(user => ids.includes(user.id.padStart(20, "0")));
    });
    f.change("showMeYourNameInMemberList", true);
    f.change("showMeYourNameInChat", true);
    const [header] = f.decorations;
    const [members] = f.memberDecorations;
    assert.equal(header.render({ userId: author.id }), null);
    assert.equal(members.render({ userId: author.id }), null);
    assert.equal(members.render({ userId: otherAuthor.id }), null);
    await f.flush();
    assert.deepEqual(calls, [[account, author.id.padStart(20, "0"), otherAuthor.id.padStart(20, "0")]]);
    assert.deepEqual(header.updates, [author.id]);
    assert.deepEqual(members.updates, [author.id, otherAuthor.id]);
    assert.equal(header.render({ userId: author.id }), "(@fixture#1234)");
    assert.equal(members.render({ userId: author.id }), "(@fixture#1234)");
    f.change("showMeYourNameInMemberList", false);
    assert.equal(members.removed, true);
    assert.equal(members.render({ userId: author.id }), null);
    assert.equal(header.render({ userId: author.id }), "(@fixture#1234)");
    assert.deepEqual(header.updates, [author.id]);
    assert.equal(calls.length, 1);
    f.unload();
});

test("both decorations discard names from the previous account after an asynchronous cache read", async () => {
    const pending = Promise.withResolvers();
    const f = decorationFixture({ enabled: true }, async (query, selected) => selected === account ? pending.promise
        : [{ ...author, username: "new_account_name" }]);
    f.change("showMeYourNameInMemberList", true);
    f.change("showMeYourNameInChat", true);
    const [header] = f.decorations;
    const [members] = f.memberDecorations;
    members.render({ userId: author.id });
    await f.flush();
    f.switchTo({ ...initialPlace, currentUserId: elsewhere });
    pending.resolve([author]);
    await f.flush();
    assert.deepEqual(members.updates, [undefined]);
    assert.deepEqual(header.updates, [undefined]);
    assert.equal(members.render({ userId: author.id }), null);
    await f.flush();
    assert.equal(members.render({ userId: author.id }), "(@new_account_name)");
    assert.deepEqual(header.updates, [undefined]);
    f.change("showMeYourNameEnabled", false);
    assert.equal(members.removed, true);
    assert.equal(header.removed, true);
});

test("a long member list cannot consume the lookup budget for message authors", async () => {
    const calls = [];
    const f = decorationFixture({ enabled: true }, async (query, selected, ...ids) => {
        calls.push(ids);
        return ids.includes(author.id.padStart(20, "0")) ? [{ ...author, bot: 1 }] : [];
    });
    f.change("showMeYourNameInMemberList", true);
    f.change("showMeYourNameInChat", true);
    const [header] = f.decorations;
    const [members] = f.memberDecorations;
    for (let index = 0; index < 280; index++) {
        members.render({ userId: `1234567890124${String(index).padStart(5, "0")}` });
    }
    header.render({ userId: author.id });
    await f.flush();
    assert.equal(calls.flat().length, 257);
    assert.ok(calls.every(ids => ids.length <= 32));
    assert.equal(header.render({ userId: author.id }), "(@fixture#1234)");
    assert.deepEqual(members.updates, []);
    f.unload();
});
