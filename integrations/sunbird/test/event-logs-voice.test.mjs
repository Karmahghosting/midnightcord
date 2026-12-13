/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { registerEventLogsVoice } from "../event-logs-voice.mts";
import { logCacheKey } from "../message-log-cache-scope.mts";

const user = "123456789012345678";
const peer = "223456789012345678";
const guild = "323456789012345678";
const channel = "423456789012345678";
const elsewhere = "523456789012345678";
const otherGuild = "623456789012345678";
const otherPeer = "723456789012345678";
const startTime = Date.parse("2026-12-12T10:00:00Z");
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture(t, privateKind, { search = false, exportFile = false } = {}) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    for (const table of ["meta", "channels"]) db.exec("CREATE TABLE " + table + " (k TEXT PRIMARY KEY, v BLOB NOT NULL)");
    function insert(table, key, value) {
        db.prepare("INSERT OR REPLACE INTO " + table + " VALUES (?, ?)").run(key, Buffer.from(JSON.stringify(value)));
    }
    let activeUser = user, visibleChannel = channel, clock = startTime;
    const settings = { eventLogsVoiceEnabled: false };
    const activeGuild = privateKind ? undefined : guild;
    const cachedGuild = activeGuild ?? "0";
    const gateway = {
        ready: "ready", voiceStateUpdate: "single", voiceStateUpdateBatch: "batch",
        channelUpdate: "channelUpdate", channelDelete: "channelDelete", guildCreate: "guildCreate", guildDelete: "guildDelete",
        callCreate: "callCreate", callDelete: "callDelete", channelRecipientRemove: "channelRecipientRemove"
    };
    const observers = new Map(), pages = [], reads = [], prompts = [], waits = [], files = [], toasts = [];
    let schema, changeAccount, unload, decision = Promise.resolve(0);
    const host = {
        gateway,
        on(signal, callback) { observers.set(signal, callback); },
        settings: { define(spec) { schema = spec; return settings; } },
        stores: { async sql(query, ...args) {
            reads.push(args);
            return db.prepare(query).all(...args);
        } },
        sleep(ms) {
            const timer = Promise.withResolvers();
            waits.push({ ms, ...timer });
            return timer.promise;
        },
        onAccountSwitch(fn) { changeAccount = fn; },
        onUnload(fn) { unload = fn; },
        ui: {
            currentPlace: () => ({ currentUserId: activeUser, guildId: activeGuild, channelId: visibleChannel }),
            ...(search && { supportsRevocablePageInput: true }),
            supportsRevocablePageOnClose: true,
            openRevocablePage(spec) {
                const page = { ...spec, revoked: false };
                pages.push(page);
                return { revoke() { page.revoked = true; page.onClose(); } };
            },
            showSheet(spec) { prompts.push(spec); return decision; },
            ...(exportFile && { async offerFileDownload(file) {
                files.push({ filename: file.filename, text: new TextDecoder().decode(file.data), supplied: file.data });
                return "saved";
            } }),
            toast(message) { toasts.push(message); }
        }
    };
    const module = registerEventLogsVoice(host, () => clock);
    t.after(unload);
    insert("meta", "me", { id: user });
    const recipients = [{ id: peer, username: "Contact privé" }];
    if (privateKind === 3) recipients.push({ id: otherPeer, global_name: "Membre du groupe" });
    const setChannel = (patch = {}) => insert("channels", logCacheKey(cachedGuild, channel), {
        id: channel, guild_id: activeGuild, type: privateKind ?? 2, ...(privateKind && { recipients }), ...patch
    });
    setChannel();
    const state = (id, patch = {}) => ({
        user_id: id, guild_id: activeGuild, channel_id: channel, session_id: id === user ? "voice-session" : "peer-session",
        self_mute: false, self_deaf: false, mute: false, deaf: false, self_stream: false,
        member: { user: { id, username: id === user ? "Mon compte" : "Utilisateur fictif" } },
        ...patch
    });
    const emit = (signal, data, ok = true) => observers.get(gateway[signal])(data, ok);
    const ready = (id = user, session = "gateway-session") => emit("ready", { user: { id }, session_id: session });
    const single = (id, patch, ok = true) => emit("voiceStateUpdate", state(id, patch), ok);
    const enable = (value = true) => {
        settings.eventLogsVoiceEnabled = value;
        schema.eventLogsVoiceEnabled.onChange();
    };
    const open = () => schema.eventLogsVoiceOpen.onPress();
    return {
        module, pages, reads, prompts, waits, files, toasts, state, emit, ready, single, enable, open, unload, setChannel,
        async start() { ready(); single(user); enable(); open(); await tick(); },
        decide(promise) { decision = promise; },
        setCacheAccount(id) { insert("meta", "me", { id }); },
        selectChannel(id) { visibleChannel = id; },
        switch(id) { activeUser = id; changeAccount(id); },
        advance(ms) { clock += ms; },
        action(label) {
            const button = pages.at(-1).sections.flatMap(section => section.buttons ?? []).find(button => button.label === label);
            assert.ok(button, label);
            button.onPress();
        },
        input() {
            return pages.at(-1)?.sections.find(section => section.type === "input");
        },
        logs() {
            return pages.at(-1)?.sections.filter(section => section.type === "text" && section.title);
        }
    };
}

