/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Midnightcord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

import { transformSync } from "esbuild";

const source = readFileSync(new URL("../src/components/settings/tabs/updater/showAppliedReleaseNotes.ts", import.meta.url), "utf8");
const { code } = transformSync(source, { loader: "ts", format: "cjs" });

function setup({ version = "1.32.4", storage = new Map(), payload, web = false, disabled = false, open } = {}) {
    const calls = { fetch: 0, opened: [], warnings: [] };
    const installed = {
        hash: "v" + version,
        author: "Midnightcord",
        message: "New release",
        releaseNotes: "Improved shared Spotify playback.",
    };
    const module = { exports: {} };
    const dependencies = {
        "@api/DataStore": {
            get: async key => storage.get(key),
            update: async (key, write) => { storage.set(key, write(storage.get(key))); }
        },
        "@utils/updater": { UpdateLogger: { warn: (...args) => calls.warnings.push(args) } },
        "./ReleaseNotes": {
            openReleaseNotesModal(entry, onClose) {
                if (open) open(entry);
                calls.opened.push({ entry, onClose });
                return "release-notes";
            }
        }
    };
    runInNewContext(code, {
        module, exports: module.exports, VERSION: version, IS_WEB: web, IS_UPDATER_DISABLED: disabled,
        VencordNative: {
            updater: {
                getReleaseNotes: async (...args) => {
                    calls.fetch++;
                    assert.equal(args.length, 0, "Startup must request only notes for an applied update");
                    return payload ?? { ok: true, value: installed };
                }
            }
        },
        require(name) {
            assert(Object.hasOwn(dependencies, name), "Unexpected dependency " + name);
            return dependencies[name];
        }
    });
    return { calls, show: module.exports.showAppliedReleaseNotes };
}

const flush = () => new Promise(setImmediate);

test("startup shows installed notes once and resumes other prompts only after dismissal", async () => {
    const storage = new Map();
    const first = setup({ storage });
    const waiting = first.show();
    assert.equal(first.show(), waiting);
    let resumed = false;
    void waiting.then(() => { resumed = true; });
    await flush();

    assert.equal(first.calls.opened.length, 1);
    assert.equal(first.calls.opened[0].entry.hash, "v1.32.4");
    assert.equal(first.calls.fetch, 1);
    assert.equal(resumed, false);
    first.calls.opened[0].onClose();
    await waiting;
    assert.equal(resumed, true);

    const nextStart = setup({ storage });
    await nextStart.show();
    assert.equal(nextStart.calls.fetch, 0);
    assert.equal(nextStart.calls.opened.length, 0);
});

test("a later installed release has its own one-time popup", async () => {
    const storage = new Map();
    const previous = setup({ storage });
    const previousClose = previous.show();
    await flush();
    previous.calls.opened[0].onClose();
    await previousClose;

    const current = setup({ version: "1.32.5", storage });
    const currentClose = current.show();
    await flush();
    assert.equal(current.calls.opened[0].entry.hash, "v1.32.5");
    current.calls.opened[0].onClose();
    await currentClose;
    assert.equal(storage.size, 2);
});

test("simultaneously initialized windows cannot show the same notes twice", async () => {
    const storage = new Map();
    const windows = [setup({ storage }), setup({ storage })];
    const completions = windows.map(window => window.show());
    await flush();

    const opened = windows.flatMap(window => window.calls.opened);
    assert.equal(opened.length, 1);
    opened[0].onClose();
    await Promise.all(completions);
});

test("a fresh install or a response for a different version does not open or consume notes", async () => {
    for (const value of [null, { hash: "v1.32.5" }]) {
        const storage = new Map();
        const fixture = setup({ storage, payload: { ok: true, value } });
        await fixture.show();

        assert.equal(fixture.calls.fetch, 1);
        assert.equal(fixture.calls.opened.length, 0);
        assert.equal(storage.size, 0);
    }
});

test("notes can be retried on restart after a GitHub error or failed popup opening", async () => {
    const storage = new Map();
    const offline = setup({ storage, payload: { ok: false, error: "Offline" } });
    await offline.show();
    assert.equal(offline.calls.warnings.length, 1);
    const unavailable = setup({ storage, open: () => { throw new Error("Modal unavailable"); } });
    await unavailable.show();
    assert.equal(unavailable.calls.warnings.length, 1);
    assert.equal(storage.size, 0);

    const recovered = setup({ storage });
    const closed = recovered.show();
    await flush();
    assert.equal(recovered.calls.opened.length, 1);
    recovered.calls.opened[0].onClose();
    await closed;
    assert.equal(storage.size, 1);
});

test("web and updater-disabled builds never fetch installed notes", async () => {
    for (const options of [{ web: true }, { disabled: true }]) {
        const fixture = setup(options);
        await fixture.show();
        assert.equal(fixture.calls.fetch, 0);
        assert.equal(fixture.calls.opened.length, 0);
    }
});
