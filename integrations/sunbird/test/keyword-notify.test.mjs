/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerKeywordNotify } from "../keyword-notify.mts";
import { matchingKeywordText, parseKeywordRules } from "../keyword-notify-rules.mts";

const me = "123456789012345677";
const author = "123456789012345678";
const guild = "223456789012345678";
const channel = "323456789012345678";
const message = "423456789012345678";
const alternate = "523456789012345678";
const padded = id => id.padStart(20, "0");
const rule = { regex: "\\blivraison\\b|mise à jour", ignoreCase: true };

function fixture(t, { enabled = true, onRead, nativeInput = false, writable = nativeInput, rules = [rule], suppressMention } = {}) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    for (const table of ["messages", "channels", "meta"]) db.exec("CREATE TABLE " + table + " (k TEXT UNIQUE, v BLOB)");
    const put = (table, key, value) => db.prepare("INSERT OR REPLACE INTO " + table + " VALUES (?, ?)")
        .run(key, Buffer.from(JSON.stringify(value)));
    const write = (value, { id = message, type = 0, bot = false, ...rest } = {}) => put("messages", padded(channel) + ":" + padded(id), {
        id, channel_id: channel, guild_id: guild, type, content: value, author: { id: author, username: "Açai", bot }, ...rest
    });
    let owner = me;
    let switchAccount, unload, schema;
    const handlers = new Map(), storage = new Map(), notices = [], pages = [], copies = [], queries = [], toasts = [];
    let raw = JSON.stringify(rules);
    const settingWrites = [];
    const settings = { keywordNotifyEnabled: enabled, keywordNotifyIgnoreBots: true, keywordNotifyAmount: 50 };
    Object.defineProperty(settings, "keywordNotifyRules", {
        get: () => raw,
        ...(writable && { set(next) {
            raw = next;
            settingWrites.push(JSON.parse(next));
        } })
    });
    const module = registerKeywordNotify({
        settings: { define(received) { schema = received; return settings; } },
        gateway: { messageCreate: "create", messageUpdate: "update" },
        on(name, signal) { handlers.set(name, signal); },
        storage,
        stores: { async sql(query, ...values) {
            queries.push(values);
            await onRead?.();
            return db.prepare(query).all(Object.fromEntries(values.map((value, index) => ["?" + (index + 1), value])));
        } },
        ui: {
            ...(nativeInput && { supportsRevocablePageInput: true }),
            currentPlace: () => ({ currentUserId: owner }),
            toast(text) { toasts.push(text); },
            copy(text) { copies.push(text); },
            async showSheet() { return 0; },
            notify(options) {
                const state = { ...options, closed: false };
                notices.push(state);
                return () => { state.closed = true; };
            },
            openRevocablePage(options) {
                const state = { ...options, closed: false };
                pages.push(state);
                return { revoke() { state.closed = true; } };
            }
        },
        onAccountSwitch(fn) { switchAccount = fn; },
        onUnload(fn) { unload = fn; }
    }, {}, undefined, suppressMention);
    put("meta", "me", { id: me, email: "private-fixture" });
    put("channels", padded(guild) + ":" + padded(channel), { id: channel, guild_id: guild, type: 0 });
    return { module, put, write, copies, notices, pages, storage, settings, schema, queries, settingWrites, toasts,
        selectAccount(account) { owner = account; switchAccount(account); },
        replaceRules(next) { raw = next; },
        button(label) {
            const button = pages.at(-1).sections.flatMap(section => section.buttons ?? []).find(button => button.label === label);
            assert.ok(button, "Missing button: " + label);
            return button.onPress;
        },
        input(label) {
            const input = pages.at(-1).sections.find(section => section.type === "input" && section.label === label);
            assert.ok(input, "Missing input: " + label);
            return input;
        },
        unload() { unload(); },
        async event(name = "create", id = message) {
            handlers.get(name)({ id, guild_id: guild, channel_id: channel, content: "payload never read" });
            await setImmediate();
        }
    };
}

