/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import { registerGameActivityToggle } from "../game-activity-toggle.mts";

const account = "123456789012345678";
const other = "223456789012345678";
const show = "Afficher mon activité de jeu";
const hide = "Masquer mon activité de jeu";
const unknown = "Vérifier l’activité de jeu";

function fixture({ optedIn = true, initial = false, oldIcon = false, supported = true, startAccount = account } = {}) {
    const settings = { gameActivityToggleEnabled: optedIn, gameActivityToggleOldIcon: oldIcon };
    const game = new Map([[account, initial], [other, true]]);
    const reads = [], writes = [], buttons = [], notices = [];
    let schema, foreground = startAccount, switched, unload, readGate, writeGate, forceRefusal = false;
    const module = registerGameActivityToggle({
        settings: { define(spec) { schema = spec; return settings; } },
        ui: {
            currentPlace: () => ({ currentUserId: foreground }),
            ...(supported && {
                async gameActivityForForeground(actor) {
                    reads.push(actor);
                    const gate = readGate;
                    readGate = undefined;
                    if (gate) await gate;
                    if (foreground !== actor) throw new Error("account changed");
                    return game.get(actor);
                },
                async setGameActivityForForeground(actor, expected, enabled) {
                    writes.push({ actor, expected, enabled });
                    const gate = writeGate;
                    writeGate = undefined;
                    if (gate) await gate;
                    if (forceRefusal || foreground !== actor || game.get(actor) !== expected) return false;
                    game.set(actor, enabled);
                    return true;
                }
            }),
            addAccountButton(options) {
                const state = { ...options, updates: [], removed: false };
                buttons.push(state);
                return Object.assign(() => { state.removed = true; }, {
                    update(patch) { state.updates.push(patch); Object.assign(state, patch); }
                });
            },
            toast: text => notices.push(text)
        },
        onAccountSwitch(listener) { switched = listener; },
        onUnload(listener) { unload = listener; }
    }, { enabled: optedIn, oldIcon });
    const button = () => buttons.at(-1);
    return {
        module, schema, game, reads, writes, buttons, notices, button, unload,
        enable(enabled) { settings.gameActivityToggleEnabled = enabled; schema.gameActivityToggleEnabled.onChange(); },
        chooseOld(enabled) { settings.gameActivityToggleOldIcon = enabled; schema.gameActivityToggleOldIcon.onChange(); },
        move(actor) { foreground = actor; switched(actor); },
        refuse() { forceRefusal = true; },
        waitRead(gate) { readGate = gate; },
        waitWrite(gate) { writeGate = gate; },
        async press(context = { currentUserId: null }) {
            button()?.onPress(context);
            await setImmediate();
        }
    };
}

test("an opted-in native account-row button reflects activity and performs verified CAS writes", async () => {
    const f = fixture();
    assert.equal(f.module.title, "GameActivityToggle");
    assert.equal(f.schema.gameActivityToggleEnabled.default, true);
    assert.equal(f.button().label, unknown);
    await setImmediate();
    assert.equal(f.button().label, show);
    assert.notEqual(f.button().tint, null);
    assert.match(f.button().icon, /mask/u);
    assert.deepEqual(f.reads, [account]);
    assert.deepEqual(f.writes, []);
    await f.press();
    assert.deepEqual(f.writes, [{ actor: account, expected: false, enabled: true }]);
    assert.deepEqual(f.reads, [account, account, account]);
    assert.equal(f.game.get(account), true);
    assert.equal(f.button().label, hide);
    assert.equal(f.button().tint, null);
    assert.doesNotMatch(f.button().icon, /mask/u);
    await f.press();
    assert.deepEqual(f.writes.at(-1), { actor: account, expected: true, enabled: false });
    assert.equal(f.button().label, show);
    assert.deepEqual(f.notices, ["Activité de jeu affichée.", "Activité de jeu masquée."]);
});

test("supports the Classic icon option without mutating activity", async () => {
    const f = fixture({ oldIcon: true });
    await setImmediate();
    const classic = f.button().icon;
    assert.equal(f.schema.gameActivityToggleOldIcon.default, true);
    assert.equal(f.button().tint, null);
    f.chooseOld(false);
    assert.notEqual(f.button().icon, classic);
    assert.notEqual(f.button().tint, null);
    f.chooseOld(true);
    assert.equal(f.button().icon, classic);
    assert.equal(f.button().tint, null);
    assert.deepEqual(f.writes, []);
});

