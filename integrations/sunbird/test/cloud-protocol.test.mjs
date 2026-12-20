/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

import { build } from "esbuild";

import { createCloudServer } from "../../../services/cloud-api/server.mjs";
import cloudCrypto from "../../../src/api/SettingsSync/cloudCrypto.ts";
import { readCloudBackupPreferences, readCloudBackupSnapshot, readCloudQuickCss, writeCloudBackupPreferences } from "../cloud-backup.mts";
import { createSunbirdCloudCrypto, encodeSunbirdBase64Url } from "../cloud-crypto.mts";
import { prepareSunbirdQuickCss } from "../cloud-direct-css.mts";
import { registerSunbirdCloudDirect } from "../cloud-direct-sync.mts";
import { createSunbirdCloudJsonClient } from "../cloud-json-client.mts";
import { readSunbirdCloudJsonPreferences, updateSunbirdCloudJsonPreferences } from "../cloud-json-restore.mts";
import { startSunbirdCloudLoopback } from "../cloud-loopback.mjs";
import { registerCloudSettingsImport } from "../cloud-settings-import.mts";
import { createSunbirdGifTeamsClient } from "../gif-teams-client.mts";
import { createSunbirdNativeGifSharing } from "../gif-teams-native-favorites.mts";
import { startMidnightcord } from "../index.mjs";
import { createWasmSettingsSync } from "../wasm-settings-sync.mts";

const { checksumBytes, createCloudKey, deriveCloudAuthorization, deriveGifTeamsAuthorization, encryptCloudPayload } = cloudCrypto;
const cloudOrigin = "https://api.midnightcord.fr";
const manifestPath = "/v1/cloud/manifest";
const settingsPath = "/v1/cloud/data/settings";
const quickCssPath = "/v1/cloud/data/quickCss";
const accountPath = "/v1/cloud/account";
const teamsPath = "/v1/cloud/gif-teams";
const nativeSessionPath = `${teamsPath}/native-session`;

async function localCloud(t) {
    const temporaryRoot = await realpath(tmpdir());
    const directoryPrefix = "midnightcord-sunbird-protocol-";
    const dataDir = await mkdtemp(join(temporaryRoot, directoryPrefix));
    const server = createCloudServer({
        dataDir,
        env: {},
        fetchImpl: () => assert.fail("The fixture must never contact an external service")
    });
    t.after(async () => {
        if (server.listening) {
            const closed = once(server, "close");
            server.close();
            server.closeAllConnections();
            await closed;
        }

        const target = await realpath(dataDir);
        assert.equal(dirname(target), temporaryRoot);
        assert.equal(relative(temporaryRoot, target), basename(target));
        assert.ok(basename(target).startsWith(directoryPrefix));
        await rm(target, { recursive: true, force: true });
    });

    const listening = once(server, "listening");
    server.listen(0, "127.0.0.1");
    await listening;
    const origin = `http://127.0.0.1:${server.address().port}`;

    const request = (pathname, init = {}, search = "") => {
        const target = new URL(origin);
        target.pathname = pathname;
        target.search = search;
        return fetch(target, { ...init, redirect: "error" });
    };

    return {
        request,
        async transport(url, init) {
            const target = new URL(url);
            assert.equal(target.origin, cloudOrigin);
            assert.equal(target.username, "");
            assert.equal(target.password, "");
            const items = [settingsPath, quickCssPath];
            assert.ok(init.method === "GET" || (init.method === "PUT" && items.includes(target.pathname))
                || (init.method === "DELETE" && [...items, accountPath].includes(target.pathname)));
            return request(target.pathname, init, target.search);
        }
    };
}

test("Sunbird restores the separate encrypted QuickCSS item from the real loopback API", async t => {
    const { request, transport } = await localCloud(t);
    const key = createCloudKey();
    const authorization = await deriveCloudAuthorization(key);
    const css = "/* Préférences locales */\r\n.fixture { color: #fed; }\r\n";
    const payload = await encryptCloudPayload(key, css);
    const saved = await request(quickCssPath, {
        method: "PUT",
        headers: {
            Authorization: "Bearer " + authorization,
            "Content-Type": "application/octet-stream",
            "If-Match": "*",
            "X-Midnightcord-Checksum": await checksumBytes(payload)
        },
        body: payload
    });
    assert.equal(saved.status, 201);
    assert.equal((await saved.json()).key, "quickCss");
    const reads = [];
    assert.equal(await readCloudQuickCss(key, (url, init) => {
        reads.push(new URL(url).pathname);
        return transport(url, init);
    }), css);
    assert.deepEqual(reads, [manifestPath, quickCssPath]);
});

test("native QuickCSS-only sending without commands creates and updates only its item in the real loopback API", { timeout: 5000 }, async t => {
    const { request, transport } = await localCloud(t);
    const key = createCloudKey();
    const owner = "123456789012345678";
    const authorization = "Bearer " + await deriveCloudAuthorization(key);
    const settings = await encryptCloudPayload(key, '{"plugins":{"UnitConverter":{"myUnits":"metric"}}}');
    const savedSettings = await request(settingsPath, {
        method: "PUT",
        headers: {
            Authorization: authorization,
            "Content-Type": "application/octet-stream",
            "If-Match": "*",
            "X-Midnightcord-Checksum": await checksumBytes(settings)
        },
        body: settings
    });
    assert.equal(savedSettings.status, 201);

    const choices = [], requests = [];
    let quickCss = "body { color: red; }";
    const direct = registerSunbirdCloudDirect({
        async fetch(url, init) {
            const path = new URL(url).pathname;
            assert.ok(path === manifestPath || path === quickCssPath);
            assert.equal(init.headers.Authorization, authorization);
            requests.push({ path, method: init.method, match: init.headers["If-Match"] });
            const response = await transport(url, init);
            const content = await response.text();
            return { status: response.status, ok: response.ok, text: () => content };
        },
        sleep: () => new Promise(() => {}),
        themes: { quickCss: () => quickCss },
        async prepareNonceSource() { return () => randomBytes(12); },
        prepareInitialSettings: () => assert.fail("This scope cannot access settings"),
        ui: {
            currentPlace: () => ({ currentUserId: owner }),
            chooseLocalFile: () => new TextEncoder().encode(key),
            async showSheet(sheet) {
                const choice = choices.shift();
                const index = sheet.options.indexOf(choice);
                assert.notEqual(index, -1, "Missing " + choice);
                return index;
            },
            toast() {}
        }
    }, id => id === owner, () => true, () => assert.fail("This scope cannot capture settings"),
    () => assert.fail("This scope cannot reconcile settings"));
    t.after(() => direct.stop());

    async function choose(...options) {
        choices.push(...options);
        await direct.openNativeSettings();
        assert.deepEqual(choices, []);
    }

    await choose("Associer une clé existante", "Envoyer uniquement le QuickCSS");
    await choose("Synchroniser maintenant");
    assert.deepEqual(requests.map(({ method }) => method), ["GET"]);
    await choose("Envoyer le QuickCSS", "Confirmer l’envoi");
    assert.equal(await readCloudQuickCss(key, transport), quickCss);
    const manifest = await request(manifestPath, { headers: { Authorization: authorization } });
    const first = (await manifest.json()).entries.find(({ key }) => key === "quickCss");
    assert.equal(first.version, 1);
    quickCss = "body { color: blue; }";
    await choose("Synchroniser maintenant");
    assert.equal(await readCloudQuickCss(key, transport), quickCss);
    assert.deepEqual(requests.filter(({ method }) => method === "PUT").map(({ path, match }) => [path, match]),
        [[quickCssPath, "*"], [quickCssPath, first.etag]]);
    const storedSettings = await request(settingsPath, { headers: { Authorization: authorization } });
    assert.deepEqual(new Uint8Array(await storedSettings.arrayBuffer()), settings);
    assert.equal(direct.gifTeamsCloudAccess.get(owner), undefined);
});

test("the persisted QuickCSS overlay syncs encrypted edits and clears independently of the base theme", { timeout: 5000 }, async t => {
    const { request, transport } = await localCloud(t);
    const key = createCloudKey();
    const session = createSunbirdCloudCrypto(key);
    t.after(() => session.close());
    const sent = [];
    const alerts = [];
    const applied = [];
    let quickCss = ":root { --radius-scale: 1.2; }";
    let raceWithLocalEdit;
    const sync = prepareSunbirdQuickCss({
        supported: () => true,
        quickCss: () => quickCss,
        setQuickCss(next, expected) {
            if (raceWithLocalEdit) {
                quickCss = raceWithLocalEdit;
                raceWithLocalEdit = undefined;
            }
            if (quickCss !== expected) return false;
            applied.push(next);
            quickCss = next;
            return true;
        }
    }, message => alerts.push(message));
    const cloud = createSunbirdCloudJsonClient(async (url, init) => {
        const response = await transport(url, init);
        const text = await response.text();
        if (init.method === "PUT") {
            assert.equal(new URL(url).pathname, quickCssPath);
            sent.push([init.headers["If-Match"], response.status]);
            if (sent.length === 1) throw new Error("Fixture suppressed the response after writing the CSS.");
        }
        return { status: response.status, ok: response.ok, text: () => text };
    }, session.getAuthorization);
    const poll = async () => {
        const { entries } = await cloud.getManifest();
        await sync(cloud, session, entries.find(entry => entry.key === "quickCss") ?? null, () => new Uint8Array(randomBytes(12)), () => true);
    };
    const headers = { Authorization: "Bearer " + session.getAuthorization(), "Content-Type": "application/octet-stream" };
    async function readRemote() {
        const response = await request(quickCssPath, { headers });
        const css = await cloudCrypto.decryptCloudPayload(key, new Uint8Array(await response.arrayBuffer()));
        return { css, etag: response.headers.get("etag") };
    }
    async function updateRemote(css) {
        const { etag } = await readRemote();
        const body = await encryptCloudPayload(key, css);
        const response = await request(quickCssPath, {
            method: "PUT",
            headers: { ...headers, "If-Match": etag, "X-Midnightcord-Checksum": await checksumBytes(body) },
            body
        });
        assert.equal(response.status, 200);
    }

    await poll();
    assert.deepEqual(sent, []);
    quickCss = ":root { --accent-color: teal; }";
    await assert.rejects(poll(), { code: "unavailable" });
    const created = await readRemote();
    assert.equal(created.css, quickCss);
    assert.deepEqual(sent, [["*", 201]]);

    quickCss = "";
    await poll();
    assert.deepEqual(sent, [["*", 201], [created.etag, 200]]);
    assert.equal((await readRemote()).css, "");

    const remoteCss = ":root { --radius-scale: 1.8; }";
    await updateRemote(remoteCss);
    await poll();
    assert.equal(quickCss, remoteCss);
    assert.deepEqual(applied, [remoteCss]);

    await updateRemote("");
    await poll();
    assert.deepEqual(applied, [remoteCss, ""]);

    quickCss = ".local {}";
    await updateRemote(".remote {}");
    await poll();
    assert.equal(quickCss, ".local {}");
    assert.equal((await readRemote()).css, ".remote {}");
    assert.match(alerts.at(-1), /a divergé/);

    await updateRemote(quickCss);
    await poll();
    await updateRemote(".next-remote {}");
    raceWithLocalEdit = ".edit-during-apply {}";
    await poll();
    assert.equal(quickCss, ".edit-during-apply {}");
    assert.equal((await readRemote()).css, ".next-remote {}");
    assert.equal(sent.length, 2);
    assert.match(alerts.at(-1), /a divergé/);
});

test("the native session receives live encrypted settings and QuickCSS directly and preserves local edits", { timeout: 5000 }, async t => {
    const { request, transport } = await localCloud(t);
    const key = createCloudKey();
    const authorization = await deriveCloudAuthorization(key);
    const account = "123456789012345678";
    const revisions = new Map();
    async function writeRemote(path, text) {
        const payload = await encryptCloudPayload(key, text);
        const previous = revisions.get(path);
        const response = await request(path, {
            method: "PUT",
            headers: {
                Authorization: "Bearer " + authorization,
                "Content-Type": "application/octet-stream",
                "If-Match": previous ?? "*",
                "X-Midnightcord-Checksum": await checksumBytes(payload)
            },
            body: payload
        });
        assert.equal(response.status, previous ? 200 : 201);
        revisions.set(path, (await response.json()).etag);
    }
    const backup = (units, format) => JSON.stringify({ settings: {
        enabledThemes: ["Night.theme.css", "Missing.theme.css"],
        plugins: { UnitConverter: { myUnits: units }, ViewIcons: { format }, UnknownPlugin: { enabled: true } }
    } });
    await writeRemote(settingsPath, backup("metric", "webp"));
    await writeRemote(quickCssPath, ".remote-first { color: red; }");

    const commands = new Map();
    const settings = {};
    const cleanups = [];
    const toasts = [];
    const requests = [];
    const activeCss = [];
    const appliedThemes = [];
    let activeTheme;
    let backpack;
    let openedPage;
    const confirm = Promise.withResolvers();
    let quickCss = ".initial {}";
    let cycle = Promise.withResolvers();
    const accountListeners = [];
    let deferFetch;
    startMidnightcord({
        commands: { register(command) { commands.set(command.name, command); } },
        settings: { define(schema) {
            for (const [name, spec] of Object.entries(schema)) {
                let value = spec.default;
                Object.defineProperty(settings, name, {
                    get: () => value,
                    ...(spec.type === "select" && { set(next) { value = next; } })
                });
            }
            return settings;
        } },
        themes: {
            supported: () => true,
            list: () => [
                { id: "Night.theme.css", name: "Night", active: activeTheme === "Night.theme.css" },
                { id: "Day.theme.css", name: "Day", active: activeTheme === "Day.theme.css" }
            ],
            apply(id) { activeTheme = id; appliedThemes.push(id); },
            quickCss: () => quickCss,
            setQuickCss(css, expected) {
                if (quickCss !== expected) return false;
                activeCss.push(css);
                quickCss = css;
                return true;
            },
            setCss() { assert.fail("Receiving QuickCSS must not replace the base theme"); }
        },
        ui: {
            addComposerButton(options) { if (options.label === "Backpack") backpack = options; },
            addMessageAction() {},
            openPage(options) { openedPage = options; return { close() {} }; },
            copy() {},
            toast(message) { toasts.push(message); },
            showSheet() { return confirm.promise; }
        },
        async fetch(url, init) {
            assert.equal(init.method, "GET");
            assert.equal(init.body, undefined);
            assert.equal(init.headers.Authorization, "Bearer " + authorization);
            const target = new URL(url);
            assert.equal(target.search, "");
            assert.ok([manifestPath, settingsPath, quickCssPath].includes(target.pathname));
            const response = await transport(url, init);
            const body = await response.text();
            requests.push(target.pathname);
            if (deferFetch) {
                deferFetch.entered.resolve();
                await deferFetch.release.promise;
            }
            return { status: response.status, ok: response.ok, text: () => body };
        },
        sleep() {
            const pause = Promise.withResolvers();
            const finished = cycle;
            cycle = Promise.withResolvers();
            finished.resolve(pause.resolve);
            return pause.promise;
        },
        onAccountSwitch(handler) { accountListeners.push(handler); },
        onUnload(cleanup) { cleanups.push(cleanup); }
    }, { ThemeLibrary: { enabled: true } });
    t.after(() => cleanups.splice(0).forEach(cleanup => cleanup()));
    const context = {
        currentUserId: account,
        options: { fichier: { data: Buffer.from(key) } },
        reply() { assert.fail("The key entry must not produce a message in Discord."); }
    };
    const started = cycle.promise;
    const starting = commands.get("midnightcord-cloud-direct").execute("", context);
    assert.deepEqual(requests, []);
    confirm.resolve(1);
    await starting;
    let wake = await started;
    assert.deepEqual(requests, [manifestPath, settingsPath, quickCssPath]);
    assert.equal(settings.unitConverterUnits, "metric");
    assert.deepEqual(activeCss, [".remote-first { color: red; }"]);
    const pageButtons = () => openedPage.sections.flatMap(section => section.buttons ?? []);
    backpack.onPress(context);
    pageButtons().find(button => button.label === "Voir mes thèmes Cloud").onPress();
    assert.deepEqual(pageButtons().map(button => button.label), ["Activer Night"]);
    assert.deepEqual(appliedThemes, []);
    pageButtons()[0].onPress();
    assert.deepEqual(appliedThemes, ["Night.theme.css"]);

    async function nextPoll() {
        const done = cycle.promise;
        wake();
        wake = await done;
    }
    await nextPoll();
    assert.deepEqual(requests.slice(3), [manifestPath]);
    await commands.get("midnightcord-cloud-demarrer").execute("", { currentUserId: account });
    assert.match(toasts.at(-1), /opération Cloud est déjà en cours/);

    settings.viewIconsFormat = "jpg";
    quickCss = ".local-edit {}";
    await writeRemote(settingsPath, backup("imperial", "png"));
    await writeRemote(quickCssPath, ".remote-second {}");
    await nextPoll();
    assert.equal(settings.unitConverterUnits, "imperial");
    assert.equal(settings.viewIconsFormat, "jpg");
    assert.equal(quickCss, ".local-edit {}");
    assert.match(toasts.at(-1), /QuickCSS modifié/);

    await writeRemote(settingsPath, backup("metric", "png"));
    const before = requests.length;
    deferFetch = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
    wake();
    await deferFetch.entered.promise;
    for (const listener of accountListeners) listener("223456789012345678");
    deferFetch.release.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests.slice(before), [manifestPath]);
    assert.equal(settings.unitConverterUnits, "imperial");
    assert.equal(activeCss.length, 1);
    backpack.onPress({ currentUserId: "223456789012345678" });
    assert.equal(pageButtons().some(button => button.label === "Voir mes thèmes Cloud"), false);
    await commands.get("midnightcord-cloud-direct").execute("", context);
    assert.match(toasts.at(-1), /Compte Discord indisponible/);
    assert.ok(toasts.every(message => !message.includes(key) && !message.includes(authorization)));
});

