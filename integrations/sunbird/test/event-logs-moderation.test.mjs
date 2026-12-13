/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { registerEventLogsModeration } from "../event-logs-moderation.mts";
import { registerEventLogsTimeline } from "../event-logs-timeline.mts";
import { logCacheKey } from "../message-log-cache-scope.mts";

const account = "123456789012345678";
const owner = "223456789012345678";
const guild = "323456789012345678";
const channel = "423456789012345678";
const otherChannel = "523456789012345678";
const role = "623456789012345678";
const target = "723456789012345678";
const clockStart = Date.parse("2026-12-12T12:00:00Z");
const discordEpoch = 1_420_070_400_000;
const snowflakeAt = time => (BigInt(time - discordEpoch) << 22n).toString();
const tick = () => new Promise(resolve => setImmediate(resolve));
const privateReason = "RAISON PRIVÉE À NE JAMAIS AFFICHER";

function payload(action, at, patch = {}, users = [{ id: target, username: "Camille" }]) {
    return { audit_log_entries: [{ id: snowflakeAt(at), target_id: target, action_type: action, user_id: owner,
        reason: privateReason, changes: [{ key: "private" }], ...patch }], users };
}

function fixture(t, { scopedRead = true, revocable = true, permission = "128" } = {}) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    const put = {};
    for (const table of ["meta", "channels", "guilds", "members"]) {
        db.exec("CREATE TABLE " + table + " (k TEXT PRIMARY KEY NOT NULL, v BLOB NOT NULL) WITHOUT ROWID");
        const insert = db.prepare("INSERT OR REPLACE INTO " + table + " (k, v) VALUES (?, ?)");
        put[table] = (key, value) => insert.run(key, Buffer.from(JSON.stringify(value)));
    }
    const uiPlace = { currentUserId: account, channelId: channel, guildId: guild };
    const queries = [], requests = [], pages = [], sheets = [], waits = [], notifications = [], switches = [], unloads = [];
    let clock = clockStart;
    let choose = async () => 0;
    const actions = new Map([
        [20, payload(20, clockStart - 3_000)],
        [22, payload(22, clockStart - 1_000)],
        [23, payload(23, clockStart - 2_000)]
    ]);
    const statuses = new Map();
    const settings = {};
    let beforeResponse, readResponse;
    const host = {
        settings: { define(schema) { Object.assign(settings, schema); } },
        stores: { async sql(query, ...args) {
            queries.push(args);
            return db.prepare(query).all(Object.fromEntries(args.map((val, i) => [String(i + 1), val])));
        } },
        discord: {
            get() { assert.fail("Unscoped Discord API must never be used"); },
            ...(scopedRead && { async getForForeground(id, path) {
                requests.push({ id, path });
                const action = Number(/action_type=(\d+)/u.exec(path)?.[1]);
                await beforeResponse?.(action);
                const status = statuses.get(action) ?? 200;
                return { status, ok: status === 200, text() {
                    readResponse?.();
                    return JSON.stringify(actions.get(action));
                } };
            } })
        },
        sleep(ms) {
            const wait = Promise.withResolvers();
            waits.push({ ms, ...wait });
            return wait.promise;
        },
        onAccountSwitch(fn) { switches.push(fn); },
        onUnload(fn) { unloads.push(fn); },
        ui: {
            currentPlace() { return { ...uiPlace }; },
            ...(revocable && { supportsRevocablePageOnClose: true }),
            openRevocablePage(spec) {
                const page = { ...spec, revoked: false };
                pages.push(page);
                return { revoke() { page.revoked = true; page.onClose(); } };
            },
            showSheet(spec) { sheets.push(spec); return choose(spec); },
            toast(text) { notifications.push(text); }
        }
    };
    const module = registerEventLogsModeration(host, () => clock);
    t.after(() => { for (const unload of unloads) unload(); });
    function setGuild(permissions = permission, patch = {}) {
        put.guilds(guild.padStart(20, "0"), {
            properties: { id: guild, owner_id: owner },
            roles: { [guild]: { id: guild, permissions: "0" }, [role]: { id: role, permissions } }, ...patch
        });
    }
    function setMember(patch = {}) {
        put.members(logCacheKey(guild, account), { user_id: account, guild_id: guild, roles: [role], ...patch });
    }
    function setChannel(patch = {}) {
        put.channels(logCacheKey(guild, channel), { id: channel, guild_id: guild, type: 0, ...patch });
    }
    function setOwner(id = account) { put.meta("me", { id }); }
    setOwner();
    setChannel();
    setGuild();
    setMember();
    return {
        module, host, settings, pages, sheets, queries, requests, uiPlace, notifications, waits,
        setOwner, setGuild, setMember, setChannel,
        status(action, status) { statuses.set(action, status); },
        replace(action, value) { actions.set(action, value); },
        holdResponse(fn) { beforeResponse = fn; },
        onText(fn) { readResponse = fn; },
        decide(next) { choose = next; },
        advance(ms) { clock += ms; },
        open() { settings.eventLogsModerationOpen.onPress(); },
        switchTo(id) { uiPlace.currentUserId = id; for (const fn of switches) fn(id); },
        latest() { return pages.at(-1); },
        action(label) {
            const button = pages.at(-1).sections.flatMap(section => section.buttons ?? []).find(button => button.label === label);
            assert.ok(button, label);
            button.onPress();
        }
    };
}

