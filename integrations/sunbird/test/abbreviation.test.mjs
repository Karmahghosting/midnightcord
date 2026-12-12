/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerAbbreviation } from "../abbreviation.mts";
import { startMidnightcord } from "../index.mjs";

function fixture(enabled) {
    const values = {};
    const adapter = registerAbbreviation({
        settings: { define(schema) {
            for (const [key, spec] of Object.entries(schema)) values[key] = spec.default;
            return values;
        } }
    }, { enabled });
    const rules = (...rows) => { values.abbreviationEntries = JSON.stringify(rows); };
    return { ...adapter, values, rules };
}

test("expands only complete words by default and preserves whitespace", () => {
    const f = fixture();
    f.rules({ abbrev: "rdv", phrase: "rendez-vous" });
    assert.equal(f.transform("RDV"), "RDV");
    f.values.abbreviationEnabled = true;
    assert.equal(f.transform("RDV \t rdv.\nrdv"), "rendez-vous \t rdv.\nrendez-vous");
    assert.equal(f.transform("rdv https://test.example/rdv <@123456789012345678>"), "rendez-vous https://test.example/rdv <@123456789012345678>");
});

test("whole-message mode and case-sensitive rules follow the live settings", () => {
    const f = fixture(true);
    f.rules({ abbrev: "éq", phrase: "équipe" }, { abbrev: "ÉQ", phrase: "bilan" });
    f.values.abbreviationMatchMode = "exact";
    assert.equal(f.transform("  E\u0301Q "), "équipe");
    f.values.abbreviationCaseSensitive = true;
    assert.equal(f.transform("ÉQ"), "bilan");
    assert.equal(f.transform("éQ"), "éQ");
    assert.equal(f.transform("hello éq"), "hello éq");
    f.values.abbreviationMatchMode = "word";
    assert.equal(f.transform("hello éq"), "hello équipe");
});

test("leaves code, invalid settings and oversized expansions intact", () => {
    const f = fixture(true);
    f.rules({ abbrev: "rdv", phrase: "rendez-vous" }, { abbrev: "https://test.example", phrase: "unsafe" });
    const tick = String.fromCharCode(96);
    const code = tick + "rdv" + tick;
    const block = tick.repeat(3) + "\nrdv\n" + tick.repeat(3);
    assert.equal(f.transform(code + " rdv\n" + block), code + " rendez-vous\n" + block);
    assert.equal(f.transform("https://test.example"), "https://test.example");
    f.values.abbreviationEntries = "oops";
    assert.equal(f.transform("rdv"), "rdv");
    f.rules({ abbrev: "rdv", phrase: "x".repeat(512) });
    const original = "rdv ".repeat(5);
    assert.equal(f.transform(original), original);
});

const scope = { currentUserId: "123456789012345678", channelId: "123456789012345679" };
const otherId = "123456789012345680";
const testSecret = `ghp_${"Ab3C4d5E".repeat(5)}`;

