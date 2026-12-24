/* SPDX-License-Identifier: GPL-3.0-or-later */
import assert from "node:assert/strict";
import test from "node:test";
import { registerSilentMessageToggle } from "../silent-message-toggle.mts";

const me = "123456789012345678";
const other = "223456789012345678";
const second = "323456789012345678";

function fixture(mode = "none", auto = true, storage = new Map()) {
    const place = { currentUserId: me, channelId: "423456789012345678" };
    const settings = {};
    const waits = [];
    let schema, control, unload, switchAccount;
    const plugin = registerSilentMessageToggle({
        ui: {
            currentPlace() { return place; },
            addComposerButton(options) {
                control = options;
                return Object.assign(() => { control = null; }, { update(patch) { Object.assign(options, patch); } });
            }
        },
        settings: { define(fields) {
            schema = fields;
            for (const [k, item] of Object.entries(schema)) settings[k] = item.default;
            return settings;
        } },
        storage,
        sleep() { return new Promise(resolve => waits.push(resolve)); },
        onAccountSwitch(fn) { switchAccount = fn; },
        onUnload(fn) { unload = fn; }
    }, { enabled: true, persistState: mode, autoDisable: auto });
    plugin.refresh();
    return {
        place, storage, unload, get control() { return control; },
        waits,
        async tick() { waits.shift()(); await Promise.resolve(); },
        toggle() { control.onPress(place); },
        send(text, context = place) { return plugin.apply(text, context); },
        change(account) { place.currentUserId = account; switchAccount(account); },
        set(key, value) { settings[key] = value; schema[key].onChange?.(value); }
    };
}

test("leaving a channel without sending cancels silent mode even after returning", async () => {
    const f = fixture();
    const home = f.place.channelId;
    assert.equal(f.waits.length, 0);
    f.toggle();
    f.toggle();
    f.toggle();
    assert.equal(f.waits.length, 1);
    f.place.channelId = second;
    await f.tick();
    assert.equal(f.control.tint, null);
    f.place.channelId = home;
    assert.equal(f.send("normal"), "normal");
    assert.equal(f.waits.length, 0);
    f.toggle();
    f.unload();
    await f.tick();
    assert.equal(f.waits.length, 0);
});

test("persistence can be promoted and demoted without losing the armed state or leaking it on restart", async () => {
    const f = fixture("none", false);
    f.toggle();
    f.set("silentMessagePersistence", "restarts");
    f.place.channelId = second;
    await f.tick();
    assert.equal(f.waits.length, 0);
    assert.equal(f.send("ici"), "@silent ici");
    assert.deepEqual([...f.storage.values()], ["1"]);
    f.set("silentMessagePersistence", "channels");
    assert.equal(f.send("ailleurs"), "@silent ailleurs");
    assert.deepEqual([...f.storage.values()], ["0"]);
    f.set("silentMessagePersistence", "none");
    assert.equal(f.send("ici"), "ici");
});

test("one-shot mode skips empty, unsigned and stale drafts, never doubles the prefix", () => {
    const f = fixture();
    f.toggle();
    assert.equal(f.control.backpackId, "SilentMessageToggle");
    assert.ok(f.control.tint);
    assert.equal(f.send(" "), " ");
    assert.equal(f.send("test", {}), "test");
    assert.equal(f.send("test", { ...f.place, channelId: second }), "test");
    assert.equal(f.send("@silent test"), "@silent test");
    assert.equal(f.control.tint, null);
    assert.equal(f.send("test"), "test");
    assert.equal(f.storage.size, 0);
});

test("only explicit cross-channel mode retains the toggle in a second channel", () => {
    for (const mode of ["none", "channels"]) {
        const f = fixture(mode, false);
        f.toggle();
        assert.equal(f.send("ici"), "@silent ici");
        f.place.channelId = second;
        assert.equal(f.send("ailleurs"), mode === "none" ? "ailleurs" : "@silent ailleurs");
        f.change(other);
        assert.equal(f.send("autre compte"), "autre compte");
    }
});

test("restart persistence stores only a per-account boolean and clears it after one accepted message", () => {
    const f = fixture("restarts");
    f.toggle();
    f.unload();
    assert.equal(f.control, null);
    assert.deepEqual([...f.storage.values()], ["1"]);
    const next = fixture("restarts", true, f.storage);
    next.change(other);
    assert.equal(next.send("public"), "public");
    next.change(me);
    assert.equal(next.send("message"), "@silent message");
    assert.deepEqual([...f.storage.values()], ["0"]);
    assert.equal(fixture("restarts", true, f.storage).send("suite"), "suite");
});

test("disable, option changes, stale controls and unload cannot re-arm a message", () => {
    const f = fixture("restarts", false);
    const stale = f.control;
    f.toggle();
    f.set("silentMessagePersistence", "none");
    assert.equal(f.send("normal"), "normal");
    f.toggle();
    f.set("silentMessageToggleEnabled", false);
    assert.equal(f.control, null);
    f.set("silentMessageToggleEnabled", true);
    stale.onPress(f.place);
    assert.equal(f.send("public"), "public");
    f.toggle();
    f.unload();
    assert.equal(f.send("public"), "public");
});
