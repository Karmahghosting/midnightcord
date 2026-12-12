/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { unzipSync } from "fflate";

import { registerAutoZipper } from "../auto-zipper.mts";

const account = "123456789012345679";
const channel = "223456789012345679";
const other = "323456789012345679";
const maxSize = 8 * 1024 * 1024;
const file = (filename, data = "données") => ({ filename, data: Buffer.from(data), contentType: "application/octet-stream" });

function setup({
    preferences = { enabled: true }, platform = "windows", saveResult = "saved", native = false,
    withCommands = true, pick
} = {}) {
    const place = { currentUserId: account, channelId: channel };
    const settings = {};
    let accountSwitch, unload, command, onSleep, onOffer, launcher, fields, removed = 0;
    const replies = [], offered = [], pauses = [];
    const pages = [], notices = [], savedBuffers = [];
    const module = registerAutoZipper({
        platform,
        settings: { define(schema) {
            fields = schema;
            settings.autoZipperEnabled = schema.autoZipperEnabled.default;
            settings.autoZipperExtensions = schema.autoZipperExtensions.default;
            launcher = schema.autoZipperOpen;
            return settings;
        } },
        commands: withCommands ? { register(spec) { command = spec; return () => { removed++; }; } } : undefined,
        async sleep(delay) { pauses.push(delay); await onSleep?.(); },
        onAccountSwitch(listener) { accountSwitch = listener; },
        onUnload(listener) { unload = listener; },
        ui: {
            currentPlace() { return { ...place }; },
            ...(native && {
                async chooseLocalFiles(options) { return pick?.(options) ?? null; },
                openRevocablePage(spec) {
                    const page = { ...spec, revoked: false, revoke() { this.revoked = true; } };
                    pages.push(page);
                    return page;
                },
                toast(text) { notices.push(text); }
            }),
            async offerFileDownload({ filename, data }) {
                offered.push({ filename, data: new Uint8Array(data) });
                savedBuffers.push(data);
                return onOffer ? await onOffer() : saveResult;
            }
        }
    }, preferences);

    return {
        module, offered, pauses, replies, place, settings, command, launcher, accountSwitch, unload, pages, notices,
        savedBuffers, removed: () => removed,
        changeExtensions(value) { settings.autoZipperExtensions = value; fields.autoZipperExtensions.onChange(); },
        press(label) {
            const button = pages.at(-1).sections.flatMap(section => section.buttons ?? []).find(button => button.label === label);
            assert.ok(button, label);
            button.onPress();
        },
        duringYield(callback) { onSleep = callback; },
        duringSave(callback) { onOffer = callback; },
        async execute(files, params = {}) {
            const subcommand = ["un-fichier", "deux-fichiers", "trois-fichiers"][files.length - 1];
            const options = Object.fromEntries(files.map((file, index) => ["fichier-" + (index + 1), file]));
            const result = await command.execute("", {
                currentUserId: null, channelId: channel, subcommand: [subcommand], options: { ...options, ...params.options },
                reply(text) { replies.push(text); return "native-local"; },
                ...params.scope
            });
            assert.equal(result, undefined, "a returned text would be sent to a Discord channel");
        }
    };
}

test("registers documented subcommands with exact attachment counts and archives real compressed local bytes", async () => {
    const f = setup();
    assert.equal(f.module.title, "AutoZipper");
    assert.equal(f.command.name, "midnightcord-zipper");
    assert.deepEqual(f.command.subcommands.map(({ name, options }) => [name, options.filter(option => option.type === "attachment").length]),
        [["un-fichier", 1], ["deux-fichiers", 2], ["trois-fichiers", 3]]);
    const raw = Buffer.alloc(360_000, 42);
    await f.execute([file("modèle.psd", raw)]);
    assert.equal(f.offered.length, 1);
    const archive = f.offered[0];
    assert.equal(archive.filename, "modèle.zip");
    assert.ok(archive.data.byteLength < 1000, "the repetitive fixture must actually be compressed");
    assert.deepEqual(Buffer.from(unzipSync(archive.data)["modèle.psd"]), raw);
    assert.deepEqual(f.replies, ["Archive ZIP enregistrée (1 fichier)."]);
    assert.deepEqual(f.pauses, Array(Math.ceil(raw.length / (32 * 1024)) - 1).fill(0));
});

test("preserves separate UTF-8 filenames, empty files and reserved duplicate suffixes", async () => {
    const f = setup();
    await f.execute([file("Résumé.txt", "a"), file("RE\u0301SUME\u0301.txt", "b"), file("Résumé_2.txt", "")]);
    assert.equal(f.offered[0].filename, "archive-midnightcord.zip");
    const result = unzipSync(f.offered[0].data);
    assert.deepEqual(Object.keys(result), ["Résumé.txt", "RE\u0301SUME\u0301_3.txt", "Résumé_2.txt"]);
    assert.deepEqual(Object.values(result).map(bytes => Buffer.from(bytes).toString()), ["a", "b", ""]);
});

