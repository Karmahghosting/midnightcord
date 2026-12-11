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

function fixture(t, { enabled = true, onRead } = {}) {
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
    const handlers = new Map(), storage = new Map(), notices = [], pages = [], copies = [], queries = [];
    const settings = { keywordNotifyEnabled: enabled, keywordNotifyRules: JSON.stringify([rule]), keywordNotifyIgnoreBots: true, keywordNotifyAmount: 50 };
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
            currentPlace: () => ({ currentUserId: owner }),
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
    });
    put("meta", "me", { id: me, email: "private-fixture" });
    put("channels", padded(guild) + ":" + padded(channel), { id: channel, guild_id: guild, type: 0 });
    return { module, put, write, copies, notices, pages, storage, settings, schema, queries,
        selectAccount(account) { owner = account; switchAccount(account); },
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