test("the native bidirectional session recovers a lost write, preserves other fields, and respects a concurrent edit", { timeout: 8000 }, async t => {
    const { request, transport } = await localCloud(t);
    const key = createCloudKey();
    const authorization = await deriveCloudAuthorization(key);
    const url = "https://midnightcord.example/Midnightcord-CloudEntropy-x64.dll";
    const sha256 = "a".repeat(64);
    const literalRules = [{ find: "draft", replace: "native-marker", onlyIfIncludes: "", scope: "myMessages" }];
    const regexRules = [{ find: "/^native-marker$/i", replace: "Edition de Classic", onlyIfIncludes: "", scope: "allMessages", id: "fixture-1" }];
    const editedRules = [{ ...regexRules[0], replace: "Édition de Phoenix" }];
    const tag = { name: "hello", message: "Salut {{nom}}, café ?" };
    const editedTag = { ...tag, message: "Version Phoenix {{nom}}" };
    const account = "123456789012345678";
    const channel = "323456789012345678";
    const backup = {
        settings: { plugins: {
            UnitConverter: { myUnits: "metric", enabled: true },
            TextReplace: { stringRules: literalRules, regexRules, classicOption: "keep me" },
            CustomCommands: { enabled: true, tagsList: { hello: tag }, classicOption: "keep me" },
            CustomTimestamps: { enabled: true, formats: {
                cozyFormat: "[Départ] YYYY", sameDayFormat: "[Aujourd’hui à] HH:mm", compactFormat: "HH:mm:ss"
            } },
            GoogleThat: { defaultEngine: "Google", customEngineURL: "https://private.example/" },
            Unrelated: { enabled: true }
        } },
        quickCss: ".keep {}"
    };
    const headers = { Authorization: "Bearer " + authorization, "Content-Type": "application/octet-stream" };
    const putRemote = async (value, previous) => {
        const body = await encryptCloudPayload(key, JSON.stringify(value));
        return request(settingsPath, {
            method: "PUT", headers: { ...headers, "If-Match": previous, "X-Midnightcord-Checksum": await checksumBytes(body) }, body
        });
    };
    const readRemote = async () => {
        const response = await request(settingsPath, { headers });
        const plaintext = await cloudCrypto.decryptCloudPayload(key, new Uint8Array(await response.arrayBuffer()));
        return { backup: JSON.parse(plaintext), revision: response.headers.get("etag") };
    };
    assert.equal((await putRemote(backup, "*")).status, 201);

    const commands = new Map();
    const settings = {};
    const cleanup = [];
    const writes = [];
    const toasts = [];
    const nonces = [];
    const sheets = [];
    const storage = new Map();
    const accountListeners = [];
    let activeAccount = account;
    let loaded = 0;
    let replaceBeforeNextWrite;
    let preSend;
    let cycle = Promise.withResolvers();
    startMidnightcord({
        platform: "windows",
        native: {
            async load(...args) {
                assert.deepEqual(args, [url, sha256]);
                loaded++;
                return 1;
            },
            call(...args) {
                assert.deepEqual(args, [1, "midnightcord_cloud_nonce"]);
                const nonce = randomBytes(12).toString("hex");
                nonces.push(nonce);
                return nonce;
            }
        },
        commands: {
            register(command) {
                commands.set(command.name, command);
                return () => { if (commands.get(command.name) === command) commands.delete(command.name); };
            },
            list: () => [...commands.values()]
        },
        storage: { get: key => storage.get(key), set: (key, value) => storage.set(key, value) },
        settings: { define(schema) {
            for (const [name, spec] of Object.entries(schema)) {
                let value = spec.default;
                Object.defineProperty(settings, name, {
                    get: () => value,
                    ...((spec.type === "select" || spec.type === "text") && { set(next) { value = next; } })
                });
            }
            return settings;
        } },
        messages: { onSend(handler) { preSend = handler; return () => {}; } },
        ui: {
            addComposerButton() {}, addMessageAction() {}, addMessageAccessory() { return () => {}; }, openPage() {}, copy() {},
            currentPlace: () => ({ currentUserId: activeAccount, channelId: channel }),
            toast(value) { toasts.push(value); },
            async showSheet(sheet) {
                if (!sheets.length) assert.equal(loaded, 0);
                sheets.push(sheet);
                return sheet.options.indexOf("Envoyer et recevoir les réglages");
            }
        },
        async fetch(target, init) {
            if (init.method === "PUT" && replaceBeforeNextWrite) {
                await replaceBeforeNextWrite();
                replaceBeforeNextWrite = undefined;
            }
            const response = await transport(target, init);
            const body = await response.text();
            if (init.method === "PUT") {
                assert.equal(Buffer.from(JSON.parse(init.body).data, "base64url").subarray(1, 13).toString("hex"), nonces.at(-1));
                writes.push(response.status);
                if (writes.length === 1) throw new Error("Fixture lost the HTTP response after the Cloud write");
            }
            return { status: response.status, ok: response.ok, text: () => body };
        },
        sleep() {
            const pause = Promise.withResolvers();
            const finished = cycle;
            cycle = Promise.withResolvers();
            finished.resolve(pause.resolve);
            return pause.promise;
        },
        onAccountSwitch(handler) { accountListeners.push(handler); },
        onUnload(handler) { cleanup.push(handler); }
    }, { TextReplace: { enabled: true }, CustomCommands: { enabled: true } }, { url, sha256 });
    t.after(() => cleanup.forEach(handler => handler()));
    assert.equal(loaded, 0);
    const started = cycle.promise;
    await commands.get("midnightcord-cloud-direct").execute("", {
        currentUserId: "123456789012345678", options: { fichier: { data: Buffer.from(key) } }
    });
    let wake = await started;
    assert.equal(loaded, 1);
    assert.equal(sheets.length, 1);
    assert.equal(settings.unitConverterUnits, "metric");
    assert.equal(settings.customTimestampsCozyFormat, "[Départ] YYYY");
    assert.equal(settings.customTimestampsSameDayFormat, "[Aujourd’hui à] HH:mm");
    assert.equal(preSend("draft"), "Edition de Classic");
    const executeTag = () => commands.get("mc-tag-hello").execute("", {
        currentUserId: null, channelId: channel, options: { nom: "Alex" }, reply: assert.fail
    });
    const editTag = body => {
        let reply;
        const output = commands.get("midnightcord-tags").execute("", {
            currentUserId: null, channelId: channel, subcommand: ["edit"], options: { name: "hello", body },
            reply(value) { reply = value; }
        });
        assert.equal(output, undefined);
        assert.match(reply, /modifié/);
    };
    assert.equal(executeTag(), "Salut Alex, café ?");
    assert.equal(writes.length, 0);

    async function nextPoll() {
        const done = cycle.promise;
        wake();
        wake = await done;
    }

    settings.unitConverterUnits = "imperial";
    settings.customTimestampsCozyFormat = "DD/MM/YYYY HH:mm";
    settings.textReplaceRegexRules = JSON.stringify(editedRules, null, 2);
    editTag(editedTag.message);
    assert.equal(preSend("draft"), "Édition de Phoenix");
    assert.equal(executeTag(), "Version Phoenix Alex");
    await nextPoll();
    assert.deepEqual(writes, [200]);
    const savedPlugins = (await readRemote()).backup.settings.plugins;
    assert.equal(savedPlugins.UnitConverter.myUnits, "imperial");
    assert.deepEqual(savedPlugins.TextReplace, { stringRules: literalRules, regexRules: editedRules, classicOption: "keep me" });
    assert.deepEqual(savedPlugins.CustomCommands, { ...backup.settings.plugins.CustomCommands, tagsList: { hello: editedTag } });
    assert.deepEqual(savedPlugins.CustomTimestamps, {
        enabled: true, formats: { ...backup.settings.plugins.CustomTimestamps.formats, cozyFormat: "DD/MM/YYYY HH:mm" }
    });

    settings.unitConverterUnits = "metric";
    settings.customTimestampsCozyFormat = "[Départ] YYYY";
    settings.textReplaceRegexRules = JSON.stringify(regexRules);
    editTag(tag.message);
    await nextPoll();
    assert.deepEqual(writes, [200, 200]);
    assert.deepEqual((await readRemote()).backup, backup);

    settings.googleThatEngine = "Ecosia";
    settings.textReplaceRegexRules = JSON.stringify(editedRules);
    editTag(editedTag.message);
    const racingTag = { ...tag, message: "Modèle concurrent {{nom}}" };
    const racingRules = [{ ...regexRules[0], replace: "Conflit de Classic" }];
    replaceBeforeNextWrite = async () => {
        const { backup, revision } = await readRemote();
        backup.settings.plugins.GoogleThat.defaultEngine = "DuckDuckGo";
        backup.settings.plugins.TextReplace.regexRules = racingRules;
        backup.settings.plugins.CustomCommands.tagsList.hello = racingTag;
        assert.equal((await putRemote(backup, revision)).status, 200);
    };
    await nextPoll();
    assert.deepEqual(writes, [200, 200, 412]);
    await nextPoll();
    assert.deepEqual(writes, [200, 200, 412]);
    assert.equal(settings.googleThatEngine, "Ecosia");
    assert.equal(preSend("draft"), "Édition de Phoenix");
    const concurrent = (await readRemote()).backup.settings.plugins;
    assert.equal(concurrent.GoogleThat.defaultEngine, "DuckDuckGo");
    assert.deepEqual(concurrent.TextReplace.regexRules, racingRules);
    assert.deepEqual(concurrent.CustomCommands.tagsList.hello, racingTag);
    assert.equal(executeTag(), "Version Phoenix Alex");
    assert.equal(new Set(nonces).size, 3);
    assert.match(toasts.at(-1), /modifiés des deux côtés/);

    const incompatible = Array.from({ length: 33 }, (_, index) => ({ find: "draft", replace: String(index) }));
    const current = await readRemote();
    current.backup.settings.plugins.TextReplace.stringRules = incompatible;
    const opaqueTags = { hello: { ...racingTag, unsupportedOption: true } };
    current.backup.settings.plugins.CustomCommands.tagsList = opaqueTags;
    assert.equal((await putRemote(current.backup, current.revision)).status, 200);
    await nextPoll();
    settings.textReplaceStringRules = JSON.stringify([{ ...literalRules[0], replace: "modification locale" }]);
    settings.unitConverterUnits = "imperial";
    await nextPoll();
    assert.deepEqual(writes, [200, 200, 412, 200]);
    const next = (await readRemote()).backup.settings.plugins;
    assert.equal(next.UnitConverter.myUnits, "imperial");
    assert.deepEqual(next.TextReplace.stringRules, incompatible);
    assert.deepEqual(next.CustomCommands.tagsList, opaqueTags);
    assert.equal(executeTag(), "Version Phoenix Alex");
    const previousAlias = commands.get("mc-tag-hello");
    activeAccount = "923456789012345678";
    for (const listener of accountListeners) listener(activeAccount);
    assert.equal(commands.has("mc-tag-hello"), false);
    assert.equal(previousAlias.execute("", { currentUserId: null, channelId: channel, options: { nom: "Alex" }, reply: assert.fail }), undefined);

    const latest = await readRemote();
    latest.backup.settings.plugins.CustomCommands.tagsList = { hello: racingTag };
    assert.equal((await putRemote(latest.backup, latest.revision)).status, 200);
    activeAccount = account;
    for (const listener of accountListeners) listener(activeAccount);
    assert.equal(executeTag(), "Version Phoenix Alex");
    const restarted = cycle.promise;
    await commands.get("midnightcord-cloud-direct").execute("", {
        currentUserId: account, channelId: channel, options: { fichier: { data: Buffer.from(key) } }
    });
    wake = await restarted;
    assert.equal(executeTag(), "Version Phoenix Alex", "the first read preserves a nonempty local list that differs");
    assert.deepEqual((await readRemote()).backup.settings.plugins.CustomCommands.tagsList, { hello: racingTag });
    assert.match(toasts.at(-1), /modifiés des deux côtés/);
    assert.equal(settings.textReplaceStringRules.includes("modification locale"), true);
    assert.ok(toasts.every(value => !value.includes(key) && !value.includes(authorization)));
});

test("native Cloud settings keep setup and selected backup actions bound to the foreground account", async t => {
    const cloud = createCloudKey();
    const accountId = "123456789012345678";
    const otherAccount = "223456789012345678";
    const commands = new Map(), dialogs = [], requests = [], clipboard = [], ended = [];
    let foreground = accountId;
    let mode = "setup";
    const direct = registerSunbirdCloudDirect({
        commands: { register(command) { commands.set(command.name, command); } },
        async fetch(url) {
            requests.push(url);
            return { status: 200, ok: true, text: () => JSON.stringify({ entries: [] }) };
        },
        sleep() { return new Promise(() => {}); },
        ui: {
            currentPlace: () => ({ currentUserId: foreground, channelId: null }),
            toast() {},
            copy(value) { clipboard.push(value); },
            showSheet(sheet) {
                if (mode === "manual") return Promise.resolve(sheet.options.indexOf("Transferts manuels"));
                return new Promise(resolve => dialogs.push({ ...sheet, resolve }));
            }
        }
    }, id => id === accountId, () => true, () => ({}), () => assert.fail("This fixture must not restore settings."));
    t.after(() => direct.stop());
    const unsubscribe = direct.gifTeamsCloudAccess.onSessionEnd(id => ended.push(id));

    const setup = direct.openNativeSettings();
    assert.equal(dialogs.at(-1).title, "Configurer le Cloud");
    dialogs.at(-1).resolve(0);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(dialogs.at(-1).title, "Associer une clé existante");
    foreground = otherAccount;
    dialogs.at(-1).resolve(0);
    await setup;
    assert.deepEqual(clipboard, []);
    assert.deepEqual(requests, []);

    foreground = accountId;
    mode = "manual";
    const data = new TextEncoder().encode(cloud);
    await commands.get("midnightcord-cloud-direct").execute("", { currentUserId: accountId, options: { fichier: { data } } });
    assert.ok(data.every(byte => byte === 0));
    assert.equal(direct.isActive(), true);
    mode = "menu";

    const menu = direct.openNativeSettings();
    assert.equal(dialogs.at(-1).title, "Cloud Midnightcord");
    assert.deepEqual(dialogs.at(-1).options, ["Historique Cloud", "Gérer les sauvegardes Cloud", "Télécharger du Cloud", "Arrêter la synchro Cloud directe", "Fermer"]);
    const dialogCount = dialogs.length;
    await direct.openNativeSettings();
    assert.equal(dialogs.length, dialogCount);
    foreground = otherAccount;
    dialogs.at(-1).resolve(0);
    await menu;
    assert.deepEqual(requests, []);
    assert.deepEqual(ended, []);
    assert.equal(direct.isActive(), false);
    assert.deepEqual(ended, [accountId]);

    foreground = accountId;
    mode = "manual";
    await commands.get("midnightcord-cloud-direct").execute("", {
        currentUserId: accountId, options: { fichier: { data: new TextEncoder().encode(cloud) } }
    });
    mode = "menu";
    const stop = direct.openNativeSettings();
    dialogs.at(-1).resolve(3);
    await stop;
    assert.equal(direct.isActive(), false);
    assert.deepEqual(ended, [accountId, accountId]);
    unsubscribe();
    assert.deepEqual(requests, []);
});

test("the native picker imports only a selected local key while its original account stays active", async () => {
    const accountId = "123456789012345678";
    const otherAccount = "223456789012345678";
    for (const outcome of ["same", "other", "back", "cancel"]) {
        const file = Promise.withResolvers();
        const data = new TextEncoder().encode(createCloudKey());
        const views = [], picks = [];
        let foreground = accountId;
        const direct = registerSunbirdCloudDirect({
            commands: { register() {} },
            async fetch() { assert.fail("Selecting a key for a manual session must not contact the Cloud."); },
            sleep: () => new Promise(() => {}),
            ui: {
                currentPlace: () => ({ currentUserId: foreground, channelId: null }),
                toast() {},
                copy() { assert.fail("Native file selection must not copy a key or a command."); },
                chooseLocalFile(options) { picks.push(options); return file.promise; },
                async showSheet(sheet) {
                    views.push(sheet);
                    if (sheet.title === "Configurer le Cloud") return sheet.options.indexOf("Associer une clé existante");
                    return sheet.options.indexOf("Transferts manuels");
                }
            }
        }, id => id === accountId, () => true, () => ({}), () => assert.fail("No backup was selected."));
        const setup = direct.openNativeSettings();
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(picks, [{ maxBytes: 64 }]);
        assert.equal(views.length, 1);
        if (outcome === "other") foreground = otherAccount;
        if (outcome === "back") {
            foreground = otherAccount;
            direct.stop();
            foreground = accountId;
        }
        file.resolve(outcome === "cancel" ? null : data);
        await setup;
        if (outcome !== "cancel") assert.ok(data.every(byte => byte === 0));
        assert.equal(direct.isActive(), outcome === "same");
        assert.equal(views.length, outcome === "same" ? 2 : 1);
        direct.stop();
    }
});

