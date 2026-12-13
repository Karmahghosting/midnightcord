/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { logCacheKey } from "../message-log-cache-scope.mts";
import { createNativeMessageAccessoryCache, withNativeMessageAccessory } from "../native-message-accessory-cache.mts";
import { registerTranslateReceived } from "../translate-received.mts";

const account = "123456789012345678";
const author = "223456789012345678";
const channel = "323456789012345678";
const guild = "423456789012345678";
const messageId = "523456789012345678";
const job = "a".repeat(32);
const input = "Hello, how are you?";
const output = "Bonjour, comment ça va ?";
const provider = { provider: "ollama", origin: "http://127.0.0.1:11434", model: "fixture:1" };
const flush = () => new Promise(resolve => setImmediate(resolve));

function deferred() {
    let resolve;
    const promise = new Promise(settle => { resolve = settle; });
    return { resolve, promise };
}

function context(fields = {}, overrides = {}) {
    return {
        currentUserId: account, channelId: channel, guildId: guild, messageId,
        message: { id: messageId, channel_id: channel, guild_id: guild, type: 0, author: { id: author }, content: input, ...fields },
        ...overrides
    };
}

function fixture({ enabled = false, language = "fr", selectedProvider = provider, db, filters } = {}) {
    const place = { currentUserId: account, channelId: channel, guildId: guild };
    const calls = [], prompts = [], redraws = [], waits = [], scopes = [], notices = [];
    const events = new Map(), switches = [], unloads = [];
    const settings = { translateReceivedEnabled: enabled, translateReceivedLanguage: language };
    let schema, accessory, removed = 0, clock = 0, connected = true, consent, holdStart, holdRead;
    let queuedRead;
    const companion = {
        provider: selectedProvider, isCurrent: () => connected,
        async start(payload) { calls.push(["start", payload]); return holdStart?.promise ?? { status: 202, payload: { id: job } }; },
        async read(id) {
            calls.push(["read", id]);
            return holdRead?.promise ?? queuedRead ?? { status: 200, payload: { status: "done", text: output } };
        },
        async cancel(id) { calls.push(["cancel", id]); }
    };
    const host = {
        settings: { define(spec) {
            schema = spec;
            for (const [key, field] of Object.entries(spec)) if ("default" in field) settings[key] ??= field.default;
            return settings;
        } },
        ...(db && {
            stores: { async sql(query, ...args) {
                return db.prepare(query).all(Object.fromEntries(args.map((value, i) => [String(i + 1), value])));
            } }
        }),
        gateway: { messageUpdate: "update", messageDelete: "delete", messageDeleteBulk: "bulk" },
        on(signal, handler) {
            const handlers = events.get(signal) ?? [];
            handlers.push(handler);
            events.set(signal, handlers);
        },
        ui: {
            currentPlace: () => ({ ...place }),
            addMessageAccessory(spec) {
                accessory = spec;
                return Object.assign(() => { removed++; }, { update: id => redraws.push(id) });
            },
            showSheet(options) { prompts.push(options); return consent?.promise ?? Promise.resolve(0); },
            toast(text) { notices.push(text); }
        },
        sleep(ms) {
            assert.equal(ms, 1_000);
            const wait = deferred();
            waits.push(wait);
            return wait.promise;
        },
        onAccountSwitch(handler) { switches.push(handler); },
        onUnload(handler) { unloads.push(handler); }
    };
    const integrated = db
        ? withNativeMessageAccessory(host, createNativeMessageAccessoryCache(host), () => settings.translateReceivedEnabled, "translation") : host;
    const descriptor = registerTranslateReceived(integrated, scope => {
        scopes.push(scope);
        if (connected) return companion;
    }, { autoTranslateReceived: enabled, receivedOutput: language, filters }, () => clock);
    return {
        place, calls, prompts, redraws, waits, scopes, notices, descriptor, schema,
        get accessory() { return accessory; },
        render(ctx = context()) { return accessory.render(ctx); },
        toggle() { schema.translateReceivedSession.onPress(); },
        setFilter(key, value) { settings[key] = value; schema[key].onChange(); },
        enable(value) { settings.translateReceivedEnabled = value; schema.translateReceivedEnabled.onChange(); },
        language(value) { settings.translateReceivedLanguage = value; schema.translateReceivedLanguage.onChange(); },
        holdConsent() { return consent = deferred(); },
        holdStart() { return holdStart = deferred(); },
        holdRead() { return holdRead = deferred(); },
        provide(text) { queuedRead = { status: 200, payload: { status: "done", text } }; },
        event(signal, change) { for (const handler of events.get(signal) ?? []) handler(change); },
        switchTo(id) { place.currentUserId = id; for (const handler of switches) handler(id); },
        advance(ms) { clock += ms; },
        disconnect() { connected = false; },
        unload() { for (const handler of unloads) handler(); },
        removed: () => removed
    };
}

