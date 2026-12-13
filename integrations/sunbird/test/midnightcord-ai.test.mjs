/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";
import { test } from "node:test";
import { aiCompanionPort, aiMaxResponse } from "../ai-policy.mts";
import { registerMidnightcordAI } from "../midnightcord-ai.mts";

const alice = "10000000000000001";
const bob = "10000000000000002";
const channel = "10000000000000003";
const otherChannel = "10000000000000004";
const messageId = "10000000000000005";
const code = "mca1." + "A".repeat(43);
const id = "a".repeat(32);
const origin = `http://127.0.0.1:${aiCompanionPort}`;
const route = "/v1/ai";
const post = route + "/chat";
const poll = post + "/" + id;
const cancel = poll + "/cancel";
const provider = { provider: "ollama", model: "local-test:1", origin: "http://127.0.0.1:11434" };
const answer = "Voici la réponse de test.";
const hidden = "Texte confidentiel proposé seulement dans la page privée.";
const secret = `ghp_${"Ab3C4d5E".repeat(5)}`;
const encoded = (status, data) => ({ status, body: new TextEncoder().encode(JSON.stringify(data)) });

function deferred() {
    let resolve;
    const promise = new Promise(settle => { resolve = settle; });
    return { promise, resolve };
}

async function until(predicate) {
    for (let turn = 0; turn < 30; turn++) {
        if (predicate()) return;
        await nextTurn();
    }
    assert.fail("The native fixture did not reach the expected state");
}

function fixture({ enabled = true, keepHistory = false, storage = new Map(), input = true, commandsAvailable = true,
    nativeClose = false } = {}) {
    let activeAccount = alice;
    let activeChannel = channel;
    let time = 10_000;
    const state = { midnightcordAIEnabled: enabled, midnightcordAIKeepHistory: keepHistory, midnightcordAITemperature: "0.5" };
    const requests = [];
    const pages = [];
    const sheets = [];
    const toasts = [];
    const copied = [];
    const replies = [];
    const mock = {
        requests, pages, sheets, toasts, copied, replies, storage,
        choice: () => 0,
        response(path) {
            if (path === route) return encoded(200, provider);
            if (path === post) return encoded(202, { id });
            if (path === poll) return encoded(200, { status: "done", text: answer });
            if (path === cancel) return encoded(200, { status: "cancelled" });
            assert.fail(`Unexpected loopback path ${path}`);
        },
        mount(defaults = { enabled: true }) { return registerMidnightcordAI(this.host, defaults, () => time); },
        switchTo(account) { activeAccount = account; mock.onSwitch(); },
        goTo(channel) { activeChannel = channel; },
        advance(ms) { time += ms; },
        set(key, value) { state[key] = value; mock.schema[key].onChange?.(); },
        buttons(page = pages.at(-1)) {
            return page.spec.sections.flatMap(section => section.type === "buttons" ? section.buttons : []);
        },
        press(label) {
            const button = this.buttons().find(item => item.label === label);
            assert.ok(button, label);
            button.onPress();
        },
        message(content = hidden, overrides = {}) {
            return {
                currentUserId: activeAccount, channelId: activeChannel, messageId,
                message: { id: messageId, channel_id: activeChannel, content, flags: 0 }, ...overrides
            };
        },
        async command(subcommand, options = {}, scope = {}, text = "") {
            const returned = await mock.registration.execute(text, {
                currentUserId: activeAccount, channelId: activeChannel, subcommand: [subcommand], options,
                reply: value => replies.push(value), ...scope
            });
            assert.equal(returned, undefined, "native commands cannot return content to Discord");
        }
    };
    mock.host = {
        settings: { define(schema) { mock.schema = schema; return state; } },
        ...(commandsAvailable && { commands: { register(command) { mock.registration = command; return () => { mock.commandRemoved = true; }; } } }),
        storage: { get(key) { return storage.get(key); }, set(key, value) { storage.set(key, structuredClone(value)); } },
        ui: {
            currentPlace: () => ({ currentUserId: activeAccount, channelId: activeChannel }),
            supportsRevocablePageInput: input,
            supportsRevocablePageOnClose: nativeClose,
            openRevocablePage(spec) {
                const page = { spec, revoked: false, revoke() { this.revoked = true; } };
                pages.push(page);
                return page;
            },
            showSheet(options) { sheets.push(options); return Promise.resolve(mock.choice()); },
            addMessageAction(action) { mock.action = action; return () => { mock.actionRemoved = true; }; },
            toast(value) { toasts.push(value); },
            copy(value) { copied.push(value); }
        },
        async fetchLoopback(url, options) {
            assert.ok(url.startsWith(origin + route));
            assert.equal(options.maxBytes, aiMaxResponse);
            const path = url.slice(origin.length);
            requests.push({ path, token: options.token, body: options.body === undefined ? undefined : JSON.parse(options.body) });
            return await mock.response(path, options);
        },
        sleep: async ms => { assert.equal(ms, 1_000); time += ms; },
        onAccountSwitch(listener) { mock.onSwitch = listener; },
        onUnload(listener) { mock.onUnload = listener; }
    };
    return mock;
}

