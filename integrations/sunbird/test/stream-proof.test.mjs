import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import test from "node:test";

import { registerStreamProof } from "../stream-proof.mts";

const acct = "111111111111111111";
const other = "222222222222222222";
const first = "1".padStart(16, "0");
const second = "2".padStart(16, "0");
const library = { url: "https://example.test/a%20b/Midnightcord-Native-Stream-Proof-x64.dll", sha256: "ab".repeat(32) };

function deferred() {
    let finish;
    const promise = new Promise(resolve => { finish = resolve; });
    return { promise, finish };
}

async function flush() {
    for (let i = 0; i < 10; i++) await Promise.resolve();
}

function fixture({ consent, load, prepared, apply = "active", restore = [], path = library.url, strict = false } = {}) {
    let account = acct;
    let foreground = acct;
    let switchAccount;
    let unload;
    let schema;
    let nonce = 0;
    let reserved;
    let applied = false;
    const calls = [];
    const notices = [];
    const prompts = [];
    const restoreResults = [...restore];
    registerStreamProof({
        platform: "windows",
        ...(strict && { discord: { foregroundUser: () => foreground } }),
        native: {
            load(url, sha256) {
                calls.push(["load", url, sha256]);
                return load?.promise ?? Promise.resolve(7);
            },
            call(id, entry, arg) {
                assert.equal(id, 7);
                calls.push([entry, arg]);
                if (entry === "midnightcord_stream_proof_prepare") {
                    assert.equal(reserved, undefined);
                    if (prepared) return prepared;
                    reserved = String(++nonce).padStart(16, "0");
                    return "ready:" + reserved;
                }
                if (arg !== reserved) return "stale";
                if (entry === "midnightcord_stream_proof_apply") {
                    if (apply === "active") applied = true;
                    if (apply === "changed") reserved = undefined;
                    return apply;
                }
                if (entry === "midnightcord_stream_proof_restore") {
                    const value = restoreResults.shift() ?? (applied ? "restored" : "cancelled");
                    if (value !== "restore_failed") {
                        reserved = undefined;
                        applied = false;
                    }
                    return value;
                }
            }
        },
        settings: { define(spec) { schema = spec; } },
        ui: {
            currentPlace: () => ({ currentUserId: account }),
            choose(options) {
                prompts.push(options);
                return consent?.[prompts.length - 1]?.promise ?? Promise.resolve(0);
            },
            toast(text) { notices.push(text); }
        },
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { unload = handler; }
    }, { ...library, url: path });
    return {
        schema, calls, prompts, notices, unload,
        switchTo(id) { account = foreground = id; switchAccount(id); },
        setForeground(id) { foreground = id; },
        protect() { schema.streamProofProtect.onPress(); },
        restore() { schema.streamProofRestore.onPress(); }
    };
}

test("registers native settings without loading or modifying the foreground window", async () => {
    const f = fixture();
    assert.deepEqual(Object.keys(f.schema), ["streamProofProtect", "streamProofRestore"]);
    f.restore();
    f.unload();
    await flush();
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.prompts, []);
});

test("requests consent for the reserved window before applying and restores the exact ticket", async () => {
    const consent = deferred();
    const f = fixture({ consent: [consent] });
    f.protect();
    f.protect();
    await flush();
    assert.deepEqual(f.calls, [
        ["load", library.url, library.sha256],
        ["midnightcord_stream_proof_prepare", undefined]
    ]);
    assert.deepEqual(f.prompts[0].options, ["Protéger la fenêtre Discord", "Annuler"]);
    consent.finish(0);
    await flush();
    assert.deepEqual(f.calls.at(-1), ["midnightcord_stream_proof_apply", first]);
    assert.match(f.notices.at(-1), /exclue/u);
    f.restore();
    assert.deepEqual(f.calls.at(-1), ["midnightcord_stream_proof_restore", first]);
    assert.match(f.notices.at(-1), /rétabli/u);
    f.unload();
});

