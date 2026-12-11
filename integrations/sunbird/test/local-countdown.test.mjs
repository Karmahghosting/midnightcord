/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import test from "node:test";

import { registerLocalCountdown } from "../local-countdown.mts";

function fixture(enabled = true) {
    let command;
    let switchAccount;
    let unload;
    let isEnabled = enabled;
    const timers = [];
    const module = registerLocalCountdown({
        commands: { register(registered) { command = registered; } },
        sleep(milliseconds) {
            assert.equal(milliseconds, 1_000);
            return new Promise(resolve => timers.push(resolve));
        },
        onAccountSwitch(callback) { switchAccount = callback; },
        onUnload(callback) { unload = callback; }
    }, () => isEnabled);
    return {
        command, module, switchAccount, unload, timers,
        setEnabled(value) {
            isEnabled = value;
            if (!value) module.cancel();
        },
        run(duration, channelId = "123") {
            const replies = [];
            const done = command.execute("ignored raw command text", {
                channelId,
                options: { duree: duration },
                reply(reply) { replies.push(reply); return "local-id"; }
            });
            return { replies, done };
        },
        async tick() {
            const resolve = timers.shift();
            assert.equal(typeof resolve, "function");
            resolve();
            await Promise.resolve();
        }
    };
}

test("registers an opt-in tool with a bounded integer duration and posts only local replies", async () => {
    assert.equal(registerLocalCountdown({}, () => false), undefined);
    const tool = fixture(false);
    assert.equal(tool.command.name, "midnightcord-compte-a-rebours");
    assert.deepEqual(tool.command.options.map(({ type, required, minValue, maxValue }) => [type, required, minValue, maxValue]), [
        ["integer", true, 1, 10]
    ]);
    assert.match(tool.run(3).replies[0], /Active MoreCommands/);
    assert.deepEqual(tool.run(3, null).replies, []);
    assert.equal(tool.timers.length, 0);

    tool.setEnabled(true);
    for (const invalid of ["2", undefined, 0, 1.5, 11]) {
        assert.match(tool.run(invalid).replies[0], /durée entière/);
    }
    const countdown = tool.run(3);
    assert.deepEqual(countdown.replies, ["Compte à rebours · 3…"]);
    assert.match(tool.run(1).replies[0], /déjà en cours/);
    await tool.tick();
    await tool.tick();
    assert.deepEqual(countdown.replies, ["Compte à rebours · 3…", "2…", "1…"]);
    await tool.tick();
    assert.equal(await countdown.done, undefined);
    assert.deepEqual(countdown.replies, ["Compte à rebours · 3…", "2…", "1…", "🎉 Go !"]);
    assert.equal(tool.timers.length, 0);
});

test("cancels old replies on switch, disable, and unload without clearing a newer countdown", async () => {
    const tool = fixture();
    const old = tool.run(1);
    tool.switchAccount("next-account");
    const current = tool.run(1);
    await tool.tick();
    await old.done;
    assert.deepEqual(old.replies, ["Compte à rebours · 1…"]);
    assert.match(tool.run(2).replies[0], /déjà en cours/);
    await tool.tick();
    await current.done;
    assert.deepEqual(current.replies, ["Compte à rebours · 1…", "🎉 Go !"]);

    const disabled = tool.run(2);
    tool.setEnabled(false);
    tool.setEnabled(true);
    await tool.tick();
    await disabled.done;
    assert.deepEqual(disabled.replies, ["Compte à rebours · 2…"]);

    const unloaded = tool.run(3);
    tool.unload();
    await tool.tick();
    await unloaded.done;
    assert.deepEqual(unloaded.replies, ["Compte à rebours · 3…"]);
    assert.deepEqual(tool.run(1).replies, []);
    assert.equal(tool.timers.length, 0);
});
