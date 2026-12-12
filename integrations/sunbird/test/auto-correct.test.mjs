/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import test from "node:test";

import { registerAutoCorrect } from "../auto-correct.mts";

const account = "123456789012345678";
const channel = "223456789012345678";
const other = "323456789012345678";
const job = "a".repeat(32);
const original = "Bonjor je sui en route.";
const corrected = "Bonjour, je suis en route.";
const applyLabel = "Appliquer au prochain envoi";
const keepLabel = "Garder le texte original";
const flush = () => new Promise(resolve => setImmediate(resolve));

function deferred() {
    let resolve;
    const promise = new Promise(settle => { resolve = settle; });
    return { resolve, promise };
}

function fixture({ enabled = true, providerName = "groq", supportClose = true, defaults = {} } = {}) {
    const place = { currentUserId: account, channelId: channel };
    const pages = [];
    const requests = [];
    const sheets = [];
    const buttons = [];
    const copies = [];
    const sleeps = [];
    const notices = [];
    const scopes = [];
    const settings = {};
    let clock = 0;
    let linked = true;
    let choice = 0;
    let answer = corrected;
    let queuedStart;
    let closed = 0;
    let updates = 0;
    let interceptor, changeAccount, unload, schema;
    const provider = {
        provider: providerName, model: "fixture-model",
        origin: {
            groq: "https://api.groq.com",
            ollama: "http://127.0.0.1:11434",
            openai: "https://api.openai.com"
        }[providerName]
    };
    const host = {
        settings: { define(spec) {
            schema = spec;
            for (const [key, definition] of Object.entries(spec)) settings[key] = definition.default;
            return settings;
        } },
        messages: { onSend(handler) { interceptor = handler; return () => { closed++; }; } },
        ui: {
            currentPlace: () => ({ ...place }),
            supportsRevocablePageOnClose: supportClose,
            async showSheet(options) { sheets.push(options); return choice; },
            openRevocablePage(options) {
                const page = { ...options, revoked: false };
                pages.push(page);
                return { revoke() { page.revoked = true; page.onClose(); } };
            },
            addComposerButton(options) {
                buttons.push(options);
                return Object.assign(() => { options.removed = true; }, {
                    update(update) { updates++; Object.assign(options, update); }
                });
            },
            copy: text => copies.push(text),
            toast: text => notices.push(text)
        },
        sleep(ms) {
            const wait = deferred();
            sleeps.push({ ms, ...wait });
            return wait.promise;
        },
        onAccountSwitch(handler) { changeAccount = handler; },
        onUnload(handler) { unload = handler; }
    };
    const descriptor = registerAutoCorrect(host, scope => {
        scopes.push(scope);
        if (!linked) return;
        return {
            provider,
            isCurrent: () => linked,
            async start(payload) {
                requests.push(["start", payload]);
                return queuedStart ? await queuedStart.promise : { status: 202, payload: { id: job } };
            },
            async read(id) {
                requests.push(["read", id]);
                return { status: 200, payload: { status: "done", text: answer } };
            },
            async cancel(id) { requests.push(["cancel", id]); }
        };
    }, { enabled, ...defaults }, () => clock);
    descriptor?.refresh();

    return {
        buttons, copies, descriptor, notices, pages, requests, sheets, scopes, sleeps,
        get schema() { return schema; },
        answer(text) { answer = text; },
        choice(value) { choice = value; },
        disconnect() { linked = false; },
        clock(ms) { clock = ms; },
        changePlace(values) { Object.assign(place, values); },
        switchTo(account) { place.currentUserId = account; changeAccount(); },
        set(key, value) { settings[key] = value; schema[key].onChange(); },
        queueStart() { queuedStart = deferred(); return queuedStart; },
        closed: () => closed,
        updates: () => updates,
        unload() { unload(); },
        send(text = original, context = { currentUserId: null, channelId: channel }) { return interceptor(text, context); },
        async activate() { schema.autoCorrectSession.onPress(); await flush(); },
        last: () => pages.at(-1),
        click(label, page = pages.at(-1)) {
            const button = page?.sections.at(-1)?.buttons.find(item => item.label === label);
            assert.ok(button, "Missing " + label);
            button.onPress();
        }
    };
}

