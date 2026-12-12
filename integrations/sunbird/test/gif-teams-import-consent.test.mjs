/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { createHmac, hkdfSync } from "node:crypto";
import test from "node:test";

import { createSunbirdCloudCrypto } from "../cloud-crypto.mts";
import { createSunbirdGifImportConsent, createSunbirdGifTeamsConsent, sunbirdGifTeamsScopes } from "../gif-teams-cloud.mts";

const account = "123456789012345678";
const second = "223456789012345678";
const keyBytes = Buffer.alloc(32, 19);
const cloudKey = bytes => "mcc1-" + bytes.toString("base64url");
const key = "gifTeamsImportConsent.v1." + account;
const teamId = index => "T".repeat(20) + String(index).padStart(2, "0");
const record = (index = 0, scope = "read") => ({ teamId: teamId(index), viewerId: "V".repeat(24), scope });

function session(t, { accountId = account, persistent = true, bytes = keyBytes } = {}) {
    const crypto = createSunbirdCloudCrypto(cloudKey(bytes));
    t.after(() => crypto.close());
    const cloud = {
        accountId, persistent,
        authorization() { assert.fail("import consent does not need the session bearer"); },
        signConsent: scope => crypto.signGifTeamsConsent(accountId, scope),
        signGifImport: receipt => crypto.signGifTeamsImport(accountId, receipt)
    };
    return { cloud, crypto };
}

function fixture() {
    const values = new Map();
    const writes = [];
    let writing = true;
    const storage = {
        get: key => structuredClone(values.get(key)),
        set(key, value) { if (writing) values.set(key, structuredClone(value)); writes.push(key); },
        delete(key) { if (writing) values.delete(key); writes.push(key); }
    };
    const scopes = createSunbirdGifTeamsConsent(storage);
    return {
        storage, writes,
        tool: createSunbirdGifImportConsent(storage),
        rememberScope(cloud, scope = "read") {
            return scopes.remember(cloud.accountId, cloud, sunbirdGifTeamsScopes.find(choice => choice.scope === scope));
        },
        forgetScope: scopes.forget,
        stopWriting() { writing = false; }
    };
}

test("the import signature binds the exact account, team, viewer and grant in its own HMAC domain", t => {
    const { cloud, crypto } = session(t);
    const receipt = record();
    const salt = "Midnightcord Cloud v1";
    const encryption = hkdfSync("sha256", keyBytes, salt, "encryption", 32);
    const secret = hkdfSync("sha256", encryption, salt, "gif-teams-import-hmac-v1", 32);
    const message = "midnightcord-gif-teams-import-v1:" + JSON.stringify([account, receipt.teamId, receipt.viewerId, receipt.scope]);
    const proof = cloud.signGifImport(receipt);
    assert.equal(proof, createHmac("sha256", secret).update(message).digest("base64url"));
    assert.equal(cloud.signGifImport({ scope: receipt.scope, viewerId: receipt.viewerId, teamId: receipt.teamId }), proof);
    assert.notEqual(cloud.signConsent(receipt.scope), proof);
    assert.notEqual(crypto.signGifTeamsImport(second, receipt), proof);
    assert.notEqual(cloud.signGifImport(record(1)), proof);
    assert.notEqual(cloud.signGifImport(record(0, "sharing")), proof);
    assert.notEqual(cloud.signGifImport({ ...receipt, viewerId: "W".repeat(24) }), proof);
    assert.equal(cloud.signGifImport({ ...receipt, viewerId: "W".repeat(23) + "\n" }), null);
    assert.equal(cloud.signGifImport({ ...receipt, scope: "unsupported" }), null);
    assert.equal(cloud.signGifImport({ ...receipt, url: "https://media.tenor.com/other.gif" }), null);
    crypto.close();
    assert.equal(cloud.signGifImport(receipt), null);
});

