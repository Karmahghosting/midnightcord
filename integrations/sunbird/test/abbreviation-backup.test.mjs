/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

import { build } from "esbuild";

const owner = "123456789012345678";
const other = "223456789012345678";
const channel = "323456789012345678";
const dataStoreKey = "abreviation_entries";
const before = [{ abbrev: "local", phrase: "Existing replacement" }];
const incoming = [{ abbrev: "rdv", phrase: "Appointment confirmed" }];
const flush = () => new Promise(resolve => setImmediate(resolve));
const source = entries => ({ dataStore: [[dataStoreKey, entries]] });

const { outputFiles } = await build({
    entryPoints: ["integrations/sunbird/desktop-suite-entry.mjs"],
    bundle: true, write: false, format: "iife", platform: "neutral", target: "es2020", mainFields: ["main"],
    define: { MIDNIGHTCORD_SUNBIRD_PREFERENCES: "{}", MIDNIGHTCORD_SUNBIRD_NATIVE_ENTROPY: "null" }
});

function fixture(entries = before, caseSensitive = false) {
    const values = { abbreviationEntries: JSON.stringify(entries), abbreviationCaseSensitive: caseSensitive };
    const sheets = [];
    const exports = [];
    const notices = [];
    let descriptor;
    let active = owner;
    let payload;
    let transform;
    const phoenix = {
        platform: "windows",
        discord: { foregroundUser: () => active },
        messages: { onSend(handler) { transform = handler; return () => {}; } },
        settings: { define(schema) {
            descriptor = schema;
            const slots = {};
            for (const [key, spec] of Object.entries(schema)) {
                if (spec.type === "button" || spec.type === "notice") continue;
                if (!Object.hasOwn(values, key)) values[key] = spec.default;
                const writable = spec.type === "switch" || spec.type === "select" || (spec.type === "text" && spec.writable === true);
                Object.defineProperty(slots, key, {
                    enumerable: true, get: () => values[key],
                    ...(writable && { set(value) { values[key] = value; } })
                });
            }
            return slots;
        } },
        onAccountSwitch() {},
        onUnload() {},
        ui: {
            addComposerButton() { return () => {}; },
            addMessageAction() { return () => {}; },
            openPage() { return { close() {} }; },
            openRevocablePage() { return { revoke() {} }; },
            supportsRevocablePageInput: true,
            supportsRevocablePageOnClose: true,
            currentPlace() { return { currentUserId: active, channelId: channel }; },
            async chooseLocalFile() { return new TextEncoder().encode(JSON.stringify(payload)); },
            async chooseLocalFiles() {
                return [{ filename: "settings.json", data: new TextEncoder().encode(JSON.stringify(payload)) }];
            },
            async offerFileDownload({ filename, data }) {
                exports.push({ filename, backup: JSON.parse(new TextDecoder().decode(data)) });
                return "saved";
            },
            showSheet(options) {
                const { promise, resolve } = Promise.withResolvers();
                sheets.push({ ...options, resolve });
                return promise;
            },
            toast(message) { notices.push(message); },
            copy() { assert.fail("This is an offline file workflow"); }
        }
    };
    runInNewContext(outputFiles[0].text, { phoenix, Uint8Array });
    return {
        descriptor, values, sheets, exports, notices,
        entries: () => JSON.parse(values.abbreviationEntries),
        outgoing: text => transform(text, { currentUserId: active, channelId: channel }) ?? text,
        switchAccount() { active = other; },
        async importFile(data, migrate = false) {
            payload = data;
            descriptor[migrate ? "midnightcordVencordMigration" : "midnightcordImportExport"].onPress();
            await flush();
        },
        async confirm(choice = 0) { sheets.at(-1).resolve(choice); await flush(); },
        async save() { descriptor.midnightcordSaveExport.onPress(); await flush(); }
    };
}

test("round-trips Classic DataStore abbreviations through the native bundle and uses them in outgoing text", async () => {
    const f = fixture();
    assert.equal(f.descriptor.abbreviationEntries.writable, true);
    assert.equal(f.values.abbreviationEnabled, false);
    await f.importFile({
        settings: { plugins: { Abbreviation: { enabled: true, matchMode: "exact" } } },
        dataStore: [
            ["other-classic-data", { opaque: "Unrelated fixture" }],
            [dataStoreKey, [{ abbrev: " rdv ", phrase: " Appointment confirmed " }]]
        ]
    });
    assert.deepEqual(f.entries(), before);
    assert.match(f.sheets.at(-1).text, /Liste des abr\u00e9viations \u00b7 1 \u2192 1/u);
    assert.doesNotMatch(f.sheets.at(-1).text, /Appointment confirmed|Existing replacement|other-classic-data/i);
    await f.confirm();
    assert.deepEqual(f.entries(), incoming);
    assert.equal(f.outgoing("rdv"), "Appointment confirmed");
    await f.save();
    const [saved] = f.exports;
    assert.deepEqual(saved.backup.dataStore, [[dataStoreKey, incoming]]);
    assert.equal(saved.backup.settings.plugins.Abbreviation.enabled, true);

    const restored = fixture([]);
    await restored.importFile(saved.backup);
    await restored.confirm();
    assert.deepEqual(restored.entries(), incoming);
    assert.equal(restored.outgoing("rdv"), "Appointment confirmed");
});