test("native settings enable the module separately from temporary and provider-specific consent", async () => {
    const f = fixture({ enabled: false, defaults: { language: "fr", aggressiveness: "medium", isActive: true } });
    assert.equal(f.schema.autoCorrectLanguage.default, "fr");
    assert.equal(f.schema.autoCorrectAggressiveness.default, "medium");
    assert.deepEqual(f.schema.autoCorrectLanguage.options.map(option => option.value), ["en", "fr", "es", "de", "it", "pt"]);
    assert.deepEqual(f.schema.autoCorrectAggressiveness.options.map(option => option.value), ["low", "medium", "high"]);
    await f.activate();
    assert.equal(f.send(), undefined);
    assert.deepEqual(f.sheets, []);
    assert.deepEqual(f.scopes, []);
    assert.deepEqual(f.buttons, []);
    f.set("autoCorrectEnabled", true);
    assert.equal(f.buttons[0].backpackId, "AutoCorrect");
    assert.equal(f.send(), undefined);
    f.choice(1);
    await f.activate();
    assert.match(f.sheets[0].text, /Groq recevra le texte sur ses serveurs, hors de cet appareil/u);
    assert.deepEqual(f.scopes, [{ account, channel }]);
    assert.deepEqual(f.requests, []);
    assert.equal(f.send(), undefined);
    f.choice(0);
    f.buttons[0].onPress();
    await flush();
    assert.ok(f.updates());
    assert.equal(f.buttons[0].label, "Mettre AutoCorrect en pause");
    assert.deepEqual(f.requests, []);
    assert.equal(f.send(), false);
    await flush();
    assert.deepEqual(f.requests.map(([step]) => step), ["start", "read"]);
    assert.deepEqual(f.requests[0][1].turns, [{ role: "user", content: original }]);
    assert.equal(f.requests[0][1].temperature, 0);
    assert.match(f.requests[0][1].system, /Français.*small clarity improvements/u);
    assert.equal(f.last().sections[1].text, corrected);
});

test("one preview requires an explicit corrected send decision and an exact user retry", async () => {
    const f = fixture();
    await f.activate();
    assert.equal(f.send(), false);
    assert.equal(f.send(), false);
    await flush();
    assert.equal(f.send(), false);
    f.click(applyLabel);
    assert.equal(f.last().revoked, true);
    assert.equal(f.send(original, { currentUserId: other, channelId: channel }), undefined);
    assert.equal(f.send(original, { channelId: other }), undefined);
    assert.equal(f.send(), corrected);
    assert.equal(f.send(), false, "the permission is consumed by a single retry");
    await flush();
    assert.equal(f.requests.filter(([step]) => step === "start").length, 2);
});

test("declining a correction or closing its preview permits one unchanged retry", async () => {
    for (const dismiss of [f => f.click(keepLabel), f => f.last().onClose()]) {
        const f = fixture();
        await f.activate();
        assert.equal(f.send(), false);
        await flush();
        dismiss(f);
        assert.equal(f.send(), undefined);
        assert.equal(f.send(), false);
        await flush();
        assert.equal(f.requests.filter(([step]) => step === "start").length, 2);
    }
});

test("editing the text invalidates confirmation even when the new text is not eligible", async () => {
    const f = fixture();
    await f.activate();
    assert.equal(f.send(), false);
    await flush();
    f.click(applyLabel);
    assert.equal(f.send("See https://example.invalid"), undefined);
    assert.equal(f.send(), false);
    await flush();
    assert.equal(f.requests.filter(([step]) => step === "start").length, 2);
});