test("EventLogs voice requires native consent, a confirmed account and the exact foreground call", async t => {
    const f = fixture(t);
    f.single(user);
    f.open();
    f.enable();
    f.single(user);
    f.open();
    f.ready(peer);
    f.single(user);
    f.open();
    f.ready();
    f.single(user, { session_id: undefined });
    f.open();
    f.selectChannel(elsewhere);
    f.single(user);
    f.open();
    await tick();
    assert.deepEqual(f.reads, []);
    f.selectChannel(channel);
    f.single(user);
    f.decide(Promise.resolve(1));
    f.module.buttons[0].onPress();
    await tick();
    assert.equal(f.prompts.length, 1);
    assert.equal(f.pages.length, 0);
    f.decide(Promise.resolve(0));
    f.open();
    await tick();
    assert.deepEqual(f.logs(), []);
    assert.deepEqual(f.reads, Array(3).fill([user, logCacheKey(guild, channel), channel, guild]));
});

test("EventLogs voice records real in-room microphone, sound, moderator and sharing transitions", async t => {
    const f = fixture(t);
    await f.start();
    f.emit("voiceStateUpdateBatch", { voice_states: [f.state(user), f.state(peer)] });
    f.single(peer, { self_mute: true, self_deaf: true, mute: true, self_stream: true });
    f.single(peer, { self_mute: true, self_deaf: true, mute: true, self_stream: true });
    f.single(user, { self_stream: true });
    f.action("Actualiser");
    assert.deepEqual(f.logs().map(row => row.title), [
        "A lancé son partage d’écran", "A lancé son partage d’écran", "Micro coupé par la modération", "A coupé son son", "A coupé son micro"
    ]);
    assert.match(f.logs()[0].text, /^Toi\n/);
    assert.match(f.logs()[1].text, /^Utilisateur fictif\n/);
    assert.equal(f.reads.length, 2);
});

test("the native voice journal searches the current call by displayed participant or event", async t => {
    const f = fixture(t, 3, { search: true });
    await f.start();
    f.single(peer);
    f.single(otherPeer);
    f.single(peer, { self_mute: true });
    f.single(otherPeer, { self_stream: true });
    f.action("Actualiser");
    await tick();
    const unfiltered = f.input();
    assert.equal(unfiltered.initial, "");
    unfiltered.onSubmit("  CONTACT PRIVÉ  ");
    await tick();
    assert.equal(f.input().initial, "CONTACT PRIVÉ");
    assert.deepEqual(f.logs().map(row => row.title), ["A coupé son micro"]);
    assert.match(f.logs()[0].text, /^Contact privé\n/);
    unfiltered.onSubmit("groupe");
    await tick();
    assert.equal(f.input().initial, "CONTACT PRIVÉ");
    f.input().onSubmit("partage");
    await tick();
    assert.deepEqual(f.logs().map(row => row.title), ["A lancé son partage d’écran"]);
    f.input().onSubmit("x".repeat(129));
    f.input().onSubmit("partage\ncontact");
    assert.deepEqual(f.toasts, ["Saisis une recherche sur une seule ligne.", "Saisis une recherche sur une seule ligne."]);
    f.input().onSubmit("absent");
    await tick();
    assert.deepEqual(f.logs(), []);
    assert.ok(f.pages.at(-1).sections.some(section => section.text === "Aucun événement ne correspond à la recherche."));
    f.action("Effacer la recherche");
    await tick();
    assert.equal(f.input().initial, "");
    assert.equal(f.logs().length, 2);
});

