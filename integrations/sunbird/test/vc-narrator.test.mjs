import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { registerVcNarrator } from "../vc-narrator.mts";

const acct = "111111111111111111";
const guild = "222222222222222222";
const channel = "333333333333333333";
const peer = "444444444444444444";
const other = "555555555555555555";
const anotherRoom = "666666666666666666";
const dm = "777777777777777777";
const session = "matched-local-session";

const library = { url: "https://example.test/a%20b/Midnightcord-Native-Vc-Narrator-x64.dll", sha256: "ab".repeat(32) };
const key = (left, right) => left.padStart(20, "0") + ":" + right.padStart(20, "0");

function deferred() {
    let finish;
    const promise = new Promise(resolve => { finish = resolve; });
    return { promise, finish };
}

async function flush() {
    for (let i = 0; i < 15; i++) await Promise.resolve();
}

function voice(user, where = channel, extra = {}) {
    return {
        user_id: user,
        session_id: user === acct ? session : "peer-session",
        channel_id: where,
        guild_id: guild,
        mute: false,
        deaf: false,
        self_mute: false,
        self_deaf: false,
        ...(user === peer && { member: { user: { id: peer, username: "Chloé" } } }),
        ...extra
    };
}

function privateVoice(user, where = dm, extra = {}) {
    return voice(user, where, { guild_id: null, member: undefined, ...extra });
}

function fixture({ kind = 2, dbOwner = acct, hidden = false, lookup, nativeLoad, pick = 1, busy = false, speechStatus = "spoken",
    destinationLookup, pickPreview,
    denyNative = false, privateChannel, legacyLibrary = false, preferences } = {}) {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT); CREATE TABLE channels(k TEXT PRIMARY KEY, v TEXT);");
    db.exec("CREATE TABLE members(k TEXT PRIMARY KEY, v TEXT); CREATE TABLE guilds(k TEXT PRIMARY KEY, v TEXT);");
    db.prepare("INSERT INTO guilds VALUES (?, ?)").run(guild.padStart(20, "0"), JSON.stringify({
        properties: { id: guild, owner_id: other }, roles: [{ id: guild, permissions: "1024" }]
    }));
    db.prepare("INSERT INTO members VALUES (?, ?)").run(key(guild, acct), JSON.stringify({ user_id: acct, guild_id: guild, roles: [] }));
    db.prepare("INSERT INTO meta VALUES ('me', ?)").run(JSON.stringify({ id: dbOwner }));
    for (const id of [channel, anotherRoom]) {
        db.prepare("INSERT INTO channels VALUES (?, ?)").run(key(guild, id), JSON.stringify({
            id, guild_id: guild, type: kind, name: "Salon oral", ...(hidden && { flags: 131072 })
        }));
    }
    const privateDocument = {
        id: dm, type: 1, name: "Salon privé", recipients: [{ id: peer, username: "Chloé", global_name: "Clo" }],
        ...privateChannel
    };
    const writePrivate = db.prepare("INSERT OR REPLACE INTO channels VALUES (?, ?)");
    if (privateChannel) writePrivate.run(key("0", dm), JSON.stringify(privateDocument));

    let account = acct;
    let place = privateChannel ? { channelId: dm, guildId: null } : {};
    let schema;
    let changeAccount;
    let unload;
    const settings = {};
    const calls = [];
    const reads = [];
    const waiting = [];
    const notices = [];
    const events = {};
    const stored = {};
    let activeTicket;
    let serial = 0;

    registerVcNarrator({
        platform: "windows",
        native: {
            load(url, checksum) {
                calls.push(["load", url, checksum]);
                return nativeLoad?.promise ?? (denyNative ? Promise.reject(new Error("denied")) : Promise.resolve(7));
            },
            call(id, operation, arg) {
                assert.equal(id, 7);
                if (operation === "midnightcord_narrator_voices") {
                    calls.push(["voices"]);
                    return '[{"key":"abcdef0123456789","label":"Microsoft Hortense"}]';
                }
                if (operation === "midnightcord_narrator_claim") {
                    if (legacyLibrary) throw new Error("Missing export");
                    assert.ok(arg === "VN2 call" || arg === "VN2 preview");
                    assert.equal(activeTicket, undefined);
                    activeTicket = (++serial).toString(16).padStart(16, "0");
                    return "ready:" + activeTicket;
                }
                if (operation === "midnightcord_narrator_speak_owned") {
                    assert.equal(arg.slice(0, 17), activeTicket + "\n");
                    calls.push(["speak", JSON.parse(arg.slice(17))]);
                    return busy ? "busy" : typeof speechStatus === "function" ? speechStatus() : speechStatus;
                }
                assert.equal(arg, activeTicket);
                if (operation === "midnightcord_narrator_stop_owned") {
                    calls.push(["stop"]);
                    return "stopped";
                }
                assert.equal(operation, "midnightcord_narrator_release");
                activeTicket = undefined;
                calls.push(["release"]);
                return "released";
            }
        },
        settings: {
            define(value) {
                schema = value;
                for (const [name, setting] of Object.entries(value)) settings[name] = setting.default;
                return settings;
            }
        },
        storage: {
            get(key) { return stored[key]; },
            set(key, value) { stored[key] = value; }
        },
        stores: {
            async sql(query, ...args) {
                reads.push(args);
                if (lookup) await lookup.promise;
                if (destinationLookup && args.length === 6) await destinationLookup.promise;
                return db.prepare(query).all(...args);
            }
        },
        ui: {
            currentPlace: () => ({ ...place, currentUserId: account }),
            choose: async options => {
                if (options.title === schema.vcNarratorPreview.title) return pickPreview?.(options) ?? -1;
                assert.equal(options.options[1], "Microsoft Hortense");
                return pick;
            },
            toast: message => notices.push(message)
        },
        gateway: { ready: "ready", voiceStateUpdate: "voice", voiceStateUpdateBatch: "batch", callCreate: "callCreate",
            callDelete: "callDelete", channelDelete: "channelDelete", channelUpdate: "channelUpdate",
            channelRecipientAdd: "channelRecipientAdd", channelRecipientRemove: "channelRecipientRemove" },
        on(name, callback) { events[name] = callback; },
        onAccountSwitch(callback) { changeAccount = callback; },
        onUnload(callback) { unload = callback; },
        sleep(duration) {
            assert.equal(duration, 150);
            const pause = deferred();
            waiting.push(pause);
            return pause.promise;
        }
    }, library, preferences);
    return {
        schema, settings, calls, reads, stored, notices, waiting,
        speaks: () => calls.filter(call => call[0] === "speak").map(call => call[1]),
        ready(ok = true) { events.ready({ user: {id: acct, username: "Mon compte"}, session_id: session }, ok); },
        voice(row, ok = true) { events.voice(row, ok); },
        batch(rows, ok = true) { events.batch({voice_states: rows}, ok); },
        event(name, payload, ok = true) { events[name](payload, ok); },
        call(rows, ok = true) { events.callCreate({ channel_id: dm, voice_states: rows }, ok); },
        select(channelId, guildId = null) { place = { channelId, guildId }; },
        changePrivate(changes) { writePrivate.run(key("0", dm), JSON.stringify({ ...privateDocument, ...changes })); },
        destination(changes = {}) {
            writePrivate.run(key(guild, anotherRoom), JSON.stringify({
                id: anotherRoom, guild_id: guild, type: 2, name: "Bibliothèque", permission_overwrites: [], ...changes
            }));
        },
        set(name, value) { settings[name] = value; schema[name].onChange(); },
        switchTo(id) { account = id; changeAccount(id); },
        stop() { unload(); db.close(); }
    };
}