function editorFixture({ writable = true, acceptsWrites = true, nativePages = true, nativeInput = false, commands = true } = {}) {
    let place = scope;
    let command;
    let onSwitch;
    let onUnload;
    let removed = false;
    let raw = "[]";
    let definitions;
    const values = {};
    const writes = [];
    const replies = [];
    const toasts = [];
    const pages = [];
    const host = {
        settings: { define(schema) {
            definitions = schema;
            const { abbreviationEntries, ...rest } = schema;
            raw = abbreviationEntries.default;
            for (const [key, spec] of Object.entries(rest)) values[key] = spec.default;
            Object.defineProperty(values, "abbreviationEntries", {
                get() { return raw; },
                ...(writable && { set(next) { writes.push(next); if (acceptsWrites) raw = next; } })
            });
            return values;
        } },
        ui: {
            currentPlace: () => place,
            toast(text) { toasts.push(text); },
            ...(nativeInput && { supportsRevocablePageInput: true }),
            ...(nativePages && { openRevocablePage(spec) {
                const page = { spec, revoked: false, revoke() { this.revoked = true; } };
                pages.push(page);
                return page;
            } })
        },
        ...(commands && { commands: { register(spec) { command = spec; return () => { removed = true; }; } } }),
        onAccountSwitch(listener) { onSwitch = listener; },
        onUnload(listener) { onUnload = listener; }
    };
    const tool = registerAbbreviation(host, { enabled: true });
    return {
        ...tool, values, writes, replies, toasts, pages,
        get command() { return command; },
        get raw() { return raw; },
        get removed() { return removed; },
        rawRules(text, notify = true) { raw = text; if (notify) definitions.abbreviationEntries.onChange(); },
        openSettings() { definitions.abbreviationOpen.onPress(); },
        change(key, value) { values[key] = value; definitions[key].onChange(); },
        switchTo(next) { place = next; onSwitch(); },
        unload() { onUnload(); },
        run(action, options = {}, context = {}) {
            const result = command.execute("", { ...place, subcommand: [action], options,
                reply(text) { replies.push(text); }, ...context });
            assert.equal(result, undefined, "native commands never return content to Discord");
        }
    };
}

test("the full suite forwards the native abbreviation setter when the runtime exposes it", () => {
    for (const writable of [true, false]) {
        const commands = new Map();
        const cleanup = [];
        const replies = [];
        let preSend;
        let entries = "[]";
        startMidnightcord({
            settings: { define(schema) {
                const settings = Object.fromEntries(Object.entries(schema).map(([key, spec]) => [key, spec.default]));
                delete settings.abbreviationEntries;
                Object.defineProperty(settings, "abbreviationEntries", {
                    get: () => entries,
                    ...(writable && { set(next) { entries = next; } })
                });
                return settings;
            } },
            messages: { onSend(handler) { preSend = handler; } },
            commands: {
                register(command) { commands.set(command.name, command); return () => commands.delete(command.name); }
            },
            ui: {
                currentPlace: () => scope,
                openRevocablePage() { return { revoke() {} }; },
                addComposerButton() {}, addMessageAction() {}, openPage() {}, copy() {},
                async showSheet() { return -1; }
            },
            onAccountSwitch() {},
            onUnload(handler) { cleanup.push(handler); }
        }, { Abbreviation: { enabled: true } });

        commands.get("midnightcord-abreviations").execute("", {
            ...scope, subcommand: ["ajouter"], options: { raccourci: "RDV", phrase: "rendez-vous" },
            reply(value) { replies.push(value); }
        });
        if (writable) {
            assert.deepEqual(JSON.parse(entries), [{ abbrev: "rdv", phrase: "rendez-vous" }]);
            assert.equal(preSend("rdv", scope), "rendez-vous");
            assert.match(replies.at(-1), /ajoutée/);
        } else {
            assert.equal(entries, "[]");
            assert.equal(preSend("rdv", scope), undefined);
            assert.match(replies.at(-1), /ne permet pas/);
        }
        cleanup.forEach(handler => handler());
    }
});

test("the native abbreviation editor edits one list without discarding legacy rows", () => {
    const f = editorFixture();
    const legacy = { abbrev: "RDV", phrase: "Rendez-vous Classic", future: { untouched: true } };
    const malformed = { abbrev: "https://example.invalid/a", phrase: "unsupported" };
    f.rawRules(JSON.stringify([legacy, malformed]));
    assert.equal(f.command.name, "midnightcord-abreviations");
    assert.equal(f.transform("rdv"), "Rendez-vous Classic");
    f.run("ajouter", { raccourci: "rdv", phrase: "double" });
    assert.equal(f.writes.length, 0);
    assert.match(f.replies.at(-1), /déjà enregistré/);
    f.run("ajouter", { raccourci: " ÉQ ", phrase: " parler à l’équipe " });
    assert.deepEqual(JSON.parse(f.raw), [legacy, malformed, { abbrev: "éq", phrase: "parler à l’équipe" }]);
    assert.equal(f.transform("E\u0301Q rdv"), "parler à l’équipe Rendez-vous Classic");
    f.run("supprimer", { raccourci: "RDV" });
    assert.deepEqual(JSON.parse(f.raw), [malformed, { abbrev: "éq", phrase: "parler à l’équipe" }]);
    assert.equal(f.transform("rdv éq"), "rdv parler à l’équipe");
});

