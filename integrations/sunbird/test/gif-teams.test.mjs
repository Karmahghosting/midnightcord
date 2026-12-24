/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

import classicCrypto from "../../../src/api/SettingsSync/cloudCrypto.ts";
import { createSunbirdCloudCrypto } from "../cloud-crypto.mts";

const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL("../gif-teams.mts", import.meta.url))], bundle: true, write: false, format: "esm", platform: "neutral"
});
const { registerGifTeams } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`);

const base = "https://api.midnightcord.fr/v1/cloud/gif-teams";
const code = `mct-link.${"A".repeat(22)}`;
const token = `mct1.${"B".repeat(43)}`;
const teamId = "C".repeat(22);
const memberId = "D".repeat(24);
const account = "123456789012345678";
const channel = "323456789012345678";
const membershipCode = "mct-team." + "M".repeat(22);
const membershipToken = "mct2." + "N".repeat(43);
const ownerCode = "mct-host." + "O".repeat(22);
const ownerToken = "mct3." + "P".repeat(43);
const sharingCode = "mct-gifs." + "F".repeat(22);
const sharingToken = "mct4." + "G".repeat(43);
const managementCode = "mct-mgmt." + "H".repeat(22);
const managementToken = "mct5." + "I".repeat(43);
const inviteCode = "mgt1." + teamId + "." + "S".repeat(43);
const updatedAt = "2026-12-11T12:00:00.000Z";
const name = "Les amis";
const displayName = "Léon";
const summary = { id: teamId, name, role: "owner", mode: "manual", memberCount: 1, gifCount: 2, sharingRevision: 0, updatedAt };
const list = { viewerId: memberId, teams: [summary], limits: { maxTeams: 10, maxGifs: 1000, maxMembers: 25 } };
const member = { id: memberId, displayName, mode: "manual", role: "owner", gifCount: 2, updatedAt };
const gifUrl = "https://tenor.com/view/exemple-123";
const gif = { id: "E".repeat(43), url: gifUrl, src: "https://media.tenor.com/exemple.gif", title: "Exemple", displayName, memberId, format: 1, width: 120, height: 100 };

function response(data, status = 200) {
    return { status, ok: status >= 200 && status < 300, text: () => JSON.stringify(data) };
}

function fixture(override, showSheet, sleep, choose, cloudAccess, storage, {
    discord, gifFavorites, enableNativeGifSharing, nativeCommands = false, revocablePages = false, afterNativeOpen, chooseLocalFile, offerFileDownload,
    nativePageInput = false, nativePageImages = false, nativePageClose = false, installCommands = true, insertComposer, stores, openUrl
} = {}) {
    const calls = [];
    const pages = [];
    const replies = [];
    const copied = [];
    const toasts = [];
    const commands = new Map();
    const accountListeners = [];
    const cleanup = [];
    const place = { currentUserId: account, channelId: channel };

    function openNativePage(spec, revocable) {
        const page = { spec, open: true, revocable, suspended: false, revoked: false, dismiss() {
            if (!page.open) return;
            page.open = false;
            spec.onClose?.();
        } };
        pages.push(page);
        afterNativeOpen?.(page);
        return {
            close() { if (!page.suspended) page.open = false; },
            ...(revocable && { revoke() { page.revoked = true; page.open = false; } })
        };
    }

    const module = registerGifTeams({
        sleep,
        stores,
        discord,
        gifFavorites,
        storage,
        onAccountSwitch(listener) { accountListeners.push(listener); },
        onUnload(listener) { cleanup.push(listener); },
        ...(installCommands && { commands: { register(registered) { commands.set(registered.name, registered); } } }),
        ui: {
            ...(nativeCommands && { currentPlace: () => ({ ...place }) }),
            openUrl,
            showSheet,
            choose,
            chooseLocalFile,
            offerFileDownload,
            ...(nativePageInput && { supportsRevocablePageInput: true }),
            ...(nativePageImages && { supportsPageImages: true }),
            ...(nativePageClose && { supportsRevocablePageOnClose: true }),
            ...(insertComposer && { insertComposerForForeground: insertComposer }),
            openPage: spec => openNativePage(spec, false),
            ...(revocablePages && { openRevocablePage: spec => openNativePage(spec, true) }),
            copy(url) { copied.push(url); },
            toast(text) { toasts.push(text); }
        },
        async fetch(url, init) {
            calls.push({ url, init });
            const fakeResponse = override?.(url, init);
            if (fakeResponse !== undefined) return fakeResponse;
            if (url === `${base}/native-session/redeem`) return response({ token, expiresAt: new Date(Date.now() + 60_000).toISOString() });
            if (url === base) return response(list);
            if (url === `${base}/${teamId}`) return response({ ...summary, ownerId: memberId, members: [member] });
            if (url.startsWith(`${base}/${teamId}/gifs?offset=0`)) return response({ items: [gif], total: 2, offset: 0, nextOffset: 1 });
            if (url.startsWith(`${base}/${teamId}/gifs?offset=1`)) return response({ items: [gif], total: 2, offset: 1, nextOffset: null });
            assert.fail(`unexpected path ${url}`);
        }
    }, cloudAccess, enableNativeGifSharing);

    async function flush() { await new Promise(resolve => setImmediate(resolve)); }
    async function open() { module.buttons[0].onPress(); await flush(); }
    async function openSettings() { module.openFromSettings(); await flush(); }
    function button(label) {
        const found = pages.at(-1)?.spec.sections.flatMap(section => section.buttons ?? []).find(item => item.label === label);
        assert.ok(found, `missing button ${label}`);
        return found;
    }
    async function press(label) { button(label).onPress(); await flush(); }
    function run(command, options, currentUserId = nativeCommands ? null : account, channelId = nativeCommands ? channel : undefined) {
        return commands.get(command).execute("ignored raw args", { currentUserId, channelId, options, reply(text) { replies.push(text); return "local"; } });
    }
    const execute = (value = code) => run("midnightcord-teams", { code: value });
    const switchAccount = userId => accountListeners.forEach(listener => listener(userId));
    const unload = () => cleanup.splice(0).forEach(listener => listener());
    return {
        calls, pages, replies, copied, toasts, commands, command: commands.get("midnightcord-teams"),
        place, open, openSettings, button, press, execute, run, flush, switchAccount, unload, observeAccount: module.observeAccount
    };
}

function temporaryCloud(getAuthorization) {
    return {
        get(id) {
            const authorization = getAuthorization(id);
            return authorization && { authorization, persistent: false, signConsent: () => null };
        },
        onSession() { return () => {}; }
    };
}

async function classicRecoveryFixture(t, { status = 200, teams = list.teams, cloudAccount = account, withImport = false } = {}) {
    const key = classicCrypto.createCloudKey();
    const nativeCrypto = createSunbirdCloudCrypto(key);
    const classicBearer = await classicCrypto.deriveGifTeamsAuthorization(key, account);
    const consentKey = "gifTeamsCloudConsent.v1." + account;
    const existing = { scope: "sharing", proof: "A".repeat(43) };
    const data = new Map([[consentKey, existing]]);
    const reviewed = [];
    const state = { allow: true, review: () => 0, listing: () => response({ ...list, teams }),
        sharingListing: () => response({ ...list, teams }), sharingBearer: sharingToken };
    const expiresAt = new Date(Date.now() + 120_000).toISOString();
    const f = fixture((url, init) => {
        if (url === base + "/native-session" || url === base + "/native-session?scope=sharing") {
            assert.equal(init.method, "POST");
            assert.equal(init.headers.Authorization, "Bearer " + classicBearer);
            return status === 200 ? response({ code: url.endsWith("sharing") ? sharingCode : code, expiresAt }) : response({}, status);
        }
        if (url === base + "/native-session/redeem") {
            assert.equal(init.method, "POST");
            assert.equal(init.headers.Authorization, undefined);
            const body = JSON.parse(init.body);
            if (body.code === sharingCode) return response({ token: state.sharingBearer, expiresAt });
            assert.deepEqual(body, { code });
            return response({ token, expiresAt });
        }
        if (url === base) {
            assert.equal(init.method, "GET");
            if (init.headers.Authorization === "Bearer " + sharingToken) return state.sharingListing();
            assert.equal(init.headers.Authorization, "Bearer " + token);
            return state.listing();
        }
    }, async sheet => { reviewed.push(sheet); return state.review(); }, withImport ? () => new Promise(() => {}) : undefined, undefined, {
        get(id) {
            if (id === account) return {
                accountId: cloudAccount,
                persistent: false,
                authorization: () => state.allow ? nativeCrypto.getGifTeamsAuthorization(account) : null,
                signConsent() { assert.fail("a temporary Classic recovery must never sign new consent"); }
            };
        },
        onSession() { return () => {}; }
    }, {
        get: key => data.get(key),
        set() { assert.fail("Classic recovery must never change stored consent"); },
        delete() { assert.fail("disconnecting a temporary recovery must keep stored consent"); }
    }, {
        nativeCommands: true, revocablePages: true, nativePageClose: true, nativePageInput: true, enableNativeGifSharing: withImport,
        ...(withImport && { gifFavorites: { addForForeground() { assert.fail("the team has no received GIF to add"); } } })
    });
    t.after(() => { f.unload(); nativeCrypto.close(); });
    return { ...f, reviewed, state, data, existing, consentKey,
        labels: () => f.pages.at(-1)?.spec.sections.flatMap(section => section.buttons?.map(button => button.label) ?? []) ?? [] };
}

const enableClassicSharing = "Activer la gestion de mes partages";

test("enables the chosen sharing scope from the verified Classic team list and keeps the remembered choice", async t => {
    const otherTeam = { ...summary, id: "H".repeat(22), name: "Autre team", role: "member" };
    const f = await classicRecoveryFixture(t, { teams: [summary, otherTeam] });
    f.state.sharingListing = () => response({ ...list, teams: [otherTeam, summary] });
    await f.openSettings();
    await f.press("Retrouver mes teams Classic");
    assert.ok(f.labels().includes(enableClassicSharing));
    const before = f.calls.length;
    await f.press(enableClassicSharing);
    assert.deepEqual(f.reviewed.at(-1).options, ["Activer pour cette session", "Annuler"]);
    assert.match(f.reviewed.at(-1).text, /modifier vos partages.*créer ou rejoindre.*gérer les invitations/u);
    assert.deepEqual(f.calls.slice(before).map(({ url, init }) => [url, init.method, init.headers.Authorization?.slice(0, 11)]), [
        [base, "GET", "Bearer mct1"], [base + "/native-session?scope=sharing", "POST", "Bearer mc1."],
        [base + "/native-session/redeem", "POST", undefined], [base, "GET", "Bearer mct4"]
    ]);
    assert.ok(f.labels().includes(name));
    assert.ok(f.labels().includes(otherTeam.name));
    assert.ok(f.labels().includes("Créer une team"));
    assert.ok(!f.labels().includes(enableClassicSharing));
    await f.press(name);
    assert.equal(f.calls.at(-1).init.headers.Authorization, "Bearer " + sharingToken);
    assert.ok(f.labels().includes("Créer une invitation"));
    await f.press("Mes teams");
    await f.press("Dissocier cette session");
    assert.deepEqual(f.data.get(f.consentKey), f.existing);
});

test("switching to the verified sharing scope keeps the temporary received-GIF session active", async t => {
    const f = await classicRecoveryFixture(t, { withImport: true });
    await f.openSettings();
    await f.press("Retrouver mes teams Classic");
    await f.press("Activer l’ajout aux favoris pour toutes mes teams");
    assert.ok(f.labels().includes("Arrêter l’ajout aux favoris pour toutes mes teams"));
    await f.press(enableClassicSharing);
    assert.ok(f.labels().includes("Arrêter l’ajout aux favoris pour toutes mes teams"));
    assert.ok(f.labels().includes("Créer une team"));
    assert.ok(!f.labels().includes(enableClassicSharing));
});

test("a failed sharing upgrade preserves read access and stored consent", async t => {
    const otherTeam = { ...summary, id: "H".repeat(22), name: "Autre team", role: "member" };
    for (const [label, change, count] of [
        ["cancel", state => { state.review = () => 1; }, 0],
        ["foreign viewer", state => { state.sharingListing = () => response({ ...list, viewerId: "X".repeat(24) }); }, 4],
        ["changed role", state => { state.sharingListing = () => response({ ...list, teams: [{ ...summary, role: "member" }, otherTeam] }); }, 4],
        ["duplicate team", state => { state.sharingListing = () => response({ ...list, teams: [summary, summary] }); }, 4],
        ["excessive bearer", state => { state.sharingBearer = managementToken; }, 3]
    ]) await t.test(label, async child => {
        const f = await classicRecoveryFixture(child, { teams: [summary, otherTeam] });
        await f.openSettings();
        await f.press("Retrouver mes teams Classic");
        change(f.state);
        const start = f.calls.length;
        await f.press(enableClassicSharing);
        assert.equal(f.calls.length, start + count);
        assert.ok(f.labels().includes(enableClassicSharing));
        assert.ok(!f.labels().includes("Créer une team"));
        await f.press(name);
        assert.equal(f.calls.at(-1).init.headers.Authorization, "Bearer " + token);
        assert.ok(!f.labels().includes("Créer une invitation"));
        assert.deepEqual(f.data.get(f.consentKey), f.existing);
    });
});

test("an upgraded sharing grant cannot replace a recovery whose foreground account or page is stale", async t => {
    for (const stale of ["view", "account", "Cloud"]) await t.test(stale, async child => {
        const f = await classicRecoveryFixture(child);
        await f.openSettings();
        await f.press("Retrouver mes teams Classic");
        const staged = Promise.withResolvers();
        f.state.sharingListing = () => staged.promise;
        await f.press(enableClassicSharing);
        const before = f.calls.length;
        if (stale === "view") f.pages.at(-1).dismiss();
        if (stale === "account") f.place.currentUserId = "223456789012345678";
        if (stale === "Cloud") f.state.allow = false;
        staged.resolve(response(list));
        await f.flush();
        assert.equal(f.calls.length, before);
        assert.ok(!f.labels().includes("Créer une team"));
        assert.deepEqual(f.data.get(f.consentKey), f.existing);
    });
});

test("recovers verified Classic memberships using the same account and key without changing the saved scope", async t => {
    const f = await classicRecoveryFixture(t);
    await f.openSettings();
    assert.deepEqual(f.calls, []);
    await f.press("Retrouver mes teams Classic");
    assert.deepEqual(f.reviewed[0].options, ["Retrouver mes teams", "Annuler"]);
    assert.deepEqual(f.calls.map(({ url, init }) => [url, init.method]), [
        [base + "/native-session", "POST"], [base + "/native-session/redeem", "POST"], [base, "GET"]
    ]);
    assert.ok(f.labels().includes(name));
    assert.ok(!f.labels().includes("Créer une team"));
    assert.ok(!f.labels().includes("Rejoindre une team"));
    await f.press("Dissocier cette session");
    assert.deepEqual(f.data.get(f.consentKey), f.existing);
    assert.ok(f.labels().includes("Retrouver mes teams Classic"));
    assert.equal(f.calls.length, 3);
});

test("Classic recovery keeps pairing available after missing, empty or stale membership responses", async t => {
    for (const [options, expectedRequests] of [[{ status: 404 }, 1], [{ teams: [] }, 3]]) {
        const f = await classicRecoveryFixture(t, options);
        await f.openSettings();
        await f.press("Retrouver mes teams Classic");
        assert.equal(f.calls.length, expectedRequests);
        assert.ok(f.labels().includes("Retrouver mes teams Classic"));
        assert.ok(!f.labels().includes("Dissocier cette session"));
        assert.match(f.toasts.at(-1), /Aucune team retrouvée.*clé Cloud/u);
    }

    const foreign = await classicRecoveryFixture(t, { cloudAccount: "223456789012345678" });
    await foreign.openSettings();
    assert.ok(!foreign.labels().includes("Retrouver mes teams Classic"));
    assert.deepEqual(foreign.calls, []);

    for (const stale of ["view", "account", "Cloud"]) {
        const f = await classicRecoveryFixture(t);
        await f.openSettings();
        const delayed = Promise.withResolvers();
        f.state.listing = () => delayed.promise;
        await f.press("Retrouver mes teams Classic");
        if (stale === "view") f.pages.at(-1).dismiss();
        if (stale === "account") f.place.currentUserId = "223456789012345678";
        if (stale === "Cloud") f.state.allow = false;
        delayed.resolve(response(list));
        await f.flush();
        assert.ok(!f.labels().includes(name), stale);
        assert.ok(!f.labels().includes("Dissocier cette session"), stale);
        assert.deepEqual(f.toasts, [], stale);
    }
});

test("native Cloud pairing with a null command account asks for scope and uses only the matching grant route", async () => {
    const staged = Promise.withResolvers();
    const derived = "mc1." + "A".repeat(43);
    const f = fixture((url, init) => {
        if (url === base + "/native-session?scope=sharing") {
            assert.deepEqual(init.headers, { Accept: "application/json", Authorization: "Bearer " + derived, "X-Midnightcord-Client": "gif-teams-v1" });
            assert.equal(init.body, undefined);
            return response({ code: sharingCode, expiresAt: new Date(Date.now() + 60_000).toISOString() });
        }
        if (url === base + "/native-session/redeem") {
            assert.equal(init.headers.Authorization, undefined);
            assert.deepEqual(JSON.parse(init.body), { code: sharingCode });
            return response({ token: sharingToken, expiresAt: new Date(Date.now() + 60_000).toISOString() });
        }
        assert.equal(url, base);
        assert.equal(init.headers.Authorization, "Bearer " + sharingToken);
    }, () => staged.promise, undefined, undefined, temporaryCloud(accountId => accountId === account ? () => derived : undefined),
    undefined, { nativeCommands: true });

    await f.run("midnightcord-teams-cloud", {}, "223456789012345678");
    assert.deepEqual(f.calls, []);
    const pending = f.run("midnightcord-teams-cloud", {});
    assert.deepEqual(f.calls, []);
    staged.resolve(3);
    await pending;
    await f.flush();
    assert.deepEqual(f.calls.map(({ url }) => url), [base + "/native-session?scope=sharing", base + "/native-session/redeem", base]);
    assert.match(f.replies.at(-1), /Teams GIF associé/);
    assert.ok(f.pages.at(-1).open);
    assert.ok(f.replies.every(value => !value.includes(derived) && !value.includes(sharingCode) && !value.includes(sharingToken)));
});

test("native Favorites import is a separate consent only on a same-account Cloud association and supported bundle", async () => {
    const addLabel = "Ajouter automatiquement aux favoris Discord";
    const stopLabel = "Arrêter l’ajout automatique aux favoris Discord";
    const peerId = "T".repeat(24);
    const peer = { ...member, id: peerId, role: "member", displayName: "Autre membre" };
    const remoteGif = { ...gif, memberId: peerId, displayName: peer.displayName };
    const team = { ...summary, memberCount: 2, ownerId: memberId, members: [member, peer] };
    const otherTeam = { ...team, id: "P".repeat(22), name: "Autre team" };

    function setup({ writer = true, enableNativeGifSharing = true, cloudAccount = account } = {}) {
        const reads = [];
        const writes = [];
        const values = new Map();
        const timers = [];
        const prompts = [];
        let approval = Promise.resolve(0);
        const cloudAccess = {
            get: () => ({ accountId: cloudAccount, persistent: false, authorization: () => "mc1." + "Q".repeat(43) }),
            onSession: () => () => {}
        };
        const f = fixture((url, init) => {
            if (url === `${base}/native-session`) return response({ code, expiresAt: new Date(Date.now() + 60_000).toISOString() });
            if (url === base) return response({ ...list, teams: [team, otherTeam] });
            if (url === `${base}/${teamId}`) return response(team);
            if (url === `${base}/${otherTeam.id}`) return response(otherTeam);
            if (url.startsWith(`${base}/${teamId}/gifs?`)) {
                assert.equal(init.method, "GET");
                reads.push(url);
                return response({ items: [remoteGif], total: 1, offset: 0, nextOffset: null });
            }
        }, sheet => {
            if (sheet.title === "Associer Teams GIF avec le Cloud") return Promise.resolve(0);
            prompts.push(sheet);
            return approval;
        }, delay => new Promise(resolve => timers.push({ delay, resolve })), undefined, cloudAccess, {
            get: key => values.get(key), set(key, value) { values.set(key, value); }
        }, {
            gifFavorites: writer ? { async addForForeground(owner, item) { assert.equal(owner, account); writes.push(item); return "added"; } } : undefined,
            enableNativeGifSharing, nativeCommands: true
        });
        return {
            ...f, reads, writes, timers, prompts,
            setApproval(next) { approval = next; },
            hasLabel(label) { return f.pages.at(-1)?.spec.sections.some(section => section.buttons?.some(item => item.label === label)); },
            async received(paired = true) {
                if (paired) await f.run("midnightcord-teams-cloud", {});
                else await f.execute();
                await f.open();
                await f.press(name);
                await f.press("GIF reçus");
            }
        };
    }

    for (const [options, paired] of [[{ writer: false }, true], [{ enableNativeGifSharing: false }, true],
        [{ cloudAccount: "223456789012345678" }, true], [{}, false]]) {
        const stock = setup(options);
        await stock.received(paired);
        assert.equal(stock.hasLabel(addLabel), false);
        assert.deepEqual(stock.reads, []);
        assert.deepEqual(stock.writes, []);
        stock.unload();
    }

    const f = setup();
    await f.received();
    assert.equal(f.hasLabel(addLabel), true);
    assert.deepEqual(f.reads, []);
    const consent = Promise.withResolvers();
    f.setApproval(consent.promise);
    await f.press(addLabel);
    assert.deepEqual(f.prompts[0].options, ["Activer l’ajout automatique", "Annuler"]);
    assert.deepEqual(f.writes, []);
    consent.resolve(0);
    await f.flush();
    assert.equal(f.hasLabel(stopLabel), true);
    assert.deepEqual(f.writes, [{ url: gif.url, src: gif.src, width: gif.width, height: gif.height, format: gif.format }]);
    assert.ok(f.toasts.includes("1 GIF ajouté à vos favoris Discord."));

    await f.open();
    await f.press(otherTeam.name);
    await f.press("GIF reçus");
    assert.equal(f.hasLabel(addLabel), true);
    f.setApproval(Promise.resolve(0));
    await f.press(addLabel);
    assert.equal(f.hasLabel(stopLabel), true);
    await f.open();
    await f.press(name);
    await f.press("GIF reçus");
    await f.press(stopLabel);
    assert.equal(f.hasLabel(addLabel), true);
    await f.open();
    await f.press(otherTeam.name);
    await f.press("GIF reçus");
    assert.equal(f.hasLabel(stopLabel), true);
    await f.press(stopLabel);
    f.timers.forEach(({ resolve }) => resolve());
    await f.flush();
    assert.equal(f.reads.length, 1);
    assert.equal(f.writes.length, 1);
    f.unload();

    const moved = setup();
    await moved.received();
    const stale = Promise.withResolvers();
    moved.setApproval(stale.promise);
    await moved.press(addLabel);
    moved.place.currentUserId = "223456789012345678";
    stale.resolve(0);
    await moved.flush();
    assert.deepEqual(moved.reads, []);
    assert.deepEqual(moved.writes, []);
    moved.unload();
});

const startAllGifImports = "Activer l’ajout aux favoris pour toutes mes teams";
const stopAllGifImports = "Arrêter l’ajout aux favoris pour toutes mes teams";

function bulkImportFixture({ writer = true, batch, waitForPage } = {}) {
    const peer = { ...member, id: "T".repeat(24), role: "member", displayName: "Autre membre" };
    const team = { ...summary, memberCount: 2, ownerId: memberId, members: [member, peer] };
    const second = { ...team, id: "L".repeat(22), name: "Team du soir" };
    const secondGif = { ...gif, id: "F".repeat(43), url: "https://tenor.com/view/exemple-456" };
    const reads = [], writes = [], prompts = [], batches = [], cancelled = [];
    let foreground = account;
    let revoke;
    const timers = [];
    let teams = [team, second];
    let viewerId = memberId;
    let approval = Promise.resolve(0);
    const values = new Map();
    const f = fixture((url, init) => {
        if (url === base + "/native-session") return response({ code, expiresAt: new Date(Date.now() + 60_000).toISOString() });
        if (url === base) return response({ ...list, viewerId, teams });
        const selected = [team, second].find(item => url === `${base}/${item.id}` || url.startsWith(`${base}/${item.id}/gifs?`));
        if (!selected) return;
        if (url === `${base}/${selected.id}`) return response(selected);
        assert.equal(init.method, "GET");
        reads.push(selected.id);
        const item = { ...(selected === team ? gif : secondGif), memberId: peer.id, displayName: peer.displayName };
        const page = response({ items: [item], total: 1, offset: 0, nextOffset: null });
        return waitForPage ? waitForPage.then(() => page) : page;
    }, sheet => {
        if (sheet.title === "Associer Teams GIF avec le Cloud") return Promise.resolve(0);
        prompts.push(sheet);
        return approval;
    }, delay => new Promise(resolve => timers.push({ delay, resolve })), undefined, {
        get: () => ({ accountId: account, persistent: false, authorization: () => "mc1." + "Q".repeat(43) }),
        onSession: () => () => {},
        onPublicationRevoked(listener) { revoke = listener; return () => { revoke = undefined; }; }
    }, {
        get: key => values.get(key),
        set(key, value) { values.set(key, value); }
    }, {
        ...(batch && { discord: { foregroundUser: () => foreground, async favoriteGifsForAccount() { return []; } } }),
        gifFavorites: writer ? {
            async addForForeground(owner, item) { assert.equal(owner, account); writes.push(item.url); return "added"; },
            ...(batch && {
                async addManyForForeground(owner, items) { batches.push([owner, items]); return batch(items); },
                cancelPendingForForeground(owner) { cancelled.push(owner); }
            })
        } : undefined,
        enableNativeGifSharing: true, nativeCommands: true, revocablePages: true, nativePageClose: true
    });
    return {
        ...f, reads, writes, prompts, second, batches, cancelled, revoke: () => revoke(account),
        setForeground(next) { foreground = next; },
        setApproval(next) { approval = next; },
        changeMembership() { teams = [team]; },
        changeViewer() { viewerId = "X".repeat(24); },
        tickWorker() {
            const ready = timers.filter(timer => timer.delay === 30_000);
            assert.ok(ready.length, "the native writer waits between teams");
            ready.forEach(timer => timer.resolve());
        },
        labels() { return f.pages.at(-1)?.spec.sections.flatMap(section => section.buttons?.map(button => button.label) ?? []); },
        async connect() { await f.run("midnightcord-teams-cloud", {}); await f.flush(); }
    };
}

test("native Favorites import adds GIF from the confirmed teams through one shared control and can stop them together", async t => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const f = bulkImportFixture();
    await f.connect();
    assert.ok(f.labels().includes(startAllGifImports));
    assert.ok(!f.labels().includes(stopAllGifImports));
    const consent = Promise.withResolvers();
    f.setApproval(consent.promise);
    await f.press(startAllGifImports);
    assert.equal(f.prompts.length, 1);
    assert.match(f.prompts[0].text, /Les amis[\s\S]*Team du soir/u);
    assert.deepEqual(f.reads, []);
    assert.deepEqual(f.writes, []);
    consent.resolve(0);
    await f.flush();
    assert.deepEqual(f.reads, [teamId]);
    assert.deepEqual(f.writes, [gifUrl]);
    assert.ok(!f.labels().includes(startAllGifImports));
    assert.ok(f.labels().includes(stopAllGifImports));
    now += 30_000;
    f.tickWorker();
    await f.flush();
    assert.deepEqual(f.reads, [teamId, f.second.id]);
    assert.deepEqual(f.writes, [gifUrl, "https://tenor.com/view/exemple-456"]);
    await f.press(stopAllGifImports);
    assert.ok(f.labels().includes(startAllGifImports));
    assert.ok(!f.labels().includes(stopAllGifImports));
    assert.deepEqual(f.writes, [gifUrl, "https://tenor.com/view/exemple-456"]);
    f.unload();
});

test("native batches require the foreground account, explicit consent and the same view until dispatch", async t => {
    for (const reason of ["absent", "cancel", "dismissed", "no foreground", "revoked", "accepted"]) {
        const page = Promise.withResolvers();
        const f = bulkImportFixture({ batch: () => ["added"], waitForPage: page.promise });
        t.after(f.unload);
        if (reason === "absent") f.setForeground(null);
        await f.connect();
        if (reason === "absent") {
            assert.deepEqual(f.calls, []);
            assert.deepEqual(f.batches, []);
            continue;
        }
        if (reason === "cancel") f.setApproval(1);
        await f.press(startAllGifImports);
        assert.deepEqual(f.reads, reason === "cancel" ? [] : [teamId]);
        assert.deepEqual(f.batches, []);
        if (reason === "dismissed") f.pages.at(-1).dismiss();
        if (reason === "no foreground") f.setForeground(null);
        if (reason === "revoked") f.revoke();
        page.resolve();
        await f.flush();
        const { url, src, width, height, format } = gif;
        assert.deepEqual(f.batches, reason === "accepted" ? [[account, [{ url, src, width, height, format }]]] : []);
        assert.deepEqual(f.writes, []);
        assert.deepEqual(f.cancelled, []);
    }
});

test("in-flight SDK batches are cancelled once on revocation, dismissal, stop, unload or account switch", async t => {
    for (const reason of ["revoked", "dismissed", "stopped", "unloaded", "switched"]) {
        const pending = Promise.withResolvers();
        const f = bulkImportFixture({ batch: () => pending.promise });
        t.after(f.unload);
        await f.connect();
        await f.press(startAllGifImports);
        assert.equal(f.batches.length, 1);
        if (reason === "revoked") f.revoke();
        if (reason === "dismissed") f.pages.at(-1).dismiss();
        if (reason === "stopped") await f.press(stopAllGifImports);
        if (reason === "unloaded") f.unload();
        if (reason === "switched") {
            f.setForeground("223456789012345678");
            f.switchAccount("223456789012345678");
        }
        assert.deepEqual(f.cancelled, [account]);
        pending.reject(new Error("cancelled"));
        await f.flush();
        assert.equal(f.batches.length, 1);
        assert.deepEqual(f.writes, []);
        assert.ok(!f.toasts.some(message => /ajouté|confirmer l’ajout/.test(message)));
    }
});

test("the global GIF import ignores cancellation, stale views, changed viewers and changed memberships", async t => {
    for (const reason of ["cancel", "dismissed", "account", "membership", "viewer"]) {
        await t.test(reason, async () => {
            const f = bulkImportFixture();
            await f.connect();
            const consent = Promise.withResolvers();
            f.setApproval(consent.promise);
            await f.press(startAllGifImports);
            if (reason === "dismissed") f.pages.at(-1).dismiss();
            if (reason === "account") f.place.currentUserId = "223456789012345678";
            if (reason === "membership") f.changeMembership();
            if (reason === "viewer") f.changeViewer();
            consent.resolve(reason === "cancel" ? 1 : 0);
            await f.flush();
            assert.deepEqual(f.reads, []);
            assert.deepEqual(f.writes, []);
            if (reason === "membership" || reason === "viewer")
                assert.ok(f.toasts.includes("Vos teams ont changé. Vérifiez la liste avant d’activer l’ajout."));
            f.unload();
        });
    }
});

test("the team list does not offer a global native import with a read-only host", async () => {
    const f = bulkImportFixture({ writer: false });
    await f.connect();
    assert.ok(!f.labels().includes(startAllGifImports));
    assert.ok(!f.labels().includes(stopAllGifImports));
    assert.deepEqual(f.reads, []);
    assert.deepEqual(f.writes, []);
    f.unload();
});

test("cancellation, a changed foreground, revoked Cloud access, and mismatched scopes never redeem the returned code", async () => {
    for (const outcome of ["cancel", "switch", "native-moved", "stopped", "wrong-scope"]) {
        const received = Promise.withResolvers();
        let authorized = true;
        const f = fixture((url, init) => {
            assert.equal(url, base + "/native-session");
            assert.equal(init.method, "POST");
            return received.promise;
        }, async () => outcome === "cancel" ? -1 : 0, undefined, undefined,
        temporaryCloud(() => () => authorized ? "mc1." + "A".repeat(43) : null), undefined, { nativeCommands: outcome === "native-moved" });
        const pairing = f.run("midnightcord-teams-cloud", {});
        await f.flush();
        if (outcome === "switch") f.switchAccount("223456789012345678");
        if (outcome === "native-moved") f.place.channelId = "423456789012345678";
        if (outcome === "stopped") authorized = false;
        received.resolve(response({
            code: outcome === "wrong-scope" ? sharingCode : code,
            expiresAt: new Date(Date.now() + 60_000).toISOString()
        }));
        await pairing;
        assert.equal(f.calls.length, outcome === "cancel" ? 0 : 1);
        assert.equal(f.pages.length, 0);
    }
});

test("remembered Teams GIF resumes after reload and renews only its consented Cloud scope", async t => {
    let clock = Date.now();
    t.mock.method(Date, "now", () => clock);
    const values = new Map();
    const key = "gifTeamsCloudConsent.v1." + account;
    const proof = "A".repeat(43);
    const identity = "mc1." + "B".repeat(42) + "A";
    const storage = {
        get: name => values.get(name),
        set: (name, value) => values.set(name, value),
        delete: name => values.delete(name)
    };
    const listeners = new Set();
    let cloudActive = true;
    const cloud = {
        get: id => id === account && cloudActive ? {
            persistent: true,
            authorization: () => cloudActive ? identity : null,
            signConsent: scope => cloudActive && scope === "sharing" ? proof : null
        } : undefined,
        onSession(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        }
    };
    function pairResponse(url, init) {
        if (url === base + "/native-session?scope=sharing") {
            assert.equal(init.headers.Authorization, "Bearer " + identity);
            return response({ code: sharingCode, expiresAt: new Date(clock + 60_000).toISOString() });
        }
        if (url === base + "/native-session/redeem") {
            assert.equal(init.headers.Authorization, undefined);
            return response({ token: sharingToken, expiresAt: new Date(clock + 60_000).toISOString() });
        }
        assert.equal(url, base);
    }

    const first = fixture(pairResponse, async sheet => sheet.options.includes("Reprendre automatiquement") ? 1 : 3,
        undefined, undefined, cloud, storage);
    await first.run("midnightcord-teams-cloud", {});
    await first.flush();
    assert.deepEqual(values.get(key), { scope: "sharing", proof });
    assert.doesNotMatch(JSON.stringify([...values]), /mc1\.|mct-/);
    first.unload();
    assert.equal(listeners.size, 0);

    const wake = [];
    const restarted = fixture(pairResponse, async () => assert.fail("A saved scope should not ask again."),
        () => new Promise(resolve => wake.push(resolve)), undefined, cloud, storage);
    for (const listener of listeners) listener(account);
    await restarted.flush();
    assert.deepEqual(restarted.calls.map(({ url }) => url), [base + "/native-session?scope=sharing", base + "/native-session/redeem"]);
    await restarted.open();
    assert.ok(restarted.pages.at(-1).open);
    clock += 60_001;
    wake.shift()();
    await restarted.flush();
    assert.deepEqual(restarted.calls.filter(({ url }) => url.includes("?scope=")).map(({ url }) => url), [
        base + "/native-session?scope=sharing", base + "/native-session?scope=sharing"
    ]);
    assert.equal(restarted.pages.at(-1).open, false);
    await restarted.open();
    await restarted.press("Dissocier Teams GIF");
    assert.equal(values.has(key), false);
    restarted.unload();

    values.set(key, { scope: "management", proof });
    const changed = fixture(pairResponse, undefined, undefined, undefined, cloud, storage);
    for (const listener of listeners) listener(account);
    await changed.flush();
    assert.deepEqual(changed.calls, []);
    cloudActive = false;
    changed.unload();
});

test("the legacy pairing authorizes reading only and makes no membership request", async () => {
    const f = fixture();
    await f.run("midnightcord-teams", { code }, null);
    assert.equal(await f.run("midnightcord-team-creer", { nom: "Team", pseudo: "Moi" }), undefined);
    assert.match(f.replies.at(-1), /un code Teams GIF autorisant/);
    assert.equal(f.calls.length, 1);
});

test("native command options are text and null command accounts use only the matching foreground channel", async () => {
    const f = fixture((url, init) => {
        if (url.endsWith("/redeem")) return response({ token: membershipToken, expiresAt: new Date(Date.now() + 60_000).toISOString() });
        if (url === base && init.method === "POST") return response({ ...summary, ownerId: memberId, members: [member] }, 201);
    }, undefined, undefined, undefined, undefined, undefined, { nativeCommands: true });

    assert.deepEqual(f.command.options.map(({ name, type }) => [name, type]), [["code", "text"]]);
    assert.deepEqual(f.commands.get("midnightcord-team-creer").options.map(({ name, type }) => [name, type]),
        [["nom", "text"], ["pseudo", "text"]]);
    assert.deepEqual(f.commands.get("midnightcord-team-rejoindre").options.map(({ name, type }) => [name, type]),
        [["invitation", "text"], ["pseudo", "text"]]);
    await f.run("midnightcord-teams", { code }, account, "423456789012345678");
    await f.run("midnightcord-teams", { code }, "223456789012345678");
    assert.deepEqual(f.calls, []);
    assert.match(f.replies.at(-1), /Compte Discord actif indisponible/);
    await f.execute(membershipCode);
    assert.equal(f.calls.length, 1);
    await f.run("midnightcord-team-creer", { nom: "Team", pseudo: "Moi" });
    assert.equal(f.calls.length, 2);
    assert.match(f.replies.at(-1), /Team créée/);
});

test("a native share confirmation cannot use an account or channel which no longer matches the command", async () => {
    let approve;
    const f = fixture(url => {
        if (url.endsWith("/redeem")) return response({ token: sharingToken, expiresAt: new Date(Date.now() + 60_000).toISOString() });
    }, () => new Promise(resolve => { approve = resolve; }), undefined, async () => 0,
    undefined, undefined, { nativeCommands: true });
    await f.execute(sharingCode);
    const sharing = f.run("midnightcord-team-partager", { fichier: { data: Buffer.from(gifUrl) } });
    await f.flush();
    assert.equal(typeof approve, "function");
    f.place.channelId = "423456789012345678";
    approve(0);
    await sharing;
    assert.ok(f.calls.some(({ url }) => url === `${base}/${teamId}`));
    assert.equal(f.calls.filter(({ init }) => init.method === "PUT").length, 0);
});

test("only a scoped, current-account command creates or joins a team, using one request", async () => {
    const f = fixture((url, init) => {
        if (url.endsWith("/redeem")) return response({ token: membershipToken, expiresAt: new Date(Date.now() + 60_000).toISOString() });
        if (init.method === "POST") return response({ ...summary, ownerId: memberId, members: [member] }, url === base ? 201 : 200);
    });
    await f.execute(membershipCode);
    await f.run("midnightcord-team-creer", { nom: "Les amis", pseudo: "Moi" }, "223456789012345678");
    assert.equal(f.calls.length, 1);
    await f.run("midnightcord-team-creer", { nom: " Les amis ", pseudo: "Moi" });
    assert.match(f.replies.at(-1), /Team créée/);
    assert.deepEqual(JSON.parse(f.calls.at(-1).init.body), { name: "Les amis", displayName: "Moi" });
    assert.equal(f.calls.at(-1).init.headers.Authorization, "Bearer " + membershipToken);

    await f.run("midnightcord-team-rejoindre", { invitation: "invalide", pseudo: "Moi" });
    assert.equal(f.calls.length, 2);
    await f.run("midnightcord-team-rejoindre", { invitation: "mgt1." + teamId + "." + "S".repeat(43), pseudo: "Moi" });
    assert.match(f.replies.at(-1), /Team rejointe/);
    assert.equal(f.calls.at(-1).url, base + "/join");
    assert.equal(f.calls.length, 3);
});

test("a lost create response does not trigger a retry or disclose the pairing credential", async () => {
    const f = fixture(url => {
        if (url.endsWith("/redeem")) return response({ token: membershipToken, expiresAt: new Date(Date.now() + 60_000).toISOString() });
        if (url === base) throw Error(membershipToken);
    });
    await f.execute(membershipCode);
    await f.run("midnightcord-team-creer", { nom: "Team", pseudo: "Moi" });
    assert.equal(f.calls.length, 2);
    assert.match(f.replies.at(-1), /Vérifiez la liste de vos teams/);
    assert.ok(!f.replies.at(-1).includes(membershipToken));
});

test("viewers get fresh received collections and can return to actual preceding offsets", async () => {
    const newest = { ...member, id: "J".repeat(24), role: "member", displayName: "Jo", gifCount: 4, updatedAt: "2026-12-11T15:00:00.000Z" };
    const other = { ...newest, id: "K".repeat(24), displayName: "Clem", updatedAt: "2026-12-11T14:00:00.000Z" };
    let members = [member];
    const f = fixture(url => {
        if (url === base + "/" + teamId) return response({ ...summary, memberCount: members.length, ownerId: memberId, members });
        if (!url.includes("/gifs?")) return;
        const offset = Number(new URL(url).searchParams.get("offset"));
        const count = offset === 0 ? 2 : 1;
        return response({
            items: Array.from({ length: count }, () => ({ ...gif, memberId: newest.id })),
            total: 4, offset, nextOffset: offset + count < 4 ? offset + count : null
        });
    });
    await f.execute();
    await f.open();
    await f.press(name);
    members = [member, other, newest];
    await f.press("GIF reçus");
    const labels = () => f.pages.at(-1).spec.sections.flatMap(section => section.buttons ?? []).map(row => row.label);
    assert.deepEqual(labels(), ["Revenir à la team", "Jo · 4", "Clem · 4"]);
    assert.equal(f.calls.filter(call => call.url === `${base}/${teamId}`).length, 2);
    await f.press("Jo · 4");
    await f.press("Page suivante");
    await f.press("Page suivante");
    await f.press("Page précédente");
    const pages = f.calls.slice(-4).map(({ url }) => new URL(url).searchParams);
    assert.deepEqual(pages.map(page => page.get("offset")), ["0", "2", "3", "2"]);
    assert.ok(pages.every(page => page.get("member") === newest.id));

    members = [member, { ...other, gifCount: 6 }];
    await f.press("Retour");
    assert.deepEqual(labels(), ["Revenir à la team", "Clem · 6"]);
    assert.equal(f.calls.filter(call => call.url === `${base}/${teamId}`).length, 3);
});

test("a delayed received collection cannot reopen a Team GIF view after switching accounts", async () => {
    const loading = Promise.withResolvers();
    const other = { ...member, id: "J".repeat(24), role: "member", displayName: "Jo" };
    const detail = response({ ...summary, memberCount: 2, ownerId: memberId, members: [member, other] });
    let teamReads = 0;
    const f = fixture(url => {
        if (url === `${base}/${teamId}`) return ++teamReads === 1 ? detail : loading.promise;
    });

    await f.execute();
    await f.open();
    await f.press(name);
    await f.press("GIF reçus");
    assert.equal(teamReads, 2);

    f.switchAccount("234567890123456789");
    await f.open();
    const currentPage = f.pages.at(-1);
    assert.equal(currentPage.spec.title, "Teams GIF");
    loading.resolve(detail);
    await f.flush();

    assert.equal(f.pages.at(-1), currentPage);
    assert.ok(currentPage.open);
    assert.ok(f.pages.slice(0, -1).every(page => !page.open));
    assert.deepEqual(f.toasts, []);
});

test("a confirmed invitation is generated once, copied only on request, and can be revoked", async () => {
    const decisions = [1, 0, 0, 0];
    const sheets = [];
    const f = fixture((url, init) => {
        if (url.endsWith("/redeem")) return response({ token: ownerToken, expiresAt: new Date(Date.now() + 60_000).toISOString() });
        if (url.endsWith("/invites")) {
            if (init.method === "DELETE") return { status: 204, ok: true, text() { assert.fail("No JSON body for 204"); } };
            return response({ code: inviteCode, expiresAt: new Date(Date.now() + 60_000).toISOString() }, 201);
        }
    }, async sheet => { sheets.push(sheet); return decisions.shift(); });
    await f.execute(ownerCode);
    await f.open();
    await f.press(name);
    await f.press("Créer une invitation");
    assert.equal(f.calls.length, 3);
    assert.deepEqual(f.copied, []);
    await f.press("Créer une invitation");
    assert.deepEqual(f.copied, [inviteCode]);
    assert.equal(sheets[2].monospace, true);
    await f.press("Révoquer l’invitation");
    assert.deepEqual(f.calls.filter(call => call.url.endsWith("/invites")).map(call => call.init.method), ["POST", "DELETE"]);
    assert.equal(f.toasts.at(-1), "Invitation révoquée.");
    assert.ok(f.replies.every(reply => !reply.includes(inviteCode)));
});

test("the owner can reopen a team, copy the last code, and renew or revoke it without reusing stale buttons", async () => {
    const replacement = "mgt1." + teamId + "." + "T".repeat(43);
    const codes = [inviteCode, replacement];
    const methods = [];
    const f = fixture((url, init) => {
        if (url.endsWith("/redeem")) return response({ token: ownerToken, expiresAt: new Date(Date.now() + 120_000).toISOString() });
        if (url.endsWith("/invites")) {
            methods.push(init.method);
            if (init.method === "DELETE") return response({}, 204);
            return response({ code: codes.shift(), expiresAt: new Date(Date.now() + 60_000).toISOString() }, 201);
        }
    }, async sheet => sheet.title === "Code d’invitation" ? 1 : 0, undefined, undefined, undefined, undefined, { nativeCommands: true });
    await f.execute(ownerCode);
    await f.open();
    await f.press(name);
    await f.press("Créer une invitation");
    assert.deepEqual(f.copied, []);
    await f.press("Mes teams");
    await f.press(name);
    const stale = f.button("Copier le code d’invitation");
    const information = f.pages.at(-1).spec.sections.find(section => section.title === "Dernière invitation créée sur cet appareil");
    assert.match(information.text, /^Expire le \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\.$/u);
    await f.press("Copier le code d’invitation");
    await f.press("Copier le code d’invitation");
    assert.deepEqual(methods, ["POST"]);
    await f.press("Renouveler l’invitation");
    stale.onPress();
    await f.press("Copier le code d’invitation");
    const revoked = f.button("Copier le code d’invitation");
    await f.press("Révoquer l’invitation");
    revoked.onPress();
    assert.deepEqual(f.copied, [inviteCode, inviteCode, replacement]);
    assert.deepEqual(methods, ["POST", "POST", "DELETE"]);
    assert.ok(f.button("Créer une invitation"));
    assert.ok(!JSON.stringify(f.pages).includes(replacement));
});

test("an invitation expires in the open team and the old copy action cannot disclose it", async t => {
    let now = Date.parse(updatedAt);
    t.mock.method(Date, "now", () => now);
    const expiry = Promise.withResolvers();
    const f = fixture((url, init) => {
        if (url.endsWith("/redeem")) return response({ token: ownerToken, expiresAt: new Date(now + 120_000).toISOString() });
        if (url.endsWith("/invites") && init.method === "POST") {
            return response({ code: inviteCode, expiresAt: new Date(now + 30_000).toISOString() }, 201);
        }
    }, async sheet => sheet.title === "Code d’invitation" ? 1 : 0,
    ms => ms === 30_000 ? expiry.promise : new Promise(() => {}), undefined, undefined, undefined, { nativeCommands: true });
    await f.execute(ownerCode);
    await f.open();
    await f.press(name);
    await f.press("Créer une invitation");
    const stale = f.button("Copier le code d’invitation");
    now += 30_000;
    expiry.resolve();
    await f.flush();
    assert.ok(f.button("Créer une invitation"));
    stale.onPress();
    assert.deepEqual(f.copied, []);
});

test("an uncertain renewal retires the old code immediately and a changed foreground cannot copy it", async () => {
    let mutations = 0;
    const renewal = Promise.withResolvers();
    const f = fixture((url, init) => {
        if (url.endsWith("/redeem")) return response({ token: ownerToken, expiresAt: new Date(Date.now() + 120_000).toISOString() });
        if (url.endsWith("/invites") && init.method === "POST") {
            if (++mutations > 1) return renewal.promise;
            return response({ code: inviteCode, expiresAt: new Date(Date.now() + 60_000).toISOString() }, 201);
        }
    }, async sheet => sheet.title === "Code d’invitation" ? 1 : 0, undefined, undefined, undefined, undefined, { nativeCommands: true });
    await f.execute(ownerCode);
    await f.open();
    await f.press(name);
    await f.press("Créer une invitation");
    const selected = f.button("Copier le code d’invitation");
    f.place.currentUserId = "223456789012345678";
    selected.onPress();
    f.place.currentUserId = account;
    assert.deepEqual(f.copied, []);
    await f.press("Renouveler l’invitation");
    assert.equal(mutations, 2);
    selected.onPress();
    renewal.resolve(response({}, 503));
    await f.flush();
    assert.ok(f.button("Créer une invitation"));
    selected.onPress();
    assert.deepEqual(f.copied, []);
});

test("an already issued invitation is discarded when the same account pairs again", async () => {
    let tokens = 0;
    const secondToken = "mct3." + "Q".repeat(43);
    const f = fixture((url, init) => {
        if (url.endsWith("/redeem")) {
            return response({ token: ++tokens === 1 ? ownerToken : secondToken, expiresAt: new Date(Date.now() + 120_000).toISOString() });
        }
        if (url.endsWith("/invites") && init.method === "POST") {
            return response({ code: inviteCode, expiresAt: new Date(Date.now() + 60_000).toISOString() }, 201);
        }
    }, async sheet => sheet.title === "Code d’invitation" ? 1 : 0, undefined, undefined, undefined, undefined, { nativeCommands: true });
    await f.execute(ownerCode);
    await f.open();
    await f.press(name);
    await f.press("Créer une invitation");
    const stale = f.button("Copier le code d’invitation");
    await f.execute(ownerCode);
    await f.open();
    await f.press(name);
    assert.ok(f.button("Créer une invitation"));
    stale.onPress();
    assert.deepEqual(f.copied, []);
});

test("an account switch discards an invitation created after confirmation", async () => {
    let finish;
    const f = fixture(url => {
        if (url.endsWith("/redeem")) return response({ token: ownerToken, expiresAt: new Date(Date.now() + 60_000).toISOString() });
        if (url.endsWith("/invites")) return new Promise(resolve => { finish = resolve; });
    }, async () => 0);
    await f.execute(ownerCode);
    await f.open();
    await f.press(name);
    await f.press("Créer une invitation");
    f.switchAccount("234567890123456789");
    finish(response({ code: inviteCode, expiresAt: new Date(Date.now() + 60_000).toISOString() }, 201));
    await f.flush();
    assert.deepEqual(f.copied, []);
    assert.ok(f.pages.every(page => !page.open));
});

test("publishes only the chosen file's validated URLs after confirming a team and its revision", async () => {
    const confirmations = [1, 0];
    const f = fixture((url, init) => {
        if (url.endsWith("/redeem")) return response({ token: sharingToken, expiresAt: new Date(Date.now() + 60_000).toISOString() });
        if (url.endsWith("/sharing")) {
            assert.equal(init.method, "PUT");
            const body = JSON.parse(init.body);
            assert.equal(body.mode, "manual");
            assert.equal(body.revision, 0);
            assert.equal(body.displayName, displayName);
            assert.deepEqual(body.gifs.map(item => item.url), ["https://tenor.com/view/exemple-123", "https://media.tenor.com/exemple.gif"]);
            return response({ mode: "manual", gifs: body.gifs, revision: 1 });
        }
    }, async sheet => {
        assert.match(sheet.text, /remplacera votre collection partagée actuelle/);
        return confirmations.shift();
    }, undefined, async sheet => {
        assert.deepEqual(sheet.options, ["1. " + name]);
        return 0;
    });
    const file = lines => ({ fichier: { data: Buffer.from(lines) } });
    await f.execute(sharingCode);
    await f.run("midnightcord-team-partager", file("https://media.tenor.com/exemple.gif\nhttp://other.example/x"));
    assert.equal(f.calls.length, 1);
    assert.match(f.replies.at(-1), /un par ligne/);
    const links = "\uFEFFhttps://tenor.com/view/exemple-123#first\r\nhttps://media.tenor.com/exemple.gif\r\nhttps://tenor.com/view/exemple-123";
    await f.run("midnightcord-team-partager", file(links));
    assert.equal(f.calls.filter(call => call.init.method === "PUT").length, 0);
    await f.run("midnightcord-team-partager", file(links));
    assert.equal(f.calls.filter(call => call.init.method === "PUT").length, 1);
    assert.match(f.replies.at(-1), /2 GIF publié/);
});

test("the native favorites control is opt-in and only publishes to the confirmed team", async () => {
    let reads = 0;
    const writes = [];
    const wakes = [];
    const decisions = [1, 0];
    const reader = {
        foregroundUser: () => account,
        async favoriteGifsForAccount(accountId) {
            assert.equal(accountId, account);
            reads++;
            return [{ url: gif.url, src: gif.src, width: gif.width, height: gif.height }];
        },
        async favoriteGifs() { assert.fail("Teams GIF must use the scoped reader"); }
    };
    const override = (url, init) => {
        if (url.endsWith("/redeem")) return response({ token: sharingToken, expiresAt: new Date(Date.now() + 120_000).toISOString() });
        if (url.endsWith("/sharing")) {
            assert.equal(url, `${base}/${teamId}/sharing`);
            assert.equal(init.method, "PUT");
            assert.equal(init.headers.Authorization, "Bearer " + sharingToken);
            const body = JSON.parse(init.body);
            writes.push(body);
            return response({ mode: "auto", gifs: body.gifs, revision: body.revision + 1 });
        }
    };
    const confirm = async sheet => {
        assert.equal(sheet.title, name);
        assert.equal(sheet.options[0], "Partager automatiquement");
        return decisions.shift();
    };
    const sleep = delay => new Promise(resolve => wakes.push({ delay, resolve }));
    const getLabels = f => f.pages.at(-1).spec.sections.flatMap(section => (section.buttons ?? []).map(({ label }) => label));
    const start = "Partager automatiquement mes favoris";
    const stop = "Arrêter la publication automatique";

    for (const options of [{ discord: reader }, { enableNativeGifSharing: true }]) {
        const f = fixture(override, confirm, sleep, undefined, undefined, undefined, options);
        await f.execute(sharingCode);
        await f.open();
        await f.press(name);
        assert.ok(!getLabels(f).includes(start));
        f.unload();
    }

    const f = fixture(override, confirm, sleep, undefined, undefined, undefined, { discord: reader, enableNativeGifSharing: true });
    await f.execute(sharingCode);
    await f.open();
    await f.press(name);
    assert.equal(reads, 0);
    await f.press(start);
    assert.equal(reads, 0);
    await f.press(start);
    assert.equal(reads, 1);
    assert.deepEqual(writes, [{
        mode: "auto", revision: 0, displayName,
        gifs: [{ url: gif.url, src: gif.src, width: gif.width, height: gif.height, format: 1 }]
    }]);
    await f.press(stop);
    wakes.filter(({ delay }) => delay === 60_000).forEach(({ resolve }) => resolve());
    await f.flush();
    assert.equal(reads, 1);
    assert.equal(writes.length, 1);
    assert.ok(getLabels(f).includes(start));
    f.unload();
});

const manualSelection = "Choisir mes favoris à partager";
const verifiedImage = { url: "https://tenor.com/view/caf%C3%A9-souriant", src: "https://media.tenor.com/cafe.webp", width: 120, height: 100, format: 1 };
const favoriteVideo = { url: "https://cdn.discordapp.com/exports/bonjour.mp4", src: "https://cdn.discordapp.com/exports/bonjour.mp4", width: 400, height: 200, format: 2 };

function nativeSelectionFixture({ confirmation, waitForFavorites, options = {}, expectedRevision = 0, sharingMode = "manual", previous = [] } = {}) {
    let rows = [verifiedImage, favoriteVideo, { url: "https://localhost/unsafe.gif" }];
    let revision = expectedRevision;
    let memberAvailable = true;
    let nativeAccount = account;
    let reads = 0;
    const writes = [];
    const confirmations = [];
    const f = fixture((url, init) => {
        if (url.endsWith("/redeem")) return response({ token: sharingToken, expiresAt: new Date(Date.now() + 120_000).toISOString() });
        if (url === `${base}/${teamId}`) {
            if (!memberAvailable) return response({ error: "not_found" }, 404);
            return response({ ...summary, mode: sharingMode, sharingRevision: revision, ownerId: memberId,
                members: [{ ...member, mode: sharingMode }] });
        }
        if (url === `${base}/${teamId}/sharing`) {
            assert.equal(init.headers.Authorization, "Bearer " + sharingToken);
            if (init.method === "GET") return response({ mode: sharingMode, revision, gifs: previous });
            assert.equal(init.method, "PUT");
            const body = JSON.parse(init.body);
            assert.equal(body.revision, revision);
            writes.push(body);
            revision++;
            return response({ mode: body.mode, gifs: body.gifs, revision });
        }
    }, async sheet => {
        assert.deepEqual(sheet.options, ["Publier", "Annuler"]);
        confirmations.push(sheet);
        return confirmation ? await confirmation() : 0;
    }, undefined, undefined, undefined, undefined, {
        nativeCommands: true, enableNativeGifSharing: true, revocablePages: true, nativePageInput: true,
        nativePageClose: true, nativePageImages: true,
        discord: {
            async me() { return { id: nativeAccount }; },
            async favoriteGifs() { reads++; await waitForFavorites?.(); return rows; }
        },
        ...options
    });
    return {
        ...f, writes, confirmations, reads: () => reads,
        setRows(value) { rows = value; }, invalidateRevision() { revision++; },
        leaveTeam() { memberAvailable = false; }, changeNativeAccount() { nativeAccount = "234567890123456789"; },
        async openSelection() {
            await f.execute(sharingCode);
            await f.open();
            await f.press(name);
            await f.press(manualSelection);
        },
        labels() { return f.pages.at(-1)?.spec.sections.flatMap(section => section.buttons?.map(button => button.label) ?? []); },
        search(term) { f.pages.at(-1)?.spec.sections.find(section => section.type === "input").onSubmit(term); }
    };
}

test("chooses native favorites individually, shows only an image preview, and publishes the confirmed manual selection", async () => {
    const f = nativeSelectionFixture({ expectedRevision: 7, previous: [verifiedImage] });
    await f.openSelection();
    assert.equal(f.reads(), 1);
    assert.ok(f.labels().includes("Retirer 1. café souriant · tenor.com"), "existing manual sharing is preselected");
    assert.ok(f.labels().includes("Sélectionner 2. bonjour · cdn.discordapp.com"));
    assert.ok(!f.labels().some(label => label.includes("localhost") || label.includes("Aperçu 2")));
    assert.equal(f.writes.length, 0);
    await f.press("Aperçu 1. café souriant · tenor.com");
    assert.deepEqual(f.pages.at(-1).spec.sections.find(section => section.type === "image"), {
        type: "image", url: verifiedImage.src, width: 120, height: 100
    });
    await f.press("Retirer de la sélection");
    const stale = f.button("Sélectionner 1. café souriant · tenor.com");
    f.search("bonjour");
    stale.onPress();
    assert.ok(!f.labels().some(label => label.includes("café")));
    await f.press("Sélectionner 2. bonjour · cdn.discordapp.com");
    await f.press("Afficher seulement ma sélection");
    assert.ok(f.labels().includes("Retirer 2. bonjour · cdn.discordapp.com"));
    assert.equal(f.writes.length, 0);

    await f.press("Vérifier et publier la sélection");
    assert.equal(f.confirmations.length, 1);
    assert.match(f.confirmations[0].text, /Cette sélection de 1 GIF favori de Discord/);
    assert.equal(f.reads(), 2);
    assert.deepEqual(f.writes, [{ mode: "manual", gifs: [favoriteVideo], revision: 7, displayName }]);
    f.unload();
});

test("native selection rejects a changed favorite, account, team or revision after consent", async t => {
    for (const [label, change] of [
        ["a GIF was unfavorited", f => f.setRows([favoriteVideo])],
        ["GIF media metadata changed", f => f.setRows([{ ...verifiedImage, width: 121 }])],
        ["Discord's native reader changed account", f => f.changeNativeAccount()],
        ["the account visibly switched", f => f.switchAccount("234567890123456789")],
        ["the team is gone", f => f.leaveTeam()],
        ["sharing was edited on another device", f => f.invalidateRevision()]
    ]) await t.test(label, async () => {
        const decision = Promise.withResolvers();
        const f = nativeSelectionFixture({ previous: [verifiedImage], confirmation: () => decision.promise });
        await f.openSelection();
        await f.press("Vérifier et publier la sélection");
        assert.equal(f.confirmations.length, 1);
        change(f);
        decision.resolve(0);
        await f.flush();
        assert.deepEqual(f.writes, []);
        f.unload();
    });
});

test("does not enable selection without native close or the opted-in native favorites reader", async () => {
    for (const options of [{ nativePageClose: false }, { enableNativeGifSharing: false }]) {
        const f = nativeSelectionFixture({ options });
        await f.execute(sharingCode);
        await f.open();
        await f.press(name);
        assert.ok(!f.labels().includes(manualSelection));
        assert.equal(f.reads(), 0);
        f.unload();
    }
});

test("closing the native selector clears the draft and releases the team without a write", async () => {
    const f = nativeSelectionFixture({ sharingMode: "auto", previous: [verifiedImage], confirmation: () => 1 });
    await f.openSelection();
    await f.press("Sélectionner 1. café souriant · tenor.com");
    f.pages.at(-1).dismiss();
    await f.flush();
    assert.equal(f.confirmations.length, 0);
    assert.deepEqual(f.writes, []);
    await f.open();
    await f.press(name);
    await f.press(manualSelection);
    assert.ok(f.labels().includes("Sélectionner 1. café souriant · tenor.com"));
    await f.press("Sélectionner 1. café souriant · tenor.com");
    await f.press("Vérifier et publier la sélection");
    assert.equal(f.confirmations.length, 1);
    assert.equal(f.reads(), 2);
    assert.deepEqual(f.writes, []);
    f.unload();
});

test("rejects a stale team revision before reading the native favorites", async () => {
    const f = nativeSelectionFixture();
    await f.execute(sharingCode);
    await f.open();
    await f.press(name);
    f.invalidateRevision();
    await f.press(manualSelection);
    assert.equal(f.reads(), 0);
    assert.equal(f.pages.at(-1).spec.title, name);
    assert.match(f.toasts.at(-1), /Le partage ou la team a changé/);
    assert.deepEqual(f.writes, []);
    f.unload();
});

test("a delayed favorites read cannot open its native picker after an account switch", async () => {
    const pending = Promise.withResolvers();
    const f = nativeSelectionFixture({ waitForFavorites: () => pending.promise });
    await f.openSelection();
    assert.equal(f.reads(), 1);
    f.switchAccount("234567890123456789");
    pending.resolve();
    await f.flush();
    assert.ok(!f.pages.some(page => page.spec.title === manualSelection));
    assert.deepEqual(f.writes, []);
    f.unload();
});

function nativeDraftFixture({ item = gif, nextItem, insertComposer, canClose = true, canPreview = true } = {}) {
    const inserted = [];
    const f = fixture((url, init) => {
        if (url.startsWith(`${base}/${teamId}/gifs?`)) {
            const offset = Number(new URL(url).searchParams.get("offset"));
            return response({ items: [offset === 0 ? item : nextItem], total: nextItem ? 2 : 1, offset, nextOffset: nextItem && offset === 0 ? 1 : null });
        }
        if (init.method === "PUT") assert.fail("draft insertion never changes sharing");
    }, undefined, undefined, undefined, undefined, undefined, {
        nativeCommands: true, nativePageImages: canPreview, revocablePages: true, nativePageClose: canClose,
        async insertComposer(options) {
            assert.equal(f.pages.at(-1).revoked, true, "return to the composer before inserting");
            inserted.push(options);
            return insertComposer ? insertComposer() : true;
        }
    });
    const listGifs = async () => {
        await f.execute();
        await f.open();
        await f.press(name);
        await f.press("Tous les GIF · 2");
    };
    return { ...f, inserted, listGifs, async viewGif() {
        await listGifs();
        await f.press(`${item.title} · ${item.displayName}`);
    } };
}

test("adds the displayed GIF URL to the verified native draft only on an explicit click", async () => {
    const f = nativeDraftFixture();
    await f.viewGif();
    assert.deepEqual(f.inserted, []);
    assert.equal(f.pages.at(-1).spec.sections[0].url, gif.src);
    const add = f.button("Ajouter au brouillon");
    f.button("Copier le lien");
    add.onPress();
    add.onPress();
    await f.flush();
    assert.deepEqual(f.inserted, [{ accountId: account, channelId: channel, text: gif.url + " " }]);
    assert.deepEqual(f.copied, []);
    assert.deepEqual(f.calls.filter(call => call.init.method !== "GET").map(call => call.url), [base + "/native-session/redeem"]);
    f.unload();
});

test("switches the shared GIF list to direct insertion and keeps the mode across pages", async t => {
    const nextItem = { ...gif, title: "Deuxième GIF", url: "https://tenor.com/view/exemple-456" };
    const f = nativeDraftFixture({ nextItem });
    t.after(f.unload);
    await f.listGifs();
    const requests = f.calls.length;
    await f.press("Insérer un GIF directement au clic");
    f.button("Ajouter au brouillon · Exemple · Léon");
    assert.equal(f.calls.length, requests, "switching mode reuses the visible page");
    assert.deepEqual(f.inserted, []);
    await f.press("Page suivante");
    await f.press("Revenir aux aperçus");
    f.button("Deuxième GIF · Léon");
    await f.press("Insérer un GIF directement au clic");
    const action = f.button("Ajouter au brouillon · Deuxième GIF · Léon");
    const pages = f.pages.length;
    action.onPress();
    action.onPress();
    await f.flush();
    assert.equal(f.pages.length, pages, "a tile click does not open an intermediate preview");
    assert.deepEqual(f.inserted, [{ accountId: account, channelId: channel, text: nextItem.url + " " }]);
    assert.deepEqual(f.copied, []);
});

test("direct insertion cannot move to another channel when navigating or using a stale tile", async t => {
    const nextItem = { ...gif, title: "Deuxième GIF", url: "https://tenor.com/view/exemple-456" };
    const f = nativeDraftFixture({ nextItem });
    t.after(f.unload);
    await f.listGifs();
    await f.press("Insérer un GIF directement au clic");
    const tile = f.button("Ajouter au brouillon · Exemple · Léon");
    f.place.channelId = "423456789012345679";
    tile.onPress();
    await f.flush();
    assert.deepEqual(f.inserted, []);
    await f.press("Page suivante");
    await f.press("Deuxième GIF · Léon");
    assert.equal(f.pages.at(-1).spec.title, "Deuxième GIF");
    assert.ok(!f.pages.at(-1).spec.sections.some(section => section.buttons?.some(button => button.label === "Ajouter au brouillon")));
    assert.deepEqual(f.inserted, []);
});

test("inserts a native folder favorite after closing both pages without linking Teams", async () => {
    const inserted = [];
    const nativeFavorite = { url: gif.url, src: gif.src, width: gif.width, height: gif.height, format: gif.format };
    const fingerprint = createHash("sha256").update(gif.url, "ascii").digest("base64url");
    const stored = [{ name: "Mon dossier", selected: [fingerprint] }];
    const f = fixture(() => assert.fail("local favorite browsing never calls the Teams API"), async () => 0,
        undefined, async () => assert.fail("native folder browsing does not need a fallback chooser"), undefined, {
            get: key => key === "gifTeamsFolders.v1." + account ? stored : undefined,
            set() { assert.fail("inserting an existing favorite must not alter any local folder"); }
        }, {
            discord: { async me() { return { id: account }; }, async favoriteGifs() { return [nativeFavorite]; } },
            enableNativeGifSharing: true, nativeCommands: true, revocablePages: true, nativePageClose: true, nativePageImages: true,
            async insertComposer(draft) {
                assert.equal(f.pages.some(page => page.open), false, "show the composer by closing the folder and Teams pages");
                inserted.push(draft);
                return true;
            }
        });
    await f.openSettings();
    const parentPage = f.pages.at(-1);
    await f.press("Mes dossiers GIF");
    await f.press("Mon dossier · 1 GIF");
    await f.press("Parcourir les GIF de ce dossier");
    await f.press("1. tenor.com/view/exemple-123");
    const preview = f.pages.at(-1);
    assert.deepEqual(preview.spec.sections[0], { type: "image", url: gif.src, width: 120, height: 100 });
    assert.equal(parentPage.open && preview.open, true);
    const insert = f.button("Ajouter au brouillon");
    insert.onPress();
    await f.flush();
    assert.deepEqual(inserted, [{ accountId: account, channelId: channel, text: gif.url + " " }]);
    assert.equal(parentPage.revoked && preview.revoked, true);
    insert.onPress();
    await f.flush();
    assert.equal(inserted.length, 1);
    assert.deepEqual(f.calls, []);
    f.unload();
});

test("the native draft action is available for playable URLs without fabricating a video preview", async () => {
    const item = { ...gif, ...favoriteVideo, title: "Vidéo du labo" };
    const f = nativeDraftFixture({ item });
    await f.viewGif();
    assert.ok(!f.pages.at(-1).spec.sections.some(section => section.type === "image"));
    await f.press("Ajouter au brouillon");
    assert.deepEqual(f.inserted, [{ accountId: account, channelId: channel, text: item.url + " " }]);
    f.unload();
});

test("draft actions stop after channel or account changes, dismissal, or unload", async t => {
    for (const [label, change] of [
        ["current channel", f => { f.place.channelId = "423456789012345679"; }],
        ["current account", f => f.switchAccount("234567890123456789")],
        ["closed page", f => f.pages.at(-1).dismiss()],
        ["unload", f => f.unload()]
    ]) await t.test(label, async () => {
        const f = nativeDraftFixture();
        await f.viewGif();
        const stale = f.button("Ajouter au brouillon");
        change(f);
        stale.onPress();
        await f.flush();
        assert.deepEqual(f.inserted, []);
        f.unload();
    });
});

test("keeps copy available if the verified draft action cannot be offered", async t => {
    for (const [label, options] of [
        ["no verified page close", { canClose: false }],
        ["a signed Discord attachment", { item: { ...gif, url: "https://cdn.discordapp.com/attachments/5/7/gif.webp?ex=20&hm=secret" } }]
    ]) await t.test(label, async () => {
        const f = nativeDraftFixture(options);
        await f.viewGif();
        assert.ok(!f.pages.at(-1).spec.sections.some(section => section.buttons?.some(button => button.label === "Ajouter au brouillon")));
        await f.press("Copier le lien");
        assert.deepEqual(f.copied, [(options.item ?? gif).url]);
        assert.deepEqual(f.inserted, []);
        f.unload();
    });
});

test("only inserts from the channel that opened the list and reports a refused native draft", async () => {
    const f = nativeDraftFixture({ insertComposer: () => false });
    await f.listGifs();
    f.place.channelId = "423456789012345679";
    await f.press(`${gif.title} · ${gif.displayName}`);
    assert.ok(!f.pages.at(-1).spec.sections.some(section => section.buttons?.some(button => button.label === "Ajouter au brouillon")));
    assert.deepEqual(f.inserted, []);
    f.place.channelId = channel;
    await f.press("Revenir aux GIF");
    await f.press(`${gif.title} · ${gif.displayName}`);
    await f.press("Ajouter au brouillon");
    assert.equal(f.inserted.length, 1);
    assert.equal(f.toasts.at(-1), "Impossible d’ajouter ce GIF au brouillon.");
    f.unload();
});

test("native favorites pause during grant renewal and resume under the same signed Cloud association", async t => {
    let clock = Date.now();
    t.mock.method(Date, "now", () => clock);
    const lifetime = 120_000;
    const renewal = Promise.withResolvers();
    const wakes = [];
    const values = new Map();
    const proof = "A".repeat(43);
    const identity = "mc1." + "J".repeat(42) + "A";
    const renewedToken = "mct4." + "K".repeat(43);
    const extra = { url: "https://gif.fxtwitter.com/tweet_video/new.webp", src: "", width: 120, height: 100 };
    const bearer = () => cloudActive ? identity : null;
    let cloudActive = true;
    let issues = 0;
    let redeems = 0;
    let reads = 0;
    let rows = [{ url: gif.url, src: gif.src, width: gif.width, height: gif.height }];
    const writes = [];
    const storage = {
        get: key => values.get(key),
        set: (key, value) => values.set(key, value),
        delete: key => values.delete(key)
    };
    const cloud = {
        get: id => id === account && cloudActive ? {
            authorization: bearer, persistent: true,
            signConsent: scope => cloudActive && scope === "sharing" ? proof : null
        } : undefined,
        onSession() { return () => {}; }
    };
    const issue = () => response({ code: sharingCode, expiresAt: new Date(clock + lifetime).toISOString() });
    const f = fixture((url, init) => {
        if (url.endsWith("/native-session?scope=sharing")) {
            assert.equal(init.headers.Authorization, "Bearer " + identity);
            return ++issues === 1 ? issue() : renewal.promise;
        }
        if (url.endsWith("/redeem")) {
            return response({ token: ++redeems === 1 ? sharingToken : renewedToken, expiresAt: new Date(clock + lifetime).toISOString() });
        }
        if (url.endsWith("/sharing")) {
            const body = JSON.parse(init.body);
            writes.push({ body, authorization: init.headers.Authorization });
            return response({ mode: "auto", revision: body.revision + 1, gifs: body.gifs });
        }
    }, async sheet => {
        if (sheet.options[0] === "Partager automatiquement") return 0;
        if (sheet.options.includes("Reprendre automatiquement")) return 1;
        return 3;
    }, delay => new Promise(resolve => wakes.push({ delay, resolve })), undefined, cloud, storage, {
        revocablePages: true, enableNativeGifSharing: true, discord: {
            async me() { return { id: account }; },
            async favoriteGifs() { reads++; return rows; }
        }
    });
    async function wake(delay) {
        const index = wakes.findIndex(item => item.delay === delay);
        assert.ok(index >= 0, "missing wake for " + delay);
        wakes.splice(index, 1)[0].resolve();
        await f.flush();
    }

    await f.run("midnightcord-teams-cloud", {});
    await f.flush();
    await f.press(name);
    await f.press("Partager automatiquement mes favoris");
    assert.equal(reads, 1);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].authorization, "Bearer " + sharingToken);
    const suspended = f.pages.at(-1);
    const staleButton = f.button("Tous les GIF · 2");
    suspended.suspended = true;

    rows = [extra, ...rows];
    clock += lifetime + 1;
    await wake(60_000);
    assert.equal(issues, 2);
    await wake(lifetime);
    assert.equal(reads, 1);
    assert.equal(writes.length, 1);
    assert.equal(suspended.open, false);
    assert.equal(suspended.revoked, true);
    await f.open();

    renewal.resolve(issue());
    await f.flush();
    assert.equal(redeems, 2);
    f.button(name);
    const requestsAfterRenewal = f.calls.length;
    staleButton.onPress();
    await f.flush();
    assert.equal(f.calls.length, requestsAfterRenewal);
    await wake(60_000);
    assert.equal(reads, 2);
    assert.equal(writes.length, 2);
    assert.equal(writes[1].authorization, "Bearer " + renewedToken);
    assert.equal(writes[1].body.revision, 1);
    assert.deepEqual(writes[1].body.gifs.map(item => item.url), [extra.url, gif.url]);

    cloudActive = false;
    rows = [];
    await wake(60_000);
    assert.equal(reads, 2);
    assert.equal(writes.length, 2);
    f.unload();
});

test("incoming favorites resume only under the renewed grant of the same active Cloud account", async t => {
    let clock = Date.now();
    t.mock.method(Date, "now", () => clock);
    const lifetime = 120_000;
    const renewedToken = "mct1." + "K".repeat(43);
    const peer = { ...member, id: "Z".repeat(24), role: "member", displayName: "Une amie" };
    const team = { ...summary, memberCount: 2, ownerId: memberId, members: [member, peer] };
    const first = { ...gif, memberId: peer.id, displayName: peer.displayName };
    const second = { ...first, id: "L".repeat(43), url: "https://tenor.com/view/exemple-456", src: "https://media.tenor.com/autre.gif" };

    for (const change of ["none", "account", "authorization", "stop", "parent-ended", "remembered", "remembered-viewer"]) {
        const remember = change.startsWith("remembered");
        const shouldResume = change === "none" || change === "remembered";
        const renewal = Promise.withResolvers();
        const wakes = [];
        const values = new Map();
        const favoriteWrites = [];
        const pageReads = [];
        let issues = 0;
        let redeems = 0;
        let endCloud;
        let unauthorized = false;
        let rows = [first];
        const cloud = {
            get(id) {
                if (id !== account) return;
                return { accountId: account, persistent: true,
                    authorization: () => unauthorized ? null : "mc1." + "J".repeat(42) + "A",
                    signConsent: scope => scope === "read" ? "A".repeat(43) : null,
                    ...(remember && { signGifImport: receipt => createHash("sha256").update(JSON.stringify(receipt)).digest("base64url") }) };
            },
            onSession() { return () => {}; },
            onSessionEnd(listener) { endCloud = listener; return () => { endCloud = undefined; }; }
        };
        const issue = () => response({ code, expiresAt: new Date(clock + lifetime).toISOString() });
        const f = fixture((url, init) => {
            if (url === base + "/native-session") return ++issues === 1 ? issue() : renewal.promise;
            if (url === base + "/native-session/redeem") {
                return response({ token: ++redeems === 1 ? token : renewedToken, expiresAt: new Date(clock + lifetime).toISOString() });
            }
            if (url === base && change === "remembered-viewer" && redeems > 1) return response({ ...list, viewerId: "Q".repeat(24) });
            if (url === base + "/" + teamId) return response(team);
            if (url.startsWith(base + "/" + teamId + "/gifs?")) {
                pageReads.push(init.headers.Authorization);
                return response({ items: rows, total: rows.length, offset: 0, nextOffset: null });
            }
        }, async sheet => sheet.options.includes("Reprendre automatiquement") || (remember && sheet.options.includes("Activer et reprendre sur ce PC")) ? 1 : 0,
        delay => new Promise(resolve => wakes.push({ delay, resolve })), undefined, cloud, {
            get: key => values.get(key),
            set(key, value) { values.set(key, value); },
            delete(key) { values.delete(key); }
        }, {
            enableNativeGifSharing: true, nativeCommands: true,
            gifFavorites: { async addForForeground(owner, item) { assert.equal(owner, account); favoriteWrites.push(item.url); return "added"; } }
        });

        await f.run("midnightcord-teams-cloud", {});
        await f.flush();
        await f.press(name);
        await f.press("GIF reçus");
        await f.press("Ajouter automatiquement aux favoris Discord");
        assert.deepEqual(favoriteWrites, [first.url]);
        if (change === "stop") await f.press("Arrêter l’ajout automatique aux favoris Discord");
        clock += lifetime + 1;
        rows = [first, second];
        // Exercise the receiving worker's timer before the binding's expiry timer when it is still active.
        const firstWake = wakes.find(item => item.delay === (change === "stop" ? lifetime : 60_000));
        assert.ok(firstWake);
        firstWake.resolve();
        await f.flush();
        assert.equal(issues, 2);
        assert.deepEqual(favoriteWrites, [first.url]);
        assert.deepEqual(pageReads, ["Bearer " + token]);

        if (change === "account") {
            f.place.currentUserId = "223456789012345678";
            f.switchAccount(f.place.currentUserId);
        } else if (change === "authorization") unauthorized = true;
        else if (change === "parent-ended") endCloud(account);
        renewal.resolve(issue());
        await f.flush();
        assert.deepEqual(favoriteWrites, shouldResume ? [first.url, second.url] : [first.url]);
        assert.deepEqual(pageReads, shouldResume ? ["Bearer " + token, "Bearer " + renewedToken] : ["Bearer " + token]);
        if (change === "parent-ended") assert.equal(redeems, 1);
        if (change === "remembered-viewer") assert.ok(!values.has("gifTeamsImportConsent.v1." + account));
        if (shouldResume) {
            await f.open();
            await f.press(name);
            await f.press("GIF reçus");
            f.button("Arrêter l’ajout automatique aux favoris Discord");
        }
        f.unload();
        assert.equal(endCloud, undefined);
    }
});

test("a folder made from the native favorites only shares the confirmed subset", async () => {
    const folderName = "GIF préférés";
    const storage = new Map();
    const confirmations = [1, 0];
    const writes = [];
    const excluded = "https://gif.fxtwitter.com/tweet_video/excluded.webp";
    const savedGif = { url: gif.url, src: gif.src, width: gif.width, height: gif.height };
    const choices = [
        folderName,
        "exemple-123",
        "Enregistrer",
        folderName,
        folderName
    ];
    const f = fixture((url, init) => {
        if (url.endsWith("/redeem")) return response({ token: sharingToken, expiresAt: new Date(Date.now() + 120_000).toISOString() });
        if (url.endsWith("/sharing")) {
            assert.equal(url, `${base}/${teamId}/sharing`);
            assert.equal(init.method, "PUT");
            const body = JSON.parse(init.body);
            writes.push(body);
            return response({ mode: "manual", gifs: body.gifs, revision: body.revision + 1 });
        }
    }, async sheet => {
        assert.match(sheet.text, /sélection du dossier « GIF préférés » \(1 GIF\)/);
        assert.doesNotMatch(sheet.text, /excluded/);
        return confirmations.shift();
    }, undefined, async sheet => {
        const selected = choices.shift();
        const index = sheet.options.findIndex(value => value.includes(selected));
        assert.ok(index >= 0, "missing folder choice " + selected);
        return index;
    }, undefined, storage, {
        enableNativeGifSharing: true,
        discord: {
            async me() { return { id: account }; },
            async favoriteGifs() { return [savedGif, { url: excluded, src: excluded, width: 100, height: 100 }]; }
        }
    });

    await f.run("midnightcord-dossier-creer", { nom: folderName });
    await f.run("midnightcord-dossier-modifier", {});
    assert.match(f.replies.at(-1), /Dossier enregistré/);
    assert.deepEqual(f.calls, []);
    assert.doesNotMatch(JSON.stringify([...storage.entries()]), /https:/);

    await f.execute(sharingCode);
    await f.open();
    await f.press(name);
    await f.press("Partager un dossier GIF");
    assert.deepEqual(writes, []);
    await f.press("Partager un dossier GIF");
    assert.deepEqual(writes, [{ mode: "manual", revision: 0, displayName, gifs: [{ ...savedGif, format: 1 }] }]);
    assert.equal(choices.length, 0);
    f.unload();
});

test("the received member page copies a confirmed SaveFavoriteGIFs collection", async () => {
    const sender = { ...member, id: "R".repeat(24), role: "member", displayName: "Roxas", gifCount: 1 };
    const accepted = Promise.withResolvers();
    const f = fixture((url, init) => {
        if (url === `${base}/${teamId}`) return response({ ...summary, memberCount: 2, ownerId: memberId, members: [member, sender] });
        if (url.startsWith(`${base}/${teamId}/gifs?`)) {
            const query = new URL(url).searchParams;
            assert.equal(query.get("member"), sender.id);
            assert.equal(init.method, "GET");
            return response({ items: [{ ...gif, memberId: sender.id }], total: 1, offset: 0, nextOffset: null });
        }
    }, async sheet => {
        assert.match(sheet.text, /SaveFavoriteGIFs/);
        return accepted.promise;
    });

    await f.execute();
    await f.open();
    await f.press(name);
    await f.press("GIF reçus");
    await f.press("Roxas · 1");
    assert.ok(!f.pages.at(-1).spec.sections.some(section => section.buttons?.some(button => button.label === "Copier pour Mes dossiers GIF")));
    await f.press("Copier les liens de cette collection");
    assert.deepEqual(f.copied, []);
    accepted.resolve(0);
    await f.flush();
    assert.deepEqual(f.copied, [gifUrl]);
    assert.ok(f.toasts.includes("Lien GIF copié."));
    f.unload();
});

test("a team member can create a local folder from their own published favorites", async () => {
    const storage = new Map();
    const sharing = [];
    const savedGif = { url: gif.url, src: gif.src, width: gif.width, height: gif.height, format: 1 };
    const missingGif = { ...savedGif, url: "https://tenor.com/view/restored-from-own-sharing" };
    const f = fixture((url, init) => {
        if (url.endsWith("/redeem")) return response({ token: sharingToken, expiresAt: new Date(Date.now() + 120_000).toISOString() });
        if (url === `${base}/${teamId}/sharing`) {
            sharing.push(init.method);
            return response({ mode: "manual", gifs: [savedGif, missingGif], revision: 1 });
        }
    }, async sheet => {
        assert.match(sheet.text, /1 GIF déjà dans vos favoris Discord/);
        assert.match(sheet.text, /1 GIF absent sera visible/);
        return 0;
    }, undefined, async () => -1, undefined, storage, {
        enableNativeGifSharing: true,
        discord: { async me() { return { id: account }; }, async favoriteGifs() { return [savedGif]; } }
    });

    await f.execute(sharingCode);
    await f.open();
    await f.press(name);
    await f.press("Récupérer mon partage en dossier GIF");
    assert.deepEqual(sharing, ["GET", "GET"]);
    assert.equal(f.toasts.at(-1), "Dossier créé · 2 GIF.");
    assert.deepEqual([...storage.values()][0].folders[0].selected,
        [savedGif, missingGif].map(row => createHash("sha256").update(row.url, "ascii").digest("base64url")));
    assert.match(JSON.stringify([...storage.values()]), /Les amis/);
    assert.doesNotMatch(JSON.stringify([...storage.values()]), /https:/);
    f.unload();
});

test("the selected live folder updates only its team and stops when the folder is deleted", async () => {
    const folderName = "GIF du soir";
    const kept = { url: gif.url, src: gif.src, width: gif.width, height: gif.height };
    const extra = { url: "https://gif.fxtwitter.com/tweet_video/new-gif.webp", src: "", width: 100, height: 100 };
    const outsider = { url: "https://i.imgur.com/not-shared.gif", src: "", width: 100, height: 100 };
    const choices = [
        folderName, "exemple-123", "Enregistrer",
        folderName,
        folderName, "new-gif", "exemple-123", "Enregistrer"
    ];
    const wakes = [];
    const writes = [];
    const f = fixture((url, init) => {
        if (url.endsWith("/redeem")) return response({ token: sharingToken, expiresAt: new Date(Date.now() + 120_000).toISOString() });
        if (url.endsWith("/sharing")) {
            assert.equal(url, `${base}/${teamId}/sharing`);
            assert.equal(init.method, "PUT");
            const body = JSON.parse(init.body);
            assert.equal(body.mode, "manual");
            assert.equal(body.revision, writes.length);
            writes.push(body);
            return response({ mode: "manual", gifs: body.gifs, revision: body.revision + 1 });
        }
    }, async sheet => {
        if (sheet.options[0] !== "Supprimer le dossier") {
            assert.equal(sheet.title, name);
            assert.match(sheet.text, /dossier « GIF du soir »/);
        }
        return 0;
    }, delay => new Promise(resolve => wakes.push({ delay, resolve })), async sheet => {
        const selected = choices.shift();
        const index = sheet.options.findIndex(value => value.includes(selected));
        assert.ok(index >= 0, "missing folder choice " + selected);
        return index;
    }, undefined, new Map(), {
        enableNativeGifSharing: true,
        discord: {
            async me() { return { id: account }; },
            async favoriteGifs() { return [kept, extra, outsider]; }
        }
    });
    async function poll() {
        const index = wakes.findIndex(wake => wake.delay === 60_000);
        assert.ok(index >= 0);
        wakes.splice(index, 1)[0].resolve();
        await f.flush();
    }

    await f.run("midnightcord-dossier-creer", { nom: folderName });
    await f.run("midnightcord-dossier-modifier", {});
    await f.execute(sharingCode);
    await f.open();
    await f.press(name);
    await f.press("Synchroniser un dossier GIF");
    assert.deepEqual(writes.map(item => item.gifs.map(row => row.url)), [[kept.url]]);

    await f.run("midnightcord-dossier-modifier", {});
    await poll();
    assert.deepEqual(writes.map(item => item.gifs.map(row => row.url)), [[kept.url], [extra.url]]);
    await f.run("midnightcord-dossier-supprimer", { nom: folderName });
    await poll();
    assert.equal(writes.length, 2);
    assert.match(f.toasts.at(-1), /dossier/i);
    await f.open();
    await f.press(name);
    f.button("Synchroniser un dossier GIF");
    assert.equal(choices.length, 0);
    f.unload();
});

test("the folder manager stops a remembered local follow without reconnecting the old Cloud identity", async t => {
    for (const situation of ["confirmed", "cancelled", "new follow", "account switched", "drawer closed"]) await t.test(situation, async child => {
        const key = createSunbirdCloudCrypto(classicCrypto.createCloudKey());
        const publicationKey = "gifTeamsPublicationConsent.v1." + account;
        const foldersKey = "gifTeamsFolders.v1." + account;
        const record = (teamId, folderId) => ({ teamId, folderId, scope: "sharing", revision: 1, digest: "A".repeat(43) });
        const entries = [[teamId, "f1"], ["Y".repeat(22), "f1"], ["X".repeat(22), null], ["W".repeat(22), "f2"]]
            .map(([teamId, folderId]) => record(teamId, folderId))
            .map(record => ({ record, proof: key.signGifTeamsPublication(account, record) }));
        const newFollow = record("V".repeat(22), "f1");
        const additional = { record: newFollow, proof: key.signGifTeamsPublication(account, newFollow) };
        key.close();
        const registry = { version: 1, nextId: 3, folders: [{ id: "f1", name: "Dossier du soir", selected: [] }, { id: "f2", name: "Autre", selected: [] }] };
        const storage = new Map([[publicationKey, entries], [foldersKey, registry]]);
        const review = Promise.withResolvers();
        const seen = [];
        const f = fixture(undefined, sheet => { seen.push(sheet); return review.promise; }, undefined,
            async () => assert.fail("the folder manager uses native pages"),
            { get: () => undefined, onSession: () => () => {} }, storage, {
                nativeCommands: true, revocablePages: true, nativePageInput: true, nativePageClose: true, enableNativeGifSharing: true,
                discord: { async me() { return { id: account }; }, async favoriteGifs() { assert.fail("stopping a follow does not read favorites"); } }
            });
        child.after(f.unload);
        await f.openSettings();
        await f.press("Mes dossiers GIF");
        await f.press("Dossier du soir · 0 GIF");
        await f.press("Arrêter le suivi local de ce dossier");
        assert.deepEqual(seen[0].options, ["Arrêter le suivi local", "Annuler"]);
        assert.match(seen[0].text, /Dossier du soir.*2 teams.*déjà partagés restent accessibles/u);
        assert.deepEqual(storage.get(publicationKey), entries);
        if (situation === "new follow") storage.set(publicationKey, [...entries, additional]);
        if (situation === "account switched") f.place.currentUserId = "223456789012345678";
        if (situation === "drawer closed") f.pages.at(-1).dismiss();
        review.resolve(situation === "cancelled" ? 1 : 0);
        await f.flush();
        switch (situation) {
            case "confirmed":
                assert.deepEqual(storage.get(publicationKey), entries.slice(2));
                assert.match(f.toasts.at(-1), /Le suivi local du dossier est arrêté/u);
                break;
            case "new follow":
                assert.deepEqual(storage.get(publicationKey), [...entries, additional]);
                assert.match(f.toasts.at(-1), /Les suivis de ce dossier ont changé/u);
                break;
            default:
                assert.deepEqual(storage.get(publicationKey), entries);
                break;
        }
        assert.deepEqual(storage.get(foldersKey), registry);
        assert.deepEqual(f.calls, []);
    });
});

test("saved publications retry membership reads without overwriting a changed or unconfirmed team", async t => {
    for (const outcome of ["list unavailable", "one team unavailable", "rate limited", "account moved", "Cloud ended", "stop choice", "team changed"]) {
        await t.test(outcome, async t => {
            const anotherTeamId = "Q".repeat(22);
            const teamIds = outcome === "one team unavailable" || outcome === "rate limited" ? [teamId, anotherTeamId] : [teamId];
            const publicationKey = "gifTeamsPublicationConsent.v1." + account;
            const records = teamIds.map(id => ({ teamId: id, folderId: null, scope: "sharing", revision: 1, digest: "A".repeat(43) }));
            const sign = record => createHash("sha256").update(JSON.stringify([account, record])).digest("base64url");
            const values = new Map([
                ["gifTeamsCloudConsent.v1." + account, { scope: "sharing", proof: "A".repeat(43) }],
                [publicationKey, records.map(record => ({ record, proof: sign(record) }))]
            ]);
            let sessionStarted;
            let sessionEnded;
            const cloud = {
                get: id => id === account ? {
                    accountId: id, persistent: true,
                    authorization: () => "mc1." + "A".repeat(43),
                    signConsent: scope => scope === "sharing" ? "A".repeat(43) : null,
                    signPublication: sign
                } : undefined,
                onSession(listener) { sessionStarted = listener; return () => {}; },
                onSessionEnd(listener) { sessionEnded = listener; return () => {}; }
            };
            const waits = [];
            const detailReads = [];
            const writes = [];
            let lists = 0;
            let revision = 1;
            const summarize = id => ({ ...summary, id, mode: "auto", sharingRevision: id === teamId ? revision : 1 });
            const f = fixture((url, init) => {
                if (url.endsWith("/native-session?scope=sharing")) {
                    return response({ code: sharingCode, expiresAt: new Date(Date.now() + 60_000).toISOString() });
                }
                if (url.endsWith("/redeem")) return response({ token: sharingToken, expiresAt: new Date(Date.now() + 300_000).toISOString() });
                if (url === base) {
                    lists++;
                    if (lists === 1 && outcome === "list unavailable") return response({}, 503);
                    return response({ ...list, teams: teamIds.map(summarize) });
                }
                if (url.endsWith("/sharing")) {
                    assert.equal(init.method, "PUT");
                    const id = url.split("/").at(-2);
                    const body = JSON.parse(init.body);
                    assert.equal(body.mode, "auto");
                    assert.equal(body.revision, 1);
                    assert.ok(values.get(publicationKey).some(({ record }) => record.teamId === id && record.pendingDigest));
                    writes.push(id);
                    return response({ mode: "auto", revision: 2, gifs: body.gifs });
                }
                const id = url.split("/").at(-1);
                assert.ok(teamIds.includes(id));
                detailReads.push(id);
                if (lists === 1 && id === teamId) return response({}, outcome === "rate limited" ? 429 : 503);
                return response({ ...summarize(id), ownerId: memberId, members: [{ ...member, mode: "auto" }] });
            }, async () => assert.fail("saved choices must never open a sheet"), delay => {
                const timer = Promise.withResolvers();
                waits.push({ delay, ...timer });
                return timer.promise;
            }, undefined, cloud, {
                get: key => values.get(key),
                set: (key, value) => values.set(key, value),
                delete: key => values.delete(key)
            }, {
                nativeCommands: true, enableNativeGifSharing: true, discord: {
                    async me() { return { id: account }; },
                    async favoriteGifs() { return [gif]; }
                }
            });
            t.after(f.unload);
            const wake = async delay => {
                const index = waits.findIndex(timer => timer.delay === delay);
                assert.notEqual(index, -1, "expected timer at " + delay);
                waits.splice(index, 1)[0].resolve();
                await f.flush();
            };
            sessionStarted(account);
            await f.flush();
            assert.deepEqual(writes, []);
            if (outcome === "one team unavailable") assert.deepEqual(detailReads, [teamId, anotherTeamId]);
            if (outcome === "rate limited") assert.deepEqual(detailReads, [teamId]);
            if (outcome === "account moved") f.place.currentUserId = "223456789012345678";
            if (outcome === "Cloud ended") sessionEnded(account);
            if (outcome === "stop choice") values.delete(publicationKey);
            if (outcome === "team changed") revision++;
            await wake(outcome === "rate limited" ? 60_000 : 30_000);
            assert.deepEqual(f.pages, []);
            assert.deepEqual(writes, []);
            if (["account moved", "Cloud ended", "stop choice", "team changed"].includes(outcome)) {
                assert.equal(lists, outcome === "team changed" ? 2 : 1);
                assert.deepEqual(detailReads, [teamId]);
                assert.equal(values.has(publicationKey), outcome === "account moved" || outcome === "Cloud ended");
                assert.equal(waits.some(timer => timer.delay === 60_000), false);
            } else {
                assert.equal(lists, 2);
                assert.equal(detailReads.filter(id => id === anotherTeamId).length, teamIds.length - 1);
                await wake(60_000);
                assert.deepEqual(writes.sort(), [...teamIds].sort());
            }
        });
    }
});

test("saved publication resumes silently and respects a later edit or Cloud revocation", async t => {
    for (const outcome of ["revoke", "stop button", "remote change", "renamed folder", "lost ack across restart", "uncommitted across restart", "competing write across restart", "journal not saved"]) {
        await t.test(outcome, async () => {
            const recovering = outcome.endsWith("across restart");
            const isFolder = outcome === "renamed folder" || recovering;
            const folderName = "GIF du bureau";
            const choices = [];
            const values = new Map();
            const publicationKey = "gifTeamsPublicationConsent.v1." + account;
            let failJournal = false;
            const sessions = new Set();
            const revocations = new Set();
            const identity = "mc1." + "J".repeat(42) + "A";
            const storage = {
                get: key => values.get(key),
                set(key, value) {
                    if (failJournal && key === publicationKey && value.some(({ record }) => record.pendingDigest)) return;
                    values.set(key, value);
                },
                delete: key => values.delete(key)
            };
            const cloud = {
                get: id => id === account ? {
                    accountId: id, authorization: () => identity, persistent: true,
                    signConsent: scope => scope === "sharing" ? "A".repeat(43) : null,
                    signPublication: record => createHash("sha256").update(JSON.stringify([
                        id, record.teamId, record.folderId, record.scope, record.revision, record.digest,
                        ...(record.pendingDigest ? [record.pendingDigest] : [])
                    ])).digest("base64url")
                } : undefined,
                onSession(listener) { sessions.add(listener); return () => sessions.delete(listener); },
                onPublicationRevoked(listener) { revocations.add(listener); return () => revocations.delete(listener); }
            };
            const original = { url: gif.url, src: gif.src, width: gif.width, height: gif.height };
            const added = { url: "https://i.imgur.com/new-favorite.gif", src: "", width: 100, height: 100 };
            let rows = [original];
            let published = { mode: "manual", revision: 0, gifs: [] };
            const writes = [];
            let failWrite = false;
            let verified = 0;
            const transport = (url, init) => {
                if (url.endsWith("/native-session?scope=sharing")) {
                    return response({ code: sharingCode, expiresAt: new Date(Date.now() + 120_000).toISOString() });
                }
                if (url.endsWith("/redeem")) return response({ token: sharingToken, expiresAt: new Date(Date.now() + 120_000).toISOString() });
                const current = { ...summary, mode: published.mode, sharingRevision: published.revision, gifCount: published.gifs.length };
                if (url === base) return response({ ...list, teams: [current] });
                if (url.endsWith("/sharing")) {
                    if (init.method === "GET") {
                        verified++;
                        return response(published);
                    }
                    const body = JSON.parse(init.body);
                    assert.equal(body.mode, isFolder ? "manual" : "auto");
                    assert.equal(body.revision, published.revision);
                    if (body.revision > 0) {
                        const { record } = values.get(publicationKey)[0];
                        assert.equal(record.revision, body.revision);
                        assert.ok(record.pendingDigest, "poll must store proof before dispatch");
                    }
                    if (failWrite && outcome === "uncommitted across restart") return response({}, 503);
                    writes.push(body);
                    published = { mode: body.mode, revision: body.revision + 1, gifs: body.gifs };
                    if (failWrite) return response({}, 503);
                    return response(published);
                }
                if (url === `${base}/${teamId}`) return response({ ...current, ownerId: memberId,
                    members: [{ ...member, mode: published.mode, gifCount: published.gifs.length }]
                });
            };
            function clientWithClock(showSheet) {
                const wakes = [];
                const f = fixture(transport, showSheet, delay => new Promise(resolve => wakes.push({ delay, resolve })),
                    async sheet => {
                        const selected = choices.shift();
                        const index = sheet.options.findIndex(value => value.includes(selected));
                        assert.ok(index >= 0, "missing folder choice " + selected);
                        return index;
                    }, cloud, storage, {
                        enableNativeGifSharing: true, discord: {
                            async me() { return { id: account }; },
                            async favoriteGifs() { return rows; }
                        }
                    });
                return {
                    ...f,
                    countPolls: () => wakes.filter(wake => wake.delay === 60_000).length,
                    async poll() {
                        const index = wakes.findIndex(wake => wake.delay === 60_000);
                        assert.ok(index >= 0);
                        wakes.splice(index, 1)[0].resolve();
                        await f.flush();
                    }
                };
            }
            const first = clientWithClock(async sheet => {
                if (sheet.options[0] === "Partager pour cette session") {
                    assert.equal(sheet.options[1], "Partager et reprendre sur ce PC");
                    return 1;
                }
                return sheet.options.includes("Reprendre automatiquement") ? 1 : 3;
            });
            if (isFolder) {
                choices.push(folderName, "exemple-123", "Enregistrer");
                await first.run("midnightcord-dossier-creer", { nom: folderName });
                await first.run("midnightcord-dossier-modifier", {});
            }
            await first.run("midnightcord-teams-cloud", {});
            await first.flush();
            await first.press(name);
            if (isFolder) {
                choices.push(folderName);
                await first.press("Synchroniser un dossier GIF");
            } else await first.press("Partager automatiquement mes favoris");
            assert.equal(writes.length, 1);
            assert.equal(values.size, isFolder ? 3 : 2);
            assert.doesNotMatch(JSON.stringify([...values.values()]), /https:|mct[1-5]\.|mc1\./);
            first.unload();

            const resumed = clientWithClock(async () => assert.fail("consent must not open a sheet at restart"));
            for (const listener of sessions) listener(account);
            await resumed.flush();
            assert.deepEqual(resumed.pages, []);
            assert.equal(writes.length, 1);
            assert.equal(resumed.countPolls(), 1);
            await resumed.poll();
            assert.equal(writes.length, 1, "the stored digest skips an unchanged collection after restart");
            rows = [original, added];
            if (isFolder) {
                const renamed = "GIF du soir";
                await resumed.run("midnightcord-dossier-renommer", { nom: folderName, nouveau: renamed });
                choices.push(renamed, "exemple-123", "new-favorite", "Enregistrer");
                await resumed.run("midnightcord-dossier-modifier", {});
            }
            failWrite = recovering;
            failJournal = outcome === "journal not saved";
            await resumed.poll();
            if (failJournal) {
                assert.equal(writes.length, 1);
                assert.equal(values.get(publicationKey)[0].record.pendingDigest, undefined);
                assert.match(resumed.toasts.at(-1), /état de reprise/);
                resumed.unload();
                return;
            }
            if (recovering) {
                const pending = values.get(publicationKey)[0].record;
                assert.ok(pending.pendingDigest);
                assert.equal(pending.revision, 1);
                assert.equal(verified, 0);
                assert.equal(writes.length, outcome === "uncommitted across restart" ? 1 : 2);
                assert.doesNotMatch(JSON.stringify([...values.values()]), /https:|mct[1-5]\.|mc1\./);
                if (outcome === "competing write across restart") published = { ...published, gifs: [original] };
                failWrite = false;
                resumed.unload();

                const restarted = clientWithClock(async () => assert.fail("pending recovery must not reopen an approval"));
                for (const listener of sessions) listener(account);
                await restarted.flush();
                assert.equal(verified, 0);
                assert.equal(restarted.countPolls(), 1);
                await restarted.poll();
                assert.equal(verified, 1);
                assert.equal(writes.length, 2, "recovering a committed attempt does not issue it again");
                if (outcome === "competing write across restart") {
                    assert.equal(values.has(publicationKey), false);
                    assert.match(restarted.toasts.at(-1), /modifié ailleurs/);
                } else {
                    const settled = values.get(publicationKey)[0].record;
                    assert.equal(settled.folderId, pending.folderId);
                    assert.equal(settled.revision, 2);
                    assert.equal(settled.digest, pending.pendingDigest);
                    assert.equal(settled.pendingDigest, undefined);
                }
                restarted.unload();
                return;
            }
            assert.deepEqual(writes.at(-1).gifs.map(row => row.url), isFolder ? [added.url] : [original.url, added.url]);
            assert.equal(writes.length, 2);

            if (outcome === "revoke") {
                for (const listener of revocations) listener(account);
                rows = [];
                await resumed.poll();
                assert.equal(writes.length, 2);
            } else if (outcome === "stop button") {
                await resumed.open();
                await resumed.press(name);
                await resumed.press("Arrêter la publication automatique");
                rows = [];
                await resumed.poll();
                assert.equal(writes.length, 2);
            } else {
                published = { mode: "manual", revision: published.revision + 1, gifs: [original] };
            }
            resumed.unload();
            const stopped = clientWithClock(async () => assert.fail("unexpected sheet"));
            for (const listener of sessions) listener(account);
            await stopped.flush();
            assert.equal(stopped.countPolls(), 0);
            assert.equal(writes.length, 2);
            assert.equal(values.size, isFolder ? 2 : 1, "the Cloud association remains but the stale publication receipt is gone");
            stopped.unload();
        });
    }
});

test("publishes only the explicitly selected exported GIF folder with its preview metadata", async () => {
    const privateFolder = "https://media.tenor.com/other.gif";
    const picked = { url: gifUrl, src: gif.src, width: gif.width, height: gif.height, format: 1 };
    const file = {
        filename: "gif-collections.json",
        data: Buffer.from(JSON.stringify({
            collections: [
                { type: "Category", name: "Personnel", src: privateFolder, format: 1, gifs: [{ id: "desktop-0", url: privateFolder, src: privateFolder, width: 40, height: 50 }] },
                { type: "Category", name: "À partager", src: gif.src, format: 1, gifs: [{ ...picked, id: "desktop-1" }] }
            ]
        }))
    };
    const choices = [-1, 1, 0];
    const confirmations = [];
    const f = fixture((url, init) => {
        if (url.endsWith("/redeem")) return response({ token: sharingToken, expiresAt: new Date(Date.now() + 60_000).toISOString() });
        if (url.endsWith("/sharing")) {
            assert.equal(init.method, "PUT");
            const body = JSON.parse(init.body);
            assert.deepEqual(body, { mode: "manual", gifs: [picked], revision: 0, displayName });
            return response({ mode: "manual", gifs: body.gifs, revision: 1 });
        }
    }, async sheet => {
        confirmations.push(sheet.text);
        return 0;
    }, undefined, async sheet => {
        if (sheet.title === "Dossier à partager") {
            assert.deepEqual(sheet.options, ["1. Personnel · 1 GIF", "2. À partager · 1 GIF"]);
        } else {
            assert.deepEqual(sheet.options, ["1. " + name]);
        }
        return choices.shift();
    });
    await f.execute(sharingCode);
    await f.run("midnightcord-team-partager", { fichier: file });
    assert.equal(f.calls.length, 1);
    await f.run("midnightcord-team-partager", { fichier: file });
    assert.deepEqual(confirmations, ["La sélection du dossier « À partager » (1 GIF) remplacera votre collection partagée actuelle (2 GIF)."]);
    assert.equal(f.calls.filter(call => call.init.method === "PUT").length, 1);
    assert.ok(f.calls.every(call => !call.init.body?.includes(privateFolder)));
    assert.match(f.replies.at(-1), /1 GIF publié/);
});

test("stopping a share uses latest member revision and does not retry on a concurrent change", async () => {
    const f = fixture((url, init) => {
        if (url.endsWith("/redeem")) return response({ token: sharingToken, expiresAt: new Date(Date.now() + 60_000).toISOString() });
        if (url.endsWith("/sharing")) {
            assert.deepEqual(JSON.parse(init.body), { mode: "off", gifs: [], revision: 0, displayName });
            return response({ error: "version_conflict" }, 409);
        }
    }, async sheet => {
        assert.match(sheet.text, /actuellement seront retirés/);
        return 0;
    });
    await f.execute(sharingCode);
    await f.open();
    await f.press(name);
    await f.press("Désactiver mon partage");
    assert.deepEqual(f.calls.filter(call => call.url.endsWith("/sharing")).map(call => call.init.method), ["PUT"]);
    assert.match(f.toasts.at(-1), /a changé sur un autre appareil/);
});

test("cancelling or finding an already disabled share makes no mutation", async t => {
    for (const alreadyOff of [false, true]) await t.test(alreadyOff ? "already off" : "cancelled", async () => {
        let isOff = false;
        let confirmations = 0;
        const f = fixture(url => {
            if (url.endsWith("/redeem")) return response({ token: sharingToken, expiresAt: new Date(Date.now() + 60_000).toISOString() });
            if (isOff && url === `${base}/${teamId}`) return response({
                ...summary, mode: "off", gifCount: 0, sharingRevision: 1,
                ownerId: memberId, members: [{ ...member, mode: "off", gifCount: 0 }]
            });
        }, async () => {
            confirmations++;
            return -1;
        });
        await f.execute(sharingCode);
        await f.open();
        await f.press(name);
        isOff = alreadyOff;
        await f.press("Désactiver mon partage");
        assert.equal(confirmations, alreadyOff ? 0 : 1);
        assert.deepEqual(f.calls.filter(call => call.url.endsWith("/sharing")), []);
        if (alreadyOff) {
            assert.equal(f.toasts.at(-1), "Ce partage est déjà désactivé.");
            assert.ok(f.button("Tous les GIF · 0"));
        }
    });
});

test("disabling a share refreshes its current team after a real acknowledgement or exact off readback", async t => {
    for (const outcome of ["acknowledged", "response lost", "invalid acknowledgement"]) await t.test(outcome, async () => {
        let own = { mode: "manual", gifs: [gif], revision: 0 };
        const f = fixture((url, init) => {
            if (url.endsWith("/redeem")) return response({ token: sharingToken, expiresAt: new Date(Date.now() + 60_000).toISOString() });
            if (url === `${base}/${teamId}`) return response({
                ...summary, mode: own.mode, gifCount: own.gifs.length, sharingRevision: own.revision,
                ownerId: memberId, members: [{ ...member, mode: own.mode, gifCount: own.gifs.length }]
            });
            if (!url.endsWith("/sharing")) return;
            if (init.method === "GET") return response(own);
            assert.equal(init.method, "PUT");
            assert.deepEqual(JSON.parse(init.body), { mode: "off", gifs: [], revision: 0, displayName });
            own = { mode: "off", gifs: [], revision: 1 };
            if (outcome === "response lost") return response({}, 503);
            if (outcome === "invalid acknowledgement") return response({ ...own, revision: 0 });
            return response(own);
        }, async sheet => {
            assert.match(sheet.text, /actuellement seront retirés/u);
            return 0;
        });
        await f.execute(sharingCode);
        await f.open();
        await f.press(name);
        await f.press("Désactiver mon partage");
        const sharingRequests = f.calls.filter(call => call.url.endsWith("/sharing")).map(call => call.init.method);
        assert.deepEqual(sharingRequests, outcome === "acknowledged" ? ["PUT"] : ["PUT", "GET"]);
        assert.equal(f.toasts.at(-1), "Partage désactivé.");
        assert.ok(f.button("Tous les GIF · 0"));
        assert.ok(f.button(`${displayName} · 0`));
        assert.equal(f.pages.at(-1).spec.sections.flatMap(section => section.buttons ?? [])
            .some(button => button.label === "Désactiver mon partage"), false);
    });
});

test("an ambiguous disable never replays the write or accepts a different published revision", async t => {
    for (const [label, own] of [
        ["unchanged", { mode: "manual", gifs: [gif], revision: 0 }],
        ["still shared", { mode: "auto", gifs: [gif], revision: 1 }],
        ["newer off", { mode: "off", gifs: [], revision: 2 }],
        ["invalid off", { mode: "off", gifs: [gif], revision: 1 }]
    ]) await t.test(label, async () => {
        const f = fixture((url, init) => {
            if (url.endsWith("/redeem")) return response({ token: sharingToken, expiresAt: new Date(Date.now() + 60_000).toISOString() });
            if (url.endsWith("/sharing")) return init.method === "PUT" ? response({}, 503) : response(own);
        }, async () => 0);
        await f.execute(sharingCode);
        await f.open();
        await f.press(name);
        const page = f.pages.at(-1);
        await f.press("Désactiver mon partage");
        assert.equal(f.calls.filter(call => call.init.method === "PUT").length, 1);
        assert.equal(f.calls.filter(call => call.url.endsWith("/sharing") && call.init.method === "GET").length, 1);
        assert.match(f.toasts.at(-1), /Impossible de confirmer/u);
        assert.equal(f.pages.at(-1), page);
    });
});

test("a delayed unsharing readback cannot reopen or report a stale team view", async t => {
    for (const reason of ["account", "view closed", "unload"]) await t.test(reason, async () => {
        const requested = Promise.withResolvers();
        const readback = Promise.withResolvers();
        const f = fixture((url, init) => {
            if (url.endsWith("/redeem")) return response({ token: sharingToken, expiresAt: new Date(Date.now() + 60_000).toISOString() });
            if (url.endsWith("/sharing")) {
                if (init.method === "PUT") return response({}, 503);
                requested.resolve();
                return readback.promise;
            }
        }, async () => 0, undefined, undefined, undefined, undefined, { nativeCommands: true, nativePageClose: true, revocablePages: true });
        await f.execute(sharingCode);
        await f.open();
        await f.press(name);
        const page = f.pages.at(-1);
        const notices = f.toasts.length;
        const pages = f.pages.length;
        await f.press("Désactiver mon partage");
        await requested.promise;
        if (reason === "account") f.place.currentUserId = "223456789012345678";
        else if (reason === "view closed") page.dismiss();
        else f.unload();
        readback.resolve(response({ mode: "off", gifs: [], revision: 1 }));
        await f.flush();
        assert.equal(f.calls.filter(call => call.init.method === "PUT").length, 1);
        assert.equal(f.pages.length, pages);
        assert.equal(f.toasts.length, notices);
    });
});

test("owner management updates the right team and member only after confirmation", async () => {
    const toRemove = { ...member, id: "J".repeat(24), role: "member", displayName: "Jo" };
    const decisions = [1, 0, 0];
    let removed = false;
    let deleted = false;
    const f = fixture((url, init) => {
        if (url.endsWith("/redeem")) return response({ token: managementToken, expiresAt: new Date(Date.now() + 60_000).toISOString() });
        if (init.method === "DELETE") {
            if (url.endsWith("/members/" + toRemove.id)) removed = true;
            else if (url === base + "/" + teamId) deleted = true;
            else return assert.fail("Unexpected DELETE");
            return { status: 204, ok: true, text() { assert.fail("No JSON body for 204"); } };
        }
        if (url === base && deleted) return response({ ...list, teams: [] });
        if (url === base + "/" + teamId) {
            return response({ ...summary, ownerId: memberId, memberCount: removed ? 1 : 2, members: removed ? [member] : [member, toRemove] });
        }
    }, async sheet => {
        assert.ok(sheet.options.includes("Annuler"));
        return decisions.shift();
    }, undefined, async sheet => {
        assert.deepEqual(sheet.options, ["1. Jo"]);
        return 0;
    });
    await f.execute(managementCode);
    await f.open();
    await f.press(name);
    await f.press("Supprimer la team");
    assert.equal(f.calls.filter(call => call.init.method === "DELETE").length, 0);
    await f.press("Retirer un membre");
    assert.equal(removed, true);
    assert.match(f.toasts.at(-1), /Membre retiré/);
    assert.ok(!f.pages.at(-1).spec.sections.flatMap(section => section.buttons ?? []).some(action => action.label.includes("Jo")));
    await f.press("Supprimer la team");
    assert.equal(deleted, true);
    assert.equal(f.pages.at(-1).spec.title, "Teams GIF");
    assert.deepEqual(f.calls.filter(call => call.init.method === "DELETE").map(call => call.url), [
        base + "/" + teamId + "/members/" + toRemove.id, base + "/" + teamId
    ]);
});

test("ordinary members can leave with the management grant and see no owner controls", async () => {
    const viewer = { ...member, id: "J".repeat(24), role: "member", displayName: "Jo" };
    const f = fixture((url, init) => {
        if (url.endsWith("/redeem")) return response({ token: managementToken, expiresAt: new Date(Date.now() + 60_000).toISOString() });
        if (init.method === "DELETE") {
            assert.equal(url, base + "/" + teamId + "/membership");
            return { status: 204, ok: true };
        }
        if (url === base) return response({ ...list, viewerId: viewer.id, teams: [{ ...summary, role: "member", memberCount: 2 }] });
        if (url === base + "/" + teamId) return response({ ...summary, role: "member", memberCount: 2, ownerId: memberId, members: [member, viewer] });
    }, async () => 0);
    await f.execute(managementCode);
    await f.open();
    await f.press(name);
    const labels = f.pages.at(-1).spec.sections.flatMap(section => section.buttons ?? []).map(action => action.label);
    assert.ok(!labels.includes("Supprimer la team"));
    assert.ok(!labels.includes("Retirer un membre"));
    await f.press("Quitter la team");
    assert.match(f.toasts.at(-1), /quitté la team/);
    assert.equal(f.calls.filter(call => call.init.method === "DELETE").length, 1);
});

test("registers the local command and redeems the code without sending a chat reply or storing it", async () => {
    const f = fixture();
    assert.equal(f.command.name, "midnightcord-teams");
    assert.equal(f.command.options[0].name, "code");
    await f.open();
    assert.match(f.pages[0].spec.sections[0].text, /\/midnightcord-teams/);
    assert.deepEqual(f.calls, []);
    assert.equal(await f.execute(), undefined);
    assert.equal(f.pages[0].open, false);
    assert.deepEqual(f.calls, [{ url: `${base}/native-session/redeem`, init: {
        method: "POST", headers: { Accept: "application/json", "Content-Type": "application/json", "X-Midnightcord-Client": "gif-teams-v1" }, body: JSON.stringify({ code })
    } }]);
    assert.equal(f.replies.length, 1);
    assert.ok(!f.replies[0].includes(code) && !f.replies[0].includes(token));
    await f.open();
    assert.equal(f.calls[1].init.headers.Authorization, `Bearer ${token}`);
    assert.equal(f.pages.at(-1).spec.title, "Teams GIF");
});

test("browses teams, filters a member, pages the list and only copies on explicit interaction", async () => {
    const f = fixture();
    await f.execute();
    await f.open();
    await f.press(name);
    await f.press(`${displayName} · 2`);
    assert.equal(f.calls.at(-1).url, `${base}/${teamId}/gifs?offset=0&limit=12&member=${memberId}`);
    assert.deepEqual(f.copied, []);
    await f.press("Page suivante");
    assert.equal(f.calls.at(-1).url, `${base}/${teamId}/gifs?offset=1&limit=12&member=${memberId}`);
    assert.equal(f.pages.filter(page => page.open).length, 1);
    await f.press(`Exemple · ${displayName}`);
    assert.deepEqual(f.copied, [gifUrl]);
    assert.ok(f.calls.every(call => call.url.startsWith(base)));
});

function receivedSearchFixture(picker, confirm, offerFileDownload) {
    const sender = { ...member, id: "R".repeat(24), role: "member", displayName: "Roxas", gifCount: 1 };
    const moon = { ...gif, memberId: sender.id, displayName: sender.displayName,
        title: "Lune", url: "https://tenor.com/view/moon-rising" };
    const cream = { ...gif, title: "Crème" };
    const followup = { ...gif, title: "Suivant" };
    const f = fixture(path => {
        if (path === base + "/" + teamId) return response({ ...summary, memberCount: 2, ownerId: memberId, members: [member, sender] });
        if (!path.startsWith(base + "/" + teamId + "/gifs?")) return;
        const request = new URL(path);
        const picked = request.searchParams.get("member");
        const offset = Number(request.searchParams.get("offset"));
        if (picked) {
            assert.equal(picked, sender.id);
            return response({ items: [moon], total: 1, offset, nextOffset: null });
        }
        return offset === 0 ? response({ items: [cream, moon], total: 3, offset: 0, nextOffset: 2 })
            : response({ items: [followup], total: 3, offset: 2, nextOffset: null });
    }, confirm, undefined, picker, undefined, undefined, {
        nativeCommands: true, revocablePages: true, nativePageInput: true, nativePageClose: true, nativePageImages: true, offerFileDownload
    });
    const search = () => f.pages.at(-1).spec.sections.find(section => section.type === "input");
    const labels = () => f.pages.at(-1).spec.sections.flatMap(section => section.buttons?.map(button => button.label) ?? []);
    return {
        ...f, search, labels,
        async filter(text) { search().onSubmit(text); await f.flush(); },
        async team() { await f.execute(); await f.open(); await f.press(name); },
        async browse() { await this.team(); await f.press("Tous les GIF · 2"); }
    };
}

test("the received member can save a confirmed collection using the native file chooser", async t => {
    const saved = [];
    const confirmed = Promise.withResolvers();
    const f = receivedSearchFixture(undefined, async sheet => {
        assert.deepEqual(sheet.options, ["Choisir où enregistrer", "Annuler"]);
        return confirmed.promise;
    }, async file => { saved.push([file.filename, Buffer.from(file.data).toString("utf8")]); return "saved"; });
    t.after(f.unload);
    await f.team();
    await f.press("GIF reçus");
    await f.press("Roxas · 1");
    assert.ok(f.labels().includes("Copier les liens de cette collection"));
    await f.press("Enregistrer les liens de cette collection");
    assert.deepEqual(saved, []);
    confirmed.resolve(0);
    await f.flush();
    assert.deepEqual(saved, [["teams-gif.txt", "https://tenor.com/view/moon-rising"]]);
    assert.deepEqual(f.copied, []);
    assert.match(f.toasts.at(-1), /Lien GIF enregistré/u);

    const withoutSave = receivedSearchFixture(undefined, async () => 1);
    t.after(withoutSave.unload);
    await withoutSave.team();
    await withoutSave.press("GIF reçus");
    await withoutSave.press("Roxas · 1");
    assert.ok(withoutSave.labels().includes("Copier les liens de cette collection"));
    assert.ok(!withoutSave.labels().includes("Enregistrer les liens de cette collection"));
});

test("the received member can copy a local GIF folder without file access or Discord writes", async t => {
    const confirmed = Promise.withResolvers();
    const reviews = [];
    const f = receivedSearchFixture(undefined, sheet => { reviews.push(sheet); return confirmed.promise; });
    t.after(f.unload);
    await f.team();
    await f.press("GIF reçus");
    await f.press("Roxas · 1");
    const before = f.calls.length;
    await f.press("Copier pour Mes dossiers GIF");
    await f.press("Copier pour Mes dossiers GIF");
    assert.equal(reviews.length, 1);
    assert.match(reviews[0].text, /Importer des dossiers GIF/);
    assert.deepEqual(f.copied, []);
    confirmed.resolve(0);
    await f.flush();
    assert.ok(f.calls.slice(before).every(({ init }) => init.method === "GET"));
    assert.equal(f.copied.length, 1);
    assert.equal(JSON.parse(f.copied[0]).collections[0].gifs[0].url, "https://tenor.com/view/moon-rising");
    assert.match(f.toasts.at(-1), /JSON copié.*Mes dossiers GIF.*Importer des dossiers GIF/u);
});

test("cancellation, closing the page or switching account cancels a pending local folder copy", async t => {
    for (const reason of ["cancel", "dismiss", "switch"]) {
        const confirmed = Promise.withResolvers();
        const f = receivedSearchFixture(undefined, () => confirmed.promise);
        t.after(f.unload);
        await f.team();
        await f.press("GIF reçus");
        await f.press("Roxas · 1");
        await f.press("Copier pour Mes dossiers GIF");
        const requests = f.calls.length;
        if (reason === "dismiss") f.pages.at(-1).dismiss();
        if (reason === "switch") f.place.currentUserId = "999999999999999999";
        confirmed.resolve(reason === "cancel" ? 1 : 0);
        await f.flush();
        assert.equal(f.calls.length, requests, reason);
        assert.deepEqual(f.copied, [], reason);
        assert.deepEqual(f.toasts, [], reason);
    }
});

test("revoking a native collection view while the save review is open prevents file dispatch", async t => {
    const confirmed = Promise.withResolvers();
    const f = receivedSearchFixture(undefined, () => confirmed.promise, () => assert.fail("save dialog was dispatched"));
    t.after(f.unload);
    await f.team();
    await f.press("GIF reçus");
    await f.press("Roxas · 1");
    await f.press("Enregistrer les liens de cette collection");
    const requests = f.calls.length;
    f.pages.at(-1).dismiss();
    confirmed.resolve(0);
    await f.flush();
    assert.equal(f.calls.length, requests);
    assert.deepEqual(f.copied, []);
    assert.deepEqual(f.toasts, []);
});

function receivedFavoriteFixture({ writer = true, readFavorites, stores, openUrl } = {}) {
    const sender = { ...member, id: "R".repeat(24), role: "member", displayName: "Roxas", gifCount: 1 };
    const received = { ...gif, memberId: sender.id, displayName: sender.displayName, title: "Lune" };
    const calls = [];
    const ledger = new Map();
    const state = { access: true, member: true, reviewed: received, confirm: () => 0, writeResult: "added", foreground: account };
    const expiresAt = new Date(Date.now() + 120_000).toISOString();
    const f = fixture((url, init) => {
        if (url === base + "/native-session") return response({ code, expiresAt });
        if (url === `${base}/${teamId}`) {
            assert.equal(init.method, "GET");
            return response({ ...summary, memberCount: state.member ? 2 : 1,
                ownerId: memberId, members: state.member ? [member, sender] : [member] });
        }
        if (url === `${base}/${teamId}/gifs?offset=0&limit=12&member=${sender.id}`) {
            return response({ items: [received], total: 1, offset: 0, nextOffset: null });
        }
        if (url === `${base}/${teamId}/gifs?offset=0&limit=12`) {
            const own = { ...gif, memberId, displayName, title: "Mon partage" };
            const other = { ...received, url: "https://tenor.com/view/seconde-1234567", title: "Seconde" };
            return response({ items: [own, received, other], total: 3, offset: 0, nextOffset: null });
        }
        if (url === `${base}/${teamId}/gifs?offset=0&limit=1&member=${sender.id}`) {
            assert.equal(init.method, "GET");
            return response({ items: state.reviewed ? [state.reviewed] : [], total: state.reviewed ? 1 : 0, offset: 0, nextOffset: null });
        }
    }, async sheet => {
        if (sheet.title === "Ajouter ce GIF aux favoris Discord") {
            assert.match(sheet.text, /Lune · Roxas/u);
            assert.deepEqual(sheet.options, ["Ajouter aux favoris Discord", "Annuler"]);
            return state.confirm();
        }
        return 0;
    }, () => new Promise(() => {}), undefined, {
        get(id) {
            if (id === account && state.access) return { accountId: id, authorization: () => state.access ? "mc1." + "A".repeat(43) : null };
        },
        onSession() { return () => {}; }
    }, { get: key => ledger.get(key), set(key, value) { ledger.set(key, structuredClone(value)); } }, {
        nativeCommands: true, revocablePages: true, nativePageClose: true, nativePageImages: true, enableNativeGifSharing: true,
        stores, openUrl,
        ...(readFavorites && { discord: { foregroundUser: () => state.foreground, favoriteGifsForAccount: readFavorites } }),
        ...(writer && { gifFavorites: {
            async addForForeground(owner, item) {
                calls.push([owner, item]);
                return state.writeResult;
            }
        } })
    });
    return {
        ...f, writes: calls, state, sender, received, ledger,
        async preview(listOnly = false) {
            await f.run("midnightcord-teams-cloud", {});
            await f.flush();
            await f.press(name);
            await f.press("GIF reçus");
            await f.press("Roxas · 1");
            if (!listOnly) await f.press("Lune · Roxas");
        }
    };
}

test("a received preview can navigate to a matching Discord message only on click, never claims an import", async t => {
    const reads = [], opened = [];
    const id = "550000000000000000";
    const f = receivedFavoriteFixture({
        writer: false, readFavorites: async () => [],
        openUrl: url => opened.push(url),
        stores: { async sql(query, ...args) { reads.push(args.at(-1)); return [{ message: id }]; } }
    });
    t.after(f.unload);
    f.place.guildId = null;
    await f.preview();
    assert.deepEqual(reads, []);
    const button = f.button("Retrouver ce GIF dans le salon");
    await button.onPress();
    await f.flush();
    assert.deepEqual(reads, [gifUrl, gifUrl]);
    assert.deepEqual(opened, ["discord://-/channels/@me/" + channel + "/" + id]);
    assert.match(f.toasts.at(-1), /étoile Discord/);
    await button.onPress();
    await f.flush();
    assert.equal(opened.length, 1);
    assert.deepEqual(f.writes, []);
    assert.equal(f.ledger.size, 0);
});

test("a missing shared GIF leaves the preview open without navigation or changes to Discord", async t => {
    const f = receivedFavoriteFixture({
        writer: false, readFavorites: async () => [], openUrl: assert.fail,
        stores: { async sql() { return [{ message: null }]; } }
    });
    t.after(f.unload);
    f.place.guildId = null;
    await f.preview();
    await f.press("Retrouver ce GIF dans le salon");
    assert.match(f.toasts.at(-1), /100 derniers messages/);
    assert.ok(f.pages.at(-1).open);
    assert.deepEqual(f.writes, []);
});


test("a live team import verifies the native favorites on opening each collection, even after a local removal", async t => {
    let rows = [gif];
    const reads = [];
    const f = receivedFavoriteFixture({ readFavorites: async id => { reads.push(id); return rows; } });
    t.after(f.unload);
    await f.run("midnightcord-teams-cloud", {});
    await f.flush();
    await f.press(name);
    await f.press("GIF reçus");
    assert.deepEqual(reads, []);
    await f.press("Ajouter automatiquement aux favoris Discord");
    await f.flush();
    const writes = f.writes.length;
    const before = reads.length;
    await f.press("Roxas · 1");
    assert.equal(reads.length, before + 1);
    assert.equal(reads.at(-1), account);
    assert.ok(f.button("Lune · Roxas · ★ Favori Discord"));
    await f.press("Retour");
    rows = [];
    await f.press("Roxas · 1");
    assert.ok(f.button("Lune · Roxas"));
    assert.ok(f.pages.at(-1).spec.sections.some(section => section.text?.endsWith("0/1")));
    assert.equal(f.writes.length, writes);
    await f.press("Retour");
    await f.press("Arrêter l’ajout automatique aux favoris Discord");
    const stopped = reads.length;
    await f.press("Roxas · 1");
    assert.equal(reads.length, stopped);
    assert.ok(f.button("Comparer à mes favoris Discord"));
});

test("an automatic write alone never paints stars when the native favorites reader fails", async t => {
    let failed = false;
    const f = receivedFavoriteFixture({ readFavorites: async () => {
        if (failed) throw new Error("picker unavailable");
        return [];
    } });
    t.after(f.unload);
    await f.run("midnightcord-teams-cloud", {});
    await f.flush();
    await f.press(name);
    await f.press("GIF reçus");
    await f.press("Ajouter automatiquement aux favoris Discord");
    await f.flush();
    assert.ok(f.writes.some(([owner, item]) => owner === account && item.url === gif.url));
    failed = true;
    await f.press("Roxas · 1");
    assert.ok(f.button("Lune · Roxas"));
    assert.ok(f.button("Comparer à mes favoris Discord"));
});

test("a read-only SDK compares a received collection against exact native favorites without sending them", async () => {
    const reads = [];
    let rows = [gif, { ...gif, url: gif.url + "-elsewhere" }];
    const f = receivedFavoriteFixture({ writer: false, readFavorites: async id => { reads.push(id); return rows; } });
    const receipts = "midnightcord.gifTeams.nativeImports.v1." + account;
    const digest = url => createHash("sha256").update(url, "ascii").digest("base64url");
    const pending = [gif, rows[1]].map(row => [digest(row.url), "reserved"]);
    f.ledger.set(receipts, { version: 1, entries: pending });
    await f.preview(true);
    assert.deepEqual(reads, []);
    const before = f.calls.length;
    await f.press("Comparer à mes favoris Discord");
    assert.deepEqual(reads, [account]);
    assert.ok(f.button("Lune · Roxas · ★ Favori Discord"));
    assert.deepEqual(f.ledger.get(receipts).entries, [[digest(gif.url), "added"], pending[1]]);
    assert.ok(f.pages.at(-1).spec.sections.some(section => section.text?.endsWith("1/1")));
    rows = rows.slice(1);
    await f.press("Actualiser mes favoris Discord");
    assert.ok(f.button("Lune · Roxas"));
    assert.ok(f.pages.at(-1).spec.sections.some(section => section.text?.endsWith("0/1")));
    assert.deepEqual(reads, [account, account]);
    assert.equal(f.calls.length, before);
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.copied, []);
});

test("the full team view only compares other members and can isolate missing native favorites locally", async () => {
    let rows = [gif];
    const f = receivedFavoriteFixture({ writer: false, readFavorites: async () => rows });
    await f.run("midnightcord-teams-cloud", {});
    await f.flush();
    await f.press(name);
    await f.press("Tous les GIF · 2");
    const before = f.calls.length;
    await f.press("Comparer à mes favoris Discord");
    assert.ok(f.button("Mon partage · Léon"), "the account's own entry is not a received GIF even if the URL matches");
    assert.ok(f.button("Lune · Roxas · ★ Favori Discord"));
    assert.ok(f.pages.at(-1).spec.sections.some(section => section.text?.endsWith("1/2")));
    await f.press("Voir les GIF reçus hors de mes favoris");
    const visible = () => f.pages.at(-1).spec.sections.flatMap(section => section.buttons ?? []).map(button => button.label);
    assert.ok(visible().includes("Seconde · Roxas"));
    assert.ok(!visible().some(label => /Lune|Mon partage/u.test(label)));
    rows = [];
    await f.press("Actualiser mes favoris Discord");
    assert.ok(f.button("Lune · Roxas"));
    assert.ok(!visible().some(label => label.includes("Mon partage")));
    await f.press("Réafficher tous les GIF");
    assert.ok(f.button("Mon partage · Léon"));
    assert.equal(f.calls.length, before);
    assert.deepEqual(f.writes, []);
});

test("a delayed favorites comparison cannot repopulate another account or a dismissed list", async t => {
    for (const reason of ["closed", "changed", "revoked"]) await t.test(reason, async () => {
        const pending = Promise.withResolvers();
        const f = receivedFavoriteFixture({ writer: false, readFavorites: () => pending.promise });
        await f.preview(true);
        const before = f.pages.length;
        await f.press("Comparer à mes favoris Discord");
        if (reason === "closed") f.pages.at(-1).dismiss();
        if (reason === "changed") f.state.foreground = "223456789012345678";
        if (reason === "revoked") f.state.access = false;
        pending.resolve([gif]);
        await f.flush();
        assert.equal(f.pages.length, before);
        assert.deepEqual(f.writes, []);
    });
});

test("returning after a confirmed manual add refreshes only exact native matches without another write", async t => {
    for (const present of [true, false]) {
        const reads = [];
        const f = receivedFavoriteFixture({ readFavorites: async id => { reads.push(id); return present ? [gif] : []; } });
        t.after(f.unload);
        await f.preview();
        assert.deepEqual(reads, []);
        await f.press("Ajouter aux favoris Discord");
        await f.press("Revenir aux GIF");
        assert.deepEqual(reads, [account]);
        assert.equal(f.writes.length, 1);
        assert.ok(f.button(present ? "Lune · Roxas · ★ Favori Discord" : "Lune · Roxas"));
    }
});

test("adds exactly one rechecked received GIF to the native favorites with a foreground writer and no automatic imports", async t => {
    const f = receivedFavoriteFixture();
    t.after(f.unload);
    await f.preview();
    const start = f.calls.length;
    await f.press("Ajouter aux favoris Discord");
    assert.deepEqual(f.calls.slice(start).map(({ url }) => url), [
        `${base}/${teamId}`, `${base}/${teamId}/gifs?offset=0&limit=1&member=${f.sender.id}`
    ]);
    const { url, src, width, height, format } = f.received;
    assert.deepEqual(f.writes, [[account, { url, src, width, height, format }]]);
    assert.match(f.toasts.at(-1), /GIF ajouté aux favoris Discord/u);
    assert.equal(f.ledger.get("midnightcord.gifTeams.nativeImports.v1." + account).entries[0][1], "added");
    f.state.writeResult = "already-present";
    await f.press("Ajouter aux favoris Discord");
    assert.equal(f.ledger.get("midnightcord.gifTeams.nativeImports.v1." + account).entries[0][1], "added");
    assert.match(f.toasts.at(-1), /déjà dans vos favoris/u);
    assert.deepEqual(f.copied, []);
});

test("requires a fresh confirmation, the exact received GIF and the same membership and native capability", async t => {
    const f = receivedFavoriteFixture();
    t.after(f.unload);
    await f.preview();
    const start = f.calls.length;
    f.state.confirm = () => 1;
    await f.press("Ajouter aux favoris Discord");
    assert.equal(f.calls.length, start);

    f.state.confirm = () => 0;
    f.state.member = false;
    await f.press("Ajouter aux favoris Discord");
    assert.equal(f.calls.length, start + 1);
    assert.match(f.toasts.at(-1), /partage a changé/u);

    f.state.member = true;
    f.state.reviewed = { ...f.received, src: "https://media.tenor.com/autre.gif" };
    await f.press("Ajouter aux favoris Discord");
    assert.equal(f.calls.length, start + 3);
    assert.match(f.toasts.at(-1), /partage a changé/u);

    const confirmation = Promise.withResolvers();
    f.state.reviewed = f.received;
    f.state.confirm = () => confirmation.promise;
    await f.press("Ajouter aux favoris Discord");
    f.pages.at(-1).dismiss();
    confirmation.resolve(0);
    await f.flush();
    assert.equal(f.calls.length, start + 3);
    assert.deepEqual(f.writes, []);
    assert.equal(f.ledger.size, 0);

    const switched = receivedFavoriteFixture();
    t.after(switched.unload);
    await switched.preview();
    const show = Promise.withResolvers();
    switched.state.confirm = () => show.promise;
    await switched.press("Ajouter aux favoris Discord");
    const beforeSwitch = switched.calls.length;
    switched.place.currentUserId = "223456789012345678";
    show.resolve(0);
    await switched.flush();
    assert.equal(switched.calls.length, beforeSwitch);
    assert.deepEqual(switched.writes, []);
    assert.equal(switched.ledger.size, 0);

    const readOnly = receivedFavoriteFixture({ writer: false });
    t.after(readOnly.unload);
    await readOnly.preview();
    assert.ok(!readOnly.pages.at(-1).spec.sections.some(section => section.buttons?.some(item => item.label === "Ajouter aux favoris Discord")));
});

test("searches the loaded GIF page by title, member and original URL without loading any other data", async () => {
    const f = receivedSearchFixture();
    await f.browse();
    const start = f.calls.length;
    assert.equal(f.search().label, "Rechercher dans cette page");
    await f.filter("creme");
    assert.ok(f.labels().includes(`Crème · ${displayName}`));
    assert.ok(!f.labels().includes("Lune · Roxas"));
    await f.filter("roxas");
    assert.ok(f.labels().includes("Lune · Roxas"));
    await f.filter("moon-rising");
    assert.ok(f.labels().includes("Lune · Roxas"));
    assert.equal(f.calls.length, start, "text filtering never sends another request");
    await f.press("Lune · Roxas");
    await f.press("Revenir aux GIF");
    assert.equal(f.search().initial, "moon-rising");
    assert.equal(f.calls.length, start + 1, "returning from preview rechecks the original page");
    await f.filter("absent");
    assert.ok(f.pages.at(-1).spec.sections.some(section => section.text === "Aucun GIF ne correspond à cette recherche sur cette page."));
    const invalid = f.search();
    invalid.onSubmit("deux\nlignes");
    invalid.onSubmit("a".repeat(129));
    await f.flush();
    assert.equal(f.search().initial, "absent");
    assert.equal(f.toasts.length, 2);
    await f.filter("");
    assert.ok(f.labels().includes("Lune · Roxas"));
    await f.filter("absent");
    await f.press("Page suivante");
    assert.equal(f.search().initial, "");
    assert.equal(f.calls.at(-1).url, `${base}/${teamId}/gifs?offset=2&limit=12`);
    assert.ok(f.labels().includes(`Suivant · ${displayName}`));
    await f.press("Page précédente");
    assert.equal(f.calls.at(-1).url, `${base}/${teamId}/gifs?offset=0&limit=12`);
    f.unload();
});

test("switches the author within the shared GIF list and resets the page and search", async () => {
    const selected = [2, 0];
    const f = receivedSearchFixture(async sheet => {
        assert.equal(sheet.title, "Membre de la team");
        assert.deepEqual(sheet.options, ["Tous les membres", "Léon · 2 GIF", "Roxas · 1 GIF"]);
        return selected.shift();
    });
    await f.browse();
    await f.filter("creme");
    await f.press("Filtrer par membre");
    assert.equal(f.calls.at(-1).url, `${base}/${teamId}/gifs?offset=0&limit=12&member=${"R".repeat(24)}`);
    assert.equal(f.search().initial, "");
    assert.equal(f.pages.at(-1).spec.title, "Roxas");
    assert.ok(f.labels().includes("Lune · Roxas"));
    await f.press("Filtrer par membre");
    assert.equal(f.pages.at(-1).spec.title, name);
    assert.equal(f.calls.at(-1).url, `${base}/${teamId}/gifs?offset=0&limit=12`);
    f.unload();
});

test("drops a pending member choice and stale text input after dismissal, navigation or an account switch", async t => {
    for (const [label, invalidate] of [
        ["dismissal", async f => f.pages.at(-1).dismiss()],
        ["new page", f => f.press("Page suivante")],
        ["foreground before account notification", async f => { f.place.currentUserId = "234567890123456789"; }],
        ["account", async f => f.switchAccount("234567890123456789")]
    ]) await t.test(label, async () => {
        const selection = Promise.withResolvers();
        const f = receivedSearchFixture(() => selection.promise);
        await f.browse();
        const staleSearch = f.search();
        await f.press("Filtrer par membre");
        await invalidate(f);
        const reads = f.calls.length;
        const pages = f.pages.length;
        staleSearch.onSubmit("roxas");
        selection.resolve(2);
        await f.flush();
        assert.equal(f.calls.length, reads);
        assert.equal(f.pages.length, pages);
        f.unload();
    });
});

test("keeps the received-member export scoped while filtering the loaded collection", async () => {
    const f = receivedSearchFixture(undefined, async () => 0);
    await f.team();
    await f.press("GIF reçus");
    await f.press("Roxas · 1");
    assert.ok(!f.labels().includes("Filtrer par membre"));
    await f.filter("introuvable");
    assert.ok(!f.labels().includes("Lune · Roxas"));
    assert.ok(!f.labels().includes("Filtrer par membre"));
    assert.equal(f.calls.at(-1).url, `${base}/${teamId}/gifs?offset=0&limit=12&member=${"R".repeat(24)}`);
    await f.press("Copier les liens de cette collection");
    assert.deepEqual(f.copied, ["https://tenor.com/view/moon-rising"]);
    assert.ok(f.calls.filter(call => call.url.includes("/gifs?")).every(call => call.url.endsWith("&member=" + "R".repeat(24))));
    f.unload();
});

test("lets the user copy the shared page or direct media address without loading either resource", async () => {
    const choices = [0, 1, -1];
    const src = `${gif.src}?quality=medium`;
    const f = fixture(path => path.includes("/gifs?") ? response({ items: [{ ...gif, src }], total: 1, offset: 0, nextOffset: null }) : undefined, async sheet => {
        assert.deepEqual(sheet.options, ["Copier le lien d’origine", "Copier le lien du média"]);
        return choices.shift();
    });
    await f.execute();
    await f.open();
    await f.press(name);
    await f.press("Tous les GIF · 2");
    const requests = f.calls.length;
    await f.press(`Exemple · ${displayName}`);
    await f.press(`Exemple · ${displayName}`);
    await f.press(`Exemple · ${displayName}`);
    assert.deepEqual(f.copied, [gifUrl, src]);
    assert.equal(f.calls.length, requests);
});

test("copies the original directly when the media URL is absent, indirect, or identical", async () => {
    const mediaCases = ["", "https://media.tenor.com/examples", "https://media.tenor.com/exemple.gif"];
    for (const src of mediaCases) {
        const url = src.endsWith(".gif") ? src : gifUrl;
        const f = fixture(path => path.includes("/gifs?") ? response({ items: [{ ...gif, url, src }], total: 1, offset: 0, nextOffset: null }) : undefined,
            async () => assert.fail("no media choice should be offered"));
        await f.execute();
        await f.open();
        await f.press(name);
        await f.press("Tous les GIF · 2");
        await f.press(`Exemple · ${displayName}`);
        assert.deepEqual(f.copied, [url]);
    }
});

test("ignores a pending media choice after the Discord account changes", async () => {
    let select;
    const f = fixture(undefined, () => new Promise(resolve => { select = resolve; }));
    await f.execute();
    await f.open();
    await f.press(name);
    await f.press("Tous les GIF · 2");
    await f.press(`Exemple · ${displayName}`);
    f.switchAccount("another-host-account");
    select(1);
    await f.flush();
    assert.deepEqual(f.copied, []);
    assert.ok(f.pages.every(page => !page.open));
});

test("rejects malformed pairing codes and a normal mc1 bearer from the redeem route", async () => {
    const f = fixture(() => response({ token: `mc1.${"B".repeat(43)}`, expiresAt: new Date(Date.now() + 60_000).toISOString() }));
    assert.equal(await f.execute("invalid"), undefined);
    assert.deepEqual(f.calls, []);
    assert.equal(await f.execute(), undefined);
    assert.equal(f.calls.length, 1);
    await f.open();
    assert.equal(f.calls.length, 1);
    assert.match(f.pages.at(-1).spec.sections[0].text, /commande locale/);
});

test("an account switch discards a late pairing response and never displays the previous data", async () => {
    let finish;
    const f = fixture(() => new Promise(resolve => { finish = resolve; }));
    const pairing = f.execute();
    f.switchAccount("per-account-state-held-by-host");
    finish(response({ token, expiresAt: new Date(Date.now() + 60_000).toISOString() }));
    assert.equal(await pairing, undefined);
    assert.deepEqual(f.replies, []);
    await f.open();
    assert.equal(f.calls.length, 1);
    assert.match(f.pages.at(-1).spec.sections[0].text, /commande locale/);
});

test("the stock page fallback closes visible pages and disables stale UI actions on unload", async () => {
    const f = fixture();
    await f.execute();
    await f.open();
    await f.press(name);
    await f.press("Tous les GIF · 2");
    const copy = f.button(`Exemple · ${displayName}`);
    assert.ok(f.pages.every(page => !page.revocable));
    f.unload();
    copy.onPress();
    await f.open();
    assert.ok(f.pages.every(page => !page.open));
    assert.deepEqual(f.copied, []);
    assert.equal(f.calls.length, 4);
});

test("revokes suspended Teams pages on account change, expiry before the timer, or unload", async t => {
    let clock = Date.now();
    t.mock.method(Date, "now", () => clock);
    for (const reason of ["account", "expiry", "unload"]) {
        const f = fixture(undefined, undefined, undefined, undefined, undefined, undefined, { revocablePages: true });
        await f.execute();
        await f.open();
        const page = f.pages.at(-1), stale = f.button(name);
        assert.equal(page.revocable, true);
        page.suspended = true;
        const requests = f.calls.length;
        if (reason === "account") f.switchAccount("223456789012345678");
        if (reason === "unload") f.unload();
        if (reason === "expiry") {
            clock += 60_000;
            stale.onPress();
        }
        assert.equal(page.revoked, true, reason);
        page.suspended = false;
        assert.equal(page.open, false, reason);
        stale.onPress();
        await f.flush();
        assert.equal(f.calls.length, requests, reason);
        assert.deepEqual(f.copied, []);
        f.unload();
    }
});

test("a natural Cloud session end revokes suspended Teams data and pending imports but preserves remembered consent", async t => {
    const now = Date.now();
    t.mock.method(Date, "now", () => now);
    const latePage = Promise.withResolvers();
    const sessions = new Set(), endings = new Set(), records = new Map(), writes = [];
    const peer = { ...member, id: "Z".repeat(24), role: "member", displayName: "Une amie" };
    const team = { ...summary, memberCount: 2, ownerId: memberId, members: [member, peer] };
    const resumedToken = "mct1." + "K".repeat(43);
    const expiresAt = new Date(now + 120_000).toISOString();
    let active = true;
    let issued = 0;
    const cloud = {
        get(id) {
            if (id !== account || !active) return;
            return { accountId: id, persistent: true,
                authorization: () => active ? "mc1." + "J".repeat(42) + "A" : null,
                signConsent: scope => scope === "read" ? "A".repeat(43) : null };
        },
        onSession(listener) { sessions.add(listener); return () => sessions.delete(listener); },
        onSessionEnd(listener) { endings.add(listener); return () => endings.delete(listener); }
    };
    const f = fixture(url => {
        if (url === base + "/native-session") return response({ code, expiresAt });
        if (url === base + "/native-session/redeem") return response({ token: ++issued === 1 ? token : resumedToken, expiresAt });
        if (url === base + "/" + teamId) return response(team);
        if (url.startsWith(base + "/" + teamId + "/gifs?")) return latePage.promise;
    }, async sheet => sheet.options.includes("Reprendre automatiquement") ? 1 : 0,
    () => new Promise(() => {}), undefined, cloud, {
        get: key => records.get(key),
        set(key, value) { records.set(key, value); },
        delete(key) { records.delete(key); }
    }, {
        revocablePages: true, nativeCommands: true, enableNativeGifSharing: true,
        gifFavorites: { async addForForeground(owner, item) { assert.equal(owner, account); writes.push(item.url); return "added"; } }
    });
    t.after(f.unload);

    await f.run("midnightcord-teams-cloud", {});
    await f.flush();
    await f.press(name);
    await f.press("GIF reçus");
    await f.press("Ajouter automatiquement aux favoris Discord");
    assert.ok(f.calls.some(call => call.url.includes("/gifs?")));
    const shown = f.pages.at(-1), stale = f.button("Revenir à la team");
    const remembered = structuredClone(records);
    assert.ok(remembered.size > 0);
    shown.suspended = true;
    endings.forEach(end => end("223456789012345678"));
    assert.equal(shown.revoked, false);

    active = false;
    const pending = f.calls.length;
    endings.forEach(end => end(account));
    assert.equal(shown.revoked, true);
    assert.equal(shown.open, false);
    assert.deepEqual(records, remembered);
    latePage.resolve(response({ items: [{ ...gif, memberId: peer.id }], total: 1, offset: 0, nextOffset: null }));
    stale.onPress();
    await f.flush();
    assert.deepEqual(writes, []);
    assert.equal(f.calls.length, pending);

    active = true;
    sessions.forEach(start => start(account));
    await f.flush();
    assert.equal(issued, 2);
    await f.open();
    f.button(name);
    assert.equal(f.calls.at(-1).init.headers.Authorization, "Bearer " + resumedToken);
    assert.deepEqual(records, remembered);
    f.unload();
    assert.equal(endings.size, 0);
    assert.equal(sessions.size, 0);
});

test("a Cloud session end preserves a manual association and closes a temporary Cloud association without storage", async () => {
    let endCloud;
    let cloudReads = 0;
    const f = fixture(url => {
        if (url === base + "/native-session") return response({ code, expiresAt: new Date(Date.now() + 60_000).toISOString() });
    }, async () => 0, undefined, undefined, {
        get(id) {
            cloudReads++;
            return { accountId: id, authorization: () => "mc1." + "A".repeat(43), persistent: false, signConsent: () => null };
        },
        onSession() { return () => {}; },
        onSessionEnd(listener) { endCloud = listener; return () => { endCloud = undefined; }; }
    }, undefined, { revocablePages: true });
    await f.execute();
    await f.open();
    const paired = f.pages.at(-1);
    endCloud(account);
    assert.equal(paired.revoked, false);
    assert.equal(paired.open, true);
    await f.press(name);
    assert.equal(f.pages.at(-1).spec.title, name);
    assert.equal(cloudReads, 0);

    await f.run("midnightcord-teams-cloud", {});
    await f.flush();
    assert.match(f.replies.at(-1), /Teams GIF associé à partir de Midnightcord Cloud/);
    assert.equal(cloudReads, 1);
    const temporary = f.pages.at(-1);
    assert.equal(temporary.open, true);
    temporary.suspended = true;
    endCloud(account);
    assert.equal(temporary.revoked, true);
    assert.equal(temporary.open, false);
    f.unload();
    assert.equal(endCloud, undefined);
});

test("revokes a native page that was superseded before its handle returned", async () => {
    let duringOpen;
    const f = fixture(undefined, undefined, undefined, undefined, undefined, undefined, {
        revocablePages: true,
        afterNativeOpen(page) {
            if (page.spec.title !== name) return;
            duringOpen = page;
            page.suspended = true;
            f.switchAccount("223456789012345678");
        }
    });
    await f.execute();
    await f.open();
    const teamList = f.pages.at(-1);
    await f.press(name);
    assert.equal(teamList.revoked, true);
    assert.equal(duringOpen.revoked, true);
    assert.equal(duringOpen.open, false);

    const requestsAfterSwitch = f.calls.length;
    duringOpen.spec.sections.flatMap(section => section.buttons ?? []).forEach(button => button.onPress());
    await f.flush();
    assert.equal(f.calls.length, requestsAfterSwitch);
    await f.open();
    assert.match(f.pages.at(-1).spec.sections[0].text, /commande locale/);
    f.unload();
});

test("temporary API failures use redacted notifications and leave the last page usable", async () => {
    let failed = false;
    const f = fixture(url => {
        if (url === `${base}/${teamId}` && !failed) {
            failed = true;
            throw Error(`upstream-private ${token}`);
        }
    });
    await f.execute();
    await f.open();
    await f.press(name);
    assert.equal(f.toasts.length, 1);
    assert.ok(!f.toasts[0].includes(token) && !f.toasts[0].includes("upstream-private"));
    await f.press(name);
    assert.equal(f.pages.at(-1).spec.title, name);
});

test("refreshing the Teams list and selected team uses one read each and keeps the selected team", async t => {
    let listing = list;
    let details = { ...summary, ownerId: memberId, members: [member] };
    const f = fixture((url, init) => {
        if (url !== base && url !== `${base}/${teamId}`) return;
        assert.equal(init.method, "GET");
        assert.equal(init.headers.Authorization, "Bearer " + token);
        return response(url === base ? listing : details);
    }, undefined, undefined, undefined, undefined, undefined, { nativeCommands: true, revocablePages: true, nativePageClose: true });
    t.after(f.unload);
    await f.execute();
    await f.open();
    const start = f.calls.length;
    const listRefresh = f.button("Actualiser mes teams");
    listing = { ...list, teams: [{ ...summary, name: "Actualisée" }] };
    listRefresh.onPress();
    listRefresh.onPress();
    await f.flush();
    assert.deepEqual(f.calls.slice(start).map(({ url }) => url), [base]);
    f.button("Actualisée");
    await f.press("Actualisée");
    const teamRefresh = f.button("Actualiser cette team");
    const peer = { ...member, id: "H".repeat(24), role: "member", displayName: "Autre membre" };
    details = { ...details, name: "Actualisée", gifCount: 3, memberCount: 2, members: [member, peer] };
    const readCount = f.calls.length;
    teamRefresh.onPress();
    teamRefresh.onPress();
    await f.flush();
    assert.deepEqual(f.calls.slice(readCount).map(({ url }) => url), [`${base}/${teamId}`]);
    assert.equal(f.pages.at(-1).spec.title, "Actualisée");
    f.button("Tous les GIF · 3");
    f.button("Autre membre · 2");
});

test("initial and refreshed read failures can be retried without pairing again or retrying a mutation", async t => {
    const readErrors = [503, 429];
    let teamReadError;
    const f = fixture((url, init) => {
        if (url === base) {
            assert.equal(init.method, "GET");
            const error = readErrors.shift();
            return error ? response({ error: "private fixture metadata" }, error) : response(list);
        }
        if (url === `${base}/${teamId}` && teamReadError) return response({}, teamReadError);
    });
    t.after(f.unload);
    await f.execute();
    await f.open();
    assert.match(f.pages.at(-1).spec.sections[0].text, /momentanément indisponible/u);
    await f.press("Réessayer");
    assert.match(f.pages.at(-1).spec.sections[0].text, /Patientez avant de réessayer/u);
    assert.doesNotMatch(JSON.stringify(f.pages), /private fixture metadata/u);
    await f.press("Réessayer");
    f.button(name);
    await f.press(name);
    teamReadError = 503;
    await f.press("Actualiser cette team");
    assert.match(f.pages.at(-1).spec.sections[0].text, /momentanément indisponible/u);
    teamReadError = undefined;
    await f.press("Réessayer");
    assert.equal(f.calls.at(-1).url, `${base}/${teamId}`);
    assert.equal(f.pages.at(-1).spec.title, name);
    teamReadError = 404;
    await f.press("Actualiser cette team");
    assert.match(f.pages.at(-1).spec.sections[0].text, /plus accessible/u);
    assert.ok(!f.pages.at(-1).spec.sections.some(section => section.buttons?.some(item => item.label === "GIF reçus" || item.label === "Réessayer")));
    await f.press("Mes teams");
    assert.ok(f.calls.slice(1).every(({ init }) => init.method === "GET"));
    assert.equal(f.calls.filter(({ url }) => url.endsWith("/redeem")).length, 1);
});

test("refresh drops delayed team data on cancellation, page dismissal or a changed foreground account", async t => {
    for (const reason of ["cancel", "dismiss", "foreground", "account change"]) await t.test(reason, async child => {
        const delayed = Promise.withResolvers();
        let isRefreshing = false;
        const f = fixture(url => {
            if (url === base && isRefreshing) return delayed.promise;
        }, undefined, undefined, undefined, undefined, undefined, { nativeCommands: true, revocablePages: true, nativePageClose: true });
        child.after(f.unload);
        await f.execute();
        await f.open();
        isRefreshing = true;
        const refresh = f.button("Actualiser mes teams");
        await f.press("Actualiser mes teams");
        const busy = f.pages.at(-1);
        assert.match(busy.spec.sections[0].text, /Actualisation/u);
        if (reason === "cancel") await f.press("Annuler l’actualisation");
        if (reason === "dismiss") busy.dismiss();
        if (reason === "foreground") f.place.currentUserId = "223456789012345678";
        if (reason === "account change") f.switchAccount("223456789012345678");
        const count = f.calls.length;
        delayed.resolve(response({ ...list, teams: [{ ...summary, name: "Données devenues obsolètes" }] }));
        await f.flush();
        refresh.onPress();
        assert.equal(f.calls.length, count);
        assert.equal(busy.open, false);
        assert.doesNotMatch(JSON.stringify(f.pages), /Données devenues obsolètes/u);
    });
});

test("closes private pages as soon as the active session expires", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-11T12:00:00Z") });
    const waits = [];
    const f = fixture(undefined, undefined, milliseconds => new Promise(resolve => { waits.push({ milliseconds, resolve }); }));
    await f.execute();
    assert.equal(waits[0].milliseconds, 60_000);
    await f.open();
    const privatePage = f.pages.at(-1);
    const oldButton = f.button(name);
    assert.equal(privatePage.open, true);

    t.mock.timers.tick(60_000);
    waits[0].resolve();
    await f.flush();
    assert.equal(privatePage.open, false);
    oldButton.onPress();
    await f.open();
    assert.equal(f.calls.length, 2);
    assert.match(f.pages.at(-1).spec.sections[0].text, /commande locale/);
});

test("closes private pages on a revoked session and allows pairing again", async () => {
    const f = fixture(url => url === base + "/" + teamId ? response({ error: "unauthorized" }, 401) : undefined);
    await f.execute();
    await f.open();
    await f.press(name);
    assert.ok(f.pages.every(page => !page.open));
    assert.match(f.toasts.at(-1), /plus autorisée/);
    await f.open();
    assert.equal(f.calls.length, 3);
    assert.match(f.pages.at(-1).spec.sections[0].text, /commande locale/);
});

function membershipPages(showSheet, redeem = membershipToken) {
    return fixture((url, init) => {
        if (url.endsWith("/redeem")) return response({ token: redeem, expiresAt: new Date(Date.now() + 60_000).toISOString() });
        if (url === base && init.method === "POST") return response({ ...summary, ownerId: memberId, members: [member] }, 201);
        if (url === base + "/join") return response({ ...summary, ownerId: memberId, members: [member] });
    }, showSheet, undefined, undefined, undefined, undefined, { nativeCommands: true, revocablePages: true, nativePageInput: true });
}

function pageInput(f, label) {
    const input = f.pages.at(-1)?.spec.sections.find(section => section.type === "input");
    assert.equal(input?.label, label);
    return input;
}

test("Teams settings can associate, create and join using scoped native inputs", async () => {
    const confirmations = [];
    const f = membershipPages(sheet => { confirmations.push(sheet); return 0; });
    await f.open();
    await f.press("Associer avec un code");
    const pairing = pageInput(f, "Code d’association Teams GIF");
    assert.equal(pairing.initial, undefined);
    pairing.onSubmit("invalid");
    assert.deepEqual(f.calls, []);
    pairing.onSubmit(membershipCode);
    await f.flush();
    assert.equal(f.calls[0].url, base + "/native-session/redeem");

    await f.press("Créer une team");
    const oldInput = pageInput(f, "Votre pseudo dans la team");
    oldInput.onSubmit("  Léon  ");
    const nameInput = pageInput(f, "Nom de la team");
    oldInput.onSubmit("Autre pseudo");
    assert.equal(pageInput(f, "Nom de la team"), nameInput);
    nameInput.onSubmit("  Mes amis  ");
    await f.flush();
    assert.deepEqual(JSON.parse(f.calls.find(call => call.url === base && call.init.method === "POST").init.body), {
        name: "Mes amis", displayName: "Léon"
    });
    assert.ok(f.toasts.includes("Team créée."));

    await f.press("Rejoindre une team");
    pageInput(f, "Votre pseudo dans la team").onSubmit("Moi");
    const invitation = pageInput(f, "Code d’invitation");
    assert.equal(invitation.initial, undefined);
    invitation.onSubmit("invalide");
    assert.equal(confirmations.length, 1);
    invitation.onSubmit(inviteCode);
    await f.flush();
    assert.deepEqual(JSON.parse(f.calls.find(call => call.url === base + "/join").init.body), { code: inviteCode, displayName: "Moi" });
    assert.ok(f.toasts.includes("Team rejointe."));
    assert.ok(!JSON.stringify({ pages: f.pages, confirmations, toasts: f.toasts }).includes(inviteCode));
});

test("teams can be associated through settings on a host without a command registry", async t => {
    const f = fixture(undefined, undefined, undefined, undefined, undefined, undefined, {
        nativeCommands: true, revocablePages: true, nativePageInput: true, installCommands: false
    });
    t.after(f.unload);
    assert.equal(f.commands.size, 0);
    await f.openSettings();
    await f.press("Associer avec un code");
    pageInput(f, "Code d’association Teams GIF").onSubmit(code);
    await f.flush();
    assert.equal(f.calls[0].url, base + "/native-session/redeem");
    assert.ok(f.toasts.includes("Teams GIF associé."));
    await f.press(name);
    assert.equal(f.pages.at(-1).spec.title, name);

    const withoutInput = fixture(undefined, undefined, undefined, undefined, undefined, undefined, {
        nativeCommands: true, installCommands: false
    });
    t.after(withoutInput.unload);
    await withoutInput.openSettings();
    assert.match(withoutInput.pages.at(-1).spec.sections[0].text, /version de Sunbird qui permet de saisir le code/u);
    assert.doesNotMatch(withoutInput.pages.at(-1).spec.sections[0].text, /\/midnightcord/u);
});

test("Cloud association and its Teams page use the selected account without a command or a channel", async t => {
    let selected = account;
    let confirmation = Promise.withResolvers();
    const derived = "mc1." + "A".repeat(43);
    const f = fixture((url, init) => {
        if (url !== base + "/native-session") return;
        assert.equal(init.headers.Authorization, "Bearer " + derived);
        return response({ code, expiresAt: new Date(Date.now() + 60_000).toISOString() });
    }, () => confirmation.promise, undefined, undefined,
    temporaryCloud(id => id === account ? () => derived : undefined), undefined, {
        discord: { foregroundUser: () => selected },
        installCommands: false
    });
    t.after(f.unload);

    await f.openSettings();
    await f.press("Associer avec le Cloud");
    selected = null;
    confirmation.resolve(0);
    await f.flush();
    assert.deepEqual(f.calls, []);

    selected = account;
    confirmation = Promise.withResolvers();
    await f.open();
    await f.press("Associer avec le Cloud");
    confirmation.resolve(0);
    await f.flush();
    assert.deepEqual(f.calls.map(({ url }) => url), [base + "/native-session", base + "/native-session/redeem", base]);
    assert.equal(f.commands.size, 0);

    const privatePage = f.pages.at(-1);
    const openTeam = f.button(name);
    selected = "223456789012345678";
    openTeam.onPress();
    await f.flush();
    assert.equal(privatePage.open, false);
    assert.equal(f.calls.length, 3);
});

test("cancelled or stale membership confirmations do not write", async () => {
    let finish;
    const f = membershipPages(() => new Promise(resolve => { finish = resolve; }));
    await f.execute(membershipCode);
    await f.open();
    await f.press("Créer une team");
    pageInput(f, "Votre pseudo dans la team").onSubmit("Moi");
    const input = pageInput(f, "Nom de la team");
    input.onSubmit("Nouvelle team");
    const cancel = finish;
    input.onSubmit("Double clic");
    assert.equal(finish, cancel);
    cancel(1);
    await f.flush();
    input.onSubmit("Nouvelle team");
    await f.press("Retour aux teams");
    finish(0);
    await f.flush();
    assert.equal(f.calls.filter(call => call.url === base && call.init.method === "POST").length, 0);
    assert.ok(f.pages.some(page => page.revoked));
});

test("a read-only Teams session has no create or join settings controls", async () => {
    const f = membershipPages(() => 0, token);
    await f.execute();
    await f.open();
    const current = f.pages.at(-1).spec.sections.flatMap(section => section.buttons ?? []);
    assert.deepEqual(current.map(button => button.label), ["Actualiser mes teams", name, "Dissocier cette session"]);
});

function nativeShareFixture(chooseLocalFile, showSheet, choose = async () => assert.fail("unexpected folder chooser"), access = sharingToken) {
    return fixture((url, init) => {
        if (url.endsWith("/redeem")) return response({ token: access, expiresAt: new Date(Date.now() + 60_000).toISOString() });
        if (url === base + "/" + teamId + "/sharing" && init.method === "PUT") {
            return response({ mode: "manual", gifs: JSON.parse(init.body).gifs, revision: 1 });
        }
    }, showSheet, undefined, choose, undefined, undefined, { nativeCommands: true, revocablePages: true, chooseLocalFile });
}

test("shares a GIF export from the active team in settings, clearing the file before confirmation", async () => {
    const hidden = "https://media.tenor.com/other.gif";
    const chosen = { url: gifUrl, src: gif.src, width: gif.width, height: gif.height, format: 1 };
    const exportText = "\uFEFF\n " + JSON.stringify({
        collections: [
            { type: "Category", name: "Personnel", gifs: [{ url: hidden, src: hidden, width: 40, height: 50 }] },
            { type: "Category", name: "À partager", gifs: [chosen] }
        ]
    });
    let bytes;
    const confirmations = [];
    const f = nativeShareFixture(async options => {
        assert.deepEqual(options, { maxBytes: 1_048_576 });
        return bytes = Buffer.from(exportText);
    }, async sheet => {
        confirmations.push(sheet);
        return confirmations.length === 1 ? 1 : 0;
    }, async sheet => {
        assert.deepEqual(sheet.options, ["1. Personnel · 1 GIF", "2. À partager · 1 GIF"]);
        assert.ok(bytes.every(byte => byte === 0));
        return 1;
    });
    await f.execute(sharingCode);
    await f.open();
    await f.press(name);
    await f.press("Partager un fichier de GIF");
    assert.equal(f.calls.filter(call => call.init.method === "PUT").length, 0);
    await f.press("Partager un fichier de GIF");
    assert.equal(confirmations.length, 2);
    for (const sheet of confirmations) {
        assert.equal(sheet.title, name);
        assert.match(sheet.text, /À partager/);
        assert.doesNotMatch(sheet.text, /Personnel|https:/);
    }
    const uploads = f.calls.filter(call => call.init.method === "PUT");
    assert.equal(uploads.length, 1);
    assert.deepEqual(JSON.parse(uploads[0].init.body), { mode: "manual", gifs: [chosen], revision: 0, displayName });
    assert.ok(f.toasts.includes("1 GIF publié(s) dans cette team."));
    assert.equal(f.calls.filter(call => call.url === base && call.init.method === "GET").length, 1);
});

test("validates plain text exports locally and never transmits signed attachment URLs", async () => {
    const signed = "https://cdn.discordapp.com/attachments/123/456/a.gif?ex=123&hm=SYNTHETIC";
    let next = gifUrl + "\n" + signed;
    let bytes;
    const confirmations = [];
    const f = nativeShareFixture(async () => bytes = Buffer.from(next), async sheet => {
        assert.ok(bytes.every(byte => byte === 0));
        confirmations.push(sheet);
        return 0;
    });
    await f.execute(sharingCode);
    await f.open();
    await f.press(name);
    const before = f.calls.length;
    await f.press("Partager un fichier de GIF");
    assert.ok(bytes.every(byte => byte === 0));
    assert.equal(f.calls.length, before);
    assert.ok(f.toasts.at(-1).includes("liens HTTPS publics"));
    next = "\uFEFF" + gifUrl + "\n" + gifUrl + "#duplicate\r\n";
    await f.press("Partager un fichier de GIF");
    assert.equal(confirmations.length, 1);
    assert.deepEqual(JSON.parse(f.calls.find(call => call.init.method === "PUT").init.body).gifs.map(row => row.url), [gifUrl]);
    assert.ok(!JSON.stringify({ calls: f.calls, toasts: f.toasts }).includes(signed));
});

test("drops a local GIF file or a confirmed write if the native account or team view changes", async () => {
    let pick;
    let confirm;
    const f = nativeShareFixture(() => new Promise(resolve => { pick = resolve; }), () => new Promise(resolve => { confirm = resolve; }));
    await f.execute(sharingCode);
    await f.open();
    await f.press(name);
    await f.press("Partager un fichier de GIF");
    const bytes = Buffer.from(gifUrl);
    const previous = f.calls.length;
    f.place.currentUserId = "223456789012345678";
    pick(bytes);
    await f.flush();
    assert.ok(bytes.every(byte => byte === 0));
    assert.equal(f.calls.length, previous);
    assert.equal(confirm, undefined);

    f.place.currentUserId = account;
    await f.press("Partager un fichier de GIF");
    pick(Buffer.from(gifUrl));
    await f.flush();
    assert.equal(typeof confirm, "function");
    await f.press("Mes teams");
    confirm(0);
    await f.flush();
    assert.ok(f.calls.every(call => call.init.method !== "PUT"));
});

test("the native file picker is hidden for a read-only Teams session", async () => {
    const f = nativeShareFixture(async () => assert.fail("unexpected picker"), async () => 0, undefined, token);
    await f.execute();
    await f.open();
    await f.press(name);
    assert.ok(!f.pages.at(-1).spec.sections.flatMap(section => section.buttons ?? []).some(button => button.label === "Partager un fichier de GIF"));
});

function rememberedImportFixture({
    values = new Map(), writes = [], rows = [], persistent = true, viewer = memberId, choice = 1,
    sleep = () => new Promise(() => {}), listResponse, issueResponse, redeemResponse
} = {}) {
    const peer = { ...member, id: "Z".repeat(24), role: "member", displayName: "Une amie" };
    const team = { ...summary, memberCount: 2, ownerId: memberId, members: [member, peer] };
    const prompts = [];
    let onSession;
    let onEnd;
    let onRevoke;
    const sign = record => createHash("sha256").update(JSON.stringify(record)).digest("base64url");
    const cloud = {
        get(id) {
            if (id !== account) return;
            return {
                accountId: id, persistent, authorization: () => "mc1." + "A".repeat(43),
                signConsent: scope => sign(["association", id, scope]),
                signGifImport: receipt => sign(["import", id, receipt.teamId, receipt.viewerId, receipt.scope])
            };
        },
        onSession(listener) { onSession = listener; return () => { onSession = undefined; }; },
        onSessionEnd(listener) { onEnd = listener; return () => { onEnd = undefined; }; },
        onPublicationRevoked(listener) { onRevoke = listener; return () => { onRevoke = undefined; }; }
    };
    const f = fixture((url, init) => {
        if (url === base + "/native-session") {
            return issueResponse?.() ?? response({ code, expiresAt: new Date(Date.now() + 60_000).toISOString() });
        }
        if (url === base + "/native-session/redeem") {
            return redeemResponse?.() ?? (listResponse
                ? response({ token, expiresAt: new Date(Date.now() + 10 * 60_000).toISOString() }) : undefined);
        }
        if (url === base) return listResponse?.() ?? response({ ...list, viewerId: viewer });
        if (url === base + "/" + teamId) return response(team);
        if (url.startsWith(base + "/" + teamId + "/gifs?")) {
            assert.equal(init.method, "GET");
            return response({ items: rows.map(row => ({ ...row, memberId: peer.id, displayName: peer.displayName })), total: rows.length, offset: 0, nextOffset: null });
        }
    }, async sheet => {
        if (sheet.options.includes("Reprendre automatiquement")) return 1;
        if (sheet.title === "Associer Teams GIF avec le Cloud") return 0;
        prompts.push(sheet.options);
        return choice;
    }, sleep, undefined, cloud, {
        get: key => values.get(key),
        set(key, value) { values.set(key, value); },
        delete(key) { values.delete(key); }
    }, {
        nativeCommands: true, revocablePages: true, nativePageClose: true, enableNativeGifSharing: true,
        gifFavorites: { async addForForeground(owner, item) { assert.equal(owner, account); writes.push(item.url); return "added"; } }
    });
    return {
        ...f, prompts, values, writes,
        async connect() {
            await f.run("midnightcord-teams-cloud", {});
            await f.flush();
        },
        async resume() { onSession?.(account); await f.flush(); },
        async endCloud() { onEnd?.(account); await f.flush(); },
        async revoke() { onRevoke?.(account); await f.flush(); },
        async openReceived() { await f.open(); await f.press(name); await f.press("GIF reçus"); }
    };
}

test("a chosen native favorites import continues after reload with the same signed account and skips additions already recorded", async () => {
    const initial = rememberedImportFixture({ rows: [gif] });
    await initial.connect();
    await initial.openReceived();
    await initial.press("Ajouter automatiquement aux favoris Discord");
    assert.deepEqual(initial.prompts, [["Activer pour cette session", "Activer et reprendre sur ce PC", "Annuler"]]);
    assert.deepEqual(initial.writes, [gifUrl]);
    const consentKey = "gifTeamsImportConsent.v1." + account;
    assert.ok(initial.values.has(consentKey));
    assert.ok(!JSON.stringify(initial.values.get(consentKey)).includes(gifUrl));
    initial.unload();

    const next = { ...gif, id: "K".repeat(43), url: "https://gif.fxtwitter.com/tweet_video/new.webp", src: "https://gif.fxtwitter.com/tweet_video/new.webp" };
    const restart = rememberedImportFixture({ ...initial, rows: [gif, next] });
    await restart.resume();
    assert.deepEqual(restart.writes, [gifUrl, next.url]);
    assert.deepEqual(restart.prompts, []);
    await restart.openReceived();
    await restart.press("Arrêter l’ajout automatique aux favoris Discord");
    assert.ok(!restart.values.has(consentKey));
    restart.unload();

    const stopped = rememberedImportFixture({ ...restart, rows: [{ ...next, url: "https://gif.fxtwitter.com/tweet_video/later.webp" }] });
    await stopped.resume();
    assert.deepEqual(stopped.writes, [gifUrl, next.url]);
    stopped.unload();
});

test("the saved Cloud association resumes in the background after a temporary issuance failure", async t => {
    for (const outcome of ["recovered", "rate limited", "dismissed", "retry budget reached", "Cloud ended", "place changed", "choice removed", "manual code", "redeem response lost", "denied"]) {
        await t.test(outcome, async t => {
            const initial = rememberedImportFixture();
            await initial.connect();
            await initial.openReceived();
            await initial.press("Ajouter automatiquement aux favoris Discord");
            initial.unload();
            const associationKey = "gifTeamsCloudConsent.v1." + account;
            assert.ok(initial.values.has(associationKey));

            const waits = [];
            let issues = 0;
            const restarted = rememberedImportFixture({
                values: initial.values, rows: [gif],
                sleep: milliseconds => {
                    const timer = Promise.withResolvers();
                    waits.push({ milliseconds, ...timer });
                    return timer.promise;
                },
                issueResponse() {
                    issues++;
                    if (outcome === "denied") return response({}, 403);
                    if (outcome === "redeem response lost") return;
                    if (outcome === "retry budget reached") return response({}, 503);
                    if (issues === 1) return response({}, outcome === "rate limited" ? 429 : 503);
                    if (issues === 2 && outcome === "recovered") return Promise.reject(new Error("network unavailable"));
                },
                redeemResponse: outcome === "redeem response lost" ? () => Promise.reject(new Error("response lost")) : undefined
            });
            t.after(restarted.unload);
            await restarted.resume();
            assert.equal(issues, 1);
            assert.deepEqual(restarted.writes, []);

            if (outcome === "denied" || outcome === "redeem response lost") {
                assert.deepEqual(waits, []);
                assert.ok(initial.values.has(associationKey));
                assert.equal(restarted.calls.length, outcome === "denied" ? 1 : 2);
                return;
            }
            assert.equal(waits[0].milliseconds, outcome === "rate limited" ? 60_000 : 30_000);
            if (outcome === "Cloud ended") await restarted.endCloud();
            if (outcome === "place changed") restarted.place.currentUserId = "223456789012345678";
            if (outcome === "choice removed") restarted.values.delete(associationKey);
            if (outcome === "manual code") {
                await restarted.execute();
                await restarted.openSettings();
                assert.ok(restarted.calls.some(call => call.url === base && call.init.method === "GET"));
            }
            if (outcome === "recovered" || outcome === "dismissed") await restarted.openSettings();
            const displayed = restarted.pages.length;
            if (outcome === "dismissed") restarted.pages.at(-1).dismiss();
            waits[0].resolve();
            await restarted.flush();

            if (outcome === "recovered" || outcome === "retry budget reached") {
                assert.equal(issues, 2);
                assert.equal(waits[1].milliseconds, 90_000);
                assert.deepEqual(restarted.writes, []);
                waits[1].resolve();
                await restarted.flush();
                assert.equal(issues, 3);
                if (outcome === "recovered") assert.ok(restarted.button(name));
                else assert.equal(waits.length, 2);
            } else assert.equal(issues, outcome === "rate limited" || outcome === "dismissed" ? 2 : 1);
            if (outcome === "dismissed") {
                assert.equal(restarted.pages.length, displayed);
                assert.equal(restarted.pages.at(-1).open, false);
            }
            assert.deepEqual(restarted.writes, ["recovered", "rate limited", "dismissed"].includes(outcome) ? [gifUrl] : []);
            assert.deepEqual(restarted.prompts, []);
        });
    }
});

test("remembered import retries membership verification after transient failures and rate limits", async t => {
    for (const outcome of ["recovered", "account switched", "Cloud revoked", "consent removed", "denied", "retry budget reached"]) {
        await t.test(outcome, async t => {
            const initial = rememberedImportFixture();
            await initial.connect();
            await initial.openReceived();
            await initial.press("Ajouter automatiquement aux favoris Discord");
            initial.unload();
            const storedConsent = "gifTeamsImportConsent.v1." + account;
            assert.ok(initial.values.has(storedConsent));
            const waits = [];
            let requestCount = 0;
            const restarted = rememberedImportFixture({
                values: initial.values, rows: [gif],
                sleep: milliseconds => {
                    if (milliseconds > 120_000) return new Promise(() => {});
                    const timer = Promise.withResolvers();
                    waits.push({ milliseconds, ...timer });
                    return timer.promise;
                },
                listResponse: () => {
                    requestCount++;
                    if (outcome === "denied") return response({}, 401);
                    if (outcome === "retry budget reached" || requestCount === 1) return response({}, 503);
                    if (requestCount === 2) return response({}, 429);
                }
            });
            t.after(restarted.unload);
            await restarted.resume();
            assert.equal(requestCount, 1);
            assert.deepEqual(restarted.writes, []);
            if (outcome === "denied") {
                assert.deepEqual(waits, []);
                assert.ok(initial.values.has(storedConsent));
                return;
            }
            assert.deepEqual(waits.map(timer => timer.milliseconds), [30_000]);
            if (outcome === "account switched" || outcome === "Cloud revoked" || outcome === "consent removed") {
                if (outcome === "account switched") restarted.switchAccount("223456789012345678");
                else if (outcome === "Cloud revoked") await restarted.revoke();
                else restarted.values.delete(storedConsent);
                waits[0].resolve();
                await restarted.flush();
                assert.equal(requestCount, 1);
                assert.deepEqual(restarted.writes, []);
                return;
            }
            waits[0].resolve();
            await restarted.flush();
            assert.deepEqual(waits.map(timer => timer.milliseconds), [30_000, 60_000]);
            waits[1].resolve();
            await restarted.flush();
            if (outcome === "retry budget reached") {
                assert.deepEqual(waits.map(timer => timer.milliseconds), [30_000, 60_000, 120_000]);
                waits[2].resolve();
                await restarted.flush();
                assert.equal(requestCount, 4);
                assert.equal(waits.length, 3);
                assert.deepEqual(restarted.writes, []);
                assert.ok(initial.values.has(storedConsent));
            } else {
                assert.equal(requestCount, 3);
                assert.deepEqual(restarted.writes, [gifUrl]);
                assert.deepEqual(restarted.prompts, []);
                assert.ok(restarted.calls.every(call => call.url !== base || call.init.method === "GET"));
            }
        });
    }
});

test("global native import can remember the confirmed teams and removes that consent when stopped", async () => {
    const initial = rememberedImportFixture({ rows: [gif] });
    await initial.connect();
    await initial.press(startAllGifImports);
    const consentKey = "gifTeamsImportConsent.v1." + account;
    assert.deepEqual(initial.values.get(consentKey).map(entry => entry.record.teamId), [teamId]);
    assert.deepEqual(initial.writes, [gifUrl]);
    initial.unload();

    const restart = rememberedImportFixture({ ...initial, rows: [gif] });
    await restart.resume();
    await restart.open();
    await restart.press(stopAllGifImports);
    assert.ok(!restart.values.has(consentKey));
    assert.deepEqual(restart.writes, [gifUrl]);
    restart.unload();
});

test("does not restore native favorites from a session-only choice or a changed viewer, and clears stored import after Cloud revocation", async t => {
    for (const change of ["session", "viewer", "cloud revoke"]) {
        await t.test(change, async () => {
            const initial = rememberedImportFixture({ choice: change === "session" ? 0 : 1 });
            await initial.connect();
            await initial.openReceived();
            await initial.press("Ajouter automatiquement aux favoris Discord");
            if (change === "cloud revoke") await initial.revoke();
            initial.unload();
            const restart = rememberedImportFixture({ values: initial.values, rows: [gif], viewer: change === "viewer" ? "J".repeat(24) : memberId });
            await restart.resume();
            assert.deepEqual(restart.writes, []);
            assert.ok(!restart.values.has("gifTeamsImportConsent.v1." + account));
            restart.unload();
        });
    }
});

test("a native page can preview an explicitly selected FxTwitter WebP and return to the same GIF list", async () => {
    const url = "https://gif.fxtwitter.com/tweet_video/HQoRP4IbwAAzfCG.webp";
    const webp = { ...gif, url, src: "", width: 640, height: 360 };
    const f = fixture(path => path.startsWith(base + "/" + teamId + "/gifs?")
        ? response({ items: [webp], total: 1, offset: 0, nextOffset: null }) : undefined,
    async () => 0, undefined, undefined, undefined, undefined, {
        nativeCommands: true, revocablePages: true, nativePageImages: true
    });
    await f.execute();
    await f.open();
    await f.press(name);
    await f.press("Tous les GIF · 2");
    assert.ok(f.pages.at(-1).spec.sections.every(section => section.type !== "image"));
    const before = f.calls.length;
    await f.press("Exemple · Léon");
    assert.deepEqual(f.pages.at(-1).spec.sections[0], { type: "image", width: 320, height: 180, url });
    assert.equal(f.calls.length, before);
    assert.deepEqual(f.copied, []);

    const preview = f.pages.at(-1);
    const copy = f.button("Copier le lien");
    await f.press("Revenir aux GIF");
    assert.equal(preview.revoked, true);
    copy.onPress();
    assert.deepEqual(f.copied, []);
    await f.press("Exemple · Léon");
    const another = f.pages.at(-1);
    f.switchAccount("223456789012345678");
    assert.equal(another.revoked, true);
    assert.deepEqual(f.copied, []);
});

test("a link confirmation from a preview cannot copy while returning to the GIF list", async t => {
    const confirmation = Promise.withResolvers();
    const loading = Promise.withResolvers();
    const result = response({ items: [gif], total: 1, offset: 0, nextOffset: null });
    let listReads = 0;
    let prompts = 0;
    const f = fixture(path => path.includes("/gifs?") ? (++listReads === 2 ? loading.promise : result) : undefined, sheet => {
        assert.equal(sheet.title, "Copier un lien de GIF");
        return ++prompts === 1 ? confirmation.promise : Promise.resolve(1);
    }, undefined, undefined, undefined, undefined, {
        nativeCommands: true, revocablePages: true, nativePageImages: true, nativePageClose: true
    });
    t.after(f.unload);
    await f.execute();
    await f.open();
    await f.press(name);
    await f.press("Tous les GIF · 2");
    await f.press(`Exemple · ${displayName}`);
    const preview = f.pages.at(-1);
    const copy = f.button("Copier le lien");
    await f.press("Copier le lien");
    assert.equal(prompts, 1);

    await f.press("Revenir aux GIF");
    assert.equal(listReads, 2);
    assert.equal(preview.open, true, "the native detail stays mounted while its previous list loads");
    confirmation.resolve(1);
    await f.flush();
    assert.deepEqual(f.copied, []);
    copy.onPress();
    await f.flush();
    assert.equal(prompts, 1);

    loading.resolve(result);
    await f.flush();
    assert.equal(preview.revoked, true);
    await f.press(`Exemple · ${displayName}`);
    await f.press("Copier le lien");
    assert.deepEqual(f.copied, [gif.src]);
});

test("displays bounded native thumbnails for the selected GIF page and keeps its mode on navigation", async t => {
    const webp = "https://gif.fxtwitter.com/tweet_video/HQoRP4IbwAAzfCG.webp";
    const rows = Array.from({ length: 14 }, (_, index) => ({
        ...gif, id: String(index).padStart(43, "E"), title: `GIF ${index + 1}`,
        url: `https://tenor.com/view/exemple-${index + 1}`, src: `https://media.tenor.com/exemple-${index}.gif`
    }));
    rows[0] = { ...rows[0], url: webp, src: "", width: 640, height: 360 };
    rows[1] = { ...rows[1], src: "https://media.tenor.com/movie.mp4", format: 2 };
    rows[2] = { ...rows[2], url: "https://example.com/image.gif", src: "" };
    rows[3] = { ...rows[3], width: 4096, height: 4096 };
    rows[4] = { ...rows[4], src: "https://cdn.discordapp.com/attachments/42/43/sample.gif?ex=fake&is=fake&hm=fake" };
    const f = fixture(path => {
        if (!path.startsWith(base + "/" + teamId + "/gifs?")) return;
        const page = new URL(path);
        const offset = Number(page.searchParams.get("offset"));
        const limit = Number(page.searchParams.get("limit"));
        const end = Math.min(rows.length, offset + limit);
        return response({ items: rows.slice(offset, end), total: rows.length, offset, nextOffset: end < rows.length ? end : null });
    }, undefined, undefined, undefined, undefined, undefined, {
        nativeCommands: true, revocablePages: true, nativePageImages: true, nativePageClose: true, nativePageInput: true
    });
    t.after(f.unload);
    const images = () => f.pages.at(-1).spec.sections.filter(section => section.type === "image");
    await f.execute();
    await f.open();
    await f.press(name);
    await f.press("Tous les GIF · 2");
    assert.deepEqual(images(), []);
    await f.press("Afficher les miniatures");
    assert.equal(f.calls.at(-1).url, `${base}/${teamId}/gifs?offset=0&limit=6`);
    assert.deepEqual(images().map(({ url }) => url), [webp, rows[5].src]);
    assert.deepEqual(images()[0], { type: "image", width: 144, height: 81, url: webp });
    f.button("GIF 4 · Léon");
    await f.press("Page suivante");
    assert.equal(f.calls.at(-1).url, `${base}/${teamId}/gifs?offset=6&limit=6`);
    assert.deepEqual(images().map(({ url }) => url), rows.slice(6, 12).map(({ src }) => src));
    await f.press("GIF 7 · Léon");
    assert.equal(images().length, 1);
    assert.equal(images()[0].url, rows[6].src);
    await f.press("Revenir aux GIF");
    assert.equal(f.calls.at(-1).url, `${base}/${teamId}/gifs?offset=6&limit=6`);
    const before = f.calls.length;
    pageInput(f, "Rechercher dans cette page").onSubmit("GIF 10");
    await f.flush();
    assert.deepEqual(images().map(({ url }) => url), [rows[9].src]);
    assert.equal(f.calls.length, before);
    await f.press("Afficher la liste");
    assert.equal(f.calls.at(-1).url, `${base}/${teamId}/gifs?offset=0&limit=12`);
    assert.deepEqual(images(), []);
    f.button("GIF 10 · Léon");
    await f.press("Afficher les miniatures");
    assert.equal(f.calls.at(-1).url, `${base}/${teamId}/gifs?offset=6&limit=6`);
    assert.deepEqual(images().map(({ url }) => url), [rows[9].src]);
});