test("the voice TXT export uses the exact verified matching rows across pages", async t => {
    const f = fixture(t, 3, { search: true, exportFile: true });
    await f.start();
    f.single(peer);
    f.single(otherPeer);
    for (let index = 0; index < 8; index++) {
        f.advance(1_000);
        f.single(peer, { self_mute: index % 2 === 0 });
    }
    f.single(otherPeer, { self_deaf: true });
    f.action("Actualiser");
    await tick();
    f.input().onSubmit("micro");
    await tick();
    assert.equal(f.logs().length, 6);
    f.action("Plus anciens");
    await tick();
    assert.equal(f.input().initial, "micro");
    assert.equal(f.logs().length, 2);

    const decision = Promise.withResolvers();
    f.decide(decision.promise);
    f.action("Exporter les événements vocaux");
    f.action("Exporter les événements vocaux");
    await tick();
    assert.equal(f.prompts.length, 2, "one capture confirmation and one export confirmation");
    assert.equal(f.files.length, 0);
    f.single(peer, { self_mute: true });
    decision.resolve(0);
    await tick();
    assert.equal(f.files.length, 1);
    const { filename, text, supplied } = f.files[0];
    assert.equal(filename, "midnightcord_appel_2026-12-12.txt");
    assert.equal(text.trim().split("\r\n").length, 8, "exports every currently selected row, including other pages");
    assert.match(text, /^2026-12-12T10:00:08.000Z\tA rétabli son micro\tContact privé/);
    assert.doesNotMatch(text, new RegExp([user, peer, channel, "Membre du groupe", "A coupé son son"].join("|")));
    assert.ok(supplied.every(byte => byte === 0));
    assert.equal(f.toasts.at(-1), "Journal vocal exporté.");
});

test("a voice export cannot write a file after cancellation, page dismissal, or scope change", async t => {
    for (const outcome of ["cancel", "dismiss", "account", "channel", "members", "evicted"]) await t.test(outcome, async t => {
        const f = fixture(t, 3, { exportFile: true });
        await f.start();
        f.single(peer);
        f.single(peer, { self_mute: true });
        f.action("Actualiser");
        await tick();
        const decision = Promise.withResolvers();
        f.decide(decision.promise);
        f.action("Exporter les événements vocaux");
        await tick();
        assert.equal(f.prompts.length, 2);
        if (outcome === "dismiss") f.pages.at(-1).onClose();
        if (outcome === "account") f.switch(otherPeer);
        if (outcome === "channel") f.selectChannel(elsewhere);
        if (outcome === "members") f.setChannel({ recipients: [{ id: otherPeer }] });
        if (outcome === "evicted") for (let index = 0; index < 48; index++) f.single(peer, { self_mute: index % 2 !== 0 });
        decision.resolve(outcome === "cancel" ? 1 : 0);
        await tick();
        assert.deepEqual(f.files, []);
        if (outcome === "members") assert.equal(f.pages.at(-1).revoked, true);
    });
});

test("EventLogs voice only records departures, moves, and returns after a peer baseline in the shared room", async t => {
    const f = fixture(t);
    await f.start();
    f.single(peer, { guild_id: otherGuild });
    f.single(peer, { channel_id: elsewhere });
    f.single(peer);
    f.single(peer, { channel_id: elsewhere, session_id: "unknown-session" });
    f.action("Actualiser");
    assert.deepEqual(f.logs(), []);
    f.single(peer, { channel_id: elsewhere, member: { user: { id: peer, username: "Nom hors salon" } } });
    f.single(peer, { session_id: "peer-new-session" });
    f.single(peer, { session_id: "peer-new-session", channel_id: null });
    f.action("Actualiser");
    assert.deepEqual(f.logs().map(row => row.title), ["A quitté le salon vocal", "A rejoint le salon vocal", "A changé de salon vocal"]);
    assert.doesNotMatch(JSON.stringify(f.logs()), new RegExp(elsewhere + "|Nom hors salon|session"));
    f.single(user, { channel_id: elsewhere });
    assert.equal(f.pages.at(-1).revoked, true);
});