test("defaults to disabled and ignores voice events before opt-in", async () => {
    const f = fixture();
    assert.equal(f.schema.vcNarratorEnabled.default, false);
    f.ready();
    f.voice(voice(acct));
    f.voice(voice(peer));
    await flush();
    assert.deepEqual(f.reads, []);
    assert.deepEqual(f.calls, []);
    f.stop();
});

test("narrates a confirmed DM using cached recipient names and the existing text settings", async () => {
    const f = fixture({ privateChannel: {} });
    f.set("vcNarratorEnabled", true);
    f.set("joinMessage", "{{USER}} arrive dans {{CHANNEL}}");
    f.set("leaveMessage", "{{DISPLAY_NAME}} part de {{CHANNEL}}");
    f.set("announceOthersStream", true);
    f.set("announceOthersMute", true);
    f.set("announceSelfStream", true);
    f.set("stateChangeCooldownMs", 0);
    f.ready();
    f.call([privateVoice(acct)]);
    await flush();
    assert.deepEqual(f.speaks().map(phrase => phrase.text), ["arrive dans Salon privé"]);
    assert.ok(f.reads.every(args => args.join("/") === [acct, key("0", dm), dm, ""].join("/")));

    f.voice(privateVoice(other));
    f.voice(privateVoice(peer, anotherRoom));
    f.voice(privateVoice(peer, dm, { member: { user: { id: peer, username: "Wrong name" } } }));
    await flush();
    f.voice(privateVoice(peer, dm, { self_stream: true, self_mute: true }));
    f.voice(privateVoice(acct, dm, { self_stream: true }));
    await flush();
    f.voice(privateVoice(peer, null, { session_id: "different-device" }));
    f.voice(privateVoice(peer, null));
    await flush();
    assert.deepEqual(f.speaks().slice(1).map(phrase => phrase.text), [
        "Chloé arrive dans Salon privé", "Clo a lancé un partage d’écran", "Clo a le micro coupé",
        "Tu as lancé un partage d’écran", "Clo part de Salon privé"
    ]);
    f.stop();
});

