/*
 * Midnightcord port of the ShowMeYourName plugin's chat names.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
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

function fixture(defaults, native = false) {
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
    const module = registerShowMeYourName(host, defaults);
    return {
        module, host, action, settings, sheets, pages, unload: () => unload(),
        get removed() { return removed; },
        setPlace(next) { place = next; },
        switchTo(next) { place = next; switchAccount(); },
        change(key, value) { settings[key] = value; definitions[key].onChange(); }
    };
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