test("EventLogs voice begins with silent peer baselines and treats partial or duplicate batches as unknown", async t => {
    const f = fixture(t);
    await f.start();
    f.single(peer, { self_stream: true }, false);
    f.single(peer, { self_stream: true });
    f.single(peer, { self_stream: undefined, self_mute: undefined });
    f.emit("voiceStateUpdateBatch", [f.state(peer, { self_mute: true }), f.state(peer, { self_mute: true })]);
    f.single(peer);
    f.action("Actualiser");
    assert.deepEqual(f.logs(), []);
    f.emit("voiceStateUpdateBatch", [f.state(user), f.state(user, { channel_id: elsewhere })]);
    assert.equal(f.pages.at(-1).revoked, true);
});

test("the complete guild snapshot identifies the first arrival and an immediate departure in the foreground call", async t => {
    const f = fixture(t);
    await f.start();
    const own = f.state(user, { guild_id: undefined });
    const inRoom = f.state(peer, { guild_id: undefined, member: { user: { id: peer, username: "Contact confirmé" } } });
    const outOfRoom = f.state(otherPeer, { guild_id: undefined, channel_id: elsewhere, member: { user: { id: otherPeer, username: "Autre salon" } } });
    f.emit("guildCreate", { id: guild, voice_states: [own, inRoom, outOfRoom] });
    f.action("Actualiser");
    assert.deepEqual(f.logs(), []);
    f.single(peer, { channel_id: null });
    f.single(otherPeer, { member: { user: { id: otherPeer, username: "Contact arrivé" } } });
    f.single(otherPeer, { member: { user: { id: otherPeer, username: "Contact arrivé" } } });
    f.action("Actualiser");
    assert.deepEqual(f.logs().map(row => row.title), ["A rejoint le salon vocal", "A quitté le salon vocal"]);
    assert.match(f.logs()[0].text, /^Contact arrivé\n/u);
    assert.match(f.logs()[1].text, /^Contact confirmé\n/u);
    assert.doesNotMatch(JSON.stringify(f.logs()), /Autre salon/u);
});

test("the private call snapshot tracks changes during consent without logging them", async t => {
    const f = fixture(t, 3);
    f.enable();
    f.ready();
    f.emit("callCreate", { channel_id: channel, voice_states: [f.state(user), f.state(peer)] });

    const decision = Promise.withResolvers();
    f.decide(decision.promise);
    f.open();
    await tick();
    f.single(otherPeer);
    decision.resolve(0);
    await tick();

    f.single(otherPeer);
    f.action("Actualiser");
    await tick();
    assert.deepEqual(f.logs(), []);

    f.single(otherPeer, { channel_id: null });
    f.single(otherPeer, { session_id: "new-peer-session" });
    f.action("Actualiser");
    await tick();
    assert.deepEqual(f.logs().map(row => row.title), ["A rejoint l’appel", "A quitté l’appel"]);
    assert.match(f.logs()[0].text, /^Membre du groupe\n/u);
});

test("the private call snapshot records a new arrival only for a verified recipient", async t => {
    const f = fixture(t, 3);
    f.enable();
    f.ready();
    f.emit("callCreate", { channel_id: channel, voice_states: [f.state(user), f.state(peer)] });
    f.open();
    await tick();

    f.single(elsewhere);
    f.single(otherPeer);
    f.action("Actualiser");
    await tick();
    assert.deepEqual(f.logs().map(row => row.title), ["A rejoint l’appel"]);
    assert.match(f.logs()[0].text, /^Membre du groupe\n/u);
    assert.doesNotMatch(JSON.stringify(f.logs()), new RegExp(elsewhere + "|Utilisateur fictif"));
});