test("KeywordNotify uses case and list priority with migrated Classic rules", () => {
    const legacy = { regex: "livraison|tournée", listType: "Whitelist", listIds: [author], ignoreCase: true };
    const denied = { ...rule, whitelist: [author], blacklist: [guild] };
    const ctx = { channelId: channel, guildId: guild, authorId: author, bot: true };
    assert.equal(parseKeywordRules(JSON.stringify([legacy]), true).rejected, 0);
    assert.equal(matchingKeywordText(parseKeywordRules(JSON.stringify([legacy]), true).rules, ctx, ["Tournée à 14 h"]), "Tournée à 14 h");
    assert.equal(matchingKeywordText(parseKeywordRules(JSON.stringify([denied]), true).rules, ctx, ["Livraison"]), undefined);
    denied.listPriority = "Whitelist";
    assert.equal(matchingKeywordText(parseKeywordRules(JSON.stringify([denied]), true).rules, ctx, ["Livraison"]), "Livraison");
    assert.equal(parseKeywordRules('[{"regex":"["}]', true).rejected, 1);
});

test("alerts from actual cached messages are deduplicated and links copy only from a reviewed local page", async t => {
    const f = fixture(t);
    f.write("Livraison lundi");
    await f.event();
    await f.event("update");
    assert.equal(f.notices.length, 1);
    assert.doesNotMatch(f.notices[0].body, /Livraison|Açai/);
    assert.equal(f.storage.size, 1);
    assert.deepEqual(f.copies, []);
    f.notices[0].onPress();
    assert.equal(f.notices[0].closed, true);
    assert.match(JSON.stringify(f.pages[0].sections), /Livraison lundi/);
    f.pages[0].sections.flatMap(section => section.buttons ?? []).find(button => button.label === "Copier le lien").onPress();
    assert.deepEqual(f.copies, ["https://discord.com/channels/" + guild + "/" + channel + "/" + message]);
    f.selectAccount(alternate);
    assert.equal(f.pages[0].closed, true);
    f.pages[0].sections.flatMap(section => section.buttons ?? []).find(button => button.label === "Copier le lien").onPress();
    assert.equal(f.copies.length, 1);
});

test("suppressing a verified mention banner preserves the local keyword match history", async t => {
    const f = fixture(t, { async suppressMention(scope, id, authorId) {
        assert.deepEqual(scope, { accountId: me, guildId: guild, channelId: channel });
        assert.equal(id, message);
        assert.equal(authorId, author);
        return true;
    } });
    f.write("Livraison demain");
    await f.event();
    assert.equal(f.notices.length, 0);
    assert.match(JSON.stringify([...f.storage.values()]), /Livraison demain/u);
});

test("edits and visible embed fields can match, but hidden, bot or spoiler text cannot", async t => {
    const f = fixture(t);
    f.write("Condition ignorée");
    await f.event();
    f.write("||Livraison privée||");
    await f.event("update");
    f.write("Livraison automatisée", { bot: true });
    await f.event("update");
    f.write("Livraison de test", { flags: 64 });
    await f.event("update");
    assert.equal(f.notices.length, 0);
    f.write("", { embeds: [{ fields: [{ name: "Livraison", value: "Mardi" }] }] });
    await f.event("update");
    assert.equal(f.notices.length, 1);
    assert.match(JSON.stringify([...f.storage.values()]), /Livraison/);
    f.module.buttons[0].onPress();
    const erase = f.pages[0].sections.flatMap(section => section.buttons ?? []).find(button => button.label === "Effacer l’historique");
    erase.onPress();
    await setImmediate();
    assert.equal(f.pages[0].closed, true);
    assert.deepEqual([...f.storage.values()], [[]]);
});

test("disabled and stale-account events perform no notification or cache read beyond the accepted operation", async t => {
    let finish;
    const f = fixture(t, { enabled: false, onRead: () => new Promise(resolve => { finish = resolve; }) });
    f.write("Livraison privée");
    await f.event();
    assert.deepEqual(f.queries, []);
    f.settings.keywordNotifyEnabled = true;
    const pending = f.event();
    f.selectAccount(alternate);
    finish();
    await pending;
    assert.equal(f.queries.length, 1);
    assert.equal(f.notices.length, 0);
    assert.equal(f.storage.size, 0);
});

