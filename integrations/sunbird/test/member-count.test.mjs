/*
 * Tests for Midnightcord's native MemberCount tooltip.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import test from "node:test";

import { registerMemberCount } from "../member-count.mts";

const home = "100000000000000001";
const other = "100000000000000002";
const guild = "200000000000000001";
const secondGuild = "200000000000000002";
const ttl = 5 * 60_000;

function response(id, members = 1289, online = 187) {
    return { status: 200, ok: true, text: () => JSON.stringify({
        id, approximate_member_count: members, approximate_presence_count: online
    }) };
}

async function flush() {
    await new Promise(resolve => setImmediate(resolve));
}

function fixture({ defaults = {}, account = home, noAccountApi = false, noLatest = false, get } = {}) {
    const calls = [];
    const redraws = [];
    const timers = [];
    const specs = [];
    let tooltip, switched, unload;
    let activeGuild;
    let now = 0;
    let settingsValue;
    let removed = 0;
    const host = {
        settings: {
            define(schema) {
                specs.push(schema);
                settingsValue = schema.memberCountToolTip.default;
                return { get memberCountToolTip() { return settingsValue; } };
            }
        },
        ui: {
            currentPlace: noAccountApi ? undefined : () => ({ currentUserId: account }),
            addServerTooltip(options) {
                tooltip = options.render;
                return Object.assign(() => { removed++; tooltip = undefined; }, {
                    update(id) {
                        redraws.push(id);
                        if (id !== undefined) options.render({ guildId: id });
                    },
                    isLatest: noLatest ? undefined : id => id === activeGuild
                });
            }
        },
        discord: {
            async get(path) {
                calls.push(path);
                return get ? get(path) : response(path.split("/").at(-1).split("?")[0]);
            }
        },
        sleep(delay) { return new Promise(resolve => timers.push({ delay, resolve })); },
        onAccountSwitch(listener) { switched = listener; },
        onUnload(listener) { unload = listener; }
    };
    registerMemberCount(host, defaults, () => now);
    return {
        calls, redraws, specs, timers,
        get removed() { return removed; },
        advance(ms) { now += ms; },
        leave() { activeGuild = undefined; },
        render(id) {
            activeGuild = id;
            return tooltip?.({ guildId: id });
        },
        async wake(delay = 400) {
            const index = timers.findIndex(timer => timer.delay === delay);
            assert.notEqual(index, -1, `missing timer for ${delay} ms`);
            timers.splice(index, 1)[0].resolve();
            await flush();
        },
        change(value) { settingsValue = value; specs[0].memberCountToolTip.onChange(); },
        foreground(id) { account = id; },
        switchTo(id) { switched(id); },
        unload() { unload(); }
    };
}

test("requires foreground proof and the native tooltip capabilities", () => {
    const noIdentity = fixture({ noAccountApi: true });
    assert.equal(noIdentity.specs.length, 0);
    assert.equal(noIdentity.render(guild), undefined);
    assert.deepEqual(noIdentity.calls, []);

    const noHoverContext = fixture({ noLatest: true });
    assert.equal(noHoverContext.removed, 1);
    assert.equal(noHoverContext.render(guild), undefined);
    assert.deepEqual(noHoverContext.calls, []);
});

test("matches the Classic tooltip option only after the standalone plugin is enabled", async () => {
    for (const defaults of [{ enabled: false }, { toolTip: false }]) {
        const f = fixture({ defaults });
        assert.equal(f.specs[0].memberCountToolTip.default, false);
        assert.equal(f.render(guild), undefined);
        assert.deepEqual(f.timers, []);
        f.change(true);
        assert.equal(f.render(guild), undefined);
        await f.wake();
        assert.equal(f.render(guild), "≈ 1\u202f289 membres · ≈ 187 en ligne");
    }
    const selected = fixture();
    assert.equal(selected.specs[0].memberCountToolTip.default, true);
    assert.deepEqual(selected.calls, []);
    assert.deepEqual(selected.timers, []);
});

test("coalesces repeated renders and only reads the guild whose native tooltip settled", async () => {
    const f = fixture();
    assert.equal(f.render(guild), undefined);
    assert.equal(f.render(guild), undefined);
    assert.equal(f.timers.length, 1);
    f.render(secondGuild);
    assert.deepEqual(f.calls, []);
    await f.wake();
    assert.deepEqual(f.calls, []);
    await f.wake();
    assert.deepEqual(f.calls, [`/guilds/${secondGuild}?with_counts=true`]);
    assert.deepEqual(f.redraws, [secondGuild]);
    assert.equal(f.render(secondGuild), "≈ 1\u202f289 membres · ≈ 187 en ligne");
    assert.equal(f.timers.some(timer => timer.delay === 400), false);
});

test("rejects foreign/malformed responses and labels only verified approximate counts", async () => {
    const anomaly = fixture({ get: () => response(secondGuild) });
    anomaly.render(guild);
    await anomaly.wake();
    assert.equal(anomaly.render(guild), undefined);
    assert.equal(anomaly.calls.length, 1);

    const zero = fixture({ get: () => response(guild, 1, 0) });
    zero.render(guild);
    await zero.wake();
    assert.equal(zero.render(guild), "≈ 1 membre · ≈ 0 en ligne");

    const missingOnline = fixture({ get: () => response(guild, 142, "not a count") });
    missingOnline.render(guild);
    await missingOnline.wake();
    assert.equal(missingOnline.render(guild), "≈ 142 membres");

    const badTotal = fixture({ get: () => response(guild, -1, 0) });
    badTotal.render(guild);
    await badTotal.wake();
    assert.equal(badTotal.render(guild), undefined);

    const malformed = fixture({ get: () => ({ status: 200, ok: true, text: () => "{" }) });
    malformed.render(guild);
    await malformed.wake();
    assert.equal(malformed.render(guild), undefined);
});

test("the cache expires without polling or carrying previous-account results", async () => {
    const f = fixture();
    f.render(guild);
    await f.wake();
    assert.equal(f.render(guild), "≈ 1\u202f289 membres · ≈ 187 en ligne");
    f.advance(ttl - 1);
    assert.match(f.render(guild), /membres/);
    f.advance(1);
    await f.wake(ttl);
    assert.equal(f.calls.length, 1);
    assert.equal(f.redraws.at(-1), guild);
    assert.equal(f.timers.some(timer => timer.delay === 400), false);

    f.render(guild);
    await f.wake();
    assert.equal(f.calls.length, 2);
    f.switchTo(other);
    assert.equal(f.render(guild), undefined);
    assert.equal(f.timers.some(timer => timer.delay === 400), false);
    f.foreground(other);
    assert.equal(f.render(guild), undefined);
    await f.wake();
    assert.equal(f.calls.length, 3);
});

test("ignores an in-flight reply before reading its body when the hover or account changes", async () => {
    let finish;
    let staleBodiesRead = 0;
    const staleResponse = { status: 200, ok: true, text() { staleBodiesRead++; return "{}"; } };
    const f = fixture({ get: () => new Promise(resolve => { finish = resolve; }) });
    f.render(guild);
    await f.wake();
    assert.equal(f.calls.length, 1);
    f.switchTo(other);
    f.foreground(other);
    f.render(secondGuild);
    finish(staleResponse);
    await flush();
    await f.wake();
    assert.equal(f.calls.length, 2);
    f.leave();
    finish(staleResponse);
    await flush();
    assert.equal(staleBodiesRead, 0);
    assert.deepEqual(f.redraws, [undefined]);
});

test("fail-closed surfaces do not dispatch for malformed or inactive guild/account contexts", async () => {
    for (const account of [null, "example", "100000000000000001\n"]) {
        const f = fixture({ account });
        assert.equal(f.render(guild), undefined);
        assert.deepEqual(f.timers, []);
    }
    const f = fixture();
    f.render("effects?with_counts=true");
    assert.deepEqual(f.timers, []);
    f.render(guild);
    f.leave();
    await f.wake();
    assert.deepEqual(f.calls, []);

    f.render(guild);
    f.change(false);
    await f.wake();
    assert.equal(f.removed, 1);
    assert.deepEqual(f.calls, []);
    f.change(true);
    f.render(guild);
    f.unload();
    await f.wake();
    assert.equal(f.removed, 2);
    assert.deepEqual(f.calls, []);
});

test("a rate limit for one guild prevents repeated reads of other guilds during cooldown", async () => {
    let finish;
    let bodiesRead = 0;
    const limited = { status: 429, ok: false, text() { bodiesRead++; return "{}"; } };
    const f = fixture({ get: () => new Promise(resolve => { finish = resolve; }) });
    f.render(guild);
    await f.wake();
    assert.equal(f.calls.length, 1);
    f.render(secondGuild);
    finish(limited);
    await flush();
    await f.wake();
    assert.equal(f.calls.length, 1);
    assert.equal(bodiesRead, 0);
    assert.deepEqual(f.timers, []);
    f.advance(60_000);
    f.render(secondGuild);
    await f.wake();
    assert.equal(f.calls.length, 2);
    finish(limited);
    await flush();
});

test("clears native rows evicted from the bounded per-account cache without re-reading them", async () => {
    const f = fixture();
    for (let index = 0; index <= 128; index++) {
        f.render(String(BigInt(guild) + BigInt(index)));
        await f.wake();
    }
    assert.equal(f.calls.length, 129);
    assert.deepEqual(f.redraws.slice(-2), [guild, String(BigInt(guild) + 128n)]);
    assert.equal(f.timers.some(timer => timer.delay === 400), false);
    assert.equal(f.render(guild), undefined);
    await f.wake();
    assert.equal(f.calls.at(-1), `/guilds/${guild}?with_counts=true`);
});
