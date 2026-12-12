/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";
import { registerFriendTags } from "../friend-tags.mts";

const alice = "10000000000000001";
const bob = "10000000000000002";
const chloe = "10000000000000003";
const diane = "10000000000000004";
const channelId = "10000000000000005";
const storagePrefix = "midnightcord.friend-tags.v1:";
const advance = async () => { await Promise.resolve(); };

function fixture(enabled = true) {
    let account = alice;
    const data = new Map();
    const pages = [];
    const copied = [];
    const replies = [];
    const notifications = [];
    const setup = {};
    const host = {
        settings: { define(schema) {
            setup.setting = schema.friendTagsEnabled;
            setup.manage = schema.friendTagsManage;
            return { get friendTagsEnabled() { return enabled; } };
        } },
        storage: {
            get: key => data.get(key),
            set: (key, value) => { data.set(key, structuredClone(value)); }
        },
        commands: { register(command) { setup.command = command; } },
        ui: {
            currentPlace: () => ({ currentUserId: account, channelId }),
            toast: message => notifications.push(message),
            addMenuAction(action) {
                setup.action = action;
                return () => { setup.removed = true; };
            },
            openRevocablePage(spec) {
                const page = { spec, revoked: false, revoke() { this.revoked = true; } };
                pages.push(page);
                return page;
            },
            copy: text => copied.push(text)
        },
        onAccountSwitch(listener) { setup.switch = listener; },
        onUnload(listener) { setup.unload = listener; }
    };
    return {
        host, data, pages, copied, replies, notifications, setup,
        switchTo(next, updatePlace = true) { if (updatePlace) account = next; setup.switch(next); },
        setEnabled(next) { enabled = next; setup.setting.onChange(); },
        run(subcommand, options = {}, overrides = {}) {
            const result = setup.command.execute("", {
                currentUserId: account, channelId, subcommand: [subcommand], options,
                reply(text) { replies.push(text); }, ...overrides
            });
            assert.equal(result, undefined, "commands must never return text to send");
        },
        menu(id, overrides = {}) {
            return { target: "user", userId: id, id, currentUserId: account, ...overrides };
        },
        openUser(id) {
            const context = this.menu(id);
            assert.equal(setup.action.visible(context), true);
            setup.action.onPress(context);
        },
        buttons(page = pages.at(-1)) {
            return page.spec.sections.flatMap(section => section.type === "buttons" ? section.buttons : []);
        },
        press(label) {
            const button = this.buttons().find(item => item.label === label);
            assert.ok(button, label);
            button.onPress();
        },
        field(label) {
            const input = pages.at(-1).spec.sections.find(section => section.type === "input" && section.label === label);
            assert.ok(input, label);
            return input;
        }
    };
}

test("FriendTags withholds setup without revocable native pages and defaults to opt-in", () => {
    const mock = fixture(false);
    const open = mock.host.ui.openRevocablePage;
    mock.host.ui.openRevocablePage = undefined;
    assert.equal(registerFriendTags(mock.host), undefined);
    assert.equal(mock.setup.command, undefined);
    mock.host.ui.openRevocablePage = open;
    assert.equal(registerFriendTags(mock.host).title, "Étiquettes de contacts");
    assert.equal(mock.setup.setting.default, false);
    assert.equal(mock.setup.action.visible(mock.menu(chloe)), false);
    mock.run("creer", { etiquette: "Proches" });
    assert.equal(mock.data.size, 0);
    mock.setEnabled(true);
    mock.run("creer", { etiquette: "Proches" });
    assert.deepEqual(mock.data.get(storagePrefix + alice), [{ name: "Proches", users: [] }]);
});

test("FriendTags assigns, renames, finds case-insensitively and removes a tag from the selected contact", async () => {
    const mock = fixture();
    registerFriendTags(mock.host, { enabled: true });
    assert.equal(mock.setup.setting.default, true);
    mock.run("creer", { etiquette: " À l’école " });
    mock.run("creer", { etiquette: "A\u0300 l’école" });
    assert.match(mock.replies.at(-1), /existe déjà/);
    mock.openUser(chloe);
    const page = mock.pages.at(-1);
    mock.press("Ajouter à À l’école");
    assert.equal(page.revoked, true);
    assert.deepEqual(mock.data.get(storagePrefix + alice), [{ name: "À l’école", users: [chloe] }]);
    mock.run("renommer", { etiquette: "À L’ÉCOLE", nouveau: "École" });
    assert.deepEqual(mock.data.get(storagePrefix + alice), [{ name: "École", users: [chloe] }]);
    mock.run("chercher", { etiquettes: "&e\u0301cole" });
    await advance();
    mock.press(chloe);
    assert.deepEqual(mock.copied, [`https://discord.com/users/${chloe}`]);
    mock.openUser(chloe);
    mock.press("Retirer de École");
    mock.run("chercher", { etiquettes: "École" });
    await advance();
    assert.match(mock.pages.at(-1).spec.sections[0].text, /Aucun contact/);
    mock.run("supprimer", { etiquette: "école" });
    assert.deepEqual(mock.data.get(storagePrefix + alice), []);
});

