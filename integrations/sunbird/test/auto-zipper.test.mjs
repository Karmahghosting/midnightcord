/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";

import { unzipSync } from "fflate";

import { registerAutoZipper } from "../auto-zipper.mts";

const account = "123456789012345679";
const channel = "223456789012345679";
const other = "323456789012345679";
const maxSize = 8 * 1024 * 1024;
const file = (filename, data = "données") => ({ filename, data: Buffer.from(data), contentType: "application/octet-stream" });

function setup({ preferences = { enabled: true }, platform = "windows", saveResult = "saved" } = {}) {
    const place = { currentUserId: account, channelId: channel };
    const settings = {};
    let accountSwitch, unload, command, onSleep, onOffer, removed = 0;
    const replies = [], offered = [], pauses = [];
    const module = registerAutoZipper({
        platform,
        settings: { define(schema) {
            settings.autoZipperEnabled = schema.autoZipperEnabled.default;
            settings.autoZipperExtensions = schema.autoZipperExtensions.default;
            return settings;
        } },
        commands: { register(spec) { command = spec; return () => { removed++; }; } },
        async sleep(delay) { pauses.push(delay); await onSleep?.(); },
        onAccountSwitch(listener) { accountSwitch = listener; },
        onUnload(listener) { unload = listener; },
        ui: {
            currentPlace() { return { ...place }; },
            async offerFileDownload({ filename, data }) {
                offered.push({ filename, data: new Uint8Array(data) });
                return onOffer ? await onOffer() : saveResult;
            }
        }
    }, preferences);

    return {
        module, offered, pauses, replies, place, settings, command, accountSwitch, unload, removed: () => removed,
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