test("an out-of-date visual refreshes on click without unexpectedly toggling", async () => {
    const f = fixture();
    await setImmediate();
    assert.equal(f.button().label, show);
    f.game.set(account, true);
    await f.press();
    assert.equal(f.button().label, hide);
    assert.deepEqual(f.writes, []);
    assert.match(f.notices[0], /changé/u);
    await f.press();
    assert.deepEqual(f.writes, [{ actor: account, expected: true, enabled: false }]);
});

test("a change during CAS shows the fresh state and is never retried", async () => {
    const f = fixture();
    await setImmediate();
    const gate = Promise.withResolvers();
    f.waitWrite(gate.promise);
    await f.press();
    f.game.set(account, true);
    gate.resolve();
    await setImmediate();
    assert.deepEqual(f.writes, [{ actor: account, expected: false, enabled: true }]);
    assert.equal(f.button().label, hide);
    assert.match(f.notices[0], /pas pu être appliqué/u);
});

test("missed initial state is refreshed by the button and malformed states never enable sharing", async () => {
    const f = fixture({ initial: "false" });
    await setImmediate();
    assert.equal(f.button().label, unknown);
    f.game.set(account, false);
    await f.press();
    assert.deepEqual(f.writes, []);
    assert.equal(f.button().label, show);
    await f.press();
    assert.equal(f.game.get(account), true);
    assert.equal(f.writes.length, 1);
});

test("foreground change resets state immediately and stale or foreign button events cannot write", async () => {
    const f = fixture();
    await setImmediate();
    const gate = Promise.withResolvers();
    f.waitRead(gate.promise);
    await f.press({ currentUserId: account });
    f.move(other);
    assert.equal(f.button().label, unknown);
    await setImmediate();
    assert.equal(f.button().label, hide);
    gate.resolve();
    await setImmediate();
    await f.press({ currentUserId: account });
    assert.deepEqual(f.writes, []);
    await f.press({ currentUserId: other });
    assert.deepEqual(f.writes, [{ actor: other, expected: true, enabled: false }]);
    assert.equal(f.game.get(account), false);
});

test("two rapid presses cannot overlap the checked native write", async () => {
    const f = fixture();
    await setImmediate();
    const gate = Promise.withResolvers();
    f.waitWrite(gate.promise);
    await f.press();
    await f.press();
    await f.press();
    assert.equal(f.writes.length, 1);
    gate.resolve();
    await setImmediate();
    assert.equal(f.button().label, hide);
});

test("disabled or unsupported hosts install no buttons and old callbacks are revoked", async () => {
    const f = fixture({ optedIn: false });
    assert.deepEqual(f.buttons, []);
    assert.deepEqual(f.reads, []);
    f.enable(true);
    await setImmediate();
    const previous = f.button();
    f.enable(false);
    assert.equal(previous.removed, true);
    f.enable(true);
    await setImmediate();
    previous.onPress({ currentUserId: account });
    await setImmediate();
    assert.deepEqual(f.writes, []);
    const current = f.button();
    f.unload();
    assert.equal(current.removed, true);
    current.onPress({ currentUserId: account });
    await setImmediate();
    assert.deepEqual(f.writes, []);
    const unsupported = fixture({ supported: false });
    assert.equal(unsupported.module, undefined);
    assert.deepEqual(unsupported.buttons, []);
});

test("read refusal while confirming a write leaves the visual unknown", async () => {
    const f = fixture();
    await setImmediate();
    const gate = Promise.withResolvers();
    f.waitWrite(gate.promise);
    await f.press();
    const failed = Promise.withResolvers();
    f.waitRead(failed.promise);
    gate.resolve();
    await setImmediate();
    failed.reject(new Error("state unavailable"));
    await setImmediate();
    assert.equal(f.button().label, unknown);
    assert.equal(f.writes.length, 1);
    assert.equal(f.game.get(account), true);
    assert.match(f.notices[0], /Impossible de vérifier/u);
});