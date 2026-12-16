/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerMoreCommands } from "../more-commands.mts";

const account = "123456789012345678";
const otherAccount = "223456789012345678";
const channel = "323456789012345678";
const guild = "423456789012345678";
const secondChannel = "523456789012345678";
const supportGuilds = ["1173279886065029291", "1015060230222131221"];
const drawLabel = "Tirer un GIF favori au hasard";
const insertResultLabel = "Insérer le résultat dans le brouillon";
const gifUrls = ["https://tenor.com/view/exemple-1", "https://media.tenor.com/exemple-2.gif"];
const nativeGif = url => ({ url, src: url, width: 120, height: 80 });

function fixture({
    enabled = true, random = 0, date = new Date(2026, 11, 11, 14, 15, 16), native = false,
    withCommands = true, canCopy = true, controlledTime = false, userDismissal = false, favoriteHost, insert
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
        ...favoriteHost,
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
                ...(insert && { insertComposerForForeground: insert }),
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

function gifFixture(t, {
    random = 0, currentGuild = guild, channelGuild = currentGuild, cacheOwner = account, flags = 0,
    rows = gifUrls.map(nativeGif), insert, userDismissal = true, platform = "windows", omitReader = false
} = {}) {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE channels(k TEXT PRIMARY KEY, v BLOB);");
    db.prepare("INSERT INTO meta VALUES ('me', ?)").run(Buffer.from(JSON.stringify({ id: cacheOwner })));
    const key = (channelGuild ?? "0").padStart(20, "0") + ":" + channel.padStart(20, "0");
    db.prepare("INSERT INTO channels VALUES (?, ?)").run(key, Buffer.from(JSON.stringify({
        id: channel, ...(channelGuild && { guild_id: channelGuild }), type: channelGuild ? 0 : 1, flags
    })));
    const reads = [], queries = [];
    let readNative = () => rows;
    let me = () => ({ id: account });
    const f = fixture({ random, native: true, withCommands: false, userDismissal, insert, favoriteHost: {
        platform,
        ...(!omitReader && { discord: {
            async me() { reads.push("me"); return me(); },
            async favoriteGifs() { reads.push("favorites"); return readNative(); }
        } }),
        stores: { async sql(query, ...args) {
            queries.push(args);
            return db.prepare(query).all(...args);
        } }
    } });
    f.place.channelId = channel;
    f.place.guildId = currentGuild;
    t.after(() => { f.unload(); db.close(); });
    return {
        ...f, reads, queries, key,
        changeRead(callback) { readNative = callback; },
        changeAccountProof(callback) { me = callback; }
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

test("the native tools draw an actual favorite after a click and insert it only after returning to the origin composer", async t => {
    let preview;
    const insertions = [];
    const f = gifFixture(t, { random: 0.9, insert: async options => {
        assert.equal(preview.revoked, true);
        insertions.push(options);
        return true;
    } });
    f.launcher.onPress();
    assert.deepEqual(f.reads, []);
    assert.deepEqual(f.queries, []);
    f.press(drawLabel);
    await setImmediate();
    assert.deepEqual(f.queries, [[account, f.key, channel, guild]]);
    assert.deepEqual(f.reads, ["me", "favorites", "me"]);
    assert.equal(f.result(), gifUrls[1]);
    assert.deepEqual(f.copied, []);
    assert.deepEqual(insertions, []);
    f.press("Copier le lien du GIF");
    assert.deepEqual(f.copied, [gifUrls[1]]);
    preview = f.pages.at(-1);
    f.press("Insérer le GIF dans le brouillon");
    f.press("Insérer le GIF dans le brouillon");
    await setImmediate();
    assert.deepEqual(insertions, [{ accountId: account, channelId: channel, text: gifUrls[1] + " " }]);
    assert.match(f.notices.at(-1), /ajouté au brouillon/u);
    assert.equal(f.command, undefined);
});

test("roulette is absent without its public capabilities and in both Classic excluded guilds", t => {
    for (const options of [{ userDismissal: false }, { platform: "linux" }, { omitReader: true },
        ...supportGuilds.map(id => ({ currentGuild: id }))]) {
        const f = gifFixture(t, options);
        f.launcher.onPress();
        assert.equal(f.buttons().some(button => button.label === drawLabel), false);
        assert.deepEqual(f.reads, []);
        assert.deepEqual(f.queries, []);
    }
});

test("roulette verifies cached DMs and fails closed if a protected guild was presented as a DM", async t => {
    const dm = gifFixture(t, { currentGuild: null });
    dm.launcher.onPress();
    dm.press(drawLabel);
    await setImmediate();
    assert.equal(dm.result(), gifUrls[0]);
    assert.deepEqual(dm.queries, [[account, dm.key, channel, ""]]);
    assert.equal(dm.buttons().some(button => button.label === "Insérer le GIF dans le brouillon"), false);

    for (const options of [{ currentGuild: null, channelGuild: supportGuilds[0] }, { cacheOwner: otherAccount }, { flags: 1 << 17 }]) {
        const f = gifFixture(t, options);
        f.launcher.onPress();
        f.press(drawLabel);
        await setImmediate();
        assert.match(f.result(), /vérifier le salon/u);
        assert.deepEqual(f.reads, []);
    }
});

test("roulette skips nonpublic favorites, handles an empty list and rejects a different native account", async t => {
    const unsafe = ["https://localhost/a.gif", "https://user:pass@example.com/secret.gif", "https://cdn.discordapp.com/attachments/1/2/example.gif?ex=dead&is=beef&hm=secret"];
    const valid = gifFixture(t, { rows: [...unsafe.map(nativeGif), nativeGif(gifUrls[1])] });
    valid.launcher.onPress();
    valid.press(drawLabel);
    await setImmediate();
    assert.equal(valid.result(), gifUrls[1]);
    const empty = gifFixture(t, { rows: [] });
    empty.launcher.onPress();
    empty.press(drawLabel);
    await setImmediate();
    assert.match(empty.result(), /aucun GIF favori/u);
    const foreign = gifFixture(t);
    foreign.changeAccountProof(() => ({ id: otherAccount }));
    foreign.launcher.onPress();
    foreign.press(drawLabel);
    await setImmediate();
    assert.deepEqual(foreign.reads, ["me"]);
    assert.match(foreign.result(), /Impossible de lire les GIF/u);
});

test("no pending draw revives a dismissed view or publishes after switching accounts", async t => {
    for (const abandon of [
        f => f.pages.at(-1).onClose(),
        f => { f.place.currentUserId = otherAccount; f.signalSwitch(otherAccount); },
        f => { f.place.channelId = secondChannel; }
    ]) {
        const pending = Promise.withResolvers();
        const f = gifFixture(t);
        f.changeRead(() => pending.promise);
        f.launcher.onPress();
        f.press(drawLabel);
        await setImmediate();
        assert.deepEqual(f.reads, ["me", "favorites"]);
        abandon(f);
        pending.resolve([nativeGif(gifUrls[0])]);
        await setImmediate();
        assert.deepEqual(f.reads, ["me", "favorites"]);
        assert.equal(f.pages.some(page => page.sections.some(section => section.text === gifUrls[0])), false);
        assert.deepEqual(f.copied, []);
    }
});

test("the failed native insertion restores only the originally drawn GIF in the same scope", async t => {
    for (const change of [f => f.place.channelId = secondChannel, f => f.launcher.onPress(), null]) {
        const insertion = Promise.withResolvers();
        const f = gifFixture(t, { insert: () => insertion.promise });
        f.launcher.onPress();
        f.press(drawLabel);
        await setImmediate();
        const preview = f.pages.at(-1);
        f.press("Insérer le GIF dans le brouillon");
        assert.equal(preview.revoked, true);
        change?.(f);
        const last = f.pages.at(-1);
        insertion.resolve(false);
        await setImmediate();
        if (change) assert.equal(f.pages.at(-1), last);
        else {
            assert.notEqual(f.pages.at(-1), last);
            assert.equal(f.result(), gifUrls[0]);
            f.press("Copier le lien du GIF");
            assert.deepEqual(f.copied, [gifUrls[0]]);
        }
        assert.deepEqual(f.reads, ["me", "favorites", "me"]);
    }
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

test("native text tools insert exactly a reviewed Classic conversion into its original composer", async () => {
    const calls = [];
    let preview;
    const f = fixture({ native: true, userDismissal: true, canCopy: false, insert: async draft => {
        assert.equal(preview.revoked, true);
        calls.push(draft);
        return true;
    } });
    f.place.channelId = channel;
    const cases = [
        ["Transformer du texte", "Texte à transformer", "  réveil 💡 ", "  RÉVEIL 💡 "],
        ["Convertir le morse", "Texte ou code morse", "SOS 2", "... --- ... / ..---"],
        ["Alterner la casse", "Texte à convertir", "Bébé 💡b", "bÉbÉ 💡b"]
    ];
    for (const [tool, field, input, result] of cases) {
        f.launcher.onPress();
        f.press(tool);
        f.field(field).onSubmit(input);
        if (tool === "Transformer du texte") f.press("Majuscules");
        f.press("Exécuter");
        assert.equal(f.result(), result);
        preview = f.pages.at(-1);
        f.press(insertResultLabel);
        f.press(insertResultLabel);
        await setImmediate();
        assert.deepEqual(calls.at(-1), { accountId: account, channelId: channel, text: result });
        assert.match(f.notices.at(-1), /Résultat ajouté au brouillon/u);
    }
    assert.equal(calls.length, 3);
    assert.deepEqual(f.copied, []);
});

test("only successful text conversions in a verified original room have a native insert action", () => {
    const insert = async () => assert.fail("This result cannot be inserted");
    const f = fixture({ native: true, userDismissal: true, insert });
    f.place.channelId = channel;
    f.launcher.onPress();
    f.press("Convertir le morse");
    f.field("Texte ou code morse").onSubmit("....--");
    f.press("Exécuter");
    assert.match(f.result(), /symbole inconnu/u);
    assert.ok(!f.buttons().some(button => button.label === insertResultLabel));
    f.press("Modifier les options");
    f.field("Texte ou code morse").onSubmit("0".repeat(1_000));
    f.press("Exécuter");
    assert.match(f.result(), /dépasse 2 000 caractères/u);
    assert.ok(!f.buttons().some(button => button.label === insertResultLabel));
    f.press("Retour aux outils");
    f.press("Pile ou face");
    assert.ok(!f.buttons().some(button => button.label === insertResultLabel));
    f.press("Retour aux outils");
    f.press("Alterner la casse");
    f.field("Texte à convertir").onSubmit("Texte");
    f.place.channelId = secondChannel;
    f.press("Exécuter");
    assert.equal(f.result(), "tExTe");
    assert.ok(!f.buttons().some(button => button.label === insertResultLabel));
    f.press("Copier le résultat");
    assert.deepEqual(f.copied, ["tExTe"]);

    for (const options of [{ userDismissal: true }, { insert }, { insert, userDismissal: true, channelId: null }]) {
        const host = fixture({ native: true, ...options });
        host.place.channelId = Object.hasOwn(options, "channelId") ? options.channelId : channel;
        host.launcher.onPress();
        host.press("Convertir le morse");
        host.field("Texte ou code morse").onSubmit("SOS");
        host.press("Exécuter");
        assert.ok(!host.buttons().some(button => button.label === insertResultLabel));
    }
});

test("draft insertion ignores stale text actions and a failed write only restores its original preview", async () => {
    for (const reason of ["closed page", "changed before click", "account switched", "disabled", "changed during call", "same scope"]) {
        const pending = Promise.withResolvers();
        const calls = [];
        const f = fixture({ native: true, userDismissal: true, insert: draft => { calls.push(draft); return pending.promise; } });
        f.place.channelId = channel;
        f.launcher.onPress();
        f.press("Convertir le morse");
        f.field("Texte ou code morse").onSubmit("... --- ...");
        f.press("Exécuter");
        const preview = f.pages.at(-1);
        if (reason === "closed page") preview.onClose();
        else if (reason === "changed before click") f.place.channelId = secondChannel;
        f.press(insertResultLabel);
        if (reason === "account switched") { f.place.currentUserId = otherAccount; f.signalSwitch(otherAccount); }
        else if (reason === "disabled") f.setEnabled(false);
        else if (reason === "changed during call") f.place.channelId = secondChannel;
        pending.resolve(reason === "changed during call");
        await setImmediate();
        if (reason === "closed page" || reason === "changed before click") assert.deepEqual(calls, []);
        else assert.deepEqual(calls, [{ accountId: account, channelId: channel, text: "Sos" }]);
        if (reason === "same scope") {
            assert.notEqual(f.pages.at(-1), preview);
            assert.equal(f.result(), "Sos");
            assert.match(f.notices.at(-1), /Impossible d’insérer le résultat/u);
        } else {
            assert.equal(f.pages.at(-1), preview);
            assert.doesNotMatch(f.notices.join("\n"), /Résultat ajouté|Impossible d’insérer le résultat/u);
        }
    }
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
