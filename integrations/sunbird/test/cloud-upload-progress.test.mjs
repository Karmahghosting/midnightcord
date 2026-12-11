/*
 * Verify how Cloud upload-only sessions resume against authenticated baselines.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { createSunbirdCloudCrypto } from "../cloud-crypto.mts";
import { createUploadCheckpoint } from "../cloud-upload-checkpoint.mts";
import { createSunbirdUploadProgress } from "../cloud-upload-progress.mts";

const etag = (version, checksum = "A") => `"${version}-${checksum.repeat(42)}A"`;
const field = "unindentEnabled";

function fixture(t) {
    const crypto = createSunbirdCloudCrypto("mcc1-" + "A".repeat(43));
    t.after(() => crypto.close());
    const codec = createUploadCheckpoint(crypto, {
        accountId: "123456789012345678", mode: "push", protectedKey: "ab"
    });
    return checkpoint => createSunbirdUploadProgress(codec, checkpoint);
}

test("a verified missing field and a local false value remain distinct across restart", t => {
    const resume = fixture(t);
    const initial = resume();
    assert.equal(initial.observe(field, true, null, true), undefined);

    const reopened = resume(initial.snapshot(etag(1)));
    assert.equal(reopened.observe(field, false, null, false), "send");
    const retry = resume(reopened.snapshot(etag(1)));
    assert.equal(retry.observe(field, false, null, false), "send", "a pending write is not part of the baseline");

    retry.record(field, false);
    const acknowledged = resume(retry.snapshot(etag(2)));
    assert.equal(acknowledged.observe(field, false, false, false), undefined);
});

test("concurrent changes are remembered until local and remote values converge", t => {
    const resume = fixture(t);
    const initial = resume();
    assert.equal(initial.observe(field, true, true, true), undefined);

    const reopened = resume(initial.snapshot(etag(1)));
    assert.equal(reopened.observe(field, false, null, false), "conflict");
    const conflicted = resume(reopened.snapshot(etag(2)));
    assert.equal(conflicted.observe(field, false, true, false), undefined, "restoring the old remote value does not clear a conflict");
    assert.equal(conflicted.observe(field, false, false, false), undefined);
    assert.equal(conflicted.observe(field, true, false, false), "send");
});

test("a newly seeded item never inherits the previous item's changes", t => {
    const resume = fixture(t);
    const initial = resume();
    assert.equal(initial.observe(field, true, true, true), undefined);
    const reopened = resume(initial.snapshot(etag(1)));
    assert.equal(reopened.begin(etag(1, "B")), true);
    assert.equal(reopened.observe(field, false, true, false), undefined);
    const reseeded = resume(reopened.snapshot(etag(1, "B")));
    assert.equal(reseeded.observe(field, false, true, false), undefined);
    assert.equal(reseeded.observe(field, true, null, true), "conflict");
});
