/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";

import { checksumSunbirdBytes, createSunbirdCloudCrypto, decodeSunbirdBase64Url, decodeSunbirdCloudText } from "../cloud-crypto.mts";
import { prepareSunbirdQuickCss } from "../cloud-direct-css.mts";
import { createSunbirdCloudJsonClient } from "../cloud-json-client.mts";
import { createUploadCheckpoint } from "../cloud-upload-checkpoint.mts";
import { createSunbirdUploadProgress } from "../cloud-upload-progress.mts";

function fixture(t, { remembered = false, fresh = false } = {}) {
    const crypto = createSunbirdCloudCrypto("mcc1-" + randomBytes(32).toString("base64url"));
    t.after(crypto.close);
    const nonce = () => randomBytes(12);
    const state = {
        local: "a{}", active: true, ownsProfile: true, onRead: undefined, onWrite: undefined, onOwnerCheck: undefined,
        onLocalApply: undefined, afterLocalApply: undefined, corrupt: false, loseReply: false
    };
    const writes = [];
    const applied = [];
    const notifications = [];
    let remote;
    let reads = 0;
    let sync;
    let checkpoint;
    let savedCheckpoint;
    const codec = remembered ? createUploadCheckpoint(crypto, {
        accountId: "123456789012345678", mode: "writeCss", protectedKey: "ab", item: "quickCss"
    }) : undefined;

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

    const uploadTheme = {
        quickCss() { return state.local; },
        get supported() { assert.fail("upload-only must not require a theme renderer"); },
        get setQuickCss() { assert.fail("upload-only must not access the local CSS setter"); }
    };
    const receiveTheme = {
        supported() { return true; },
        quickCss() { return state.local; },
        setQuickCss(next, expected) {
            state.onLocalApply?.();
            if (state.local !== expected) return false;
            applied.push(next);
            state.local = next;
            state.afterLocalApply?.();
            return true;
        }
    };

    function reload(fresh = false) {
        sync = prepareSunbirdQuickCss(remembered ? receiveTheme : uploadTheme, message => notifications.push(message), { uploadOnly: !remembered });
        assert.ok(sync);
        if (!codec) return;
        const progress = createSunbirdUploadProgress(codec, savedCheckpoint);
        checkpoint = {
            progress,
            fresh,
            async checkOwner() { await state.onOwnerCheck?.(); return state.ownsProfile && state.active; },
            async save(revision) {
                if (!await this.checkOwner()) return false;
                savedCheckpoint = revision ? progress.snapshot(revision) : undefined;
                return true;
            }
        };
    }

    reload(fresh);

    return {
        state, writes, applied, notifications, setRemote, reload,
        get reads() { return reads; },
        get entry() { return remote?.entry; },
        get savedCheckpoint() { return savedCheckpoint; },
        get savedState() { return codec?.decode(savedCheckpoint); },
        removeRemote() { remote = undefined; },
        snapshot() { return decodeSunbirdCloudText(crypto.decrypt(decodeSunbirdBase64Url(remote.data))); },
        sync(restoredCss) { return sync(cloud, crypto, remote?.entry ?? null, nonce, () => state.active, restoredCss, checkpoint); }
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

test("a remembered bidirectional QuickCSS session reconciles local-only and remote-only edits made offline", async t => {
    const f = fixture(t, { remembered: true, fresh: true });
    const initial = f.setRemote("remote-initial{}");
    await f.sync();
    assert.deepEqual(f.applied, ["remote-initial{}"]);
    assert.equal(f.savedState.etag, initial.etag);
    assert.doesNotMatch(f.savedCheckpoint, /remote-initial/);

    f.state.local = "local-offline{}";
    f.reload();
    await f.sync();
    await f.sync();
    assert.deepEqual(f.writes, [initial.etag]);
    assert.equal(f.snapshot(), "local-offline{}");
    assert.equal(f.savedState.etag, f.entry.etag);

    f.setRemote("   ");
    f.reload();
    await f.sync();
    assert.deepEqual(f.applied, ["remote-initial{}", ""]);
    assert.equal(f.state.local, "");
    assert.deepEqual(f.writes, [initial.etag]);
    assert.deepEqual(f.notifications, []);
});

test("remembered simultaneous QuickCSS edits persist as a conflict until the sheets converge", async t => {
    const f = fixture(t, { remembered: true, fresh: true });
    f.setRemote("a{}");
    await f.sync();
    f.setRemote("remote-offline{}");
    f.state.local = "local-offline{}";
    f.reload();
    await f.sync();
    assert.equal(f.savedState.fields.quickCss.conflict, true);
    assert.equal(f.snapshot(), "remote-offline{}");
    assert.equal(f.state.local, "local-offline{}");
    assert.equal(f.notifications.length, 1);
    assert.deepEqual(f.applied, []);

    f.state.local = "local-later{}";
    f.reload();
    await f.sync();
    assert.deepEqual(f.writes, []);
    assert.equal(f.notifications.length, 1);
    const converged = f.setRemote(f.state.local);
    await f.sync();
    assert.equal(f.savedState.fields.quickCss.conflict, undefined);
    f.state.local = "local-after-convergence{}";
    await f.sync();
    assert.deepEqual(f.writes, [converged.etag]);
});

test("a remembered sheet without a baseline or after remote deletion is never automatically overwritten or recreated", async t => {
    const f = fixture(t, { remembered: true });
    const initial = f.setRemote("previous{}");
    await f.sync();
    assert.equal(f.state.local, "a{}");
    assert.equal(f.savedState.etag, initial.etag);

    // Detect a new version 1 even if the missing manifest was never observed.
    f.removeRemote();
    const replacement = f.setRemote("new-cloud-sheet{}");
    f.state.local = "offline-local{}";
    f.reload();
    await f.sync();
    assert.equal(f.state.local, "offline-local{}");
    assert.equal(f.snapshot(), "new-cloud-sheet{}");
    assert.equal(f.savedState.etag, replacement.etag);

    f.removeRemote();
    await f.sync();
    assert.equal(f.savedCheckpoint, undefined);
    f.state.local = "kept-after-delete{}";
    await f.sync();
    await f.sync();
    assert.deepEqual(f.applied, []);
    assert.deepEqual(f.writes, []);
    assert.equal(f.entry, undefined);
    assert.equal(f.state.local, "kept-after-delete{}");
});

test("QuickCSS receives require a current owner and a successful local CAS before advancing the checkpoint", async t => {
    const f = fixture(t, { remembered: true, fresh: true });
    const initial = f.setRemote("a{}");
    await f.sync();
    f.setRemote("new-cloud-sheet{}");
    f.state.onOwnerCheck = () => { f.state.ownsProfile = false; };
    await assert.rejects(f.sync(), { code: "credential_changed" });
    assert.equal(f.savedState.etag, initial.etag);
    assert.deepEqual(f.applied, []);

    f.state.ownsProfile = true;
    f.state.onOwnerCheck = () => { f.state.local = "edit-during-account-check{}"; };
    await f.sync();
    assert.equal(f.savedState.etag, initial.etag);
    assert.deepEqual(f.applied, []);

    f.state.local = "a{}";
    f.state.onOwnerCheck = undefined;
    f.state.onLocalApply = () => { f.state.local = "edit-during-compare-and-set{}"; };
    await f.sync();
    assert.equal(f.savedState.etag, initial.etag);
    assert.deepEqual(f.applied, []);
    f.state.onLocalApply = undefined;
    await f.sync();
    assert.equal(f.savedState.fields.quickCss.conflict, true);
    assert.equal(f.snapshot(), "new-cloud-sheet{}");
    assert.equal(f.state.local, "edit-during-compare-and-set{}");
    assert.deepEqual(f.writes, []);
});

test("a local edit immediately after applying QuickCSS does not become an authenticated receipt", async t => {
    const f = fixture(t, { remembered: true, fresh: true });
    const initial = f.setRemote("a{}");
    await f.sync();
    f.setRemote("new-cloud-sheet{}");
    f.state.afterLocalApply = () => { f.state.local = "local-after-apply{}"; };
    await f.sync();
    assert.deepEqual(f.applied, ["new-cloud-sheet{}"]);
    assert.equal(f.savedState.etag, initial.etag);
    await f.sync();
    assert.equal(f.savedState.fields.quickCss.conflict, true);
    assert.equal(f.state.local, "local-after-apply{}");
    assert.deepEqual(f.writes, []);
});