test("native settings and Backpack edit rules using the active matcher and preserve unrelated Classic entries", async t => {
    const legacy = { ...rule, listType: "Whitelist", listIds: [author], futureOption: true };
    const invalid = { regex: "(", note: "réparer dans les réglages" };
    const f = fixture(t, { nativeInput: true, rules: [legacy, invalid] });
    const { keywordNotifyOpen: manage } = f.schema;
    assert.equal(manage.type, "button");
    manage.onPress();
    assert.match(JSON.stringify(f.pages.at(-1).sections), /Règle invalide/);
    f.button("Ajouter une règle")();
    f.button("Enregistrer la règle")();
    assert.deepEqual(f.settingWrites, []);
    f.button("Saisir l’expression")();
    f.input("Expression régulière").onSubmit("(test)\\1");
    assert.match(f.toasts.at(-1), /invalide/);
    assert.equal(f.pages.at(-1).title, "Expression régulière");
    f.input("Expression régulière").onSubmit("Arrivée");
    f.button("Respecter la casse")();
    f.button("Ignorer les bots")();
    f.button("Inclure les bots")();
    f.button("Modifier les autorisations")();
    f.input("Liste d’autorisation").onSubmit("123");
    assert.match(f.toasts.at(-1), /identifiants Discord valides/);
    f.input("Liste d’autorisation").onSubmit(`${author}, ${author}`);
    f.button("Modifier les blocages")();
    f.input("Liste de blocage").onSubmit(guild);
    f.button("Inverser la priorité")();
    assert.deepEqual(f.settingWrites, []);
    f.button("Enregistrer la règle")();
    assert.deepEqual(f.settingWrites, [[legacy, invalid, {
        regex: "Arrivée", ignoreCase: false, ignoreBots: false, whitelist: [author], blacklist: [guild], listPriority: "Whitelist"
    }]]);
    f.write("arrivée prochaine");
    await f.event();
    assert.equal(f.notices.length, 0);
    f.write("Arrivée prochaine", { bot: true });
    await f.event("update");
    assert.equal(f.notices.length, 1);
    f.module.buttons.find(button => button.label === manage.title).onPress();
    f.button("Modifier la règle 1")();
    f.button("Modifier les autorisations")();
    assert.equal(f.input("Liste d’autorisation").initial, author);
    f.button("Vider la liste")();
    f.button("Enregistrer la règle")();
    assert.deepEqual(f.settingWrites.at(-1)[0].whitelist, []);
    assert.equal(f.settingWrites.at(-1)[0].futureOption, true);
    assert.equal(f.notices[0].closed, true);
    f.button("Supprimer la règle 2")();
    f.button("Annuler")();
    assert.equal(f.settingWrites.length, 2);
    f.button("Supprimer la règle 2")();
    f.button("Confirmer la suppression")();
    assert.equal(f.settingWrites.at(-1).length, 2);
    assert.equal(f.settingWrites.at(-1)[1].regex, "Arrivée");
});

test("stale rule drafts and confirmation callbacks cannot outlive changed settings, accounts, or unload", t => {
    const f = fixture(t, { nativeInput: true });
    const { onPress: open } = f.schema.keywordNotifyOpen;
    open();
    f.button("Ajouter une règle")();
    f.button("Saisir l’expression")();
    f.input("Expression régulière").onSubmit("Mars");
    const staleSave = f.button("Enregistrer la règle");
    f.selectAccount(alternate);
    assert.equal(f.pages.at(-1).closed, true);
    staleSave();
    f.selectAccount(me);
    staleSave();
    assert.deepEqual(f.settingWrites, []);

    open();
    f.button("Supprimer la règle 1")();
    const staleDelete = f.button("Confirmer la suppression");
    f.replaceRules('[{"regex":"Avril"}]');
    staleDelete();
    assert.deepEqual(f.settingWrites, []);
    open();
    f.button("Modifier la règle 1")();
    const staleEdit = f.button("Saisir l’expression");
    f.unload();
    staleEdit();
    assert.equal(f.pages.at(-1).title, "Modifier une règle de mots-clés");
    assert.equal(f.pages.at(-1).closed, true);
    assert.equal(f.settings.keywordNotifyRules, '[{"regex":"Avril"}]');
});

test("older or read-only native hosts leave JSON as the rule-settings fallback", t => {
    const older = fixture(t);
    assert.equal(older.schema.keywordNotifyOpen, undefined);
    assert.equal(older.schema.keywordNotifyRules.type, "text");
    const readOnly = fixture(t, { nativeInput: true, writable: false });
    readOnly.schema.keywordNotifyOpen.onPress();
    assert.deepEqual(readOnly.pages, []);
    assert.match(readOnly.toasts.at(-1), /champ JSON/);
});