test("direct Cloud history restores Classic ciphertext and rejects a conflicting remote revision", { timeout: 5000 }, async t => {
    const { request, transport } = await localCloud(t);
    const key = createCloudKey();
    const authorization = await deriveCloudAuthorization(key);
    const headers = { Authorization: "Bearer " + authorization, "Content-Type": "application/octet-stream" };
    const put = async (path, plaintext, previous = "*") => {
        const bytes = await encryptCloudPayload(key, plaintext);
        const response = await request(path, {
            method: "PUT",
            headers: { ...headers, "If-Match": previous, "X-Midnightcord-Checksum": await checksumBytes(bytes) },
            body: bytes
        });
        assert.equal(response.status, previous === "*" ? 201 : 200);
        return { bytes, entry: await response.json() };
    };
    const backup = (units, label) => JSON.stringify({
        settings: { plugins: { UnitConverter: { myUnits: units }, ClassicOnly: { label } } }
    });
    const oldSettings = await put(settingsPath, backup("imperial", "ancienne valeur"));
    await put(settingsPath, backup("metric", "valeur actuelle"), oldSettings.entry.etag);
    const emptyCss = await put(quickCssPath, "");
    await put(quickCssPath, ".fixture { color: red }", emptyCss.entry.etag);

    const account = "123456789012345678";
    let activeAccount = account;
    let css = "";
    let foreground = account;
    let units = "imperial";
    let selectedItem = "settings";
    let syncMode = "Inclure le QuickCSS";
    let confirm;
    let confirmSetup;
    let nextPoll = Promise.withResolvers();
    const commands = new Map();
    const messages = [];
    const views = [];
    const writes = [];
    const registration = registerSunbirdCloudDirect({
        commands: { register(command) { commands.set(command.name, command); } },
        async fetch(url, init) {
            const response = await transport(url, init);
            if (init.method === "PUT") writes.push(response.status);
            const body = await response.text();
            return { status: response.status, ok: response.ok, text: () => body };
        },
        sleep() {
            nextPoll.resolve();
            return new Promise(() => {});
        },
        prepareNonceSource: async () => ({ nonce() { assert.fail("History must reuse the authenticated ciphertext"); } }),
        themes: {
            supported: () => true,
            quickCss: () => css,
            setQuickCss(next, expected) {
                if (css !== expected) return false;
                css = next;
                return true;
            }
        },
        ui: {
            currentPlace: () => ({ currentUserId: foreground, channelId: "223456789012345678" }),
            toast(value) { messages.push(value); },
            async showSheet(sheet) {
                views.push(sheet);
                if (sheet.options.includes(syncMode)) return confirmSetup ? confirmSetup.promise : sheet.options.indexOf(syncMode);
                if (sheet.options.includes("Réglages")) return selectedItem === "settings" ? 0 : 1;
                if (sheet.options.includes("Restaurer")) return confirm ? confirm() : 0;
                return sheet.options.findIndex(label => label.startsWith("v1 "));
            }
        }
    }, id => id === activeAccount, () => true, () => units, (preferences, baseline) => {
        if (units === baseline && preferences.UnitConverter?.myUnits) units = preferences.UnitConverter.myUnits;
    });
    t.after(() => registration.stop());

    confirmSetup = Promise.withResolvers();
    const pendingSetup = commands.get("midnightcord-cloud-direct").execute("", {
        currentUserId: null, channelId: "223456789012345678", options: { fichier: { data: Buffer.from(key) } }
    });
    foreground = "423456789012345678";
    confirmSetup.resolve(1);
    await pendingSetup;
    assert.equal(registration.isActive(), false);
    assert.equal(views.length, 1);
    foreground = account;
    confirmSetup = undefined;

    const start = async () => {
        nextPoll = Promise.withResolvers();
        const rejectedFile = Buffer.from(key);
        await commands.get("midnightcord-cloud-direct").execute("", {
            currentUserId: null, channelId: "323456789012345678", options: { fichier: { data: rejectedFile } }
        });
        assert.ok(rejectedFile.every(byte => byte === 0));
        assert.equal(registration.isActive(), false);
        const selectedFile = Buffer.from(key);
        await commands.get("midnightcord-cloud-direct").execute("", {
            currentUserId: null, channelId: "223456789012345678", options: { fichier: { data: selectedFile } }
        });
        assert.ok(selectedFile.every(byte => byte === 0));
        await nextPoll.promise;
    };
    await start();
    await registration.historyButton.onPress();
    assert.ok(views.at(-1).text.includes("v1"));
    assert.deepEqual(writes, []);

    registration.stop();
    syncMode = "Envoyer et recevoir avec QuickCSS";
    await start();
    assert.equal(units, "metric");
    assert.equal(css, ".fixture { color: red }");
    await registration.historyButton.onPress();
    assert.equal(units, "imperial");
    assert.match(messages.at(-1), /restaurée · v3/);
    const restoredSettings = await request(settingsPath, { headers });
    assert.equal(restoredSettings.headers.get("x-midnightcord-version"), "3");
    assert.deepEqual(Buffer.from(await restoredSettings.arrayBuffer()), Buffer.from(oldSettings.bytes));

    selectedItem = "quickCss";
    await registration.historyButton.onPress();
    assert.equal(css, "");
    const restoredCss = await request(quickCssPath, { headers });
    assert.equal(restoredCss.headers.get("x-midnightcord-version"), "3");
    assert.deepEqual(Buffer.from(await restoredCss.arrayBuffer()), Buffer.from(emptyCss.bytes));

    selectedItem = "settings";
    confirm = async () => {
        await put(settingsPath, backup("metric", "autre appareil"), restoredSettings.headers.get("etag"));
        return 0;
    };
    await registration.historyButton.onPress();
    assert.deepEqual(writes, [200, 200, 412]);
    assert.equal(units, "imperial");
    assert.match(messages.at(-1), /changé sur un autre appareil/);

    confirm = () => {
        activeAccount = "223456789012345678";
        registration.stop();
        return 0;
    };
    await registration.historyButton.onPress();
    assert.deepEqual(writes, [200, 200, 412]);
    assert.ok(messages.every(value => !value.includes(key) && !value.includes(authorization)));
});