test("requires exact selected group, READY session and cached membership", async t => {
    for (const [label, privateChannel, configure] of [
        ["off screen", { type: 3 }, f => f.select(anotherRoom)],
        ["different session", { type: 3 }, f => f.call([privateVoice(acct, dm, { session_id: "other-device" })])],
        ["no READY", { type: 3 }, f => f.call([privateVoice(acct)])],
        ["hidden", { type: 3, hidden: true }, f => f.call([privateVoice(acct)])],
        ["outside guild", { type: 3, guild_id: guild }, f => f.call([privateVoice(acct)])],
        ["duplicate recipients", { type: 3, recipients: [{ id: peer }, { id: peer }] }, f => f.call([privateVoice(acct)])],
        ["malformed recipients", { type: 3, recipients: [peer] }, f => f.call([privateVoice(acct)])],
        ["duplicate occupants", { type: 3 }, f => f.call([privateVoice(acct), privateVoice(peer), privateVoice(peer)])]
    ]) await t.test(label, async () => {
        const f = fixture({ privateChannel });
        f.set("vcNarratorEnabled", true);
        if (label !== "no READY") f.ready();
        configure(f);
        if (label === "off screen") f.call([privateVoice(acct)]);
        f.voice(privateVoice(peer));
        await flush();
        assert.deepEqual(f.speaks(), []);
        f.stop();
    });
});

test("keeps an existing private participant quiet on call start and falls back to quiet baselines", async () => {
    const recipients = [{ id: peer, username: "Chloé" }, { id: other, username: "Alex" }];
    const f = fixture({ privateChannel: { type: 3, recipients } });
    f.set("vcNarratorEnabled", true);
    f.ready();
    f.call([privateVoice(acct), privateVoice(peer)]);
    await flush();
    f.voice(privateVoice(peer));
    f.voice(privateVoice(other));
    await flush();
    assert.deepEqual(f.speaks().map(phrase => phrase.text), ["Tu as rejoint l’appel", "Alex a rejoint l’appel"]);
    f.event("callDelete", { channel_id: dm });

    f.voice(privateVoice(acct));
    await flush();
    f.voice(privateVoice(peer));
    await flush();
    assert.equal(f.speaks().at(-1).text, "Tu as rejoint l’appel");
    f.voice(privateVoice(peer, null));
    f.voice(privateVoice(peer));
    await flush();
    assert.deepEqual(f.speaks().slice(-2).map(phrase => phrase.text), ["Chloé a quitté l’appel", "Chloé a rejoint l’appel"]);
    f.stop();
});

test("revokes queued private speech on cache changes, call end, selection, or account switch", async t => {
    for (const [label, change] of [
        ["cache witness changed", f => f.changePrivate({ recipients: [{ id: other, username: "Alex" }] })],
        ["group recipient removed", f => f.event("channelRecipientRemove", { channel_id: dm, user: { id: peer } })],
        ["call ended", f => f.event("callDelete", { channel_id: dm })],
        ["channel changed", f => f.select(anotherRoom)],
        ["account switched", f => f.switchTo(other)]
    ]) await t.test(label, async () => {
        const nativeLoad = deferred();
        const f = fixture({ privateChannel: {}, nativeLoad });
        f.set("vcNarratorEnabled", true);
        f.ready();
        f.call([privateVoice(acct)]);
        await flush();
        f.voice(privateVoice(peer));
        change(f);
        nativeLoad.finish(7);
        await flush();
        assert.deepEqual(f.speaks(), []);
        f.stop();
    });
});

test("does not infer an initial private arrival after a malformed or duplicate room update", async t => {
    for (const [label, update] of [
        ["missing session", f => f.voice(privateVoice(peer, dm, { session_id: undefined }))],
        ["duplicate occupant", f => f.batch([privateVoice(peer), privateVoice(peer)])]
    ]) await t.test(label, async () => {
        const f = fixture({ privateChannel: {} });
        f.set("vcNarratorEnabled", true);
        f.ready();
        f.call([privateVoice(acct)]);
        await flush();
        update(f);
        f.voice(privateVoice(peer));
        await flush();
        assert.deepEqual(f.speaks().map(phrase => phrase.text), ["Tu as rejoint l’appel"]);
        f.stop();
    });
});

