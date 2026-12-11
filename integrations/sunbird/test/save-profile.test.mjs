/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerSaveProfile } from "../save-profile.mts";

const account = "123456789012345679";
const otherAccount = "223456789012345679";
const channelId = "323456789012345679";
const avatar = "0123456789abcdef0123456789abcdef";
const banner = "a_fedcba9876543210fedcba9876543210";
const now = Date.parse("2026-12-11T12:00:00Z");
const profile = { id: account, global_name: "Élodie 🌙", avatar, banner, accent_color: 0x6bb2f1 };

function fixture({ user = { ...profile }, enabled = true, nativeSave = true, choose, saveResult = "saved", mockMe } = {}) {
    let activeAccount = account;
    let cached = user;
    let command, accountSwitch, unload, changed;
    let removed = 0;
    let reads = 0;
    const saved = [];
    const shown = [];
    const replies = [];
    const state = { saveProfileEnabled: enabled };
    const api = {
        settings: { define(schema) { changed = schema.saveProfileEnabled.onChange; return state; } },
        discord: { async me() {
            reads++;
            return mockMe ? await mockMe(reads, cached) : cached;
        } },
        commands: { register(spec) { command = spec; return () => { removed++; }; } },
        ui: {
            currentPlace: () => ({ currentUserId: activeAccount, channelId }),
            async showSheet(sheet) { shown.push(sheet); return choose?.(controls) ?? 0; },
            ...(nativeSave && { async offerFileDownload(file) {
                saved.push({ filename: file.filename, copy: Buffer.from(file.data), handed: file.data });
                return saveResult;
            } })
        },
        onAccountSwitch(handler) { accountSwitch = handler; },
        onUnload(handler) { unload = handler; }
    };
    const module = registerSaveProfile(api, { enabled }, () => now);
    const controls = {
        switchTo(id) { activeAccount = id; accountSwitch(id); },
        setPlace(id) { activeAccount = id; },
        setCached(next) { cached = next; },
        disable() { state.saveProfileEnabled = false; changed(); },
        unload
    };
    async function run(currentUserId = account, selectedChannel = channelId) {
        const output = await command.execute("", { currentUserId, channelId: selectedChannel, reply(message) { replies.push(message); return "local"; } });
        assert.equal(output, undefined, "the local command result must never be posted");
    }
    return { module, command, controls, run, shown, replies, saved, reads: () => reads, removed: () => removed };
}

test("exports the exact allowlisted cache snapshot in Unicode after a local confirmation", async () => {
    const user = { ...profile };
    for (const key of ["username", "email", "phone", "mfa_enabled", "verified", "token", "status", "custom_status", "bio", "collectibles", "locale", "avatar_decoration_data"]) {
        Object.defineProperty(user, key, { enumerable: true, get() { assert.fail(`must not read ${key}`); } });
    }
    const f = fixture({ user });
    assert.equal(f.command.name, "midnightcord-sauvegarder-profil");
    await f.run(null);
    assert.equal(f.reads(), 2);
    assert.deepEqual(f.shown[0].options, ["Continuer vers l’enregistrement", "Annuler"]);
    assert.match(f.shown[0].text, /Nom d’affichage/);
    assert.match(f.shown[0].text, /Empreinte de la bannière/);
    assert.doesNotMatch(f.shown[0].text, /Élodie|fedcba|1234567890/);
    assert.equal(f.saved[0].filename, "midnightcord-profil-2026-12-11.json");
    assert.deepEqual(JSON.parse(f.saved[0].copy.toString("utf8")), {
        version: 1, source: "sunbird-current-user-cache", accountId: account, exportedAt: "2026-12-11T12:00:00.000Z",
        profile: { globalName: "Élodie 🌙", avatarHash: avatar, bannerHash: banner, accentColor: 0x6bb2f1 }
    });
    assert.ok(f.saved[0].handed.every(byte => byte === 0));
    assert.equal(f.replies.at(-1), "Sauvegarde du profil enregistrée.");
});

test("keeps explicit nullable values, rejects malformed fields, and never falls back to private or inferred values", async t => {
    const invalidNames = [
        ["email-like", "someone@example.invalid"], ["phone-like", "+33 6 12 34 56 78"],
        ["spoofed Unicode", "\u202EAmbiguous"], ["credential-like", "encoded_password = supersecret0123456789"]
    ];
    for (const [label, global_name] of invalidNames) await t.test(label, async () => {
        const f = fixture({ user: {
            id: account, global_name, avatar: null,
            banner: "https://cdn.discordapp.com/banners/123456789012345679/custom.png?hm=private", accent_color: 0,
            username: "private-fallback", status: "nested status"
        } });
        await f.run();
        assert.deepEqual(JSON.parse(f.saved[0].copy.toString()).profile, { avatarHash: null, accentColor: 0 });
        assert.doesNotMatch(f.shown[0].text, /Nom d’affichage|bannière/);
    });

    const empty = fixture({ user: { id: account, avatar: "a_zzz", accent_color: 0x1000000, banner: avatar + "\n" } });
    await empty.run();
    assert.deepEqual(empty.saved, []);
    assert.deepEqual(empty.shown, []);
    assert.match(empty.replies.at(-1), /aucun champ utilisable/);
});

test("does not offer saves without the opt-in, current owner or native capabilities", async () => {
    const missing = fixture({ nativeSave: false });
    assert.equal(missing.command, undefined);
    assert.equal(missing.module, undefined);
    const disabled = fixture({ enabled: false });
    await disabled.run();
    assert.equal(disabled.reads(), 0);
    assert.deepEqual(disabled.saved, []);
    const wrongContext = fixture();
    await wrongContext.run(otherAccount);
    await wrongContext.run(null, "423456789012345679");
    assert.equal(wrongContext.reads(), 0);
    const wrongCache = fixture({ user: { ...profile, id: otherAccount } });
    await wrongCache.run();
    assert.deepEqual(wrongCache.saved, []);
    assert.deepEqual(wrongCache.shown, []);
});

test("cancelled, stale or disabled work is discarded before the native picker", async t => {
    for (const outcome of ["cancel", "profile", "cache", "switch", "foreground", "disable", "unload"]) await t.test(outcome, async () => {
        const f = fixture({ choose(controls) {
            if (outcome === "cancel") return 1;
            if (outcome === "profile") controls.setCached({ ...profile, banner: null });
            if (outcome === "cache") controls.setCached({ ...profile, id: otherAccount });
            if (outcome === "switch") controls.switchTo(otherAccount);
            if (outcome === "foreground") controls.setPlace(otherAccount);
            if (outcome === "disable") controls.disable();
            if (outcome === "unload") controls.unload();
            return 0;
        } });
        await f.run();
        assert.deepEqual(f.saved, []);
        if (outcome === "unload") assert.equal(f.removed(), 1);
        if (outcome === "profile" || outcome === "cache") assert.match(f.replies.at(-1), /profil en cache a changé/);
        else assert.deepEqual(f.replies, []);
    });
});

test("throws away a prepared snapshot if the foreground changes during the final cache read", async () => {
    const { promise, resolve } = Promise.withResolvers();
    const { promise: entered, resolve: notify } = Promise.withResolvers();
    const f = fixture({ mockMe(reads, cached) {
        if (reads !== 2) return cached;
        notify();
        return promise;
    } });
    const work = f.run();
    await entered;
    f.controls.setPlace(otherAccount);
    resolve(profile);
    await work;
    assert.deepEqual(f.saved, []);
    assert.deepEqual(f.replies, []);
});
