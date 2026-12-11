/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import test from "node:test";

import { createAnonymisedFilename, registerAnonymiseFileNames } from "../anonymise-file-names.mts";

const account = "123456789012345678";
const otherAccount = "223456789012345678";
const channelId = "323456789012345678";
const original = "matte-dossier-personnel.tar.gz";
const options = {
    method: "random", randomisedLength: 7, consistent: "copie", dateFormat: "YYYY-MM-DD_HH-mm-ss-SSS", spoilerMessages: false
};

function fixture(save = async () => "saved", defaults = {}) {
    let schema;
    let command;
    let switchAccount;
    let unload;
    const settings = {};
    const place = { currentUserId: account, channelId };
    const replies = [];
    const dialogs = [];
    const host = {
        platform: "windows",
        settings: {
            define(next) {
                schema = next;
                for (const [key, spec] of Object.entries(next)) settings[key] = spec.default;
                return settings;
            }
        },
        commands: { register(next) { command = next; } },
        ui: {
            currentPlace: () => ({ ...place }),
            offerFileDownload(file) { dialogs.push(file); return save(file); }
        },
        onAccountSwitch(listener) { switchAccount = listener; },
        onUnload(listener) { unload = listener; }
    };
    const module = registerAnonymiseFileNames(host, defaults);
    return {
        module, schema, command, settings, place, replies, dialogs, switchAccount, unload,
        set(key, value) { settings[key] = value; schema[key].onChange?.(value); },
        run(file, currentUserId = null) {
            return command.execute("", { currentUserId, channelId, options: { fichier: file }, reply: value => replies.push(value) });
        }
    };
}

test("preserves extensions and generates all four Classic naming styles", () => {
    const now = new Date(2026, 11, 11, 15, 33, 27, 42);
    assert.equal(createAnonymisedFilename(original, options, now, () => 0.99999), "zzzzzzz.tar.gz");
    assert.equal(createAnonymisedFilename("SPOILER_confidentiel.TAR.GZ", { ...options, method: "consistent" }), "SPOILER_copie.TAR.GZ");
    assert.equal(createAnonymisedFilename("confidentiel.txt", { ...options, method: "timestamp", spoilerMessages: true }, now), `SPOILER_${now.getTime()}.txt`);
    assert.equal(createAnonymisedFilename("confidentiel.jpeg", { ...options, method: "date" }, now), "2026-12-11_15-33-27-042.jpeg");
    assert.equal(createAnonymisedFilename(".env", { ...options, method: "consistent" }), "copie");
    assert.equal(createAnonymisedFilename("confidentiel", { ...options, method: "consistent" }), "copie");
});

test("blocks unsafe names, formats, and Windows reserved paths", () => {
    for (const consistent of ["../escape", "foo\\bar", "NUL", "PRN.other", "LPT²", "nom.", "nom ", "x\u202Ey", "x\n"]) {
        assert.equal(createAnonymisedFilename(original, { ...options, method: "consistent", consistent }), undefined);
    }
    for (const filename of ["C:\\Users\\a.png", "foo/bar.png", "file.png\n", "foo.longextension", "file.", "a.pn g"]) {
        assert.equal(createAnonymisedFilename(filename, options), undefined);
    }
    assert.equal(createAnonymisedFilename(original, { ...options, method: "date", dateFormat: "DD/MM/YYYY" }), undefined);
    assert.equal(createAnonymisedFilename(original, { ...options, method: "timestamp" }, new Date(NaN)), undefined);
    assert.equal(createAnonymisedFilename(original, { ...options, randomisedLength: 1.5 }), undefined);
});

test("registers the command only with the native Windows file selector and lifecycle", () => {
    const unexpected = () => assert.fail("An unavailable host must never register settings or commands");
    const host = {
        platform: "windows", settings: { define: unexpected }, commands: { register: unexpected },
        ui: { currentPlace: unexpected, offerFileDownload: unexpected }, onUnload: unexpected, onAccountSwitch: unexpected
    };
    assert.equal(registerAnonymiseFileNames({ ...host, platform: "linux" }), undefined);
    assert.equal(registerAnonymiseFileNames({ ...host, ui: { currentPlace: unexpected } }), undefined);
    assert.equal(registerAnonymiseFileNames({ ...host, onAccountSwitch: undefined }), undefined);
});

