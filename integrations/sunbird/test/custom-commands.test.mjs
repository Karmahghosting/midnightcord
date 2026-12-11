/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import test from "node:test";

import { registerCustomCommands } from "../custom-commands.mts";

const firstAccount = "123456789012345678";
const secondAccount = "234567890123456789";

function fixture({ enabled = true, canCopy = true, stored = new Map() } = {}) {
    let command, switchAccount, unload;
    const settings = { customCommandsEnabled: false };
    const state = { reads: 0, writes: 0 };
    const copied = [];
    const module = registerCustomCommands({
        settings: {
            define(schema) {
                assert.equal(schema.customCommandsEnabled.type, "switch");
                settings.customCommandsEnabled = schema.customCommandsEnabled.default;
                return settings;
            }
        },
        commands: { register(registered) { command = registered; } },
        storage: {
            get(key) { state.reads++; return stored.get(key); },
            set(key, data) { state.writes++; stored.set(key, data); }
        },
        ...(canCopy && { ui: { copy(value) { copied.push(value); } } }),
        onAccountSwitch(listener) { switchAccount = listener; },
        onUnload(listener) { unload = listener; }
    }, { enabled });
    return {
        command, module, settings, state, stored, copied, switchAccount, unload,
        run(action, options, currentUserId = firstAccount) {
            const replies = [];
            assert.equal(command.execute("ignored raw options", {
                currentUserId, subcommand: [action], options,
                reply(value) { replies.push(value); return "local-id"; }
            }), undefined, "a returned text would be posted to the channel");
            assert.ok(replies.length <= 1);
            return replies[0];
        }
    };
}

test("supports opt-in only when public command and storage surfaces are available", () => {
    assert.equal(registerCustomCommands({ settings: { define() { assert.fail(); } } }), undefined);
    const { command, module, settings, run, state } = fixture({ enabled: false });
    assert.equal(command.name, "midnightcord-tags");
    assert.deepEqual(command.subcommands.map(subcommand => subcommand.name), ["create", "list", "delete", "preview"]);
    assert.equal(module.title, "CustomCommands");
    assert.match(run("create", { name: "start", body: "hello" }), /Active CustomCommands/);
    assert.deepEqual(state, { reads: 0, writes: 0 });
    settings.customCommandsEnabled = true;
    assert.match(run("list"), /Aucun modèle/);
});

test("isolates persisted models by account and declines stale and invalid contexts before storage access", () => {
    const { run, state, stored, switchAccount, unload } = fixture();
    assert.match(run("list", {}, null), /actif n’a pas pu être identifié/);
    assert.match(run("create", { name: "x", body: "body" }, "99999999999999999999"), /actif n’a pas pu être identifié/);
    assert.deepEqual(state, { reads: 0, writes: 0 });
    assert.match(run("create", { name: "Greet", body: "first" }), /créé/);
    assert.match(run("create", { name: "greet", body: "overwrite" }), /existe déjà/);
    switchAccount(secondAccount);
    const readsBeforeStale = state.reads;
    assert.match(run("delete", { name: "greet" }), /actif n’a pas pu être identifié/);
    assert.equal(state.reads, readsBeforeStale);
    assert.match(run("list", {}, secondAccount), /Aucun modèle/);
    assert.match(run("create", { name: "greet", body: "second" }, secondAccount), /créé/);
    assert.equal(run("preview", { name: "greet" }, secondAccount), "second");
    switchAccount(firstAccount);
    assert.equal(run("preview", { name: "greet" }), "first");
    unload();
    assert.equal(run("delete", { name: "greet" }), undefined);
    assert.equal(fixture({ stored }).run("preview", { name: "greet" }), "first");
    const reopened = fixture({ stored });
    assert.match(reopened.run("delete", { name: "greet" }, secondAccount), /supprimé/);
    assert.match(reopened.run("list", {}, secondAccount), /Aucun modèle/);
    assert.equal(fixture({ stored }).run("preview", { name: "greet" }), "first");
});

test("creates, lists, previews, copies and deletes templates with literal bounded replacements", () => {
    const { run, copied } = fixture();
    assert.match(run("create", { name: "salut", body: "Salut {{ nom }} !\\n{{ville=Lyon}}, {{nom}} et {{fin=super=ok}}" }), /créé/);
    assert.match(run("create", { name: "a", body: "A" }), /créé/);
    assert.equal(run("list"), "`a`\n`salut`");
    assert.match(run("preview", { name: "salut" }), /Renseigne/);
    assert.match(run("preview", { name: "salut", values: "nom=Estelle; unknown=1" }), /Paramètre inconnu/);
    assert.match(run("preview", { name: "salut", values: "nom=Estelle; NOM=Louis" }), /nom=valeur/);
    assert.equal(run("preview", { name: "salut", values: "NOM=Estelle; ville=Paris" }), "Salut Estelle !\nParis, Estelle et super=ok");
    assert.equal(run("preview", { name: "salut", values: "nom=$&{{ville}}; fin=ok", copy: true }), "Aperçu copié.");
    assert.deepEqual(copied, ["Salut $&{{ville}} !\nLyon, $&{{ville}} et ok"]);
    assert.match(run("delete", { name: "salut" }), /supprimé/);
    assert.match(run("preview", { name: "salut", values: "nom=Estelle" }), /introuvable/);

    const noClipboard = fixture({ canCopy: false });
    noClipboard.run("create", { name: "a", body: "A" });
    assert.match(noClipboard.run("preview", { name: "a", copy: true }), /indisponible/);
    assert.equal(noClipboard.run("preview", { name: "a" }), "A");
});

test("enforces storage and preview limits while preserving valid existing models", () => {
    const { run, state, stored } = fixture();
    const tooManyNames = Array.from({ length: 13 }, (_, index) => "{{var" + index + "}}").join(" ");
    for (const body of ["", "Bonjour {{", "Bonjour {{nom de famille}}", "{{nom}} ".repeat(25), "a".repeat(1_601), tooManyNames]) {
        assert.match(run("create", { name: "bad", body }), /texte valide/);
    }
    assert.match(run("create", { name: "../tag", body: "Un modèle" }), /Utilise un nom/);
    assert.equal(state.writes, 0);
    assert.match(run("create", { name: "large", body: "{{name}}".repeat(9) }), /créé/);
    assert.match(run("preview", { name: "large", values: "name=" + "a".repeat(256) }), /dépasse 2 000 caractères/);
    for (let index = 1; index < 32; index++) assert.match(run("create", { name: "tag" + index, body: "Un modèle" }), /créé/);
    assert.match(run("create", { name: "overflow", body: "Un modèle" }), /limite de 32/);
    assert.equal(state.writes, 32);
    const existingKey = [...stored.keys()][0];
    stored.set(existingKey, [{ name: "../invalid", body: "données inattendues" }]);
    assert.match(run("create", { name: "another", body: "Un modèle" }), /Impossible d’accéder/);
    assert.equal(state.writes, 32);
    assert.deepEqual(stored.get(existingKey), [{ name: "../invalid", body: "données inattendues" }]);
});