test("announces observed room arrivals, moves, departures and self-mute changes using verified local names", async () => {
    const f = fixture();
    f.set("vcNarratorEnabled", true);
    f.set("vcNarratorVolume", 0.6);
    f.set("vcNarratorRate", 2);
    f.ready();
    f.voice(voice(acct));
    await flush();
    assert.deepEqual(f.reads, [[acct, key(guild, channel), channel, guild]]);
    f.voice(voice(peer));
    f.voice(voice(peer)); // no repeat
    f.voice(voice(peer, anotherRoom));
    f.voice(voice(peer));
    f.voice(voice(peer, null));
    f.voice(voice(acct, channel, { self_mute: true }));
    f.voice(voice(acct, channel, { self_mute: true, self_deaf: true }));
    await flush();
    const spoken = f.speaks();
    assert.equal(spoken.length, 7);
    assert.deepEqual(spoken.slice(1).map(phrase => phrase.text), [
        "Chloé a rejoint l’appel", "Chloé a changé de salon", "Chloé a rejoint l’appel", "Chloé a quitté l’appel",
        "Micro coupé dans Salon oral", "Son coupé dans Salon oral"
    ]);
    assert.ok(spoken.every(phrase => phrase.volume === 60 && phrase.rate === 3));
    f.stop();
    assert.deepEqual(f.calls.at(-1), ["release"]);
});

test("does not mistake the initial peer names in a native voice batch for arrivals", async () => {
    const f = fixture();
    f.set("vcNarratorEnabled", true);
    f.ready();
    f.batch([voice(acct), voice(peer)]);
    await flush();
    assert.equal(f.speaks().length, 1);
    f.voice(voice(peer));
    await flush();
    assert.equal(f.speaks().length, 1);
    f.voice(voice(peer, null));
    await flush();
    assert.match(f.speaks().at(-1).text, /Chloé a quitté/u);
    f.stop();
});

test("a custom move phrase uses only an accessible destination and never the room just left", async () => {
    for (const [changes, name] of [
        [{}, "Bibliothèque"],
        [{ type: 13 }, "Bibliothèque"],
        [{ permission_overwrites: [{ id: acct, type: 1, allow: "0", deny: "1024" }] }, "un autre salon"],
        [{ permission_overwrites: null }, "un autre salon"],
        [{ redacted: true }, "un autre salon"],
        [{ hidden: true }, "un autre salon"],
        [{ guild_id: other }, "un autre salon"],
        [{ type: 0 }, "un autre salon"],
        [{ name: "https://example.test/secret" }, "un autre salon"]
    ]) {
        const f = fixture();
        f.destination(changes);
        f.set("vcNarratorEnabled", true);
        f.set("moveMessage", "{{USER}} passe dans {{CHANNEL}}");
        f.ready();
        f.batch([voice(acct), voice(peer)]);
        await flush();
        f.voice(voice(peer, anotherRoom, { session_id: "stale" }));
        await flush();
        assert.equal(f.reads.length, 1);
        f.voice(voice(peer, anotherRoom));
        await flush();
        assert.deepEqual(f.speaks().map(({ text }) => text), ["Tu as rejoint l’appel", "Chloé passe dans " + name]);
        assert.deepEqual(f.reads.at(-1), [acct, key(guild, anotherRoom), anotherRoom, guild, guild.padStart(20, "0"), key(guild, acct)]);
        f.stop();
    }
});

test("own nickname follows the verified guild member and latin-only names have a neutral fallback", async () => {
    const f = fixture();
    f.set("vcNarratorEnabled", true);
    f.set("vcNarratorSayOwnName", true);
    f.set("vcNarratorLatinOnly", true);
    f.set("joinMessage", "{{NICKNAME}} arrive");
    f.set("muteMessage", "{{NICKNAME}} a coupé son micro");
    f.ready();
    f.voice(voice(acct, channel, { member: { user: { id: acct, username: "Alex" }, nick: "Lex" } }));
    await flush();
    f.voice(voice(acct, channel, { self_mute: true }));
    f.voice(voice(peer, channel, { member: { user: { id: peer, username: "Chloé" }, nick: "月" } }));
    await flush();
    assert.deepEqual(f.speaks().map(({ text }) => text), ["Lex arrive", "Lex a coupé son micro", "Quelqu’un arrive"]);
    f.stop();
});

test("pending destination speech is revoked on leave, account or template change and rechecks access if busy", async () => {
    for (const reason of ["leave", "account", "template", "busy"]) {
        const destinationLookup = deferred();
        let attempts = 0;
        const f = fixture({ destinationLookup, speechStatus: () => ++attempts === 2 ? "busy" : "spoken" });
        f.destination();
        f.set("vcNarratorEnabled", true);
        f.set("moveMessage", "{{USER}} passe dans {{CHANNEL}}");
        f.ready();
        f.batch([voice(acct), voice(peer)]);
        await flush();
        f.voice(voice(peer, anotherRoom));
        await flush();
        assert.equal(f.reads.length, 2);
        if (reason === "leave") f.voice(voice(acct, null));
        if (reason === "account") f.switchTo(other);
        if (reason === "template") f.set("moveMessage", "");
        destinationLookup.finish();
        await flush();
        if (reason === "busy") {
            f.destination({ hidden: true });
            f.waiting[0].finish();
            await flush();
            assert.equal(f.speaks().at(-1).text, "Chloé passe dans un autre salon");
        } else assert.equal(f.speaks().length, 1);
        f.stop();
    }
});