test("native Translate settings opt in explicitly to the current channel and render one translation under a received message", async () => {
    const f = fixture();
    assert.equal(f.schema.translateReceivedEnabled.default, false);
    assert.equal(f.schema.translateReceivedLanguage.default, "fr");
    f.toggle();
    assert.equal(f.render(), undefined);
    assert.deepEqual(f.prompts, []);
    f.enable(true);
    assert.equal(f.accessory.shouldHydrate(context()), false);
    const consent = f.holdConsent();
    f.toggle();
    assert.match(f.prompts[0].text, /24 messages déjà visibles dans ce salon/);
    assert.match(f.prompts[0].text, /fixture:1/);
    assert.equal(f.render(), undefined);
    assert.deepEqual(f.calls, []);
    consent.resolve(0);
    await flush();
    assert.equal(f.accessory.shouldHydrate(context()), true);
    assert.equal(f.render(), undefined);
    assert.equal(f.render(), undefined);
    await flush();
    assert.equal(f.calls[0][1].system.includes("Français"), true);
    assert.deepEqual(f.calls[0][1].turns, [{ role: "user", content: input }]);
    assert.deepEqual(f.calls[1], ["read", job]);
    assert.deepEqual(f.render(), { text: "Traduction · " + output });
    assert.equal(f.calls.length, 2);
    assert.ok(f.redraws.includes(messageId));
    f.toggle();
    assert.equal(f.render(), undefined);
});

test("bearing copied Classic settings still needs fresh consent and rejects an unpaired or non-Ollama companion", async () => {
    const f = fixture({ enabled: true, language: "ja" });
    assert.equal(f.schema.translateReceivedLanguage.default, "ja");
    f.render();
    assert.deepEqual(f.scopes, []);
    const consent = f.holdConsent();
    f.toggle();
    f.place.channelId = author;
    consent.resolve(0);
    await flush();
    f.place.channelId = channel;
    assert.equal(f.accessory.shouldHydrate(context()), false);
    assert.deepEqual(f.calls, []);
    const remote = fixture({ enabled: true, selectedProvider: { provider: "groq", origin: "https://api.groq.com", model: "test" } });
    remote.toggle();
    await flush();
    assert.deepEqual(remote.prompts, []);
    assert.deepEqual(remote.calls, []);
});

test("the accessory never submits own, hidden, protected, native-deleted or foreign messages", async () => {
    const f = fixture({ enabled: true });
    f.toggle();
    await flush();
    for (const fields of [
        { author: { id: account } }, { type: 6 }, { flags: 1 << 14 }, { redacted: true }, { deleted_at: "a" },
        { content: "Visite https://example.com" }, { content: "||spoiler||" }, { content: "`code`" },
        { content: "api-key: TEST_VALUE" }, { content: "<@523456789012345678>" },
        { channel_id: author }, { guild_id: author }, { author: undefined }
    ]) assert.equal(f.render(context(fields)), undefined);
    assert.equal(f.render(context({}, { currentUserId: author })), undefined);
    f.event("delete", { channel_id: channel, id: messageId });
    assert.equal(f.render(), undefined);
    await flush();
    assert.deepEqual(f.calls, []);
});

test("changing account during a late job cancels only its own resulting ID and revokes the accessory", async () => {
    const f = fixture({ enabled: true });
    f.toggle();
    await flush();
    const started = f.holdStart();
    f.render();
    f.switchTo(author);
    started.resolve({ status: 202, payload: { id: job } });
    await flush();
    assert.deepEqual(f.calls.map(([kind]) => kind), ["start", "cancel"]);
    assert.equal(f.render(), undefined);
    f.unload();
    assert.equal(f.removed(), 1);
});

test("editing a running item cancels its job and never restores the earlier response", async () => {
    const f = fixture({ enabled: true });
    f.toggle();
    await flush();
    const reading = f.holdRead();
    f.render();
    await flush();
    f.event("update", { channel_id: channel, id: messageId });
    reading.resolve({ status: 200, payload: { status: "done", text: output } });
    await flush();
    assert.deepEqual(f.calls.map(([kind]) => kind), ["start", "read", "cancel"]);
    assert.deepEqual(f.redraws.filter(id => id === messageId), [messageId]);
    f.language("es");
    assert.equal(f.render(context({ content: "This was edited." })), undefined);
    assert.equal(f.calls.length, 3);
});