test("Ollama disclosure and copy action handle a cleared draft without an automatic send", async () => {
    const f = fixture({ providerName: "ollama" });
    await f.activate();
    assert.match(f.sheets[0].text, /Ollama utilisant le Cloud peut le transférer/u);
    assert.equal(f.send(), false);
    await flush();
    f.click("Copier et utiliser la correction");
    assert.deepEqual(f.copies, [corrected]);
    assert.equal(f.send(corrected), undefined, "already-approved exact clipboard text passes unchanged");
    assert.deepEqual(f.requests.map(([step]) => step), ["start", "read"]);
    assert.equal(f.send(corrected), false, "clipboard approval is single-use");
    await flush();
});

test("markup, mentions, private links, commands and detected secrets are never submitted to either provider", async () => {
    for (const providerName of ["groq", "ollama"]) {
        const f = fixture({ providerName });
        await f.activate();
        for (const unsafe of [
            "Mot de passe = abc", "Correct this password: fixture", "Ticket " + "ghp_" + "Z8x1".repeat(9),
            "Use mca1." + "Z".repeat(43), "Dis-le à @everyone", "Regarde <#223456789012345678>",
            "https://example.invalid/path", "example.invalid", "||texte masqué||", "Bonjour `code`",
            "/kicker membre", "Un [lien](destination)", "x".repeat(4_001)
        ]) assert.equal(f.send(unsafe), undefined, unsafe.slice(0, 40));
        assert.deepEqual(f.requests, []);
        assert.deepEqual(f.pages, []);
    }
});

test("invalid answers fall back to the original without offering a rewritten send", async () => {
    for (const answer of ["Correction: " + corrected, "@everyone le contenu", "Mot de passe = abc", "Regarde example.invalid", original]) {
        const f = fixture();
        f.answer(answer);
        await f.activate();
        assert.equal(f.send(), false);
        await flush();
        assert.doesNotMatch(f.last().sections[1].text, /Bonjour, je suis/u);
        assert.equal(f.last().sections.at(-1).buttons.some(button => button.label === applyLabel), false);
        f.click(keepLabel);
        assert.equal(f.send(), undefined);
    }
});

test("switching accounts while the job starts cancels it after its job id arrives", async () => {
    const f = fixture();
    await f.activate();
    const start = f.queueStart();
    assert.equal(f.send(), false);
    const progress = f.last();
    f.switchTo(other);
    start.resolve({ status: 202, payload: { id: job } });
    await flush();
    assert.equal(progress.revoked, true);
    assert.equal(f.pages.length, 1);
    assert.deepEqual(f.requests.map(([step]) => step), ["start", "cancel"]);
    assert.equal(f.send(), undefined);
});

test("channel change, expiry, provider disconnection and new settings revoke a preview", async () => {
    for (const invalidate of [
        f => f.changePlace({ channelId: other }), f => f.clock(30_001), f => f.disconnect(),
        f => f.set("autoCorrectAggressiveness", "high")
    ]) {
        const f = fixture();
        await f.activate();
        assert.equal(f.send(), false);
        await flush();
        const preview = f.last();
        invalidate(f);
        f.click(applyLabel, preview);
        f.sleeps.find(entry => entry.ms === 1_000).resolve();
        await flush();
        assert.equal(preview.revoked, true);
        assert.deepEqual(f.copies, []);
    }
});

test("a failed start permits the original retry and disabling clears native controls", async () => {
    const f = fixture();
    await f.activate();
    const start = f.queueStart();
    assert.equal(f.send(), false);
    start.resolve({ status: 409 });
    await flush();
    f.click(keepLabel);
    assert.equal(f.send(), undefined);
    f.set("autoCorrectEnabled", false);
    assert.equal(f.buttons[0].removed, true);
    assert.equal(f.send(), undefined);
    f.unload();
    assert.equal(f.closed(), 1);
});

test("requires a page that can be revoked and a supported companion provider", async () => {
    const legacy = fixture({ supportClose: false });
    assert.equal(legacy.descriptor, undefined);
    assert.deepEqual(legacy.buttons, []);

    const f = fixture({ providerName: "openai" });
    await f.activate();
    assert.equal(f.send(), undefined);
    assert.deepEqual(f.requests, []);
    assert.deepEqual(f.sheets, []);
});