test("Sunbird seeds an empty Cloud with confirmed Classic-compatible settings and never replaces an existing backup", { timeout: 5000 }, async t => {
    const { request, transport } = await localCloud(t);
    const account = "123456789012345678";
    let key = createCloudKey();
    let authorization;
    let enabled = false;
    let units = "metric";
    let scope = "Réglages modifiés";
    let confirm = () => 0;
    let cycle = Promise.withResolvers();
    const commands = new Map();
    const screens = [];
    const toasts = [];
    const writes = [];
    const cleanups = [];
    const host = {
        commands: { register(command) { commands.set(command.name, command); } },
        onAccountSwitch() {},
        onUnload(handler) { cleanups.push(handler); },
        sleep() {
            const pause = Promise.withResolvers();
            const finished = cycle;
            cycle = Promise.withResolvers();
            finished.resolve(pause.resolve);
            return pause.promise;
        },
        async fetch(url, init) {
            const response = await transport(url, init);
            if (init.method === "PUT") writes.push({ ifMatch: init.headers["If-Match"], status: response.status });
            const body = await response.text();
            return { status: response.status, ok: response.ok, text: () => body };
        },
        ui: {
            copy() {},
            toast(value) { toasts.push(value); },
            async showSheet(sheet) {
                screens.push(sheet);
                if (sheet.options.includes("Envoyer et recevoir les réglages")) return sheet.options.indexOf("Envoyer et recevoir les réglages");
                if (sheet.options.includes(scope)) return sheet.options.indexOf(scope);
                if (sheet.options.includes("Créer la sauvegarde")) return confirm();
                return -1;
            }
        }
    };
    const module = registerCloudSettingsImport(host, {
        unitConverterEnabled: { title: "Convertisseur", default: false },
        unitConverterUnits: { title: "Unités", default: "imperial" }
    }, {
        get unitConverterEnabled() { return enabled; },
        set unitConverterEnabled(value) { enabled = value; },
        get unitConverterUnits() { return units; },
        set unitConverterUnits(value) { units = value; }
    }, { prepareNonceSource: async () => () => randomBytes(12) });
    t.after(() => cleanups.forEach(cleanup => cleanup()));
    const { onPress: history } = module.buttons.find(button => button.label === "Historique Cloud");
    const { onPress: stop } = module.buttons.find(button => button.label === "Arrêter la synchro Cloud directe");

    const start = async () => {
        authorization = await deriveCloudAuthorization(key);
        const resumed = cycle.promise;
        await commands.get("midnightcord-cloud-direct").execute("", {
            currentUserId: account, options: { fichier: { data: Buffer.from(key) } }
        });
        return resumed;
    };
    async function readSettings() {
        const response = await request(settingsPath, { headers: { Authorization: "Bearer " + authorization } });
        assert.equal(response.status, 200);
        const encrypted = new Uint8Array(await response.arrayBuffer());
        return JSON.parse(await cloudCrypto.decryptCloudPayload(key, encrypted));
    }

    const wake = await start();
    assert.deepEqual(writes, []);
    scope = "Tous les réglages compatibles";
    confirm = () => 1;
    await history();
    assert.match(screens.at(-1).text, /Convertisseur · désactivé/);
    assert.deepEqual(writes, []);

    scope = "Réglages modifiés";
    confirm = () => { units = "imperial"; return 0; };
    await history();
    assert.match(toasts.at(-1), /ont changé pendant l’aperçu/);
    assert.deepEqual(writes, []);

    confirm = () => 0;
    units = "metric";
    await history();
    assert.match(screens.at(-1).text, /Unités · métrique/);
    assert.doesNotMatch(screens.at(-1).text, /Convertisseur · désactivé/);
    assert.deepEqual(writes, [{ ifMatch: "*", status: 201 }]);
    assert.deepEqual(await readSettings(), { settings: { plugins: { UnitConverter: { myUnits: "metric" } } } });

    units = "imperial";
    const updated = cycle.promise;
    wake();
    await updated;
    assert.deepEqual(await readSettings(), { settings: { plugins: { UnitConverter: { myUnits: "imperial" } } } });
    assert.equal(writes[1].status, 200);
    assert.match(writes[1].ifMatch, /^"1-/);

    stop();
    key = createCloudKey();
    units = "metric";
    await start();
    const winningBackup = { settings: { plugins: { UnitConverter: { enabled: true }, ClassicOnly: { enabled: false } } } };
    confirm = async () => {
        const bytes = await encryptCloudPayload(key, JSON.stringify(winningBackup));
        const response = await request(settingsPath, { method: "PUT", headers: {
            Authorization: "Bearer " + authorization,
            "Content-Type": "application/octet-stream",
            "If-Match": "*",
            "X-Midnightcord-Checksum": await checksumBytes(bytes)
        }, body: bytes });
        assert.equal(response.status, 201);
        return 0;
    };
    await history();
    assert.deepEqual(writes[2], { ifMatch: "*", status: 412 });
    assert.match(toasts.at(-1), /changé sur un autre appareil/);
    assert.deepEqual(await readSettings(), winningBackup);
});

test("native Cloud setup privately creates a key and uploads only the confirmed first backup", { timeout: 5000 }, async t => {
    const { request, transport } = await localCloud(t);
    const account = "123456789012345678";
    const otherAccount = "223456789012345678";
    const profileKey = "cloudDirectProfile.v1." + account;
    const protectedKey = "a9".repeat(32);
    const abandonedKey = createCloudKey();
    const key = createCloudKey();
    const authorization = "Bearer " + await deriveCloudAuthorization(key);
    const storage = new Map();
    const copies = [];
    const requests = [];
    const toasts = [];
    const expectedChoices = [];
    const firstCycle = Promise.withResolvers();
    let activeAccount = account;
    let switchAccount;
    let unload;
    let wake;
    let interrupted = true;
    let createKeyCalls = 0;
    let protects = 0;
    let nonces = 0;
    let confirmedBackup = false;
    let units = "metric";

    function assertPrivate(value) {
        const asText = JSON.stringify(value);
        assert.ok(!asText.includes(key) && !asText.includes(abandonedKey));
    }

    const cloud = registerCloudSettingsImport({
        commands: { register() {} },
        onAccountSwitch(fn) { switchAccount = fn; },
        onUnload(fn) { unload = fn; },
        discord: { async me() { return { id: activeAccount }; } },
        storage: {
            get: storage.get.bind(storage),
            set(name, value) { assertPrivate(value); storage.set(name, structuredClone(value)); },
            delete: storage.delete.bind(storage),
            keys: () => [...storage.keys()]
        },
        sleep() {
            const paused = Promise.withResolvers();
            wake = paused.resolve;
            firstCycle.resolve();
            return paused.promise;
        },
        async fetch(url, init) {
            const route = new URL(url).pathname;
            const operation = { method: init.method, route, match: init.headers["If-Match"] };
            requests.push(operation);
            assert.equal(init.headers.Authorization, authorization);
            assertPrivate({ url, init });
            if (init.method === "PUT") {
                assert.equal(confirmedBackup, true);
                assert.equal(route, settingsPath);
                assert.equal(operation.match, "*");
                assert.deepEqual(Object.keys(JSON.parse(init.body)), ["data"]);
            }
            const response = await transport(url, init);
            operation.status = response.status;
            const body = await response.text();
            return { status: response.status, ok: response.ok, text: () => body };
        },
        ui: {
            copy(value) { copies.push(value); },
            toast(value) { assertPrivate(value); toasts.push(value); },
            async showSheet(sheet) {
                assertPrivate(sheet);
                const next = expectedChoices.shift();
                assert.ok(sheet.options.includes(next));
                if (next === "Réglages modifiés" || next === "Créer la sauvegarde") {
                    assert.ok(requests.length > 0);
                    assert.ok(requests.every(({ method }) => method === "GET"));
                    assert.deepEqual(storage.get(profileKey), { mode: "write", protectedKey });
                } else {
                    assert.deepEqual(requests, []);
                    assert.equal(storage.size, 0);
                }
                if (next === "Copier la clé") {
                    assert.deepEqual(copies, []);
                    if (interrupted) {
                        activeAccount = otherAccount;
                        switchAccount(otherAccount);
                    }
                }
                if (next === "J’ai conservé la clé") assert.deepEqual(copies, [key]);
                if (next === "Créer la sauvegarde") {
                    assert.match(sheet.text, /Unités · métrique/);
                    confirmedBackup = true;
                }
                return sheet.options.indexOf(next);
            }
        }
    }, { unitConverterUnits: { title: "Unités", default: "imperial" } }, {
        get unitConverterUnits() { return units; },
        set unitConverterUnits(value) { units = value; }
    }, {
        async createKey(isCurrent) {
            assert.equal(isCurrent(), true);
            assert.equal(activeAccount, account);
            createKeyCalls++;
            return interrupted ? abandonedKey : key;
        },
        async prepareNonceSource() {
            return () => { nonces++; return randomBytes(12); };
        },
        async protect(id, mode, suppliedKey, isCurrent) {
            assert.equal(isCurrent(), true);
            assert.deepEqual([id, mode, suppliedKey], [account, "write", key]);
            protects++;
            return protectedKey;
        },
        async unprotect() { assert.fail("New setup must not read another stored key"); }
    });
    t.after(() => { unload?.(); wake?.(); });
    const setup = cloud.buttons.find(({ label }) => label === "Configurer le Cloud").onPress;

    expectedChoices.push("Créer une clé", "Copier la clé");
    await setup();
    assert.deepEqual(expectedChoices, []);
    assert.deepEqual(copies, []);
    assert.deepEqual(requests, []);
    assert.equal(storage.size, 0);
    assert.equal(protects, 0);

    interrupted = false;
    activeAccount = account;
    switchAccount(account);
    expectedChoices.push("Créer une clé", "Copier la clé", "J’ai conservé la clé", "Envoyer et recevoir les réglages",
        "Reprendre sur ce PC", "Réglages modifiés", "Créer la sauvegarde");
    await setup();
    await firstCycle.promise;
    assert.deepEqual(expectedChoices, []);
    assert.deepEqual(copies, [key]);
    assert.equal(createKeyCalls, 2);
    assert.equal(protects, 1);
    assert.equal(nonces, 1);
    assert.deepEqual(requests.filter(({ method }) => method === "PUT"), [{ method: "PUT", route: settingsPath, match: "*", status: 201 }]);
    const profile = storage.get(profileKey);
    assert.equal(storage.size, 1);
    assert.equal(profile.mode, "write");
    assert.equal(profile.protectedKey, protectedKey);
    assert.ok(profile.checkpoints.settings);
    assert.ok(toasts.some(value => /Première sauvegarde de réglages créée/.test(value)));

    const saved = await request(settingsPath, { headers: { Authorization: authorization } });
    assert.equal(saved.status, 200);
    assert.match(saved.headers.get("etag"), /^"1-/);
    const encrypted = new Uint8Array(await saved.arrayBuffer());
    assert.deepEqual(JSON.parse(await cloudCrypto.decryptCloudPayload(key, encrypted)), {
        settings: { plugins: { UnitConverter: { myUnits: "metric" } } }
    });
});

test("manual direct mode transfers only from Backpack and keeps Classic settings outside the selection", { timeout: 5000 }, async t => {
    const { request, transport } = await localCloud(t);
    const account = "123456789012345678";
    const key = createCloudKey();
    const authorization = "Bearer " + await deriveCloudAuthorization(key);
    const headers = { Authorization: authorization, "Content-Type": "application/octet-stream" };
    const original = {
        settings: { plugins: { UnitConverter: { myUnits: "metric" }, ClassicOnly: { enabled: true } } }
    };
    const bytes = await encryptCloudPayload(key, JSON.stringify(original));
    const stored = await request(settingsPath, { method: "PUT", headers: {
        ...headers, "If-Match": "*", "X-Midnightcord-Checksum": await checksumBytes(bytes)
    }, body: bytes });
    assert.equal(stored.status, 201);
    const initialEntry = await stored.json();

    let units = "imperial";
    let nonceSources = 0;
    let switched;
    let onConfirmation;
    const requests = [];
    const commands = new Map();
    const messages = [];
    const cleanups = [];
    const host = {
        commands: { register(command) { commands.set(command.name, command); } },
        onAccountSwitch(change) { switched = change; },
        onUnload(cleanup) { cleanups.push(cleanup); },
        sleep() { return new Promise(() => {}); },
        async fetch(url, init) {
            const response = await transport(url, init);
            requests.push({ path: new URL(url).pathname, method: init.method, match: init.headers["If-Match"] });
            const body = await response.text();
            return { status: response.status, ok: response.ok, text: () => body };
        },
        ui: {
            copy() {},
            toast(value) { messages.push(value); },
            async showSheet(sheet) {
                for (const label of ["Transferts manuels", "Réglages modifiés"]) {
                    if (sheet.options.includes(label)) return sheet.options.indexOf(label);
                }
                if (sheet.options.includes("Appliquer sur cet appareil") || sheet.options.includes("Confirmer l’envoi")) {
                    onConfirmation?.(sheet);
                    return 0;
                }
                return -1;
            }
        }
    };
    const module = registerCloudSettingsImport(host, {
        unitConverterUnits: { title: "Unités", default: "metric" }
    }, {
        get unitConverterUnits() { return units; },
        set unitConverterUnits(value) { units = value; }
    }, { prepareNonceSource: async () => { nonceSources++; return () => randomBytes(12); } });
    t.after(() => cleanups.forEach(cleanup => cleanup()));
    assert.equal(module.buttons.some(button => button.label === "Télécharger du Cloud"), false);
    await commands.get("midnightcord-cloud-direct").execute("", {
        currentUserId: account, options: { fichier: { data: Buffer.from(key) } }
    });
    assert.deepEqual(requests, []);
    assert.equal(units, "imperial");
    assert.equal(nonceSources, 0);

    const { onPress: receive } = module.buttons.find(button => button.label === "Télécharger du Cloud");
    const { onPress: send } = module.buttons.find(button => button.label === "Envoyer vers le Cloud");
    onConfirmation = sheet => {
        assert.match(sheet.title, /v1/);
        assert.match(sheet.text, /Unités · impérial → métrique/);
    };
    await receive();
    assert.equal(units, "metric");
    assert.deepEqual(requests.map(({ path, method }) => [method, path]), [
        ["GET", manifestPath], ["GET", settingsPath], ["GET", manifestPath]
    ]);
    assert.equal(nonceSources, 0);

    units = "imperial";
    onConfirmation = sheet => {
        assert.match(sheet.text, /Cloud est la v1/);
        assert.match(sheet.text, /Unités · impérial/);
    };
    await send();
    assert.equal(nonceSources, 1);
    assert.deepEqual(requests.at(-1), { path: settingsPath, method: "PUT", match: initialEntry.etag });
    const response = await request(settingsPath, { headers });
    const plaintext = await cloudCrypto.decryptCloudPayload(key, new Uint8Array(await response.arrayBuffer()));
    assert.deepEqual(JSON.parse(plaintext), {
        settings: { plugins: { UnitConverter: { myUnits: "imperial" }, ClassicOnly: { enabled: true } } }
    });
    assert.equal(response.headers.get("x-midnightcord-version"), "2");

    units = "metric";
    onConfirmation = () => switched("223456789012345678");
    await receive();
    assert.equal(units, "metric");
    assert.equal(module.buttons.some(button => button.label === "Télécharger du Cloud"), false);
    const requestCount = requests.length;
    await send();
    assert.equal(requests.length, requestCount);
    assert.ok(messages.every(value => !value.includes(key) && !value.includes(authorization)));
});

test("native manual receive resolves a bidirectional conflict and records the reviewed revision before automatic sync resumes", { timeout: 5000 }, async t => {
    const { request, transport } = await localCloud(t);
    const account = "123456789012345678";
    const second = "223456789012345678";
    const key = createCloudKey();
    const profileKey = "cloudDirectProfile.v1." + account;
    const storage = new Map(), commands = new Map(), requests = [], dialogs = [], cleanups = [], sleepers = [];
    const waiting = new Map();
    const backup = engine => JSON.stringify({ settings: { plugins: { GoogleThat: { defaultEngine: engine }, ClassicOnly: { enabled: true } } } });
    const headers = { Authorization: "Bearer " + await deriveCloudAuthorization(key), "Content-Type": "application/octet-stream" };
    async function put(path, text, match = "*") {
        const body = await encryptCloudPayload(key, text);
        const response = await request(path, { method: "PUT", headers: {
            ...headers, "If-Match": match, "X-Midnightcord-Checksum": await checksumBytes(body)
        }, body });
        assert.equal(response.status, match === "*" ? 201 : 200);
        return response.json();
    }

    let remoteSettings = await put(settingsPath, backup("Google"));
    let remoteCss = await put(quickCssPath, ".base {}");
    let foreground = account, localEngine = "Google", localCss = ".base {}", choice = "Réglages";
    let review = () => Promise.resolve(0);
    const cycle = index => sleepers[index] ? Promise.resolve() : new Promise(resolve => waiting.set(index, resolve));
    t.after(() => {
        cleanups.forEach(cleanup => cleanup());
        sleepers.forEach(wake => wake());
    });
    const module = registerCloudSettingsImport({
        commands: { register(command) { commands.set(command.name, command); } },
        onAccountSwitch() {},
        onUnload(close) { cleanups.push(close); },
        discord: { async me() { return { id: foreground }; } },
        storage: {
            get: storage.get.bind(storage), set: (name, value) => storage.set(name, structuredClone(value)),
            delete: storage.delete.bind(storage), keys: () => [...storage.keys()]
        },
        sleep() {
            return new Promise(resolve => {
                const index = sleepers.push(resolve) - 1;
                waiting.get(index)?.();
                waiting.delete(index);
            });
        },
        async fetch(url, init) {
            requests.push({ path: new URL(url).pathname, method: init.method, match: init.headers["If-Match"] });
            const response = await transport(url, init);
            const body = await response.text();
            return { status: response.status, ok: response.ok, text: () => body };
        },
        themes: {
            supported: () => true,
            quickCss: () => localCss,
            setQuickCss(value, expected) {
                assert.equal(expected, localCss);
                localCss = value;
                return true;
            }
        },
        ui: {
            currentPlace: () => ({ currentUserId: foreground }),
            toast() {},
            copy() {},
            async showSheet(sheet) {
                dialogs.push(sheet);
                for (const label of ["Envoyer et recevoir avec QuickCSS", "Reprendre sur ce PC", "Télécharger du Cloud", choice]) {
                    if (sheet.options.includes(label)) return sheet.options.indexOf(label);
                }
                assert.equal(sheet.options[0], "Appliquer sur cet appareil");
                return review(sheet);
            }
        }
    }, { googleThatEngine: { title: "Moteur de recherche" } }, {
        get googleThatEngine() { return localEngine; },
        set googleThatEngine(value) { localEngine = value; }
    }, {
        prepareNonceSource: async () => () => randomBytes(12),
        async protect() { return "a9".repeat(32); },
        async unprotect() { return key; }
    });
    await commands.get("midnightcord-cloud-direct").execute("", {
        currentUserId: account, options: { fichier: { data: Buffer.from(key) } }
    });
    await cycle(0);
    assert.equal(storage.get(profileKey).mode, "writeCss");
    assert.ok(module.buttons.some(button => button.label === "Télécharger du Cloud"));

    localEngine = "Bing";
    localCss = ".local {}";
    remoteSettings = await put(settingsPath, backup("Yahoo"), remoteSettings.etag);
    remoteCss = await put(quickCssPath, ".remote {}", remoteCss.etag);
    sleepers[0]();
    await cycle(1);
    assert.deepEqual([localEngine, localCss], ["Bing", ".local {}"]);
    assert.equal(requests.some(entry => entry.method === "PUT"), false);

    const selectedButton = module.buttons.find(button => button.label === "Télécharger du Cloud");
    foreground = second;
    const sent = requests.length;
    await selectedButton.onPress();
    assert.equal(requests.length, sent);
    foreground = account;
    review = async sheet => {
        assert.equal(sheet.title, "Réglages Cloud · v2");
        assert.match(sheet.text, /Bing → Yahoo/);
        foreground = second;
        return 0;
    };
    await module.openCloudSettings();
    assert.deepEqual([localEngine, localCss], ["Bing", ".local {}"]);
    foreground = account;
    review = async () => 0;
    await module.openCloudSettings();
    assert.deepEqual([localEngine, localCss], ["Yahoo", ".local {}"]);
    assert.match(dialogs.at(-1).title, /Réglages Cloud · v2/);

    // The conflict is resolved now, even when another device saves before the next background cycle.
    remoteSettings = await put(settingsPath, backup("Ecosia"), remoteSettings.etag);
    sleepers[1]();
    await cycle(2);
    assert.deepEqual([localEngine, localCss], ["Ecosia", ".local {}"]);
    choice = "QuickCSS";
    await selectedButton.onPress();
    assert.equal(localCss, ".remote {}");
    assert.equal(requests.some(entry => entry.method === "PUT"), false);

    remoteCss = await put(quickCssPath, ".updated {}", remoteCss.etag);
    sleepers[2]();
    await cycle(3);
    assert.equal(localCss, ".updated {}");
    assert.equal(requests.some(entry => entry.method === "PUT"), false);

    localEngine = "Bing";
    sleepers[3]();
    await cycle(4);
    assert.deepEqual(requests.filter(entry => entry.method === "PUT"),
        [{ path: settingsPath, method: "PUT", match: remoteSettings.etag }]);
    const response = await request(settingsPath, { headers });
    assert.equal(await cloudCrypto.decryptCloudPayload(key, new Uint8Array(await response.arrayBuffer())), backup("Bing"));
});

test("send-only Cloud publishes later getter-only changes and preserves local and remote settings", { timeout: 5000 }, async t => {
    const { request, transport } = await localCloud(t);
    const account = "123456789012345678";
    const key = createCloudKey();
    const headers = { Authorization: "Bearer " + await deriveCloudAuthorization(key), "Content-Type": "application/octet-stream" };
    const original = {
        settings: {
            enabledThemes: ["fixture.theme.css"],
            plugins: { UnitConverter: { myUnits: "metric" }, GoogleThat: { defaultEngine: "DuckDuckGo" },
                ViewIcons: { format: "webp" }, Unindent: { enabled: true, classicOption: "keep me" },
                NotificationVolume: { notificationVolume: 50, classicOption: "keep volume options" },
                ClassicOnly: { enabled: true } }
        }
    };
    const put = async (path, text, match = "*") => {
        const bytes = await encryptCloudPayload(key, text);
        const response = await request(path, { method: "PUT", headers: {
            ...headers, "If-Match": match, "X-Midnightcord-Checksum": await checksumBytes(bytes)
        }, body: bytes });
        assert.equal(response.status, match === "*" ? 201 : 200);
        return response.json();
    };
    const read = async path => {
        const response = await request(path, { headers });
        assert.equal(response.status, 200);
        const text = await cloudCrypto.decryptCloudPayload(key, new Uint8Array(await response.arrayBuffer()));
        return { text, etag: response.headers.get("etag") };
    };
    await put(settingsPath, JSON.stringify(original));
    await put(quickCssPath, ".remote {}");

    let units = "imperial";
    let engine = "Google";
    let iconFormat = "png";
    let unindentEnabled = true;
    let notificationVolume = 70;
    let lateEnabled;
    let unregistered = false;
    let firstManifest = true;
    let editWhileSealing;
    let css = ".local {}";
    let cycle = Promise.withResolvers();
    const setters = [];
    const writes = [];
    const messages = [];
    const cleanups = [];
    const commands = new Map();
    const module = registerCloudSettingsImport({
        commands: { register(command) { commands.set(command.name, command); } },
        onAccountSwitch() {},
        onUnload(handler) { cleanups.push(handler); },
        sleep() {
            const pause = Promise.withResolvers();
            const waiting = cycle;
            cycle = Promise.withResolvers();
            waiting.resolve(pause.resolve);
            return pause.promise;
        },
        async fetch(url, init) {
            const response = await transport(url, init);
            const path = new URL(url).pathname;
            if (path === manifestPath && firstManifest) {
                firstManifest = false;
                iconFormat = "jpg";
            }
            if (init.method === "PUT") writes.push({ path, status: response.status });
            const body = await response.text();
            return { status: response.status, ok: response.ok, text: () => body };
        },
        themes: { quickCss: () => css },
        ui: {
            async showSheet(sheet) { return sheet.options.indexOf("Envoyer uniquement, avec QuickCSS"); },
            toast(value) { messages.push(value); },
            copy() {}
        }
    }, {
        unitConverterUnits: { title: "Unités", default: "imperial" },
        googleThatEngine: { title: "Moteur de recherche", default: "Google" },
        viewIconsFormat: { title: "Format d’image", default: "png" },
        unindentEnabled: { title: "Désindenter", default: false },
        secretGuardEnabled: { title: "Détecter les secrets", default: false }
    }, {
        get unitConverterUnits() { return units; },
        set unitConverterUnits(value) { units = value; setters.push("units"); },
        get googleThatEngine() { return engine; },
        set googleThatEngine(value) { engine = value; setters.push("engine"); },
        get viewIconsFormat() { return iconFormat; },
        set viewIconsFormat(value) { iconFormat = value; setters.push("icons"); },
        get unindentEnabled() { return unindentEnabled; },
        get secretGuardEnabled() { return lateEnabled; },
        get pinIconEnabled() { return unregistered; }
    }, { prepareNonceSource: async () => () => {
        const edit = editWhileSealing;
        editWhileSealing = undefined;
        edit?.();
        return randomBytes(12);
    } }, undefined, {
        sunbirdNotificationVolume: { title: "Volume des notifications", default: 100, read: () => notificationVolume }
    });
    t.after(() => cleanups.forEach(cleanup => cleanup()));

    const started = cycle.promise;
    await commands.get("midnightcord-cloud-direct").execute("", {
        currentUserId: account, options: { fichier: { data: Buffer.from(key) } }
    });
    let wake = await started;
    const advance = async () => {
        const waiting = cycle.promise;
        wake();
        wake = await waiting;
    };
    assert.deepEqual(setters, []);
    assert.deepEqual(writes, []);
    assert.equal(units, "imperial");
    assert.equal(engine, "Google");
    assert.equal(iconFormat, "jpg");
    assert.equal(css, ".local {}");
    assert.ok(messages.some(value => /avant la première vérification/.test(value)));
    assert.equal(module.readThemeSelection(), undefined);
    assert.ok(module.buttons.some(button => button.label === "Envoyer vers le Cloud"));
    assert.ok(!module.buttons.some(button => button.label === "Télécharger du Cloud"));

    lateEnabled = true;
    unregistered = true;
    await advance();
    assert.deepEqual(writes, [], "a newly readable or unregistered field is not an edit");

    engine = "Ecosia";
    unindentEnabled = false;
    editWhileSealing = () => { engine = "Bing"; unindentEnabled = true; };
    await advance();
    assert.equal(editWhileSealing, undefined);
    assert.deepEqual(writes, [], "changed native settings must not reach the Cloud as stale ciphertext");
    assert.deepEqual(JSON.parse((await read(settingsPath)).text), original);

    engine = "Ecosia";
    unindentEnabled = false;
    notificationVolume = 42;
    lateEnabled = false;
    css = ".local two {}";
    await advance();
    assert.deepEqual(writes, [{ path: settingsPath, status: 200 }, { path: quickCssPath, status: 200 }]);
    const settings = await read(settingsPath);
    const quickCss = await read(quickCssPath);
    assert.deepEqual(JSON.parse(settings.text), {
        settings: {
            ...original.settings,
            plugins: {
                ...original.settings.plugins,
                GoogleThat: { defaultEngine: "Ecosia" },
                Unindent: { enabled: false, classicOption: "keep me" },
                NotificationVolume: { notificationVolume: 42, classicOption: "keep volume options" },
                SecretGuard: { enabled: false }
            }
        }
    });
    assert.equal(quickCss.text, ".local two {}");
    assert.deepEqual(setters, []);

    notificationVolume = undefined;
    engine = "Bing";
    css = ".local conflict {}";
    const competing = JSON.parse(settings.text);
    competing.settings.plugins.GoogleThat.defaultEngine = "Google";
    const competingSettings = await put(settingsPath, JSON.stringify(competing), settings.etag);
    const competingCss = await put(quickCssPath, ".remote conflict {}", quickCss.etag);
    await advance();
    assert.equal(writes.length, 2);
    assert.equal(engine, "Bing");
    assert.equal(css, ".local conflict {}");
    assert.deepEqual(JSON.parse((await read(settingsPath)).text), competing);
    assert.equal((await read(quickCssPath)).text, ".remote conflict {}");
    assert.ok(messages.some(value => /des deux côtés/.test(value)));

    for (const [path, entry] of [[settingsPath, competingSettings], [quickCssPath, competingCss]]) {
        assert.equal((await request(path, { method: "DELETE", headers: { ...headers, "If-Match": entry.etag } })).status, 204);
    }
    engine = "Yahoo";
    css = ".next local {}";
    await advance();
    assert.equal(writes.length, 2);
    assert.equal((await request(settingsPath, { headers })).status, 404);
    assert.equal((await request(quickCssPath, { headers })).status, 404);

    await put(settingsPath, JSON.stringify(original));
    await advance();
    assert.equal(writes.length, 2, "an independently recreated backup establishes a new baseline");
    unindentEnabled = true;
    await advance();
    assert.equal(writes.length, 2, "equal values converge without uploading");
    unindentEnabled = false;
    await advance();
    assert.deepEqual(writes.at(-1), { path: settingsPath, status: 200 });
    assert.equal(writes.length, 3);
    assert.deepEqual(JSON.parse((await read(settingsPath)).text), {
        settings: { ...original.settings, plugins: { ...original.settings.plugins, Unindent: { enabled: false, classicOption: "keep me" } } }
    });
    assert.deepEqual(setters, []);
});

test("remembered send-only Cloud resumes local edits and retains both conflicts across cold restarts", { timeout: 5000 }, async t => {
    const { request, transport } = await localCloud(t);
    const account = "123456789012345678";
    const otherAccount = "223456789012345678";
    const profileKey = "cloudDirectProfile.v1." + account;
    const protectedKey = "a7".repeat(32);
    const key = createCloudKey();
    const headers = { Authorization: "Bearer " + await deriveCloudAuthorization(key), "Content-Type": "application/octet-stream" };
    const storage = new Map();
    const writes = [];
    const toasts = [];
    const cleanups = [];
    let unlocks = 0;
    let cssApplications = 0;
    let activeAccount = account;
    let switchOnNextNonce = false;
    let editOnNextNonce = false;
    let editAfterCreation = false;
    let unindentEnabled = true;
    let engine = "Google";
    let css = ".baseline {}";

    const backup = (enabled, defaultEngine) => ({
        settings: {
            enabledThemes: ["classic.theme.css"],
            plugins: { Unindent: { enabled, classicOnly: true }, GoogleThat: { defaultEngine } }
        }
    });
    const put = async (path, text, match = "*") => {
        const bytes = await encryptCloudPayload(key, text);
        const response = await request(path, { method: "PUT", headers: {
            ...headers, "If-Match": match, "X-Midnightcord-Checksum": await checksumBytes(bytes)
        }, body: bytes });
        assert.equal(response.status, match === "*" ? 201 : 200);
        return response.json();
    };
    const read = async path => {
        const response = await request(path, { headers });
        assert.equal(response.status, 200);
        const text = await cloudCrypto.decryptCloudPayload(key, new Uint8Array(await response.arrayBuffer()));
        return { text, etag: response.headers.get("etag") };
    };
    t.after(() => cleanups.forEach(close => close()));

    async function startClient(restarting = false) {
        const commands = new Map();
        let nextCycle = Promise.withResolvers();
        const firstCycle = nextCycle.promise;
        let unload;
        let wake;
        let closed = false;
        const close = () => {
            if (closed) return;
            closed = true;
            unload?.();
            wake?.();
        };
        cleanups.push(close);

        const module = registerCloudSettingsImport({
            commands: { register(command) { commands.set(command.name, command); } },
            onAccountSwitch() {},
            onUnload(fn) { unload = fn; },
            discord: { async me() { return { id: activeAccount }; } },
            storage: {
                get: storage.get.bind(storage), set: (name, value) => storage.set(name, structuredClone(value)),
                delete: storage.delete.bind(storage), keys: () => [...storage.keys()]
            },
            sleep() {
                const sleeping = Promise.withResolvers();
                const waiters = nextCycle;
                nextCycle = Promise.withResolvers();
                waiters.resolve(sleeping.resolve);
                return sleeping.promise;
            },
            async fetch(url, init) {
                const write = init.method === "PUT" ? { path: new URL(url).pathname, match: init.headers["If-Match"] } : undefined;
                if (write) writes.push(write);
                const response = await transport(url, init);
                if (write) write.status = response.status;
                const body = await response.text();
                if (editAfterCreation && write?.path === settingsPath && write.match === "*" && response.status === 201) {
                    editAfterCreation = false;
                    unindentEnabled = false;
                }
                return { status: response.status, ok: response.ok, text: () => body };
            },
            themes: { quickCss: () => css, setQuickCss() { cssApplications++; return false; } },
            ui: {
                copy() {},
                toast(value) { toasts.push(value); },
                async showSheet(sheet) {
                    if (editAfterCreation) {
                        return sheet.options.findIndex(value => ["Réglages", "Tous les réglages compatibles", "Créer la sauvegarde"].includes(value));
                    }
                    assert.equal(restarting, false, "Cold resume must not prompt for revised consent");
                    return sheet.options.findIndex(value => value === "Envoyer uniquement, avec QuickCSS" || value === "Reprendre sur ce PC");
                }
            }
        }, {
            unindentEnabled: { title: "Désindenter", default: true },
            googleThatEngine: { title: "Moteur de recherche", default: "Google" }
        }, {
            get unindentEnabled() { return unindentEnabled; },
            get googleThatEngine() { return engine; }
        }, {
            prepareNonceSource: async () => () => {
                if (switchOnNextNonce) {
                    switchOnNextNonce = false;
                    activeAccount = otherAccount;
                }
                if (editOnNextNonce) {
                    editOnNextNonce = false;
                    engine = "Google";
                }
                return randomBytes(12);
            },
            async protect(id, mode, supplied, active) {
                assert.equal(restarting, false);
                assert.equal(id, account);
                assert.equal(mode, "pushCss");
                assert.equal(supplied, key);
                assert.equal(active(), true);
                return protectedKey;
            },
            async unprotect(id, mode, supplied, active) {
                assert.equal(restarting, true);
                assert.equal(id, account);
                assert.equal(mode, "pushCss");
                assert.equal(supplied, protectedKey);
                assert.equal(active(), true);
                unlocks++;
                return key;
            }
        });

        if (!restarting) {
            await commands.get("midnightcord-cloud-direct").execute("", {
                currentUserId: account, options: { fichier: { data: Buffer.from(key) } }
            });
        }
        wake = await firstCycle;
        assert.equal(module.readThemeSelection(), undefined);
        return {
            close,
            history: module.buttons.find(button => button.label === "Historique Cloud").onPress,
            async advance() {
                const waiting = nextCycle.promise;
                wake();
                wake = await waiting;
            }
        };
    }

    const originalSettings = await put(settingsPath, JSON.stringify(backup(true, "DuckDuckGo")));
    const originalCss = await put(quickCssPath, css);
    const first = await startClient();
    assert.deepEqual(writes, []);
    const originalProfile = storage.get(profileKey);
    assert.equal(originalProfile.protectedKey, protectedKey);
    assert.equal(originalProfile.mode, "pushCss");
    assert.deepEqual(Object.keys(originalProfile.checkpoints).sort(), ["quickCss", "settings"]);
    assert.doesNotMatch(JSON.stringify(originalProfile.checkpoints), /DuckDuckGo|baseline|mcc1-/);
    first.close();

    unindentEnabled = false;
    css = ".local after restart {}";
    const unrelatedEdit = await put(settingsPath, JSON.stringify(backup(true, "Ecosia")), originalSettings.etag);
    // Simulate the account changing during encryption, before the account-switch event reaches the plugin.
    switchOnNextNonce = true;
    const second = await startClient(true);
    assert.equal(unlocks, 1);
    assert.equal(activeAccount, otherAccount);
    assert.deepEqual(writes, [], "Neither upload may reach the transport after the active account changes");
    assert.equal((await read(settingsPath)).etag, unrelatedEdit.etag);
    assert.equal((await read(quickCssPath)).etag, originalCss.etag);

    activeAccount = account;
    await second.advance();
    assert.deepEqual(writes, [
        { path: settingsPath, match: unrelatedEdit.etag, status: 200 },
        { path: quickCssPath, match: originalCss.etag, status: 200 }
    ]);
    const afterRestartSettings = await read(settingsPath);
    const afterRestartCss = await read(quickCssPath);
    assert.deepEqual(JSON.parse(afterRestartSettings.text), backup(false, "Ecosia"));
    assert.equal(afterRestartCss.text, css);
    assert.equal(engine, "Google");

    engine = "Bing";
    editOnNextNonce = true;
    await second.advance();
    assert.equal(editOnNextNonce, false);
    assert.equal(writes.length, 2, "a superseded remembered upload must not reach the transport");
    assert.equal((await read(settingsPath)).etag, afterRestartSettings.etag);
    assert.equal(engine, "Google");

    engine = "Bing";
    css = ".local conflict {}";
    const conflictSettings = await put(settingsPath, JSON.stringify(backup(false, "Yahoo")), afterRestartSettings.etag);
    const conflictCss = await put(quickCssPath, ".remote conflict {}", afterRestartCss.etag);
    await second.advance();
    assert.equal(writes.length, 2);
    assert.ok(toasts.some(value => /des deux côtés/.test(value)));
    assert.ok(toasts.some(value => /QuickCSS a divergé/.test(value)));
    second.close();

    // The remote values return to their pre-conflict baselines while Midnightcord is off.
    // Sticky conflicts still require a deliberate resolution instead of sending the next edit.
    engine = "DuckDuckGo";
    css = ".local later {}";
    const resetSettings = await put(settingsPath, afterRestartSettings.text, conflictSettings.etag);
    const resetCss = await put(quickCssPath, afterRestartCss.text, conflictCss.etag);
    const third = await startClient(true);
    assert.equal(unlocks, 2);
    assert.equal(writes.length, 2);
    assert.equal((await read(settingsPath)).etag, resetSettings.etag);
    assert.equal((await read(quickCssPath)).etag, resetCss.etag);
    assert.equal(engine, "DuckDuckGo");
    assert.equal(css, ".local later {}");

    for (const [path, entry] of [[settingsPath, resetSettings], [quickCssPath, resetCss]]) {
        assert.equal((await request(path, { method: "DELETE", headers: { ...headers, "If-Match": entry.etag } })).status, 204);
    }
    await third.advance();
    assert.deepEqual(storage.get(profileKey), { mode: "pushCss", protectedKey });
    third.close();

    unindentEnabled = true;
    css = ".local after deletion {}";
    const fourth = await startClient(true);
    assert.equal(unlocks, 3);
    assert.equal(writes.length, 2);
    assert.equal(cssApplications, 0);
    assert.equal((await request(settingsPath, { headers })).status, 404);
    assert.equal((await request(quickCssPath, { headers })).status, 404);

    // The user's next edit lands after the server accepted the confirmed first upload.
    // A cold resume must compare it to the sent snapshot instead of taking it as a new baseline.
    editAfterCreation = true;
    await fourth.history();
    assert.equal(editAfterCreation, false);
    assert.equal(unindentEnabled, false);
    assert.deepEqual(writes.slice(2), [{ path: settingsPath, match: "*", status: 201 }]);
    const firstUpload = await read(settingsPath);
    assert.deepEqual(JSON.parse(firstUpload.text), {
        settings: { plugins: { Unindent: { enabled: true }, GoogleThat: { defaultEngine: engine } } }
    });
    assert.ok(storage.get(profileKey).checkpoints.settings);
    fourth.close();

    await startClient(true);
    assert.equal(unlocks, 4);
    assert.deepEqual(writes.slice(2), [
        { path: settingsPath, match: "*", status: 201 },
        { path: settingsPath, match: firstUpload.etag, status: 200 }
    ]);
    assert.deepEqual(JSON.parse((await read(settingsPath)).text), {
        settings: { plugins: { Unindent: { enabled: false }, GoogleThat: { defaultEngine: engine } } }
    });
    assert.equal((await request(quickCssPath, { headers })).status, 404);
});

test("remembered bidirectional settings resume both directions and preserve conflicts across cold starts", { timeout: 5000 }, async t => {
    const { request, transport } = await localCloud(t);
    const account = "123456789012345678";
    const profileKey = "cloudDirectProfile.v1." + account;
    const protectedKey = "a9".repeat(32);
    const key = createCloudKey();
    const headers = { Authorization: "Bearer " + await deriveCloudAuthorization(key), "Content-Type": "application/octet-stream" };
    const storage = new Map();
    const writes = [];
    const applied = [];
    const toasts = [];
    const cleanups = [];
    let unlocks = 0;
    const local = { units: "imperial", engine: "Google", format: "png", enabled: false };
    const definitions = {
        unitConverterUnits: { title: "Unités" },
        googleThatEngine: { title: "Moteur de recherche" },
        viewIconsFormat: { title: "Format des avatars" },
        unindentEnabled: { title: "Désindenter" }
    };
    const settings = {
        get unitConverterUnits() { return local.units; },
        set unitConverterUnits(value) { local.units = value; applied.push("units"); },
        get googleThatEngine() { return local.engine; },
        set googleThatEngine(value) { local.engine = value; applied.push("engine"); },
        get viewIconsFormat() { return local.format; },
        set viewIconsFormat(value) { local.format = value; applied.push("format"); },
        get unindentEnabled() { return local.enabled; }
    };
    const backup = ({ units, engine, format, enabled }) => ({
        settings: { plugins: {
            UnitConverter: { myUnits: units }, GoogleThat: { defaultEngine: engine }, ViewIcons: { format },
            Unindent: { enabled, classicOnly: true }, ClassicOnly: { enabled: true }
        } }
    });
    async function put(values, etag = "*") {
        const body = await encryptCloudPayload(key, JSON.stringify(backup(values)));
        const response = await request(settingsPath, { method: "PUT", headers: {
            ...headers, "If-Match": etag, "X-Midnightcord-Checksum": await checksumBytes(body)
        }, body });
        assert.equal(response.status, etag === "*" ? 201 : 200);
        return response.json();
    }
    async function assertRemote(values) {
        const response = await request(settingsPath, { headers });
        assert.equal(response.status, 200);
        const text = await cloudCrypto.decryptCloudPayload(key, new Uint8Array(await response.arrayBuffer()));
        assert.deepEqual(JSON.parse(text), backup(values));
        return response.headers.get("etag");
    }
    t.after(() => cleanups.forEach(close => close()));

    async function startClient(fresh = false) {
        const commands = new Map();
        const firstCycle = Promise.withResolvers();
        let resume;
        let unload;
        const close = () => { unload?.(); unload = undefined; resume?.(); };
        cleanups.push(close);
        registerCloudSettingsImport({
            commands: { register(command) { commands.set(command.name, command); } },
            onAccountSwitch() {},
            onUnload(fn) { unload = fn; },
            discord: { async me() { return { id: account }; } },
            storage: {
                get: storage.get.bind(storage), set: (name, value) => storage.set(name, structuredClone(value)),
                delete: storage.delete.bind(storage), keys: () => [...storage.keys()]
            },
            sleep() {
                const paused = Promise.withResolvers();
                resume = paused.resolve;
                firstCycle.resolve();
                return paused.promise;
            },
            async fetch(url, init) {
                assert.ok([manifestPath, settingsPath].includes(new URL(url).pathname));
                const write = init.method === "PUT" ? { match: init.headers["If-Match"] } : undefined;
                if (write) writes.push(write);
                const response = await transport(url, init);
                if (write) write.status = response.status;
                const body = await response.text();
                return { status: response.status, ok: response.ok, text: () => body };
            },
            ui: {
                copy() {},
                toast(value) { toasts.push(value); },
                async showSheet(sheet) {
                    assert.equal(fresh, true, "Cold resume must not prompt for consent");
                    return sheet.options.findIndex(value => value === "Envoyer et recevoir les réglages" || value === "Reprendre sur ce PC");
                }
            }
        }, definitions, settings, {
            prepareNonceSource: async () => () => randomBytes(12),
            async protect(id, mode, supplied, active) {
                assert.deepEqual([fresh, id, mode, supplied, active()], [true, account, "write", key, true]);
                return protectedKey;
            },
            async unprotect(id, mode, supplied, active) {
                assert.deepEqual([fresh, id, mode, supplied, active()], [false, account, "write", protectedKey, true]);
                unlocks++;
                return key;
            }
        });
        if (fresh) {
            await commands.get("midnightcord-cloud-direct").execute("", {
                currentUserId: account, options: { fichier: { data: Buffer.from(key) } }
            });
        }
        await firstCycle.promise;
        return close;
    }

    let remote = { units: "metric", engine: "DuckDuckGo", format: "webp", enabled: true };
    const initial = await put(remote);
    const closeInitial = await startClient(true);
    assert.deepEqual(local, { ...remote, enabled: false });
    assert.deepEqual(applied.toSorted(), ["engine", "format", "units"]);
    assert.deepEqual(writes, []);
    assert.equal(storage.get(profileKey).mode, "write");
    assert.ok(storage.get(profileKey).checkpoints.settings);
    assert.equal(storage.get(profileKey).checkpoints.quickCss, undefined);
    closeInitial();

    local.format = "png";
    local.enabled = true;
    remote = { ...remote, units: "imperial", enabled: false };
    const remoteOnly = await put(remote, initial.etag);
    applied.length = 0;
    const closeResume = await startClient();
    assert.deepEqual(applied, ["units"]);
    assert.deepEqual(writes, [{ match: remoteOnly.etag, status: 200 }]);
    remote = { ...remote, format: "png" };
    const afterMerge = await assertRemote(remote);
    assert.deepEqual(local, { ...remote, enabled: true });
    closeResume();

    // Neither side of the previous merge should be replayed after a reload.
    applied.length = 0;
    const closeUnchanged = await startClient();
    assert.deepEqual(applied, []);
    assert.deepEqual(writes, [{ match: remoteOnly.etag, status: 200 }]);
    assert.equal(await assertRemote(remote), afterMerge);
    closeUnchanged();

    local.engine = "Bing";
    const conflicting = await put({ ...remote, engine: "Yahoo" }, afterMerge);
    applied.length = 0;
    const closeConflict = await startClient();
    assert.deepEqual(applied, []);
    assert.equal(writes.length, 1);
    assert.equal(local.engine, "Bing");
    assert.ok(toasts.some(value => /des deux côtés/.test(value)));
    assert.equal(await assertRemote({ ...remote, engine: "Yahoo" }), conflicting.etag);
    closeConflict();

    local.engine = "Google";
    const oldRemote = await put(remote, conflicting.etag);
    const closeSticky = await startClient();
    assert.deepEqual(applied, []);
    assert.equal(writes.length, 1);
    assert.equal(local.engine, "Google");
    assert.equal(await assertRemote(remote), oldRemote.etag);
    closeSticky();

    // Older remembered profiles contain consent and a protected key without any authenticated baseline.
    storage.set(profileKey, { mode: "write", protectedKey });
    remote = { units: "metric", engine: "Ecosia", format: "jpg", enabled: false };
    const latest = await put(remote, oldRemote.etag);
    const beforeLegacyResume = { ...local };
    await startClient();
    assert.equal(unlocks, 5);
    assert.deepEqual(local, beforeLegacyResume);
    assert.deepEqual(applied, []);
    assert.equal(writes.length, 1);
    assert.equal(await assertRemote(remote), latest.etag);
    assert.ok(storage.get(profileKey).checkpoints.settings);
});

test("Cloud management confirms exact revisions, preserves local values, and forgets the erased Cloud identity", { timeout: 5000 }, async t => {
    const { request, transport } = await localCloud(t);
    const account = "123456789012345678";
    const otherOwner = "223456789012345678";
    const key = createCloudKey();
    const anotherKey = createCloudKey();
    const headers = { Authorization: "Bearer " + await deriveCloudAuthorization(key) };
    const foreign = { Authorization: "Bearer " + await deriveCloudAuthorization(anotherKey) };
    const backup = units => JSON.stringify({ settings: { plugins: { UnitConverter: { myUnits: units } } } });
    const put = async (path, text, match = "*", using = { key, headers }) => {
        const bytes = await encryptCloudPayload(using.key, text);
        const response = await request(path, { method: "PUT", headers: {
            ...using.headers, "Content-Type": "application/octet-stream", "If-Match": match,
            "X-Midnightcord-Checksum": await checksumBytes(bytes)
        }, body: bytes });
        assert.equal(response.status, match === "*" ? 201 : 200);
        return response.json();
    };
    const saved = await put(settingsPath, backup("metric"));
    let remoteSettings = await put(settingsPath, backup("imperial"), saved.etag);
    const css = await put(quickCssPath, ".remote {}");
    const unrelated = await put(settingsPath, backup("imperial"), "*", { key: anotherKey, headers: foreign });

    const rememberedKey = "cloudDirectProfile.v1." + account;
    const unrelatedProfile = "cloudDirectProfile.v1." + otherOwner;
    const unrelatedRecord = { mode: "css", protectedKey: "ff" };
    const storage = new Map();
    const deletes = [];
    const toasts = [];
    const cleanups = [];
    const commands = new Map();
    let choice = label => label.startsWith("Réglages");
    let confirm = () => 1;
    let units = "imperial";
    const started = Promise.withResolvers();
    const module = registerCloudSettingsImport({
        commands: { register(command) { commands.set(command.name, command); } },
        onAccountSwitch() {},
        onUnload(fn) { cleanups.push(fn); },
        discord: { async me() { return { id: account }; } },
        storage: {
            get: storage.get.bind(storage), set: storage.set.bind(storage), delete: storage.delete.bind(storage),
            keys: () => [...storage.keys()]
        },
        sleep() { started.resolve(); return new Promise(() => {}); },
        async fetch(url, init) {
            const response = await transport(url, init);
            if (init.method === "DELETE") {
                deletes.push({ path: new URL(url).pathname, status: response.status, match: init.headers["If-Match"],
                    confirm: init.headers["X-Midnightcord-Confirm"] });
            }
            const body = await response.text();
            return { status: response.status, ok: response.ok, text: () => body };
        },
        ui: {
            copy() {},
            toast(value) { toasts.push(value); },
            async showSheet(sheet) {
                for (const option of ["Recevoir les réglages", "Reprendre sur ce PC"]) {
                    if (sheet.options.includes(option)) return sheet.options.indexOf(option);
                }
                if (sheet.title === "Gérer les sauvegardes Cloud") return sheet.options.findIndex(choice);
                return confirm(sheet);
            }
        }
    }, { unitConverterUnits: { title: "Unités", default: "imperial" } }, {
        get unitConverterUnits() { return units; },
        set unitConverterUnits(value) { units = value; }
    }, { protect: async () => "aa", unprotect: async () => assert.fail("This fixture must start with an explicit Cloud key") });
    t.after(() => cleanups.forEach(fn => fn()));
    assert.ok(!module.buttons.some(button => button.label === "Gérer les sauvegardes Cloud"));
    await commands.get("midnightcord-cloud-direct").execute("", {
        currentUserId: account, options: { fichier: { data: Buffer.from(key) } }
    });
    await started.promise;
    storage.set(unrelatedProfile, unrelatedRecord);
    assert.deepEqual(storage.get(rememberedKey), { mode: "receive", protectedKey: "aa" });
    const { onPress: manage } = module.buttons.find(button => button.label === "Gérer les sauvegardes Cloud");
    await manage();
    assert.deepEqual(deletes, []);

    confirm = async sheet => {
        assert.match(sheet.text, /Réglages · v2/);
        remoteSettings = await put(settingsPath, backup("metric"), remoteSettings.etag);
        return 0;
    };
    await manage();
    assert.equal(deletes[0]?.status, 412);
    assert.match(toasts.at(-1), /changé sur un autre appareil/);
    assert.equal(units, "imperial");

    confirm = () => 0;
    await manage();
    assert.deepEqual(deletes[1], { path: settingsPath, status: 204, match: remoteSettings.etag, confirm: undefined });
    const history = await request("/v1/cloud/history/settings", { headers });
    assert.deepEqual((await history.json()).entries, []);
    assert.equal((await request(quickCssPath, { headers })).headers.get("etag"), css.etag);
    assert.equal(units, "imperial");

    const restored = await put(settingsPath, backup("metric"));
    choice = option => option === "Supprimer toutes les sauvegardes";
    await manage();
    assert.deepEqual(deletes.slice(2).map(({ path, status, match }) => [path, status, match]).sort(), [
        [quickCssPath, 204, css.etag], [settingsPath, 204, restored.etag]
    ]);
    assert.ok(storage.has(rememberedKey));

    await put(quickCssPath, ".cloud {}");
    choice = option => option === "Supprimer l’espace Cloud";
    await manage();
    assert.deepEqual(deletes.at(-1), { path: accountPath, status: 204, match: undefined, confirm: "delete-account" });
    assert.ok(!storage.has(rememberedKey));
    assert.deepEqual(storage.get(unrelatedProfile), unrelatedRecord);
    assert.equal((await request(quickCssPath, { headers })).status, 404);
    assert.equal((await request(settingsPath, { headers: foreign })).headers.get("etag"), unrelated.etag);
    assert.equal(units, "imperial");
    assert.ok(!module.buttons.some(button => button.label === "Gérer les sauvegardes Cloud"));
});

test("the current Cloud account can pair Teams GIF inside Sunbird using the real isolated API", { timeout: 5000 }, async t => {
    const { request } = await localCloud(t);
    const key = createCloudKey();
    const userId = "123456789012345678";
    const cloudCredential = await deriveCloudAuthorization(key);
    const teamsCredential = await deriveGifTeamsAuthorization(key, userId);
    const created = await request(teamsPath, {
        method: "POST",
        headers: { Authorization: "Bearer " + teamsCredential, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Team locale", displayName: "Auteur local" })
    });
    assert.equal(created.status, 201);

    const commands = new Map();
    const cleanups = [];
    const calls = [];
    const replies = [];
    const opening = Promise.withResolvers();
    const polled = Promise.withResolvers();
    let activeGrant;
    startMidnightcord({
        settings: { define(schema) { return Object.fromEntries(Object.entries(schema).map(([key, spec]) => [key, spec.default])); } },
        commands: { register(command) { commands.set(command.name, command); } },
        ui: {
            addComposerButton() { return () => {}; },
            addMessageAction() { return () => {}; },
            openPage(spec) {
                if (spec.title === "Teams GIF") opening.resolve(spec);
                return { close() {} };
            },
            copy() {},
            toast() {},
            async showSheet(sheet) {
                return sheet.options.includes("Consulter mes teams et leurs GIF") ? sheet.options.indexOf("Consulter mes teams et leurs GIF") : 0;
            }
        },
        async fetch(url, init) {
            const route = new URL(url);
            assert.equal(route.origin, cloudOrigin);
            calls.push([route.pathname, init.method]);
            if (route.pathname === manifestPath) assert.equal(init.headers.Authorization, "Bearer " + cloudCredential);
            else if (route.pathname === nativeSessionPath) {
                assert.equal(init.headers.Authorization, "Bearer " + teamsCredential);
                assert.equal(init.body, undefined);
            } else if (route.pathname === nativeSessionPath + "/redeem") {
                assert.equal(init.headers.Authorization, undefined);
            } else if (route.pathname === teamsPath) {
                activeGrant = init.headers.Authorization;
                assert.match(activeGrant, /^Bearer mct1\.[A-Za-z0-9_-]{43}$/);
            } else assert.fail("Unexpected path in a direct Teams GIF pairing");
            const response = await request(route.pathname, init, route.search);
            const body = await response.text();
            return { status: response.status, ok: response.ok, text: () => body };
        },
        sleep() {
            polled.resolve();
            return new Promise(() => {});
        },
        onAccountSwitch() {},
        onUnload(handler) { cleanups.push(handler); }
    });
    t.after(() => cleanups.forEach(handler => handler()));
    const context = { currentUserId: userId, reply(message) { replies.push(message); return "local"; } };
    await commands.get("midnightcord-cloud-direct").execute("", {
        ...context, options: { fichier: { data: Buffer.from(key) } }
    });
    await polled.promise;
    await commands.get("midnightcord-teams-cloud").execute("", { ...context, currentUserId: "223456789012345678" });
    assert.deepEqual(calls, [[manifestPath, "GET"]]);

    await commands.get("midnightcord-teams-cloud").execute("", context);
    const page = await opening.promise;
    assert.ok(page.sections.flatMap(section => section.buttons ?? []).some(button => button.label === "Team locale"));
    assert.deepEqual(calls, [
        [manifestPath, "GET"], [nativeSessionPath, "POST"], [nativeSessionPath + "/redeem", "POST"], [teamsPath, "GET"]
    ]);
    assert.equal((await request(manifestPath, { headers: { Authorization: activeGrant } })).status, 401);
    assert.ok(replies.every(message => !message.includes(key) && !message.includes(teamsCredential) && !message.includes(activeGrant)));
});

test("Sunbird reads an encrypted backup and receives another member's GIFs through the real loopback API", async t => {
    const { request, transport } = await localCloud(t);
    const key = createCloudKey();
    const backupCredential = await deriveCloudAuthorization(key);
    const ownerCredential = await deriveGifTeamsAuthorization(key, "12345678901234567");
    const otherCredential = await deriveGifTeamsAuthorization(key, "12345678901234568");
    const recipientCredential = await deriveGifTeamsAuthorization(key, "12345678901234569");
    assert.notEqual(backupCredential, ownerCredential);
    assert.notEqual(ownerCredential, otherCredential);

    const payload = await encryptCloudPayload(key, JSON.stringify({
        settings: {
            plugins: {
                UnitConverter: { myUnits: "metric", enabled: true, credential: "fixture-private-data" },
                NormalizeMessageLinks: { enabled: false },
                GifTeams: { enabled: true, hiddenLabel: "fixture-private-data" }
            }
        },
        quickCss: ".fixture {}"
    }));
    const uploaded = await request(settingsPath, {
        method: "PUT",
        headers: {
            Authorization: `Bearer ${backupCredential}`,
            "Content-Type": "application/octet-stream",
            "If-Match": "*",
            "X-Midnightcord-Checksum": await checksumBytes(payload)
        },
        body: payload
    });
    assert.equal(uploaded.status, 201);
    assert.equal((await uploaded.json()).key, "settings");

    const backupReads = [];
    assert.deepEqual(await readCloudBackupPreferences(key, async (url, init) => {
        backupReads.push(new URL(url).pathname);
        return transport(url, init);
    }), {
        UnitConverter: { myUnits: "metric", enabled: true },
        NormalizeMessageLinks: { enabled: false }
    });
    assert.deepEqual(backupReads, [manifestPath, settingsPath]);

    const cloudTextFetch = async (url, init) => {
        const response = await transport(url, init);
        const text = await response.text();
        return { status: response.status, ok: response.ok, text: () => text };
    };
    const expectedPreferences = {
        UnitConverter: { myUnits: "metric", enabled: true },
        NormalizeMessageLinks: { enabled: false }
    };
    assert.deepEqual(await readSunbirdCloudJsonPreferences(cloudTextFetch, key), expectedPreferences);

    // Check the ESM bundle independently of the tsx loader used by the CLI.
    const { outputFiles } = await build({
        entryPoints: [fileURLToPath(new URL("../cloud-json-restore.mts", import.meta.url))],
        bundle: true,
        format: "iife",
        globalName: "cloudPort",
        platform: "neutral",
        write: false
    });
    const inBundle = await runInNewContext(
        outputFiles[0].text + "\ncloudPort.readSunbirdCloudJsonPreferences(hostFetch, fixtureKey)",
        { hostFetch: cloudTextFetch, fixtureKey: key }
    );
    assert.deepEqual(JSON.parse(JSON.stringify(inBundle)), expectedPreferences);

    const textCloud = createSunbirdCloudJsonClient(cloudTextFetch, () => backupCredential);
    const manifest = await textCloud.getManifest();
    const previous = await textCloud.getSettings(manifest.entries[0]);
    const updatedBytes = await encryptCloudPayload(key, JSON.stringify({
        settings: { plugins: { UnitConverter: { myUnits: "imperial", enabled: false } } }
    }));
    const update = {
        data: encodeSunbirdBase64Url(updatedBytes),
        checksum: await checksumBytes(updatedBytes),
        ifMatch: previous.entry.etag
    };
    const updated = await textCloud.putSettings(update);
    assert.equal(updated.version, previous.entry.version + 1);
    await assert.rejects(textCloud.putSettings(update), { code: "version_conflict" });
    assert.deepEqual(await readCloudBackupPreferences(key, transport), {
        UnitConverter: { myUnits: "imperial", enabled: false }
    });

    async function membershipClient(credential, scope = "membership") {
        const headers = { Authorization: "Bearer " + credential };
        assert.equal((await request(nativeSessionPath, { method: "POST", headers })).status, 404);
        const issue = await request(nativeSessionPath, { method: "POST", headers }, "?scope=" + scope);
        assert.equal(issue.status, 200);
        const { code } = await issue.json();
        assert.match(code, scope === "invitations" ? /^mct-host\.[A-Za-z0-9_-]{22}$/ : /^mct-team\.[A-Za-z0-9_-]{22}$/);
        const redemption = await request(nativeSessionPath + "/redeem", {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code })
        });
        assert.equal(redemption.status, 200);
        const { token } = await redemption.json();
        assert.match(token, scope === "invitations" ? /^mct3\.[A-Za-z0-9_-]{43}$/ : /^mct2\.[A-Za-z0-9_-]{43}$/);
        const client = createSunbirdGifTeamsClient(async (url, init) => {
            const target = new URL(url);
            assert.equal(target.origin, cloudOrigin);
            const inviteRoute = target.pathname.startsWith(teamsPath + "/") && target.pathname.endsWith("/invites");
            assert.ok(inviteRoute || [teamsPath, teamsPath + "/join"].includes(target.pathname));
            const result = await request(target.pathname, init, target.search);
            const text = await result.text();
            return { status: result.status, ok: result.ok, text: () => text };
        }, () => token);
        return { client, headers: { Authorization: "Bearer " + token } };
    }

    const owner = await membershipClient(ownerCredential);
    const ownerInvites = await membershipClient(ownerCredential, "invitations");
    const { id, ownerId } = await owner.client.createTeam("Team de test", "Membre de test");
    const ownerHeaders = { Authorization: `Bearer ${ownerCredential}`, "Content-Type": "application/json" };
    const recipientHeaders = { Authorization: `Bearer ${recipientCredential}`, "Content-Type": "application/json" };
    const recipient = await membershipClient(recipientCredential, "invitations");
    const expiredInvite = await ownerInvites.client.createInvite(id);
    await ownerInvites.client.revokeInvite(id);
    await assert.rejects(recipient.client.joinTeam(expiredInvite.code, "Destinataire de test"), { code: "not_found" });
    const invite = await ownerInvites.client.createInvite(id);
    const joined = await recipient.client.joinTeam(invite.code, "Destinataire de test");
    const recipientId = joined.members.find(member => member.role === "member").id;
    assert.notEqual(recipientId, ownerId);
    await assert.rejects(recipient.client.createInvite(id), { code: "invitation_forbidden" });
    await assert.rejects(recipient.client.revokeInvite(id), { code: "invitation_forbidden" });
    for (const [path, method] of [[teamsPath + "/" + id + "/invites", "POST"], [teamsPath + "/" + id + "/membership", "DELETE"],
        [teamsPath + "/" + id + "/sharing", "PUT"], [teamsPath + "/account", "DELETE"]]) {
        assert.equal((await request(path, { method, headers: owner.headers })).status, 405);
    }
    assert.equal((await request(manifestPath, { headers: owner.headers })).status, 401);
    const exampleGif = {
        url: "https://tenor.com/view/exemple-mc",
        src: "https://media.tenor.com/exemple-mc.gif",
        title: "GIF de test",
        width: 320,
        height: 240,
        format: 1
    };
    const sharedWebp = {
        ...exampleGif, url: "https://fxtwitter.com/exemple/status/123",
        src: "https://gif.fxtwitter.com/tweet_video/exemple.webp", title: "GIF WebP de test"
    };
    const shared = await request(`${teamsPath}/${id}/sharing`, {
        method: "PUT",
        headers: ownerHeaders,
        body: JSON.stringify({ mode: "manual", gifs: [exampleGif, sharedWebp], revision: 0, displayName: "Membre de test" })
    });
    assert.equal(shared.status, 200);
    await shared.json();

    const issued = await request(nativeSessionPath, { method: "POST", headers: recipientHeaders });
    assert.equal(issued.status, 200);
    const { code, expiresAt: codeExpiresAt } = await issued.json();
    assert.match(code, /^mct-link\.[A-Za-z0-9_-]{22}$/);

    const redeem = () => request(`${nativeSessionPath}/redeem`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code })
    });
    const redeemed = await redeem();
    assert.equal(redeemed.status, 200);
    const { token, expiresAt: sessionExpiresAt } = await redeemed.json();
    assert.match(token, /^mct1\.[A-Za-z0-9_-]{43}$/);
    assert.ok(Date.parse(sessionExpiresAt) > Date.parse(codeExpiresAt));
    const replay = await redeem();
    assert.equal(replay.status, 404);
    assert.equal((await replay.json()).error, "native_code_expired");

    const teamReads = [];
    const hostFetch = async (url, init) => {
        teamReads.push(new URL(url).pathname);
        const response = await transport(url, init);
        const text = await response.text();
        return { status: response.status, ok: response.ok, text: () => text };
    };
    const teams = createSunbirdGifTeamsClient(hostFetch, () => token);
    const { viewerId, teams: list } = await teams.listTeams();
    assert.equal(viewerId, recipientId);
    assert.deepEqual(list.map(({ id, gifCount }) => ({ id, gifCount })), [{ id, gifCount: 2 }]);
    assert.equal((await teams.getTeam(id)).members[0].displayName, "Membre de test");
    const gifs = await teams.getSharedGifs(id, { limit: 2, memberId: ownerId });
    assert.ok(gifs.items.every(item => item.memberId === ownerId));
    assert.deepEqual({ ...gifs, items: gifs.items.map(({ id, memberId, displayName, ...gif }) => gif) }, {
        items: [exampleGif, sharedWebp], total: 2, offset: 0, nextOffset: null
    });
    assert.deepEqual(teamReads, [teamsPath, `${teamsPath}/${id}`, `${teamsPath}/${id}/gifs`]);

    const scopedHeaders = { Authorization: `Bearer ${token}` };
    for (const [path, method] of [[teamsPath, "POST"], [`${teamsPath}/${id}/sharing`, "PUT"], [`${teamsPath}/${id}`, "DELETE"]]) {
        const forbidden = await request(path, { method, headers: scopedHeaders });
        assert.equal(forbidden.status, 405);
        assert.equal(forbidden.headers.get("allow"), "GET");
        assert.equal((await forbidden.json()).error, "method_not_allowed");
    }
    const hiddenSharing = await request(`${teamsPath}/${id}/sharing`, { headers: scopedHeaders });
    assert.equal(hiddenSharing.status, 403);
    assert.equal((await hiddenSharing.json()).error, "native_scope_forbidden");
    for (const path of [manifestPath, settingsPath]) {
        const forbidden = await request(path, { headers: scopedHeaders });
        assert.equal(forbidden.status, 401);
        assert.equal((await forbidden.json()).error, "unauthorized");
    }

    for (const other of [backupCredential, otherCredential]) {
        const outsider = createSunbirdGifTeamsClient(hostFetch, () => other);
        assert.deepEqual((await outsider.listTeams()).teams, []);
        await assert.rejects(outsider.getTeam(id), { code: "not_found" });
    }
    const foreignBackup = await request(manifestPath, { headers: ownerHeaders });
    assert.equal(foreignBackup.status, 200);
    assert.deepEqual(await foreignBackup.json(), { schema: 1, entries: [] });
});

