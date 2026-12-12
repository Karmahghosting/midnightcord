/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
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

const channel = "456789012345678901";
const secondChannel = "567890123456789012";
const guild = "678901234567890123";
const prefix = "midnightcord.contacts.v1:";

function nativeFixture(t, { enabled = true, stored = new Map(), pending, dbOwner = firstAccount, rawIdentity, cache = true } = {}) {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE users(k TEXT PRIMARY KEY, v BLOB);");
    db.prepare("INSERT INTO meta VALUES ('me', ?)").run(Buffer.from(JSON.stringify({ id: dbOwner })));
    if (rawIdentity !== false) db.prepare("INSERT INTO users VALUES (?, ?)").run(
        contact.padStart(20, "0"), Buffer.from(JSON.stringify(rawIdentity ?? {
            id: contact, username: "melodie", global_name: "Mélodie", unrelated: "HORS PROJECTION"
        }))
    );
    let place = { currentUserId: firstAccount, channelId: channel, guildId: guild };
    const settings = { saveThemEnabled: enabled };
    const toasts = [];
    const copied = [];
    const queries = [];
    const pages = [];
    let menu, definitions, command, switchAccount, unload;
    let unregistered = false;
    const adapter = registerSaveThem({
        settings: { define(schema) { definitions = schema; return settings; } },
        storage: {
            get: key => stored.get(key),
            set(key, records) { stored.set(key, records); }
        },
        ...(cache && { stores: {
            async sql(query, ...args) {
                queries.push(args);
                if (pending) await pending.promise;
                return db.prepare(query).all(...args);
            }
        } }),
        commands: { register(registered) { command = registered; } },
        ui: {
            currentPlace: () => place,
            supportsRevocablePageInput: true,
            supportsRevocablePageOnClose: true,
            addMenuAction(options) {
                menu = options;
                return () => { unregistered = true; };
            },
            addProfileTab() { assert.fail("An extra fallback message action should not be installed."); },
            openRevocablePage(options) {
                const page = { ...options, revoked: false, revoke() { this.revoked = true; } };
                pages.push(page);
                return page;
            },
            copy: text => copied.push(text),
            toast: text => toasts.push(text)
        },
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { unload = handler; }
    }, { enabled });
    adapter.refresh();
    t.after(() => { unload(); db.close(); });
    return {
        adapter, command, definitions, menu, stored, toasts, copied, queries, pages, unload,
        get page() { return pages.at(-1); },
        get unregistered() { return unregistered; },
        updateIdentity(identity) {
            db.prepare("UPDATE users SET v = ? WHERE k = ?").run(Buffer.from(JSON.stringify(identity)), contact.padStart(20, "0"));
        },
        updatePlace(patch) { place = { ...place, ...patch }; },
        switchTo(currentUserId) { place = { ...place, currentUserId }; switchAccount(currentUserId); },
        toggle(value) { settings.saveThemEnabled = value; definitions.saveThemEnabled.onChange(); }
    };
}

const target = { target: "user", id: contact, userId: contact, currentUserId: null };
const input = page => page?.sections.find(section => section.type === "input");
const buttons = page => page?.sections.flatMap(section => section.buttons ?? []);

async function settle() {
    for (let i = 0; i < 10; i++) await Promise.resolve();
}

async function selectContact(view) {
    assert.equal(view.menu.visible(target), true);
    view.menu.onPress(target);
    await settle();
}

test("native user menu saves the cache-verified name and note after explicit input", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-02T18:35:10Z") });
    const view = nativeFixture(t);
    assert.equal(view.menu.target, "user");
    assert.equal(view.menu.label, "Sauvegarder ce contact");
    assert.equal(view.menu.visible(target), true);
    assert.deepEqual(view.queries, []);
    assert.deepEqual(view.pages, []);
    await selectContact(view);
    assert.deepEqual(view.queries, [[firstAccount, contact.padStart(20, "0")]]);
    assert.equal(view.page.sections[0].title, "Mélodie");
    assert.equal(view.stored.size, 0);
    assert.equal(input(view.page).maxLength, 240);
    input(view.page).onSubmit(" Note privée. ");
    assert.deepEqual(view.stored.get(prefix + firstAccount), [{
        id: contact, note: "Note privée.", username: "melodie", displayName: "Mélodie", savedAt: Date.now()
    }]);
    assert.match(view.page.sections[0].text, /@melodie.*\nEnregistré le 2026-01-02 à 18:35 UTC/u);
    assert.doesNotMatch(JSON.stringify(view.page), /HORS PROJECTION/u);
    assert.deepEqual(view.copied, []);
    buttons(view.page).find(button => button.label === "Copier l’identifiant").onPress();
    assert.deepEqual(view.copied, [contact]);
});

test("settings and Backpack can view, edit, and confirm deletion of legacy notes", t => {
    const stored = new Map([[prefix + firstAccount, [{ id: contact, note: "Ancienne note" }]]]);
    const view = nativeFixture(t, { stored });
    assert.equal(view.definitions.saveThemManage.title, "Gérer les contacts enregistrés");
    view.definitions.saveThemManage.onPress();
    assert.equal(view.page.sections[0].title, contact);
    buttons(view.page)[0].onPress();
    assert.equal(input(view.page).initial, "Ancienne note");
    input(view.page).onSubmit("Nouvelle note");
    assert.deepEqual(stored.get(prefix + firstAccount), [{ id: contact, note: "Nouvelle note" }]);
    view.adapter.module.buttons[0].onPress();
    buttons(view.page)[0].onPress();
    buttons(view.page).find(button => button.label === "Supprimer la fiche").onPress();
    assert.deepEqual(stored.get(prefix + firstAccount), [{ id: contact, note: "Nouvelle note" }]);
    buttons(view.page)[0].onPress();
    assert.deepEqual(stored.get(prefix + firstAccount), []);
    assert.match(view.page.sections[0].text, /menu utilisateur/u);
    assert.deepEqual(view.queries, []);
});