test("Midnightcord AI gates on public native capabilities and previews the provider before pairing", async () => {
    const absent = fixture();
    absent.host.fetchLoopback = undefined;
    assert.equal(absent.mount(), undefined);
    assert.equal(absent.registration, undefined);

    const f = fixture({ enabled: false });
    assert.equal(f.mount({ enabled: false, temperature: 0.2 }).title, "Midnightcord AI");
    assert.equal(f.schema.midnightcordAIEnabled.default, false);
    assert.equal(f.schema.midnightcordAIKeepHistory.default, false);
    assert.equal(f.schema.midnightcordAITemperature.default, "0.2");
    assert.equal(f.registration.name, "midnightcord-ai");
    await f.command("connecter", { code });
    assert.equal(f.requests.length, 0);
    f.set("midnightcordAIEnabled", true);
    await f.command("connecter", { code: "bad" });
    await f.command("connecter", {}, { currentUserId: bob }, code);
    await f.command("connecter", { code }, { channelId: otherChannel });
    assert.equal(f.requests.length, 0);
    f.choice = () => 1;
    await f.command("connecter", { code });
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0].path, route);
    assert.equal(f.requests[0].token === code, true);
    assert.equal(f.requests[0].body, undefined);
    assert.match(f.sheets[0].text, /Ollama · local-test:1/);
    assert.equal(f.sheets[0].text.includes(code), false);
    await f.command("message", { texte: hidden });
    assert.equal(f.requests.length, 1);
    assert.equal(f.pages.length, 0);
    assert.deepEqual(f.replies, []);
    assert.equal(f.storage.size, 0);
});

test("native settings can connect the companion without a chat command", async () => {
    const f = fixture({ commandsAvailable: false });
    f.mount();
    assert.equal(f.registration, undefined);
    f.schema.midnightcordAIOpen.onPress();
    const entry = f.pages.at(-1).spec.sections.find(section => section.type === "input");
    assert.equal(entry.label, "Code de connexion local");
    assert.deepEqual(f.requests, []);
    entry.onSubmit(code);
    await until(() => f.pages.length === 2);
    assert.deepEqual(f.requests.map(({ path }) => path), [route]);
    assert.deepEqual(f.replies, []);
    assert.doesNotMatch(JSON.stringify(f.pages), /mca1\./u);
    assert.ok(f.pages[0].revoked);

    entry.onSubmit(code);
    await nextTurn();
    assert.equal(f.requests.length, 1);
});

