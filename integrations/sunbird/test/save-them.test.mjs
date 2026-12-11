/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import test from "node:test";

import { registerSaveThem } from "../save-them.mts";

const firstAccount = "123456789012345678";
const secondAccount = "234567890123456789";
const contact = "345678901234567890";

function fixture({ enabled = true, stored = new Map(), onUpdate, withToast = true } = {}) {
    let command, switchAccount, unload, onChange;
    let registrations = 0;
    let removals = 0;
    let writes = 0;
    let profile;
    const settings = { saveThemEnabled: false };
    const sheets = [];
    const copied = [];
    const toasts = [];
    const updated = [];
    const adapter = registerSaveThem({
        settings: {
            define(schema) {
                assert.equal(schema.saveThemEnabled.type, "switch");
                settings.saveThemEnabled = schema.saveThemEnabled.default;
                onChange = schema.saveThemEnabled.onChange;
                return settings;
            }
        },
        storage: {
            get: key => stored.get(key),
            set(key, data) { writes++; stored.set(key, data); }
        },
        commands: { register(registered) { command = registered; } },
        ui: {
            addProfileTab(options) {
                registrations++;
                profile = options;
                const remove = () => { removals++; profile = undefined; };
                remove.update = id => { updated.push(id); onUpdate?.(id); };
                return remove;
            },
            async showSheet(options) { sheets.push(options); return -1; },
            copy(text) { copied.push(text); },
            ...(withToast && { toast(text) { toasts.push(text); } })
        },
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { unload = handler; }
    }, { enabled });
    adapter.refresh();
    return {
        adapter, command, switchAccount, unload, stored, sheets, toasts, copied, updated,
        counts: () => ({ registrations, removals, writes }),
        toggle(value) { settings.saveThemEnabled = value; onChange(); },
        profile(currentUserId = firstAccount, userId = contact) { return profile?.render({ currentUserId, userId }); },
        async run(subcommand, options, currentUserId = firstAccount) {
            const replies = [];
            assert.equal(await command.execute("ignored raw options", {
                subcommand: [subcommand], currentUserId, options,
                reply(text) { replies.push(text); return "local-id"; }
            }), undefined, "a returned text would be posted to the channel");
            return replies[0];
        }
    };
}

test("registers only on the documented capabilities and adds the profile tab only when enabled", async () => {
    assert.equal(registerSaveThem({ ui: {}, settings: { define() { assert.fail(); } } }), undefined);
    const view = fixture({ enabled: false });
    assert.equal(view.adapter.module.title, "SaveThem");
    assert.equal(view.command.name, "midnightcord-contacts");
    assert.deepEqual(view.command.subcommands.map(action => action.name), ["list", "save", "remove"]);
    assert.equal(view.profile(), undefined);
    assert.match(await view.run("list"), /Active SaveThem/);
    view.toggle(true);
    view.adapter.refresh();
    assert.deepEqual(view.counts(), { registrations: 1, removals: 0, writes: 0 });
    assert.deepEqual(view.profile(firstAccount, null), []);
    assert.deepEqual(view.profile(null), []);
    view.toggle(false);
    view.unload();
    assert.deepEqual(view.counts(), { registrations: 1, removals: 1, writes: 0 });
});

test("saves the profile note, previews it locally, copies its ID only on press and removes it explicitly", async () => {
    const view = fixture();
    const blocks = view.profile();
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].type, "input");
    blocks[0].onSubmit("  Rencontré en vocal.  ");
    assert.deepEqual(view.toasts, ["Note enregistrée."]);
    const storedBlocks = view.profile();
    assert.equal(storedBlocks[0].text, "Rencontré en vocal.");
    assert.deepEqual(view.copied, []);
    storedBlocks[2].buttons[0].onPress();
    assert.deepEqual(view.copied, [contact]);
    assert.equal(await view.run("list"), undefined);
    assert.equal(view.sheets[0].text, contact + "\nRencontré en vocal.");
    assert.equal(await view.run("remove", { user: contact }), "Note supprimée.");
    assert.equal(view.profile().length, 1);
    assert.deepEqual(view.updated, [contact, contact]);
});

test("keeps accounts separate and declines stale profile callbacks, invalid IDs and expired account contexts", async () => {
    const view = fixture();
    assert.equal(await view.run("save", { user: contact, note: "Premier compte" }), "Note enregistrée.");
    const [, staleInput, staleButtons] = view.profile();
    view.switchAccount(secondAccount);
    assert.deepEqual(view.profile(firstAccount), []);
    staleInput.onSubmit("Ne doit pas écraser la note");
    staleButtons.buttons[0].onPress();
    assert.deepEqual(view.copied, []);
    assert.match(await view.run("remove", { user: contact }), /actif n’a pas pu être identifié/);
    assert.match(await view.run("save", { user: "99999999999999999999", note: "invalide" }, secondAccount), /Sélectionne un utilisateur/);
    assert.equal(await view.run("save", { user: contact, note: "Deuxième compte" }, secondAccount), "Note enregistrée.");
    assert.equal(view.profile(secondAccount)[0].text, "Deuxième compte");
    view.switchAccount(firstAccount);
    assert.equal(view.profile()[0].text, "Premier compte");
    view.unload();
    assert.equal(await view.run("remove", { user: contact }), undefined);
    assert.equal(fixture({ stored: view.stored }).profile()[0].text, "Premier compte");
});

test("rejects malformed notes, preserves unreadable data and survives redraw errors", async () => {
    const view = fixture({ onUpdate() { throw new Error("failed redraw"); } });
    for (const note of ["", "a\u0000b", "é".repeat(241)]) {
        assert.match(await view.run("save", { user: contact, note }), /1 à 240 caractères/);
    }
    assert.equal(view.counts().writes, 0);
    assert.equal(await view.run("save", { user: contact, note: "Valide" }), "Note enregistrée.");
    assert.equal(view.profile()[0].text, "Valide");
    const key = [...view.stored.keys()][0];
    view.stored.set(key, [{ id: "invalide", note: "Valide" }]);
    assert.match(await view.run("save", { user: contact, note: "Valide" }), /Impossible d’accéder/);
    assert.equal(view.counts().writes, 1);
    assert.deepEqual(view.stored.get(key), [{ id: "invalide", note: "Valide" }]);
});

test("saves and redraws a profile note when toast notifications are unavailable", () => {
    const view = fixture({ withToast: false });
    view.profile()[0].onSubmit("Conservée localement.");
    assert.equal(view.profile()[0].text, "Conservée localement.");
    assert.deepEqual(view.updated, [contact]);
});
