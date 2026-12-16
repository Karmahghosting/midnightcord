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
const actionTypes = [20, 22, 23, 24, 30, 31, 32];
const exportTitle = "Exporter le journal de modération";

function payload(action, at, patch = {}, users = [{ id: target, username: "Camille" }]) {
    return { audit_log_entries: [{ id: snowflakeAt(at), target_id: target, action_type: action, user_id: owner,
        reason: privateReason, changes: [{ key: "private" }], ...patch }], users };
}

function fixture(t, { scopedRead = true, revocable = true, permission = "128", save = false } = {}) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    const put = {};
    for (const table of ["meta", "channels", "guilds", "members"]) {
        db.exec("CREATE TABLE " + table + " (k TEXT PRIMARY KEY NOT NULL, v BLOB NOT NULL) WITHOUT ROWID");
        const insert = db.prepare("INSERT OR REPLACE INTO " + table + " (k, v) VALUES (?, ?)");
        put[table] = (key, value) => insert.run(key, Buffer.from(JSON.stringify(value)));
    }
    const uiPlace = { currentUserId: account, channelId: channel, guildId: guild };
    const queries = [], requests = [], pages = [], sheets = [], waits = [], notifications = [], switches = [], unloads = [], saves = [];
    let clock = clockStart;
    let choose = async () => 0;
    let saveFile = async () => "saved";
    const actions = new Map([
        [20, payload(20, clockStart - 3_000)],
        [22, payload(22, clockStart - 1_000)],
        [23, payload(23, clockStart - 2_000)],
        ...actionTypes.slice(3).map(action => [action, { audit_log_entries: [], users: [] }])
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
            ...(save && {
                async offerFileDownload(file) {
                    saves.push({ filename: file.filename, text: new TextDecoder().decode(file.data), bytes: file.data });
                    return saveFile();
                }
            }),
            toast(text) { notifications.push(text); }
        }
    };
    const module = registerEventLogsModeration(host, () => clock);
    t.after(() => { for (const unload of unloads) unload(); });
    function setGuild(permissions = permission, patch = {}) {
        put.guilds(guild.padStart(20, "0"), {
            properties: { id: guild, owner_id: owner },
            roles: { [guild]: { id: guild, permissions: "1024" }, [role]: { id: role, permissions } }, ...patch
        });
    }
    function setMember(patch = {}) {
        put.members(logCacheKey(guild, account), { user_id: account, guild_id: guild, roles: [role], ...patch });
    }
    function setChannel(patch = {}) {
        put.channels(logCacheKey(guild, channel), { id: channel, guild_id: guild, type: 0, permission_overwrites: [], ...patch });
    }
    function setOwner(id = account) { put.meta("me", { id }); }
    setOwner();
    setChannel();
    setGuild();
    setMember();
    return {
        module, host, settings, pages, sheets, queries, requests, uiPlace, notifications, waits, saves,
        setOwner, setGuild, setMember, setChannel,
        status(action, status) { statuses.set(action, status); },
        replace(action, value) { actions.set(action, value); },
        holdResponse(fn) { beforeResponse = fn; },
        onText(fn) { readResponse = fn; },
        decide(next) { choose = next; },
        holdSave(next) { saveFile = next; },
        advance(ms) { clock += ms; },
        open() { settings.eventLogsModerationOpen.onPress(); },
        switchTo(id) { uiPlace.currentUserId = id; for (const fn of switches) fn(id); },
        latest() { return pages.at(-1); },
        hasAction(label) { return pages.at(-1).sections.some(section => section.buttons?.some(button => button.label === label)); },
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
    assert.deepEqual(f.requests, actionTypes.map(action => ({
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
    assert.equal(f.requests.length, actionTypes.length);

    const latest = f.latest();
    registerEventLogsTimeline(f.host, [f.module.timeline]);
    f.settings.eventLogsTimelineOpen.onPress();
    await tick();
    assert.equal(f.latest().title, "Journal des événements");
    assert.match(f.latest().sections[0].text, /^Modération du serveur · Camille/u);
    assert.equal(f.requests.length, actionTypes.length);
    f.setGuild("0");
    assert.equal(await snapshot.verify(), false);
    assert.equal(latest.revoked, true);
});

test("native TXT export contains only the reviewed moderation summaries in their displayed order", async t => {
    const f = fixture(t, { save: true });
    const kicks = Array.from({ length: 5 }, (_, index) =>
        payload(20, clockStart - 4000 - index).audit_log_entries[0]);
    f.replace(20, { audit_log_entries: kicks, users: [{ id: target, username: "Camille" }] });
    f.replace(24, {
        audit_log_entries: [memberUpdate(8000, [{ key: timeoutKey, new_value: timeoutUntil }])],
        users: [{ id: target, username: "Camille" }]
    });
    f.open();
    await tick();
    f.action("Plus anciens");
    await tick();
    assert.equal(f.latest().sections.filter(row => row.title).length, 2);
    f.action(exportTitle);
    await tick();
    assert.match(f.sheets.at(-1).text, /toutes les pages du journal/u);
    assert.equal(f.saves.length, 1);
    const [{ filename, text, bytes }] = f.saves;
    assert.equal(filename, "midnightcord_moderation_2026-12-12.txt");
    const lines = text.trimEnd().split("\r\n");
    assert.equal(lines.length, 8);
    assert.equal(lines[0], "2026-12-12T11:59:59.000Z\tBannissement\tCamille");
    assert.equal(lines.at(-1), "2026-12-12T11:59:52.000Z\tExclusion temporaire appliquée\tCamille · Échéance enregistrée 2026-12-12T12:30:00.000Z");
    assert.doesNotMatch(text, new RegExp([privateReason, owner, target, guild, account, channel, ...kicks.map(row => row.id)].join("|"), "u"));
    assert.ok(bytes.every(value => value === 0));
    assert.equal(f.requests.length, actionTypes.length, "local export does not fetch another audit page");
    assert.match(f.notifications.at(-1), /Journal de modération exporté/u);

    const unavailable = fixture(t);
    unavailable.open();
    await tick();
    assert.equal(unavailable.hasAction(exportTitle), false);
    const empty = fixture(t, { save: true });
    for (const action of actionTypes) empty.replace(action, { audit_log_entries: [], users: [] });
    empty.open();
    await tick();
    assert.equal(empty.hasAction(exportTitle), false);
});

test("requires a fresh exact account, visible page and moderator rights before opening the native save dialog", async t => {
    for (const reason of ["cancel", "role lost", "channel hidden", "navigation", "account switched", "page closed", "expired"]) {
        await t.test(reason, async subtest => {
            const f = fixture(subtest, { save: true });
            f.open();
            await tick();
            const approval = Promise.withResolvers();
            f.decide(() => approval.promise);
            f.action(exportTitle);
            f.action(exportTitle);
            await tick();
            assert.equal(f.sheets.filter(sheet => sheet.title === exportTitle).length, 1);
            if (reason === "role lost") f.setGuild("0");
            else if (reason === "channel hidden") f.setChannel({ hidden: true });
            else if (reason === "navigation") f.uiPlace.channelId = otherChannel;
            else if (reason === "account switched") { f.switchTo(owner); f.switchTo(account); }
            else if (reason === "page closed") f.latest().onClose();
            else if (reason === "expired") f.advance(5 * 60_000);
            approval.resolve(reason === "cancel" ? 1 : 0);
            await tick();
            assert.deepEqual(f.saves, []);
            assert.equal(f.requests.length, actionTypes.length);
            if (reason === "role lost" || reason === "channel hidden") assert.equal(f.latest().revoked, true);
        });
    }
});

test("one native save remains in flight and its result is suppressed after scope revocation", async t => {
    const f = fixture(t, { save: true });
    const saving = Promise.withResolvers();
    f.holdSave(() => saving.promise);
    f.open();
    await tick();
    f.action(exportTitle);
    await tick();
    f.action(exportTitle);
    f.action("Actualiser depuis Discord");
    await tick();
    assert.equal(f.saves.length, 1);
    assert.equal(f.requests.length, actionTypes.length);
    f.setGuild("0");
    saving.resolve("saved");
    await tick();
    assert.doesNotMatch(f.notifications.join("\n"), /exporté/u);
    assert.equal(f.latest().revoked, true);
});

test("requires an exact guild cache and current moderator rights before opening any permission sheet", async t => {
    for (const invalid of ["owner", "hidden", "deleted", "channel", "member", "pending", "role", "permission", "missing", "duplicate", "overwrite", "fabricated-audit"]) {
        await t.test(invalid, async subtest => {
            const f = fixture(subtest);
            if (invalid === "owner") f.setOwner(owner);
            else if (invalid === "hidden") f.setChannel({ flags: 1 << 17 });
            else if (invalid === "deleted") f.setChannel({ deleted: true });
            else if (invalid === "channel") f.uiPlace.channelId = otherChannel;
            else if (invalid === "member") f.setMember({ user_id: owner });
            else if (invalid === "pending") f.setMember({ pending: true });
            else if (invalid === "role") f.setGuild("16");
            else if (invalid === "permission") f.setGuild("0128");
            else if (invalid === "missing") f.setMember({ roles: [target] });
            else if (invalid === "duplicate") f.setGuild("128", { roles: [
                { id: guild, permissions: "1024" }, { id: role, permissions: "128" }, { id: role, permissions: "128" }
            ] });
            else if (invalid === "overwrite") f.setChannel({ permission_overwrites: [{ id: account, type: 1, allow: "0", deny: "1024" }] });
            else {
                f.setGuild("0");
                f.setChannel({ permission_overwrites: [{ id: account, type: 1, allow: "128", deny: "0" }] });
            }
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
            assert.equal(f.requests.length, lost === "dismissed" ? actionTypes.length + 1 : 1);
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
    assert.equal(f.requests.length, actionTypes.length);
});

const timeoutKey = "communication_disabled_until";
const timeoutUntil = "2026-12-12T12:30:00+00:00";
const timeoutChangedUntil = "2026-12-12T12:20:00.000000+00:00";

function memberUpdate(offset, changes, targetId = target) {
    return payload(24, clockStart - offset, { changes, target_id: targetId }).audit_log_entries[0];
}

test("classifies only verified server member timeout changes in the native journal and unified feed", async t => {
    const f = fixture(t);
    const records = [
        memberUpdate(6_000, [{ key: timeoutKey, new_value: timeoutUntil }]),
        memberUpdate(5_000, [{ key: "nick", new_value: "NOM MUNICIPAL PRIVÉ" },
            { key: timeoutKey, old_value: timeoutUntil, new_value: timeoutChangedUntil }]),
        memberUpdate(4_000, [{ key: timeoutKey, old_value: timeoutChangedUntil }]),
        memberUpdate(3_500, [{ key: timeoutKey, new_value: timeoutUntil }], account),
        memberUpdate(7_000, [{ key: "nick", old_value: "AUTRE MODIFICATION", new_value: "NOM CONFIDENTIEL" }])
    ];
    f.replace(24, { audit_log_entries: records, users: [{ id: owner, username: "Modérateur privé" }, { id: target, username: "Camille" }] });
    f.open();
    await tick();
    assert.match(f.sheets[0].text, /exclusions temporaires/u);
    assert.deepEqual(f.requests[3], { id: account, path: `/guilds/${guild}/audit-logs?action_type=24&limit=10` });
    const rendered = f.latest().sections.filter(row => row.type === "text");
    assert.deepEqual(rendered.slice(3).map(row => row.title), [
        "Exclusion temporaire levée", "Échéance de l’exclusion modifiée", "Exclusion temporaire appliquée"
    ]);
    assert.match(rendered[4].text, /Camille · Échéance enregistrée 2026-12-12T12:20:00\.000Z/u);
    assert.match(rendered[3].text, /^Camille · 2026-12-12T11:59:56\.000Z$/u);
    assert.doesNotMatch(JSON.stringify(rendered), /PRIVÉ|CONFIDENTIEL|MODIFICATION|Modérateur/u);

    const snapshot = await f.module.timeline(account);
    assert.deepEqual(snapshot.rows.slice(3).map(row => row.title), rendered.slice(3).map(row => row.title));
    assert.equal(snapshot.rows[4].detail, "Camille · Échéance enregistrée 2026-12-12T12:20:00.000Z");
    assert.equal(await snapshot.verify(), true);
    assert.equal(f.requests.length, actionTypes.length);
    f.setGuild("0");
    assert.equal(await snapshot.verify(), false);
});

test("ignores unrelated, ambiguous, expired or out-of-range audit changes without losing the other journal categories", async t => {
    const f = fixture(t);
    const variants = [
        [{ key: timeoutKey }],
        [{ key: timeoutKey, old_value: "2026-12-12T11:30:00.000Z", new_value: null }],
        [{ key: timeoutKey, old_value: "hier", new_value: timeoutUntil }],
        [{ key: timeoutKey, old_value: timeoutUntil, new_value: timeoutUntil }],
        [{ key: timeoutKey, new_value: "2027-01-30T12:30:00.000Z" }],
        [{ key: timeoutKey, new_value: timeoutUntil }, { key: timeoutKey, new_value: timeoutChangedUntil }],
        [{ key: "nick", new_value: "NOM PRIVÉ" }]
    ];
    f.replace(24, { audit_log_entries: variants.map((changes, i) => memberUpdate(5_000 + i, changes)),
        users: [{ id: target, username: "Camille" }] });
    f.open();
    await tick();
    assert.deepEqual(f.latest().sections.filter(row => row.type === "text").map(row => row.title),
        ["Bannissement", "Bannissement levé", "Expulsion"]);
});

const oldRole = "823456789012345678";
const createdRole = "923456789012345678";
const foreignRole = "103456789012345678";
const privateName = "https://private.example/secure";

function roleRecord(action, offset, targetId, changes) {
    return payload(action, clockStart - offset, { changes, target_id: targetId }).audit_log_entries[0];
}

test("classifies verified guild-role changes and adds only safe confirmed summaries to the unified view", async t => {
    const f = fixture(t);
    f.setGuild("128", { roles: [
        { id: guild, permissions: "1024", name: "@everyone" },
        { id: role, permissions: "128", name: "Archivistes" },
        { id: createdRole, permissions: "0", name: "Lecteurs" }
    ] });
    const data = (audit_log_entries) => ({ audit_log_entries, users: [{ id: owner, username: "Modérateur confidentiel" }] });
    f.replace(30, data([
        roleRecord(30, 7_000, createdRole, [{ key: "name", new_value: "Lecteurs" }, { key: "permissions", new_value: "8" }]),
        roleRecord(30, 7_500, foreignRole, [{ key: "name", new_value: "HORS CACHE" }])
    ]));
    f.replace(31, data([
        roleRecord(31, 6_000, role, [{ key: "name", old_value: "ANCIEN NOM", new_value: "Archivistes" }]),
        roleRecord(31, 5_000, role, [{ key: "name", old_value: "NOM RÉVOLU", new_value: "NOM DIFFÉRENT DU CACHE" }]),
        roleRecord(31, 4_000, role, [{ key: "permissions", old_value: "0", new_value: "8" }, { key: "icon", new_value: privateName }]),
        roleRecord(31, 8_000, role, [
            { key: "name", old_value: "NOM RÉVOLU", new_value: privateName },
            { key: "name", new_value: "DEUXIÈME VALEUR" }
        ])
    ]));
    f.replace(32, data([roleRecord(32, 500, oldRole, [{ key: "name", old_value: "DÉTAIL SUPPRIMÉ" }])]));
    f.open();
    await tick();
    assert.match(f.sheets[0].text, /changements de rôles/u);
    assert.deepEqual(f.requests.slice(-3).map(({ path }) => path), [30, 31, 32].map(action =>
        "/guilds/" + guild + "/audit-logs?action_type=" + action + "&limit=10"));
    const snapshot = await f.module.timeline(account);
    assert.equal(snapshot.category, "moderation");
    assert.equal(snapshot.guildId, guild);
    const roleRows = snapshot.rows.filter(row => row.title.startsWith("Rôle"));
    assert.deepEqual(roleRows.map(({ title, detail }) => [title, detail]), [
        ["Rôle supprimé", undefined], ["Rôle modifié", "Archivistes"], ["Rôle renommé", undefined],
        ["Rôle renommé", "Archivistes"], ["Rôle créé", "Lecteurs"], ["Rôle créé", undefined], ["Rôle modifié", undefined]
    ]);
    const rendered = f.latest().sections.filter(row => row.type === "text");
    assert.equal(rendered[0].title, "Rôle supprimé");
    assert.equal(rendered[0].text, "2026-12-12T11:59:59.500Z");
    assert.doesNotMatch(JSON.stringify({ rendered, roleRows }), /HORS CACHE|CONFIDENTIEL|PRIVÉE|Modérateur|ANCIEN NOM|RÉVOLU|DIFFÉRENT|SUPPRIMÉ|DEUXIÈME|private\.example/u);
    for (const id of [role, oldRole, foreignRole, owner]) assert.ok(!JSON.stringify(roleRows).includes(id));
    const query = f.queries.find(args => args.length === 7);
    assert.deepEqual(JSON.parse(query[6]).sort(), [role, createdRole, foreignRole].sort());
    assert.equal(await snapshot.verify(), true);
    f.setChannel({ permission_overwrites: [{ id: account, type: 1, allow: "0", deny: "1024" }] });
    assert.equal(await snapshot.verify(), false);
    assert.equal(f.latest().revoked, true);
});

test("discards a role reply without reading its body when the exact account loses access during the request", async t => {
    const f = fixture(t);
    const held = Promise.withResolvers();
    f.holdResponse(action => action === 31 ? held.promise : undefined);
    f.open();
    await tick();
    assert.match(f.requests.at(-1).path, /action_type=31/u);
    f.onText(() => assert.fail("Revoked role data must remain unopened"));
    f.setGuild("0");
    held.resolve();
    await tick();
    assert.equal(f.pages.length, 0);
    assert.equal(await f.module.timeline(account), undefined);
    assert.equal(f.requests.length, 6);
});
