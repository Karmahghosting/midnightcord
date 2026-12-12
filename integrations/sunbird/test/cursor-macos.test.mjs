import assert from "node:assert/strict";
import test from "node:test";

import { registerCursorMacOs } from "../cursor-macos.mts";

const acct = "111111111111111111";
const other = "222222222222222222";
const library = { url: "https://example.test/dll/midnightcord-native-cursors-x64.dll", sha256: "ab".repeat(32) };
const first = "1".padStart(32, "0");
const second = "2".padStart(32, "0");

function deferred() {
    let finish;
    const promise = new Promise(resolve => { finish = resolve; });
    return { promise, finish };
}

async function flush() {
    for (let i = 0; i < 10; i++) await Promise.resolve();
}

function fixture({ consent, load, startStatus, route = [], stopStatus = "cancelled", loseForegroundOnReady = false, loseForegroundOnStart = false } = {}) {
    const calls = [];
    const notices = [];
    const sleeps = [];
    const replies = [...route];
    let account = acct;
    let switchAccount;
    let unload;
    let schema;
    let next = 0;
    let lease;
    let restoring = false;
    const values = {};
    registerCursorMacOs({
        platform: "windows",
        native: {
            load(url, sha256) {
                calls.push(["load", url, sha256]);
                return load?.promise ?? Promise.resolve(7);
            },
            call(id, entry, arg) {
                assert.equal(id, 7);
                calls.push([entry, arg]);
                if (entry === "midnightcord_cursor_start") {
                    assert.equal(lease, undefined);
                    if (startStatus) return startStatus;
                    lease = String(++next).padStart(32, "0");
                    if (loseForegroundOnStart) account = other;
                    return "preparing:" + lease;
                }
                assert.equal(arg, lease);
                if (entry === "midnightcord_cursor_poll") {
                    if (restoring) {
                        restoring = false;
                        lease = undefined;
                        return "restored";
                    }
                    const status = replies.shift() ?? "preparing";
                    if (status === "ready" && loseForegroundOnReady) account = other;
                    return status;
                }
                if (entry === "midnightcord_cursor_arm") return "applying";
                if (entry === "midnightcord_cursor_stop") {
                    restoring = stopStatus === "restoring";
                    if (!restoring) lease = undefined;
                    return stopStatus;
                }
            }
        },
        settings: {
            define(spec) {
                schema = spec;
                for (const [key, value] of Object.entries(spec)) values[key] = value.default;
                return values;
            }
        },
        ui: {
            currentPlace: () => ({ currentUserId: account }),
            choose(options) {
                assert.equal(options.options[0], "Appliquer pour cette session");
                assert.match(options.message, /toutes les applications/u);
                return consent?.promise ?? Promise.resolve(0);
            },
            toast(message) { notices.push(message); }
        },
        sleep(duration) {
            const wait = deferred();
            sleeps.push({duration, finish: wait.finish});
            return wait.promise;
        },
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { unload = handler; }
    }, library);
    return {
        schema, values, calls, notices, unload,
        change(key, value) { values[key] = value; schema[key].onChange(); },
        switchTo(id) { account = id; switchAccount(id); },
        press() { schema.cursorMacOsApply.onPress(); },
        restore() { schema.cursorMacOsRestore.onPress(); },
        async tick(duration = 40) {
            const index = sleeps.findIndex(sleep => sleep.duration === duration);
            assert.notEqual(index, -1, "expected a pending sleep for " + duration);
            sleeps.splice(index, 1)[0].finish();
            await flush();
        }
    };
}

test("registers native settings without loading or applying anything by default", async () => {
    const f = fixture();
    assert.equal(f.schema.cursorMacOsEnabled.default, false);
    assert.deepEqual(f.schema.cursorMacOsStyle.options.map(option => option.value),
        ["modern_shadow", "modern_no_shadow", "classic_shadow", "classic_no_shadow"]);
    assert.deepEqual(f.schema.cursorMacOsSize.options.map(option => option.value), ["normal", "large", "xl"]);
    f.press();
    f.restore();
    f.unload();
    await flush();
    assert.deepEqual(f.calls, []);
});

test("arms a confirmed variant only after READY and restores it using the button", async () => {
    const f = fixture({ route: ["preparing", "ready", "applying", "active"], stopStatus: "restoring" });
    f.change("cursorMacOsEnabled", true);
    f.change("cursorMacOsStyle", "classic_no_shadow");
    f.change("cursorMacOsSize", "xl");
    assert.deepEqual(f.calls, []);
    f.press();
    f.press();
    await flush();
    assert.deepEqual(f.calls, [["load", library.url, library.sha256], ["midnightcord_cursor_start", "classic_no_shadow/xl"]]);
    await f.tick();
    assert.deepEqual(f.calls.at(-1), ["midnightcord_cursor_poll", first]);
    await f.tick();
    assert.deepEqual(f.calls.at(-1), ["midnightcord_cursor_arm", first]);
    assert.deepEqual(f.notices, []);
    await f.tick();
    await f.tick();
    assert.match(f.notices.at(-1), /appliqués/u);
    f.restore();
    assert.deepEqual(f.calls.at(-1), ["midnightcord_cursor_stop", first]);
    await f.tick(250);
    assert.match(f.notices.at(-1), /restauré/u);
    f.unload();
});

