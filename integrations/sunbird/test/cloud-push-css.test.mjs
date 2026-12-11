/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";

import { checksumSunbirdBytes, createSunbirdCloudCrypto, decodeSunbirdBase64Url, decodeSunbirdCloudText } from "../cloud-crypto.mts";
import { prepareSunbirdQuickCss } from "../cloud-direct-css.mts";
import { createSunbirdCloudJsonClient } from "../cloud-json-client.mts";

function fixture(t) {
    const crypto = createSunbirdCloudCrypto("mcc1-" + randomBytes(32).toString("base64url"));
    t.after(crypto.close);
    const nonce = () => randomBytes(12);
    const state = { local: "a{}", active: true, onRead: undefined, onWrite: undefined, corrupt: false, loseReply: false };
    const writes = [];
    const notifications = [];
    let remote;
    let reads = 0;

    function store(bytes) {
        const checksum = checksumSunbirdBytes(bytes);
        const version = (remote?.entry.version ?? 0) + 1;
        remote = {
            data: Buffer.from(bytes).toString("base64url"),
            entry: { key: "quickCss", version, checksum, size: bytes.length, etag: `"${version}-${checksum}"`, updatedAt: "2026-12-11T12:00:00.000Z" }
        };
        return remote.entry;
    }

    const setRemote = css => store(crypto.encrypt(css, nonce));
    const response = (status, data) => ({ status, ok: status < 300, text: () => JSON.stringify(data) });
    const cloud = createSunbirdCloudJsonClient(async (url, init) => {
        assert.match(url, /\/v1\/cloud\/data\/quickCss$/);
        assert.equal(init.headers.Authorization, `Bearer ${crypto.getAuthorization()}`);
        if (init.method === "GET") {
            reads++;
            const data = state.corrupt ? Buffer.alloc(remote.entry.size).toString("base64url") : remote.data;
            await state.onRead?.();
            return response(200, { entry: remote.entry, data });
        }
        assert.equal(init.method, "PUT");
        const ifMatch = init.headers["If-Match"];
        writes.push(ifMatch);
        state.onWrite?.();
        if (ifMatch !== remote?.entry.etag) return response(412, {});
        const entry = store(decodeSunbirdBase64Url(JSON.parse(init.body).data));
        if (state.loseReply) throw new Error("offline test lost a reply");
        return response(200, entry);
    }, crypto.getAuthorization);

    const sync = prepareSunbirdQuickCss({
        quickCss() { return state.local; },
        get supported() { assert.fail("upload-only must not require a theme renderer"); },
        get setQuickCss() { assert.fail("upload-only must not access the local CSS setter"); }
    }, message => notifications.push(message), { uploadOnly: true });
    assert.ok(sync);

    return {
        state, writes, notifications, setRemote,
        get reads() { return reads; },
        get entry() { return remote?.entry; },
        removeRemote() { remote = undefined; },
        snapshot() { return decodeSunbirdCloudText(crypto.decrypt(decodeSunbirdBase64Url(remote.data))); },
        sync(restoredCss) { return sync(cloud, crypto, remote?.entry ?? null, nonce, () => state.active, restoredCss); }
    };
}

test("the first authenticated Cloud read leaves local CSS untouched, then local edits and clears upload with CAS", async t => {
    const f = fixture(t);
    const initial = f.setRemote("b{}");
    await f.sync();
    assert.equal(f.reads, 1);
    assert.equal(f.state.local, "a{}");
    assert.deepEqual(f.writes, []);

    f.state.local = "c{}";
    await f.sync();
    assert.equal(f.reads, 1);
    assert.deepEqual(f.writes, [initial.etag]);
    assert.equal(f.snapshot(), "c{}");

    const saved = f.entry;
    f.state.local = " \t\n";
    await f.sync();
    assert.deepEqual(f.writes, [initial.etag, saved.etag]);
    assert.equal(f.snapshot(), "");
    assert.equal(f.state.local, " \t\n");
});

test("a local edit without a prior authenticated Cloud copy cannot overwrite the first revision", async t => {
    const f = fixture(t);
    f.setRemote("b{}");
    f.state.local = "c{}";
    await f.sync(f.state.local);
    assert.equal(f.reads, 1);
    assert.deepEqual(f.writes, []);
    assert.equal(f.snapshot(), "b{}");
    assert.equal(f.state.local, "c{}");
    assert.equal(f.notifications.length, 1);

    const manual = f.setRemote("c{}");
    await f.sync();
    f.state.local = "d{}";
    await f.sync();
    assert.deepEqual(f.writes, [manual.etag]);
    assert.equal(f.snapshot(), "d{}");
});

test("a remote-only change updates the checked revision without applying CSS, while simultaneous edits are preserved", async t => {
    const f = fixture(t);
    f.setRemote("b{}");
    await f.sync();
    const remoteOnly = f.setRemote("c{}");
    await f.sync();
    assert.equal(f.state.local, "a{}");
    f.state.local = "d{}";
    await f.sync();
    assert.deepEqual(f.writes, [remoteOnly.etag]);

    f.setRemote("e{}");
    f.state.local = "f{}";
    await f.sync();
    await f.sync();
    assert.deepEqual(f.writes, [remoteOnly.etag]);
    assert.equal(f.snapshot(), "e{}");
    assert.equal(f.state.local, "f{}");
    assert.equal(f.notifications.length, 1);
});

test("a missing or deleted QuickCSS item is never created automatically", async t => {
    const f = fixture(t);
    f.state.local = "b{}";
    await f.sync();
    assert.equal(f.reads, 0);
    assert.deepEqual(f.writes, []);

    f.setRemote("b{}");
    await f.sync();
    f.removeRemote();
    f.state.local = "c{}";
    await f.sync();
    assert.deepEqual(f.writes, []);

    f.setRemote("external{} ");
    await f.sync();
    assert.deepEqual(f.writes, []);
    assert.equal(f.snapshot(), "external{} ");
});

test("a lost write response is acknowledged only after the new authenticated revision matches", async t => {
    const f = fixture(t);
    const initial = f.setRemote("b{}");
    await f.sync();
    f.state.local = "c{}";
    f.state.loseReply = true;
    await assert.rejects(f.sync(), { code: "unavailable" });
    assert.equal(f.snapshot(), "c{}");
    const previouslyAccepted = f.entry;

    f.state.local = "d{}";
    f.state.loseReply = false;
    await f.sync();
    assert.equal(f.reads, 2);
    assert.deepEqual(f.writes, [initial.etag, previouslyAccepted.etag]);
    assert.deepEqual(f.notifications, []);
    assert.equal(f.snapshot(), "d{}");
});

test("a concurrent update between the verified read and PUT wins the CAS and is preserved", async t => {
    const f = fixture(t);
    const initial = f.setRemote("b{}");
    await f.sync();
    f.state.local = "c{}";
    f.state.onWrite = () => { f.setRemote("race{} "); };
    await f.sync();
    f.state.onWrite = undefined;
    await f.sync();
    assert.deepEqual(f.writes, [initial.etag]);
    assert.equal(f.snapshot(), "race{} ");
    assert.equal(f.state.local, "c{}");
    assert.equal(f.notifications.length, 1);
});

test("a failed integrity check or session change during a read cannot establish consent to upload", async t => {
    const f = fixture(t);
    f.setRemote("b{}");
    f.state.corrupt = true;
    await assert.rejects(f.sync(), { code: "integrity" });
    f.state.corrupt = false;
    f.state.local = "c{}";
    f.state.onRead = () => { f.state.active = false; };
    await f.sync();
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.notifications, []);
});