test("keeps local abbreviations when the source is missing, malformed, oversized or secret-like", async t => {
    for (const [label, dataStore] of [
        ["missing", [["another-key", incoming]]],
        ["nonarray", [[dataStoreKey, "[]"]]],
        ["duplicate keys", [[dataStoreKey, incoming], [dataStoreKey, []]]],
        ["duplicate shortcuts", [[dataStoreKey, [incoming[0], { ...incoming[0] }]]]],
        ["malformed row", [[dataStoreKey, [{ ...incoming[0], extra: true }]]]],
        ["too many entries", [[dataStoreKey, Array.from({ length: 65 }, (_, i) => ({ abbrev: "rdv" + i, phrase: "Word" }))]]],
        ["secret-like phrase", [[dataStoreKey, [{ abbrev: "rdv", phrase: "mcdb1." + "a".repeat(32) + "." + "b".repeat(64) }]]]]
    ]) await t.test(label, async () => {
        const f = fixture();
        await f.importFile({ settings: { plugins: { Abbreviation: { enabled: true } } }, dataStore });
        assert.deepEqual(f.entries(), before);
        const preview = f.sheets.at(-1).text;
        if (label !== "missing") assert.match(preview, /sauvegarde invalide/u);
        assert.doesNotMatch(preview, /Appointment confirmed|Existing replacement|mcdb1\./i);
        await f.confirm();
        assert.equal(f.values.abbreviationEnabled, true);
        assert.deepEqual(f.entries(), before);
    });
});

test("verifies shortcuts against the case sensitivity that will apply after restoration", async () => {
    const distinct = [incoming[0], { abbrev: "RDV", phrase: "Appointment postponed" }];
    const f = fixture();
    await f.importFile(source(distinct));
    assert.deepEqual(f.sheets, []);
    assert.match(f.notices.at(-1), /sauvegarde invalide/u);
    assert.deepEqual(f.entries(), before);

    const toggledOff = fixture(before, true);
    await toggledOff.importFile({
        settings: { plugins: { Abbreviation: { caseSensitive: false } } },
        ...source(distinct)
    });
    assert.match(toggledOff.sheets[0].text, /sauvegarde invalide/u);
    await toggledOff.confirm();
    assert.equal(toggledOff.values.abbreviationCaseSensitive, false);
    assert.deepEqual(toggledOff.entries(), before);

    await f.importFile({
        settings: { plugins: { Abbreviation: { caseSensitive: true, enabled: true } } },
        ...source(distinct)
    });
    await f.confirm();
    assert.equal(f.values.abbreviationCaseSensitive, true);
    assert.equal(f.outgoing("rdv"), "Appointment confirmed");
    assert.equal(f.outgoing("RDV"), "Appointment postponed");
    await f.save();
    assert.equal(f.exports[0].backup.settings.plugins.Abbreviation.caseSensitive, true);
    assert.deepEqual(f.exports[0].backup.dataStore, [[dataStoreKey, distinct]]);
});

test("leaves abbreviations alone after cancellation, account change or edits during confirmation", async t => {
    for (const change of ["cancel", "account", "entry", "case"]) await t.test(change, async () => {
        const f = fixture();
        await f.importFile(source(incoming));
        assert.deepEqual(f.entries(), before);
        if (change === "account") f.switchAccount();
        const edited = [{ abbrev: "new", phrase: "Concurrent local edit" }];
        if (change === "entry") f.values.abbreviationEntries = JSON.stringify(edited);
        if (change === "case") f.values.abbreviationCaseSensitive = true;
        await f.confirm(change === "cancel" ? 1 : 0);
        assert.deepEqual(f.entries(), change === "entry" ? edited : before);
    });
});

test("allows a confirmed explicit empty Classic DataStore list without touching other data", async () => {
    const f = fixture();
    await f.importFile(source([]));
    assert.deepEqual(f.entries(), before);
    assert.match(f.sheets.at(-1).text, /1 \u2192 0/u);
    await f.confirm();
    assert.deepEqual(f.entries(), []);
    await f.save();
    assert.deepEqual(f.exports[0].backup.dataStore, [[dataStoreKey, []]]);
});

test("preserves abbreviations in the local recovery copy before Vencord settings migration", async () => {
    const f = fixture();
    await f.importFile({ settings: { plugins: { Abbreviation: { enabled: true } } }, ...source(incoming) }, true);
    assert.match(f.sheets[0].title, /Migration Vencord/u);
    await f.confirm();
    assert.deepEqual(f.entries(), before);
    assert.match(f.sheets[1].text, /copie locale de r\u00e9cup\u00e9ration/u);
    await f.confirm();
    assert.equal(f.exports[0].filename, "midnightcord-avant-migration-vencord.json");
    assert.deepEqual(f.exports[0].backup.dataStore, [[dataStoreKey, before]]);
    assert.deepEqual(f.entries(), incoming);
});