test("restores Classic extension rules when filtering is requested", async () => {
    const f = setup({ preferences: { enabled: true, extensions: " PSD, .BLEND " } });
    assert.equal(f.settings.autoZipperExtensions, ".psd,.blend");
    await f.execute([file("Modele.PSD"), file("note.txt"), file("Scene.blend")], { options: { filtrer: true } });
    assert.deepEqual(Object.keys(unzipSync(f.offered[0].data)), ["Modele.PSD", "Scene.blend"]);
    await f.execute([file("note.txt")], { options: { filtrer: true } });
    assert.match(f.replies.at(-1), /Aucun fichier sélectionné/);
    await f.execute([file("note.txt")]);
    assert.deepEqual(Object.keys(unzipSync(f.offered[1].data)), ["note.txt"]);
    f.settings.autoZipperExtensions = "../txt";
    await f.execute([file("note.txt")], { options: { filtrer: true } });
    assert.match(f.replies.at(-1), /Renseigne les extensions/);
});

test("rejects unsafe archive names without saving, invalid scopes and native size overflow", async () => {
    const f = setup();
    for (const name of ["../secret.txt", "sub\\note.txt", "C:note.txt", "AUX.txt", "CONIN$.txt", "__proto__", ".", "nom\u202eltr.txt", "é".repeat(100)]) {
        await f.execute([file(name)]);
    }
    await f.execute([file("valid.txt")], { scope: { currentUserId: other } });
    await f.execute([file("large.bin", Buffer.alloc(maxSize + 1))]);
    assert.match(f.replies.at(-1), /dépassent 8 Mio/);
    await f.execute([file("noise.bin", randomBytes(maxSize))]);
    assert.match(f.replies.at(-1), /L’archive ZIP dépasse la limite de 8 Mio/);
    assert.deepEqual(f.offered, []);
});

test("account, navigation, disable and unload cancel compression before save; native cancel leaves no success", async () => {
    for (const action of ["account", "channel", "disable", "unload"]) {
        const f = setup();
        f.duringYield(() => {
            if (action === "account") { f.place.currentUserId = other; f.accountSwitch(other); }
            if (action === "channel") f.place.channelId = other;
            if (action === "disable") f.settings.autoZipperEnabled = false;
            if (action === "unload") f.unload();
        });
        await f.execute([file("data.blend", Buffer.alloc(300_000, 1))]);
        assert.deepEqual(f.offered, []);
        assert.deepEqual(f.replies, []);
        if (action === "unload") assert.equal(f.removed(), 1);
    }
    const blocked = setup({ platform: "linux" });
    assert.equal(blocked.module, undefined);
    assert.equal(blocked.command, undefined);
    const f = setup({ saveResult: "cancelled" });
    await f.execute([file("data.psd")]);
    assert.equal(f.offered.length, 1);
    assert.deepEqual(f.replies, []);
});

test("an invalidated native save dialog remains the only dialog until its promise settles", async () => {
    const f = setup();
    const started = Promise.withResolvers();
    const finish = Promise.withResolvers();
    f.duringSave(() => { started.resolve(); return finish.promise; });
    const first = f.execute([file("premier.psd")]);
    await started.promise;
    f.place.currentUserId = other;
    f.accountSwitch(other);
    await f.execute([file("deuxième.psd")]);
    assert.equal(f.offered.length, 1);
    assert.deepEqual(f.replies, ["Une archive est déjà en cours."]);

    finish.resolve("saved");
    await first;
    assert.equal(f.replies.length, 1, "the old account must not get a confirmation");
    f.duringSave(undefined);
    await f.execute([file("troisième.psd")]);
    assert.equal(f.offered.length, 2);
    assert.equal(f.offered.at(-1).filename, "troisième.zip");
    assert.match(f.replies.at(-1), /Archive ZIP enregistrée/);
});

test("the native settings and Backpack select, compress and save with no active channel or commands", async () => {
    const source = file("test.psd", Buffer.alloc(360_000, 42));
    const excluded = file("note.txt", "exclude");
    const copied = Buffer.from(source.data);
    const requests = [];
    const f = setup({
        native: true, withCommands: false, preferences: { enabled: true, extensions: "psd" },
        pick(options) {
            assert.equal(f.pages.at(-1).revoked, true);
            requests.push(options);
            return [source, excluded];
        }
    });
    f.place.channelId = null;
    assert.equal(f.command, undefined);
    assert.equal(f.module.buttons[0].onPress, f.launcher.onPress);
    f.duringSave(() => {
        assert.ok(source.data.every(byte => byte === 0));
        assert.ok(excluded.data.every(byte => byte === 0));
        return "saved";
    });
    f.launcher.onPress();
    const oldChoice = f.pages[0].sections.at(-1).buttons[0].onPress;
    f.press("Extensions configurées");
    assert.equal(f.pages[0].revoked, true);
    oldChoice();
    assert.deepEqual(requests, []);
    f.press("Choisir les fichiers…");
    await setImmediate();
    assert.deepEqual(requests, [{ maxBytes: maxSize, maxFiles: 3 }]);
    assert.equal(f.pages.length, 2, "selection and save do not reopen configuration");
    assert.equal(f.offered.length, 1);
    assert.equal(f.offered[0].filename, "test.zip");
    const zip = unzipSync(f.offered[0].data);
    assert.deepEqual(Object.keys(zip), ["test.psd"]);
    assert.deepEqual(Buffer.from(zip["test.psd"]), copied);
    assert.match(f.notices.at(-1), /Archive ZIP enregistrée/);
    assert.ok(f.savedBuffers[0].every(byte => byte === 0));
    assert.deepEqual(f.replies, []);
});

