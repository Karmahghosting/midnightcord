/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";

import { registerReleaseNotes } from "../release-notes.mts";

const seenKey = "midnightcord.releaseNotes.seen.v1";
const api = "https://api.github.com/repos/Karmahghosting/midnightcord/releases";
const github = "https://github.com/Karmahghosting/midnightcord/releases/tag/";
const maxBytes = 256 * 1024;
const installed = "1.32.5";
const historical = "1.32.4";
const encoder = new TextEncoder();

function record(tag = "v" + installed, changes = {}) {
    return {
        id: 12345, url: api + "/12345", tag_name: tag, html_url: github + tag, draft: false, prerelease: false,
        published_at: "2026-12-10T12:00:00Z", body: "## Correctifs\n- Une amélioration", ...changes
    };
}

function jsonResponse(data, status = 200) {
    return { status, body: encoder.encode(JSON.stringify(data)) };
}

function fixture({
    version = installed, state = new Map(), resolve = async url => jsonResponse(record(url.split("/").at(-1))),
    place, open, byteReader = true, sleep
} = {}) {
    const calls = [], writes = [], pages = [], toasts = [];
    let unload, switched;
    const module = registerReleaseNotes({
        storage: {
            get: key => state.get(key),
            set(key, value) { writes.push({ key, value }); state.set(key, value); }
        },
        ...(byteReader && {
            async fetchBytes(url, options) { calls.push({ url, options }); return await resolve(url); }
        }),
        ui: {
            ...(place && { currentPlace: () => ({ ...place }) }),
            toast: text => toasts.push(text),
            openRevocablePage(spec) {
                if (open) open(spec);
                const page = { spec, revoked: false, revoke() { this.revoked = true; } };
                pages.push(page);
                return page;
            }
        },
        sleep,
        onAccountSwitch(callback) { switched = callback; },
        onUnload(cleanup) { unload = cleanup; }
    }, version);
    return { calls, writes, pages, toasts, state, module, get unload() { return unload; }, get switched() { return switched; } };
}

const markers = version => new Map([[seenKey, version]]);
const flush = () => setImmediate();
const notes = (f, index = 0) => f.module.buttons[index].onPress();

test("initializes a clean package without a popup and only opens a newer verified version once", async () => {
    const state = new Map();
    const fresh = fixture({ state, version: "1.32.9" });
    await flush();
    assert.deepEqual(fresh.writes, [{ key: seenKey, value: "1.32.9" }]);
    assert.deepEqual(fresh.calls, []);
    assert.deepEqual(fresh.pages, []);
    fresh.unload();

    const upgraded = fixture({ state, version: "1.32.10", resolve: async () => jsonResponse(record("v1.32.10", {
        assets: Array.from({ length: 40 }, () => ({ name: "asset", metadata: "x".repeat(1_750) }))
    })) });
    await flush();
    assert.deepEqual(upgraded.calls, [{ url: api + "/tags/v1.32.10", options: { maxBytes } }]);
    assert.equal(upgraded.pages[0].spec.title, "Nouveautés · v1.32.10");
    assert.deepEqual(upgraded.pages[0].spec.sections, [{ type: "text", text: "Correctifs\n• Une amélioration" }]);
    assert.deepEqual(upgraded.writes, [{ key: seenKey, value: "1.32.10" }]);
    upgraded.unload();
    assert.equal(upgraded.pages[0].revoked, true);

    const rebooted = fixture({ state, version: "1.32.10" });
    await flush();
    assert.deepEqual(rebooted.calls, []);
    assert.deepEqual(rebooted.pages, []);
    assert.deepEqual(rebooted.writes, []);
});

test("a downgrade never presents an applied version automatically or moves the seen marker backwards", async () => {
    const state = markers("1.32.10");
    const older = fixture({ state });
    await flush();
    assert.deepEqual(older.calls, []);
    notes(older);
    await flush();
    assert.equal(older.pages[0].spec.title, "Notes de version · v" + installed);
    assert.equal(state.get(seenKey), "1.32.10");
    assert.deepEqual(older.writes, []);
});