test("stage narration is opt-in and follows speaker transitions, ignoring the audience and stale departures", async () => {
    const f = fixture({ kind: 13 });
    assert.equal(f.schema.vcNarratorStages.default, false);
    f.set("vcNarratorStages", true);
    f.set("vcNarratorEnabled", true);
    f.ready();
    f.batch([voice(acct, channel, { suppress: true }), voice(peer, channel, { suppress: true })]);
    await flush();
    assert.deepEqual(f.speaks().map(row => row.text), ["Tu as rejoint la scène"]);
    f.voice(voice(peer, null, { suppress: true }));
    f.voice(voice(peer));
    f.voice(voice(peer, channel, { suppress: true }));
    await flush();
    assert.equal(f.speaks().length, 1);
    f.voice(voice(peer, channel, { suppress: false }));
    f.voice(voice(peer, channel, { suppress: false }));
    f.voice(voice(peer, null, { session_id: "stale" }));
    await flush();
    assert.equal(f.speaks().at(-1).text, "Chloé a rejoint la scène");
    f.voice(voice(peer, channel, { suppress: true }));
    f.voice(voice(peer, null));
    await flush();
    assert.equal(f.speaks().length, 3);
    assert.equal(f.speaks().at(-1).text, "Chloé a quitté la scène");
    f.set("vcNarratorStages", false);
    f.voice(voice(peer, channel, { suppress: false }));
    await flush();
    assert.equal(f.speaks().length, 3);
    f.stop();
});

test("stage speaker names require the current session and remain subject to the room check", async () => {
    for (const config of [{ hidden: true }, { dbOwner: other }, {}]) {
        const f = fixture({ kind: 13, ...config });
        f.set("vcNarratorStages", true);
        f.set("vcNarratorEnabled", true);
        f.ready();
        f.voice(voice(acct));
        await flush();
        if (!Object.keys(config).length) f.event("channelDelete", { id: channel });
        f.voice(voice(peer, channel, { suppress: false }));
        await flush();
        assert.ok(!f.speaks().some(row => row.text.includes("Chloé")));
        f.stop();
    }
});

test("a stage update racing the room lookup cancels the pending arrival", async () => {
    const lookup = deferred();
    const f = fixture({ kind: 13, lookup });
    f.set("vcNarratorStages", true);
    f.set("vcNarratorEnabled", true);
    f.ready();
    f.voice(voice(acct));
    f.event("channelUpdate", { id: channel });
    lookup.finish();
    await flush();
    assert.deepEqual(f.calls, []);
    f.stop();
});

test("fails closed for stage channels, hidden rooms, foreign databases and unmatched sessions", async () => {
    for (const variant of [{ kind: 13 }, { hidden: true }, { dbOwner: other }, { sessionMismatch: true }]) {
        const f = fixture(variant);
        f.set("vcNarratorEnabled", true);
        f.ready();
        f.voice(voice(acct, channel, variant.sessionMismatch ? {session_id: "background-session"} : {}));
        f.voice(voice(peer));
        await flush();
        assert.deepEqual(f.calls, []);
        f.stop();
    }
});

test("account switches and leaving voice discard stale permission reads and queued speech", async () => {
    const verify = deferred();
    const stale = fixture({ lookup: verify });
    stale.set("vcNarratorEnabled", true);
    stale.ready();
    stale.voice(voice(acct));
    stale.switchTo(other);
    verify.finish();
    await flush();
    assert.deepEqual(stale.calls, []);
    stale.stop();

    let attempts = 0;
    const f = fixture({ speechStatus: () => ++attempts === 1 ? "spoken" : "busy" });
    f.set("vcNarratorEnabled", true);
    f.ready();
    f.voice(voice(acct));
    await flush();
    assert.equal(f.speaks().length, 1);
    f.voice(voice(peer));
    await flush();
    assert.equal(f.speaks().length, 2);
    f.voice(voice(acct, null));
    assert.deepEqual(f.calls.at(-1), ["release"]);
    f.waiting[0].finish();
    await flush();
    assert.equal(f.speaks().length, 2);
    f.stop();
});

test("reads only matching member identities and does not send URLs or SSML to SAPI", async () => {
    const f = fixture();
    f.set("vcNarratorEnabled", true);
    f.ready();
    f.voice(voice(acct));
    await flush();
    f.voice(voice(peer, channel, {member: {user: {id: other, username: "Not the speaker"}}}));
    f.voice(voice(other, channel, {member: {user: {id: other, username: "https://exemple.test/bad"}}}));
    await flush();
    assert.equal(f.speaks().length, 1);
    f.voice(voice(peer, null));
    f.voice(voice(peer, channel, {member: {user: {id: peer, username: "<voice>Chloé</voice>"}}}));
    await flush();
    assert.doesNotMatch(f.speaks().at(-1).text, /[<>/.:]/);
    f.stop();
});

