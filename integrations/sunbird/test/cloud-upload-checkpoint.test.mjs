/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { hkdfSync, createHmac } from "node:crypto";
import { test } from "node:test";

import cloudCrypto from "../../../src/api/SettingsSync/cloudCrypto.ts";
import { createSunbirdCloudCrypto } from "../cloud-crypto.mts";
import { maxSettingsCheckpointLength } from "../cloud-remembered.mts";
import { createUploadCheckpoint } from "../cloud-upload-checkpoint.mts";
import { tagField } from "../custom-command-tags.mts";
import { portableSettingFields } from "../portable-settings.mjs";
import { textRuleFields } from "../text-replace-rule-settings.mts";

const { createCloudKey } = cloudCrypto;
const profile = {
    accountId: "123456789012345678",
    mode: "pushCss",
    protectedKey: "ab".repeat(200)
};
const etag = `"17-${"H".repeat(42)}A"`;

function fixture(t, key = createCloudKey()) {
    const crypto = createSunbirdCloudCrypto(key);
    t.after(crypto.close);
    return { key, crypto, codec: createUploadCheckpoint(crypto, profile) };
}

function snapshot(codec) {
    return {
        etag,
        fields: {
            unindentEnabled: { local: codec.fingerprint("unindentEnabled", true), remote: codec.fingerprint("unindentEnabled", false) },
            unitConverterUnits: { local: codec.fingerprint("unitConverterUnits", "imperial"),
                remote: codec.fingerprint("unitConverterUnits", "metric"), conflict: true }
        }
    };
}

test("signs a canonical receipt with the exact field and persisted profile binding", t => {
    const { codec, key, crypto } = fixture(t);
    const initial = snapshot(codec);
    const encoded = codec.encode(initial);
    const backwards = { etag, fields: Object.fromEntries(Object.entries(initial.fields).reverse()) };
    assert.equal(codec.encode(backwards), encoded);
    assert.deepEqual(codec.decode(encoded), initial);
    assert.notEqual(codec.decode(encoded).fields, initial.fields);
    assert.doesNotMatch(encoded, /imperial|metric|mcc1-|mc1\.|123456789012345678/);
    assert.ok(!encoded.includes(profile.protectedKey));

    const salt = "Midnightcord Cloud v1";
    const encryption = hkdfSync("sha256", Buffer.from(key.slice(5), "base64url"), salt, "encryption", 32);
    const signingKey = hkdfSync("sha256", Buffer.from(encryption), salt, "cloud-upload-checkpoint-hmac-v1", 32);
    const scope = JSON.stringify([profile.accountId, profile.mode, profile.protectedKey, "settings"]);
    const stored = JSON.parse(encoded);
    const { proof, ...record } = stored;
    assert.equal(proof, createHmac("sha256", Buffer.from(signingKey)).update("snapshot:" + scope + ":" + JSON.stringify(record)).digest("base64url"));

    const value = "Boîte 🎨";
    assert.equal(codec.fingerprint("toneIndicatorsPrefix", value),
        createHmac("sha256", Buffer.from(signingKey)).update("value:" + scope + ":" + JSON.stringify(["toneIndicatorsPrefix", value])).digest("base64url"));

    const reopened = createSunbirdCloudCrypto(key);
    t.after(reopened.close);
    assert.deepEqual(createUploadCheckpoint(reopened, profile).decode(encoded), initial);
    crypto.close();
    assert.equal(codec.decode(encoded), null);
    assert.throws(() => codec.fingerprint("unindentEnabled", true), /fermée/);
    assert.throws(() => codec.encode(initial), /fermée/);
});

test("direct TextReplace checkpoints retain fingerprints instead of local or remote rule content", t => {
    const { codec } = fixture(t);
    const key = "textReplaceRegexRules";
    const local = JSON.stringify([{ find: "/^marque locale$/", replace: "texte de la règle locale" }]);
    const remote = JSON.stringify([{ find: "ancienne sauvegarde", replace: "texte de Classic" }]);
    const fields = { [key]: { local: codec.fingerprint(key, local), remote: codec.fingerprint(key, remote) } };
    const encoded = codec.encode({ etag, fields });
    assert.doesNotMatch(encoded, /marque locale|sauvegarde|texte de Classic/);
    assert.deepEqual(codec.decode(encoded), { etag, fields });
});