test("requires the exact public release fields and leaves false, malformed or oversized responses unseen", async () => {
    for (const response of [
        jsonResponse(record("v1.32.6")),
        jsonResponse(record(undefined, { draft: true })),
        jsonResponse(record(undefined, { prerelease: true })),
        jsonResponse(record(undefined, { id: -1 })),
        jsonResponse(record(undefined, { url: api + "/12346" })),
        jsonResponse(record(undefined, { published_at: "2026-02-31T12:00:00Z" })),
        jsonResponse(record(undefined, { published_at: null })),
        jsonResponse(record(undefined, { html_url: "https://other.invalid/releases/tag/v" + installed })),
        jsonResponse(record(undefined, { html_url: github + "v" + installed + "/?next=1" })),
        jsonResponse(record(undefined, { body: "\r\n\u202e" })),
        jsonResponse(record(), 302),
        jsonResponse(record(), 403),
        jsonResponse(record(), 404),
        { status: 200, body: Uint8Array.of(0xff) },
        { status: 200, body: new Uint8Array(maxBytes + 1) }
    ]) {
        const f = fixture({ state: markers(historical), resolve: async () => response });
        await flush();
        assert.deepEqual(f.calls, [{ url: api + "/tags/v" + installed, options: { maxBytes } }]);
        assert.deepEqual(f.pages, []);
        assert.deepEqual(f.toasts, []);
        assert.deepEqual(f.writes, []);
    }
});

test("retries at the next startup when the network or native page failed", async () => {
    const state = markers(historical);
    const offline = fixture({ state, resolve: async () => { throw new Error("offline fixture details"); } });
    await flush();
    await flush();
    assert.equal(offline.calls.length, 1);
    assert.deepEqual(offline.pages, []);
    assert.equal(state.get(seenKey), historical);
    assert.deepEqual(offline.toasts, []);
    offline.unload();

    const missingPage = fixture({ state, open() { throw new Error("page not available"); } });
    await flush();
    assert.equal(missingPage.calls.length, 1);
    assert.equal(state.get(seenKey), historical);
    missingPage.unload();

    const recovered = fixture({ state });
    await flush();
    assert.equal(recovered.pages.length, 1);
    assert.equal(state.get(seenKey), installed);
});

test("waits for the visible host when available and never needs a Discord account for release notes", async () => {
    const place = { channelId: null, guildId: null, currentUserId: null };
    const f = fixture({ state: markers(historical), place });
    await flush();
    assert.deepEqual(f.calls, []);

    place.channelId = "222222222222222221";
    f.switched();
    f.switched();
    await flush();
    assert.equal(f.calls.length, 1);
    assert.equal(f.pages.length, 1);
    assert.equal(f.state.get(seenKey), installed);
});

test("the historical action retrieves only the fixed previous release without changing the installed baseline", async () => {
    const f = fixture();
    notes(f, 1);
    await flush();
    assert.deepEqual(f.calls, [{ url: api + "/tags/v" + historical, options: { maxBytes } }]);
    assert.equal(f.pages[0].spec.title, "Notes de version · v" + historical);
    assert.deepEqual(f.writes, [{ key: seenKey, value: installed }]);
    assert.equal(fixture({ version: historical }).module.buttons.length, 1);
    const unsupported = fixture({ byteReader: false });
    assert.equal(unsupported.module, undefined);
    assert.equal(fixture({ version: "1.32.5-dev.1" }).module, undefined);
});

test("renders bounded literal text, removes controls and does not create actions from the release body", async () => {
    const body = "## Nouveautés\r\n- **Notes** [détail](https://other.invalid)\u202e\u0000\n<em>Texte</em>\n" + "🙂".repeat(7_000);
    const f = fixture({ state: markers(historical), resolve: async () => jsonResponse(record(undefined, { body })) });
    await flush();
    const [section] = f.pages[0].spec.sections;
    assert.equal(section.type, "text");
    assert.match(section.text, /^Nouveautés\n• Notes détail\n<em>Texte<\/em>\n/);
    assert.doesNotMatch(section.text, /https:|\u202e|\u0000|\uFFFD/);
    assert.ok(section.text.length <= 12_000 && section.text.endsWith("…"));
    assert.equal(f.pages[0].spec.sections.length, 1);
});

test("unload and a newer marker written during the fetch prevent stale automatic pages", async () => {
    for (const invalidate of [f => f.unload(), f => f.state.set(seenKey, "1.32.6")]) {
        const pending = Promise.withResolvers();
        const f = fixture({ state: markers(historical), resolve: () => pending.promise });
        await flush();
        assert.equal(f.calls.length, 1);
        invalidate(f);
        pending.resolve(jsonResponse(record()));
        await flush();
        assert.deepEqual(f.pages, []);
        assert.deepEqual(f.writes, []);
    }
});