test("the native AI panel edits or clears session instructions and disconnects without local commands", async () => {
    const f = fixture({ commandsAvailable: false, nativeClose: true });
    f.mount();
    f.schema.midnightcordAIOpen.onPress();
    f.pages.at(-1).spec.sections.find(section => section.type === "input").onSubmit(code);
    await until(() => f.pages.length === 2);

    f.press("Modifier la consigne de la session");
    const editor = f.pages.at(-1);
    const instruction = editor.spec.sections.find(section => section.type === "input");
    assert.equal(instruction.initial, "");
    assert.equal(instruction.maxLength, 1024);
    instruction.onSubmit("Réponds en français.");
    assert.deepEqual(f.requests.map(({ path }) => path), [route]);
    f.pages.at(-1).spec.sections.find(section => section.type === "input").onSubmit("Quel jour sommes-nous ?");
    await until(() => f.requests.some(({ path }) => path === poll));
    await nextTurn();
    assert.equal(f.requests.find(({ path }) => path === post).body.system, "Réponds en français.");

    f.press("Actualiser");
    f.press("Modifier la consigne de la session");
    assert.equal(f.pages.at(-1).spec.sections.find(section => section.type === "input").initial, "Réponds en français.");
    f.press("Réinitialiser la consigne");
    f.press("Déconnecter le compagnon");
    const fresh = f.pages.at(-1);
    assert.equal(fresh.spec.sections.find(section => section.type === "input").label, "Code de connexion local");
    instruction.onSubmit("Une consigne périmée");
    fresh.spec.onClose();
    fresh.spec.sections.find(section => section.type === "input").onSubmit(code);
    await nextTurn();
    assert.equal(f.requests.filter(({ path }) => path === route).length, 1);
});

test("dismissing the native pairing page prevents a late provider description from asking for consent", async () => {
    const f = fixture({ commandsAvailable: false, nativeClose: true });
    const result = deferred();
    f.response = () => result.promise;
    f.mount();
    f.schema.midnightcordAIOpen.onPress();
    const setup = f.pages.at(-1).spec;
    setup.sections.find(section => section.type === "input").onSubmit(code);
    await until(() => f.requests.length === 1);
    setup.onClose();
    result.resolve(encoded(200, provider));
    await nextTurn();
    assert.deepEqual(f.sheets, []);
    assert.equal(f.action.visible(f.message()), false);
});

test("the translation bridge owns one validated Ollama job and cancels only its own id", async () => {
    const f = fixture();
    const { getTranslationCompanion } = f.mount();
    const selected = { account: alice, channel };
    assert.equal(getTranslationCompanion(selected), undefined);
    await f.command("connecter", { code });
    const connection = getTranslationCompanion(selected);
    assert.ok(connection?.isCurrent());
    assert.equal(getTranslationCompanion({ ...selected, channel: otherChannel }), undefined);
    assert.equal(f.requests.length, 1);

    const otherJob = "f".repeat(32);
    const payload = { temperature: 0, turns: [{ role: "user", content: "Bonjour." }] };
    assert.equal((await connection.read(otherJob)).status, 409);
    await connection.cancel(otherJob);
    assert.equal((await connection.start({ temperature: 0, turns: [
        { role: "user", content: "Avant" }, { role: "assistant", content: "Après" }, ...payload.turns
    ] })).status, 409);
    assert.equal(f.requests.length, 1);

    assert.equal((await connection.start(payload)).status, 202);
    assert.equal((await connection.start(payload)).status, 409);
    f.goTo(otherChannel);
    assert.equal((await connection.read(id)).status, 409);
    assert.equal(connection.isCurrent(), false);
    await connection.cancel(id);
    await connection.cancel(id);
    assert.deepEqual(f.requests.map(({ path }) => path), [route, post, cancel]);
    assert.equal(f.storage.size, 0);
});

test("the correction bridge borrows one scoped job from Groq and leaves translation local", async () => {
    const f = fixture();
    const reply = f.response.bind(f);
    f.response = path => path === route
        ? encoded(200, { provider: "groq", model: "fixture-model", origin: "https://api.groq.com" })
        : reply(path);
    const { getTranslationCompanion, getCorrectionCompanion } = f.mount();
    const scope = { account: alice, channel };
    assert.equal(getCorrectionCompanion(scope), undefined);
    await f.command("connecter", { code });
    assert.equal(getTranslationCompanion(scope), undefined);
    assert.equal(getCorrectionCompanion({ ...scope, account: bob }), undefined);
    const bridge = getCorrectionCompanion(scope);
    assert.equal(bridge.provider.provider, "groq");
    const input = { temperature: 0, turns: [{ role: "user", content: "Corrige cette phrase de test." }] };
    assert.equal((await bridge.start(input)).status, 202);
    assert.equal((await bridge.start(input)).status, 409);
    f.switchTo(bob);
    assert.equal((await bridge.read(id)).status, 409);
    await bridge.cancel(id);
    assert.deepEqual(f.requests.map(({ path }) => path), [route, post, cancel]);
    assert.equal(f.storage.size, 0);
});

