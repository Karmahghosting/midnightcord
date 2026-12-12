/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { createHash, createHmac, hkdfSync } from "node:crypto";
import test from "node:test";

import { createSunbirdCloudCrypto } from "../cloud-crypto.mts";
import { registerSunbirdCloudDirect } from "../cloud-direct-sync.mts";
import { createSunbirdRememberedCloud } from "../cloud-remembered.mts";
import { createSunbirdGifPublicationConsent } from "../gif-teams-cloud.mts";

const firstAccount = "1290070000000000001";
const secondAccount = "1290070000000000002";
const keyPrefix = "gifTeamsPublicationConsent.v1.";
const keyBytes = Buffer.alloc(32, 19);
const digest = value => createHash("sha256").update(value).digest("base64url");
const teamId = index => "T".repeat(20) + String(index).padStart(2, "0");

function receipt(fields = {}) {
    return {
        teamId: teamId(0), folderId: null, scope: "sharing", revision: 1, digest: digest("fixture GIF selection"), ...fields
    };
}

function session(accountId = firstAccount, { persistent = true, bytes = keyBytes } = {}) {
    const crypto = createSunbirdCloudCrypto("mcc1-" + bytes.toString("base64url"));
    return {
        crypto,
        cloud: {
            accountId, persistent,
            authorization() { assert.fail("publication consent does not need a bearer"); },
            signConsent: scope => crypto.signGifTeamsConsent(accountId, scope),
            signPublication: record => crypto.signGifTeamsPublication(accountId, record)
        }
    };
}

function fixture() {
    const values = new Map();
    const writes = [];
    const storage = {
        get: key => structuredClone(values.get(key)),
        set(key, value) { values.set(key, structuredClone(value)); writes.push(key); },
        delete(key) { values.delete(key); writes.push(key); }
    };
    return {
        storage, writes,
        consent: createSunbirdGifPublicationConsent(storage),
        load: (accountId = firstAccount) => storage.get(keyPrefix + accountId),
        replace: (value, accountId = firstAccount) => storage.set(keyPrefix + accountId, value)
    };
}

test("signs a canonical receipt separately from scope consent and binds the exact account and scope", () => {
    const { crypto, cloud } = session();
    const record = receipt({ folderId: "l" + digest("legacy folder"), revision: 8, scope: "management" });
    const salt = "Midnightcord Cloud v1";
    const encryption = hkdfSync("sha256", keyBytes, salt, "encryption", 32);
    const signingKey = hkdfSync("sha256", encryption, salt, "gif-teams-publication-hmac-v1", 32);
    const message = "midnightcord-gif-teams-publication-v1:"
        + JSON.stringify([firstAccount, record.teamId, record.folderId, record.scope, record.revision, record.digest]);
    const proof = cloud.signPublication(record);
    assert.equal(proof, createHmac("sha256", signingKey).update(message).digest("base64url"));
    assert.equal(cloud.signPublication(Object.fromEntries(Object.entries(record).reverse())), proof);
    assert.notEqual(cloud.signConsent("management"), proof);
    assert.notEqual(crypto.signGifTeamsPublication(secondAccount, record), proof);
    assert.notEqual(cloud.signPublication({ ...record, scope: "sharing" }), proof);
    assert.notEqual(cloud.signPublication({ ...record, revision: 9 }), proof);
    const pending = { ...record, pendingDigest: digest("next selection") };
    const pendingMessage = "midnightcord-gif-teams-publication-v1:"
        + JSON.stringify([firstAccount, record.teamId, record.folderId, record.scope, record.revision, record.digest, pending.pendingDigest]);
    assert.equal(cloud.signPublication(pending), createHmac("sha256", signingKey).update(pendingMessage).digest("base64url"));
    assert.notEqual(cloud.signPublication(pending), proof);
    assert.notEqual(cloud.signPublication({ ...pending, pendingDigest: digest("different selection") }), cloud.signPublication(pending));
    assert.equal(cloud.signPublication({ ...pending, pendingDigest: record.digest }), null);
    assert.equal(cloud.signPublication({ ...pending, revision: Number.MAX_SAFE_INTEGER }), null);
    crypto.close();
    assert.equal(cloud.signPublication(record), null);
});