test("a provider result containing a link is hidden and the current session expires without further requests", async () => {
    const f = fixture({ enabled: true });
    f.provide("https://example.com");
    f.toggle();
    await flush();
    f.render();
    await flush();
    assert.equal(f.render(), undefined);
    assert.equal(f.calls.length, 2);
    f.advance(10 * 60_000);
    f.waits[0].resolve();
    await flush();
    assert.equal(f.accessory.shouldHydrate(context()), false);
    assert.equal(f.render(), undefined);
    assert.equal(f.calls.length, 2);
});

test("the queue serialises jobs and limits an opted-in channel to 24 attempted translations", async () => {
    const f = fixture({ enabled: true });
    f.toggle();
    await flush();
    const started = f.holdStart();
    const item = index => {
        const id = String(1000000000000000000n + BigInt(index));
        return context({ id, content: "Sample numbered text " + index }, { messageId: id });
    };
    for (let i = 0; i < 10; i++) f.render(item(i));
    assert.equal(f.calls.length, 1);
    started.resolve({ status: 202, payload: { id: job } });
    await flush();
    assert.equal(f.calls.filter(([kind]) => kind === "start").length, 9);
    for (let i = 10; i < 35; i++) { f.render(item(i)); await flush(); }
    assert.equal(f.calls.filter(([kind]) => kind === "start").length, 24);
    assert.equal(f.accessory.shouldHydrate(item(35)), false);
});

test("the actual native projection hydrates the author and body from verified local SQLite before submitting", async () => {
    const db = new DatabaseSync(":memory:");
    try {
        db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE channels(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE messages(k TEXT PRIMARY KEY, v BLOB);");
        const put = (table, key, value) => db.prepare("INSERT OR REPLACE INTO " + table + " VALUES (?, ?)").run(key, JSON.stringify(value));
        put("meta", "me", { id: account });
        put("channels", logCacheKey(guild, channel), { id: channel, guild_id: guild, type: 0 });
        put("messages", logCacheKey(channel, messageId), context().message);
        const ownMessageId = "623456789012345678";
        put("messages", logCacheKey(channel, ownMessageId), context({ id: ownMessageId, author: { id: account } }).message);
        const botMessageId = "723456789012345678";
        put("messages", logCacheKey(channel, botMessageId), context({ id: botMessageId, author: { id: author, bot: true } }).message);
        const f = fixture({ enabled: true, db, filters: { skipBotMessages: true } });
        const native = { currentUserId: null, channelId: channel, messageId };
        assert.equal(await f.render(native), undefined);
        f.toggle();
        await flush();
        assert.equal(await f.render({ ...native, messageId: ownMessageId }), undefined);
        assert.equal(await f.render({ ...native, messageId: botMessageId }), undefined);
        assert.deepEqual(f.calls, []);
        assert.equal(await f.render(native), undefined);
        await flush();
        assert.deepEqual(await f.render(native), { text: "Traduction · " + output });
        assert.equal(f.calls.filter(([kind]) => kind === "start").length, 1);
    } finally { db.close(); }
});

test("Classic author filters control which visible messages reach a confirmed translation session", async () => {
    const f = fixture({ enabled: true, filters: {
        skipOwnMessages: false, skipBotMessages: true, ignoredUsers: " " + author + " ", showIndicator: false
    } });
    assert.equal(f.schema.translateReceivedSkipOwn.default, false);
    f.toggle();
    await flush();
    assert.equal(f.render(), undefined);
    assert.equal(f.render(context({ author: { id: channel, bot: true } })), undefined);
    assert.deepEqual(f.calls, []);
    const own = context({ author: { id: account } });
    assert.equal(f.render(own), undefined);
    await flush();
    assert.deepEqual(f.render(own), { text: output });
});

test("excluded scopes and invalid lists stop translation before it contacts the companion", async () => {
    const f = fixture({ enabled: true, filters: { ignoredGuilds: guild } });
    f.toggle();
    assert.match(f.notices.at(-1), /exclu/);
    f.setFilter("translateReceivedIgnoredGuilds", "");
    f.setFilter("translateReceivedIgnoredChannels", channel);
    f.toggle();
    assert.match(f.notices.at(-1), /exclu/);
    f.setFilter("translateReceivedIgnoredChannels", "invalid");
    f.toggle();
    assert.match(f.notices.at(-1), /identifiants/);
    assert.deepEqual(f.scopes, []);
    assert.deepEqual(f.prompts, []);
    f.setFilter("translateReceivedIgnoredChannels", "");
    const consent = f.holdConsent();
    f.toggle();
    f.setFilter("translateReceivedIgnoredChannels", channel);
    consent.resolve(0);
    await flush();
    assert.equal(f.accessory.shouldHydrate(context()), false);
    assert.deepEqual(f.calls, []);
});