test("dismissal and account changes revoke a pending ticket before any affinity change", async () => {
    for (const cancel of [(f, gate) => gate.finish(-1), (f, gate) => { f.switchTo(other); gate.finish(0); }]) {
        const gate = deferred();
        const f = fixture({ consent: [gate] });
        f.protect();
        await flush();
        cancel(f, gate);
        await flush();
        assert.deepEqual(f.calls.at(-1), ["midnightcord_stream_proof_restore", first]);
        assert.equal(f.calls.filter(call => call[0] === "midnightcord_stream_proof_apply").length, 0);
        f.unload();
    }
});

test("a late old consent cannot affect the new account's reserved window", async () => {
    const old = deferred();
    const latest = deferred();
    const f = fixture({ consent: [old, latest] });
    f.protect();
    await flush();
    f.switchTo(other);
    f.protect();
    await flush();
    old.finish(0);
    await flush();
    assert.equal(f.calls.filter(call => call[0] === "midnightcord_stream_proof_apply").length, 0);
    latest.finish(0);
    await flush();
    assert.deepEqual(f.calls.at(-1), ["midnightcord_stream_proof_apply", second]);
    f.unload();
    assert.deepEqual(f.calls.at(-1), ["midnightcord_stream_proof_restore", second]);
});

test("the verified foreground account revokes consent before the cached place or switch event updates", async () => {
    const gate = deferred();
    const f = fixture({ strict: true, consent: [gate] });
    f.protect();
    await flush();
    assert.equal(f.prompts.length, 1);
    f.setForeground(other);
    gate.finish(0);
    await flush();
    assert.deepEqual(f.calls, [
        ["load", library.url, library.sha256],
        ["midnightcord_stream_proof_prepare", undefined],
        ["midnightcord_stream_proof_restore", first]
    ]);
});

test("unload during library consent prevents a later foreground probe", async () => {
    const load = deferred();
    const f = fixture({ load });
    f.protect();
    await flush();
    f.unload();
    load.finish(7);
    await flush();
    assert.deepEqual(f.calls, [["load", library.url, library.sha256]]);
});

test("an unreadable or retargeted window never reports an active exclusion", async () => {
    const unavailable = fixture({ prepared: "unavailable" });
    unavailable.protect();
    await flush();
    assert.equal(unavailable.prompts.length, 0);
    assert.match(unavailable.notices.at(-1), /Impossible/u);
    const changed = fixture({ apply: "changed" });
    changed.protect();
    await flush();
    assert.match(changed.notices.at(-1), /changé/u);
    for (const f of [unavailable, changed]) f.unload();
});

test("a failed restore retains its original ticket and prevents another protection", async () => {
    const f = fixture({ restore: ["restore_failed", "restored"] });
    f.protect();
    await flush();
    f.switchTo(other);
    assert.match(f.notices.at(-1), /confirmé/u);
    f.protect();
    await flush();
    assert.equal(f.calls.filter(call => call[0] === "midnightcord_stream_proof_prepare").length, 1);
    f.restore();
    assert.deepEqual(f.calls.at(-1), ["midnightcord_stream_proof_restore", first]);
    assert.match(f.notices.at(-1), /rétabli/u);
    f.unload();
});

test("a missing or unrelated native library never registers settings", () => {
    for (const path of ["http://example.test/Midnightcord-Native-Stream-Proof-x64.dll",
        "https://example.test/Midnightcord-Native-Cursors-x64.dll"]) {
        const f = fixture({ path });
        assert.equal(f.schema, undefined);
        assert.deepEqual(f.calls, []);
    }
});