test("native selection rejects unsafe names, too many files and an aggregate budget before filtering", async () => {
    const long = file("a".repeat(126) + ".txt");
    const paths = file("../secret.psd");
    const good = file("file.psd");
    const extra = file("too-big.txt", Buffer.alloc(maxSize, 1));
    const four = ["A.psd", "B.psd", "C.psd", "D.psd"].map(name => file(name));
    const selections = [[paths], [good, extra], four, [long]];
    const f = setup({ native: true, preferences: { enabled: true, extensions: "psd" }, pick: () => selections.shift() });

    f.launcher.onPress();
    f.press("Choisir les fichiers…");
    await setImmediate();
    assert.match(f.notices.at(-1), /noms simples/);
    assert.ok(paths.data.every(byte => byte === 0));
    f.launcher.onPress();
    f.press("Extensions configurées");
    f.press("Choisir les fichiers…");
    await setImmediate();
    assert.match(f.notices.at(-1), /dépassent 8 Mio/);
    assert.ok(good.data.every(byte => byte === 0) && extra.data.every(byte => byte === 0));
    f.launcher.onPress();
    f.press("Choisir les fichiers…");
    await setImmediate();
    assert.match(f.notices.at(-1), /un à trois fichiers/);
    assert.ok(four.every(source => source.data.every(byte => byte === 0)));
    assert.deepEqual(f.offered, []);
    f.launcher.onPress();
    f.press("Choisir les fichiers…");
    await setImmediate();
    assert.equal(f.offered[0].filename, "archive-midnightcord.zip");
    assert.deepEqual(Object.keys(unzipSync(f.offered[0].data)), [long.filename]);
});

test("the native picker and save remain exclusive until their promises settle across account changes", async () => {
    const selection = Promise.withResolvers();
    const saved = Promise.withResolvers();
    const pendingSource = file("old.psd");
    const activeSource = file("new.psd");
    const borrowed = file("borrowed.psd");
    const original = Buffer.from(borrowed.data);
    let selected = 0;
    const f = setup({ native: true, pick: () => (++selected === 1 ? selection.promise : [activeSource]) });
    f.launcher.onPress();
    f.press("Choisir les fichiers…");
    f.place.currentUserId = other;
    f.accountSwitch(other);
    f.launcher.onPress();
    assert.match(f.notices.at(-1), /archive est déjà en cours/);
    await f.execute([borrowed]);
    assert.match(f.replies.at(-1), /archive est déjà en cours/);
    selection.resolve([pendingSource]);
    await setImmediate();
    assert.ok(pendingSource.data.every(byte => byte === 0));
    assert.deepEqual(f.offered, []);

    f.duringSave(() => saved.promise);
    f.launcher.onPress();
    f.press("Choisir les fichiers…");
    await setImmediate();
    assert.equal(f.offered.length, 1);
    assert.ok(activeSource.data.every(byte => byte === 0));
    f.place.currentUserId = account;
    f.accountSwitch(account);
    f.launcher.onPress();
    assert.match(f.notices.at(-1), /archive est déjà en cours/);
    saved.resolve("saved");
    await setImmediate();
    assert.equal(f.notices.some(text => text.includes("ZIP enregistrée")), false);
    f.duringSave(undefined);
    await f.execute([borrowed]);
    assert.equal(f.offered.length, 2);
    assert.deepEqual(borrowed.data, original);
});

test("changing the filter or unloading invalidates native pickers before a save can open", async () => {
    for (const action of ["extensions", "unload", "cancel"]) {
        const selection = Promise.withResolvers();
        const picked = file("memo.psd");
        const f = setup({ native: true, pick: () => selection.promise });
        f.launcher.onPress();
        f.press("Choisir les fichiers…");
        if (action === "extensions") f.changeExtensions("txt");
        if (action === "unload") f.unload();
        selection.resolve(action === "cancel" ? null : [picked]);
        await setImmediate();
        if (action !== "cancel") assert.ok(picked.data.every(byte => byte === 0));
        assert.deepEqual(f.offered, []);
        assert.deepEqual(f.notices, []);
    }
});