test("reads only confirmed, narrowly bounded kicks, bans and unbans from the foreground server", async t => {
    const f = fixture(t);
    assert.deepEqual(f.requests, []);
    assert.deepEqual(f.queries, []);
    assert.equal(await f.module.timeline(account), undefined);
    f.open();
    await tick();
    assert.equal(f.sheets.length, 1);
    assert.deepEqual(f.requests, [20, 22, 23].map(action => ({
        id: account, path: `/guilds/${guild}/audit-logs?action_type=${action}&limit=10`
    })));
    assert.ok(f.queries.every(args => args[0] === account && args[2] === channel && args[3] === guild));
    const rendered = f.latest().sections.filter(row => row.type === "text");
    assert.deepEqual(rendered.map(row => row.title), ["Bannissement", "Bannissement levé", "Expulsion"]);
    assert.match(rendered[0].text, /^Camille · 2026-12-12T11:59:59\.000Z$/u);
    assert.doesNotMatch(JSON.stringify(rendered), new RegExp(privateReason + "|" + owner + "|" + target, "u"));

    const snapshot = await f.module.timeline(account);
    assert.deepEqual(snapshot.rows.map(row => row.title), ["Bannissement", "Bannissement levé", "Expulsion"]);
    assert.equal(await snapshot.verify(), true);
    assert.equal(f.requests.length, 3);

    const latest = f.latest();
    registerEventLogsTimeline(f.host, [f.module.timeline]);
    f.settings.eventLogsTimelineOpen.onPress();
    await tick();
    assert.equal(f.latest().title, "Journal des événements");
    assert.match(f.latest().sections[0].text, /^Modération du serveur · Camille/u);
    assert.equal(f.requests.length, 3);
    f.setGuild("0");
    assert.equal(await snapshot.verify(), false);
    assert.equal(latest.revoked, true);
});

test("requires an exact guild cache and current moderator rights before opening any permission sheet", async t => {
    for (const invalid of ["owner", "hidden", "channel", "member", "role", "permission", "missing", "duplicate"]) {
        await t.test(invalid, async subtest => {
            const f = fixture(subtest);
            if (invalid === "owner") f.setOwner(owner);
            else if (invalid === "hidden") f.setChannel({ flags: 1 << 17 });
            else if (invalid === "channel") f.uiPlace.channelId = otherChannel;
            else if (invalid === "member") f.setMember({ user_id: owner });
            else if (invalid === "role") f.setGuild("16");
            else if (invalid === "permission") f.setGuild("0128");
            else if (invalid === "missing") f.setMember({ roles: [target] });
            else f.setGuild("128", { roles: [{ id: guild, permissions: "0" }, { id: role, permissions: "128" }, { id: role, permissions: "128" }] });
            f.open();
            await tick();
            assert.deepEqual(f.requests, []);
            assert.deepEqual(f.sheets, []);
            assert.deepEqual(f.pages, []);
            assert.match(f.notifications[0], /autorisation/u);
        });
    }
});

test("allows a proven administrator or owner, asks confirmation and respects API permission denial", async t => {
    const admin = fixture(t, { permission: "8" });
    admin.decide(async () => 1);
    admin.module.buttons[0].onPress();
    await tick();
    assert.equal(admin.sheets.length, 1);
    assert.deepEqual(admin.requests, []);
    const guildOwner = fixture(t, { permission: "0" });
    guildOwner.setGuild("0", { properties: { id: guild, owner_id: account } });
    guildOwner.status(22, 403);
    guildOwner.open();
    await tick();
    assert.equal(guildOwner.requests.length, 2);
    assert.equal(guildOwner.pages.length, 0);
    assert.equal(await guildOwner.module.timeline(account), undefined);
});

test("filters and caps the displayed payload, abandons malformed action lists, and never tries unscoped calls", async t => {
    for (const malformed of [
        payload(22, clockStart - 1_000),
        payload(20, clockStart - 1_000, { target_id: null }),
        payload(20, clockStart + 60_000),
        { ...payload(20, clockStart - 1_000), audit_log_entries: Array(11).fill({}) },
        { ...payload(20, clockStart - 1_000), users: Array(21).fill({}) }
    ]) {
        const f = fixture(t);
        f.replace(20, malformed);
        f.open();
        await tick();
        assert.equal(f.requests.length, 1);
        assert.equal(f.pages.length, 0);
    }
    assert.equal(fixture(t, { scopedRead: false }).module, undefined);
    assert.equal(fixture(t, { revocable: false }).module, undefined);
});

test("discards pending audit replies on account, selected channel, or refresh-page dismissal", async t => {
    for (const lost of ["account", "channel", "dismissed"]) {
        await t.test(lost, async subtest => {
            const f = fixture(subtest);
            if (lost === "dismissed") { f.open(); await tick(); }
            const result = Promise.withResolvers();
            f.holdResponse(() => result.promise);
            f.onText(() => assert.fail("Stale audit data was inspected"));
            if (lost === "dismissed") f.action("Actualiser depuis Discord");
            else f.open();
            await tick();
            assert.equal(f.requests.length, lost === "dismissed" ? 4 : 1);
            if (lost === "account") { f.switchTo(owner); f.switchTo(account); }
            else if (lost === "channel") f.uiPlace.channelId = otherChannel;
            else f.latest().onClose();
            result.resolve();
            await tick();
            assert.equal(f.pages.length, lost === "dismissed" ? 1 : 0);
        });
    }
});

test("revokes cached summaries at their original expiry and requires a fresh action to fetch again", async t => {
    const f = fixture(t);
    f.open();
    await tick();
    const snapshot = await f.module.timeline(account);
    assert.equal(snapshot.current(), true);
    f.advance(5 * 60_000);
    f.waits[0].resolve();
    await tick();
    assert.equal(snapshot.current(), false);
    assert.equal(f.latest().revoked, true);
    assert.equal(await f.module.timeline(account), undefined);
    assert.equal(f.requests.length, 3);
});