test("saves only the explicitly selected local bytes under the anonymous name", async () => {
    const data = Uint8Array.of(7, 9, 0, 120);
    const f = fixture(undefined, { method: 1, consistent: "pièce jointe", spoilerMessages: true });
    assert.equal(f.command.name, "midnightcord-anonymiser-fichier");
    assert.equal(f.command.options[0].type, "attachment");
    assert.equal(f.settings.anonymiseFileNamesEnabled, false);
    assert.equal(f.settings.anonymiseFileNamesMethod, "1");
    assert.deepEqual(f.schema.anonymiseFileNamesMethod.options.map(({ value }) => value), ["0", "1", "2", "3"]);
    await f.run({ filename: original, data });
    assert.match(f.replies.at(-1), /Active l’anonymisation/u);
    assert.deepEqual(f.dialogs, []);

    f.set("anonymiseFileNamesEnabled", true);
    await f.run({ filename: original, data }, otherAccount);
    assert.deepEqual(f.dialogs, []);
    await f.run({ filename: original, data });
    assert.deepEqual(f.dialogs, [{ filename: "SPOILER_pièce jointe.tar.gz", data }]);
    assert.deepEqual(data, Uint8Array.of(7, 9, 0, 120));
    assert.doesNotMatch(JSON.stringify(f.replies), /dossier-personnel|matte/u);
});

test("handles unsupported input and an existing destination without trying another save", async () => {
    const f = fixture(async () => "exists", { enabled: true, method: 1 });
    await f.run({ filename: original, data: new Uint8Array(8 * 1024 * 1024 + 1) });
    assert.deepEqual(f.dialogs, []);
    await f.run({ filename: "foo/segment.tar", data: Uint8Array.of(1) });
    assert.deepEqual(f.dialogs, []);
    await f.run({ filename: original, data: Uint8Array.of(1) });
    assert.equal(f.dialogs.length, 1);
    assert.match(f.replies.at(-1), /existe déjà/u);
});

test("uses the ordinal from live settings and rejects malformed ordinal aliases", async () => {
    const f = fixture(undefined, { enabled: true, method: 3, dateFormat: "capture-YYYY" });
    const file = { filename: original, data: Uint8Array.of(7) };
    assert.equal(f.settings.anonymiseFileNamesMethod, "3");
    await f.run(file);
    assert.match(f.dialogs[0].filename, /^capture-\d{4}\.tar\.gz$/u);
    f.set("anonymiseFileNamesMethod", "00");
    await f.run(file);
    assert.equal(f.dialogs.length, 1);
    f.set("anonymiseFileNamesMethod", "0");
    await f.run(file);
    assert.match(f.dialogs[1].filename, /^[0123456789bdfhjkmnpqrstvwxz]{7}\.tar\.gz$/u);
});

test("keeps one native dialog in flight and ignores a stale or cancelled completion", async () => {
    for (const scenario of ["account switch", "disabled", "unloaded", "cancelled"]) {
        const deferred = Promise.withResolvers();
        const f = fixture(() => deferred.promise, { enabled: true });
        const file = { filename: original, data: Uint8Array.of(7) };
        const pending = f.run(file);
        await f.run(file);
        assert.deepEqual(f.replies, ["Une copie est déjà en cours."]);
        if (scenario === "account switch") {
            f.place.currentUserId = otherAccount;
            f.switchAccount(otherAccount);
        }
        if (scenario === "disabled") f.set("anonymiseFileNamesEnabled", false);
        if (scenario === "unloaded") f.unload();
        deferred.resolve(scenario === "cancelled" ? "cancelled" : "saved");
        await pending;
        assert.equal(f.dialogs.length, 1);
        assert.deepEqual(f.replies, ["Une copie est déjà en cours."]);
    }
});