test("editing only the note keeps the capture date and an explicit recapture refreshes visible names", async t => {
    const savedAt = new Date("2026-01-02T18:35:10Z").getTime();
    t.mock.timers.enable({ apis: ["Date"], now: savedAt });
    const view = nativeFixture(t);
    await selectContact(view);
    input(view.page).onSubmit("Premier enregistrement");
    t.mock.timers.tick(1000);
    view.updateIdentity({ id: contact, username: "melodie2", global_name: null });
    input(view.page).onSubmit("Note modifiée");
    assert.equal(view.stored.get(prefix + firstAccount)[0].savedAt, savedAt);
    assert.equal(view.stored.get(prefix + firstAccount)[0].displayName, "Mélodie");

    await selectContact(view);
    assert.equal(view.page.sections[0].title, "melodie2");
    input(view.page).onSubmit("Contact sauvegardé à nouveau");
    assert.equal(view.page.sections[0].title, "melodie2");
    assert.deepEqual(view.stored.get(prefix + firstAccount)[0], {
        id: contact, note: "Contact sauvegardé à nouveau", username: "melodie2", displayName: undefined, savedAt: savedAt + 1000
    });
});

test("rejects foreign menus and cache owners and records a note when no identity is cached", async t => {
    const foreign = nativeFixture(t, { dbOwner: secondAccount });
    assert.equal(foreign.menu.visible({ ...target, userId: secondAccount }), false);
    assert.equal(foreign.menu.visible({ ...target, currentUserId: secondAccount }), false);
    assert.equal(foreign.menu.visible({ ...target, channelId: secondChannel }), false);
    assert.equal(foreign.menu.visible({ ...target, id: contact + "\n", userId: undefined }), false);
    assert.equal(foreign.menu.visible(target), true);
    foreign.menu.onPress({ ...target, id: secondAccount, userId: secondAccount });
    assert.deepEqual(foreign.queries, []);
    await selectContact(foreign);
    assert.equal(foreign.page, undefined);
    assert.match(foreign.toasts.at(-1), /Impossible/u);

    for (const options of [{ rawIdentity: false }, { cache: false }]) {
        const missing = nativeFixture(t, options);
        await selectContact(missing);
        input(missing.page).onSubmit("Note seule");
        const [record] = missing.stored.get(prefix + firstAccount);
        assert.deepEqual({ ...record, savedAt: undefined }, { id: contact, note: "Note seule", savedAt: undefined });
    }
});

test("drops cache work and callbacks after navigation, account change, dismissal, or unload", async t => {
    let finish;
    const pending = { promise: new Promise(resolve => { finish = resolve; }) };
    const loading = nativeFixture(t, { pending });
    await selectContact(loading);
    loading.updatePlace({ channelId: secondChannel });
    finish();
    await settle();
    assert.equal(loading.page, undefined);

    const view = nativeFixture(t);
    await selectContact(view);
    const departed = view.page;
    view.switchTo(secondAccount);
    assert.equal(departed.revoked, true);
    input(departed).onSubmit("Ancien compte");
    assert.equal(view.stored.size, 0);
    view.switchTo(firstAccount);
    await selectContact(view);
    const dismissed = view.page;
    dismissed.onClose();
    input(dismissed).onSubmit("Fiche fermée");
    assert.equal(view.stored.size, 0);
    await selectContact(view);
    const unloaded = view.page;
    view.unload();
    assert.equal(unloaded.revoked, true);
    assert.equal(view.unregistered, true);
    input(unloaded).onSubmit("Après arrêt");
    assert.equal(view.stored.size, 0);
});

test("rejects stale changes and reveals the manager only when the plugin is active", async t => {
    const view = nativeFixture(t, { enabled: false });
    assert.deepEqual(view.adapter.module.buttons, []);
    assert.equal(view.menu.visible(target), false);
    view.toggle(true);
    await selectContact(view);
    const stale = view.page;
    view.stored.set(prefix + firstAccount, [{ id: contact, note: "Note plus récente" }]);
    input(stale).onSubmit("Périmée");
    assert.equal(view.stored.get(prefix + firstAccount)[0].note, "Note plus récente");
    assert.match(view.toasts.at(-1), /a changé/u);
    view.toggle(false);
    assert.equal(stale.revoked, true);
    assert.deepEqual(view.adapter.module.buttons, []);
});

test("bounds pagination and excludes malformed and mismatched cache names", async t => {
    const first = BigInt(contact);
    const records = Array.from({ length: 10 }, (_, index) => ({ id: String(first + BigInt(index)), note: "Contact " + index }));
    const view = nativeFixture(t, { stored: new Map([[prefix + firstAccount, records]]) });
    view.definitions.saveThemManage.onPress();
    assert.equal(view.page.sections.filter(section => section.title).length, 8);
    buttons(view.page).at(-1).onPress();
    assert.equal(view.page.sections.filter(section => section.title).length, 2);
    assert.equal(buttons(view.page).at(-1).label, "Page précédente");

    const malformed = nativeFixture(t, { rawIdentity: { id: contact, username: "ab\u202ecd", global_name: "é".repeat(65) } });
    await selectContact(malformed);
    assert.equal(malformed.page.sections[0].title, contact);
    const mismatched = nativeFixture(t, { rawIdentity: { id: secondAccount, username: "autre" } });
    await selectContact(mismatched);
    assert.equal(mismatched.page, undefined);
});
