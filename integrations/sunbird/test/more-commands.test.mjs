/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerMoreCommands } from "../more-commands.mts";

const account = "123456789012345678";
const otherAccount = "223456789012345678";

function fixture({
    enabled = true, random = 0, date = new Date(2026, 11, 11, 14, 15, 16), native = false,
    withCommands = true, canCopy = true, controlledTime = false, userDismissal = false
} = {}) {
    let command, countdown, launcher, changeSetting;
    const settings = { moreCommandsEnabled: false };
    const place = { currentUserId: account, channelId: null };
    const pages = [];
    const copied = [];
    const notices = [];
    const switches = [];
    const unloads = [];
    const ticks = [];
    const module = registerMoreCommands({
        settings: {
            define(schema) {
                assert.equal(schema.moreCommandsEnabled.type, "switch");
                settings.moreCommandsEnabled = schema.moreCommandsEnabled.default;
                launcher = schema.moreCommandsOpen;
                changeSetting = schema.moreCommandsEnabled.onChange;
                return settings;
            }
        },
        commands: withCommands ? { register(registered) {
            if (registered.name === "midnightcord-outils") command = registered;
            else countdown = registered;
        } } : undefined,
        ...(native && {
            ui: {
                supportsRevocablePageInput: true,
                ...(userDismissal && { supportsRevocablePageOnClose: true }),
                currentPlace: () => ({ ...place }),
                openRevocablePage(options) {
                    const page = { ...options, revoked: false, revoke() { this.revoked = true; } };
                    pages.push(page);
                    return page;
                },
                ...(canCopy && { copy(result) { copied.push(result); } }),
                toast(text) { notices.push(text); }
            }
        }),
        onAccountSwitch(change) { switches.push(change); },
        onUnload(cleanup) { unloads.push(cleanup); },
        ...(controlledTime && { sleep(ms) {
            assert.equal(ms, 1_000);
            return new Promise(resolve => ticks.push(resolve));
        } })
    }, { enabled }, { random: () => random, now: () => date });

    return {
        command, countdown, module, settings, launcher, pages, copied, notices, place, ticks,
        setEnabled(value) { settings.moreCommandsEnabled = value; changeSetting(value); },
        signalSwitch(id) { switches.forEach(change => change(id)); },
        unload() { unloads.forEach(cleanup => cleanup()); },
        buttons() { return pages.at(-1).sections.flatMap(section => section.buttons ?? []); },
        press(label) {
            const button = this.buttons().find(button => button.label === label);
            assert.ok(button, label);
            button.onPress();
        },
        field(label) {
            const field = pages.at(-1).sections.find(section => section.type === "input" && section.label === label);
            assert.ok(field, label);
            return field;
        },
        result() { return pages.at(-1).sections.find(section => section.type === "text")?.text; },
        async tick() {
            const resolve = ticks.shift();
            assert.equal(typeof resolve, "function");
            resolve();
            await setImmediate();
        },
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

test("the native settings and Backpack offer all eleven tools without needing commands", () => {
    const f = fixture({ native: true, withCommands: false, enabled: false });
    assert.equal(f.command, undefined);
    assert.equal(f.launcher.type, "button");
    assert.equal(f.launcher.onPress, f.module.buttons[0].onPress);
    f.launcher.onPress();
    assert.equal(f.pages.length, 0);
    assert.match(f.notices.at(-1), /Active MoreCommands/);
    f.setEnabled(true);
    f.launcher.onPress();

    const cases = [
        ["Choisir au hasard", { "Choix séparés par des virgules": " pomme, poire " }, "Je choisis pomme."],
        ["Lancer un dé", { "Nombre de faces, 6 par défaut": "12" }, "Le dé est tombé sur 1."],
        ["Pile ou face", null, "Face."],
        ["Question au hasard", { "Question à poser": "Ça marche ?" }, "Ça marche ? — Oui."],
        ["Heure locale", null, "Heure locale du 11/12/2026 à 14:15:16"],
        ["Tirer un nombre", { Minimum: "-5", Maximum: "-2" }, "Nombre tiré entre -5 et -2 · -5"],
        ["Compter les mots", { "Texte à compter": " un   deux trois " }, "3 mots."],
        ["Transformer du texte", { "Texte à transformer": " e\u0301💡", "Nombre de répétitions": "2" }, "💡É 💡É "],
        ["Convertir le morse", { "Texte ou code morse": "SOS 2" }, "... --- ... / ..---"],
        ["Alterner la casse", { "Texte à convertir": "Bébé 💡b" }, "bÉbÉ 💡b"],
        ["Écho local", { "Texte à afficher": "  Bonjour 💡  " }, "  Bonjour 💡  "]
    ];
    assert.deepEqual(f.buttons().map(button => button.label), cases.map(([name]) => name));
    for (const [name, fields, result] of cases) {
        f.press(name);
        if (fields) {
            for (const [label, value] of Object.entries(fields)) f.field(label).onSubmit(value);
            if (name === "Transformer du texte") {
                f.press("Majuscules");
                f.press("NFC");
                f.press("Inverser le texte · Non");
            }
            f.press("Exécuter");
        }
        assert.equal(f.result(), result);
        f.press("Retour aux outils");
    }
    assert.deepEqual(f.copied, []);
});

test("native inputs and copy are bounded and revoked across page and account changes", () => {
    const f = fixture({ native: true });
    f.launcher.onPress();
    f.press("Tirer un nombre");
    const stale = f.field("Minimum");
    stale.onSubmit("-1000000000");
    assert.equal(stale.maxLength, 11);
    assert.equal(f.field("Minimum").initial, "-1000000000");
    stale.onSubmit("3");
    assert.equal(f.field("Minimum").initial, "-1000000000");
    f.field("Maximum").onSubmit("1e3");
    assert.match(f.notices.at(-1), /Entre un entier/);
    f.press("Exécuter");
    assert.match(f.notices.at(-1), /champs obligatoires/);
    f.field("Maximum").onSubmit("1000000000");
    f.press("Exécuter");
    const before = f.pages.at(-1);
    const copy = f.buttons()[0].onPress;
    assert.deepEqual(f.copied, []);
    f.press("Copier le résultat");
    assert.deepEqual(f.copied, ["Nombre tiré entre -1000000000 et 1000000000 · -1000000000"]);

    f.place.currentUserId = otherAccount;
    copy();
    assert.equal(before.revoked, true);
    assert.equal(f.copied.length, 1);
    f.signalSwitch(otherAccount);
    f.launcher.onPress();
    f.press("Convertir le morse");
    f.field("Texte ou code morse").onSubmit("0".repeat(1_000));
    f.press("Exécuter");
    assert.match(f.result(), /dépasse 2 000 caractères/);
    f.setEnabled(false);
    assert.equal(f.pages.at(-1).revoked, true);
    f.setEnabled(true);
    f.launcher.onPress();
    f.unload();
    assert.equal(f.pages.at(-1).revoked, true);
    assert.equal(f.run("gettime"), undefined);

    const noClipboard = fixture({ native: true, canCopy: false, withCommands: false });
    noClipboard.launcher.onPress();
    noClipboard.press("Pile ou face");
    assert.equal(noClipboard.result(), "Face.");
    assert.equal(noClipboard.buttons().some(button => button.label === "Copier le résultat"), false);
});

test("the native countdown keeps one-second local cadence without reopening a dismissed page", async () => {
    const f = fixture({ native: true, withCommands: false, controlledTime: true });
    f.launcher.onPress();
    f.press("Compte à rebours");
    f.field("Durée (secondes)").onSubmit("11");
    assert.match(f.notices.at(-1), /durée entière/);
    f.field("Durée (secondes)").onSubmit("3");
    f.press("Lancer le compte à rebours");
    assert.equal(f.result(), "Compte à rebours · 3…");
    await f.tick();
    assert.equal(f.notices.at(-1), "2…");
    f.press("Voir l’avancement");
    assert.equal(f.result(), "2…");
    const page = f.pages.at(-1);
    page.revoke();
    const pageCount = f.pages.length;
    await f.tick();
    await f.tick();
    assert.equal(f.pages.length, pageCount);
    assert.deepEqual(f.notices.slice(-3), ["2…", "1…", "🎉 Go !"]);
    assert.equal(f.ticks.length, 0);
});

test("dismissing the native progress page cancels subsequent ticks on the current SDK", async () => {
    const f = fixture({ native: true, withCommands: false, controlledTime: true, userDismissal: true });
    f.launcher.onPress();
    f.press("Compte à rebours");
    const previous = f.pages.at(-1);
    f.press("Lancer le compte à rebours");
    const page = f.pages.at(-1);
    previous.onClose();
    await f.tick();
    assert.deepEqual(f.notices, ["2…"]);
    page.onClose();
    await f.tick();
    assert.deepEqual(f.notices, ["2…"]);
    assert.equal(f.pages.at(-1), page);
    assert.equal(f.ticks.length, 0);
});

test("cancelling native countdowns or changing foreground suppresses stale ticks", async () => {
    const f = fixture({ native: true, controlledTime: true });
    f.launcher.onPress();
    f.press("Compte à rebours");
    f.press("Lancer le compte à rebours");
    f.press("Annuler");
    f.press("Compte à rebours");
    f.field("Durée (secondes)").onSubmit("1");
    f.press("Lancer le compte à rebours");
    await f.tick();
    assert.deepEqual(f.notices, []);
    f.place.currentUserId = otherAccount;
    f.signalSwitch(otherAccount);
    await f.tick();
    assert.deepEqual(f.notices, []);
    assert.equal(f.pages.at(-1).revoked, true);
    assert.equal(f.ticks.length, 0);
});