test("a selected message stays local until the user sends its preview, with explicit refresh after completion", async () => {
    const f = fixture();
    f.mount();
    await f.command("connecter", { code });
    assert.equal(f.action.visible(f.message()), true);
    assert.equal(f.action.visible(f.message(secret)), false);
    assert.equal(f.action.visible(f.message("Un spoiler ||masqué||")), false);
    assert.equal(f.action.visible(f.message(code)), false);
    assert.equal(f.action.visible(f.message(hidden, { messageId: otherChannel })), false);
    assert.equal(f.action.visible(f.message(hidden, { currentUserId: bob })), false);
    assert.equal(f.action.visible(f.message(hidden, { channelId: otherChannel })), false);
    assert.equal(f.action.visible(f.message(hidden, { message: { id: messageId, channel_id: channel, content: hidden, flags: 1 << 6 } })), false);

    f.action.onPress(f.message(secret));
    f.action.onPress(f.message());
    const preview = f.pages.at(-1);
    assert.equal(preview.spec.sections.some(section => section.type === "code" && section.text === hidden), true);
    assert.deepEqual(f.requests.map(request => request.path), [route]);
    f.press("Envoyer ce texte à Ollama");
    const waiting = f.pages.at(-1);
    const count = f.pages.length;
    assert.equal(preview.revoked, true);
    await until(() => f.toasts.some(text => text.includes("Réponse prête")));
    assert.equal(f.pages.length, count);
    assert.equal(JSON.stringify(waiting.spec).includes(answer), false);
    assert.deepEqual(f.requests.map(request => request.path), [route, post, poll]);
    assert.deepEqual(f.requests[1].body, { turns: [{ role: "user", content: hidden }], temperature: 0.5 });
    assert.deepEqual(f.copied, []);
    assert.equal(f.storage.size, 0);

    f.press("Actualiser");
    assert.equal(waiting.revoked, true);
    assert.equal(f.pages.at(-1).spec.sections.some(section => section.type === "code" && section.text === answer), true);
    f.press("Copier la dernière réponse");
    assert.deepEqual(f.copied, [answer]);
    assert.equal(JSON.stringify([f.pages, f.toasts, f.sheets, f.replies]).includes(code), false);
    assert.deepEqual(f.replies, []);
});

test("slash and native input reject raw credentials and never use the unparsed argument as a prompt", async () => {
    const f = fixture({ input: false });
    f.mount();
    await f.command("connecter", {}, {}, code);
    assert.equal(f.requests.length, 0);
    await f.command("connecter", { code });
    assert.equal(f.pages.at(-1).spec.sections.some(section => section.type === "input"), false);
    await f.command("message", {}, {}, hidden);
    await f.command("message", { texte: code });
    await f.command("message", { texte: secret });
    await f.command("consigne", { texte: secret });
    assert.deepEqual(f.requests.map(request => request.path), [route]);
    assert.deepEqual(f.replies, []);

    f.host.ui.supportsRevocablePageInput = true;
    await f.command("ouvrir");
    const input = f.pages.at(-1).spec.sections.find(section => section.type === "input");
    assert.ok(input);
    input.onSubmit(code);
    assert.deepEqual(f.requests.map(request => request.path), [route]);
    assert.equal(JSON.stringify([f.pages, f.toasts, f.sheets, f.replies]).includes(secret), false);
    assert.equal(JSON.stringify([f.pages, f.toasts, f.sheets, f.replies]).includes(code), false);
});

