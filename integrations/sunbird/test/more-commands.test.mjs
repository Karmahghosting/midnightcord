/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import test from "node:test";

import { registerMoreCommands } from "../more-commands.mts";

function fixture({ enabled = true, random = 0, date = new Date(2026, 11, 11, 14, 15, 16) } = {}) {
    let command;
    const settings = { moreCommandsEnabled: false };
    const module = registerMoreCommands({
        settings: {
            define(schema) {
                assert.equal(schema.moreCommandsEnabled.type, "switch");
                settings.moreCommandsEnabled = schema.moreCommandsEnabled.default;
                return settings;
            }
        },
        commands: { register(registered) { command = registered; } }
    }, { enabled }, { random: () => random, now: () => date });

    return {
        command, module, settings,
        run(name, options) {
            const replies = [];
            const returned = command.execute("ignored raw command text", {
                subcommand: Array.isArray(name) ? name : [name], options,
                reply(value) { replies.push(value); return "local-id"; }
            });
            assert.equal(returned, undefined, "a returned text would be posted to the channel");
            assert.ok(replies.length <= 1);
            return replies[0];
        }
    };
}

test("registers exactly the supported local subcommands, with live opt-in", () => {
    assert.equal(registerMoreCommands({ settings: { define() { assert.fail(); } } }), undefined);
    const { command, module, run, settings } = fixture({ enabled: false });
    assert.equal(command.name, "midnightcord-outils");
    assert.equal(module.title, "MoreCommands");
    assert.deepEqual(command.subcommands.map(({ name }) => name), [
        "choose", "rolldice", "flipcoin", "ask", "gettime", "randomnumber", "wordcount", "transform", "morse", "mock", "echo"
    ]);
    for (const { options = [] } of command.subcommands) {
        const firstOptional = options.findIndex(option => option.required !== true);
        assert.ok(firstOptional === -1 || options.slice(firstOptional).every(option => option.required !== true));
    }

    assert.match(run("rolldice"), /Active MoreCommands/);
    settings.moreCommandsEnabled = true;
    assert.equal(run("rolldice"), "Le dé est tombé sur 1.");
    assert.equal(run(["unknown"]), undefined);
    assert.equal(run(["nested", "rolldice"]), undefined);
});

test("random utilities cover inclusive endpoints, trim choices and reject malformed input", () => {
    const high = fixture({ random: 0.99999 });
    assert.equal(high.run("choose", { choices: " pomme, , poire " }), "Je choisis poire.");
    assert.match(high.run("choose", { choices: ",  , " }), /choix séparés/);
    assert.equal(high.run("rolldice"), "Le dé est tombé sur 6.");
    assert.equal(high.run("rolldice", { sides: 12 }), "Le dé est tombé sur 12.");
    assert.match(high.run("rolldice", { sides: "12" }), /nombre entier/);
    assert.match(high.run("rolldice", { sides: 0 }), /nombre entier/);
    assert.equal(high.run("flipcoin"), "Pile.");
    assert.equal(high.run("ask", { question: "Ça marche ?" }), "Ça marche ? — C’est certain.");
    assert.match(high.run("ask", { question: "" }), /Entre une question/);
    assert.equal(high.run("randomnumber", { min: -2, max: 2 }), "Nombre tiré entre -2 et 2 · 2");
    assert.equal(high.run("randomnumber", { min: 5, max: 5 }), "Nombre tiré entre 5 et 5 · 5");
    assert.match(high.run("randomnumber", { min: 10, max: 2 }), /minimum inférieur/);

    const low = fixture({ random: 0 });
    assert.equal(low.run("randomnumber", { min: -2, max: 2 }), "Nombre tiré entre -2 et 2 · -2");
    assert.equal(low.run("flipcoin"), "Face.");
});

test("identifies local time and converts words, case, Morse, and alternating case", () => {
    const { run } = fixture();
    assert.equal(run("gettime"), "Heure locale du 11/12/2026 à 14:15:16");
    assert.equal(run("wordcount", { text: " un\n deux\t trois " }), "3 mots.");
    assert.equal(run("wordcount", { text: "pomme" }), "1 mot.");
    assert.equal(run("transform", { mode: "toUpperCase", text: " é💡", repeat: 2, reverse: true }), "💡É 💡É ");
    assert.equal(run("transform", { mode: "same", text: "e\u0301", normalize: "NFC" }), "é");
    assert.equal(run("morse", { text: "SOS 2" }), "... --- ... / ..---");
    assert.equal(run("morse", { text: "...  ---\t... / ..---" }), "Sos 2");
    assert.equal(run("morse", { text: "Été" }), ". - .");
    assert.match(run("morse", { text: "... ......" }), /symbole inconnu/);
    assert.equal(run("mock", { text: "Bébé 💡b" }), "bÉbÉ 💡b");
});

test("rejects unknown transformations and excessive input or output instead of chopping Unicode", () => {
    const { run } = fixture();
    assert.match(run("transform", { mode: "constructor", text: "test" }), /Sélectionne une transformation/);
    assert.match(run("transform", { mode: "same", text: "é", normalize: "false" }), /normalisation Unicode valide/);
    assert.match(run("transform", { mode: "same", text: "é", repeat: -1 }), /nombre de répétitions/);
    assert.equal(run("transform", { mode: "same", text: "💡".repeat(500), repeat: 2 }).length, 2_000);
    assert.match(run("transform", { mode: "same", text: "💡".repeat(500), repeat: 3 }), /dépasse 2 000 caractères/);
    assert.match(run("morse", { text: "0".repeat(1_000) }), /dépasse 2 000 caractères/);
    assert.match(run("mock", { text: "💡".repeat(501) }), /Entre un texte/);
});

test("echo replies locally with the exact bounded input", () => {
    const { run } = fixture();
    const input = "  Bonjour   à tous !\nÉcho 💡  ";
    const maximum = "💡".repeat(500);
    assert.equal(run("echo", { message: input }), input);
    assert.equal(run("echo", { message: maximum }), maximum);
    for (const message of [undefined, 1, " \n ", maximum + "!"]) {
        assert.equal(run("echo", { message }), "Entre un texte à afficher.");
    }
});