test("the native sharing grant publishes manual and automatic collections through revision-checked writes", { timeout: 6000 }, async t => {
    const { request } = await localCloud(t);
    const key = createCloudKey();
    const accountId = "12345678901234567";
    const auth = { Authorization: "Bearer " + await deriveGifTeamsAuthorization(key, accountId) };
    const created = await request(teamsPath, {
        method: "POST", headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Team locale", displayName: "Auteur local" })
    });
    assert.equal(created.status, 201);
    const { id } = await created.json();
    const issued = await request(nativeSessionPath, { method: "POST", headers: auth }, "?scope=sharing");
    assert.equal(issued.status, 200);
    const { code } = await issued.json();
    assert.match(code, /^mct-gifs\.[A-Za-z0-9_-]{22}$/);
    const paired = await request(nativeSessionPath + "/redeem", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code })
    });
    assert.equal(paired.status, 200);
    const { token } = await paired.json();
    const sharing = teamsPath + "/" + id + "/sharing";
    const transport = async (url, init) => {
        const target = new URL(url);
        assert.equal(target.origin, cloudOrigin);
        assert.equal(target.pathname, sharing);
        const result = await request(target.pathname, init);
        const body = await result.text();
        return { status: result.status, ok: result.ok, text: () => body };
    };
    const client = createSunbirdGifTeamsClient(transport, () => token);
    assert.deepEqual(await client.getSharing(id), { mode: "off", count: 0, revision: 0 });
    const url = "https://gif.fxtwitter.com/tweet_video/exemple.webp";
    const folderGif = {
        url: "https://tenor.com/view/exemple-123",
        src: "https://media.tenor.com/exemple.mp4",
        width: 120,
        height: 100,
        format: 2
    };
    assert.deepEqual(await client.replaceSharing(id, [url, folderGif], 0, "Auteur local"), { mode: "manual", count: 2, revision: 1 });
    await assert.rejects(client.replaceSharing(id, null, 0, "Auteur local"), { code: "sharing_conflict" });
    const raw = await request(sharing, { headers: auth });
    assert.equal(raw.status, 200);
    const { mode, revision, gifs } = await raw.json();
    assert.equal(mode, "manual");
    assert.equal(revision, 1);
    assert.equal(gifs.length, 2);
    assert.equal(gifs[0].src, url);
    for (const [field, value] of Object.entries(folderGif)) assert.equal(gifs[1][field], value);

    assert.deepEqual(await client.replaceSharing(id, [folderGif], 1, "Auteur local", "auto"), { mode: "auto", count: 1, revision: 2 });
    await assert.rejects(client.replaceSharing(id, [url], 1, "Auteur depuis un autre appareil", "auto"), { code: "sharing_conflict" });
    const current = await request(sharing, { headers: auth });
    assert.equal(current.status, 200);
    const automatic = await current.json();
    assert.equal(automatic.mode, "auto");
    assert.equal(automatic.revision, 2);
    assert.equal(automatic.gifs.length, 1);
    for (const [field, value] of Object.entries(folderGif)) assert.equal(automatic.gifs[0][field], value);

    assert.deepEqual(await client.replaceSharing(id, [], 2, "Auteur local", "auto"), { mode: "auto", count: 0, revision: 3 });
    assert.deepEqual(await client.getSharing(id), { mode: "auto", count: 0, revision: 3 });
    assert.deepEqual(await client.replaceSharing(id, null, 3, "Auteur local"), { mode: "off", count: 0, revision: 4 });
    assert.deepEqual(await client.getSharing(id), { mode: "off", count: 0, revision: 4 });

    const otherFavorite = { url, src: url, width: 120, height: 100, format: 1 };
    const wakes = [];
    let selected = folderGif.url;
    let pendingWrite;
    const publisher = createSunbirdNativeGifSharing({
        async me() { return { id: accountId }; },
        async favoriteGifs() { return [folderGif, otherFavorite]; }
    }, delay => {
        assert.equal(delay, 60_000);
        return new Promise(resolve => wakes.push(resolve));
    }, async (teamId, selectedGifs, expected, displayName, mode) => {
        try {
            const result = await client.replaceSharing(teamId, mode === "manual" && !selectedGifs.length ? null : selectedGifs, expected, displayName, mode);
            pendingWrite?.resolve(result);
            return result;
        } catch (error) {
            pendingWrite?.reject(error);
            throw error;
        }
    }, () => false, message => pendingWrite?.reject(new Error(message)));
    t.after(() => {
        publisher.clear();
        wakes.splice(0).forEach(wake => wake());
    });
    assert.equal(await publisher.start({
        accountId, teamId: id, displayName: "Auteur local", revision: 4, valid: () => true,
        select: rows => rows.filter(row => row.url === selected)
    }, () => true), 1);
    const firstFolder = await request(sharing, { headers: auth });
    const initialFolderShare = await firstFolder.json();
    assert.equal(initialFolderShare.mode, "manual");
    assert.deepEqual(initialFolderShare.gifs.map(row => row.url), [folderGif.url]);
    selected = otherFavorite.url;
    pendingWrite = Promise.withResolvers();
    assert.equal(wakes.length, 1);
    wakes.shift()();
    assert.deepEqual(await pendingWrite.promise, { mode: "manual", count: 1, revision: 6 });
    pendingWrite = undefined;
    const updatedFolder = await request(sharing, { headers: auth });
    assert.deepEqual((await updatedFolder.json()).gifs.map(row => row.url), [otherFavorite.url]);
    selected = "";
    pendingWrite = Promise.withResolvers();
    assert.equal(wakes.length, 1);
    wakes.shift()();
    assert.deepEqual(await pendingWrite.promise, { mode: "off", count: 0, revision: 7 });
    pendingWrite = undefined;
    assert.deepEqual(await client.getSharing(id), { mode: "off", count: 0, revision: 7 });

    const headers = { Authorization: "Bearer " + token };
    assert.equal((await request(teamsPath + "/" + id, { method: "DELETE", headers })).status, 405);
    assert.equal((await request(manifestPath, { headers })).status, 401);
});