test("duplicate or malformed relevant states revoke the proof of a first arrival", async t => {
    for (const kind of ["incomplete snapshot", "duplicate occupants", "malformed delta", "oversized batch", "place changed"]) {
        await t.test(kind, async t => {
            const f = fixture(t);
            await f.start();
            const own = f.state(user);
            f.emit("guildCreate", { id: guild, voice_states: [own] });
            if (kind === "incomplete snapshot") f.emit("guildCreate", { id: guild });
            if (kind === "duplicate occupants") f.emit("voiceStateUpdateBatch", { voice_states: [f.state(peer), f.state(peer)] });
            if (kind === "malformed delta") f.emit("voiceStateUpdate", { channel_id: channel });
            if (kind === "oversized batch") f.emit("voiceStateUpdateBatch", Array(129).fill(f.state(peer)));
            if (kind === "place changed") {
                f.selectChannel(elsewhere);
                f.single(peer);
                f.selectChannel(channel);
                f.open();
                await tick();
            }
            f.single(otherPeer);
            f.action("Actualiser");
            assert.deepEqual(f.logs(), []);
        });
    }
});

test("EventLogs voice suppresses hidden or changed channels and cancels pending confirmation on account change", async t => {
    const f = fixture(t);
    f.setChannel({ hidden: true });
    await f.start();
    assert.deepEqual(f.prompts, []);
    f.setChannel();
    const decision = Promise.withResolvers();
    f.decide(decision.promise);
    f.open();
    await tick();
    assert.equal(f.prompts.length, 1);
    f.switch(peer);
    decision.resolve(0);
    await tick();
    assert.deepEqual(f.pages, []);
    f.switch(user);
    f.decide(Promise.resolve(0));
    await f.start();
    assert.ok(f.pages.length);
    f.emit("channelUpdate", { id: channel });
    assert.equal(f.pages.at(-1).revoked, true);
});

test("a different voice session or a different displayed channel revokes a same-account journal", async t => {
    const f = fixture(t);
    await f.start();
    f.single(user, { session_id: "new-voice-session" });
    assert.equal(f.pages.at(-1).revoked, true);
    f.open();
    await tick();
    assert.equal(f.pages.at(-1).revoked, false);
    f.selectChannel(elsewhere);
    f.waits.at(-1).resolve();
    await tick();
    assert.equal(f.pages.at(-1).revoked, true);
});

test("EventLogs voice expires, caps memory, and revokes old page actions", async t => {
    const f = fixture(t);
    await f.start();
    f.single(peer);
    for (let index = 0; index < 60; index++) f.single(peer, { self_mute: index % 2 === 0 });
    const first = f.pages.at(-1);
    f.action("Actualiser");
    let count = f.logs().length;
    for (let page = 1; page < 8; page++) { f.action("Plus anciens"); count += f.logs().length; }
    assert.equal(count, 48);
    assert.equal(f.pages.at(-1).sections.some(section => section.buttons?.some(button => button.label === "Plus anciens")), false);
    first.sections.at(-1).buttons[0].onPress();
    assert.equal(f.pages.length, 9);
    f.advance(30 * 60_000);
    f.waits[0].resolve();
    await tick();
    assert.equal(f.pages.at(-1).revoked, true);
    f.open();
    await tick();
    assert.deepEqual(f.logs(), []);
});

test("EventLogs journals the verified participants of an active DM or group call", async t => {
    for (const kind of [1, 3]) await t.test("channel type " + kind, async t => {
        const f = fixture(t, kind);
        await f.start();
        assert.match(f.prompts[0].text, /cet appel privé/u);
        assert.deepEqual(f.reads, Array(2).fill([user, logCacheKey("0", channel), channel, ""]));
        f.emit("voiceStateUpdateBatch", { voice_states: [f.state(user), f.state(peer), f.state(otherPeer)] });
        f.single(peer, { self_mute: true, mute: true, member: { user: { id: peer, username: "Non vérifié" } } });
        f.single(peer, { channel_id: null, session_id: "autre-session" });
        f.single(peer, { channel_id: elsewhere });
        f.single(peer);
        f.single(otherPeer, { self_deaf: true });
        f.single(user, { self_stream: true });
        f.action("Actualiser");
        await tick();
        assert.deepEqual(f.logs().map(row => row.title), [
            "A lancé son partage d’écran", ...(kind === 3 ? ["A coupé son son"] : []),
            "A rejoint l’appel", "A quitté l’appel", "A coupé son micro"
        ]);
        if (kind === 3) assert.match(f.logs()[1].text, /^Membre du groupe\n/u);
        assert.match(f.logs().at(-1).text, /^Contact privé\n/u);
        assert.doesNotMatch(JSON.stringify(f.logs()), new RegExp(elsewhere + "|Non vérifié|Utilisateur fictif|par la modération|session", "u"));
        f.emit("callDelete", { channel_id: elsewhere });
        assert.equal(f.pages.at(-1).revoked, false);
        f.emit("callDelete", { channel_id: channel });
        assert.equal(f.pages.at(-1).revoked, true);
    });
});