test("journals and settles a pending publication only against the exact currently signed source", () => {
    const tool = fixture();
    const { cloud, crypto } = session();
    const previous = receipt({ folderId: "f2", revision: 9 });
    const sibling = receipt({ teamId: teamId(1) });
    const pending = { ...previous, pendingDigest: digest("pending publication") };
    const committed = { ...previous, revision: 10, digest: pending.pendingDigest };
    assert.ok(tool.consent.remember(firstAccount, cloud, previous));
    assert.ok(tool.consent.remember(firstAccount, cloud, sibling));
    assert.equal(tool.consent.remember(firstAccount, cloud, pending), false);
    assert.equal(tool.consent.replace(firstAccount, cloud, { ...previous, folderId: "f3" }, { ...pending, folderId: "f3" }), false);
    assert.ok(tool.consent.replace(firstAccount, cloud, previous, pending));
    assert.ok(tool.consent.replace(firstAccount, cloud, previous, pending));
    assert.deepEqual(tool.consent.readAll(firstAccount, cloud), [sibling, pending]);
    assert.equal(tool.consent.remember(firstAccount, cloud, committed), false);
    assert.equal(tool.consent.replace(firstAccount, cloud, pending, { ...committed, digest: digest("a different write") }), false);
    assert.equal(tool.consent.replace(firstAccount, cloud, pending, { ...committed, scope: "management" }), false);
    assert.ok(tool.consent.replace(firstAccount, cloud, pending, previous));
    assert.ok(tool.consent.replace(firstAccount, cloud, previous, pending));
    assert.ok(tool.consent.replace(firstAccount, cloud, pending, committed));
    assert.equal(tool.consent.replace(firstAccount, cloud, pending, null), false);
    assert.deepEqual(tool.consent.readAll(firstAccount, cloud), [sibling, committed]);
    assert.ok(tool.consent.replace(firstAccount, cloud, committed, null));
    assert.deepEqual(tool.consent.readAll(firstAccount, cloud), [sibling]);
    crypto.close();
});

test("a legacy confirmed proof cannot be reused as a pending write", () => {
    const tool = fixture();
    const { cloud, crypto } = session();
    const previous = receipt();
    const different = digest("unsigned pending");
    const pending = { ...previous, pendingDigest: different };
    const confirmedProof = cloud.signPublication(previous);
    const pendingProof = cloud.signPublication(pending);
    for (const [record, proof] of [[pending, confirmedProof], [previous, pendingProof], [{ ...pending, pendingDigest: digest("tampered") }, pendingProof]]) {
        tool.replace([{ record, proof }]);
        assert.deepEqual(tool.consent.readAll(firstAccount, cloud), []);
    }
    crypto.close();
});

test("stores only signed receipts from a persistent, matching Cloud session", () => {
    const tool = fixture();
    const { cloud, crypto } = session();
    const ephemeral = { ...cloud, persistent: false };
    const unbound = { ...cloud, accountId: undefined };
    const unsigned = { ...cloud, signPublication: undefined };
    const record = receipt({ folderId: "f2" });
    for (const candidate of [ephemeral, unbound, unsigned]) {
        assert.equal(tool.consent.remember(firstAccount, candidate, record), false);
        assert.deepEqual(tool.consent.readAll(firstAccount, candidate), []);
    }
    assert.equal(tool.consent.remember(secondAccount, cloud, record), false);
    assert.equal(tool.consent.remember("invalid", cloud, record), false);
    assert.deepEqual(tool.writes, []);
    assert.equal(tool.consent.remember(firstAccount, cloud, record), true);
    assert.deepEqual(tool.load(), [{ record, proof: cloud.signPublication(record) }]);
    assert.deepEqual(tool.consent.readAll(firstAccount, cloud), [record]);
    assert.equal(tool.consent.remember(firstAccount, cloud, record), true);
    assert.equal(tool.writes.length, 1);
    assert.doesNotMatch(JSON.stringify(tool.load()), /mcc1-|mc1\.|https?:|authoriz|grant|url/i);
    crypto.close();
    assert.deepEqual(tool.consent.readAll(firstAccount, cloud), []);
    assert.equal(tool.consent.remember(firstAccount, cloud, receipt({ folderId: "f3" })), false);
});