test("the native management grant supports leaving and owner moderation without bypassing team roles", async t => {
    const { request } = await localCloud(t);
    async function manage(discordId) {
        const key = createCloudKey();
        const credential = await deriveGifTeamsAuthorization(key, discordId);
        const issue = await request(nativeSessionPath, {
            method: "POST", headers: { Authorization: "Bearer " + credential }
        }, "?scope=management");
        assert.equal(issue.status, 200);
        const { code } = await issue.json();
        assert.match(code, /^mct-mgmt\.[A-Za-z0-9_-]{22}$/);
        const redeem = await request(nativeSessionPath + "/redeem", {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code })
        });
        assert.equal(redeem.status, 200);
        const { token } = await redeem.json();
        assert.match(token, /^mct5\.[A-Za-z0-9_-]{43}$/);
        const headers = { Authorization: "Bearer " + token };
        const client = createSunbirdGifTeamsClient(async (url, init) => {
            const target = new URL(url);
            assert.equal(target.origin, cloudOrigin);
            assert.ok(target.pathname === teamsPath || target.pathname.startsWith(teamsPath + "/"));
            const result = await request(target.pathname, init, target.search);
            const body = await result.text();
            return { status: result.status, ok: result.ok, text: () => body };
        }, () => token);
        return { headers, client };
    }

    const owner = await manage("12345678901234567");
    const member = await manage("12345678901234568");
    const { id, ownerId } = await owner.client.createTeam("Team locale", "Propriétaire");
    const invitation = await owner.client.createInvite(id);
    await member.client.joinTeam(invitation.code, "Membre");
    const { viewerId } = await member.client.listTeams();
    await assert.rejects(member.client.deleteTeam(id), { code: "management_forbidden" });
    await assert.rejects(member.client.removeMember(id, ownerId), { code: "management_forbidden" });
    await assert.rejects(owner.client.leaveTeam(id), { code: "management_forbidden" });
    assert.equal((await owner.client.getTeam(id)).memberCount, 2);

    await member.client.leaveTeam(id);
    await assert.rejects(member.client.getTeam(id), { code: "not_found" });
    const secondInvite = await owner.client.createInvite(id);
    await member.client.joinTeam(secondInvite.code, "Membre");
    await owner.client.removeMember(id, viewerId);
    await assert.rejects(member.client.getTeam(id), { code: "not_found" });
    assert.deepEqual((await owner.client.getTeam(id)).members.map(person => person.id), [ownerId]);

    await owner.client.deleteTeam(id);
    assert.deepEqual((await owner.client.listTeams()).teams, []);
    assert.equal((await request(teamsPath + "/account", { method: "DELETE", headers: owner.headers })).status, 405);
    assert.equal((await request(manifestPath, { headers: owner.headers })).status, 401);
});