test("switching accounts while confirming a provider invalidates the consent", async () => {
    const f = fixture();
    f.mount();
    const confirm = deferred();
    f.choice = () => confirm.promise;
    const pairing = f.command("connecter", { code });
    await until(() => f.sheets.length === 1);
    f.switchTo(bob);
    f.switchTo(alice);
    confirm.resolve(0);
    await pairing;
    assert.equal(f.pages.length, 0);
    assert.equal(f.action.visible(f.message()), false);
    await f.command("message", { texte: "Un message après le changement de compte." });
    assert.deepEqual(f.requests.map(request => request.path), [route]);
});

test("account switching cancels the exact in-flight job once and discards stale replies and retained history", async () => {
    const f = fixture({ keepHistory: true });
    f.mount();
    await f.command("connecter", { code });
    const late = deferred();
    const normal = f.response;
    f.response = path => path === poll ? late.promise : normal(path);
    const submitting = f.command("message", { texte: hidden });
    await until(() => f.requests.some(request => request.path === poll));
    const waiting = f.pages.at(-1);
    const oldAction = f.buttons(waiting).find(button => button.label === "Actualiser");
    const notices = f.toasts.length;
    f.switchTo(bob);
    f.switchTo(alice);
    assert.equal(waiting.revoked, true);
    late.resolve(encoded(200, { status: "done", text: answer }));
    await submitting;
    oldAction.onPress();
    assert.deepEqual(f.requests.map(request => request.path), [route, post, poll, cancel]);
    assert.equal(f.requests.at(-1).token === code, true);
    assert.deepEqual(f.requests.at(-1).body, {});
    assert.equal(f.toasts.length, notices);
    assert.equal(f.pages.at(-1), waiting);
    assert.equal(f.storage.size, 0);
    assert.equal(JSON.stringify(f.pages).includes(answer), false);
});

test("unload cancels a late job id without polling or reopening the view", async () => {
    const f = fixture();
    f.mount();
    await f.command("connecter", { code });
    const pending = deferred();
    const normal = f.response;
    f.response = path => path === post ? pending.promise : normal(path);
    const submission = f.command("message", { texte: hidden });
    await until(() => f.requests.some(request => request.path === post));
    const waiting = f.pages.at(-1);
    f.onUnload();
    assert.equal(waiting.revoked, true);
    pending.resolve(encoded(202, { id }));
    await submission;
    assert.deepEqual(f.requests.map(request => request.path), [route, post, cancel]);
    assert.equal(f.pages.at(-1), waiting);
    assert.equal(f.actionRemoved, true);
    assert.equal(f.commandRemoved, true);
});

test("opt-in history is local to the same account, channel and provider, and contains only validated turns", async () => {
    const f = fixture({ keepHistory: true });
    f.mount();
    await f.command("connecter", { code });
    await f.command("message", { texte: "Première question" });
    assert.equal(f.storage.size, 1);
    const [[key, turns]] = f.storage.entries();
    assert.match(key, new RegExp(`${alice}:${channel}:ollama:`));
    assert.equal(key.includes(code), false);
    assert.deepEqual(turns, [{ role: "user", content: "Première question" }, { role: "assistant", content: answer }]);
    f.onUnload();

    const restored = fixture({ keepHistory: true, storage: f.storage });
    restored.mount();
    await restored.command("connecter", { code });
    await restored.command("message", { texte: "Deuxième question" });
    assert.deepEqual(restored.requests.at(-2).body?.turns, [...turns, { role: "user", content: "Deuxième question" }]);
    restored.goTo(otherChannel);
    await restored.command("message", { texte: "Question dans un autre salon" });
    assert.deepEqual(restored.requests.at(-2).body?.turns, [{ role: "user", content: "Question dans un autre salon" }]);
    restored.switchTo(bob);
    await restored.command("connecter", { code });
    await restored.command("message", { texte: "Question d’un autre compte" });
    assert.deepEqual(restored.requests.at(-2).body?.turns, [{ role: "user", content: "Question d’un autre compte" }]);

    restored.advance(31 * 60_000);
    const requestCount = restored.requests.length;
    await restored.command("message", { texte: "Ne pas réutiliser le code expiré" });
    assert.equal(restored.requests.length, requestCount);
    assert.equal(JSON.stringify([...f.storage.entries()]).includes(code), false);
});
