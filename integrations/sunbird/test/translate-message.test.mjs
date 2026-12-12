/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import test from "node:test";

import { aiMaxPrompt } from "../ai-policy.mts";
import { registerTranslateMessage } from "../translate-message.mts";

const account = "123456789012345678";
const other = "223456789012345678";
const channel = "323456789012345678";
const guild = "423456789012345678";
const message = "523456789012345678";
const job = "a".repeat(32);
const input = "Bonjour, comment ça va ?";
const output = "Hello, how are you?";
const confirmedLabel = "Traduire avec Ollama";

function deferred() {
    let resolve;
    const promise = new Promise(settle => { resolve = settle; });
    return { resolve, promise };
}

function context(fields = {}, overrides = {}) {
    return {
        currentUserId: account, channelId: channel, guildId: guild, messageId: message,
        message: { id: message, channel_id: channel, guild_id: guild, type: 0, content: input, ...fields },
        ...overrides
    };
}

function fixture({ enabled = true, provider } = {}) {
    provider ??= { provider: "ollama", origin: "http://127.0.0.1:11434", model: "fixture:cloud" };
    const place = { currentUserId: account, channelId: channel, guildId: guild };
    const pages = [];
    const copied = [];
    const awaits = [];
    const calls = [];
    const choices = [];
    const seenScopes = [];
    const toasts = [];
    let clock = 0;
    let activeCompanion = true;
    let removed = 0;
    let schema, action, switchAccount, unload, pickGate, startGate;
    const queuedRead = [];
    const settings = { translateMessageEnabled: false };
    const companion = {
        provider,
        isCurrent: () => activeCompanion,
        async start(payload) {
            calls.push(["start", payload]);
            return startGate ? await startGate.promise : { status: 202, payload: { id: job } };
        },
        async read(id) {
            calls.push(["read", id]);
            return queuedRead.shift() ?? { status: 200, payload: { status: "done", text: output } };
        },
        async cancel(id) { calls.push(["cancel", id]); }
    };

    const host = {
        settings: { define(spec) {
            schema = spec.translateMessageEnabled;
            settings.translateMessageEnabled = schema.default;
            return settings;
        } },
        ui: {
            currentPlace: () => ({ ...place }),
            addMessageAction(value) { action = value; return () => { removed++; }; },
            choose(options) {
                choices.push(options);
                return pickGate ? pickGate.promise : Promise.resolve(1);
            },
            openRevocablePage(spec) {
                const shown = { ...spec, revoked: false };
                pages.push(shown);
                return { revoke() { shown.revoked = true; } };
            },
            copy(text) { copied.push(text); },
            toast(text) { toasts.push(text); }
        },
        sleep(ms) {
            assert.ok(ms > 0 && ms <= 1_000);
            const wait = deferred();
            awaits.push(wait);
            return wait.promise;
        },
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { unload = handler; }
    };
    const descriptor = registerTranslateMessage(host, scope => {
        seenScopes.push(scope);
        if (activeCompanion) return companion;
    }, { enabled }, () => clock);

    return {
        place, pages, copied, calls, seenScopes, toasts, awaits, choices, descriptor, companion,
        get action() { return action; },
        set(enabled) { settings.translateMessageEnabled = enabled; schema.onChange(); },
        removed: () => removed,
        switchTo(id) { place.currentUserId = id; switchAccount(); },
        disconnect() { activeCompanion = false; },
        unload() { unload(); },
        pauseChoice() { pickGate = deferred(); return pickGate; },
        pauseStart() { startGate = deferred(); return startGate; },
        queueRead(response) { queuedRead.push(response); },
        advance(ms) { clock += ms; },
        flush: () => new Promise(resolve => setImmediate(resolve)),
        last: () => pages.at(-1),
        click(label, page = pages.at(-1)) {
            const button = page?.sections.flatMap(row => row.buttons ?? []).find(value => value.label === label);
            assert.ok(button, "Missing " + label);
            button.onPress();
        }
    };
}

test("requires the native switch, a language choice and confirmed exact text before dispatch, with explicit copy", async () => {
    const f = fixture({ enabled: false });
    assert.equal(f.descriptor.title, "Traduction du message");
    const ctx = context();
    Object.defineProperty(ctx.message, "attachments", { get() { assert.fail("Attachments must not be inspected"); } });
    assert.equal(f.action.visible(ctx), false);
    f.action.onPress(ctx);
    assert.deepEqual(f.seenScopes, []);
    f.set(true);

    const choice = f.pauseChoice();
    assert.equal(f.action.visible(ctx), true);
    f.action.onPress(ctx);
    assert.deepEqual(f.choices[0].options.slice(0, 3), ["Français", "Anglais", "Espagnol"]);
    assert.deepEqual(f.seenScopes, [{ account, channel }]);
    assert.deepEqual(f.calls, []);
    choice.resolve(1);
    await f.flush();
    const confirmPage = f.last();
    assert.match(confirmPage.sections[0].text, /transmis au modèle Ollama configuré/);
    assert.match(confirmPage.sections[0].text, /fixture:cloud/);
    assert.equal(confirmPage.sections[1].text, input);
    assert.deepEqual(f.calls, []);
    f.click(confirmedLabel);
    f.click(confirmedLabel, confirmPage);
    await f.flush();
    assert.equal(confirmPage.revoked, true);
    assert.deepEqual(f.calls.map(([purpose]) => purpose), ["start", "read"]);
    const payload = f.calls[0][1];
    assert.match(payload.system, /Anglais/);
    assert.equal(payload.temperature, 0);
    assert.deepEqual(payload.turns, [{ role: "user", content: input }]);
    assert.deepEqual(Object.keys(payload).sort(), ["system", "temperature", "turns"]);
    assert.equal(f.last().sections[0].text, output);
    assert.deepEqual(f.copied, []);
    f.click("Copier la traduction");
    assert.deepEqual(f.copied, [output]);
});