test("rejects malformed or tampered identities, scopes, revisions, digests and stored proofs", () => {
    const tool = fixture();
    const { cloud } = session();
    const other = session(secondAccount).cloud;
    const wrongKey = session(firstAccount, { bytes: Buffer.alloc(32, 23) }).cloud;
    const record = receipt({ folderId: "f1", scope: "management", revision: 15 });
    for (const malformed of [
        receipt({ teamId: "not-a-team" }), receipt({ folderId: "f0" }), receipt({ folderId: "f01" }),
        receipt({ folderId: "f9007199254740992" }), receipt({ folderId: "l" + "B".repeat(43) }),
        receipt({ revision: 0 }), receipt({ revision: 1.5 }), receipt({ revision: Number.MAX_SAFE_INTEGER + 1 }),
        receipt({ revision: "15" }), receipt({ scope: "read" }), receipt({ digest: "B".repeat(43) }),
        { ...record, url: "https://tenor.com/view/not-a-storage-field" }
    ]) {
        assert.equal(tool.consent.remember(firstAccount, cloud, malformed), false);
    }
    assert.deepEqual(tool.writes, []);
    assert.equal(tool.consent.remember(firstAccount, cloud, record), true);
    const stored = tool.load()[0];

    for (const tampered of [
        { ...stored, record: { ...record, teamId: teamId(2) } },
        { ...stored, record: { ...record, folderId: null } },
        { ...stored, record: { ...record, scope: "sharing" } },
        { ...stored, record: { ...record, revision: 16 } },
        { ...stored, record: { ...record, digest: digest("changed") } },
        { ...stored, proof: cloud.signConsent("management") },
        { ...stored, proof: digest("unsigned") },
        { ...stored, grant: "fixture" }
    ]) {
        tool.replace([tampered]);
        assert.deepEqual(tool.consent.readAll(firstAccount, cloud), []);
    }
    tool.replace([stored]);
    tool.replace([stored], secondAccount);
    assert.deepEqual(tool.consent.readAll(secondAccount, other), []);
    assert.deepEqual(tool.consent.readAll(secondAccount, cloud), []);
    assert.deepEqual(tool.consent.readAll(firstAccount, wrongKey), []);
    assert.deepEqual(tool.consent.readAll(firstAccount, session().cloud), [record]);
});

test("updates and forgets receipts without evicting siblings or accepting a stale revision", () => {
    const tool = fixture();
    const { cloud } = session();
    const records = Array.from({ length: 10 }, (_, index) => receipt({ teamId: teamId(index) }));
    for (const record of records) assert.equal(tool.consent.remember(firstAccount, cloud, record), true);
    assert.equal(tool.consent.remember(firstAccount, cloud, receipt({ teamId: teamId(10) })), false);
    const update = receipt({ scope: "management", folderId: "f5", revision: 2 });
    assert.equal(tool.consent.remember(firstAccount, cloud, update), true);
    assert.equal(tool.consent.remember(firstAccount, cloud, records[0]), false);
    assert.deepEqual(tool.consent.readAll(firstAccount, cloud), [...records.slice(1), update]);

    const other = session(secondAccount).cloud;
    assert.equal(tool.consent.remember(secondAccount, other, records[0]), true);
    tool.consent.forget(firstAccount, "invalid");
    tool.consent.forget(firstAccount, teamId(3));
    assert.deepEqual(tool.consent.readAll(firstAccount, cloud), [...records.slice(1).filter(record => record.teamId !== teamId(3)), update]);
    tool.consent.forget(firstAccount);
    assert.equal(tool.load(), undefined);
    assert.deepEqual(tool.consent.readAll(secondAccount, other), [records[0]]);
});

test("detaches only the selected account's folder receipts without the Cloud key or a new proof", () => {
    const tool = fixture();
    const { cloud, crypto } = session();
    const another = session(secondAccount);
    const tracked = [receipt({ teamId: teamId(0), folderId: "f1" }), receipt({ teamId: teamId(1), folderId: "f1" })];
    const retained = [receipt({ teamId: teamId(2), folderId: "f2" }), receipt({ teamId: teamId(3) })];
    for (const record of [...tracked, ...retained]) assert.ok(tool.consent.remember(firstAccount, cloud, record));
    assert.ok(tool.consent.replace(firstAccount, cloud, tracked[0], { ...tracked[0], pendingDigest: digest("pending fixture") }));
    assert.ok(tool.consent.remember(secondAccount, another.cloud, tracked[0]));
    const before = tool.load();
    const siblingAccount = tool.load(secondAccount);
    crypto.close();
    assert.deepEqual(new Set(tool.consent.folderTeams(firstAccount, "f1")), new Set(tracked.map(record => record.teamId)));
    assert.equal(tool.consent.forgetFolder("invalid", "f1"), false);
    assert.equal(tool.consent.forgetFolder(firstAccount, "f0"), false);
    assert.equal(tool.consent.forgetFolder(firstAccount, "f1"), true);
    assert.deepEqual(tool.load(), before.filter(entry => entry.record.folderId !== "f1"));
    assert.deepEqual(tool.load(secondAccount), siblingAccount);
    assert.deepEqual(tool.consent.folderTeams(firstAccount, "f1"), []);
    const originalKey = session();
    assert.deepEqual(tool.consent.readAll(firstAccount, originalKey.cloud), retained);
    originalKey.crypto.close();
    another.crypto.close();
});

