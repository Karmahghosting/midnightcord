/*
 * Midnightcord port of the ShowMeYourName plugin's chat names.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerShowMeYourName } from "../show-me-your-name.mts";

const messageId = "123456789012345679";
const author = { id: "123456789012345678", username: "fixture", global_name: "Fixture Name", discriminator: "1234", bot: true };
const contextFor = cachedAuthor => ({ messageId, message: { id: messageId, author: cachedAuthor } });

function fixture(defaults) {
    let action;
    let unload;
    const sheets = [];
    const settings = {};
    const host = {
        ui: {
            addMessageAction(options) { action = options; },
            async showSheet(options) { sheets.push(options); return -1; }
        },
        settings: {
            define(schema) {
                for (const [key, spec] of Object.entries(schema)) settings[key] = spec.default;
                return settings;
            }
        },
        onUnload: cleanup => { unload = cleanup; }
    };
    const module = registerShowMeYourName(host, defaults);
    return { module, host, action, settings, sheets, unload: () => unload() };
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
