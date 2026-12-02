/*
 * Isolated regression tests for Spotify Listen Along's native stop timer
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

import { build } from "esbuild";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const { outputFiles } = await build({
    stdin: {
        contents: [
            'export * from "./src/midnightcordplugins/musicControls/spotify/listenAlong";',
            'export { canonicalizeReplacement } from "./src/utils/patches";'
        ].join("\n"),
        resolveDir: root
    },
    absWorkingDir: root,
    tsconfig: join(root, "tsconfig.json"),
    platform: "node",
    format: "cjs",
    bundle: true,
    write: false
});
const module = { exports: {} };
runInNewContext(outputFiles[0].text, { module, exports: module.exports, TextEncoder });
const plugin = module.exports;
const { listenAlongStopPatch, canonicalizeReplacement } = plugin;

const playbackFactory = [
    "(function createFixture(playbackTimer, stopTimer, logger, actions, clearPlayback) {",
    "  let session = null;const originalGrace=5000, account={id:'fixture-account'};",
    '  const displayName="SpotifyStore";',
    "  return {",
    "    getSession: () => session,",
    "    join(trackId) { session = { userId: 'host-a', trackId }; },",
    "    disconnect() { session = null; },",
    "    leave() { (0,actions.stop)(); },",
    "    update(playing,device,snapshot,position=1000) {",
    "      playbackTimer.start(originalGrace,()=>clearPlayback(account.id));",
    '      null!=session&&(!playing&&position>0||null==device||null!=snapshot&&session.trackId!==snapshot.track.id)?(logger.info(\x60Listen along active but playback stopped or track changed. Stopping listen along in ${originalGrace}ms\x60),stopTimer.start(originalGrace,()=>{logger.info("Stopping listening along"),(0,actions.stop)(),clearPlayback(account.id)})):stopTimer.isStarted()&&(logger.info("Listen along stop cancelled as playback of track resumed"),stopTimer.stop());',
    "    }",
    "  };",
    "})"
].join("\n");

function patchedFactory() {
    const { find, replacement } = listenAlongStopPatch;
    assert.equal(typeof find, "string");
    assert(playbackFactory.includes(find), "Spotify module marker must be present in the fixture");
    let source = playbackFactory;
    for (const raw of [].concat(replacement)) {
        const part = { ...raw };
        canonicalizeReplacement(part, "plugin");
        const updated = source.replace(part.match, part.replace);
        assert.notEqual(updated, source, "The Listen Along patch must change the native timer branch");
        source = updated;
    }
    return source;
}

function fixture({ patched = true } = {}) {
    let now = 0;
    const pending = new Map();
    const events = [];
    let nativeStopCalls = 0;
    let clearPlaybackCalls = 0;
    const logger = { info(message) { events.push(message); } };
    const actions = {
        stop() {
            nativeStopCalls++;
            native.disconnect();
        }
    };
    function makeTimer() {
        const timer = {
            starts: [],
            isStarted() { return pending.has(timer); },
            start(delay, handler) {
                this.starts.push({ at: now, delay });
                pending.set(timer, { at: now + delay, handler });
            },
            stop() { pending.delete(timer); }
        };
        return timer;
    }
    const playbackTimer = makeTimer();
    const stopTimer = makeTimer();
    const factory = runInNewContext(patched ? patchedFactory() : playbackFactory, { plugin });
    const native = factory(playbackTimer, stopTimer, logger, actions, () => { clearPlaybackCalls++; });
    return {
        events,
        native,
        stopTimer,
        playbackTimer,
        get stopped() { return nativeStopCalls; },
        get playbackClears() { return clearPlaybackCalls; },
        get playing() { return native.getSession() != null; },
        advance(duration) {
            const target = now + duration;
            while (true) {
                const due = [...pending].filter(([, task]) => task.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
                if (!due) break;
                const [timer, task] = due;
                pending.delete(timer);
                now = task.at;
                task.handler();
            }
            now = target;
        }
    };
}

const songA = { track: { id: "track-a" } };
const songB = { track: { id: "track-b" } };
const device = { id: "device-a" };

test("the native 5-second baseline drops a session before the device has returned", () => {
    const original = fixture({ patched: false });
    original.native.join("track-a");
    original.native.update(false, null, null);
    original.advance(5000);
    assert.equal(original.stopped, 1);
    original.advance(330);
    original.native.update(true, device, songA);
    assert.equal(original.playing, false);
});

test("the patch keeps a Listen Along session when the device returns after 5.33 seconds", () => {
    const fixed = fixture();
    fixed.native.join("track-a");
    fixed.native.update(false, null, null);
    fixed.advance(5330);
    assert.equal(fixed.playbackClears, 1, "The unrelated native timer must still run at five seconds");
    assert.equal(fixed.stopped, 0);
    fixed.native.update(true, device, songA);
    assert.equal(fixed.stopTimer.isStarted(), false, "Discord still cancels the stop on a healthy playback update");
    fixed.advance(12_000);
    assert.equal(fixed.stopped, 0);
    assert.equal(fixed.playing, true);
});

test("persistent mismatches stop once after twelve seconds from the first report", () => {
    const fixed = fixture();
    fixed.native.join("track-a");
    fixed.native.update(true, device, songB);
    fixed.advance(4000);
    fixed.native.update(true, device, songB);
    fixed.advance(4000);
    fixed.native.update(true, device, songB);
    fixed.advance(3999);
    assert.deepEqual(fixed.stopTimer.starts, [{ at: 0, delay: 12_000 }]);
    assert.deepEqual(fixed.playbackTimer.starts, [{ at: 0, delay: 5000 }, { at: 4000, delay: 5000 }, { at: 8000, delay: 5000 }]);
    assert.equal(fixed.stopped, 0);
    fixed.advance(1);
    fixed.advance(30_000);
    assert.equal(fixed.stopped, 1);
    assert.equal(fixed.playbackClears, 2, "The delayed native callback still clears the playback state");
});

test("native recovery cancels the delay and a later interruption gets a new grace period", () => {
    const fixed = fixture();
    fixed.native.join("track-a");
    fixed.native.update(false, null, null);
    fixed.advance(2000);
    fixed.native.update(true, device, songA);
    assert.equal(fixed.stopTimer.isStarted(), false);
    assert(fixed.events.includes("Listen along stop cancelled as playback of track resumed"));
    fixed.advance(4000);
    fixed.native.update(false, null, null);
    fixed.advance(11_999);
    assert.equal(fixed.stopped, 0);
    fixed.advance(1);
    assert.deepEqual(fixed.stopTimer.starts, [{ at: 0, delay: 12_000 }, { at: 6000, delay: 12_000 }]);
    assert.equal(fixed.stopped, 1);
});

test("explicit leave remains immediate and its pending callback cannot stop again", () => {
    const original = fixture({ patched: false });
    original.native.join("track-a");
    original.native.update(false, null, null);
    original.native.leave();
    assert.equal(original.stopped, 1);
    const fixed = fixture();
    fixed.native.join("track-a");
    fixed.native.update(false, null, null);
    fixed.advance(1000);
    fixed.native.leave();
    assert.equal(fixed.stopped, 1);
    fixed.advance(20_000);
    assert.equal(fixed.stopped, 1);
});

test("a replacement session with the same host and track survives the previous timeout", () => {
    const fixed = fixture();
    fixed.native.join("track-a");
    fixed.native.update(false, null, null);
    fixed.advance(1000);
    fixed.native.leave();
    fixed.native.join("track-a");
    fixed.advance(11_000);
    assert.equal(fixed.stopped, 1);
    assert.equal(fixed.playing, true);
});

test("a replacement session can schedule its own stop without using the previous session deadline", () => {
    const fixed = fixture();
    fixed.native.join("track-a");
    fixed.native.update(false, null, null);
    fixed.advance(3000);
    fixed.native.join("track-b");
    fixed.native.update(false, null, null);
    fixed.advance(9000);
    assert.equal(fixed.stopped, 0);
    fixed.advance(3000);
    assert.equal(fixed.stopped, 1);
});