test("Sunbird merges portable options without erasing other settings or racing another device", async t => {
    const { request, transport } = await localCloud(t);
    const key = createCloudKey();
    const credential = await deriveCloudAuthorization(key);
    const original = {
        settings: {
            plugins: {
                UnitConverter: { myUnits: "imperial", enabled: true, extra: "keep me" },
                NormalizeMessageLinks: { enabled: false },
                MessageReminders: { enabled: false, other: "keep me" },
                SecretGuard: { enabled: true },
                AnotherPlugin: { enabled: true }
            }
        },
        quickCss: ".keep {}",
        dataStore: { example: ["kept"] }
    };

    async function putBinary(backup, ifMatch) {
        const payload = await encryptCloudPayload(key, JSON.stringify(backup));
        return request(settingsPath, {
            method: "PUT",
            headers: {
                Authorization: "Bearer " + credential,
                "Content-Type": "application/octet-stream",
                "If-Match": ifMatch,
                "X-Midnightcord-Checksum": await checksumBytes(payload)
            },
            body: payload
        });
    }

    assert.equal((await putBinary(original, "*")).status, 201);
    let writes = 0;
    let concurrentEdit;
    const fetchText = async (url, init) => {
        if (init.method === "PUT") {
            writes++;
            if (concurrentEdit) {
                const other = await putBinary(concurrentEdit, init.headers["If-Match"]);
                assert.equal(other.status, 200);
            }
        }
        const response = await transport(url, init);
        const text = await response.text();
        return { status: response.status, ok: response.ok, text: () => text };
    };

    const local = JSON.stringify({ plugins: {
        UnitConverter: { myUnits: "metric", extra: "do not upload" },
        NormalizeMessageLinks: { enabled: true },
        MessageReminders: { enabled: true, other: "do not upload" },
        SecretGuard: { enabled: false },
        CopyEmojiMarkdown: { enabled: true, credential: "do not upload" },
        AnotherPlugin: { enabled: false }
    } });
    assert.deepEqual(await updateSunbirdCloudJsonPreferences(fetchText, key, local, encryptCloudPayload), { changed: 5, version: 2 });
    assert.deepEqual(await updateSunbirdCloudJsonPreferences(fetchText, key, local, encryptCloudPayload), { changed: 0, version: 2 });
    assert.equal(writes, 1);

    const restoreBinary = async () => {
        const response = await request(settingsPath, { headers: { Authorization: "Bearer " + credential } });
        assert.equal(response.status, 200);
        return JSON.parse(await cloudCrypto.decryptCloudPayload(key, new Uint8Array(await response.arrayBuffer())));
    };
    const merged = structuredClone(original);
    merged.settings.plugins.UnitConverter.myUnits = "metric";
    merged.settings.plugins.NormalizeMessageLinks.enabled = true;
    merged.settings.plugins.MessageReminders.enabled = true;
    merged.settings.plugins.SecretGuard.enabled = false;
    merged.settings.plugins.CopyEmojiMarkdown = { enabled: true };
    assert.deepEqual(await restoreBinary(), merged);
    assert.deepEqual(await readSunbirdCloudJsonPreferences(fetchText, key), {
        UnitConverter: { myUnits: "metric", enabled: true },
        NormalizeMessageLinks: { enabled: true },
        MessageReminders: { enabled: true },
        SecretGuard: { enabled: false },
        CopyEmojiMarkdown: { enabled: true }
    });

    concurrentEdit = structuredClone(merged);
    concurrentEdit.settings.plugins.AnotherPlugin.enabled = false;
    await assert.rejects(updateSunbirdCloudJsonPreferences(fetchText, key, JSON.stringify({
        plugins: { UnitConverter: { enabled: false } }
    }), encryptCloudPayload), { code: "version_conflict" });
    assert.equal(writes, 2);
    assert.deepEqual(await restoreBinary(), concurrentEdit);
});

