import assert from "node:assert/strict";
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

function fixture({ consent, load, prepared, apply = "active", restore = [], path = library.url } = {}) {
    let account = acct;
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
        switchTo(id) { account = id; switchAccount(id); },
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