test("CustomCommands checkpoints keep proofs for account-scoped lists without persisting template content", t => {
    const { codec } = fixture(t);
    const key = "customCommandsTagsList";
    const local = JSON.stringify([{ name: "brouillon", body: "Contenu local" }]);
    const remote = JSON.stringify([{ name: "cloud", body: "Contenu Cloud" }]);
    const fields = { [key]: { local: codec.fingerprint(key, local), remote: codec.fingerprint(key, remote) } };
    const encoded = codec.encode({ etag, fields });
    assert.doesNotMatch(encoded, /brouillon|Contenu|tagsList/);
    assert.deepEqual(codec.decode(encoded), { etag, fields });
});

test("separates value types, field names, modes, accounts, profile replacements and Cloud items", t => {
    const { codec, crypto } = fixture(t);
    const original = snapshot(codec);
    const encoded = codec.encode(original);
    const fingerprint = codec.fingerprint("unindentEnabled", true);
    assert.notEqual(fingerprint, codec.fingerprint("secretGuardEnabled", true));
    assert.notEqual(fingerprint, codec.fingerprint("unindentEnabled", "true"));
    assert.notEqual(codec.fingerprint("unindentEnabled", null), codec.fingerprint("unindentEnabled", "null"));
    assert.notEqual(codec.fingerprint("unindentEnabled", 1), codec.fingerprint("unindentEnabled", "1"));
    for (const binding of [
        { ...profile, accountId: "223456789012345678" },
        { ...profile, mode: "push" },
        { ...profile, mode: "write" },
        { ...profile, mode: "writeCss" },
        { ...profile, protectedKey: "cd".repeat(200) },
        { ...profile, item: "quickCss" }
    ]) {
        const independent = createUploadCheckpoint(crypto, binding);
        assert.equal(independent.decode(encoded), null);
        const field = binding.item === "quickCss" ? "quickCss" : "unindentEnabled";
        assert.notEqual(independent.fingerprint(field, true), fingerprint);
    }

    const css = createUploadCheckpoint(crypto, { ...profile, item: "quickCss" });
    const text = ".fixture { content: 'Étoile 🌙'; }";
    const cssSnapshot = { etag, fields: { quickCss: {
        local: css.fingerprint("quickCss", text), remote: css.fingerprint("quickCss", null)
    } } };
    const cssEncoded = css.encode(cssSnapshot);
    assert.deepEqual(css.decode(cssEncoded), cssSnapshot);
    assert.ok(!cssEncoded.includes(text));
    assert.equal(codec.decode(cssEncoded), null);

    // Empty fields are structurally valid for either item. Only the binding prevents replay.
    assert.equal(css.decode(codec.encode({ etag, fields: {} })), null);
    assert.equal(codec.decode(css.encode({ etag, fields: {} })), null);
    const anotherCloud = createSunbirdCloudCrypto(createCloudKey());
    t.after(anotherCloud.close);
    assert.equal(createUploadCheckpoint(anotherCloud, profile).decode(encoded), null);
});

test("refuses tampered or noncanonical metadata, conflicts and proofs", t => {
    const { codec } = fixture(t);
    const stored = codec.encode(snapshot(codec));
    const withChange = update => {
        const value = JSON.parse(stored);
        update(value);
        return JSON.stringify(value);
    };
    for (const bad of [
        null, {}, 1, "", "[".repeat(maxSettingsCheckpointLength + 1), stored + "\n",
        stored.replace('"version":1', '"version":1,"version":1'),
        withChange(value => { value.version = 2; }),
        withChange(value => { value.etag = value.etag.replace('"17-', '"18-'); }),
        withChange(value => { value.fields.unitConverterUnits.conflict = false; }),
        withChange(value => { delete value.fields.unitConverterUnits.conflict; }),
        withChange(value => { value.fields.unindentEnabled.conflict = true; }),
        withChange(value => { value.fields.unindentEnabled.local = value.fields.unindentEnabled.remote; }),
        withChange(value => { value.fields.unindentEnabled.extra = true; }),
        withChange(value => { value.unknown = true; }),
        withChange(value => { value.proof = value.proof.slice(0, -1) + "B"; }),
        withChange(value => { value.proof = "K".repeat(42) + "A"; })
    ]) assert.equal(codec.decode(bad), null);
});