test("FriendTags reads only exact tagged IDs for cached display names and unions duplicate tag matches", async () => {
    const mock = fixture();
    const reads = [];
    mock.host.stores = { sql: async (...args) => {
        reads.push(args);
        return [
            { id: chloe, globalName: "Chloé", username: "chloe", other: "must not render" },
            { id: diane, globalName: "Bad\u202eName", username: "Diane" },
            { id: bob, globalName: "Not in these tags" }
        ];
    } };
    registerFriendTags(mock.host);
    mock.data.set(storagePrefix + alice, [{ name: "Proches", users: [chloe] }, { name: "Jeux", users: [chloe, diane] }]);
    mock.run("chercher", { etiquettes: "&PROCHES & jeux" });
    await advance();
    assert.equal(reads.length, 1);
    assert.match(reads[0][0], /FROM users WHERE k IN \(\?2, \?3\).*FROM meta.*LIMIT 2/);
    assert.deepEqual(reads[0].slice(1), [alice, chloe.padStart(20, "0"), diane.padStart(20, "0")]);
    assert.match(mock.pages.at(-1).spec.sections[0].text, /2 contacts/);
    assert.deepEqual(mock.buttons().map(button => button.label), ["Chloé", "Diane"]);
});

test("FriendTags ignores stale pages, suspended menu choices and results after switching accounts", async () => {
    const mock = fixture();
    let resolveNames;
    mock.host.stores = { sql: () => new Promise(resolve => { resolveNames = resolve; }) };
    registerFriendTags(mock.host);
    mock.run("creer", { etiquette: "Privé" });
    mock.openUser(chloe);
    mock.press("Ajouter à Privé");
    const oldPage = mock.pages.at(-1);
    const stale = mock.buttons(oldPage)[0];
    const oldMenu = mock.menu(chloe);
    assert.equal(mock.setup.action.visible(oldMenu), true);
    mock.run("chercher", { etiquettes: "Privé" });
    assert.equal(oldPage.revoked, true);
    const pageCount = mock.pages.length;
    mock.switchTo(bob);
    mock.setup.action.onPress(oldMenu);
    stale.onPress();
    mock.switchTo(alice);
    resolveNames([{ id: chloe, globalName: "Private contact" }]);
    await advance();
    assert.equal(mock.pages.length, pageCount);
    assert.deepEqual(mock.data.get(storagePrefix + alice), [{ name: "Privé", users: [chloe] }]);
    assert.equal(mock.data.has(storagePrefix + bob), false);
    mock.switchTo(bob);
    mock.run("liste");
    assert.match(mock.pages.at(-1).spec.sections[0].text, /Aucune étiquette/);
    mock.setup.unload();
    assert.equal(mock.pages.at(-1).revoked, true);
    assert.equal(mock.setup.removed, true);
});

test("FriendTags validates stale command contexts, corrupt local data, and clipboard membership", () => {
    const mock = fixture();
    registerFriendTags(mock.host);
    mock.run("creer", { etiquette: "Proches" }, { currentUserId: bob });
    mock.run("creer", { etiquette: "Proches" }, { channelId: diane });
    mock.run("creer", { etiquette: "@everyone" });
    assert.equal(mock.data.size, 0);
    assert.equal(mock.setup.action.visible(mock.menu(chloe, { userId: diane })), false);
    assert.equal(mock.setup.action.visible(mock.menu(chloe, { currentUserId: null })), false);
    mock.data.set(storagePrefix + alice, [{ name: "Proches", users: [chloe, chloe] }]);
    mock.run("creer", { etiquette: "Autre" });
    assert.match(mock.replies.at(-1), /Impossible/);
    assert.deepEqual(mock.data.get(storagePrefix + alice), [{ name: "Proches", users: [chloe, chloe] }]);
    mock.data.set(storagePrefix + alice, [{ name: "Proches", users: [chloe] }]);
    mock.run("chercher", { etiquettes: "Proches" });
    const oldPage = mock.pages.at(-1);
    mock.data.set(storagePrefix + alice, [{ name: "Proches", users: [] }]);
    mock.press(chloe);
    assert.equal(oldPage.revoked, true);
    assert.deepEqual(mock.copied, []);
});

