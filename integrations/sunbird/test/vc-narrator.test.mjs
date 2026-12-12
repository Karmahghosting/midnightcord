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

function fixture({ kind = 2, dbOwner = acct, hidden = false, lookup, nativeLoad, pick = 1, busy = false, speechStatus = "spoken", denyNative = false } = {}) {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT); CREATE TABLE channels(k TEXT PRIMARY KEY, v TEXT);");
    db.prepare("INSERT INTO meta VALUES ('me', ?)").run(JSON.stringify({ id: dbOwner }));
    for (const id of [channel, anotherRoom]) {
        db.prepare("INSERT INTO channels VALUES (?, ?)").run(key(guild, id), JSON.stringify({
            id, guild_id: guild, type: kind, name: "Salon oral", ...(hidden && { flags: 131072 })
        }));
    }

    let account = acct;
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
                if (operation === "midnightcord_narrator_speak") {
                    calls.push(["speak", JSON.parse(arg)]);
                    return busy ? "busy" : speechStatus;
                }
                assert.equal(operation, "midnightcord_narrator_stop");
                calls.push(["stop"]);
                return "stopped";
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
                return db.prepare(query).all(...args);
            }
        },
        ui: {
            currentPlace: () => ({currentUserId: account}),
            choose: async options => {
                assert.equal(options.options[1], "Microsoft Hortense");
                return pick;
            },
            toast: message => notices.push(message)
        },
        gateway: { ready: "ready", voiceStateUpdate: "voice", voiceStateUpdateBatch: "batch" },
        on(name, callback) { events[name] = callback; },
        onAccountSwitch(callback) { changeAccount = callback; },
        onUnload(callback) { unload = callback; },
        sleep(duration) {
            assert.equal(duration, 150);
            const pause = deferred();
            waiting.push(pause);
            return pause.promise;
        }
    }, library);
    return {
        schema, settings, calls, reads, stored, notices, waiting,
        speaks: () => calls.filter(call => call[0] === "speak").map(call => call[1]),
        ready(ok = true) { events.ready({ user: {id: acct, username: "Mon compte"}, session_id: session }, ok); },
        voice(row, ok = true) { events.voice(row, ok); },
        batch(rows, ok = true) { events.batch({voice_states: rows}, ok); },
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
    assert.deepEqual(f.calls.at(-1), ["stop"]);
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

    const f = fixture({ busy: true });
    f.set("vcNarratorEnabled", true);
    f.ready();
    f.voice(voice(acct));
    await flush();
    assert.equal(f.speaks().length, 1);
    f.voice(voice(peer));
    f.voice(voice(acct, null));
    assert.deepEqual(f.calls.at(-1), ["stop"]);
    f.waiting[0].finish();
    await flush();
    assert.equal(f.speaks().length, 1);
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