test("only success-certified gateway events can establish or change the narrated call", async () => {
    const f = fixture();
    f.set("vcNarratorEnabled", true);
    f.ready(false);
    f.voice(voice(acct));
    await flush();
    assert.deepEqual(f.reads, []);
    f.ready();
    f.voice(voice(acct), false);
    await flush();
    assert.deepEqual(f.reads, []);
    f.voice(voice(acct));
    await flush();
    f.voice(voice(peer), false);
    f.batch([voice(peer)], false);
    f.voice(voice(acct, null), false);
    await flush();
    assert.equal(f.speaks().length, 1);
    f.voice(voice(peer));
    await flush();
    assert.match(f.speaks().at(-1).text, /Chloé a rejoint/u);
    f.stop();
});

test("the switch may be enabled after READY, but a newly loaded package first needs READY", async () => {
    const running = fixture();
    running.ready();
    running.set("vcNarratorEnabled", true);
    running.voice(voice(acct));
    await flush();
    assert.equal(running.speaks().length, 1);
    running.stop();

    const loadedLate = fixture();
    loadedLate.set("vcNarratorEnabled", true);
    loadedLate.voice(voice(acct));
    await flush();
    assert.deepEqual(loadedLate.reads, []);
    loadedLate.ready();
    loadedLate.voice(voice(acct));
    await flush();
    assert.equal(loadedLate.speaks().length, 1);
    loadedLate.stop();
});

test("unavailable speech reports a local error once and refusal never loops into native prompts", async () => {
    const missing = fixture({ speechStatus: "voice_unavailable" });
    missing.set("vcNarratorEnabled", true);
    missing.ready();
    missing.voice(voice(acct));
    await flush();
    missing.voice(voice(peer));
    await flush();
    assert.equal(missing.notices.length, 1);
    assert.match(missing.notices[0], /Impossible/u);
    missing.stop();

    const denied = fixture({ denyNative: true });
    denied.set("vcNarratorEnabled", true);
    denied.ready();
    denied.voice(voice(acct));
    await flush();
    denied.voice(voice(peer));
    await flush();
    assert.deepEqual(denied.calls.filter(call => call[0] === "load").length, 1);
    assert.deepEqual(denied.speaks(), []);
    denied.stop();
});

test("voice choice and test playback are explicit native settings actions", async () => {
    const f = fixture();
    f.schema.vcNarratorVoice.onPress();
    await flush();
    assert.equal(f.stored["voice:" + acct], "abcdef0123456789");
    assert.deepEqual(f.speaks(), []);
    f.schema.vcNarratorSample.onPress();
    await flush();
    assert.equal(f.speaks().at(-1).voice, "abcdef0123456789");
    f.stop();
});

test("previews all seven templates with fictional names without enabling live narration or touching the cache", async () => {
    let selected = 0;
    const choices = [];
    const f = fixture({ pickPreview: ({ options }) => { choices.push(options); return selected; } });
    const events = ["join", "leave", "move", "mute", "unmute", "deafen", "undeafen"];
    for (const [index, kind] of events.entries()) {
        selected = index;
        f.set(kind + "Message", kind + " {{USER}} {{DISPLAY_NAME}} {{NICKNAME}} {{CHANNEL}}");
        f.schema.vcNarratorPreview.onPress();
        await flush();
    }
    assert.equal(choices.length, 7);
    assert.deepEqual(choices[0], ["Arrivées", "Départs", "Déplacements", "Couper mon micro", "Rétablir mon micro", "Couper mon son", "Rétablir mon son"]);
    assert.deepEqual(f.speaks().map(({ text }) => text), events.map(kind => kind + " alex Alex Martin Lex Général"));
    assert.equal(f.settings.vcNarratorEnabled, false);
    assert.deepEqual(f.reads, []);
    f.stop();
});

test("cancelled, silent, unsafe or stale template previews never load a voice", async () => {
    for (const reason of ["cancel", "empty", "unsafe", "account", "unload"]) {
        const pick = deferred();
        const f = fixture({ pickPreview: () => pick.promise });
        if (reason === "empty") f.set("joinMessage", "");
        if (reason === "unsafe") f.set("joinMessage", "https://example.test/private");
        f.schema.vcNarratorPreview.onPress();
        if (reason === "account") { f.switchTo(other); f.switchTo(acct); }
        if (reason === "unload") f.stop();
        pick.finish(reason === "cancel" ? -1 : 0);
        await flush();
        assert.deepEqual(f.calls, [], reason);
        if (reason !== "unload") f.stop();
    }
});