test("the two-way companion uses binary CAS against a real Cloud server and preserves unrelated data", { timeout: 5000 }, async t => {
    const { request, transport } = await localCloud(t);
    const key = createCloudKey();
    const cloudHeaders = { Authorization: "Bearer " + await deriveCloudAuthorization(key) };
    const saved = {
        settings: { plugins: {
            UnitConverter: { myUnits: "imperial", enabled: true }, AnotherPlugin: { enabled: false },
            GoogleThat: { defaultEngine: "DuckDuckGo", customEngineURL: "https://example.invalid/?q=" },
            Ingtoninator: { isEnabled: false }
        } },
        quickCss: ".keep {}"
    };
    async function putFromAnotherDevice(expected) {
        const payload = await encryptCloudPayload(key, JSON.stringify(saved));
        return request(settingsPath, {
            method: "PUT",
            headers: {
                ...cloudHeaders, "Content-Type": "application/octet-stream", "If-Match": expected,
                "X-Midnightcord-Checksum": await checksumBytes(payload)
            },
            body: payload
        });
    }

    assert.equal((await putFromAnotherDevice("*")).status, 201);
    const companion = await startSunbirdCloudLoopback(() => readCloudBackupSnapshot(key, transport), {
        port: 0,
        savePreferences: (patch, revision, signal) => writeCloudBackupPreferences(key, revision, patch, transport, signal)
    });
    t.after(() => companion.close());
    const url = "http://127.0.0.1:" + companion.port + "/v1/settings";
    const localHeaders = { Authorization: "Bearer " + companion.code };
    const snapshot = () => fetch(url, { headers: localHeaders }).then(response => response.json());
    const send = revision => fetch(url, {
        method: "PUT",
        headers: { ...localHeaders, "Content-Type": "application/json", "If-Match": revision },
        body: JSON.stringify({ schema: 1, plugins: { UnitConverter: { myUnits: "metric" } } })
    });

    const first = await snapshot();
    assert.equal(first.write, true);
    assert.deepEqual(first.plugins, {
        UnitConverter: { myUnits: "imperial", enabled: true },
        GoogleThat: { defaultEngine: "DuckDuckGo" },
        Ingtoninator: { isEnabled: false }
    });
    saved.settings.plugins.AnotherPlugin.enabled = true;
    assert.equal((await putFromAnotherDevice(first.revision)).status, 200);
    assert.equal((await send(first.revision)).status, 412);

    const latest = await snapshot();
    assert.notEqual(latest.revision, first.revision);
    const response = await send(latest.revision);
    assert.equal(response.status, 200);
    const updated = await snapshot();
    assert.equal((await response.json()).revision, updated.revision);
    assert.equal(updated.plugins.UnitConverter.myUnits, "metric");
    const binary = await request(settingsPath, { headers: cloudHeaders });
    const restored = JSON.parse(await cloudCrypto.decryptCloudPayload(key, new Uint8Array(await binary.arrayBuffer())));
    saved.settings.plugins.UnitConverter.myUnits = "metric";
    assert.deepEqual(restored, saved);

    // Exercise the plugin, companion and encrypted server together after a lost PUT response.
    const commands = new Map();
    const settings = {};
    const cleanups = [];
    const writes = [];
    let cycle = Promise.withResolvers();
    startMidnightcord({
        commands: { register(command) { commands.set(command.name, command); } },
        messages: { onSend() {} },
        settings: { define(schema) {
            for (const [name, spec] of Object.entries(schema)) {
                let value = spec.default;
                Object.defineProperty(settings, name, {
                    get: () => value,
                    ...(spec.type === "select" && { set(next) { value = next; } })
                });
            }
            return settings;
        } },
        ui: {
            addComposerButton() {}, addMessageAction() {}, openPage() {}, copy() {}, toast() {},
            async showSheet() { return 0; }
        },
        async fetch(target, init) {
            assert.equal(target, "http://127.0.0.1:43919/v1/settings");
            const result = await fetch(url, { ...init, redirect: "error" });
            const text = await result.text();
            if (init.method === "PUT") {
                writes.push(result.status);
                if (writes.length === 1) throw new Error("Fixture dropped response after the Cloud write");
            }
            return { status: result.status, ok: result.ok, text: () => text };
        },
        sleep() {
            const pause = Promise.withResolvers();
            const finished = cycle;
            cycle = Promise.withResolvers();
            finished.resolve(pause.resolve);
            return pause.promise;
        },
        onAccountSwitch() {},
        onUnload(cleanup) { cleanups.push(cleanup); }
    });
    const stop = () => cleanups.splice(0).forEach(cleanup => cleanup());
    t.after(stop);
    const started = cycle.promise;
    await commands.get("midnightcord-cloud-demarrer").execute("", {
        currentUserId: "123456789012345678", options: { code: companion.code }
    });
    let wake = await started;
    assert.equal(settings.unitConverterUnits, "metric");
    assert.equal(settings.googleThatEngine, "DuckDuckGo");
    assert.equal(settings.ingtoninatorMode, "paused");

    async function nextPoll() {
        const done = cycle.promise;
        wake();
        wake = await done;
    }

    settings.unitConverterUnits = "imperial";
    settings.googleThatEngine = "Ecosia";
    settings.ingtoninatorMode = "active";
    await nextPoll();
    assert.deepEqual(writes, [200]);
    const firstWrite = (await snapshot()).plugins;
    assert.equal(firstWrite.UnitConverter.myUnits, "imperial");
    assert.deepEqual(firstWrite.GoogleThat, { defaultEngine: "Ecosia" });
    assert.deepEqual(firstWrite.Ingtoninator, { isEnabled: true });

    settings.unitConverterUnits = "metric";
    settings.googleThatEngine = "DuckDuckGo";
    settings.ingtoninatorMode = "paused";
    await nextPoll();
    assert.deepEqual(writes, [200, 200]);
    assert.equal(settings.unitConverterUnits, "metric");
    const finalBackup = await request(settingsPath, { headers: cloudHeaders });
    const finalData = await cloudCrypto.decryptCloudPayload(key, new Uint8Array(await finalBackup.arrayBuffer()));
    assert.deepEqual(JSON.parse(finalData), saved);
    stop();
    wake();
});


test("continuous Cloud sends authorized Rust edits and rechecks the grant before issuing a PUT", { timeout: 8000 }, async t => {
    const { request, transport } = await localCloud(t);
    const key = createCloudKey();
    const account = "123456789012345678";
    const auth = { Authorization: "Bearer " + await deriveCloudAuthorization(key) };
    const savedPreferences = (volume, logVideo) => ({ settings: { plugins: {
        NotificationVolume: { notificationVolume: volume },
        VoiceChannelLog: { logVideo, classicOnly: "keep me" }
    } } });
    async function putRemote(preferences, etag) {
        const payload = await encryptCloudPayload(key, JSON.stringify(preferences));
        const response = await request(settingsPath, {
            method: "PUT",
            headers: { ...auth, "If-Match": etag, "Content-Type": "application/octet-stream", "X-Midnightcord-Checksum": await checksumBytes(payload) },
            body: payload
        });
        assert.equal(response.status, etag === "*" ? 201 : 200);
        return (await response.json()).etag;
    }
    async function readRemote() {
        const response = await request(settingsPath, { headers: auth });
        const plain = await cloudCrypto.decryptCloudPayload(key, new Uint8Array(await response.arrayBuffer()));
        return { backup: JSON.parse(plain), etag: response.headers.get("etag") };
    }

    let volume = 20;
    let logVideo = true;
    let revokeOnNonce = false;
    let nextPoll = Promise.withResolvers();
    const commands = new Map();
    const writes = [];
    const status = [];
    const cleanup = [];
    t.after(() => cleanup.forEach(close => close()));
    await putRemote(savedPreferences(70, true), "*");
    const noSetter = {};
    Object.defineProperty(noSetter, "sunbirdVoiceLogVideo", {
        get: () => true,
        set() { assert.fail("ordinary JavaScript setters cannot apply WASM settings"); }
    });
    registerCloudSettingsImport({
        commands: { register(command) { commands.set(command.name, command); } },
        onAccountSwitch() {},
        onUnload(fn) { cleanup.push(fn); },
        sleep() {
            const pause = Promise.withResolvers();
            const previous = nextPoll;
            nextPoll = Promise.withResolvers();
            previous.resolve(pause.resolve);
            return pause.promise;
        },
        async fetch(url, init) {
            if (init.method === "PUT") writes.push(init.headers["If-Match"]);
            const response = await transport(url, init);
            const body = await response.text();
            return { status: response.status, ok: response.ok, text: () => body };
        },
        ui: {
            copy() {},
            currentPlace: () => ({ currentUserId: account }),
            toast(message) { status.push(message); },
            async showSheet(sheet) { return sheet.options.indexOf("Envoyer et recevoir les réglages"); }
        }
    }, {}, noSetter, { prepareNonceSource: async () => () => {
        if (revokeOnNonce) logVideo = undefined;
        return randomBytes(12);
    } }, undefined, {
        sunbirdNotificationVolume: { title: "Volume", read: () => volume },
        sunbirdVoiceLogVideo: { title: "Caméras", read: () => logVideo }
    });

    const started = nextPoll.promise;
    await commands.get("midnightcord-cloud-direct").execute("", { currentUserId: account, options: { fichier: { data: Buffer.from(key) } } });
    let wake = await started;
    async function poll() {
        const finished = nextPoll.promise;
        wake();
        wake = await finished;
    }
    assert.equal(volume, 20);
    assert.deepEqual(writes, [], "the first remote snapshot cannot override a module that is only authorized for read");

    logVideo = false;
    await poll();
    const first = await readRemote();
    assert.deepEqual(first.backup, savedPreferences(70, false));
    assert.equal(writes.length, 1);

    volume = 56;
    await putRemote(savedPreferences(22, false), first.etag);
    await poll();
    assert.deepEqual((await readRemote()).backup, savedPreferences(22, false));
    assert.equal(writes.length, 1);
    assert.ok(status.some(message => /des deux côtés/u.test(message)));

    logVideo = true;
    revokeOnNonce = true;
    await poll();
    assert.equal(logVideo, undefined);
    assert.deepEqual((await readRemote()).backup, savedPreferences(22, false));
    assert.equal(writes.length, 1);
});


for (const action of ["read", "write"]) {
    test(`continuous Cloud stops an in-flight ${action} when the foreground account switches before the callback`, { timeout: 8000 }, async t => {
        const { request, transport } = await localCloud(t);
        const key = createCloudKey();
        const account = "123456789012345678";
        const other = "223456789012345678";
        const headers = { Authorization: "Bearer " + await deriveCloudAuthorization(key) };
        async function putRemote(units, etag) {
            const payload = await encryptCloudPayload(key, JSON.stringify({ settings: { plugins: { UnitConverter: { myUnits: units } } } }));
            const response = await request(settingsPath, {
                method: "PUT", headers: {
                    ...headers, "If-Match": etag, "Content-Type": "application/octet-stream",
                    "X-Midnightcord-Checksum": await checksumBytes(payload)
                }, body: payload
            });
            assert.equal(response.status, etag === "*" ? 201 : 200);
            return (await response.json()).etag;
        }

        const initialEtag = await putRemote("metric", "*");
        const commands = new Map();
        const writes = [];
        const changes = [];
        const firstPoll = Promise.withResolvers();
        const responseReady = Promise.withResolvers();
        const allowResponse = Promise.withResolvers();
        const ended = Promise.withResolvers();
        let foreground = account;
        let holdNextRead = false;
        let responseParsed = false;
        let nonceCount = 0;
        let units = "metric";
        let unload;
        const setup = registerCloudSettingsImport({
            commands: { register(command) { commands.set(command.name, command); } },
            onAccountSwitch() {},
            onUnload(fn) { unload = fn; },
            sleep() {
                const pause = Promise.withResolvers();
                firstPoll.resolve(pause.resolve);
                return pause.promise;
            },
            async fetch(url, init) {
                if (init.method === "PUT") writes.push(init.headers["If-Match"]);
                const response = await transport(url, init);
                const body = await response.text();
                const held = holdNextRead && new URL(url).pathname === settingsPath;
                if (held) {
                    holdNextRead = false;
                    responseReady.resolve();
                    await allowResponse.promise;
                }
                return { status: response.status, ok: response.ok, text: () => {
                    if (held) responseParsed = true;
                    return body;
                } };
            },
            ui: {
                copy() {},
                currentPlace: () => ({ currentUserId: foreground }),
                toast() {},
                async showSheet(sheet) {
                    return sheet.options.indexOf(action === "read" ? "Recevoir les réglages" : "Envoyer et recevoir les réglages");
                }
            }
        }, { unitConverterUnits: { title: "Unités" } }, {
            get unitConverterUnits() { return units; },
            set unitConverterUnits(value) { changes.push(value); units = value; }
        }, action === "write" ? { prepareNonceSource: async () => () => {
            nonceCount++;
            foreground = other;
            return randomBytes(12);
        } } : undefined);
        const teams = setup.gifTeamsCloudAccess;
        const unsubscribe = teams.onSessionEnd(ended.resolve);
        t.after(() => { unsubscribe(); unload(); allowResponse.resolve(); });

        await commands.get("midnightcord-cloud-direct").execute("", { currentUserId: account, options: { fichier: { data: Buffer.from(key) } } });
        const wake = await firstPoll.promise;
        const priorAccess = teams.get(account);
        assert.ok(priorAccess.authorization());
        changes.length = 0;

        let expectedEtag = initialEtag;
        if (action === "read") {
            expectedEtag = await putRemote("imperial", initialEtag);
            holdNextRead = true;
            wake();
            await responseReady.promise;
            foreground = other;
            assert.equal(priorAccess.authorization(), null);
            assert.equal(teams.get(account), undefined);
            allowResponse.resolve();
        } else {
            units = "imperial";
            wake();
        }
        assert.equal(await ended.promise, account);
        assert.deepEqual(changes, []);
        assert.deepEqual(writes, []);
        assert.equal(responseParsed, false);
        assert.equal(nonceCount, action === "write" ? 1 : 0);
        const latest = await request(settingsPath, { headers });
        assert.equal(latest.headers.get("etag"), expectedEtag);
    });
}

for (const remembered of [false, true]) {
    test("continuous Cloud receives only approved Rust settings against the reviewed revision " + (remembered ? "(remembered)" : "(receive-only)"), { timeout: 8000 }, async t => {
        const { request, transport } = await localCloud(t);
        const key = createCloudKey();
        const account = "123456789012345678";
        const auth = { Authorization: "Bearer " + await deriveCloudAuthorization(key) };
        const storage = new Map([[`cloudDirectProfile.v1.${account}`, { mode: "write", protectedKey: "a9".repeat(32) }]]);
        const source = (logVideo, notificationVolume = 10) => ({ settings: { plugins: {
            VoiceChannelLog: { logVideo, classicOnly: "keep me" },
            NotificationVolume: { notificationVolume }
        } } });
        async function putRemote(preferences, etag) {
            const payload = await encryptCloudPayload(key, JSON.stringify(preferences));
            const response = await request(settingsPath, {
                method: "PUT",
                headers: { ...auth, "If-Match": etag, "Content-Type": "application/octet-stream", "X-Midnightcord-Checksum": await checksumBytes(payload) },
                body: payload
            });
            assert.equal(response.status, etag === "*" ? 201 : 200);
            return (await response.json()).etag;
        }
        const original = await putRemote(source(false), "*");

        let logVideo = true;
        let closes = 0;
        let replaceOnce;
        let beforeManifest;
        let nextPoll = Promise.withResolvers();
        const calls = [];
        const approvals = [];
        const commands = new Map();
        const cleanups = [];
        t.after(() => cleanups.forEach(close => close()));
        const automatic = createWasmSettingsSync(id => {
            assert.equal(id, "Midnightcord-VoiceChannelLog");
            const approval = Promise.withResolvers();
            approvals.push(approval);
            return {
                approved: approval.promise, read: () => ({ logVideo }),
                async compareAndSet(setting, expected, next) {
                    calls.push([setting, expected, next]);
                    assert.equal(expected, logVideo);
                    logVideo = next;
                    return "applied";
                },
                close() { closes++; }
            };
        }, () => account, () => {});

        const module = registerCloudSettingsImport({
            commands: { register(command) { commands.set(command.name, command); } },
            ...(remembered && {
                storage: { get: storage.get.bind(storage), set: storage.set.bind(storage), delete: storage.delete.bind(storage), keys: () => [...storage.keys()] },
                discord: { async me() { return { id: account }; } }
            }),
            onAccountSwitch() {},
            onUnload(fn) { cleanups.push(fn); },
            sleep() {
                const pause = Promise.withResolvers();
                const previous = nextPoll;
                nextPoll = Promise.withResolvers();
                previous.resolve(pause.resolve);
                return pause.promise;
            },
            async fetch(url, init) {
                assert.equal(init.method, "GET", "receiving native settings must not write the Cloud");
                const response = await transport(url, init);
                if (new URL(url).pathname === manifestPath) await beforeManifest?.();
                if (new URL(url).pathname === settingsPath && replaceOnce) {
                    const replace = replaceOnce;
                    replaceOnce = undefined;
                    await replace();
                }
                const body = await response.text();
                return { status: response.status, ok: response.ok, text: () => body };
            },
            ui: {
                copy() {},
                currentPlace: () => ({ currentUserId: account }),
                toast() {},
                async showSheet(sheet) { return sheet.options.indexOf("Recevoir les réglages"); }
            }
        }, {}, {}, remembered ? {
            prepareNonceSource: async () => () => randomBytes(12),
            async unprotect() { return key; }
        } : undefined, undefined, {
            sunbirdVoiceLogVideo: { title: "Caméras", read: () => automatic.read("sunbirdVoiceLogVideo") ?? (remembered ? logVideo : undefined) },
            sunbirdNotificationVolume: { title: "Volume", read: () => 55 }
        }, undefined, automatic);

        assert.deepEqual(automatic.buttons, []);
        const started = nextPoll.promise;
        if (!remembered) {
            await commands.get("midnightcord-cloud-direct").execute("", { currentUserId: account, options: { fichier: { data: Buffer.from(key) } } });
        }
        let wake = await started;
        async function poll() {
            const finished = nextPoll.promise;
            wake();
            wake = await finished;
        }
        const approve = automatic.buttons.find(button => button.label === "Synchroniser automatiquement · Journal vocal");
        assert.ok(approve);
        assert.deepEqual(calls, []);
        approve.onPress();
        await poll();
        assert.deepEqual(calls, [], "the capability and an unfinished prompt grant no writes");
        approvals[0].resolve(true);
        await poll();
        assert.deepEqual(calls, [["logVideo", true, false]]);

        let revision = await putRemote(source(true), original);
        replaceOnce = async () => { revision = await putRemote(source(false), revision); };
        await poll();
        await poll();
        assert.equal(logVideo, false);
        assert.equal(calls.length, 1, "the native setter did not see the superseded revision");

        revision = await putRemote(source(true), revision);
        await poll();
        assert.equal(logVideo, true);
        assert.deepEqual(calls.at(-1), ["logVideo", false, true]);

        revision = await putRemote(source(false), revision);
        const writesBeforeReplacement = calls.length;
        let manifests = 0;
        beforeManifest = async () => {
            if (++manifests !== 2) return;
            beforeManifest = undefined;
            automatic.buttons.find(button => button.label === "Arrêter la synchronisation automatique · Journal vocal").onPress();
            approve.onPress();
            approvals.at(-1).resolve(true);
            await Promise.resolve();
        };
        await poll();
        assert.equal(logVideo, true);
        assert.equal(calls.length, writesBeforeReplacement, "a queued write must never borrow a later grant");
        await poll();
        assert.equal(logVideo, false);
        assert.deepEqual(calls.at(-1), ["logVideo", true, false]);

        if (!remembered) {
            const writesBeforeEdit = calls.length;
            logVideo = true;
            await poll();
            await poll();
            await poll();
            assert.equal(logVideo, true);
            assert.equal(calls.length, writesBeforeEdit, "the current remote value must not reapply after a local change");

            revision = await putRemote(source(true), revision);
            await poll();
            assert.equal(calls.length, writesBeforeEdit);
            await putRemote(source(false), revision);
            await poll();
            assert.equal(logVideo, false, "matching values clear the conflict for later remote changes");
        }
        module.buttons.find(button => button.label === "Arrêter la synchro Cloud directe").onPress();
        assert.equal(closes, 2);
        assert.deepEqual(automatic.buttons, []);
    });
}