test("private call consent fails closed on a malformed or changed cache witness", async t => {
    for (const patch of [
        { guild_id: guild }, { type: 2 }, { hidden: true }, { unavailable: true }, { recipients: [] },
        { recipients: [{ id: user }] }, { recipients: [{ id: peer }, { id: peer }] }, { recipients: [peer] }
    ]) await t.test(JSON.stringify(patch), async t => {
        const f = fixture(t, 1);
        f.setChannel(patch);
        await f.start();
        assert.deepEqual(f.prompts, []);
        assert.deepEqual(f.pages, []);
    });
    const f = fixture(t, 3);
    const decision = Promise.withResolvers();
    f.decide(decision.promise);
    await f.start();
    assert.equal(f.prompts.length, 1);
    f.setChannel({ recipients: [{ id: peer }] });
    decision.resolve(0);
    await tick();
    assert.deepEqual(f.pages, []);
    f.setCacheAccount(otherPeer);
    f.open();
    await tick();
    assert.equal(f.prompts.length, 1);
});

test("private calls revoke visible history when the recipient or foreground conversation changes", async t => {
    const f = fixture(t, 3);
    await f.start();
    f.single(peer);
    f.single(peer, { self_mute: true });
    const old = f.pages.at(-1);
    f.setChannel({ recipients: [{ id: otherPeer }] });
    f.action("Actualiser");
    await tick();
    assert.equal(old.revoked, true);
    assert.equal(f.pages.length, 1);

    f.open();
    await tick();
    assert.equal(f.pages.length, 2);
    assert.deepEqual(f.logs(), []);
    f.emit("channelRecipientRemove", { channel_id: channel });
    assert.equal(f.pages.at(-1).revoked, true);
    f.single(user);
    f.open();
    await tick();
    f.selectChannel(elsewhere);
    f.waits.at(-1).resolve();
    await tick();
    assert.equal(f.pages.at(-1).revoked, true);
});

test("the native private call snapshot must prove the foreground user's presence and exact channel", async t => {
    const f = fixture(t, 3);
    f.enable();
    f.ready();
    f.emit("callCreate", { channel_id: channel, voice_states: [f.state(peer)] });
    f.open();
    f.emit("callCreate", { channel_id: elsewhere, voice_states: [f.state(user)] });
    f.open();
    f.emit("callCreate", { channel_id: channel, voice_states: [f.state(user, { channel_id: elsewhere })] });
    f.open();
    f.emit("voiceStateUpdateBatch", { guild_id: guild, voice_states: [f.state(user)] });
    f.open();
    await tick();
    assert.deepEqual(f.reads, []);
    f.emit("callCreate", { channel_id: channel, voice_states: [f.state(peer), f.state(user)] });
    f.open();
    await tick();
    assert.equal(f.pages.length, 1);
    assert.deepEqual(f.logs(), []);

    f.setCacheAccount(otherPeer);
    f.advance(5_000);
    f.waits.at(-1).resolve();
    await tick();
    assert.equal(f.pages.at(-1).revoked, true);
});

test("the unified timeline reverifies exact beneficiaries before projecting private call history", async t => {
    const f = fixture(t, 3);
    await f.start();
    assert.equal(await f.module.timeline(user), undefined);
    f.single(peer);
    f.advance(1000);
    f.single(peer, { self_mute: true });
    await tick();

    const snapshot = await f.module.timeline(user);
    assert.ok(snapshot.rows.some(row => /micro/i.test(row.title)));
    assert.equal(await snapshot.verify(), true);
    f.setChannel({ recipients: [{ id: otherPeer }] });
    assert.equal(await snapshot.verify(), false);
    assert.equal(await f.module.timeline(user), undefined);
});