test("only a matching remembered and signed Teams scope can persist or read import consent", t => {
    const { cloud, crypto } = session(t);
    const f = fixture();
    assert.equal(f.tool.remember(account, cloud, record()), false);
    assert.deepEqual(f.tool.readAll(account, cloud), []);
    assert.deepEqual(f.writes, []);
    for (const { scope } of sunbirdGifTeamsScopes) {
        assert.ok(f.rememberScope(cloud, scope));
        assert.deepEqual(f.tool.readAll(account, cloud), []);
        const receipt = record(0, scope);
        assert.equal(f.tool.remember(account, cloud, receipt), true);
        assert.deepEqual(f.tool.readAll(account, cloud), [receipt]);
        const writes = f.writes.length;
        assert.equal(f.tool.remember(account, cloud, receipt), true);
        assert.equal(f.writes.length, writes);
        const otherScope = scope === "read" ? "sharing" : "read";
        assert.equal(f.tool.remember(account, cloud, record(1, otherScope)), false);
    }

    for (const invalid of [{ ...cloud, persistent: false }, { ...cloud, accountId: second }, { ...cloud, accountId: undefined }, { ...cloud, signGifImport: undefined }]) {
        assert.deepEqual(f.tool.readAll(account, invalid), []);
        assert.equal(f.tool.remember(account, invalid, record(0, "management")), false);
    }
    const wrongKey = session(t, { bytes: Buffer.alloc(32, 23) }).cloud;
    assert.deepEqual(f.tool.readAll(account, wrongKey), []);
    assert.equal(f.tool.remember(account, wrongKey, record(0, "management")), false);
    assert.deepEqual(f.tool.readAll(second, cloud), []);
    assert.doesNotMatch(JSON.stringify(f.storage.get(key)), /https?:|mcc1-|mc1\.|bearer|authorize|grant/i);
    f.forgetScope(account);
    assert.deepEqual(f.tool.readAll(account, cloud), []);
    crypto.close();
    assert.equal(f.tool.remember(account, cloud, record()), false);
});

test("import receipts fail closed on tampering, malformed arrays, duplicates or copied accounts", t => {
    const { cloud } = session(t);
    const f = fixture();
    assert.ok(f.rememberScope(cloud));
    assert.ok(f.tool.remember(account, cloud, record()));
    assert.ok(f.tool.remember(account, cloud, record(1)));
    const [valid, sibling] = f.storage.get(key);
    for (const fixture of [
        { valid }, Array(11).fill(valid), [valid, { ...valid }], [sibling, { ...valid, proof: cloud.signConsent("read") }],
        [sibling, { ...valid, record: { ...valid.record, viewerId: "X".repeat(24) } }],
        [sibling, { ...valid, record: { ...valid.record, scope: "sharing" } }],
        [sibling, { ...valid, record: { ...valid.record, teamId: teamId(9) } }],
        [sibling, { ...valid, account }], [valid, null]
    ]) {
        f.storage.set(key, fixture);
        assert.deepEqual(f.tool.readAll(account, cloud), []);
    }
    const other = session(t, { accountId: second }).cloud;
    f.storage.set("gifTeamsImportConsent.v1." + second, [valid, sibling]);
    assert.ok(f.rememberScope(other));
    assert.deepEqual(f.tool.readAll(second, other), []);
});

test("removes precisely the selected import consent and confirms revocation and storage limits", t => {
    const { cloud } = session(t);
    const f = fixture();
    assert.ok(f.rememberScope(cloud));
    for (let index = 0; index < 10; index++) assert.ok(f.tool.remember(account, cloud, record(index)));
    assert.equal(f.tool.remember(account, cloud, record(10)), false);

    f.tool.forget(account, teamId(1));
    assert.deepEqual(f.tool.readAll(account, cloud).map(item => item.teamId), Array.from({ length: 10 }, (_, index) => teamId(index)).filter(id => id !== teamId(1)));
    f.tool.forget(account);
    assert.equal(f.storage.get(key), undefined);
    assert.ok(f.tool.remember(account, cloud, record()));
    f.stopWriting();
    assert.equal(f.tool.remember(account, cloud, record(1)), false);
    assert.throws(() => f.tool.forget(account, teamId(0)), /Impossible de retirer/);
    assert.throws(() => f.tool.forget(account), /Impossible de retirer/);
});