test("FriendTags offers native creation, membership, renaming, search and confirmed deletion without commands", async () => {
    const mock = fixture();
    mock.host.commands = undefined;
    mock.host.ui.addMenuAction = undefined;
    mock.host.ui.currentPlace = () => ({ currentUserId: alice, channelId: null });
    mock.host.ui.supportsRevocablePageInput = true;
    const plugin = registerFriendTags(mock.host);
    assert.equal(mock.setup.manage.type, "button");
    assert.equal(mock.setup.manage.title, "Gérer les étiquettes de contacts");
    assert.equal(mock.setup.command, undefined);

    mock.setup.manage.onPress();
    const first = mock.pages.at(-1);
    plugin.buttons[0].onPress();
    assert.equal(first.revoked, true);
    mock.field("Créer une étiquette").onSubmit(" A\u0300 l’école ");
    assert.deepEqual(mock.data.get(storagePrefix + alice), [{ name: "À l’école", users: [] }]);

    const add = mock.field("Ajouter des identifiants séparés par des virgules");
    add.onSubmit(chloe + ",@everyone");
    assert.deepEqual(mock.data.get(storagePrefix + alice), [{ name: "À l’école", users: [] }]);
    add.onSubmit(chloe + ", " + diane + ", " + chloe);
    assert.deepEqual(mock.data.get(storagePrefix + alice), [{ name: "À l’école", users: [chloe, diane] }]);
    add.onSubmit(bob);
    assert.deepEqual(mock.data.get(storagePrefix + alice), [{ name: "À l’école", users: [chloe, diane] }]);

    mock.field("Retirer des identifiants séparés par des virgules").onSubmit(diane);
    mock.field("Renommer cette étiquette").onSubmit("École");
    assert.deepEqual(mock.data.get(storagePrefix + alice), [{ name: "École", users: [chloe] }]);
    mock.press("Voir les contacts");
    await advance();
    mock.press(chloe);
    assert.deepEqual(mock.copied, ["https://discord.com/users/" + chloe]);
    mock.press("Retour");
    mock.press("Retour aux étiquettes");
    mock.field("Rechercher des contacts par étiquette").onSubmit("&E\u0301COLE");
    await advance();
    assert.deepEqual(mock.buttons().map(button => button.label), [chloe, "Retour"]);
    mock.press("Retour");
    mock.press("École · 1");
    mock.press("Supprimer cette étiquette");
    mock.press("Annuler");
    assert.deepEqual(mock.data.get(storagePrefix + alice), [{ name: "École", users: [chloe] }]);
    mock.press("Supprimer cette étiquette");
    mock.press("Confirmer la suppression");
    assert.deepEqual(mock.data.get(storagePrefix + alice), []);
    assert.match(mock.pages.at(-1).spec.sections[0].text, /Aucune étiquette créée/);
});

test("FriendTags rejects native writes from old account pages, even with a delayed foreground observation", () => {
    const mock = fixture();
    mock.host.ui.supportsRevocablePageInput = true;
    registerFriendTags(mock.host);
    mock.data.set(storagePrefix + alice, [{ name: "Privé", users: [chloe] }]);
    mock.setup.manage.onPress();
    mock.press("Privé · 1");
    const rename = mock.field("Renommer cette étiquette");
    mock.press("Supprimer cette étiquette");
    const remove = mock.buttons()[0];
    mock.switchTo(bob, false);
    assert.equal(mock.pages.at(-1).revoked, true);
    mock.setup.manage.onPress();
    rename.onSubmit("École");
    remove.onPress();
    assert.ok(mock.pages.every(page => page.revoked));
    assert.deepEqual(mock.data.get(storagePrefix + alice), [{ name: "Privé", users: [chloe] }]);
    assert.equal(mock.data.has(storagePrefix + bob), false);
    mock.switchTo(bob);
    mock.setup.manage.onPress();
    assert.match(mock.pages.at(-1).spec.sections[0].text, /Aucune étiquette/);
});

test("FriendTags native actions preserve newer or full contact lists", () => {
    const mock = fixture();
    mock.host.ui.supportsRevocablePageInput = true;
    registerFriendTags(mock.host);
    mock.data.set(storagePrefix + alice, [{ name: "École", users: [chloe] }]);
    mock.setup.manage.onPress();
    mock.press("École · 1");
    mock.press("Supprimer cette étiquette");
    const updated = [{ name: "École", users: [chloe, diane] }];
    mock.data.set(storagePrefix + alice, updated);
    mock.press("Confirmer la suppression");
    assert.deepEqual(mock.data.get(storagePrefix + alice), updated);
    assert.match(mock.notifications.at(-1), /a changé/);

    const full = Array.from({ length: 64 }, (_, index) => String(10_000_000_000_001_000n + BigInt(index)));
    mock.data.set(storagePrefix + alice, [{ name: "École", users: full }]);
    mock.setup.manage.onPress();
    mock.press("École · 64");
    mock.field("Ajouter des identifiants séparés par des virgules").onSubmit(chloe);
    assert.deepEqual(mock.data.get(storagePrefix + alice), [{ name: "École", users: full }]);
    assert.match(mock.notifications.at(-1), /64 contacts/);
});