test("rejects foreign field names, unsupported bindings, oversized data and invalid ETags", t => {
    const { codec, crypto } = fixture(t);
    for (const binding of [
        { ...profile, mode: "manual" },
        { ...profile, mode: "receive" },
        { ...profile, mode: "write", item: "quickCss" },
        { ...profile, mode: "push", item: "quickCss" },
        { ...profile, item: "history" },
        { ...profile, accountId: "123456789012345678\n" },
        { ...profile, protectedKey: "FF" },
        { ...profile, protectedKey: profile.protectedKey + "a" }
    ]) assert.throws(() => createUploadCheckpoint(crypto, binding), /invalide/);

    for (const [field, value] of [
        ["foreign", true], ["__proto__", false], ["quickCss", ""], ["unindentEnabled", NaN],
        ["unindentEnabled", Infinity], ["unindentEnabled", undefined], ["toneIndicatorsPrefix", "a".repeat(256 * 1024 + 1)]
    ]) assert.throws(() => codec.fingerprint(field, value), /invalide/);

    for (const invalid of [
        { ...snapshot(codec), etag: "*" },
        { ...snapshot(codec), etag: `"${Number.MAX_SAFE_INTEGER + 1}-${"H".repeat(42)}A"` },
        { ...snapshot(codec), etag: etag + "\n" },
        { ...snapshot(codec), etag: etag.slice(0, -2) + 'B"' },
        { ...snapshot(codec), fields: { foreign: { local: "H".repeat(42) + "A", remote: "H".repeat(42) + "A" } } },
        { ...snapshot(codec), fields: { unindentEnabled: { local: "bad", remote: "H".repeat(42) + "A" } } },
        { ...snapshot(codec), fields: { unindentEnabled: { ...snapshot(codec).fields.unindentEnabled, conflict: false } } }
    ]) assert.throws(() => codec.encode(invalid), /invalide/);
});

test("the complete known native settings catalog fits the bound without plaintext values", t => {
    const { codec } = fixture(t);
    const unique = "private-fixture-checkpoint-value-" + createCloudKey();
    const fields = Object.fromEntries([...portableSettingFields, ...textRuleFields, tagField].map(({ key }) => [
        key, { local: codec.fingerprint(key, unique), remote: codec.fingerprint(key, null), conflict: true }
    ]));
    const kept = fields.betterRoleDotEnabled.local;
    fields.betterRoleDotEnabled = { local: kept, remote: kept, conflict: true };
    const encoded = codec.encode({ etag, fields });
    assert.ok(encoded.length <= maxSettingsCheckpointLength);
    assert.ok(!encoded.includes(unique));
    const compact = JSON.parse(encoded);
    assert.equal(compact.version, 3);
    assert.equal(compact.fields.unindentEnabled, fields.unindentEnabled.local + fields.unindentEnabled.remote + "!");
    assert.equal(compact.fields.betterRoleDotEnabled, kept + "!");
    assert.deepEqual(codec.decode(encoded), { etag, fields });
    assert.equal(codec.encode({ etag, fields: Object.fromEntries(Object.entries(fields).reverse()) }), encoded);
    compact.fields.unindentEnabled = compact.fields.unindentEnabled.slice(0, -1);
    assert.equal(codec.decode(JSON.stringify(compact)), null);
});

test("older compact receipts remain authenticated and decodable", t => {
    const { codec } = fixture(t);
    const keys = [...portableSettingFields, ...textRuleFields, tagField].map(({ key }) => key).slice(0, 250);
    const fields = Object.fromEntries(keys.map(key => [
        key, { local: codec.fingerprint(key, true), remote: codec.fingerprint(key, null), conflict: true }
    ]));
    const encoded = codec.encode({ etag, fields });
    const compact = JSON.parse(encoded);
    assert.equal(compact.version, 2);
    const [key] = keys;
    assert.deepEqual(compact.fields[key], [fields[key].local, fields[key].remote, true]);
    assert.deepEqual(codec.decode(encoded), { etag, fields });
    compact.fields[key][2] = false;
    assert.equal(codec.decode(JSON.stringify(compact)), null);
});