test("rejects foreign, hidden, markup, URL, oversized and recognized secret text before choosing a provider", async () => {
    const f = fixture();
    for (const blocked of [
        context({ channel_id: other }), context({}, { channelId: other }), context({}, { currentUserId: other }),
        context({ id: other }), context({ guild_id: other }), context({ deleted: true }),
        context({ flags: 1 << 6 }), context({ flags: 1 << 7 }), context({ flags: 1 << 14 }), context({ flags: 1 << 15 }),
        context({ content: "Bonjour ||contenu masqué||" }), context({ content: "[visible](https://example.invalid/invisible)" }),
        context({ content: "https://example.invalid/fixture" }), context({ content: "example.invalid" }),
        context({ content: "Bonjour <@123456789012345678>" }), context({ content: "\x60visible\x60" }),
        context({ content: "a".repeat(aiMaxPrompt + 1) }), context({ content: "mcc1-" + "A".repeat(43) }),
        context({ content: "api_key = " + "Ax3c_".repeat(10) })
    ]) {
        assert.equal(f.action.visible(blocked), false, JSON.stringify(blocked));
        f.action.onPress(blocked);
    }
    await f.flush();
    assert.deepEqual(f.seenScopes, []);
    assert.deepEqual(f.choices, []);
    assert.deepEqual(f.calls, []);
});

test("rejects unapproved providers and destination changes after consent display", async () => {
    for (const provider of [
        { provider: "groq", origin: "https://api.groq.com", model: "fixture" },
        { provider: "ollama", origin: "https://example.invalid", model: "fixture" }
    ]) {
        const f = fixture({ provider });
        f.action.onPress(context());
        await f.flush();
        assert.equal(f.choices.length, 0);
        assert.equal(f.calls.length, 0);
    }

    const f = fixture();
    f.action.onPress(context());
    await f.flush();
    const pending = f.last();
    f.companion.provider.model = "different-model";
    f.click(confirmedLabel, pending);
    await f.flush();
    assert.equal(pending.revoked, true);
    assert.deepEqual(f.calls, []);
});

test("fails closed if the message changes during language selection or while waiting for confirmation", async () => {
    const f = fixture();
    const choice = f.pauseChoice();
    const ctx = context();
    f.action.onPress(ctx);
    ctx.message.content = "Texte révisé";
    choice.resolve(0);
    await f.flush();
    assert.deepEqual(f.pages, []);
    assert.deepEqual(f.calls, []);

    const next = context();
    f.action.onPress(next);
    await f.flush();
    const pending = f.last();
    next.message.id = other;
    f.click(confirmedLabel, pending);
    await f.flush();
    assert.equal(pending.revoked, true);
    assert.deepEqual(f.calls, []);
});

test("revokes a loading page and cancels exactly one late valid job when the account changes", async () => {
    const f = fixture();
    f.action.onPress(context());
    await f.flush();
    const start = f.pauseStart();
    f.click(confirmedLabel);
    const loading = f.last();
    assert.match(loading.sections[0].text, /en cours/);
    f.switchTo(other);
    f.switchTo(account);
    assert.equal(loading.revoked, true);
    start.resolve({ status: 202, payload: { id: job } });
    await f.flush();
    assert.deepEqual(f.calls.map(([action]) => action), ["start", "cancel"]);
    assert.deepEqual(f.calls.at(-1), ["cancel", job]);
    assert.deepEqual(f.copied, []);
});

test("cancels on scope change between polls and revokes existing results after leaving or disconnecting", async () => {
    const f = fixture();
    f.queueRead({ status: 202, payload: { status: "pending" } });
    f.action.onPress(context());
    await f.flush();
    f.click(confirmedLabel);
    await f.flush();
    f.place.channelId = other;
    f.awaits.at(-1).resolve();
    await f.flush();
    assert.deepEqual(f.calls.map(([action]) => action), ["start", "read", "cancel"]);
    assert.equal(f.last().revoked, true);

    f.place.channelId = channel;
    f.action.onPress(context());
    await f.flush();
    f.click(confirmedLabel);
    await f.flush();
    const result = f.last();
    f.disconnect();
    f.click("Copier la traduction", result);
    assert.equal(result.revoked, true);
    assert.deepEqual(f.copied, []);
    f.unload();
    assert.equal(f.removed(), 1);
});

test("does not accept an invalid job id, expired scope or canceled confirmation", async () => {
    const f = fixture();
    f.action.onPress(context());
    await f.flush();
    f.click("Annuler");
    assert.deepEqual(f.calls, []);
    f.action.onPress(context());
    await f.flush();
    const start = f.pauseStart();
    f.click(confirmedLabel);
    start.resolve({ status: 202, payload: { id: "../invalid" } });
    await f.flush();
    assert.deepEqual(f.calls.map(([action]) => action), ["start"]);
    assert.equal(f.last().revoked, true);
    f.action.onPress(context());
    await f.flush();
    const expired = f.last();
    f.advance(90_001);
    f.click(confirmedLabel, expired);
    assert.equal(expired.revoked, true);
    assert.deepEqual(f.calls.map(([action]) => action), ["start"]);
});