test("the received member collection exposes thumbnails and revokes a late copy after closing the detail", async t => {
    const confirmation = Promise.withResolvers();
    const f = receivedSearchFixture(undefined, sheet => {
        assert.equal(sheet.title, "Copier un lien de GIF");
        return confirmation.promise;
    });
    t.after(f.unload);
    await f.team();
    await f.press("GIF reçus");
    await f.press("Roxas · 1");
    await f.press("Afficher les miniatures");
    assert.equal(f.calls.at(-1).url, `${base}/${teamId}/gifs?offset=0&limit=6&member=${"R".repeat(24)}`);
    assert.equal(f.pages.at(-1).spec.sections.filter(section => section.type === "image").length, 1);
    await f.press("Lune · Roxas");
    await f.press("Copier le lien");
    f.pages.at(-1).dismiss();
    confirmation.resolve(0);
    await f.flush();
    assert.deepEqual(f.copied, []);
});

test("a dismissed or switched native thumbnail page does not display a late result", async t => {
    for (const reason of ["dismissed", "account switched"]) await t.test(reason, async t => {
        const delayed = Promise.withResolvers();
        const f = fixture(path => path.endsWith("limit=6") ? delayed.promise : undefined, undefined, undefined,
            undefined, undefined, undefined, { nativeCommands: true, revocablePages: true, nativePageImages: true, nativePageClose: true });
        t.after(f.unload);
        await f.execute();
        await f.open();
        await f.press(name);
        await f.press("Tous les GIF · 2");
        await f.press("Afficher les miniatures");
        f.button("Annuler l’actualisation");
        const count = f.pages.length;
        if (reason === "dismissed") f.pages.at(-1).dismiss();
        else f.switchAccount("223456789012345678");
        delayed.resolve(response({ items: [gif], total: 1, offset: 0, nextOffset: null }));
        await f.flush();
        assert.equal(f.pages.length, count);
        assert.ok(f.pages.every(page => !page.open));
    });
});

test("stock, video and oversized GIF rows keep the original copy action without opening an image", async t => {
    for (const [label, nativePageImages, media] of [
        ["stock", false, gif],
        ["video", true, { ...gif, src: "https://media.tenor.com/exemple.mp4", format: 2 }],
        ["oversized", true, { ...gif, width: 4_096, height: 4_096 }]
    ]) {
        await t.test(label, async () => {
            const f = fixture(path => path.startsWith(base + "/" + teamId + "/gifs?")
                ? response({ items: [media], total: 1, offset: 0, nextOffset: null }) : undefined, async () => 0,
            undefined, undefined, undefined, undefined, { nativeCommands: true, revocablePages: true, nativePageImages });
            await f.execute();
            await f.open();
            await f.press(name);
            await f.press("Tous les GIF · 2");
            await f.press("Exemple · Léon");
            assert.ok(f.pages.every(page => page.spec.sections.every(section => section.type !== "image")));
            assert.deepEqual(f.copied, [gifUrl]);
        });
    }
});