test("ignores conflicting duplicate receipts and does not rewrite oversized or damaged storage", () => {
    const tool = fixture();
    const { cloud } = session();
    const refs = [receipt(), receipt({ revision: 2 }), receipt({ teamId: teamId(1) })];
    const entries = refs.map(record => ({ record, proof: cloud.signPublication(record) }));
    tool.replace(entries);
    assert.deepEqual(tool.consent.readAll(firstAccount, cloud), [refs[2]]);

    for (const bad of [null, { data: entries }, Array(11).fill(entries[0])]) {
        tool.replace(bad);
        assert.deepEqual(tool.consent.readAll(firstAccount, cloud), []);
        assert.equal(tool.consent.remember(firstAccount, cloud, receipt()), false);
        assert.deepEqual(tool.load(), bad);
    }
});

function directFixture() {
    let activeAccount = firstAccount;
    let command;
    const choices = [];
    const values = new Map([
        ["cloudDirectProfile.v1." + firstAccount, { mode: "receive", protectedKey: "ab" }]
    ]);
    const cloudKey = "mcc1-" + keyBytes.toString("base64url");
    const remembered = createSunbirdRememberedCloud({
        get: key => values.get(key),
        set(key, value) { values.set(key, value); },
        delete(key) { values.delete(key); },
        keys: () => [...values.keys()]
    }, {
        async protect() { return "ab"; },
        async unprotect() { return cloudKey; }
    }, async () => ({ id: activeAccount }));
    const direct = registerSunbirdCloudDirect({
        fetch: () => new Promise(() => { }),
        sleep: () => new Promise(() => { }),
        remembered,
        commands: { register(registered) { command = registered; } },
        ui: {
            async showSheet() { return choices.shift(); },
            toast() { }
        }
    }, accountId => accountId === activeAccount, () => true, () => ({}), () => undefined);
    return {
        direct, remembered,
        switchTo(accountId) { activeAccount = accountId; },
        run(lifetimeChoice) {
            choices.push(0, lifetimeChoice);
            return command.execute("", { currentUserId: activeAccount, options: { fichier: { data: Buffer.from(cloudKey) } } });
        }
    };
}

test("revokes publication for an explicit Cloud stop on the current known account only", async () => {
    const tool = directFixture();
    const revoked = [];
    const unsubscribe = tool.direct.gifTeamsCloudAccess.onPublicationRevoked(accountId => revoked.push(accountId));
    await tool.direct.resume(firstAccount);
    const linked = tool.direct.gifTeamsCloudAccess.get(firstAccount);
    assert.equal(linked.accountId, firstAccount);
    assert.ok(linked.signPublication(receipt()));
    assert.deepEqual(revoked, []);

    tool.direct.stop();
    assert.equal(linked.signPublication(receipt()), null);
    assert.ok(tool.remembered.read(firstAccount));
    assert.deepEqual(revoked, []);

    await tool.direct.resume(firstAccount);
    tool.switchTo(secondAccount);
    tool.direct.stopButton.onPress();
    assert.ok(tool.remembered.read(firstAccount));
    assert.deepEqual(revoked, []);

    tool.switchTo(firstAccount);
    tool.direct.stopButton.onPress();
    assert.equal(tool.remembered.read(firstAccount), undefined);
    assert.deepEqual(revoked, [firstAccount]);
    unsubscribe();
    tool.direct.stopButton.onPress();
    assert.deepEqual(revoked, [firstAccount]);
});

test("temporary Cloud pairing revokes only when it replaces a remembered profile", async () => {
    const tool = directFixture();
    const revoked = [];
    tool.direct.gifTeamsCloudAccess.onPublicationRevoked(accountId => revoked.push(accountId));
    await tool.run(2);
    assert.ok(tool.remembered.read(firstAccount));
    assert.deepEqual(revoked, []);

    await tool.run(0);
    const temporary = tool.direct.gifTeamsCloudAccess.get(firstAccount);
    assert.equal(temporary.persistent, false);
    assert.equal(temporary.signPublication(receipt()), null);
    assert.equal(tool.remembered.read(firstAccount), undefined);
    assert.deepEqual(revoked, [firstAccount]);

    tool.direct.stop();
    await tool.run(0);
    assert.deepEqual(revoked, [firstAccount]);
    tool.direct.stop();
});