test("cancellation and account changes invalidate the native confirmation and loaded handle", async () => {
    const consent = deferred();
    const f = fixture({ consent });
    f.change("cursorMacOsEnabled", true);
    f.press();
    f.switchTo(other);
    consent.finish(0);
    await flush();
    assert.deepEqual(f.calls, []);
    f.unload();

    const load = deferred();
    const g = fixture({ load });
    g.change("cursorMacOsEnabled", true);
    g.press();
    await flush();
    assert.equal(g.calls.length, 1);
    g.unload();
    load.finish(7);
    await flush();
    assert.deepEqual(g.calls, [["load", library.url, library.sha256]]);
});

test("the old approval never arms after disable, account switch or unload", async () => {
    for (const invalidate of [f => f.change("cursorMacOsEnabled", false), f => f.switchTo(other), f => f.unload()]) {
        const f = fixture({ route: ["ready"] });
        f.change("cursorMacOsEnabled", true);
        f.press();
        await flush();
        invalidate(f);
        await f.tick();
        assert.equal(f.calls.filter(call => call[0] === "midnightcord_cursor_arm").length, 0);
        assert.equal(f.calls.filter(call => call[0] === "midnightcord_cursor_poll").length, 0);
        assert.deepEqual(f.calls.at(-1), ["midnightcord_cursor_stop", first]);
    }
});

test("revokes the native ticket if the account changes before start returns", async () => {
    const f = fixture({ loseForegroundOnStart: true });
    f.change("cursorMacOsEnabled", true);
    f.press();
    await flush();
    assert.deepEqual(f.calls.slice(-2), [["midnightcord_cursor_start", "modern_shadow/normal"], ["midnightcord_cursor_stop", first]]);
    f.unload();
});

test("rejects READY when foreground scope changes synchronously during poll", async () => {
    const f = fixture({ route: ["ready"], loseForegroundOnReady: true });
    f.change("cursorMacOsEnabled", true);
    f.press();
    await flush();
    await f.tick();
    assert.deepEqual(f.calls.slice(-2), [["midnightcord_cursor_poll", first], ["midnightcord_cursor_stop", first]]);
    f.unload();
});

test("keeps restoration exclusive and only the new approval can arm after release", async () => {
    const f = fixture({ route: ["ready", "active"], stopStatus: "restoring" });
    f.change("cursorMacOsEnabled", true);
    f.press();
    await flush();
    f.switchTo(other);
    f.press();
    await flush();
    assert.equal(f.calls.filter(call => call[0] === "midnightcord_cursor_start").length, 1);
    await f.tick(250);
    f.press();
    await flush();
    await f.tick(); // old account's sleep finishes after the new approval exists
    assert.deepEqual(f.calls.at(-1), ["midnightcord_cursor_start", "modern_shadow/normal"]);
    await f.tick();
    assert.deepEqual(f.calls.at(-1), ["midnightcord_cursor_arm", second]);
    f.unload();
});

test("preparation has a bounded timeout and closes its exact ticket", async () => {
    const f = fixture();
    f.change("cursorMacOsEnabled", true);
    f.press();
    await flush();
    for (let index = 0; index < 250; index++) await f.tick();
    assert.deepEqual(f.calls.at(-1), ["midnightcord_cursor_stop", first]);
    assert.equal(f.calls.filter(call => call[0] === "midnightcord_cursor_arm").length, 0);
    assert.match(f.notices.at(-1), /délai/u);
});

test("rejects an active response received before an authorization to arm", async () => {
    const f = fixture({ route: ["active"] });
    f.change("cursorMacOsEnabled", true);
    f.press();
    await flush();
    await f.tick();
    assert.deepEqual(f.calls.at(-1), ["midnightcord_cursor_stop", first]);
    assert.doesNotMatch(f.notices.at(-1), /appliqués/u);
});

test("does not claim activation if Windows could not prepare the isolated worker", async () => {
    const f = fixture({ startStatus: "unavailable" });
    f.change("cursorMacOsEnabled", true);
    f.press();
    await flush();
    assert.match(f.notices.at(-1), /indisponible/u);
    assert.deepEqual(f.calls.at(-1), ["midnightcord_cursor_start", "modern_shadow/normal"]);
    f.unload();
});