async function desktopFixture(config) {
    const { outputFiles } = await build({
        entryPoints: ["integrations/sunbird/desktop-suite-entry.mjs"], bundle: true, write: false,
        format: "iife", platform: "neutral", target: "es2020", mainFields: ["main"],
        define: {
            MIDNIGHTCORD_SUNBIRD_PREFERENCES: "{}",
            MIDNIGHTCORD_SUNBIRD_NATIVE_ENTROPY: "null",
            MIDNIGHTCORD_SUNBIRD_NATIVE_STREAM_PROOF: JSON.stringify(config)
        }
    });
    let account = acct;
    let settings;
    let definitions = 0;
    const calls = [];
    const consent = [];
    const accountListeners = [];
    const unloadListeners = [];
    const buttons = [];
    const pages = [];
    runInNewContext(outputFiles[0].text, {
        Uint8Array,
        phoenix: {
            platform: "windows",
            native: {
                async load(url, hash) {
                    calls.push(["load", url, hash]);
                    return 7;
                },
                call(id, entry, arg) {
                    assert.equal(id, 7);
                    calls.push([entry, arg]);
                    if (entry === "midnightcord_stream_proof_prepare") return "ready:" + first;
                    if (entry === "midnightcord_stream_proof_apply") return "active";
                    if (entry === "midnightcord_stream_proof_restore") return "restored";
                    assert.fail("Unexpected library entry");
                }
            },
            settings: {
                define(schema) {
                    definitions++;
                    settings = schema;
                    return Object.fromEntries(Object.entries(schema).map(([key, spec]) => [key, spec.default]));
                }
            },
            ui: {
                addComposerButton(options) { buttons.push(options); return () => {}; },
                addMessageAction() { return () => {}; },
                openPage(options) { pages.push(options); return { close() {} }; },
                async showSheet() { assert.fail("StreamProof uses the native confirmation"); },
                copy() { assert.fail("StreamProof does not access the clipboard"); },
                currentPlace: () => ({ currentUserId: account }),
                choose(options) {
                    const gate = deferred();
                    consent.push({ options, ...gate });
                    return gate.promise;
                }
            },
            onAccountSwitch(listener) { accountListeners.push(listener); },
            onUnload(listener) { unloadListeners.push(listener); }
        }
    });
    assert.equal(definitions, 1, "StreamProof shares Midnightcord's native settings page");
    return {
        settings, calls, consent, pages, buttons,
        switchAccount(next) { account = next; for (const listener of accountListeners) listener(next); },
        unload() { for (const listener of unloadListeners) listener(); }
    };
}

test("the desktop bundle only offers StreamProof when its native library is configured", async () => {
    const stock = await desktopFixture(null);
    assert.equal(stock.settings.streamProofProtect, undefined);
    assert.equal(stock.settings.streamProofRestore, undefined);
    const configured = await desktopFixture(library);
    assert.equal(configured.settings.streamProofProtect.type, "button");
    assert.equal(configured.settings.streamProofRestore.type, "button");
    assert.deepEqual(configured.calls, []);
    assert.deepEqual(configured.consent, []);
    configured.unload();
    stock.unload();
});

test("Backpack and settings share one StreamProof approval and the account change restores it", async () => {
    const f = await desktopFixture(library);
    f.buttons.find(({ label }) => label === "Backpack").onPress({ currentUserId: acct });
    const actions = f.pages.at(-1).sections.flatMap(section => section.buttons ?? []);
    const protect = actions.find(button => button.label === f.settings.streamProofProtect.title);
    const restore = actions.find(button => button.label === f.settings.streamProofRestore.title);
    assert.ok(protect && restore, "Backpack offers both native actions");

    protect.onPress();
    f.settings.streamProofProtect.onPress();
    await flush();
    assert.deepEqual(f.calls, [
        ["load", library.url, library.sha256],
        ["midnightcord_stream_proof_prepare", undefined]
    ]);
    assert.equal(f.consent.length, 1);
    f.consent[0].finish(0);
    await flush();
    assert.deepEqual(f.calls.at(-1), ["midnightcord_stream_proof_apply", first]);
    f.switchAccount(other);
    assert.deepEqual(f.calls.at(-1), ["midnightcord_stream_proof_restore", first]);
    const frozen = f.calls.length;
    restore.onPress();
    f.unload();
    assert.equal(f.calls.length, frozen);
});