test("the editor respects exact case matching and preserves invalid legacy JSON until corrected", () => {
    const f = editorFixture();
    f.change("abbreviationCaseSensitive", true);
    const legacy = { abbrev: "RDV", phrase: "Majuscules" };
    f.rawRules(JSON.stringify([legacy]));
    f.run("ajouter", { raccourci: "RDV", phrase: "Minuscules" });
    assert.deepEqual(JSON.parse(f.raw), [legacy, { abbrev: "rdv", phrase: "Minuscules" }]);
    assert.equal(f.transform("rdv RDV"), "Minuscules Majuscules");
    f.run("supprimer", { raccourci: "RDV" });
    assert.equal(f.transform("rdv RDV"), "Minuscules RDV");

    f.rawRules("broken configuration");
    const prior = f.writes.length;
    f.run("ajouter", { raccourci: "test", phrase: "replacement" });
    assert.equal(f.raw, "broken configuration");
    assert.equal(f.writes.length, prior);
    assert.match(f.replies.at(-1), /liste JSON/);
});

test("the revocable list masks stored credentials, paginates locally and rejects stale buttons", () => {
    const f = editorFixture();
    f.rawRules(JSON.stringify([...Array.from({ length: 10 }, (_, index) => ({ abbrev: `item${index}`, phrase: `Phrase ${index}` })),
        { abbrev: "secret", phrase: testSecret }]));
    f.module.buttons[0].onPress();
    const first = f.pages[0];
    assert.equal(first.spec.sections.filter(section => section.type === "text").length, 8);
    const next = first.spec.sections.at(-1).buttons[0];
    next.onPress();
    assert.equal(first.revoked, true);
    const second = f.pages[1];
    assert.deepEqual(second.spec.sections[2], { type: "text", title: "secret", text: "[valeur sensible masquée]" });
    assert.equal(JSON.stringify(f.pages).includes(testSecret), false);
    const previous = second.spec.sections.at(-1).buttons[0];
    f.switchTo({ ...scope, currentUserId: otherId });
    assert.equal(second.revoked, true);
    previous.onPress();
    assert.equal(f.pages.length, 2);
    f.run("liste");
    f.unload();
    assert.equal(f.pages[2].revoked, true);
    assert.equal(f.removed, true);
});

test("abbreviation writes need a supported setter, verified account and channel, and validated input", () => {
    const older = editorFixture({ nativePages: false });
    assert.equal(older.command, undefined);
    assert.equal(older.module.buttons, undefined);
    const readOnly = editorFixture({ writable: false });
    readOnly.run("ajouter", { raccourci: "ok", phrase: "très bien" });
    assert.match(readOnly.replies.at(-1), /ne permet pas de modifier/);
    const rejected = editorFixture({ acceptsWrites: false });
    rejected.run("ajouter", { raccourci: "ok", phrase: "très bien" });
    assert.match(rejected.replies.at(-1), /Impossible d’enregistrer/);
    assert.equal(rejected.raw, "[]");

    const f = editorFixture();
    f.run("ajouter", { raccourci: "ok", phrase: "très bien" }, { currentUserId: otherId });
    f.run("ajouter", { raccourci: "ok", phrase: "très bien" }, { channelId: otherId });
    f.run("ajouter", { raccourci: "bad shortcut", phrase: "très bien" });
    f.run("ajouter", { raccourci: "ok", phrase: testSecret });
    assert.equal(f.writes.length, 0);
    assert.equal(JSON.stringify(f.replies).includes(testSecret), false);

    f.rawRules(JSON.stringify(Array.from({ length: 64 }, (_, index) => ({ abbrev: `ok${index}`, phrase: "très bien" }))));
    f.run("ajouter", { raccourci: "ok64", phrase: "très bien" });
    assert.match(f.replies.at(-1), /déjà 64/);
    assert.equal(f.writes.length, 0);
});