test("an older voice library lists supported voices but cannot bypass ticketed audio", async () => {
    const f = fixture({ legacyLibrary: true });
    f.schema.vcNarratorVoice.onPress();
    await flush();
    assert.equal(f.stored["voice:" + acct], "abcdef0123456789");
    f.schema.vcNarratorSample.onPress();
    await flush();
    assert.match(f.notices.at(-1), /Mets à jour/u);
    f.set("vcNarratorEnabled", true);
    f.ready();
    f.voice(voice(acct));
    await flush();
    assert.deepEqual(f.speaks(), []);
    f.stop();
});

test("keeps all extra announcements off, including at the first state snapshot", async () => {
    const f = fixture();
    for (const setting of ["announceSelfStream", "announceOthersStream", "announceOthersMute", "announceOthersDeafen"]) {
        assert.equal(f.schema[setting].default, false);
    }
    f.set("vcNarratorEnabled", true);
    f.set("announceOthersStream", true);
    f.ready();
    f.batch([voice(acct, channel, { self_stream: true }), voice(peer, channel, { self_stream: true })]);
    await flush();
    assert.deepEqual(f.speaks().map(phrase => phrase.text), ["Tu as rejoint l’appel"]);

    f.set("announceOthersStream", false);
    f.batch([voice(acct), voice(peer, channel, { self_deaf: true, self_mute: true })]);
    await flush();
    assert.equal(f.speaks().length, 1);
    f.stop();
});

test("imported announcement preferences only affect transitions after local narrator activation", async () => {
    const f = fixture({ preferences: {
        enabled: true, announceOthersMute: true, announceOthersDeafen: false, announceOthersStream: "true", announceSelfStream: true
    } });
    try {
        assert.equal(f.settings.vcNarratorEnabled, false);
        assert.equal(f.settings.announceOthersMute, true);
        assert.equal(f.settings.announceOthersDeafen, false);
        assert.equal(f.settings.announceOthersStream, false);
        assert.equal(f.settings.announceSelfStream, true);
        f.ready();
        f.batch([voice(acct), voice(peer, channel, { self_stream: true })]);
        await flush();
        assert.deepEqual(f.calls, []);
        assert.deepEqual(f.reads, []);

        f.set("vcNarratorEnabled", true);
        f.batch([voice(acct), voice(peer)]);
        await flush();
        f.voice(voice(peer, channel, { self_stream: true }));
        await flush();
        f.voice(voice(peer, channel, { self_stream: true, self_mute: true }));
        await flush();
        f.voice(voice(acct, channel, { self_stream: true }));
        await flush();
        assert.deepEqual(f.speaks().map(({ text }) => text),
            ["Tu as rejoint l’appel", "Chloé a le micro coupé", "Tu as lancé un partage d’écran"]);
    } finally { f.stop(); }
});

test("announces the current call's verified Go Live transitions and independent audio controls", async () => {
    const f = fixture();
    f.set("vcNarratorEnabled", true);
    f.set("announceSelfStream", true);
    f.set("announceOthersStream", true);
    f.set("announceOthersMute", true);
    f.set("announceOthersDeafen", true);
    f.set("stateChangeCooldownMs", 0);
    f.ready();
    f.batch([voice(acct), voice(peer)]);
    await flush();

    f.voice(voice(acct, channel, { self_stream: true }));
    await flush();
    f.voice(voice(peer, channel, { self_stream: true }));
    await flush();
    f.voice(voice(peer, channel, { self_stream: true, mute: true, self_video: true }));
    await flush();
    f.voice(voice(peer, channel, { self_stream: true, self_mute: true })); // effectively still muted
    await flush();
    f.voice(voice(peer, channel, { self_stream: true, self_mute: true, deaf: true }));
    await flush();
    f.voice(voice(peer, channel, { self_stream: true, deaf: true }));
    await flush();
    f.voice(voice(peer, channel, { self_stream: false }));
    await flush();
    f.voice(voice(acct)); // Discord may omit self_stream after Go Live stops.
    await flush();
    assert.deepEqual(f.speaks().slice(1).map(phrase => phrase.text), [
        "Tu as lancé un partage d’écran", "Chloé a lancé un partage d’écran",
        "Chloé a le micro coupé", "Chloé n’entend plus l’appel", "Chloé a réactivé son micro",
        "Chloé a arrêté son partage d’écran", "Chloé entend de nouveau l’appel",
        "Tu as arrêté ton partage d’écran"
    ]);
    f.stop();
});

test("skips malformed, foreign, failed and first-device updates without inventing state transitions", async () => {
    const f = fixture();
    f.set("vcNarratorEnabled", true);
    f.set("announceOthersStream", true);
    f.set("announceSelfStream", true);
    f.ready();
    f.batch([voice(acct), voice(peer, channel, { self_stream: true })]);
    await flush();

    f.voice(voice(acct, channel, { self_stream: true, session_id: "background-session" }));
    f.voice(voice(peer, channel, { guild_id: other, self_stream: false }));
    f.voice(voice(peer, channel, { self_stream: false }), false);
    f.voice(voice(other, anotherRoom, { self_stream: true }));
    f.voice({ user_id: peer, channel_id: channel, guild_id: guild, session_id: "peer-session" });
    f.voice(voice(peer, channel, { session_id: "replacement-session" }));
    await flush();
    assert.equal(f.speaks().length, 1);

    f.voice(voice(peer, channel, { session_id: "replacement-session", self_stream: true, member: undefined }));
    await flush();
    assert.match(f.speaks().at(-1).text, /Chloé a lancé/u);
    f.stop();
});

test("throttles repeated changes by participant and field using the Classic delay", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: 10_000 });
    const f = fixture();
    assert.equal(f.schema.stateChangeCooldownMs.default, 1500);
    f.set("vcNarratorEnabled", true);
    f.set("announceOthersMute", true);
    f.set("announceOthersStream", true);
    f.ready();
    const otherMember = { member: { user: { id: other, username: "Alex" } } };
    f.batch([voice(acct), voice(peer), voice(other, channel, otherMember)]);
    await flush();
    f.voice(voice(peer, channel, { self_stream: true, self_mute: true }));
    await flush();
    t.mock.timers.tick(1000);
    f.voice(voice(peer));
    f.voice(voice(other, channel, { ...otherMember, self_stream: true }));
    await flush();
    t.mock.timers.tick(500);
    f.voice(voice(peer, channel, { self_stream: true }));
    await flush();
    assert.deepEqual(f.speaks().slice(1).map(phrase => phrase.text), [
        "Chloé a lancé un partage d’écran", "Chloé a le micro coupé",
        "Alex a lancé un partage d’écran", "Chloé a lancé un partage d’écran"
    ]);
    f.stop();
});

test("keeps a custom local cooldown and cancels existing speech without queuing a new announcement", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: 10_000 });
    const f = fixture({ preferences: { stateChangeCooldownMs: 750 } });
    assert.equal(f.schema.stateChangeCooldownMs.default, 1500);
    f.set("vcNarratorEnabled", true);
    f.set("announceOthersStream", true);
    f.ready();
    f.batch([voice(acct), voice(peer)]);
    await flush();

    f.voice(voice(peer, channel, { self_stream: true }));
    await flush();
    const before = f.calls.length;
    const queries = f.reads.length;
    f.set("stateChangeCooldownMs", 750);
    await flush();
    assert.deepEqual(f.calls.slice(before), [["stop"]]);
    assert.equal(f.reads.length, queries);

    t.mock.timers.tick(500);
    f.voice(voice(peer));
    await flush();
    assert.match(f.speaks().at(-1).text, /Chloé a lancé/u);
    t.mock.timers.tick(250);
    f.voice(voice(peer, channel, { self_stream: true }));
    await flush();
    assert.equal(f.speaks().filter(({ text }) => text === "Chloé a lancé un partage d’écran").length, 2);
    f.stop();
});

test("drops queued state speech after a participant leaves or the account changes", async () => {
    for (const rotateAccount of [false, true]) {
        const f = fixture({ busy: true });
        f.set("vcNarratorEnabled", true);
        f.set("announceOthersStream", true);
        f.set("leaveMessage", "");
        f.ready();
        f.batch([voice(acct), voice(peer)]);
        await flush();
        f.voice(voice(peer, channel, { self_stream: true }));
        if (rotateAccount) {
            f.switchTo(other);
        } else {
            f.voice(voice(peer, null));
        }
        for (let i = 0; i < 21 && f.waiting[i]; i++) {
            f.waiting[i].finish();
            await flush();
        }
        assert.ok(f.speaks().length > 0);
        assert.ok(f.speaks().every(phrase => phrase.text === "Tu as rejoint l’appel"));
        f.stop();
    }
});

test("speaks only the latest accepted state when a participant changes it while SAPI loads", async () => {
    const loading = deferred();
    const f = fixture({ nativeLoad: loading });
    f.set("vcNarratorEnabled", true);
    f.set("announceOthersStream", true);
    f.set("stateChangeCooldownMs", 0);
    f.ready();
    f.batch([voice(acct), voice(peer)]);
    await flush();
    f.voice(voice(peer, channel, { self_stream: true }));
    f.voice(voice(peer));
    f.voice(voice(peer, channel, { self_stream: true }));
    loading.finish(7);
    await flush();
    assert.deepEqual(f.speaks().map(phrase => phrase.text), [
        "Tu as rejoint l’appel", "Chloé a lancé un partage d’écran"
    ]);
    f.stop();
});