function currentInput(f) {
    return f.pages.at(-1)?.spec.sections.find(section => section.type === "input");
}

function currentButton(f, label) {
    return f.pages.at(-1)?.spec.sections.flatMap(section => section.buttons ?? []).find(button => button.label === label);
}

test("manages Classic shortcuts from native settings and Backpack without a command or active conversation", () => {
    const f = editorFixture({ nativeInput: true, commands: false });
    f.switchTo({ ...scope, channelId: null });
    const retained = { abbrev: "prévu", phrase: "C’est prévu", untouched: true };
    f.rawRules(JSON.stringify([retained]));
    assert.equal(f.command, undefined);

    f.openSettings();
    assert.equal(currentInput(f).label, "Ajouter une abréviation");
    const previous = f.pages.at(-1);
    currentInput(f).onSubmit(" ÉQ ");
    assert.equal(previous.revoked, true);
    assert.equal(currentInput(f).label, "Texte de remplacement");
    currentInput(f).onSubmit(" Toute l’équipe ");
    assert.deepEqual(JSON.parse(f.raw), [retained, { abbrev: "éq", phrase: "Toute l’équipe" }]);
    assert.equal(f.transform("éq"), "Toute l’équipe");

    f.module.buttons[0].onPress();
    currentButton(f, "Supprimer « éq »").onPress();
    currentButton(f, "Annuler").onPress();
    assert.equal(f.writes.length, 1);
    currentButton(f, "Supprimer « éq »").onPress();
    currentButton(f, "Supprimer").onPress();
    assert.deepEqual(JSON.parse(f.raw), [retained]);
    assert.equal(f.transform("éq"), "éq");
    assert.deepEqual(f.toasts, ["Abréviation ajoutée.", "Abréviation supprimée."]);
});

test("validates native abbreviation edits and discards stale account or settings callbacks", () => {
    const f = editorFixture({ nativeInput: true });
    f.rawRules(JSON.stringify([{ abbrev: "rdv", phrase: "rendez-vous" }]));
    f.openSettings();
    currentInput(f).onSubmit("bad shortcut");
    assert.match(f.toasts.at(-1), /1 à 32/);
    currentInput(f).onSubmit("RDV");
    assert.match(f.toasts.at(-1), /déjà enregistré/);
    currentInput(f).onSubmit("ok");
    currentInput(f).onSubmit(testSecret);
    assert.match(f.toasts.at(-1), /sans identifiant secret/);
    const stale = currentInput(f);
    f.switchTo({ ...scope, currentUserId: otherId });
    stale.onSubmit("Not for this account");

    f.openSettings();
    currentButton(f, "Supprimer « rdv »").onPress();
    const remove = currentButton(f, "Supprimer");
    const replacement = JSON.stringify([{ abbrev: "rdv", phrase: "version modifiée" }]);
    f.rawRules(replacement, false);
    remove.onPress();
    assert.equal(f.raw, replacement);
    assert.deepEqual(f.writes, []);
    assert.ok(!JSON.stringify({ pages: f.pages, toasts: f.toasts }).includes(testSecret));
});

test("native settings lists existing abbreviations on read-only or older hosts", () => {
    for (const options of [{ nativeInput: true, writable: false }, { nativeInput: false }]) {
        const f = editorFixture(options);
        f.rawRules(JSON.stringify([{ abbrev: "rdv", phrase: "rendez-vous" }]));
        f.openSettings();
        assert.equal(currentInput(f), undefined);
        assert.equal(currentButton(f, "Supprimer « rdv »"), undefined);
        assert.ok(f.pages.at(-1).spec.sections.some(section => section.text === "rendez-vous"));
        f.unload();
    }
});
