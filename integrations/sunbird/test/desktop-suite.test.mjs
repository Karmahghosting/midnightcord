/*
 * Midnightcord desktop suite and the common Cloud settings registry.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

import { build } from "esbuild";
import { unzipSync } from "fflate";

import cloudCrypto from "../../../src/api/SettingsSync/cloudCrypto.ts";

const account = "123456789012345678";

async function startFixture(entry, {
    native = false, fetch, fetchBytes, fetchLoopback, chooseLocalFile, chooseLocalFiles, saveLocalFile, storage, installedVersion,
    requestSidecarRead, requestSidecarWrite, shareWasmChoices = false, spotify, themes, nativeMedia, nativeMic, nativeDictation, supportsFetchBytesUserAgent, supportsDiscordBannerBytes,
    nativeBridge, nativeNarrator, nativePageInput, nativeOwnEmbedActions, nativeWritableNumbers = false, visibleVoiceRows = false, commandsAvailable = true,
    onSend, cacheUi, readStore, scopedDiscordRead, scopedDiscordPatch, canPatchForForeground, replyDrafts, voiceUpdates = false, nativeShortcuts = false,
    guildUpdates = false, relationshipUpdates = false, openSpotifyResource, openSteamStoreApp, openTelegramUsername,
    supportsFileDownloads = true, profileSections = false, logEvents = false, managedMessageAlerts = false,
    redefineSettings = false, strictSettingsAccessors = false, initialSettings = {}, initialPreferences = {}, waitFor, readPlace, foregroundUser,
    currentPlaceAvailable = true, nativeChoice, showNativeSheet, userPanel, openExternalUrl, setWindowCaptionBrand, nativeNewGuildNotifications, nativeReactionUsers, startupTimings, requestTimingHooks
} = {}) {
    const { outputFiles } = await build({
        entryPoints: ["integrations/sunbird/" + entry], bundle: true, write: false,
        format: "iife", platform: "neutral", target: "es2020",
        ...(entry === "desktop-suite-entry.mjs" && { mainFields: ["main"], minify: true, lineLimit: 240 }),
        define: {
            MIDNIGHTCORD_SUNBIRD_PREFERENCES: JSON.stringify(initialPreferences),
            MIDNIGHTCORD_SUNBIRD_NATIVE_ENTROPY: native
                ? JSON.stringify({ url: "https://port-fixture.invalid/Midnightcord-CloudEntropy-x64.dll", sha256: "a".repeat(64) }) : "null",
            MIDNIGHTCORD_SUNBIRD_NATIVE_GIFS: "false",
            MIDNIGHTCORD_SUNBIRD_NATIVE_MEDIA: nativeMedia
                ? JSON.stringify({ url: "https://port-fixture.invalid/Midnightcord-Media-x64.dll", sha256: "b".repeat(64) }) : "null",
            MIDNIGHTCORD_SUNBIRD_NATIVE_MIC_LOOPBACK: nativeMic
                ? JSON.stringify({ url: "https://port-fixture.invalid/Midnightcord-Mic-Loopback-x64.dll", sha256: "c".repeat(64) }) : "null",
            MIDNIGHTCORD_SUNBIRD_NATIVE_VOICE_DICTATION: nativeDictation
                ? JSON.stringify({ url: "https://port-fixture.invalid/Midnightcord-Voice-Dictation-x64.dll", sha256: "d".repeat(64) }) : "null",
            MIDNIGHTCORD_SUNBIRD_NATIVE_DISCORD_BRIDGE: nativeBridge
                ? JSON.stringify({ url: "https://port-fixture.invalid/Midnightcord-Discord-Bridge-x64.dll", sha256: "e".repeat(64) }) : "null",
            MIDNIGHTCORD_SUNBIRD_NATIVE_VC_NARRATOR: nativeNarrator
                ? JSON.stringify({ url: "https://port-fixture.invalid/Midnightcord-Native-Vc-Narrator-x64.dll", sha256: "f".repeat(64) }) : "null",
            MIDNIGHTCORD_SUNBIRD_VC_NARRATOR: JSON.stringify(initialPreferences.VcNarratorCustom ?? {}),
            MIDNIGHTCORD_SUNBIRD_SHARE_SETTINGS: requestSidecarRead ? "true" : "false",
            MIDNIGHTCORD_SUNBIRD_SHARE_CHOICE_SETTINGS: String(shareWasmChoices),
            MIDNIGHTCORD_SUNBIRD_VERSION: JSON.stringify(installedVersion) ?? "undefined"
        }
    });
    let descriptor;
    const definitions = [];
    const values = {};
    const commands = new Map();
    const composer = [];
    const accountButtons = [];
    const pages = [];
    const privatePages = [];
    const messageActions = [];
    const messageAccessories = [];
    const serverListButtons = [];
    const menuActions = [];
    const shortcuts = [];
    const events = new Map();
    const notifications = [];
    const profileTabs = [];
    const profileBlocks = [];
    const clipboard = [];
    const copies = [];
    const queryCalls = [];
    const sheets = [];
    const accountListeners = [];
    const registered = { channelBadges: 0, serverTooltip: 0 };
    function registerEvent(signal, listener) {
        const previous = managedMessageAlerts || scopedDiscordPatch || nativeNewGuildNotifications ? events.get(signal) : undefined;
        events.set(signal, previous ? (...args) => { previous(...args); listener(...args); } : listener);
    }
    const phoenix = {
        platform: "windows",
        ...(fetch && { fetch }),
        ...(fetchBytes && { fetchBytes }),
        ...(startupTimings && { startupTimings }),
        ...(fetchLoopback && { fetchLoopback }),
        ...(supportsFetchBytesUserAgent && { supportsFetchBytesUserAgent }),
        ...(supportsDiscordBannerBytes && { supportsDiscordBannerBytes: true }),
        ...(storage && { storage }),
        ...(spotify && { spotify }),
        ...(themes && { themes }),
        ...(onSend && { messages: { onSend } }),
        ...((native || nativeMedia || nativeMic || nativeDictation || nativeBridge || nativeNarrator) && { native: {
            load() { assert.fail("Restoring a preference must never load a native DLL"); },
            call() { assert.fail("Restoring a preference must never call native code"); }
        } }),
        settings: {
            ...(requestSidecarRead && { requestSidecarRead }),
            ...(requestSidecarWrite && { requestSidecarWrite }),
            define(schema) {
                if (descriptor) {
                    assert.equal(redefineSettings, true, "one native settings page per bundle");
                    assert.deepEqual(Object.keys(descriptor), Object.keys(schema));
                }
                descriptor = schema;
                definitions.push(schema);
                const storage = {};
                for (const [key, spec] of Object.entries(schema)) {
                    if (strictSettingsAccessors && (spec.type === "button" || spec.type === "notice")) continue;
                    if (!Object.hasOwn(values, key)) values[key] = initialSettings[key] ?? spec.default;
                    const writableNumber = nativeWritableNumbers && spec.type === "number" && spec.writable === true;
                    const writable = !strictSettingsAccessors || spec.type === "switch" || spec.type === "select"
                        || (spec.type === "text" && spec.writable === true) || writableNumber;
                    Object.defineProperty(storage, key, {
                        enumerable: true,
                        get: () => values[key],
                        ...(writable && { set: value => {
                            if (writableNumber) assert.ok(Number.isFinite(value) && value >= spec.min && value <= spec.max);
                            values[key] = value;
                        } })
                    });
                }
                return storage;
            }
        },
        ...(commandsAvailable && { commands: { register(command) { commands.set(command.name, command); } } }),
        onAccountSwitch(handler) { accountListeners.push(handler); },
        onUnload() {},
        gateway: {
            messageCreate: managedMessageAlerts ? "messageCreate" : {}, ...(cacheUi && { messageUpdate: {}, messageDelete: {}, messageDeleteBulk: {} }),
            ...(voiceUpdates && { voiceStateUpdate: "voiceStateUpdate" }),
            ...(visibleVoiceRows && { guildCreate: "guildCreate", guildDelete: "guildDelete" }),
            ...(nativeNewGuildNotifications && { guildCreate: "guildCreate" }),
            ...(guildUpdates && { guildMemberUpdate: "guildMemberUpdate" }),
            ...(relationshipUpdates && { relationshipRemove: "relationshipRemove" }),
            ...(logEvents && {
                guildMemberAdd: "guildMemberAdd", guildMemberRemove: "guildMemberRemove",
                relationshipAdd: "relationshipAdd", relationshipRemove: "relationshipRemove", relationshipUpdate: "relationshipUpdate",
                ...(voiceUpdates && { ready: "ready" })
            })
        },
        on(signal, listener) {
            if (signal === "voiceStateUpdate" || (managedMessageAlerts && signal === "messageCreate")
                || (scopedDiscordPatch && signal === "guildMemberUpdate")
                || (nativeNewGuildNotifications && signal === "guildCreate")) registerEvent(signal, listener);
        },
        ...((guildUpdates || relationshipUpdates || logEvents || managedMessageAlerts || visibleVoiceRows) && {
            hook(signal, handlers) { registerEvent(signal, handlers.after); }
        }),
        sleep(ms) { return waitFor ? waitFor(ms) : new Promise(() => {}); },
        stores: { async sql(...args) { queryCalls.push(args); return readStore ? readStore(...args) : []; } },
        discord: {
            ...requestTimingHooks,
            async me() { return { id: account }; },
            ...(foregroundUser && { foregroundUser }),
            ...(nativeNewGuildNotifications && { applyNewGuildNotificationsForForeground: nativeNewGuildNotifications }),
            async get() { assert.fail("This restored setting must not fetch guild data until hover"); },
            async getForForeground(...args) {
                assert.ok(scopedDiscordRead, "The fixture must not consult Discord without a native action");
                return scopedDiscordRead(...args);
            },
            ...(scopedDiscordPatch && { patchForForeground: scopedDiscordPatch }),
            ...(canPatchForForeground && { canPatchForForeground }),
            ...(cacheUi && { reactingUsers: nativeReactionUsers ?? (async () => {
                assert.fail("The fixture must not read reactions without a choice");
            }) }),
            async favoriteGifs() { assert.fail("Restoring settings must not read GIF favorites"); }
        },
        ui: {
            ...replyDrafts,
            ...(nativeOwnEmbedActions && { addOwnEmbedVisibilityActions: nativeOwnEmbedActions }),
            ...(setWindowCaptionBrand && { setWindowCaptionBrand }),
            ...(visibleVoiceRows && { supportsVisibleChannelDecorationContext: true }),
            ...(openSpotifyResource && { openSpotifyResource }),
            ...(openSteamStoreApp && { openSteamStoreApp }),
            ...(openTelegramUsername && { openTelegramUsername }),
            addComposerButton(options) { composer.push(options); return () => {}; },
            ...(nativeMic && { addAccountButton(options) {
                accountButtons.push(options);
                return Object.assign(() => { accountButtons.splice(accountButtons.indexOf(options), 1); }, { update() {} });
            } }),
            addMessageAction(options) { messageActions.push(options); return () => {}; },
            ...(cacheUi && {
                supportsRevocablePageOnClose: true,
                supportsPageImages: true,
                supportsMessageAccessoryHeader: true,
                addMessageAccessory(options) {
                    messageAccessories.push(options);
                    return Object.assign(() => { messageAccessories.splice(messageAccessories.indexOf(options), 1); }, { update() {} });
                },
                addServerListButton(options) {
                    serverListButtons.push(options);
                    return () => { serverListButtons.splice(serverListButtons.indexOf(options), 1); };
                }
            }),
            addMenuAction(options) { menuActions.push(options); return () => {}; },
            ...(profileSections && {
                addProfileSection(options) {
                    profileBlocks.push(options);
                    return () => { profileBlocks.splice(profileBlocks.indexOf(options), 1); };
                }
            }),
            ...(nativeShortcuts && {
                addShortcut(options) {
                    shortcuts.push(options);
                    return () => { shortcuts.splice(shortcuts.indexOf(options), 1); };
                }
            }),
            addProfileTab(options) { profileTabs.push(options); return () => {}; },
            addUserPanel(options) { if (userPanel) return userPanel(options); assert.fail("Restoring a music option must not attach a player"); },
            addChannelDecoration() { registered.channelBadges++; return () => { registered.channelBadges--; }; },
            addServerTooltip() {
                registered.serverTooltip++;
                return Object.assign(() => { registered.serverTooltip--; }, { isLatest: () => false, update() {} });
            },
            ...(currentPlaceAvailable && { currentPlace() {
                return readPlace ? readPlace() : { currentUserId: account, channelId: "223456789012345678", guildId: "323456789012345678" };
            } }),
            openPage(options) { pages.push(options); return { close() {} }; },
            openRevocablePage(options) {
                privatePages.push(options);
                return { revoke() {} };
            },
            ...(chooseLocalFile && { chooseLocalFile }),
            ...(chooseLocalFiles && { chooseLocalFiles }),
            ...(nativePageInput && { supportsRevocablePageInput: true }),
            ...(supportsFileDownloads && { offerFileDownload: saveLocalFile ?? (() => assert.fail("Unexpected file export")) }),
            openUrl(url) { if (openExternalUrl) return openExternalUrl(url); assert.fail("The fixture must not open a URL"); },
            notify(options) {
                if (!managedMessageAlerts) assert.fail("The fixture has no gateway messages");
                const notification = { options, dismissed: false };
                notifications.push(notification);
                return () => { notification.dismissed = true; };
            },
            toast() {},
            choose(options) { if (nativeChoice) return nativeChoice(options); assert.fail("This fixture must not open a file choice"); },
            copy(value) { clipboard.push(value); if (value.startsWith("{")) copies.push(JSON.parse(value)); },
            async showSheet(options) { sheets.push(options); return showNativeSheet ? showNativeSheet(options) : 0; }
        }
    };
    runInNewContext(outputFiles[0].text, { phoenix, Uint8Array });
    return { get descriptor() { return descriptor; }, definitions, commands, values, composer, accountButtons, pages, privatePages, messageActions, messageAccessories, serverListButtons,
        menuActions, shortcuts, profileTabs, profileBlocks, clipboard, copies, sheets, registered, queryCalls, events, notifications,
        switchAccount(id) { for (const listener of accountListeners) listener(id); } };
}

function openCompactBackpackTools(fixture) {
    fixture.composer.find(button => button.label === "Backpack").onPress({ currentUserId: account });
    const home = fixture.privatePages.at(-1);
    const tools = home.sections.flatMap(section => section.buttons ?? []).find(button => button.label === "Tous les outils");
    assert.ok(tools, "Expected the native compact Backpack to link to its tools");
    tools.onPress();
    return fixture.privatePages.at(-1);
}

test("first-install Cloud waits for a verified native foreground account before showing setup", async () => {
    const data = new Map();
    const startup = Promise.withResolvers();
    const retry = Promise.withResolvers();
    let foreground = null;
    const f = await startFixture("desktop-suite-entry.mjs", {
        storage: data,
        fetch() { assert.fail("The first-install sheet must not make a network request"); },
        waitFor(ms) {
            if (ms === 4000) return startup.promise;
            if (ms === 2000) return retry.promise;
            return new Promise(() => {});
        },
        readPlace: () => ({ currentUserId: foreground })
    });
    startup.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.sheets, []);
    assert.equal(data.has("cloudOnboarding.v1"), false);

    foreground = account;
    f.switchAccount(account);
    retry.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(data.get("cloudOnboarding.v1"), "handled");
    assert.deepEqual(f.sheets.slice(0, 2).map(sheet => sheet.title), ["Activer Midnightcord Cloud ?", "Configurer le Cloud"]);
});

test("the desktop bundle restores only the active account's last channel without commands", async () => {
    const saved = { channelId: "423456789012345678", guildId: null };
    const key = "midnightcord.keep-current-channel.v1:" + account;
    const storage = new Map([[key, saved]]);
    const opened = [];
    const f = await startFixture("desktop-suite-entry.mjs", {
        commandsAvailable: false, storage,
        initialPreferences: { KeepCurrentChannel: { enabled: true } },
        readStore(query, owner, cacheKey, id) {
            return owner === account && id === saved.channelId && query.includes("AS verified") ? [{ verified: 1 }] : [];
        },
        openExternalUrl(url) { opened.push(url); }
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.descriptor.keepCurrentChannelEnabled.type, "switch");
    assert.equal(f.values.keepCurrentChannelEnabled, true);
    assert.deepEqual(opened, ["discord://-/channels/@me/" + saved.channelId]);
    assert.deepEqual(storage.get(key), saved);
});

test("the desktop bundle starts overdue reminders from the persisted native setting", async () => {
    const overdue = Date.now() - 60_000;
    const key = "MessageReminders:v1:" + account;
    const storage = new Map([[key, {
        version: 1,
        reminders: [{
            id: "saved-reminder", guildId: "323456789012345678", channelId: "223456789012345678", messageId: "423456789012345678",
            preview: "", author: "", createdAt: overdue - 1000, dueAt: overdue, notifiedAt: null
        }]
    }]]);
    const f = await startFixture("desktop-suite-entry.mjs", {
        managedMessageAlerts: true, initialSettings: { messageRemindersEnabled: true }, storage
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.notifications[0]?.options.title, "Rappel Midnightcord");
    assert.ok(storage.get(key).reminders[0].notifiedAt > overdue);
});

test("the desktop bundle reads the native interface language when Backpack opens", async () => {
    const f = await startFixture("desktop-suite-entry.mjs", {
        redefineSettings: true, cacheUi: true, nativePageInput: true, initialSettings: { copyUserMentionEnabled: true }
    });
    const catalogue = f.descriptor.midnightcordPlugins;
    assert.equal(f.descriptor.midnightcordLanguage.type, "select");
    catalogue.onPress();
    assert.equal(f.privatePages.at(-1).title, "Modules de Midnightcord");

    f.values.midnightcordLanguage = "es";
    f.descriptor.midnightcordLanguage.onChange("es");
    assert.equal(f.definitions.length, 2);
    assert.equal(f.descriptor.midnightcordPlugins.title, "Complementos de Midnightcord");
    assert.equal(f.descriptor.midnightcordPlugins.onPress, catalogue.onPress);
    assert.equal(f.values.copyUserMentionEnabled, true);
    assert.equal(f.descriptor.copyUserMentionEnabled.type, "switch");
    f.descriptor.midnightcordPlugins.onPress();
    const translated = f.privatePages.at(-1);
    assert.equal(translated.title, "Complementos de Midnightcord");
    assert.equal(translated.sections[0].buttons[0].label, "Ordenar");
    const search = translated.sections.find(section => section.type === "input");
    assert.equal(search.label, "Buscar complementos");
    search.onSubmit("CopyUserMention");
    const results = f.privatePages.at(-1).sections.filter(section => section.type === "text" && section.title);
    assert.deepEqual(Array.from(results, section => section.title), ["Mentions"]);
});

test("the saved language takes precedence over a local Classic build default", async () => {
    const initialPreferences = { AutoTranslateMidnightcord: { language: "zh" } };
    const imported = await startFixture("desktop-suite-entry.mjs", { initialPreferences });
    assert.equal(imported.definitions.length, 1);
    assert.equal(imported.descriptor.midnightcordPlugins.title, "Midnightcord 插件");
    const saved = await startFixture("desktop-suite-entry.mjs", {
        initialPreferences, redefineSettings: true, initialSettings: { midnightcordLanguage: "en", copyUserUrlsEnabled: true }
    });
    assert.equal(saved.definitions.length, 2);
    assert.equal(saved.descriptor.midnightcordPlugins.title, "Midnightcord plugins");
    assert.equal(saved.values.copyUserUrlsEnabled, true);
    assert.equal(saved.values.midnightcordLanguage, "en");
});

test("the desktop bundle exposes the Title options only through a supported native host", async () => {
    const calls = [];
    const initialPreferences = { Title: { enabled: true, title: "Import Classic" } };
    const f = await startFixture("desktop-suite-entry.mjs", {
        initialPreferences,
        initialSettings: { titleWindowBrand: "Réglage enregistré" },
        async setWindowCaptionBrand(value) { calls.push(value); return true; }
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.descriptor.titleEnabled.type, "switch");
    assert.equal(f.descriptor.titleWindowBrand.writable, true);
    assert.deepEqual(calls, ["Réglage enregistré"]);

    f.values.titleEnabled = false;
    await f.descriptor.titleEnabled.onChange(false);
    assert.deepEqual(calls, ["Réglage enregistré", null]);

    const unsupported = await startFixture("desktop-suite-entry.mjs", { initialPreferences });
    assert.equal(unsupported.descriptor.titleEnabled, undefined);
});

test("the built desktop bundle suppresses only managed message banners when the foreground account is sharing", async () => {
    const recipient = "423456789012345678";
    const message = {
        type: 0, channel_id: "523456789012345678", author: { id: recipient, username: "Ami" }
    };
    const ownVoice = { user_id: account, channel_id: "623456789012345678", session_id: "fixture-voice" };
    const settings = { messageNotifierEnabled: true, messageNotifierUsers: recipient, privacyShieldEnabled: true };
    const f = await startFixture("desktop-suite-entry.mjs", {
        voiceUpdates: true, managedMessageAlerts: true, initialSettings: settings,
        readStore() { return [{ channelName: "Privé" }]; }
    });
    const run = async id => {
        f.events.get("messageCreate")({ ...message, id });
        await new Promise(resolve => setImmediate(resolve));
    };
    assert.ok(f.descriptor.privacyShieldEnabled);
    await run("723456789012345678");
    assert.equal(f.notifications.length, 1);
    f.events.get("voiceStateUpdate")({ ...ownVoice, self_stream: true }, true);
    assert.equal(f.notifications[0].dismissed, true);
    await run("823456789012345678");
    assert.equal(f.notifications.length, 1);
    f.events.get("voiceStateUpdate")({ ...ownVoice, self_stream: false }, true);
    await run("923456789012345678");
    assert.equal(f.notifications.length, 2);

    const older = await startFixture("desktop-suite-entry.mjs", {
        managedMessageAlerts: true, initialSettings: settings, readStore() { return [{ channelName: "Privé" }]; }
    });
    assert.equal(older.descriptor.privacyShieldEnabled, undefined);
    older.events.get("messageCreate")({ ...message, id: "723456789012345678" });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(older.notifications.length, 1);
});

test("the desktop bundle opens MessagePeek from settings and keeps it hidden during a protected share", async () => {
    const channel = "523456789012345678";
    const author = "623456789012345678";
    const message = "723456789012345678";
    const f = await startFixture("desktop-suite-entry.mjs", {
        cacheUi: true,
        voiceUpdates: true,
        managedMessageAlerts: true,
        initialPreferences: { MessagePeek: { enabled: true, hideMuted: true } },
        initialSettings: { privacyShieldEnabled: true },
        readStore(query, owner, muted) {
            assert.match(query, /private_channels AS MATERIALIZED/u);
            assert.equal(owner, account);
            assert.equal(muted, "unmuted");
            return [
                { owner, channel: null },
                { owner: null, channel, message, kind: 1, conversation: "Nora", author, authorName: "Nora", body: "Salut !" }
            ];
        }
    });
    const open = async () => {
        f.descriptor.messagePeekOpen.onPress();
        await new Promise(resolve => setImmediate(resolve));
    };
    assert.equal(f.descriptor.messagePeekEnabled.type, "switch");
    assert.equal(f.values.messagePeekEnabled, true);
    assert.equal(f.values.messagePeekHideMuted, true);
    assert.equal(f.queryCalls.length, 0);
    const voice = { user_id: account, channel_id: channel, session_id: "fixture-voice" };
    f.events.get("voiceStateUpdate")({ ...voice, self_stream: true }, true);
    await open();
    assert.equal(f.queryCalls.length, 0);
    f.events.get("voiceStateUpdate")({ ...voice, self_stream: false }, true);
    await open();
    assert.equal(f.queryCalls.length, 1);
    assert.equal(f.privatePages.at(-1).title, "Aperçu de mes messages privés");
    assert.match(f.privatePages.at(-1).sections[0].text, /Nora · Salut !/u);
});

test("QuietHours filters native Midnightcord alerts after the user enables it in settings", async () => {
    const recipient = "423456789012345678";
    const other = "923456789012345678";
    const message = { type: 0, channel_id: "523456789012345678" };
    const now = new Date();
    const minute = now.getHours() * 60 + now.getMinutes();
    function clock(offset) {
        const time = (minute + offset + 1440) % 1440;
        return [Math.floor(time / 60), time % 60].map(value => String(value).padStart(2, "0")).join(":");
    }
    const f = await startFixture("desktop-suite-entry.mjs", {
        managedMessageAlerts: true,
        initialSettings: {
            messageNotifierEnabled: true, messageNotifierUsers: recipient + ", " + other,
            quietHoursAlertsStart: clock(-60), quietHoursAlertsEnd: clock(60), quietHoursAlertsVipUsers: recipient
        },
        readStore() { return [{ channelName: "Privé" }]; }
    });
    const emit = async (id, author) => {
        f.events.get("messageCreate")({ ...message, id, author: { id: author } });
        await new Promise(resolve => setImmediate(resolve));
    };
    assert.equal(f.descriptor.quietHoursAlertsEnabled.type, "switch");
    assert.equal(f.descriptor.quietHoursAlertsEnabled.default, false);
    await emit("723456789012345678", other);
    assert.equal(f.notifications.length, 1);
    f.values.quietHoursAlertsEnabled = true;
    f.descriptor.quietHoursAlertsEnabled.onChange();
    await emit("823456789012345678", other);
    assert.equal(f.notifications.length, 1);
    await emit("623456789012345678", recipient);
    assert.equal(f.notifications.length, 2);
});

test("the desktop bundle restores SmartPingFilters and filters verified mentions from its notification path", async () => {
    const authorId = "423456789012345678";
    const dm = "523456789012345678";
    const f = await startFixture("desktop-suite-entry.mjs", {
        managedMessageAlerts: true,
        initialPreferences: {
            SmartPingFilters: { enabled: true, blockedUsers: authorId, blockedKeywords: "mise à jour", blockEveryone: true, blockMode: "ghost" }
        },
        initialSettings: { pingNotificationsEnabled: true, pingNotificationsIgnoreMuted: false },
        readStore(query) {
            if (query.includes("matched_message AS")) return [{ general: 0 }];
            assert.match(query, /AS mentioned/u);
            return [{ type: 1, mentioned: 1 }];
        }
    });
    const emit = async id => {
        f.events.get("messageCreate")({ type: 0, channel_id: dm, id, author: { id: authorId } });
        await new Promise(resolve => setImmediate(resolve));
    };
    assert.equal(f.descriptor.smartPingFiltersEnabled.type, "switch");
    assert.equal(f.values.smartPingFiltersEnabled, true);
    assert.equal(f.values.smartPingFiltersBlockedUsers, authorId);
    assert.equal(f.values.smartPingFiltersBlockedKeywords, "mise à jour");
    assert.equal(f.values.smartPingFiltersBlockEveryone, true);
    assert.equal(f.descriptor.smartPingFiltersBlockMode, undefined);
    await emit("623456789012345678");
    assert.ok(f.queryCalls.some(([query]) => query.includes("matched_message AS")));
    assert.equal(f.notifications.length, 0);
    f.values.smartPingFiltersEnabled = false;
    f.descriptor.smartPingFiltersEnabled.onChange();
    await emit("723456789012345678");
    assert.equal(f.notifications[0]?.options.title, "Nouvelle mention Discord");
});

test("the desktop suite restores image address and quiet digest choices without turning on alerts", async () => {
    const f = await startFixture("desktop-suite-entry.mjs", {
        strictSettingsAccessors: true, nativePageInput: true, cacheUi: true, storage: new Map(),
        initialPreferences: { ImageFilename: { showFullUrl: true }, QuietHours: { quietDigest: false } }
    });
    assert.equal(f.values.imageFilenameShowAddress, true);
    assert.equal(f.values.quietHoursAlertsDigest, false);
    assert.equal(f.values.quietHoursAlertsEnabled, false);
    await f.commands.get("midnightcord-restaurer").execute("", {
        currentUserId: account, channelId: "223456789012345678",
        options: { fichier: { data: new TextEncoder().encode(JSON.stringify({ plugins: {
            ImageFilename: { showFullUrl: false }, QuietHours: { quietDigest: true, quietVipUsers: "fixture-ignore" }
        } })) } },
        reply() {}
    });
    assert.equal(f.values.imageFilenameShowAddress, false);
    assert.equal(f.values.quietHoursAlertsDigest, true);
    assert.equal(f.values.quietHoursAlertsVipUsers, "");
    assert.equal(f.values.quietHoursAlertsEnabled, false);
    const toolbox = openCompactBackpackTools(f);
    toolbox.sections.flatMap(section => section.buttons ?? []).find(button => button.label === "Copier mes réglages").onPress();
    assert.equal(f.copies.at(-1).plugins.ImageFilename.showFullUrl, false);
    assert.deepEqual(f.copies.at(-1).plugins.QuietHours, { quietDigest: true });
    assert.deepEqual(f.notifications, []);
});

test("the built desktop bundle mounts the timestamp picker next to the compose controls at startup", async () => {
    const channelId = "223456789012345678";
    const contributions = [];
    const f = await startFixture("desktop-suite-entry.mjs", {
        cacheUi: true,
        nativePageInput: true,
        onSend() {},
        initialPreferences: { SendTimestamps: { enabled: true } },
        replyDrafts: { async insertComposerForForeground(options) { contributions.push(options); return true; } }
    });
    const picker = f.composer.find(item => item.label === "Insérer un horodatage Discord");
    assert.ok(picker);
    picker.onPress({ currentUserId: account, channelId });
    f.privatePages.at(-1).sections.find(section => section.type === "input").onSubmit("2027-01-02 14:30");
    f.privatePages.at(-1).sections.find(section => section.type === "buttons").buttons[0].onPress();
    const preview = f.privatePages.at(-1);
    const markup = preview.sections.find(section => section.type === "code").text;
    assert.match(markup, /^<t:\d+>$/);
    assert.deepEqual(contributions, []);
    preview.sections.find(section => section.type === "buttons").buttons[0].onPress();
    assert.equal(contributions.length, 1);
    assert.deepEqual({ ...contributions[0] }, { accountId: account, channelId, text: markup + " " });
    assert.equal(f.descriptor.sendTimestampsPickerOpen.type, "button");
});

test("the desktop bundle registers the imported Classic role tint in the native message body", async () => {
    const messageId = "623456789012345678";
    const f = await startFixture("desktop-suite-entry.mjs", {
        cacheUi: true,
        initialPreferences: { RoleColorEverywhere: { enabled: true, colorChatMessages: true, messageSaturation: 40 } },
        readStore(query, ...args) {
            assert.match(query, /assigned_ids/);
            assert.ok(args.includes(account));
            assert.ok(args.includes(messageId));
            return [{ color: 0x123456 }];
        }
    });
    assert.equal(f.descriptor.roleColorEverywhereEnabled.default, true);
    assert.equal(f.values.roleColorEverywhereIntensity, "40");
    const active = f.messageAccessories.slice();
    f.values.roleColorEverywhereEnabled = false;
    f.descriptor.roleColorEverywhereEnabled.onChange();
    const removed = active.filter(item => !f.messageAccessories.includes(item));
    assert.equal(removed.length, 1);
    const disabled = new Set(f.messageAccessories);
    f.values.roleColorEverywhereEnabled = true;
    f.descriptor.roleColorEverywhereEnabled.onChange();
    const accessory = f.messageAccessories.find(item => !disabled.has(item));
    assert.equal(accessory.placement, "content");
    const result = await accessory.render({ messageId, currentUserId: null, channelId: null });
    assert.equal(result?.textColor, 0x66123456);
});

test("the desktop catalogue restores Classic narrator choices and an exact cooldown without starting speech", async t => {
    const storage = new Map(), approvals = [], replies = [], backups = [];
    const f = await startFixture("desktop-suite-entry.mjs", {
        nativeNarrator: true, storage, cacheUi: true, nativePageInput: true, logEvents: true, voiceUpdates: true,
        strictSettingsAccessors: true, nativeWritableNumbers: true,
        initialPreferences: { VcNarratorCustom: { announceOthersMute: true, announceOthersStream: true, stateChangeCooldownMs: 250 } },
        initialSettings: { announceOthersStream: false, stateChangeCooldownMs: 750 },
        async saveLocalFile({ data }) {
            backups.push(JSON.parse(new TextDecoder().decode(data)));
            return "saved";
        },
        showNativeSheet() {
            const approval = Promise.withResolvers();
            approvals.push(approval.resolve);
            return approval.promise;
        }
    });
    const restore = options => f.commands.get("midnightcord-restaurer").execute("", {
        currentUserId: account, channelId: "223456789012345678",
        options: { fichier: { data: new TextEncoder().encode(JSON.stringify({ plugins: { VcNarratorCustom: options } })) } },
        reply(message) { replies.push(message); }
    });
    assert.equal(f.descriptor.announceOthersMute.default, true);
    assert.equal(f.descriptor.announceOthersStream.default, true);
    assert.equal(f.values.announceOthersStream, false);
    assert.equal(f.values.vcNarratorEnabled, false);
    const cooldown = f.descriptor.stateChangeCooldownMs;
    assert.deepEqual([cooldown.type, cooldown.writable, cooldown.min, cooldown.max, cooldown.default],
        ["number", true, 0, 10_000, 250]);
    assert.equal(f.values.stateChangeCooldownMs, 750);
    const exportSettings = async () => {
        const index = backups.length;
        f.descriptor.midnightcordSaveExport.onPress();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(backups.length, index + 1);
        return backups[index].settings.plugins.VcNarratorCustom;
    };
    assert.equal(Object.hasOwn(await exportSettings(), "stateChangeCooldownMs"), false);
    f.descriptor.midnightcordPlugins.onPress();
    f.privatePages.at(-1).sections.find(section => section.type === "input").onSubmit("Narrateur vocal");
    const entry = f.privatePages.at(-1).sections.find(section => section.type === "text" && section.title === "Narrateur vocal");
    assert.ok(entry, "The narrator is available in the settings catalogue while disabled");

    const updated = restore({
        announceSelfStream: true, announceOthersStream: "true", enabled: true, voice: "fixture-local-voice",
        stateChangeCooldownMs: 10_000
    });
    assert.equal(approvals.length, 1);
    assert.match(f.sheets.at(-1).text, /Annoncer mes partages d’écran/u);
    assert.match(f.sheets.at(-1).text, /Délai entre annonces du même type/u);
    assert.doesNotMatch(f.sheets.at(-1).text, /fixture-local-voice/u);
    assert.equal(f.values.announceSelfStream, false);
    assert.equal(f.values.stateChangeCooldownMs, 750);
    approvals[0](0);
    await updated;
    assert.equal(f.values.announceSelfStream, true);
    assert.equal(f.values.announceOthersMute, true);
    assert.equal(f.values.announceOthersStream, false);
    assert.equal(f.values.vcNarratorEnabled, false);
    assert.equal(f.values.stateChangeCooldownMs, 10_000);
    assert.equal((await exportSettings()).stateChangeCooldownMs, 10_000);
    for (const value of [-1, 750, "250", 10_001]) await restore({ stateChangeCooldownMs: value });
    assert.equal(approvals.length, 1);
    assert.equal(f.values.stateChangeCooldownMs, 10_000);

    const stale = restore({ announceOthersDeafen: true });
    assert.equal(approvals.length, 2);
    f.values.announceOthersDeafen = true;
    approvals[1](0);
    await stale;
    assert.match(replies.at(-1), /Les réglages ont changé pendant l’aperçu/u);

    const zero = restore({ stateChangeCooldownMs: 0 });
    assert.equal(approvals.length, 3);
    approvals[2](0);
    await zero;
    assert.equal(f.values.stateChangeCooldownMs, 0);
    assert.deepEqual(await exportSettings(), {
        announceOthersMute: true, announceOthersDeafen: true, announceOthersStream: false, announceSelfStream: true,
        stateChangeCooldownMs: 0
    });
    assert.deepEqual(f.queryCalls, []);
    assert.equal(storage.size, 0);

    await t.test("an older desktop keeps its locally chosen cooldown", async () => {
        const previous = await startFixture("desktop-suite-entry.mjs", {
            nativeNarrator: true, storage: new Map(), strictSettingsAccessors: true, logEvents: true, voiceUpdates: true,
            initialSettings: { stateChangeCooldownMs: 1337 }
        });
        const replies = [];
        const changes = { plugins: { VcNarratorCustom: { stateChangeCooldownMs: 500 } } };
        await previous.commands.get("midnightcord-restaurer").execute("", {
            currentUserId: account, channelId: "223456789012345678",
            options: { fichier: { data: new TextEncoder().encode(JSON.stringify(changes)) } },
            reply(message) { replies.push(message); }
        });
        assert.match(replies.at(-1), /Aucun réglage modifiable sur cette version/u);
        assert.equal(previous.values.stateChangeCooldownMs, 1337);
        assert.equal(previous.values.vcNarratorEnabled, false);
        assert.deepEqual(previous.sheets, []);
        assert.deepEqual(previous.queryCalls, []);
    });
});

test("the built standalone narrator loads portable defaults with its local switch off", async () => {
    const storage = new Map();
    const f = await startFixture("vc-narrator-entry.mjs", {
        nativeNarrator: true, storage, logEvents: true, voiceUpdates: true,
        initialPreferences: {
            VcNarratorCustom: {
                announceOthersMute: true, announceOthersDeafen: false, announceSelfStream: true, enabled: true,
                stateChangeCooldownMs: 500
            }
        }
    });
    assert.equal(f.values.vcNarratorEnabled, false);
    assert.equal(f.values.announceOthersMute, true);
    assert.equal(f.values.announceOthersDeafen, false);
    assert.equal(f.values.announceOthersStream, false);
    assert.equal(f.values.announceSelfStream, true);
    assert.equal(f.values.stateChangeCooldownMs, 500);
    assert.deepEqual(f.queryCalls, []);
    assert.equal(storage.size, 0);
});

test("the built desktop bundle exposes the native event journals and restores LastSeen without collecting anything", async () => {
    const stock = await startFixture("desktop-suite-entry.mjs");
    assert.equal(stock.descriptor.eventLogsMembersEnabled, undefined);
    assert.equal(stock.descriptor.eventLogsRelationshipsEnabled, undefined);
    assert.equal(stock.descriptor.eventLogsVoiceEnabled, undefined);
    assert.equal(stock.descriptor.eventLogsTimelineOpen, undefined);
    assert.equal(stock.descriptor.eventLogsModerationOpen, undefined);
    assert.equal(stock.descriptor.lastSeenEnabled, undefined);
    const storage = new Map();
    const f = await startFixture("desktop-suite-entry.mjs", { storage, cacheUi: true, profileSections: true, logEvents: true, voiceUpdates: true });
    assert.equal(f.descriptor.eventLogsMembersEnabled.default, false);
    assert.equal(f.descriptor.eventLogsRelationshipsEnabled.default, false);
    assert.equal(f.descriptor.eventLogsVoiceEnabled.default, false);
    assert.ok(f.descriptor.eventLogsMembersOpen.title.includes("arrivées"));
    assert.ok(f.descriptor.eventLogsRelationshipsOpen.title.includes("relations"));
    assert.equal(f.descriptor.eventLogsVoiceOpen.title, "Journal de mon appel vocal");
    assert.equal(f.descriptor.eventLogsTimelineOpen.type, "button");
    assert.equal(f.descriptor.eventLogsModerationOpen.type, "button");
    f.descriptor.eventLogsTimelineOpen.onPress();
    await new Promise(resolve => setImmediate(resolve));
    const timeline = f.privatePages.at(-1);
    assert.equal(timeline.title, "Journal des événements");
    assert.match(timeline.sections[0].text, /^Aucun événement confirmé/u);
    assert.equal(f.sheets.length, 0);
    assert.equal(f.descriptor.lastSeenEnabled.default, false);
    await f.commands.get("midnightcord-restaurer").execute("", {
        currentUserId: account, channelId: "223456789012345678",
        options: { fichier: { filename: "midnightcord.json", data: new TextEncoder().encode(JSON.stringify({
            plugins: { LastSeen: { enabled: true, language: "fr" } }
        })) } }, reply() {}
    });
    assert.equal(f.values.lastSeenEnabled, true);
    assert.equal(f.values.lastSeenLanguage, "fr");
    assert.equal(f.profileBlocks.find(section => section.title === "Dernière activité visible")
        ?.render({ currentUserId: account, userId: "523456789012345678" }), null);
    assert.deepEqual(f.queryCalls, []);
    assert.equal(storage.size, 0);
});

test("the built desktop bundle opens a LastSeen observation without a native profile-section renderer", async () => {
    const userId = "523456789012345678";
    const key = "midnightcord.last-seen.v1:" + account;
    const observed = [{ user: userId, at: Date.now() - 60_000, kind: "reaction" }];
    const storage = new Map([[key, observed]]);
    const f = await startFixture("desktop-suite-entry.mjs", {
        cacheUi: true, logEvents: true, storage, commandsAvailable: false,
        initialPreferences: { LastSeen: { enabled: true, language: "fr" } },
        fetch() { assert.fail("Looking at a saved LastSeen observation must stay local"); }
    });
    assert.equal(f.profileBlocks.length, 0);
    assert.equal(f.descriptor.lastSeenEnabled.type, "switch");
    const action = f.menuActions.find(item => item.target === "user" && item.label === "Dernière activité visible");
    const context = { target: "user", id: userId, userId, currentUserId: account };
    const before = f.privatePages.length;
    assert.equal(action.visible(context), true);
    assert.equal(f.privatePages.length, before);
    action.onPress(context);
    const page = f.privatePages.at(-1);
    assert.equal(f.privatePages.length, before + 1);
    assert.equal(page.title, "Dernière activité visible");
    assert.match(page.sections[0].text, /réaction dans un salon consulté/u);
    assert.equal(typeof page.onClose, "function");
    assert.deepEqual(f.queryCalls, []);
    assert.deepEqual(storage.get(key), observed);
});

test("the built desktop bundle exposes the microphone tester only with its pinned Windows library", async () => {
    const without = await startFixture("desktop-suite-entry.mjs");
    assert.equal(without.descriptor.micLoopbackTesterEnabled, undefined);
    const f = await startFixture("desktop-suite-entry.mjs", { nativeMic: true });
    assert.equal(f.descriptor.micLoopbackTesterEnabled.type, "switch");
    assert.equal(f.descriptor.micLoopbackTesterToggle.type, "button");
    assert.equal(f.accountButtons.length, 0);
    f.values.micLoopbackTesterEnabled = true;
    f.descriptor.micLoopbackTesterEnabled.onChange();
    assert.equal(f.accountButtons[0].label, "Test du microphone");
    f.values.micLoopbackTesterEnabled = false;
    f.descriptor.micLoopbackTesterEnabled.onChange();
    assert.equal(f.accountButtons.length, 0);
});

test("the built desktop bundle exposes the local dictation controls when the matching library is pinned", async () => {
    const without = await startFixture("desktop-suite-entry.mjs");
    assert.equal(without.descriptor.voiceDictationEnabled, undefined);
    const f = await startFixture("desktop-suite-entry.mjs", {
        nativeDictation: true,
        replyDrafts: { insertComposerForForeground() { assert.fail("Enabling dictation must not modify the composer"); } }
    });
    assert.equal(f.descriptor.voiceDictationEnabled.type, "switch");
    assert.equal(f.descriptor.voiceDictationToggle.type, "button");
    assert.equal(f.descriptor.voiceDictationLanguage.type, "select");
    assert.equal(f.composer.some(button => button.label === "Dictée vocale"), false);
    f.values.voiceDictationEnabled = true;
    f.descriptor.voiceDictationEnabled.onChange();
    assert.equal(f.composer.some(button => button.label === "Dictée vocale"), true);
});

test("the built desktop bundle registers DiscordBridge in settings and Backpack without silently sharing a salon", async () => {
    const options = { cacheUi: true, nativePageInput: true, initialSettings: { discordBridgeEnabled: true } };
    const stock = await startFixture("desktop-suite-entry.mjs", options);
    assert.equal(stock.descriptor.discordBridgeEnabled, undefined);
    const bridge = await startFixture("desktop-suite-entry.mjs", {
        ...options,
        nativeBridge: true,
        storage: new Map(),
        readStore() { assert.fail("Opening the association page must never read the Discord cache"); }
    });
    assert.equal(bridge.descriptor.discordBridgeEnabled.type, "switch");
    assert.equal(bridge.descriptor.discordBridgeStop.type, "button");
    const pair = bridge.descriptor.discordBridgePair;
    assert.equal(pair.type, "button");
    pair.onPress();
    assert.equal(bridge.privatePages.at(-1).title, pair.title);
    assert.ok(bridge.privatePages.at(-1).sections.some(section => section.type === "input"));
    const tools = openCompactBackpackTools(bridge);
    assert.ok(tools.sections.some(section => section.buttons?.some(button => button.label === pair.title)));
});

test("the built desktop bundle restores ExpressionCloner through its native plugin setting", async () => {
    const f = await startFixture("desktop-suite-entry.mjs", {
        cacheUi: true,
        initialPreferences: { ExpressionCloner: { enabled: true } }
    });
    assert.equal(f.descriptor.expressionPreviewEnabled.type, "switch");
    assert.equal(f.descriptor.expressionPreviewEnabled.default, true);
    assert.ok(f.messageActions.some(action => action.label === "Expressions du message"));
    assert.deepEqual(f.queryCalls, []);
});

test("the built desktop bundle opens Dynamic Island from its native settings and follows the current voice state", async () => {
    let panel, removed = 0;
    const channelId = "223456789012345678";
    const f = await startFixture("desktop-suite-entry.mjs", {
        voiceUpdates: true, managedMessageAlerts: true,
        readPlace: () => ({ channelId, currentUserId: account }),
        userPanel(options) {
            panel = options;
            return Object.assign(() => { removed++; panel = undefined; }, { update(next) { panel = next; } });
        }
    });
    assert.equal(f.descriptor.dynamicIslandeEnabled.type, "switch");
    assert.equal(panel, undefined);
    f.values.dynamicIslandeEnabled = true;
    f.descriptor.dynamicIslandeEnabled.onChange();
    const voice = f.events.get("voiceStateUpdate");
    voice({ user_id: "423456789012345678", channel_id: channelId, session_id: "another-account", self_stream: true }, true);
    assert.equal(panel, undefined);
    voice({ user_id: account, channel_id: channelId, session_id: "local-voice-session", self_stream: true }, true);
    assert.equal(panel.title, "Tu partages ton écran");
    assert.match(panel.buttons[0].icon, /^<svg/u);
    f.switchAccount("423456789012345678");
    assert.equal(panel, undefined);
    assert.equal(removed, 1);
});

test("the built desktop bundle exposes the on-demand Discord history export in native settings", async () => {
    const channelId = "223456789012345678";
    const requests = [];
    const files = [];
    const f = await startFixture("desktop-suite-entry.mjs", {
        initialSettings: { exportDmEnabled: true },
        readPlace: () => ({ channelId, currentUserId: account }),
        nativeChoice(options) {
            assert.equal(options.title, "Format de l’export du DM");
            return 1;
        },
        readStore(sql, id, key, channel, guild) {
            assert.match(sql, /SELECT 'verified' AS result FROM scope/u);
            assert.deepEqual([id, key, channel, guild], [account, "0".repeat(20) + ":" + channelId.padStart(20, "0"), channelId, ""]);
            return [{ result: "verified" }];
        },
        scopedDiscordRead(id, path) {
            requests.push([id, path]);
            return { status: 200, ok: true, text: () => JSON.stringify([{
                id: "323456789012345678", channel_id: channelId, type: 0, content: "Bonjour du DM",
                author: { username: "fixture" }
            }]) };
        },
        saveLocalFile(file) {
            files.push({ name: file.filename, document: JSON.parse(Buffer.from(file.data).toString()) });
            return "saved";
        }
    });
    assert.equal(f.descriptor.exportDmHistoryOpen.type, "button");
    assert.equal(f.queryCalls.length, 0);
    assert.equal(requests.length, 0);
    f.descriptor.exportDmHistoryOpen.onPress();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests, [[account, `/channels/${channelId}/messages?limit=100`]]);
    assert.match(files[0].name, /^midnightcord-dm-\d{4}-\d{2}-\d{2}-historique-recent\.json$/u);
    assert.equal(files[0].document.source, "discord-history");
    assert.equal(files[0].document.channelId, channelId);
    assert.equal(files[0].document.messages[0].content, "Bonjour du DM");
});

test("the built desktop bundle restores FastPing and inserts a mention through the scoped native draft API", async () => {
    const changes = [];
    const f = await startFixture("desktop-suite-entry.mjs", {
        cacheUi: true, nativePageInput: true,
        replyDrafts: { async insertComposerForForeground(change) { changes.push({ ...change }); return true; } }
    });
    assert.equal(f.descriptor.fastPingEnabled.default, false);
    await f.commands.get("midnightcord-restaurer").execute("", {
        currentUserId: account, channelId: "223456789012345678",
        options: { fichier: { filename: "midnightcord.json", data: new TextEncoder().encode(JSON.stringify({
            plugins: { FastPing: { enabled: true, trailingSpace: false } }
        })) } }, reply() {}
    });
    assert.equal(f.values.fastPingEnabled, true);
    assert.equal(f.values.fastPingTrailingSpace, false);
    f.descriptor.fastPingOpen.onPress();
    const input = f.privatePages.at(-1).sections.find(section => section.type === "input");
    input.onSubmit("523456789012345678");
    const insert = f.privatePages.at(-1).sections.flatMap(section => section.buttons ?? []).find(button => /^Insérer/.test(button.label));
    assert.deepEqual(changes, []);
    insert.onPress();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(changes, [{ accountId: account, channelId: "223456789012345678", text: "<@523456789012345678>" }]);
});

test("QuickMention is available in desktop settings without commands and only inserts the offered author", async () => {
    const changes = [];
    const channelId = "223456789012345678";
    const guildId = "323456789012345678";
    const messageId = "423456789012345678";
    const authorId = "523456789012345678";
    const f = await startFixture("desktop-suite-entry.mjs", {
        commandsAvailable: false,
        replyDrafts: { async insertComposerForForeground(change) { changes.push({ ...change }); return true; } }
    });
    const context = {
        currentUserId: account, channelId, guildId, messageId,
        message: { id: messageId, channel_id: channelId, guild_id: guildId, type: 0, author: { id: authorId } }
    };
    const action = f.messageActions.find(entry => entry.label === "Mentionner l’auteur");
    const toggle = f.descriptor.quickMentionEnabled;
    assert.equal(toggle.default, false);
    assert.equal(action.visible(context), false);
    f.values.quickMentionEnabled = true;
    toggle.onChange();
    assert.equal(action.visible({ ...context, message: { ...context.message, flags: 64 } }), false);
    assert.equal(action.visible({ ...context, channelId: guildId }), false);
    assert.equal(action.visible(context), true);
    await action.onPress({ ...context, message: { ...context.message, author: { id: account } } });
    assert.deepEqual(changes, []);
    assert.equal(action.visible(context), true);
    await action.onPress(context);
    await action.onPress(context);
    assert.deepEqual(changes, [{ accountId: account, channelId, text: "<@523456789012345678> " }]);
    assert.equal(action.visible(context), true);
    f.switchAccount(guildId);
    f.switchAccount(account);
    await action.onPress(context);
    assert.equal(changes.length, 1);
});

test("the built desktop bundle restores the incoming translation settings without starting a session", async () => {
    const f = await startFixture("desktop-suite-entry.mjs", {
        cacheUi: true, nativePageInput: true,
        fetchLoopback() { assert.fail("Translated messages require an explicitly paired provider and channel consent"); }
    });
    assert.equal(f.descriptor.translateReceivedEnabled.default, false);
    await f.commands.get("midnightcord-restaurer").execute("", {
        currentUserId: account, channelId: "223456789012345678",
        options: { fichier: { filename: "midnightcord.json", data: new TextEncoder().encode(JSON.stringify({
            plugins: {
                Translate: { autoTranslateReceived: true, receivedOutput: "ja" },
                MessageTranslate: { skipBotMessages: true, ignoredUsers: account, showIndicator: false }
            }
        })) } }, reply() {}
    });
    assert.equal(f.values.translateReceivedEnabled, true);
    assert.equal(f.values.translateReceivedLanguage, "ja");
    assert.equal(f.values.translateReceivedSkipBots, true);
    assert.equal(f.values.translateReceivedIgnoredUsers, account);
    assert.equal(f.values.translateReceivedShowIndicator, false);
    f.descriptor.translateReceivedSession.onPress();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.sheets.map(sheet => sheet.title), ["Restauration Cloud"]);
    assert.deepEqual(f.queryCalls, []);
});

test("voice arrival notices and invite pauses are available from the bundled native settings", async () => {
    const f = await startFixture("desktop-suite-entry.mjs", {
        logEvents: true, voiceUpdates: true, visibleVoiceRows: true, commandsAvailable: false,
        initialPreferences: {
            VoiceJoinMessages: { enabled: true, friendDirectMessagesSelf: true, allowedFriends: account },
            PauseInvitesForever: { enabled: true }
        },
        scopedDiscordPatch() { assert.fail("Importing a native switch must not modify a server."); }
    });
    assert.equal(f.descriptor.voiceJoinMessagesEnabled.type, "switch");
    assert.equal(f.values.voiceJoinMessagesEnabled, true);
    assert.equal(f.values.voiceJoinMessagesSameRoom, true);
    assert.equal(f.values.voiceJoinMessagesAllowed, account);
    assert.equal(f.descriptor.pauseInvitesForeverEnabled.type, "switch");
    assert.equal(f.descriptor.pauseInvitesForeverOpen.type, "button");
    assert.equal(f.values.pauseInvitesForeverEnabled, true);
    assert.deepEqual(f.queryCalls, []);
    assert.deepEqual(f.sheets, []);
});

test("the built desktop bundle binds a confirmed QuickCSS draft to its foreground account without a current channel", async () => {
    let activeCss = ".example { color: red; }";
    let activeAccount = account;
    let switchAtCommit = false;
    const calls = [];
    const f = await startFixture("desktop-suite-entry.mjs", {
        cacheUi: true, nativePageInput: true, currentPlaceAvailable: false, foregroundUser: () => activeAccount,
        themes: {
            supported() { return true; },
            quickCss() { return activeCss; },
            setQuickCss(css, expected, expectedAccount) {
                calls.push({ css, expected, expectedAccount });
                if (switchAtCommit) activeAccount = "223456789012345678";
                if (activeCss !== expected || activeAccount !== expectedAccount) return false;
                activeCss = css;
                return true;
            }
        }
    });
    const press = label => f.privatePages.at(-1).sections.flatMap(section => section.buttons ?? []).find(button => button.label === label).onPress();
    assert.equal(f.descriptor.quickCssEditor.title, "Modifier le QuickCSS");
    f.descriptor.quickCssEditor.onPress();
    press("Ligne 1");
    press("Modifier cette ligne");
    f.privatePages.at(-1).sections.find(section => section.type === "input").onSubmit(".example { color: blue; }");
    assert.deepEqual(calls, []);
    press("Appliquer le QuickCSS");
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, [{ css: ".example { color: blue; }", expected: ".example { color: red; }", expectedAccount: account }]);

    f.descriptor.quickCssEditor.onPress();
    press("Ligne 1");
    press("Modifier cette ligne");
    f.privatePages.at(-1).sections.find(section => section.type === "input").onSubmit(".example { color: green; }");
    switchAtCommit = true;
    press("Appliquer le QuickCSS");
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls.at(-1), { css: ".example { color: green; }", expected: ".example { color: blue; }", expectedAccount: account });
    assert.equal(activeCss, ".example { color: blue; }");
});

test("the native plugin catalogue stays available while waiting for a verified foreground session", async () => {
    let activeAccount = null;
    const f = await startFixture("desktop-suite-entry.mjs", {
        cacheUi: true, nativePageInput: true, currentPlaceAvailable: false, foregroundUser: () => activeAccount
    });
    const catalogue = f.descriptor.midnightcordPlugins;
    catalogue.onPress();
    assert.equal(f.pages.length, 1);
    assert.equal(f.privatePages.length, 0);
    assert.ok(f.pages[0].sections.some(section => section.type === "buttons"));
    assert.ok(f.pages[0].sections.every(section => section.type !== "input"));

    activeAccount = account;
    catalogue.onPress();
    assert.equal(f.privatePages.length, 1);
    const search = f.privatePages[0].sections.find(section => section.type === "input");
    assert.ok(search);
    search.onSubmit("SecretGuard");
    assert.match(JSON.stringify(f.privatePages.at(-1).sections), /SecretGuard/u);
});

test("the desktop bundle offers only the native app handoffs it actually supports", async () => {
    const opens = [];
    const f = await startFixture("desktop-suite-entry.mjs", {
        cacheUi: true,
        openSpotifyResource(...args) { opens.push(args); },
        openSteamStoreApp(id) { opens.push(["Steam", id]); },
        openTelegramUsername(username) { opens.push(["Telegram", username]); }
    });
    const channelId = "223456789012345678";
    const messageId = "423456789012345678";
    const trackId = "1A2b3C4d5E6f7G8h9I0jKl";
    const context = {
        currentUserId: account, channelId, messageId,
        message: {
            id: messageId, channel_id: channelId,
            content: "https://open.spotify.com/track/" + trackId + "?si=private https://store.steampowered.com/app/730/ https://t.me/Example_User"
        }
    };
    const actions = ["Spotify", "Steam", "Telegram"].map(name => f.messageActions.find(entry => entry.label === "Ouvrir dans " + name));
    assert.equal(f.descriptor.openInAppEnabled.default, false);
    for (const action of actions) assert.equal(action.visible(context), false);
    f.values.openInAppEnabled = true;
    for (const action of actions) assert.equal(action.visible(context), true);
    assert.deepEqual(opens, []);
    for (const action of actions) action.onPress(context);
    assert.deepEqual(opens, [["track", trackId], ["Steam", "730"], ["Telegram", "Example_User"]]);

    const older = await startFixture("desktop-suite-entry.mjs", { cacheUi: true });
    assert.equal(older.descriptor.openInAppEnabled, undefined);
    assert.ok(older.messageActions.every(entry => !/^Ouvrir dans (Spotify|Steam|Telegram)$/.test(entry.label)));
});

test("the desktop bundle exposes the journal exclusion from the active channel's native context menu", async () => {
    const storage = new Map();
    const f = await startFixture("desktop-suite-entry.mjs", { cacheUi: true, guildUpdates: true, storage });
    const channelId = "223456789012345678";
    const context = { target: "channel", id: channelId, channelId, currentUserId: account };
    const add = f.menuActions.find(entry => entry.label === "Exclure ce salon du journal");
    const remove = f.menuActions.find(entry => entry.label === "Retirer ce salon des exclusions du journal");
    const key = "midnightcord.message-journal-exclusions.v1:" + account + ":ignoreChannels";
    assert.equal(add.visible(context), false);
    f.values.messageLoggerEnabled = true;
    assert.equal(add.visible(context), true);
    add.onPress(context);
    assert.equal(storage.get(key), channelId);
    assert.equal(add.visible(context), false);
    assert.equal(remove.visible(context), true);
    remove.onPress(context);
    assert.equal(storage.get(key), "");
    assert.deepEqual(f.queryCalls, []);
});

test("Vencord migration is reachable in native settings and in Backpack", async () => {
    const files = [], backups = [];
    const f = await startFixture("desktop-suite-entry.mjs", {
        initialSettings: { unitConverterUnits: "metric" },
        async chooseLocalFiles(options) {
            files.push({ ...options });
            return [{ filename: "settings.json", data: Uint8Array.from(Buffer.from(
                '{"plugins":{"UnitConverter":{"myUnits":"imperial"}}}'
            )) }];
        },
        async saveLocalFile(file) {
            backups.push(JSON.parse(Buffer.from(file.data).toString("utf8")));
            return "saved";
        }
    });
    const setting = f.descriptor.midnightcordVencordMigration;
    assert.equal(setting.title, "Migrer depuis Vencord");
    f.composer.find(button => button.label === "Backpack").onPress({ currentUserId: account });
    assert.ok(f.pages.at(-1).sections.flatMap(section => section.buttons ?? [])
        .some(button => button.label === setting.title));
    setting.onPress();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(files.length, 1);
    assert.equal(backups.length, 1);
    assert.equal(backups[0].settings.plugins.UnitConverter.myUnits, "metric");
    assert.equal(f.values.unitConverterUnits, "imperial");
});

test("the desktop bundle restores WaitForSlot into native settings without starting a queue", async () => {
    const f = await startFixture("desktop-suite-entry.mjs", {
        visibleVoiceRows: true,
        voiceUpdates: true,
        initialPreferences: { WaitForSlot: { enabled: true, autoJoin: true } }
    });
    assert.equal(f.descriptor.waitForSlotEnabled.type, "switch");
    assert.equal(f.values.waitForSlotEnabled, true);
    assert.equal(f.descriptor.waitForSlotCancel.type, "button");
    assert.ok(f.menuActions.some(item => item.target === "channel" && item.label === "Attendre une place en vocal"));
    assert.equal(f.queryCalls.length, 0);
    assert.equal(f.descriptor.waitForSlotAutoJoin, undefined);
});

test("cache-backed modules expose native switches and ServerSearch works from the composer and server list", async () => {
    const f = await startFixture("desktop-suite-entry.mjs", {
        cacheUi: true,
        nativePageInput: true,
        relationshipUpdates: true,
        storage: new Map(),
        readStore(query, owner) {
            assert.match(query, /FROM guilds/);
            assert.equal(owner, account);
            return [{ account, id: null, name: null }, { account: null, id: "323456789012345678", name: "Mon serveur" }];
        }
    });
    assert.equal(f.descriptor.messageLinkEmbedsEnabled.type, "switch");
    assert.equal(f.descriptor.lastActiveEnabled.type, "switch");
    assert.equal(f.descriptor.betterInvitesEnabled.type, "switch");
    assert.equal(f.descriptor.whoReactedEnabled.type, "switch");
    assert.equal(f.descriptor.friendsSinceEnabled.type, "switch");
    assert.equal(f.descriptor.friendshipRanksEnabled.type, "switch");
    assert.equal(f.descriptor.showConnectionsEnabled.type, "switch");
    assert.equal(f.descriptor.betterSessionsEnabled.type, "switch");
    assert.ok(f.menuActions.some(action => action.label === "Date d’amitié"));
    assert.ok(f.menuActions.some(action => action.label === "Rang d’amitié"));
    assert.ok(f.menuActions.some(action => action.label === "Afficher les comptes liés"));
    assert.equal(f.descriptor.songLinkEnabled.type, "switch");
    assert.equal(f.descriptor.streaksEnabled.type, "switch");
    assert.equal(f.descriptor.streaksEnabled.default, false);
    assert.equal(f.descriptor.ghostedEnabled.type, "switch");
    assert.equal(f.descriptor.ghostedOpen.type, "button");
    assert.equal(f.descriptor.iRememberYouEnabled.type, "switch");
    assert.ok(f.menuActions.some(action => action.label === "Aller à son dernier message"));
    assert.equal(f.descriptor.channelTabsEnabled.type, "switch");
    assert.equal(f.descriptor.channelTabsOpen.type, "button");
    assert.equal(f.descriptor.pinDmsEnabled.default, false);
    assert.equal(f.descriptor.pinDmsOpen.type, "button");
    assert.equal(f.descriptor.recentDmSwitcherEnabled.default, false);
    assert.equal(f.descriptor.recentDmSwitcherOpen.type, "button");
    assert.equal(f.descriptor.relationshipNotifierEnabled.default, false);
    assert.equal(f.descriptor.relationshipNotifierFriends.default, true);
    assert.equal(f.descriptor.replyPingControlEnabled.default, false);
    assert.equal(f.descriptor.replyPingControlWhitelist.type, "text");
    assert.equal(f.descriptor.messageLoggerIgnoreWebhooks.default, true);
    assert.equal(f.descriptor.messageLoggerArchiveRetention.default, "86400000");
    assert.equal(f.descriptor.messageLoggerCacheLimit.default, "128");
    assert.ok(f.menuActions.some(action => action.label === "Ouvrir dans un nouvel onglet"));
    assert.ok(f.messageActions.some(action => action.label === "Prévisualiser l’invitation Discord"));
    assert.equal(f.descriptor.serverSearchEnabled.type, "switch");
    assert.equal(f.descriptor.serverSearchOpen.type, "button");
    assert.ok(f.messageAccessories.some(accessory => accessory.placement === "content"));
    assert.deepEqual(f.serverListButtons, []);
    assert.deepEqual(f.queryCalls, []);

    f.values.serverSearchEnabled = true;
    f.descriptor.serverSearchEnabled.onChange(true);
    assert.equal(f.serverListButtons[0].label, "Rechercher un serveur");
    const tools = openCompactBackpackTools(f);
    tools.sections.flatMap(section => section.buttons ?? []).find(button => button.label === "Rechercher un serveur").onPress();
    await new Promise(resolve => setImmediate(resolve));
    const search = f.privatePages.at(-1);
    assert.equal(search.title, "Rechercher un serveur");
    assert.ok(search.sections.some(section => section.buttons?.[0]?.label === "Mon serveur"));
    assert.equal(f.queryCalls.length, 1);

    f.values.serverSearchEnabled = false;
    f.descriptor.serverSearchEnabled.onChange(false);
    assert.deepEqual(f.serverListButtons, []);
});

test("the desktop bundle restores WhoReacted and opens native avatars after selecting the offered reaction", async () => {
    const channelId = "223456789012345678";
    const guildId = "323456789012345678";
    const messageId = "423456789012345678";
    const reactor = "523456789012345678";
    const emoji = { id: null, name: "👍" };
    const avatar = "0123456789abcdef0123456789abcdef";
    const reads = [];
    const f = await startFixture("desktop-suite-entry.mjs", {
        cacheUi: true,
        commandsAvailable: false,
        initialPreferences: { WhoReacted: { enabled: true } },
        async nativeReactionUsers(query) {
            reads.push(JSON.parse(JSON.stringify(query)));
            return [{ id: reactor, username: "test", global_name: "Test", avatar, discriminator: "0" }];
        }
    });

    assert.equal(f.descriptor.whoReactedEnabled.type, "switch");
    assert.equal(f.values.whoReactedEnabled, true);
    const action = f.messageActions.find(entry => entry.label === "Qui a réagi ?");
    const context = {
        currentUserId: account, channelId, guildId, messageId,
        message: { id: messageId, channel_id: channelId, guild_id: guildId, type: 0, reactions: [{ emoji, count: 1 }] }
    };
    assert.equal(action.visible(context), true);
    action.onPress(context);
    const reactions = f.privatePages.at(-1);
    assert.equal(reactions.title, "Qui a réagi ?");
    assert.deepEqual(reads, []);
    reactions.sections.flatMap(section => section.buttons ?? []).find(button => button.label === "👍 · Réaction").onPress();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(reads, [{ accountId: account, channelId, messageId, emoji, type: 0 }]);
    assert.equal(f.privatePages.at(-1).sections.find(section => section.type === "image")?.url,
        `https://cdn.discordapp.com/avatars/${reactor}/${avatar}.webp?size=128`);
});

test("Cloud is reachable from native settings and discovers the local picker when supported", async () => {
    const unavailable = await startFixture("desktop-suite-entry.mjs", { supportsFileDownloads: false });
    assert.equal(unavailable.descriptor.midnightcordCloud, undefined);
    assert.equal(unavailable.descriptor.midnightcordImportExport, undefined);
    assert.equal(unavailable.descriptor.midnightcordSaveExport, undefined);
    assert.ok(unavailable.commands.has("midnightcord-restaurer"));

    const fetch = () => assert.fail("Opening Cloud settings must not send a request.");
    const stock = await startFixture("desktop-suite-entry.mjs", { fetch });
    assert.equal(stock.descriptor.midnightcordCloud.title, "Cloud Midnightcord");
    stock.descriptor.midnightcordCloud.onPress();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(stock.sheets.map(sheet => sheet.title), ["Configurer le Cloud", "Associer une clé existante"]);
    assert.deepEqual(stock.clipboard, ["/midnightcord-cloud-direct"]);

    const selections = [];
    const candidate = await startFixture("desktop-suite-entry.mjs", { fetch, async chooseLocalFile(options) {
        selections.push(options.maxBytes);
        return null;
    } });
    candidate.descriptor.midnightcordCloud.onPress();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(candidate.sheets.map(sheet => sheet.title), ["Configurer le Cloud"]);
    assert.deepEqual(selections, [64]);
    assert.deepEqual(candidate.clipboard, []);
});

test("native Cloud receives and reexports all five timestamp formats using opted-in text setters", async () => {
    const formats = {
        cozyFormat: "[On] [calendar]",
        sameDayFormat: "[Today at] HH:mm",
        lastDayFormat: "[Yesterday at] HH:mm",
        lastWeekFormat: "dddd [at] HH:mm",
        sameElseFormat: "[Date] YYYY-MM-DD"
    };
    const plugins = {
        CustomTimestamps: { enabled: true, formats: { ...formats, tooltipFormat: "[Unsupported] YYYY" } },
        ViewIcons: { format: "png" }
    };
    const key = cloudCrypto.createCloudKey();
    const authorization = await cloudCrypto.deriveCloudAuthorization(key);
    const encrypted = Buffer.from(await cloudCrypto.encryptCloudPayload(key, JSON.stringify({ settings: { plugins } })));
    const checksum = await cloudCrypto.checksumBytes(encrypted);
    const entry = {
        key: "settings", version: 1, checksum, size: encrypted.length,
        updatedAt: "2026-12-01T10:00:00.000Z", etag: '"1-' + checksum + '"'
    };
    const requests = [];
    const exports = [];
    const f = await startFixture("desktop-suite-entry.mjs", {
        cacheUi: true,
        commandsAvailable: false,
        strictSettingsAccessors: true,
        foregroundUser: () => account,
        async chooseLocalFile() { return new TextEncoder().encode(key); },
        async saveLocalFile({ data }) {
            exports.push(JSON.parse(new TextDecoder().decode(data)));
            return "saved";
        },
        async fetch(url, init) {
            assert.equal(init.method, "GET");
            assert.equal(init.headers.Authorization, "Bearer " + authorization);
            const target = new URL(url);
            assert.equal(target.origin, "https://api.midnightcord.fr");
            requests.push(target.pathname);
            const result = target.pathname === "/v1/cloud/manifest" ? { schema: 1, entries: [entry] }
                : { data: encrypted.toString("base64url"), entry };
            return { status: 200, ok: true, text: () => JSON.stringify(result) };
        }
    });

    assert.equal(f.values.customTimestampsEnabled, false);
    assert.equal(f.values.customTimestampsCozyFormat, "[calendar]");
    assert.equal(f.values.viewIconsFormat, "webp");
    f.descriptor.midnightcordCloud.onPress();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests, ["/v1/cloud/manifest", "/v1/cloud/data/settings"]);
    assert.equal(f.values.customTimestampsEnabled, true);
    assert.equal(f.values.viewIconsFormat, "png");
    for (const [name, format] of Object.entries(formats)) {
        const setting = "customTimestamps" + name[0].toUpperCase() + name.slice(1);
        assert.equal(f.descriptor[setting].writable, true, setting);
        assert.equal(f.values[setting], format, setting);
    }

    f.descriptor.midnightcordSaveExport.onPress();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(exports.length, 1);
    assert.deepEqual(exports[0].settings.plugins.CustomTimestamps, { enabled: true, formats });
});

test("Cloud and Teams GIF remain usable through native settings without local commands", async () => {
    const sizes = [];
    const f = await startFixture("desktop-suite-entry.mjs", {
        commandsAvailable: false, nativePageInput: true,
        fetch() { assert.fail("Opening Cloud and Teams GIF must not make a request."); },
        async chooseLocalFile(options) { sizes.push(options.maxBytes); return null; }
    });
    assert.equal(f.commands.size, 0);
    f.descriptor.midnightcordCloud.onPress();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(sizes, [64]);
    assert.deepEqual(f.sheets.map(sheet => sheet.title), ["Configurer le Cloud"]);
    assert.deepEqual(f.clipboard, []);

    f.descriptor.midnightcordGifTeams.onPress();
    const teams = f.privatePages.at(-1);
    assert.equal(teams.title, "Teams GIF");
    const pair = teams.sections.flatMap(section => section.buttons ?? []).find(button => button.label === "Associer avec un code");
    assert.ok(pair);
    pair.onPress();
    const form = f.privatePages.at(-1);
    assert.notEqual(form, teams);
    assert.ok(form.sections.some(section => section.type === "input"));
});

test("profile tools are available through the desktop catalogue and respect its native switches", async () => {
    const guildId = "323456789012345678";
    const channelId = "223456789012345678";
    const f = await startFixture("desktop-suite-entry.mjs", {
        cacheUi: true,
        nativePageInput: true,
        foregroundUser: () => account,
        storage: new Map(),
        initialPreferences: { ProfileSets: { enabled: true }, FastPFP: { enabled: false } },
        canPatchForForeground: path => path === "/users/@me",
        chooseLocalFile() { assert.fail("A revoked profile view cannot open a file"); },
        fetchBytes() { assert.fail("A settings change cannot fetch an attachment"); },
        scopedDiscordRead() { assert.fail("A settings change cannot read Discord"); },
        scopedDiscordPatch() { assert.fail("A settings change cannot update Discord"); }
    });
    const catalog = () => f.privatePages.at(-1);
    function search(text) { catalog().sections.find(section => section.type === "input").onSubmit(text); }
    function button(label) {
        const found = catalog().sections.flatMap(section => section.buttons ?? []).find(row => row.label === label);
        assert.ok(found, label);
        return found;
    }
    f.descriptor.midnightcordPlugins.onPress();
    search("ProfileSets");
    button("Désactiver ProfileSets").onPress();
    assert.equal(f.values.profileSetsEnabled, false);
    const count = f.privatePages.length;
    f.descriptor.profileSetsOpen.onPress();
    assert.equal(f.privatePages.length, count);
    button("Activer ProfileSets").onPress();
    f.descriptor.profileSetsOpen.onPress();
    assert.equal(catalog().title, "Profils d’images enregistrés");
    const staleImport = button("Importer des profils Classic");
    f.values.profileSetsEnabled = false;
    f.descriptor.profileSetsEnabled.onChange(false);
    staleImport.onPress();

    const messageId = "423456789012345678";
    const context = { currentUserId: account, channelId, guildId, messageId, message: {
        id: messageId, channel_id: channelId, guild_id: guildId,
        attachments: [{ id: "523456789012345678", filename: "image.png", content_type: "image/png",
            size: 64, width: 1, height: 1, url: "https://cdn.discordapp.com/attachments/" + channelId
                + "/523456789012345678/image.png?ex=60a6de55&is=60a6dd55&hm=" + "d".repeat(64) }]
    } };
    const fast = f.messageActions.find(row => row.label === "Utiliser une image sur mon profil");
    assert.ok(fast);
    assert.equal(fast.visible(context), false);
    f.descriptor.midnightcordPlugins.onPress();
    search("FastPFP");
    button("Activer FastPFP").onPress();
    assert.equal(f.values.fastPfpEnabled, true);
    assert.equal(fast.visible(context), true);
    button("Désactiver FastPFP").onPress();
    assert.equal(fast.visible(context), false);
});

test("FriendCodes registers the native settings and loads only the current account’s friend codes on request", async () => {
    const reads = [];
    const f = await startFixture("desktop-suite-entry.mjs", {
        cacheUi: true,
        foregroundUser: () => account,
        initialPreferences: { FriendCodes: { enabled: true } },
        async scopedDiscordRead(id, path) {
            reads.push([id, path]);
            return {
                ok: true, status: 200,
                text: () => JSON.stringify([{ type: 2, code: "MyFriend123", inviter: { id: account }, expires_at: null, uses: 0, max_uses: 5 }])
            };
        }
    });
    assert.equal(f.values.friendCodesEnabled, true);
    assert.deepEqual(reads, []);
    f.descriptor.friendCodesOpen.onPress();
    await new Promise(resolve => setImmediate(resolve));
    const page = f.privatePages.at(-1);
    assert.equal(page.title, "Mes codes d’ami");
    assert.equal(page.sections[0].title, "MyFriend123");
    assert.deepEqual(f.clipboard, []);
    page.sections[1].buttons[0].onPress();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.clipboard, ["https://discord.gg/MyFriend123"]);
    assert.deepEqual(reads, [[account, "/users/@me/invites"], [account, "/users/@me/invites"]]);
});

test("GlobalBadges restores its native settings and loads the directory only from a user menu", async () => {
    const userId = "423456789012345678";
    const requests = [];
    const f = await startFixture("desktop-suite-entry.mjs", {
        cacheUi: true,
        foregroundUser: () => account,
        initialPreferences: { GlobalBadges: { enabled: true, showCustom: false, showNekocord: false, showModStyle: "prefix" } },
        async fetch(url, options) {
            requests.push({ url, method: options.method });
            return { status: 200, ok: true, text: () => JSON.stringify({
                users: { [userId]: [
                    { mod: "raincord", tooltip: "Contributeur" }, { mod: "badgevault", tooltip: "Personnalisé" },
                    { mod: "nekocord", tooltip: "Membre" }
                ] }
            }) };
        }
    });
    const action = f.menuActions.find(item => item.label === "Voir les badges communautaires");
    const context = { target: "user", id: userId, userId, currentUserId: account };
    assert.equal(f.descriptor.globalBadgesEnabled.type, "switch");
    assert.equal(f.values.globalBadgesShowCustom, false);
    assert.equal(f.descriptor.globalBadgesShowNekocord.type, "switch");
    assert.equal(f.values.globalBadgesShowNekocord, false);
    assert.equal(f.descriptor.globalBadgesModStyle.type, "select");
    assert.equal(f.values.globalBadgesModStyle, "prefix");
    assert.equal(action.visible(context), true);
    assert.deepEqual(requests, []);
    action.onPress(context);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests, [{ url: "https://badges.equicord.org/users", method: "GET" }]);
    const shown = f.privatePages.find(page => page.title === "Badges communautaires");
    assert.deepEqual(Array.from(shown.sections, section => section.text), ["Raincord - Contributeur"]);
});

test("the desktop bundle restores NewGuildSettings only with the native account-scoped write", async () => {
    const initialPreferences = { NewGuildSettings: { enabled: true, guild: false, messages: 2, highlights: false } };
    const older = await startFixture("desktop-suite-entry.mjs", { initialPreferences, foregroundUser: () => account });
    assert.equal(older.descriptor.newGuildSettingsEnabled, undefined);
    const f = await startFixture("desktop-suite-entry.mjs", {
        initialPreferences,
        foregroundUser: () => account,
        scopedDiscordRead() { assert.fail("Importing preferences must not query Discord or apply them to an existing server"); },
        nativeNewGuildNotifications() { assert.fail("Importing preferences must not update an existing server"); }
    });
    assert.equal(f.values.newGuildSettingsEnabled, true);
    assert.equal(f.values.newGuildSettingsMute, false);
    assert.equal(f.values.newGuildSettingsMessages, "2");
    assert.equal(f.values.newGuildSettingsHighlights, false);
    assert.equal(typeof f.events.get("guildCreate"), "function");
});

test("Cloud settings read the selected account even without a current channel and discard a key after a switch", async () => {
    let activeUser = null;
    const picker = Promise.withResolvers();
    const sizes = [];
    const f = await startFixture("desktop-suite-entry.mjs", {
        currentPlaceAvailable: false,
        foregroundUser: () => activeUser,
        fetch() { assert.fail("A lost foreground session must not send a Cloud request."); },
        chooseLocalFile(options) {
            sizes.push(options.maxBytes);
            return picker.promise;
        }
    });
    assert.equal(f.commands.has("midnightcord-cloud-direct"), false);
    f.descriptor.midnightcordCloud.onPress();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.sheets, []);
    assert.deepEqual(sizes, []);

    activeUser = account;
    f.descriptor.midnightcordCloud.onPress();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.sheets.map(sheet => sheet.title), ["Configurer le Cloud"]);
    assert.deepEqual(sizes, [64]);

    activeUser = "223456789012345678";
    const keyBytes = Uint8Array.from("mcc1-" + "A".repeat(43), char => char.charCodeAt(0));
    picker.resolve(keyBytes);
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(keyBytes.every(byte => byte === 0));
    assert.deepEqual(f.sheets.map(sheet => sheet.title), ["Configurer le Cloud"]);
    assert.deepEqual(f.clipboard, []);
});

test("Cloud setup offers no command fallback when neither commands nor the local picker is available", async () => {
    const f = await startFixture("desktop-suite-entry.mjs", {
        commandsAvailable: false,
        fetch() { assert.fail("Opening Cloud settings must not make a request."); }
    });
    f.descriptor.midnightcordCloud.onPress();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.sheets.length, 1);
    assert.deepEqual(Array.from(f.sheets[0].options), ["Fermer"]);
    assert.match(f.sheets[0].text, /choisir un fichier de clé Cloud/);
    assert.deepEqual(f.clipboard, []);
});

test("the built desktop bundle exposes the companion panels and encrypted vault through native settings without commands", async () => {
    const f = await startFixture("desktop-suite-entry.mjs", {
        native: true, cacheUi: true, nativePageInput: true, commandsAvailable: false, storage: new Map(),
        initialPreferences: { Quoter: { enabled: true }, MidnightcordAI: { enabled: true } },
        fetch() { assert.fail("Opening companion settings must not make a request."); },
        fetchLoopback() { assert.fail("The AI companion needs a code before any request."); },
        chooseLocalFile() { assert.fail("Opening companion settings must not open the vault file picker."); }
    });
    assert.equal(f.commands.size, 0);
    assert.equal(f.descriptor.secureBookmarksManage.title, "Gérer le coffre des favoris chiffrés");
    f.descriptor.quoterPairCompanion.onPress();
    const quoter = f.privatePages.at(-1);
    assert.equal(quoter.title, "Associer le compagnon de citation");
    assert.equal(quoter.sections[0].label, "Code de citation local");
    f.descriptor.midnightcordAIOpen.onPress();
    const ai = f.privatePages.at(-1);
    assert.equal(ai.title, "Midnightcord AI");
    assert.ok(ai.sections.some(section => section.label === "Code de connexion local"));
});

test("the built desktop bundle opens a verified message search only after native review", async () => {
    const urls = [];
    const f = await startFixture("desktop-suite-entry.mjs", {
        commandsAvailable: false, cacheUi: true, nativePageInput: true,
        initialPreferences: { ReplaceGoogleSearch: { enabled: true, replacementEngine: "DuckDuckGo" } },
        openExternalUrl(url) { urls.push(url); }
    });
    const channelId = "223456789012345678";
    const guildId = "323456789012345678";
    const messageId = "423456789012345678";
    const message = { id: messageId, channel_id: channelId, guild_id: guildId, content: "Bonjour les aurores" };
    const context = { currentUserId: account, channelId, guildId, messageId, message };
    const search = f.messageActions.find(action => action.label === "Rechercher le texte sur le Web");
    assert.equal(f.descriptor.replaceGoogleSearchEngine.default, "DuckDuckGo");
    assert.ok(search.visible(context));
    search.onPress(context);
    const input = f.privatePages.at(-1).sections.find(section => section.type === "input");
    assert.equal(input.initial, message.content);
    input.onSubmit("aurores boréales");
    assert.deepEqual(urls, []);
    const review = f.privatePages.at(-1);
    assert.match(review.sections[0].text, /DuckDuckGo.*duckduckgo.com/s);
    assert.match(review.sections[0].text, /aurores boréales/);
    review.sections.flatMap(section => section.buttons ?? []).find(button => button.label === "Ouvrir la recherche").onPress();
    assert.deepEqual(urls, ["https://duckduckgo.com/?q=aurores%20bor%C3%A9ales"]);
});

test("the built desktop bundle saves a restorable local JSON backup from settings without connecting to Cloud", async () => {
    const saved = [];
    const f = await startFixture("desktop-suite-entry.mjs", {
        commandsAvailable: false,
        initialSettings: { previewMessageEnabled: true },
        async saveLocalFile({ filename, data }) {
            saved.push({ filename, backup: JSON.parse(new TextDecoder().decode(data)), data });
            return "saved";
        }
    });
    const button = f.descriptor.midnightcordSaveExport;
    assert.equal(button.title, "Enregistrer une sauvegarde JSON");
    assert.equal(f.descriptor.midnightcordCloud, undefined);
    assert.deepEqual(saved, []);
    button.onPress();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(saved.length, 1);
    assert.match(saved[0].filename, /^midnightcord-reglages-.+\.json$/);
    assert.equal(saved[0].backup.settings.plugins.PreviewMessage.enabled, true);
    assert.ok(saved[0].data.every(byte => byte === 0));
    assert.deepEqual(f.queryCalls, []);
});

test("the built desktop bundle opens local GIF-folder import from native settings without a Teams session", async () => {
    const sizes = [];
    const fetch = () => assert.fail("Opening local folders must not send a Teams request.");
    const storage = {
        get() { assert.fail("Cancelling the picker must not read any local folders."); },
        set() { assert.fail("Cancelling the picker must not create any local folders."); }
    };
    const f = await startFixture("desktop-suite-entry.mjs", { fetch, storage,
        async chooseLocalFile(options) { sizes.push(options.maxBytes); return null; }
    });
    f.descriptor.midnightcordGifTeams.onPress();
    const page = f.privatePages.at(-1);
    assert.equal(page.title, "Teams GIF");
    const action = page.sections.flatMap(section => section.buttons ?? []).find(button => button.label === "Importer un dossier GIF");
    assert.ok(action);
    action.onPress();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(sizes, [1024 * 1024]);
    assert.deepEqual(f.sheets, []);
});

test("the built desktop bundle imports a Vencord export from native settings without Cloud", async () => {
    const data = new TextEncoder().encode(JSON.stringify({
        settings: { plugins: { PreviewMessage: { enabled: true } } }
    }));
    const sizes = [];
    const f = await startFixture("desktop-suite-entry.mjs", {
        async chooseLocalFile(options) { sizes.push(options.maxBytes); return data; }
    });
    assert.equal(f.descriptor.midnightcordCloud, undefined);
    assert.ok(f.commands.has("midnightcord-restaurer"));
    const button = f.descriptor.midnightcordImportExport;
    assert.equal(button.type, "button");
    assert.equal(button.title, "Importer un export");
    assert.equal(f.values.previewMessageEnabled, false);
    button.onPress();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(sizes, [8 * 1024 * 1024]);
    assert.ok(data.every(byte => byte === 0));
    assert.match(f.sheets[0].text, /désactivé → activé/);
    assert.equal(f.values.previewMessageEnabled, true);
    assert.deepEqual(f.queryCalls, []);
});

test("native settings import QuickCSS for the pinned account on a host without commands or a current channel", async () => {
    const data = new TextEncoder().encode(JSON.stringify({ quickCss: ".imported {}" }));
    let activeCss = ".existing {}";
    const attempts = [];
    const f = await startFixture("desktop-suite-entry.mjs", {
        commandsAvailable: false, currentPlaceAvailable: false, foregroundUser: () => account,
        async chooseLocalFile() { return data; },
        themes: {
            supported: () => true,
            quickCss: () => activeCss,
            setQuickCss(css, expected, expectedAccount) {
                attempts.push({ css, expected, expectedAccount });
                if (activeCss !== expected || expectedAccount !== account) return false;
                activeCss = css;
                return true;
            }
        }
    });
    f.descriptor.midnightcordImportExport.onPress();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.commands.size, 0);
    assert.deepEqual(attempts, [{ css: ".imported {}", expected: ".existing {}", expectedAccount: account }]);
    assert.equal(activeCss, ".imported {}");
    assert.ok(data.every(byte => byte === 0));
});

test("BetterGifPicker restores from Cloud without reading favorites or changing the draft", async () => {
    const f = await startFixture("desktop-suite-entry.mjs", {
        storage: new Map(), nativePageInput: true, cacheUi: true,
        readPlace: () => ({ currentUserId: account, channelId: "423456789012345678" }), foregroundUser: () => account,
        requestTimingHooks: { favoriteGifsForAccount() { assert.fail("Unexpected favorites access"); } },
        replyDrafts: {
            insertComposerForForeground() { assert.fail("Unexpected draft change"); },
            showFloatingPanel() { assert.fail("Unexpected panel"); }
        }
    });
    assert.equal(f.values.betterGifPickerEnabled, false);
    const plugin = { enabled: true, keepOpen: true };
    const data = new TextEncoder().encode(JSON.stringify({ plugins: { BetterGifPicker: plugin } }));
    await f.commands.get("midnightcord-restaurer").execute("", {
        currentUserId: account, channelId: null,
        options: { fichier: { filename: "midnightcord.json", data } },
        reply() { return "local"; }
    });
    assert.equal(f.values.betterGifPickerEnabled, true);
    assert.equal(f.values.betterGifPickerKeepOpen, true);
    assert.equal(f.values.favoriteGifSearchEnabled, false);
    openCompactBackpackTools(f).sections.flatMap(section => section.buttons ?? []).find(button => button.label === "Copier mes réglages").onPress();
    assert.deepEqual(f.copies.at(-1).plugins.BetterGifPicker, plugin);
});

test("Cloud restores KeepCurrentChannel without exporting the local channel history", async () => {
    const f = await startFixture("desktop-suite-entry.mjs", {
        storage: new Map(), readPlace: () => ({ currentUserId: account })
    });
    assert.equal(f.values.keepCurrentChannelEnabled, false);
    const data = new TextEncoder().encode(JSON.stringify({
        plugins: { KeepCurrentChannel: { enabled: true, channelId: "423456789012345678" } }
    }));
    await f.commands.get("midnightcord-restaurer").execute("", {
        currentUserId: account, channelId: null,
        options: { fichier: { filename: "midnightcord.json", data } },
        reply() { return "local"; }
    });
    assert.equal(f.values.keepCurrentChannelEnabled, true);
    f.composer.find(button => button.label === "Backpack").onPress({ currentUserId: account });
    f.pages.at(-1).sections.flatMap(section => section.buttons ?? []).find(button => button.label === "Copier mes réglages").onPress();
    assert.deepEqual(f.copies.at(-1).plugins.KeepCurrentChannel, { enabled: true });
    assert.deepEqual(f.queryCalls, []);
});

test("the desktop bundle restores and exports the optional modules through one Cloud registry", async () => {
    const f = await startFixture("desktop-suite-entry.mjs");
    assert.equal(f.values.previewMessageEnabled, false);
    assert.equal(f.values.copyProfileColorsEnabled, false);
    assert.equal(f.values.memberCountEnabled, false);
    assert.equal(f.values.memberCountToolTip, true);
    assert.deepEqual(f.registered, { channelBadges: 0, serverTooltip: 0 });
    const data = new TextEncoder().encode(JSON.stringify({
        plugins: {
            PreviewMessage: { enabled: true },
            ViewRawVariant: { enabled: true },
            CopyProfileColors: { enabled: true },
            PermissionsViewer: { enabled: true, permissionsSortOrder: 1 },
            SaveProfile: { enabled: true },
            FindReply: { enabled: true, includePings: true },
            JumpTo: { enabled: true },
            ChannelBadges: { enabled: true, showTextBadge: false, showRulesBadge: false },
            ExportDM: { enabled: true },
            MemberCount: { enabled: true, toolTip: true },
            SaveFavoriteGIFs: { enabled: true, showToolboxButton: false },
            FavoriteGifSearch: { enabled: true, searchOption: "path" },
            FixFileExtensions: { enabled: true },
            AutoZipper: { enabled: true, extensions: ".psd,.blend" },
            MessageNotifier: { enabled: false, users: "423456789012345678" },
            PingNotifications: { enabled: true, mentions: true, dms: false, showInActive: false, ignoreMuted: false }
        }
    }));
    const restore = f.commands.get("midnightcord-restaurer");
    await restore.execute("", {
        currentUserId: null, channelId: "223456789012345678",
        options: { fichier: { filename: "midnightcord.json", data } },
        reply() { return "local"; }
    });
    assert.equal(f.values.previewMessageEnabled, true);
    assert.equal(f.values.copyProfileColorsEnabled, true);
    assert.equal(f.values.viewRawVariantEnabled, true);
    assert.equal(f.values.viewRawEnabled, false);
    const raw = f.messageActions.filter(action => action.label === "Voir les données du message");
    assert.equal(raw.length, 1);
    const channel = "223456789012345678";
    const message = "723456789012345678";
    assert.equal(raw[0].visible({ currentUserId: account, channelId: channel, messageId: message,
        message: { id: message, channel_id: channel } }), true);
    assert.equal(f.values.findReplyIncludePings, true);
    assert.equal(f.values.jumpToEnabled, true);
    assert.ok(f.messageActions.some(action => action.label === "Liens des messages de cet auteur"));
    assert.equal(f.values.channelBadgesShowText, false);
    assert.equal(f.values.channelBadgesShowRules, false);
    assert.equal(f.values.messageNotifierUsers, "423456789012345678");
    assert.equal(f.values.exportDmEnabled, true);
    assert.equal(f.values.saveProfileEnabled, true);
    assert.equal(f.values.permissionsViewerSortOrder, "1");
    assert.equal(f.values.saveFavoriteGifsEnabled, true);
    assert.equal(f.values.saveFavoriteGifsShowToolboxButton, false);
    assert.equal(f.values.favoriteGifSearchEnabled, true);
    assert.equal(f.values.favoriteGifSearchOption, "path");
    assert.ok(f.commands.has("midnightcord-chercher-gif"));
    assert.equal(f.values.fixFileExtensionsEnabled, true);
    assert.ok(f.commands.has("midnightcord-corriger-extension"));
    assert.equal(f.values.autoZipperEnabled, true);
    assert.equal(f.values.autoZipperExtensions, ".psd,.blend");
    assert.ok(f.commands.has("midnightcord-zipper"));
    assert.deepEqual(f.registered, { channelBadges: 1, serverTooltip: 1 });
    assert.equal(f.sheets.length, 1);
    f.composer.find(button => button.label === "Backpack").onPress({ currentUserId: account });
    const page = f.pages.at(-1);
    assert.ok(page.sections.some(section => section.title === "Aperçu des conversations"));
    page.sections.flatMap(section => section.buttons ?? []).find(button => button.label === "Copier mes réglages").onPress();
    const exported = f.copies.at(-1).plugins;
    assert.deepEqual(exported.PreviewMessage, { enabled: true });
    assert.deepEqual(exported.PermissionsViewer, { enabled: true, permissionsSortOrder: 1 });
    assert.deepEqual(exported.ExportDM, { enabled: true });
    assert.deepEqual(exported.SaveProfile, { enabled: true });
    assert.deepEqual(exported.MemberCount, { enabled: true, toolTip: true });
    assert.deepEqual(exported.SaveFavoriteGIFs, { enabled: true, showToolboxButton: false });
    assert.deepEqual(exported.FavoriteGifSearch, { enabled: true, searchOption: "path" });
    assert.deepEqual(exported.FixFileExtensions, { enabled: true });
    assert.deepEqual(exported.AutoZipper, { enabled: true, extensions: ".psd,.blend" });
    assert.deepEqual(exported.MessageNotifier, { enabled: false, users: "423456789012345678" });
    assert.deepEqual(exported.PingNotifications, { enabled: true, mentions: true, dms: false, showInActive: false, ignoreMuted: false });
    assert.equal(exported.FindReply.includePings, true);
    assert.deepEqual(exported.JumpTo, { enabled: true });
    assert.equal(exported.ChannelBadges.showTextBadge, false);
    assert.equal(exported.ChannelBadges.showRulesBadge, false);
    assert.deepEqual(f.queryCalls, []);
});

test("the desktop bundle restores only the approved AutoZipper filter without opening files or creating an archive", async () => {
    const activity = [], approvals = [], replies = [];
    const f = await startFixture("desktop-suite-entry.mjs", {
        strictSettingsAccessors: true,
        async fetch() { activity.push("fetch"); },
        async fetchBytes() { activity.push("fetchBytes"); },
        async chooseLocalFile() { activity.push("chooseLocalFile"); return null; },
        async chooseLocalFiles() { activity.push("chooseLocalFiles"); return null; },
        async saveLocalFile() { activity.push("saveLocalFile"); return "cancelled"; },
        showNativeSheet() {
            const approval = Promise.withResolvers();
            approvals.push(approval.resolve);
            return approval.promise;
        }
    });
    const restore = extensions => f.commands.get("midnightcord-restaurer").execute("", {
        currentUserId: account, channelId: "223456789012345678",
        options: { fichier: { data: new TextEncoder().encode(JSON.stringify({ plugins: { AutoZipper: { extensions } } })) } },
        reply(message) { replies.push(message); }
    });
    const defaultExtensions = ".psd,.blend,.exe,.dmg,.app,.apk,.iso";
    assert.equal(f.descriptor.autoZipperExtensions.writable, true);
    assert.equal(f.values.autoZipperEnabled, false);
    assert.equal(f.values.autoZipperExtensions, defaultExtensions);

    const proposedExtensions = " ZST, .pdf ";
    const cancelled = restore(proposedExtensions);
    assert.equal(approvals.length, 1);
    assert.match(f.sheets.at(-1).text, /Extensions à inclure lorsqu’un filtre est demandé/u);
    assert.equal(f.values.autoZipperExtensions, defaultExtensions);
    approvals[0](1);
    await cancelled;
    assert.equal(f.values.autoZipperExtensions, defaultExtensions);

    const approved = restore(proposedExtensions);
    assert.equal(approvals.length, 2);
    assert.equal(f.values.autoZipperExtensions, defaultExtensions);
    approvals[1](0);
    await approved;
    assert.equal(f.values.autoZipperExtensions, proposedExtensions);

    await restore(".zst,../private");
    await restore("x".repeat(513));
    assert.equal(approvals.length, 2);
    assert.equal(replies.at(-1), "Aucun réglage à modifier.");
    assert.equal(f.values.autoZipperExtensions, proposedExtensions);
    assert.equal(f.values.autoZipperEnabled, false);
    assert.deepEqual(activity, []);
    assert.deepEqual(f.queryCalls, []);
});

test("AI and message translation restore their portable settings without connecting", async () => {
    const f = await startFixture("desktop-suite-entry.mjs", {
        fetchLoopback() { assert.fail("Importing AI settings must never connect to the companion"); }
    });
    const restore = f.commands.get("midnightcord-restaurer");
    assert.equal(f.values.translateMessageEnabled, false);
    const data = new TextEncoder().encode(JSON.stringify({
        plugins: {
            MidnightcordAI: { enabled: true, temperature: 0.5, provider: "custom", systemPrompt: "Local preference" },
            Translate: { enabled: true }
        }
    }));
    await restore.execute("", {
        currentUserId: null, channelId: "223456789012345678",
        options: { fichier: { filename: "midnightcord.json", data } },
        reply() { return "local"; }
    });
    assert.equal(f.values.midnightcordAIEnabled, true);
    assert.equal(f.values.midnightcordAIKeepHistory, false);
    assert.equal(f.values.midnightcordAITemperature, "0.5");
    assert.equal(f.values.translateMessageEnabled, true);
    assert.ok(f.commands.has("midnightcord-ai"));
    const translate = f.messageActions.find(action => action.label === "Traduire le message");
    const messageId = "923456789012345678";
    const channelId = "223456789012345678";
    assert.equal(translate.visible({ currentUserId: account, channelId, messageId,
        message: { id: messageId, channel_id: channelId, guild_id: "323456789012345678", content: "Bonjour." } }), true);
    f.composer.find(button => button.label === "Backpack").onPress({ currentUserId: account });
    f.pages.at(-1).sections.flatMap(section => section.buttons ?? []).find(button => button.label === "Copier mes réglages").onPress();
    assert.deepEqual(f.copies.at(-1).plugins.MidnightcordAI, { enabled: true, temperature: 0.5 });
    assert.deepEqual(f.copies.at(-1).plugins.Translate, { enabled: true });
});

test("the desktop ViewIcons menus follow the shared setting without reading the cache during menu creation", async () => {
    const f = await startFixture("desktop-suite-entry.mjs");
    const action = f.menuActions.find(menu => menu.label === "Images du profil");
    const id = "423456789012345678";
    const context = { currentUserId: account, target: "user", id, userId: id };
    assert.equal(action.visible(context), false);
    f.values.viewIconsEnabled = true;
    assert.equal(action.visible(context), true);
    assert.deepEqual(f.queryCalls, []);
});

test("the original bundle keeps the cache-dependent settings outside its registry", async () => {
    const f = await startFixture("entry.mjs");
    for (const key of ["permissionsViewerEnabled", "previewMessageEnabled", "channelBadgesEnabled", "memberCountEnabled",
        "messageNotifierEnabled", "findReplyEnabled", "jumpToEnabled", "keywordNotifyEnabled", "anonymiseFileNamesEnabled",
        "saveFavoriteGifsEnabled", "exportDmEnabled", "saveProfileEnabled", "saveVideosEnabled"]) {
        assert.equal(Object.hasOwn(f.descriptor, key), false);
    }
    assert.deepEqual(f.queryCalls, []);
});

test("Classic encryption preferences round-trip with numeric presets and no passphrase", async () => {
    const f = await startFixture("desktop-suite-entry.mjs", { native: true });
    const plugin = { enabled: true, pbkdf2Iterations: 310_000, urlSafeBase64: false, acceptLegacyPayloads: false };
    const data = new TextEncoder().encode(JSON.stringify({
        plugins: { EncryptedMessage: { ...plugin, encryptionPassword: "fixture local secret" } }
    }));
    await f.commands.get("midnightcord-restaurer").execute("", {
        currentUserId: null, channelId: "223456789012345678",
        options: { fichier: { filename: "midnightcord.json", data } },
        reply() {}
    });
    assert.equal(f.values.encryptedMessageIterations, "310000");
    assert.equal(f.values.encryptedMessageUrlSafeBase64, false);
    f.composer.find(button => button.label === "Backpack").onPress({ currentUserId: account });
    f.pages.at(-1).sections.flatMap(section => section.buttons ?? []).find(button => button.label === "Copier mes réglages").onPress();
    assert.deepEqual(f.copies.at(-1).plugins.EncryptedMessage, plugin);
    assert.doesNotMatch(JSON.stringify(f.copies.at(-1)), /fixture local secret/);
});

test("the desktop bundle restores the Classic DM plugin preferences without exporting exclusions", async () => {
    const f = await startFixture("desktop-suite-entry.mjs", {
        cacheUi: true, storage: new Map(), relationshipUpdates: true, initialSettings: { ghostedShowIndicator: false }
    });
    const ghosted = { enabled: true, showIndicator: false, ignoreGroupDms: true, ignoreBots: false, maxInactiveTimeMs: 86_400_000 };
    const pins = { enabled: true, pinOrder: 1 };
    const recent = { enabled: true, amountOfUsers: 40 };
    const relationships = { enabled: false, notices: true, friends: false, friendRequestCancels: false };
    const replies = { enabled: false, alwaysPingOnReply: true, replyPingWhitelist: account, replyPingBlacklist: "" };
    const data = new TextEncoder().encode(JSON.stringify({ plugins: {
        Ghosted: { ...ghosted, exemptedChannels: "723456789012345678", showDmIcons: true }, Streaks: { enabled: true },
        PinDMs: pins, RecentDMSwitcher: recent, RelationshipNotifier: relationships, ReplyPingControl: replies
    } }));
    await f.commands.get("midnightcord-restaurer").execute("", {
        currentUserId: account, channelId: "223456789012345678",
        options: { fichier: { filename: "midnightcord.json", data } },
        reply() {}
    });
    assert.equal(f.values.ghostedMaxInactiveTimeMs, "86400000");
    assert.equal(f.values.ghostedExemptedChannels, "");
    assert.equal(f.values.streaksEnabled, true);
    assert.equal(f.values.pinDmsPinOrder, "1");
    assert.equal(f.values.recentDmSwitcherHistoryLimit, "40");
    assert.equal(f.values.relationshipNotifierFriends, false);
    assert.equal(f.values.replyPingControlWhitelist, account);
    assert.deepEqual(f.queryCalls, []);

    openCompactBackpackTools(f).sections.flatMap(section => section.buttons ?? []).find(button => button.label === "Copier mes réglages").onPress();
    assert.deepEqual(f.copies.at(-1).plugins.Ghosted, ghosted);
    assert.deepEqual(f.copies.at(-1).plugins.Streaks, { enabled: true });
    assert.deepEqual(f.copies.at(-1).plugins.PinDMs, pins);
    assert.deepEqual(f.copies.at(-1).plugins.RecentDMSwitcher, recent);
    assert.deepEqual(f.copies.at(-1).plugins.RelationshipNotifier, relationships);
    assert.deepEqual(f.copies.at(-1).plugins.ReplyPingControl, replies);
});

test("the native settings open the owned BetterSessions view after restoring its portable options", async () => {
    const storage = new Map(), requests = [];
    const f = await startFixture("desktop-suite-entry.mjs", {
        cacheUi: true,
        storage,
        scopedDiscordRead(...args) {
            requests.push(args);
            return {
                ok: true, status: 200, text: () => JSON.stringify({ user_sessions: [
                    { id_hash: "offline-integration-session", client_info: { os: "Linux", platform: "Discord" } }
                ] })
            };
        }
    });
    const options = { enabled: true, backgroundCheck: false, checkInterval: 25 };
    const plugins = { BetterSessions: options, FriendsSince: { enabled: true }, ShowConnections: { enabled: true } };
    await f.commands.get("midnightcord-restaurer").execute("", {
        currentUserId: account, channelId: "223456789012345678",
        options: { fichier: { filename: "midnightcord.json", data: new TextEncoder().encode(JSON.stringify({ plugins })) } },
        reply() {}
    });
    assert.equal(f.values.betterSessionsCheckInterval, 25);
    assert.deepEqual(requests, []);
    f.descriptor.betterSessionsOpen.onPress();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests, [[account, "/auth/sessions"]]);
    assert.match(JSON.stringify(f.privatePages.at(-1)), /Linux · Discord/);
    assert.doesNotMatch(JSON.stringify([...storage.entries()]), /offline-integration-session/);

    openCompactBackpackTools(f).sections.flatMap(section => section.buttons ?? []).find(button => button.label === "Copier mes réglages").onPress();
    assert.deepEqual(f.copies.at(-1).plugins.BetterSessions, options);
    assert.deepEqual(f.copies.at(-1).plugins.FriendsSince, { enabled: true });
    assert.deepEqual(f.copies.at(-1).plugins.ShowConnections, { enabled: true });
});

test("StartupTimings reads the SDK from the native settings without registering commands", async () => {
    let reads = 0;
    const f = await startFixture("desktop-suite-entry.mjs", {
        cacheUi: true,
        commandsAvailable: false,
        startupTimings() {
            reads++;
            return { engineMs: 2, pluginsPreparedMs: 4, javascriptMs: 9, wasmMs: 16, totalMs: 32, wasmAvailable: true };
        }
    });
    f.descriptor.startupTimingsOpen.onPress();
    assert.equal(reads, 0);
    f.values.startupTimingsEnabled = true;
    f.descriptor.startupTimingsEnabled.onChange(true);
    f.descriptor.startupTimingsOpen.onPress();
    assert.equal(reads, 1);
    const page = f.privatePages.at(-1);
    assert.equal(page.title, "Temps de démarrage de Sunbird");
    assert.equal(page.sections.at(-1).text, "16 ms · depuis le démarrage 32 ms");
    assert.equal(f.commands.size, 0);
});

test("CommandPalette opens real native actions from the shortcut and Backpack after enabling it in settings", async () => {
    const f = await startFixture("desktop-suite-entry.mjs", { cacheUi: true, nativePageInput: true, nativeShortcuts: true });
    const shortcut = () => f.shortcuts.find(option => option.key === "p");
    const launch = () => f.privatePages.at(-1);
    assert.equal(shortcut(), undefined);
    assert.equal(f.descriptor.commandPaletteCalculatorEnabled.title, "Activer la palette de commandes");
    f.values.commandPaletteCalculatorEnabled = true;
    f.descriptor.commandPaletteCalculatorEnabled.onChange(true);
    shortcut().run();
    const search = launch();
    assert.equal(search.title, "Palette de commandes");
    search.sections[0].onSubmit("réglages");
    const results = launch().sections[1].buttons;
    assert.equal(results.length, 1);
    assert.equal(results[0].label, "Plugins Midnightcord");
    results[0].onPress();
    assert.equal(launch().title, "Modules de Midnightcord");

    const backpack = f.composer.find(button => button.label === "Backpack");
    backpack.onPress({ currentUserId: account });
    f.privatePages.at(-1).sections.flatMap(section => section.buttons ?? [])
        .find(button => button.label === "Ouvrir la palette de commandes").onPress();
    assert.equal(launch().title, "Palette de commandes");
    f.values.commandPaletteShortcut = false;
    f.descriptor.commandPaletteShortcut.onChange(false);
    assert.equal(shortcut(), undefined);
    f.descriptor.commandPaletteOpen.onPress();
    assert.equal(launch().title, "Palette de commandes");
});

test("the built desktop bundle enables RepeatMessages reply from settings without sending", async () => {
    const channelId = "223456789012345678", guildId = "323456789012345678", target = "423456789012345678";
    let replyTarget = null;
    const writes = [], inserts = [];
    const f = await startFixture("desktop-suite-entry.mjs", {
        cacheUi: true,
        replyDrafts: {
            async replyDraftForForeground() { return replyTarget; },
            async setReplyDraftForForeground(change) { writes.push({ ...change }); replyTarget = change.messageId; return true; },
            async insertComposerForForeground(options) { inserts.push({ ...options }); return true; }
        }
    });
    const action = f.messageActions.find(entry => entry.label === "Répéter dans une réponse");
    const text = "Un texte à relire";
    const context = { currentUserId: account, channelId, messageId: target,
        message: { id: target, channel_id: channelId, guild_id: guildId, type: 0, content: text } };
    assert.equal(f.descriptor.repeatAndReplyEnabled.type, "switch");
    assert.equal(action.visible(context), false);
    f.values.repeatAndReplyEnabled = true;
    f.descriptor.repeatAndReplyEnabled.onChange(true);
    assert.equal(action.visible(context), true);
    action.onPress(context);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(writes, [{ accountId: account, channelId, expectedMessageId: null, messageId: target, mention: false }]);
    assert.deepEqual(inserts, [{ accountId: account, channelId, text }]);
});

test("the built desktop bundle opens effective text-channel permissions from an opted-in member action", async () => {
    const channelId = "223456789012345678", guildId = "323456789012345678", target = "423456789012345678";
    const memberPath = "/guilds/" + guildId + "/members/" + target;
    const guildPath = "/guilds/" + guildId;
    const channelPath = "/channels/" + channelId;
    const requests = [];
    const f = await startFixture("desktop-suite-entry.mjs", {
        cacheUi: true,
        scopedDiscordRead(id, path) {
            assert.equal(id, account);
            requests.push(path);
            const payloads = {
                [memberPath]: { user: { id: target, username: "test" }, roles: [], communication_disabled_until: null },
                [guildPath]: { id: guildId, owner_id: account, roles: [{ id: guildId, name: "@everyone", permissions: "1024", position: 0 }] },
                [channelPath]: { id: channelId, guild_id: guildId, type: 0, permission_overwrites: [] }
            };
            assert.ok(Object.hasOwn(payloads, path));
            return { status: 200, ok: true, text: () => JSON.stringify(payloads[path]) };
        }
    });
    const action = f.menuActions.find(entry => entry.label === "Permissions du membre");
    const menu = { currentUserId: account, channelId, guildId, userId: target, target: "user", id: target };
    assert.equal(action.visible(menu), false);
    f.values.permissionsViewerEnabled = true;
    f.descriptor.permissionsViewerEnabled.onChange(true);
    assert.equal(action.visible(menu), true);
    assert.deepEqual(requests, []);
    action.onPress(menu);
    await new Promise(resolve => setImmediate(resolve));
    const page = f.privatePages.at(-1);
    page.sections.flatMap(section => section.buttons ?? []).find(button => button.label === "Permissions dans ce salon").onPress();
    await new Promise(resolve => setImmediate(resolve));
    const summary = f.privatePages.at(-1);
    assert.equal(summary.title, "Permissions dans ce salon");
    assert.equal(summary.sections.find(section => section.title === "Autorisées").text, "Voir les salons");
    assert.deepEqual(requests, [memberPath, guildPath, channelPath, memberPath, guildPath, channelPath]);
});

test("the desktop bundle restores and runs QuickReply through the scoped native draft API", async () => {
    const channelId = "223456789012345678", guildId = "323456789012345678", target = "423456789012345678";
    const reads = [], changes = [];
    const f = await startFixture("desktop-suite-entry.mjs", {
        cacheUi: true, nativeShortcuts: true, guildUpdates: true, storage: new Map(),
        replyDrafts: {
            async replyDraftForForeground(scope) { reads.push(scope); return null; },
            async setReplyDraftForForeground(change) { changes.push(change); return true; }
        },
        readStore(query, ...args) {
            assert.match(query, /FROM relationships/);
            assert.deepEqual(args.slice(0, 4), [account, guildId.padStart(20, "0") + ":" + channelId.padStart(20, "0"), channelId, guildId]);
            return [{ id: target, author: "523456789012345678" }];
        }
    });
    assert.equal(f.shortcuts.some(shortcut => shortcut.key === "up"), false);
    await f.commands.get("midnightcord-restaurer").execute("", {
        currentUserId: account, channelId,
        options: { fichier: { filename: "midnightcord.json", data: new TextEncoder().encode(JSON.stringify({
            plugins: {
                QuickReply: { enabled: true, shouldMention: 0, ignoreBlockedAndIgnored: true },
                MessageLoggerEnhanced: { sortNewest: false, ignoreWebhooks: false, cacheLimit: 64, ShowWhereMessageIsFrom: true }
            }
        })) } }, reply() {}
    });
    assert.equal(f.values.quickReplyShouldMention, "0");
    assert.equal(f.values.messageLoggerSortNewest, false);
    assert.equal(f.values.messageLoggerIgnoreWebhooks, false);
    assert.equal(f.values.messageLoggerCacheLimit, "64");
    assert.equal(f.values.messageLoggerShowOrigin, true);
    const up = f.shortcuts.find(shortcut => shortcut.key === "up");
    assert.equal(up.ctrl, true);
    up.run();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(reads.map(item => ({ ...item })), [{ accountId: account, channelId }]);
    assert.deepEqual(changes.map(item => ({ ...item })), [
        { accountId: account, channelId, expectedMessageId: null, messageId: target, mention: false }
    ]);
});

test("the built desktop bundle passes NoReplyMention account rules to the native QuickReply shortcut", async () => {
    const channelId = "223456789012345678", guildId = "323456789012345678";
    const messageId = "423456789012345678", targetAuthor = "523456789012345678";
    const changes = [];
    const f = await startFixture("desktop-suite-entry.mjs", {
        cacheUi: true, nativeShortcuts: true,
        initialSettings: {
            quickReplyEnabled: true, quickReplyShouldMention: "2",
            noReplyMentionEnabled: true, noReplyMentionUserList: targetAuthor
        },
        replyDrafts: {
            async replyDraftForForeground() { return null; },
            async setReplyDraftForForeground(change) { changes.push({ ...change }); return true; }
        },
        readStore(query) {
            assert.match(query, /FROM replies/u);
            return [{ id: messageId, author: targetAuthor }];
        }
    });
    f.shortcuts.find(shortcut => shortcut.key === "up").run();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(changes, [{ accountId: account, channelId, expectedMessageId: null, messageId, mention: true }]);
    assert.deepEqual(f.queryCalls[0].slice(1, 5), [account, guildId.padStart(20, "0") + ":" + channelId.padStart(20, "0"), channelId, guildId]);
});

test("the desktop bundle restores only valid NoReplyMention lists and uses them on the next deliberate reply", async () => {
    const channelId = "223456789012345678", guildId = "323456789012345678";
    const listedAuthor = "423456789012345678", otherAuthor = "523456789012345678", role = "623456789012345678";
    const first = "723456789012345678", second = "823456789012345678";
    const drafts = [], reads = [], network = [];
    let memberRows = [];
    const f = await startFixture("desktop-suite-entry.mjs", {
        strictSettingsAccessors: true,
        replyDrafts: {
            async replyDraftForForeground(scope) { reads.push({ ...scope }); return null; },
            async setReplyDraftForForeground(change) { drafts.push({ ...change }); return true; }
        },
        fetch() { network.push("fetch"); },
        scopedDiscordRead() { network.push("Discord"); },
        readStore(query, ...args) {
            assert.match(query, /FROM member/u);
            assert.deepEqual(args, [account, guildId.padStart(20, "0") + ":" + channelId.padStart(20, "0"),
                channelId, guildId, guildId.padStart(20, "0") + ":" + otherAuthor.padStart(20, "0"), otherAuthor, JSON.stringify([role])]);
            return memberRows;
        }
    });
    const restore = options => f.commands.get("midnightcord-restaurer").execute("", {
        currentUserId: account, channelId,
        options: { fichier: { filename: "midnightcord.json", data: new TextEncoder().encode(JSON.stringify({
            plugins: { NoReplyMention: options }
        })) } }, reply() {}
    });
    const context = (id, author) => ({
        currentUserId: account, channelId, guildId, messageId: id,
        message: { id, channel_id: channelId, guild_id: guildId, author: { id: author }, type: 0 }
    });
    const menu = f.messageActions.find(entry => entry.label === "Répondre avec mes règles de mention");
    const listed = context(first, listedAuthor);
    const byRole = context(second, otherAuthor);
    assert.equal(f.descriptor.noReplyMentionUserList.writable, true);
    assert.equal(f.descriptor.noReplyMentionRoleList.writable, true);

    await restore({ userList: listedAuthor, roleList: role });
    await restore({ userList: "0" + listedAuthor, roleList: "<@&" + role + ">" });
    assert.equal(f.values.noReplyMentionUserList, listedAuthor);
    assert.equal(f.values.noReplyMentionRoleList, role);
    assert.equal(f.values.noReplyMentionEnabled, false);
    assert.equal(menu.visible(listed), false);
    assert.deepEqual([network, f.queryCalls, reads, drafts], [[], [], [], []]);

    f.values.noReplyMentionEnabled = true;
    f.descriptor.noReplyMentionEnabled.onChange(true);
    const press = async target => {
        assert.equal(menu.visible(target), true);
        menu.onPress(target);
        await new Promise(resolve => setImmediate(resolve));
    };
    await press(listed);
    assert.deepEqual(drafts, [{ accountId: account, channelId, expectedMessageId: null, messageId: first, mention: true }]);
    assert.deepEqual(f.queryCalls, []);
    await press(byRole);
    assert.equal(f.queryCalls.length, 1);
    assert.equal(drafts.length, 1);
    memberRows = [{ listed: 1 }];
    await press(byRole);
    assert.equal(f.queryCalls.length, 2);
    assert.deepEqual(drafts[1], { accountId: account, channelId, expectedMessageId: null, messageId: second, mention: true });
    assert.deepEqual(network, []);
});

test("the native SaveProfile manager exposes banner export only when the byte reader advertises support", async () => {
    for (const supportsDiscordBannerBytes of [false, true]) {
        const f = await startFixture("desktop-suite-entry.mjs", {
            cacheUi: true, nativePageInput: true, storage: new Map(), supportsDiscordBannerBytes,
            initialSettings: { saveProfileEnabled: true },
            fetchBytes() { assert.fail("Opening the profile manager must not download any images"); }
        });
        f.descriptor.saveProfileManage.onPress();
        await new Promise(resolve => setImmediate(resolve));
        const actions = f.privatePages.at(-1).sections.flatMap(section => section.buttons ?? []);
        const mediaExport = actions.find(action => action.label.startsWith("Exporter mon profil"));
        assert.equal(mediaExport?.label, supportsDiscordBannerBytes ? "Exporter mon profil avec ses images" : "Exporter mon profil et mon avatar");
    }
});

test("the desktop bundle restores the Unicode emoji setting independently of custom emoji copy", async () => {
    const f = await startFixture("desktop-suite-entry.mjs", { cacheUi: true, storage: new Map() });
    const data = new TextEncoder().encode(JSON.stringify({
        plugins: { CopyEmojiMarkdown: { enabled: true, copyUnicode: false } }
    }));
    await f.commands.get("midnightcord-restaurer").execute("", {
        currentUserId: account, channelId: "223456789012345678",
        options: { fichier: { filename: "midnightcord.json", data } }, reply() {}
    });
    const custom = f.messageActions.find(action => action.label === "Copier les émojis en Markdown");
    const unicode = f.messageActions.find(action => action.label === "Copier les émojis Unicode");
    const channelId = "223456789012345678", id = "423456789012345678";
    const context = {
        currentUserId: account, messageId: id, channelId,
        message: { id, channel_id: channelId, content: "Bonjour 👩🏽‍💻 <:salut:523456789012345678>" }
    };
    assert.equal(unicode.visible(context), false);
    assert.equal(custom.visible(context), true);
    custom.onPress(context);
    assert.equal(f.clipboard.at(-1), "<:salut:523456789012345678>");
    f.values.copyEmojiMarkdownUnicode = true;
    assert.equal(unicode.visible(context), true);
    unicode.onPress(context);
    assert.equal(f.clipboard.at(-1), "👩🏽‍💻");
});

test("the native EventLogs settings start and display only verified timeouts of the current member", async () => {
    const guild = "323456789012345678";
    let deadline = null;
    const f = await startFixture("desktop-suite-entry.mjs", {
        cacheUi: true, guildUpdates: true,
        readStore(query, ...args) {
            assert.equal(args[0], account);
            assert.equal(args[3], guild);
            if (query.includes("SELECT 'verified'")) return [{ result: "verified" }];
            assert.match(query, /FROM members/);
            return [{ kind: deadline === null ? "null" : "text", deadline }];
        }
    });
    assert.equal(f.descriptor.eventLogsTimeoutsEnabled.default, false);
    assert.equal(f.descriptor.eventLogsTimeoutsOpen.type, "button");
    f.values.eventLogsTimeoutsEnabled = true;
    f.descriptor.eventLogsTimeoutsOpen.onPress();
    await new Promise(resolve => setImmediate(resolve));
    const refresh = () => f.privatePages.at(-1).sections.at(-1).buttons[0].onPress();
    assert.equal(f.privatePages.at(-1).title, "Journal de mes exclusions temporaires");
    deadline = new Date(Date.now() + 3_600_000).toISOString();
    const update = f.events.get("guildMemberUpdate");
    update({ guild_id: guild, user: { id: "423456789012345678" }, communication_disabled_until: deadline }, true);
    assert.equal(f.queryCalls.length, 2);
    update({ guild_id: guild, user: { id: account }, communication_disabled_until: deadline }, true);
    await new Promise(resolve => setImmediate(resolve));
    refresh();
    assert.equal(f.privatePages.at(-1).sections[0].title, "Exclusion temporaire appliquée");
});

test("the built desktop bundle enrolls AntiNickname from native settings before any account-scoped write", async () => {
    const guild = "323456789012345678";
    const calls = [];
    const records = new Map();
    const currentNick = "Un pseudo de fixture";
    const member = nick => ({ ok: true, status: 200, text: () => JSON.stringify({ user: { id: account }, nick }) });
    const f = await startFixture("desktop-suite-entry.mjs", {
        guildUpdates: true, initialPreferences: { AntiNickname: { enabled: true, showToast: false } },
        storage: { get(key) { return records.get(key); }, set(key, value) { records.set(key, value); } },
        async scopedDiscordRead(id, path) { calls.push(["GET", id, path]); return member(currentNick); },
        async scopedDiscordPatch(id, path, body) { calls.push(["PATCH", id, path, { ...body }]); return member(null); }
    });
    const event = { guild_id: guild, user: { id: account }, nick: currentNick };
    assert.equal(f.values.antiNicknameEnabled, true);
    assert.equal(f.values.antiNicknameShowToast, false);
    assert.equal(f.descriptor.antiNicknameConfigureGuild.type, "button");
    const menu = f.menuActions.find(entry => entry.label === "Configurer AntiNickname pour ce serveur");
    assert.ok(menu?.visible({ target: "guild", id: guild, currentUserId: account }));
    f.events.get("guildMemberUpdate")(event);
    f.descriptor.antiNicknameConfigureGuild.onPress();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, []);
    assert.deepEqual([...records.get("anti-nickname:v1:" + account).guilds], [guild]);

    f.events.get("guildMemberUpdate")(event);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, [
        ["GET", account, `/guilds/${guild}/members/${account}`],
        ["PATCH", account, `/guilds/${guild}/members/@me`, { nick: null }]
    ]);
});

test("the native role and stream actions use the account-bound reader after activating the restored modules", async () => {
    const channelId = "223456789012345678", guildId = "323456789012345678";
    const person = "423456789012345678", role = "523456789012345678";
    const streamKey = `guild:${guildId}:${channelId}:${person}`;
    const stream = "https://cdn.discordapp.com/streams/" + streamKey + "/aa112233bb445566.png";
    const calls = [];
    const f = await startFixture("desktop-suite-entry.mjs", {
        cacheUi: true, voiceUpdates: true, storage: new Map(),
        scopedDiscordRead(id, path) {
            assert.equal(id, account);
            calls.push(path);
            const payload = path === "/guilds/" + guildId + "/roles"
                ? [{ id: role, name: "Modération", position: 1, color: 0x126ABB }]
                : { url: stream };
            return { ok: true, status: 200, text: () => JSON.stringify(payload) };
        }
    });
    const plugins = { BetterRoleContext: { enabled: true, roleIconFileFormat: "webp" }, BiggerStreamPreview: { enabled: true } };
    assert.equal(f.values.betterRoleContextEnabled, false);
    assert.equal(f.values.biggerStreamPreviewEnabled, false);
    await f.commands.get("midnightcord-restaurer").execute("", {
        currentUserId: account, channelId,
        options: { fichier: { filename: "midnightcord.json", data: new TextEncoder().encode(JSON.stringify({ plugins })) } },
        reply() {}
    });
    assert.equal(f.values.betterRoleContextIconFormat, "webp");
    const guildAction = f.menuActions.find(action => action.label === "Couleurs et icônes de rôles");
    const roleContext = { target: "guild", id: guildId, guildId, currentUserId: account };
    assert.equal(guildAction.visible(roleContext), true);
    assert.deepEqual(calls, []);
    guildAction.onPress(roleContext);
    await new Promise(resolve => setImmediate(resolve));
    f.privatePages.at(-1).sections[0].buttons[0].onPress();
    f.privatePages.at(-1).sections.at(-1).buttons.find(button => button.label === "Copier #126ABB").onPress();
    assert.equal(f.clipboard.at(-1), "#126ABB");

    const voice = f.events.get("voiceStateUpdate");
    const target = { target: "user", id: person, userId: person, currentUserId: account };
    const preview = f.menuActions.find(action => action.label === "Agrandir l’aperçu du partage");
    voice({ user_id: person, guild_id: guildId, channel_id: channelId, self_stream: true });
    assert.equal(preview.visible(target), false);
    voice({ user_id: account, guild_id: guildId, channel_id: channelId });
    voice({ user_id: person, guild_id: guildId, channel_id: channelId, self_stream: true });
    assert.equal(preview.visible(target), true);
    preview.onPress(target);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, ["/guilds/" + guildId + "/roles", "/streams/" + streamKey + "/preview"]);
    assert.equal(f.privatePages.at(-1).sections[0].url, stream);
    assert.equal(f.privatePages.at(-1).sections[0].width, 1280);

    openCompactBackpackTools(f).sections.flatMap(section => section.buttons ?? []).find(button => button.label === "Copier mes réglages").onPress();
    assert.deepEqual(f.copies.at(-1).plugins.BetterRoleContext, plugins.BetterRoleContext);
    assert.deepEqual(f.copies.at(-1).plugins.BiggerStreamPreview, plugins.BiggerStreamPreview);
});

test("the desktop bundle restores KeywordNotify preferences and keeps rules and history local", async () => {
    const storage = { get() {}, set() {} };
    const f = await startFixture("desktop-suite-entry.mjs", { storage });
    const data = new TextEncoder().encode(JSON.stringify({
        plugins: { KeywordNotify: { enabled: true, ignoreBots: false, amountToKeep: 75, rules: "local rules" } }
    }));
    assert.equal(f.values.keywordNotifyEnabled, false);
    await f.commands.get("midnightcord-restaurer").execute("", {
        currentUserId: account, channelId: "223456789012345678",
        options: { fichier: { filename: "midnightcord.json", data } },
        reply() {}
    });
    assert.equal(f.values.keywordNotifyRules, "[]");
    assert.equal(f.values.keywordNotifyEnabled, true);
    assert.equal(f.values.keywordNotifyAmount, 75);
    assert.equal(f.values.keywordNotifyIgnoreBots, false);

    f.composer.find(button => button.label === "Backpack").onPress({ currentUserId: account });
    f.pages.at(-1).sections.flatMap(section => section.buttons ?? []).find(button => button.label === "Copier mes réglages").onPress();
    assert.deepEqual(f.copies.at(-1).plugins.KeywordNotify, { enabled: true, ignoreBots: false, amountToKeep: 75 });
    assert.deepEqual(f.queryCalls, []);
});

test("the native keyword editor writes through the bundled settings page", async () => {
    const f = await startFixture("desktop-suite-entry.mjs", {
        storage: { get() {}, set() {} },
        nativePageInput: true,
        initialSettings: { keywordNotifyEnabled: true }
    });
    const button = label => f.privatePages.at(-1).sections.flatMap(section => section.buttons ?? [])
        .find(action => action.label === label);
    assert.equal(f.descriptor.keywordNotifyRules.writable, true);
    f.descriptor.keywordNotifyOpen.onPress();
    button("Ajouter une règle").onPress();
    button("Saisir l’expression").onPress();
    f.privatePages.at(-1).sections.find(section => section.type === "input").onSubmit("livraison|colis");
    assert.equal(f.values.keywordNotifyRules, "[]");
    button("Enregistrer la règle").onPress();
    assert.equal(JSON.parse(f.values.keywordNotifyRules)[0].regex, "livraison|colis");
});

test("the composer keeps silent mode for the next text accepted by SecretGuard", async () => {
    let intercept;
    const f = await startFixture("desktop-suite-entry.mjs", {
        onSend(handler) { intercept = handler; return () => {}; },
        initialSettings: { silentMessageToggleEnabled: true, secretGuardEnabled: true }
    });
    const context = { currentUserId: account, channelId: "223456789012345678" };
    const control = f.composer.find(item => item.label === "Activer l’envoi silencieux");
    control.onPress(context);
    const fake = Buffer.from("123456789012345678").toString("base64url") + ".AbC123.aB3dE5fG7hJ9kL2mN4pQ6rS8tU0vW1xY";
    assert.equal(intercept(fake, context), false);
    assert.equal(intercept("bonjour", context), "@silent bonjour");
    assert.equal(intercept("ensuite", context), undefined);
});

test("the bundled replacement editor writes the declared setting and changes the outgoing transform", async () => {
    let intercept;
    const f = await startFixture("desktop-suite-entry.mjs", {
        nativePageInput: true,
        onSend(handler) { intercept = handler; return () => {}; },
        initialSettings: { textReplaceEnabled: true }
    });
    const onPage = label => f.privatePages.at(-1).sections.flatMap(section => section.buttons ?? [])
        .find(action => action.label === label).onPress();
    const replaceInput = text => f.privatePages.at(-1).sections.find(section => section.type === "input").onSubmit(text);
    assert.equal(f.descriptor.textReplaceStringRules.writable, true);
    assert.equal(f.descriptor.textReplaceRegexRules.writable, true);
    f.descriptor.textReplaceManageRules.onPress();
    onPage("Règles littérales");
    onPage("Ajouter une règle");
    onPage("Modifier la recherche");
    replaceInput("rdv.");
    onPage("Modifier le remplacement");
    replaceInput("rendez-vous");
    onPage("Enregistrer la règle");
    assert.equal(JSON.parse(f.values.textReplaceStringRules)[0].replace, "rendez-vous");
    assert.equal(intercept("rdv.", { channelId: "223456789012345678", currentUserId: account }), "rendez-vous");
});

test("the desktop bundle restores the Classic punctuation frequency only through a native numeric setter", async t => {
    const key = "polishWordingFixPunctuationFrequency";
    for (const nativeWritableNumbers of [true, false]) {
        await t.test(nativeWritableNumbers ? "opted-in numeric setter" : "older host with a numeric getter", async () => {
            let intercept;
            const approvals = [], replies = [], exports = [];
            const f = await startFixture("desktop-suite-entry.mjs", {
                strictSettingsAccessors: true, nativeWritableNumbers,
                initialPreferences: { PolishWording: { enabled: true, fixPunctuation: true, fixPunctuationFrequency: 87.5 } },
                initialSettings: { [key]: 0 },
                onSend(handler) { intercept = handler; return () => {}; },
                fetch() { assert.fail("Importing punctuation must never perform a request"); },
                async saveLocalFile({ data }) {
                    exports.push(JSON.parse(new TextDecoder().decode(data)));
                    return "saved";
                },
                showNativeSheet() {
                    const pending = Promise.withResolvers();
                    approvals.push(pending.resolve);
                    return pending.promise;
                }
            });
            const sample = () => intercept("bonjour", { channelId: "223456789012345678", currentUserId: account }) ?? "bonjour";
            const restore = value => f.commands.get("midnightcord-restaurer").execute("", {
                currentUserId: account, channelId: "223456789012345678",
                options: { fichier: { data: new TextEncoder().encode(JSON.stringify({
                    plugins: { PolishWording: { fixPunctuationFrequency: value } }
                })) } },
                reply(message) { replies.push(message); }
            });
            const spec = f.descriptor[key];
            assert.deepEqual([spec.type, spec.default, spec.writable, spec.min, spec.max], ["number", 87.5, true, 0, 100]);
            assert.equal(f.values[key], 0);
            assert.equal(sample(), "bonjour");

            await restore(100.01);
            assert.match(replies.at(-1), /Aucun réglage à modifier/u);
            assert.equal(approvals.length, 0);
            const pending = restore(97.25);
            if (nativeWritableNumbers) {
                assert.equal(approvals.length, 1);
                assert.match(f.sheets.at(-1).text, /0 → 97\.25/u);
                assert.equal(f.values[key], 0);
                approvals[0](0);
                await pending;
                assert.equal(f.values[key], 97.25);
            } else {
                await pending;
                assert.equal(approvals.length, 0);
                assert.match(replies.at(-1), /Aucun réglage modifiable sur cette version/u);
                assert.equal(f.values[key], 0);
            }

            f.descriptor.midnightcordSaveExport.onPress();
            await new Promise(resolve => setImmediate(resolve));
            assert.equal(exports[0].settings.plugins.PolishWording.fixPunctuationFrequency, nativeWritableNumbers ? 97.25 : 0);

            f.values[key] = 100;
            assert.equal(sample(), "bonjour.");
            assert.equal(f.values.polishWordingFixPunctuation, true);
            assert.deepEqual(f.queryCalls, []);
        });
    }
});

test("the desktop bundle restores bounded banner duration and count while keeping previews and titles local", async () => {
    const f = await startFixture("desktop-suite-entry.mjs", {
        strictSettingsAccessors: true, nativeWritableNumbers: true, managedMessageAlerts: true
    });
    const bundle = settings => f.commands.get("midnightcord-restaurer").execute("", {
        currentUserId: account,
        options: { fichier: { data: new TextEncoder().encode(JSON.stringify({ plugins: { ToastNotifications: settings } })) } },
        reply() {}
    });
    await bundle({ timeout: 12, maxNotifications: 4, enabled: true, preview: true, toastNotificationsContextTitle: true });
    await bundle({ timeout: 15.5, maxNotifications: 5.5 });
    assert.equal(f.values.toastNotificationsTimeout, 12);
    assert.equal(f.values.toastNotificationsMax, 4);
    assert.equal(f.values.toastNotificationsEnabled, false);
    assert.equal(f.values.toastNotificationsPreview, false);
    assert.equal(f.values.toastNotificationsContextTitle, false);
    assert.deepEqual(f.queryCalls, []);
    assert.deepEqual(f.notifications, []);
    f.descriptor.toastNotificationsExample.onPress();
    assert.equal(f.notifications[0].options.durationMs, 12000);
});

test("the bundled banner opens its verified conversation and PrivacyShield revokes a pending click", async () => {
    const channel = "523456789012345678";
    const author = "623456789012345678";
    const message = (id) => ({ id, channel_id: channel, guild_id: null, type: 0, author: { id: author } });
    const opened = [];
    const checked = { type: 1, author: "Nora", body: "Un message de test" };
    const modes = [];
    let checking;
    const f = await startFixture("desktop-suite-entry.mjs", {
        managedMessageAlerts: true, voiceUpdates: true,
        initialSettings: { toastNotificationsEnabled: true, toastNotificationsPreview: true, privacyShieldEnabled: true },
        readStore(query, ...args) {
            assert.match(query, /message AS \(SELECT/u);
            assert.equal(args[0], account);
            assert.equal(args[2], channel);
            assert.equal(args[6], author);
            const mode = args[7];
            modes.push(mode);
            return checking?.promise ?? [checked];
        },
        openExternalUrl(url) { opened.push(url); }
    });
    const flush = () => new Promise(resolve => setImmediate(resolve));
    f.events.get("messageCreate")(message("723456789012345678"), true);
    await flush();
    assert.equal(f.notifications[0].options.body, checked.body);
    f.notifications[0].options.onPress();
    await flush();
    assert.deepEqual(opened, ["discord://-/channels/@me/" + channel]);
    assert.deepEqual(modes, ["preview", ""]);
    assert.equal(f.notifications[0].dismissed, true);

    f.events.get("messageCreate")(message("823456789012345678"), true);
    await flush();
    checking = Promise.withResolvers();
    f.notifications[1].options.onPress();
    await flush();
    assert.deepEqual(modes, ["preview", "", "preview", ""]);
    f.events.get("voiceStateUpdate")({ user_id: account, channel_id: channel, session_id: "fixture-voice", self_stream: true }, true);
    checking.resolve([checked]);
    await flush();
    assert.deepEqual(opened, ["discord://-/channels/@me/" + channel]);
});

test("the bundled file tools use the named native picker from settings", async () => {
    const picked = [];
    const f = await startFixture("desktop-suite-entry.mjs", {
        chooseLocalFiles: async options => { picked.push({ ...options }); return null; },
        initialSettings: { autoZipperEnabled: true, fixFileExtensionsEnabled: true }
    });
    f.descriptor.autoZipperOpen.onPress();
    const chooseArchive = f.privatePages.at(-1).sections.flatMap(section => section.buttons ?? [])
        .find(action => action.label === "Choisir les fichiers…");
    chooseArchive.onPress();
    await Promise.resolve();
    f.descriptor.fixFileExtensionsOpen.onPress();
    await Promise.resolve();
    assert.deepEqual(picked, [
        { maxBytes: 8 * 1024 * 1024, maxFiles: 3 },
        { maxBytes: 8 * 1024 * 1024, maxFiles: 1 }
    ]);
});

test("the desktop bundle preserves the original AnonymiseFileNames modes in Classic backups", async () => {
    const f = await startFixture("desktop-suite-entry.mjs");
    const plugin = { enabled: true, method: 0, randomisedLength: 12, consistent: "copie", dateFormat: "YYYY-MM-DD", spoilerMessages: true };
    const data = new TextEncoder().encode(JSON.stringify({ plugins: { AnonymiseFileNames: plugin } }));
    assert.equal(f.values.anonymiseFileNamesEnabled, false);
    await f.commands.get("midnightcord-restaurer").execute("", {
        currentUserId: account, channelId: "223456789012345678",
        options: { fichier: { filename: "midnightcord.json", data } },
        reply() {}
    });
    assert.equal(f.values.anonymiseFileNamesMethod, "0");
    assert.equal(f.values.anonymiseFileNamesDateFormat, plugin.dateFormat);
    assert.ok(f.commands.has("midnightcord-anonymiser-fichier"));

    f.composer.find(button => button.label === "Backpack").onPress({ currentUserId: account });
    f.pages.at(-1).sections.flatMap(section => section.buttons ?? []).find(button => button.label === "Copier mes réglages").onPress();
    assert.deepEqual(f.copies.at(-1).plugins.AnonymiseFileNames, plugin);
});

test("the desktop bundle restores the guild archive option without fetching server assets", async () => {
    const f = await startFixture("desktop-suite-entry.mjs", { fetchBytes() { assert.fail("Importing settings must not fetch guild assets"); } });
    const data = new TextEncoder().encode(JSON.stringify({ plugins: { GuildPickerDumper: { enabled: true } } }));
    assert.equal(f.values.guildPickerDumperEnabled, false);
    await f.commands.get("midnightcord-restaurer").execute("", {
        currentUserId: account, channelId: "223456789012345678",
        options: { fichier: { filename: "midnightcord.json", data } },
        reply() {}
    });
    const menu = f.menuActions.find(action => action.label === "Exporter les émojis en ZIP");
    const guildId = "323456789012345678";
    assert.equal(f.values.guildPickerDumperEnabled, true);
    assert.ok(menu.visible({ currentUserId: account, target: "guild", id: guildId, guildId }));
    f.composer.find(button => button.label === "Backpack").onPress({ currentUserId: account });
    f.pages.at(-1).sections.flatMap(section => section.buttons ?? []).find(button => button.label === "Copier mes réglages").onPress();
    assert.deepEqual(f.copies.at(-1).plugins.GuildPickerDumper, { enabled: true });
});

test("the desktop bundle rebuilds the native mutual groups tab from the stored switch", async () => {
    const f = await startFixture("desktop-suite-entry.mjs", { initialSettings: { mutualGroupDmsEnabled: true } });
    assert.equal(f.values.mutualGroupDmsEnabled, true);
    assert.equal(f.profileTabs.length, 1);
    const blocks = f.profileTabs[0].render({ currentUserId: account, userId: "423456789012345678" });
    assert.equal(blocks[0].buttons[0].label, "Voir les groupes en commun");
    assert.deepEqual(f.queryCalls, []);
});

test("the desktop bundle restores portable MusicControls choices without querying Windows", async () => {
    const f = await startFixture("desktop-suite-entry.mjs", {
        nativeMedia: true, supportsFetchBytesUserAgent: true,
        fetchBytes() { assert.fail("Restoring a lyric option must not make a lookup"); }
    });
    const music = { enabled: true, showSpotifyControls: false, showTidalControls: true, previousButtonRestartsTrack: false,
        showSpotifyLyrics: true, showTidalLyrics: false, showMusicNoteOnNoLyrics: false, showFailedToasts: true,
        lyricDelay: -250, lyricsPosition: "above" };
    const data = new TextEncoder().encode(JSON.stringify({ plugins: { MusicControls: music } }));
    assert.equal(f.values.musicControlsEnabled, false);
    await f.commands.get("midnightcord-restaurer").execute("", {
        currentUserId: account, channelId: "223456789012345678",
        options: { fichier: { filename: "midnightcord.json", data } },
        reply() {}
    });
    assert.equal(f.values.musicControlsEnabled, true);
    f.composer.find(button => button.label === "Backpack").onPress({ currentUserId: account });
    f.pages.at(-1).sections.flatMap(section => section.buttons ?? []).find(button => button.label === "Copier mes réglages").onPress();
    assert.deepEqual(f.copies.at(-1).plugins.MusicControls, music);
});

test("the built desktop bundle passes the optional bounded attachment reader to CopyFileContents", async () => {
    const channelId = "223456789012345678";
    const messageId = "423456789012345678";
    const attachmentId = "523456789012345678";
    const filename = "notes.txt";
    const url = "https://cdn.discordapp.com/attachments/" + channelId + "/" + attachmentId + "/" + filename;
    const file = "Texte **littéral**.";
    const body = new TextEncoder().encode(file);
    const requests = [];
    const f = await startFixture("desktop-suite-entry.mjs", { async fetchBytes(address, { maxBytes }) {
        requests.push({ address, maxBytes });
        return { status: 200, body };
    } });
    assert.equal(f.values.saveVideosEnabled, false);
    const menu = f.messageActions.find(action => action.label === "Copier le texte d’une pièce jointe");
    const context = { currentUserId: account, channelId, messageId, message: {
        id: messageId, channel_id: channelId,
        attachments: [{ id: attachmentId, filename, url, size: body.length, content_type: "text/plain" }]
    } };
    assert.equal(menu.visible(context), false);
    f.values.copyFileContentsEnabled = true;
    assert.equal(menu.visible(context), true);
    assert.deepEqual(requests, []);
    menu.onPress(context);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests, [{ address: url, maxBytes: body.length }]);
    assert.equal(f.privatePages[0].sections[0].text, file);
    assert.deepEqual(f.clipboard, []);
    f.privatePages[0].sections[1].buttons[0].onPress();
    assert.deepEqual(f.clipboard, [file]);
});

test("the desktop bundle restores the ZIP action and saves native binary bytes only after a click", async () => {
    const channelId = "223456789012345678";
    const guildId = "323456789012345678";
    const messageId = "423456789012345678";
    const attachmentId = "523456789012345678";
    const bytes = Uint8Array.of(0, 0xff, 0x80);
    const filename = "données.bin";
    const address = `https://cdn.discordapp.com/attachments/${channelId}/${attachmentId}/${encodeURIComponent(filename)}?ex=ab&is=cd&hm=${"e".repeat(64)}`;
    const attachment = { id: attachmentId, filename, url: address, size: bytes.length };
    const reads = [];
    const downloads = [];
    const f = await startFixture("desktop-suite-entry.mjs", {
        readStore(_query, owner) {
            assert.equal(owner, account);
            return [{ ...attachment, messageFlags: 0 }];
        },
        async fetchBytes(url, { maxBytes }) {
            reads.push([url, maxBytes]);
            return { status: 200, body: bytes.slice() };
        },
        async saveLocalFile({ filename, data }) {
            downloads.push({ filename, files: unzipSync(data) });
            return "saved";
        }
    });
    assert.equal(f.values.downloadAllAttachmentsEnabled, false);
    await f.commands.get("midnightcord-restaurer").execute("", {
        currentUserId: account,
        options: { fichier: { data: new TextEncoder().encode(JSON.stringify({ plugins: { DownloadAllAttachments: { enabled: true } } })) } },
        reply() {}
    });
    assert.equal(f.values.downloadAllAttachmentsEnabled, true);
    const action = f.messageActions.find(entry => entry.label === "Enregistrer les pièces jointes en ZIP");
    const context = {
        currentUserId: account, channelId, guildId, messageId,
        message: { id: messageId, channel_id: channelId, flags: 0, attachments: [attachment] }
    };
    assert.equal(action.visible(context), true);
    assert.deepEqual(reads, []);
    assert.deepEqual(downloads, []);
    action.onPress(context);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(reads, [[address, bytes.length]]);
    assert.deepEqual(downloads, [{ filename: `pieces-jointes-${messageId}.zip`, files: { [filename]: bytes } }]);
});

test("the built desktop bundle registers and releases the optional Spotify voice setting", async () => {
    let acquired = 0, released = 0;
    const spotify = { keepPlayingInVoice() {
        assert.equal(this, spotify);
        acquired++;
        return () => { released++; };
    } };
    const f = await startFixture("desktop-suite-entry.mjs", { spotify });
    const spec = f.descriptor.spotifyVoicePlaybackEnabled;
    assert.equal(spec.default, false);
    assert.equal(acquired, 0);
    spec.onChange(true);
    spec.onChange(true);
    assert.equal(acquired, 1);
    spec.onChange(false);
    assert.equal(released, 1);
});

test("the desktop bundle migrates Quoter preferences without contacting the media companion", async () => {
    const f = await startFixture("desktop-suite-entry.mjs", {
        strictSettingsAccessors: true,
        fetch() { assert.fail("Importing, enabling or exporting options must stay offline"); }
    });
    const restore = plugins => f.commands.get("midnightcord-restaurer").execute("", {
        currentUserId: account,
        options: { fichier: { data: new TextEncoder().encode(JSON.stringify({ plugins })) } },
        reply() {}
    });
    const options = { enabled: true, quoteFont: "Lora", grayscale: false, showWatermark: true, watermark: "Équipe", saveAsGif: true };
    const plugins = { Quoter: { ...options, localCode: "fixture-private" } };
    assert.equal(f.descriptor.quoterWatermark.writable, true);
    assert.equal(f.values.quoterEnabled, false);
    await restore({ Quoter: { watermark: "Équipe" } });
    assert.equal(f.values.quoterWatermark, "Équipe");
    assert.equal(f.values.quoterEnabled, false);
    await restore({ Quoter: { watermark: "x".repeat(33) } });
    assert.equal(f.values.quoterWatermark, "Équipe");
    await restore(plugins);
    assert.equal(f.values.quoterEnabled, true);
    assert.ok(f.commands.has("midnightcord-quoter-local"));
    assert.ok(f.messageActions.some(action => action.label === "Créer une citation"));
    f.composer.find(button => button.label === "Backpack").onPress({ currentUserId: account });
    f.pages.at(-1).sections.flatMap(section => section.buttons ?? []).find(button => button.label === "Copier mes réglages").onPress();
    assert.deepEqual(f.copies.at(-1).plugins.Quoter, options);
});

test("the desktop bundle restores only the validated text choices for formatting and file names", async () => {
    const exports = [];
    const f = await startFixture("desktop-suite-entry.mjs", {
        strictSettingsAccessors: true, cacheUi: true,
        onSend() { return () => {}; },
        fetch() { assert.fail("Restoring a formatting choice must not send a request"); },
        async saveLocalFile({ data }) {
            exports.push(JSON.parse(new TextDecoder().decode(data)));
            return "saved";
        }
    });
    const restore = plugins => f.commands.get("midnightcord-restaurer").execute("", {
        currentUserId: account,
        options: { fichier: { data: new TextEncoder().encode(JSON.stringify({ plugins })) } },
        reply() {}
    });
    const settings = [
        ["ShowMeYourName", "includedNames", "showMeYourNameIncludedNames", "({user}) {nick}"],
        ["ShowMeYourName", "nameSeparator", "showMeYourNameNameSeparator", " · "],
        ["PolishWording", "blockedWords", "polishWordingBlockedWords", "svp"],
        ["ToneIndicators", "prefix", "toneIndicatorsPrefix", "~"],
        ["WriteUpperCase", "blockedWords", "writeUpperCaseBlockedWords", "rdv, skip"],
        ["AnonymiseFileNames", "consistent", "anonymiseFileNamesConsistent", "copie locale"],
        ["AnonymiseFileNames", "dateFormat", "anonymiseFileNamesDateFormat", "YYYY_MM_DD"]
    ];
    const plugins = {};
    for (const [plugin, option, key, value] of settings) {
        (plugins[plugin] ??= {})[option] = value;
        assert.equal(f.descriptor[key].writable, true, key);
    }
    await restore(plugins);
    await restore({
        ShowMeYourName: { includedNames: "{inconnu}" },
        ToneIndicators: { prefix: "deux mots" },
        AnonymiseFileNames: { consistent: "copie/test", dateFormat: "YYYY/MM/DD" }
    });
    f.descriptor.midnightcordSaveExport.onPress();
    await new Promise(resolve => setImmediate(resolve));
    for (const [plugin, option, key, value] of settings) {
        assert.equal(f.values[key], value, key);
        assert.equal(exports[0].settings.plugins[plugin][option], value, option);
    }
    assert.deepEqual(f.queryCalls, []);
});

test("the desktop bundle restores network timing color and only observes history when enabled", async () => {
    const observers = [];
    const f = await startFixture("desktop-suite-entry.mjs", {
        strictSettingsAccessors: true,
        requestTimingHooks: {
            onRequest(filter) { observers.push(["request", filter]); return () => {}; },
            onResponse(filter) { observers.push(["response", filter]); return () => {}; }
        },
        fetch() { assert.fail("Restoring a timing choice must not send a request"); }
    });
    const restoreColor = iconColor => f.commands.get("midnightcord-restaurer").execute("", {
        currentUserId: account,
        options: { fichier: { data: new TextEncoder().encode(JSON.stringify({ plugins: { MessageFetchTimer: { iconColor } } })) } },
        reply() {}
    });
    assert.equal(f.descriptor.messageFetchTimerIconColor.writable, true);
    assert.equal(f.values.messageFetchTimerEnabled, false);
    await restoreColor("#AbC");
    const savedColor = f.values.messageFetchTimerIconColor;
    assert.equal(savedColor.toLowerCase(), "#abc");
    await restoreColor("red");
    assert.equal(f.values.messageFetchTimerIconColor, savedColor);
    assert.deepEqual(observers, []);
    assert.deepEqual(f.queryCalls, []);

    f.values.messageFetchTimerEnabled = true;
    f.descriptor.messageFetchTimerEnabled.onChange();
    const history = { method: "GET", pathPrefix: "/channels/", pathSuffix: "/messages" };
    assert.deepEqual(observers.map(([phase, filter]) => [phase, { ...filter }]), [["response", history], ["request", history]]);
    assert.equal(f.composer.find(button => button.label === "Temps de réponse réseau des messages").tint, 0xffaabbcc);
});

test("the desktop bundle enables own embed actions only through the dedicated native capability", async () => {
    let active = 0;
    const f = await startFixture("desktop-suite-entry.mjs", {
        strictSettingsAccessors: true,
        nativeOwnEmbedActions(onResult) {
            assert.equal(typeof onResult, "function");
            active++;
            return () => { active--; };
        },
        fetch() { assert.fail("Enabling native menu actions must not perform a request"); }
    });
    const spec = f.descriptor.unsuppressEmbedsEnabled;
    assert.equal(spec.type, "switch");
    assert.equal(f.values.unsuppressEmbedsEnabled, false);
    assert.equal(f.descriptor.unsuppressEmbedsModeration, undefined);
    assert.equal(active, 0);
    f.values.unsuppressEmbedsEnabled = true;
    spec.onChange();
    spec.onChange();
    assert.equal(active, 1);
    assert.deepEqual(f.queryCalls, []);
    f.values.unsuppressEmbedsEnabled = false;
    spec.onChange();
    assert.equal(active, 0);

    const older = await startFixture("desktop-suite-entry.mjs");
    assert.equal(older.descriptor.unsuppressEmbedsEnabled, undefined);
});

test("the built desktop bundle announces the installed package version after an update", async () => {
    const key = "midnightcord.releaseNotes.seen.v1";
    const seen = new Map([[key, "1.32.4"]]);
    const repository = "Karmahghosting/midnightcord";
    const api = "https://api.github.com/repos/" + repository + "/releases";
    const source = "https://github.com/" + repository + "/releases/tag/v1.32.5";
    const f = await startFixture("desktop-suite-entry.mjs", {
        installedVersion: "1.32.5", storage: seen,
        async fetchBytes(address) {
            assert.equal(address, api + "/tags/v1.32.5");
            return { status: 200, body: new TextEncoder().encode(JSON.stringify({
                id: 1, url: api + "/1", html_url: source, tag_name: "v1.32.5", draft: false, prerelease: false,
                published_at: "2026-12-03T08:42:46Z", body: "## Correctifs\n- Texte de la fixture"
            })) };
        }
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.privatePages[0].title, "Nouveautés · v1.32.5");
    assert.match(f.privatePages[0].sections[0].text, /Texte de la fixture/);
    assert.equal(seen.get(key), "1.32.5");
});

test("the desktop bundle restores only the approved and selected voice switch", async () => {
    const id = "Midnightcord-VoiceChannelLog";
    const snapshot = { logJoinLeave: true, logSoundboard: true, logMuteDeafen: true, logVideo: true, logStream: true, ignoreBlockedUsers: false, soundboardVolume: 0.5 };
    const writes = [];
    let closed = 0;
    const f = await startFixture("desktop-suite-entry.mjs", {
        requestSidecarRead(peer) {
            assert.equal(peer, id);
            return { approved: Promise.resolve(true), read: () => snapshot, close() {} };
        },
        requestSidecarWrite(...args) {
            writes.push(args);
            return { result: Promise.resolve("applied"), close() { closed++; } };
        }
    });
    const restore = () => f.commands.get("midnightcord-restaurer").execute("", {
        currentUserId: account,
        options: { fichier: { data: new TextEncoder().encode(JSON.stringify({
            plugins: { VoiceChannelLog: { logSoundboard: false, logVideo: false, ignoreBlockedUsers: true }, UserVoiceShow: { showInMessages: false } }
        })) } },
        reply() {}
    });
    await restore();
    assert.deepEqual(writes, []);
    f.composer.find(button => button.label === "Backpack").onPress({ currentUserId: account });
    const actions = f.pages.at(-1).sections.flatMap(section => section.buttons ?? []);
    actions.find(button => button.label === "Inclure les réglages du journal vocal dans mes sauvegardes").onPress();
    await new Promise(resolve => setImmediate(resolve));
    await restore();
    assert.deepEqual(writes, [[id, "logSoundboard", true, false]]);
    assert.equal(closed, 1);
});

test("the native quiet-hours sidecar round-trips Classic clock strings after user approval", async () => {
    const id = "Midnightcord-QuietHoursSounds";
    const snapshot = { quietHoursEnabled: true, quietStart: 22 * 60, quietEnd: 8 * 60 };
    const writes = [];
    const f = await startFixture("desktop-suite-entry.mjs", {
        requestSidecarRead(peer) {
            assert.equal(peer, id);
            return { approved: Promise.resolve(true), read: () => snapshot, close() {} };
        },
        requestSidecarWrite(...args) {
            writes.push(args);
            return { result: Promise.resolve("applied"), close() {} };
        }
    });
    function buttons() {
        f.composer.find(button => button.label === "Backpack").onPress({ currentUserId: account });
        return f.pages.at(-1).sections.flatMap(section => section.buttons ?? []);
    }
    const click = (list, label) => list.find(button => button.label === label).onPress();
    const before = buttons();
    click(before, "Copier mes réglages");
    assert.deepEqual(f.copies.at(-1).plugins.QuietHours, { quietDigest: true });
    click(before, "Inclure les horaires du mode calme dans mes sauvegardes");
    await new Promise(resolve => setImmediate(resolve));
    click(buttons(), "Copier mes réglages");
    assert.deepEqual(f.copies.at(-1).plugins.QuietHours, { quietDigest: true, quietHoursEnabled: true, quietStart: "22:00", quietEnd: "08:00" });
    await f.commands.get("midnightcord-restaurer").execute("", {
        currentUserId: account,
        options: { fichier: { data: new TextEncoder().encode(JSON.stringify({
            plugins: { QuietHours: { quietStart: "21:35", quietEnd: "24:00" } }
        })) } },
        reply() {}
    });
    assert.deepEqual(writes, [[id, "quietStart", 1320, 1295]]);
});

test("the choice bundle restores the double-click setting through a per-choice native confirmation", async () => {
    const id = "Midnightcord-MessageClickActions";
    const choices = { doubleClickAction: "EDIT", doubleClickOthersAction: "REPLY", doubleClickModifier: "NONE" };
    const writes = [];
    const f = await startFixture("desktop-suite-entry.mjs", {
        shareWasmChoices: true,
        requestSidecarRead(peer) {
            assert.equal(peer, id);
            return { approved: Promise.resolve(true), read: () => ({ ...choices }), close() {} };
        },
        requestSidecarWrite(...args) {
            writes.push(args);
            const [, key, previous, next] = args;
            assert.equal(choices[key], previous);
            choices[key] = next;
            return { result: Promise.resolve("applied"), close() {} };
        }
    });
    const buttons = () => {
        f.composer.find(button => button.label === "Backpack").onPress({ currentUserId: account });
        return f.pages.at(-1).sections.flatMap(section => section.buttons ?? []);
    };
    buttons().find(button => button.label === "Copier mes réglages").onPress();
    assert.equal(f.copies.at(-1).plugins.MessageClickActions, undefined);
    buttons().find(button => button.label === "Inclure les actions de double-clic dans mes sauvegardes").onPress();
    await new Promise(resolve => setImmediate(resolve));
    buttons().find(button => button.label === "Copier mes réglages").onPress();
    assert.deepEqual(f.copies.at(-1).plugins.MessageClickActions, choices);
    await f.commands.get("midnightcord-restaurer").execute("", {
        currentUserId: account,
        options: { fichier: { data: new TextEncoder().encode(JSON.stringify({
            plugins: { MessageClickActions: {
                doubleClickAction: "COPY_ID", doubleClickOthersAction: "DELETE", doubleClickModifier: "ALT", enabled: true
            } }
        })) } },
        reply() {}
    });
    assert.deepEqual(writes, [[id, "doubleClickAction", "EDIT", "COPY_ID"]]);
    assert.deepEqual(choices, { doubleClickAction: "COPY_ID", doubleClickOthersAction: "REPLY", doubleClickModifier: "NONE" });
    assert.equal(f.sheets.some(sheet => sheet.text?.includes("Modifier → Copier l’identifiant du message")), true);
});

test("BlurNSFW shares only its Classic opt-in switches after native consent", async () => {
    const id = "Midnightcord-BlurNsfw";
    const choices = { enabled: false, blurAllChannels: false };
    const writes = [];
    let requests = 0;
    const f = await startFixture("desktop-suite-entry.mjs", {
        requestSidecarRead(peer) {
            assert.equal(peer, id);
            requests++;
            return { approved: Promise.resolve(true), read: () => ({ ...choices, blurAmount: 30 }), close() {} };
        },
        requestSidecarWrite(...args) {
            const [, key, , next] = args;
            choices[key] = next;
            writes.push(args);
            return { result: Promise.resolve("applied"), close() {} };
        }
    });
    function buttons() {
        f.composer.find(button => button.label === "Backpack").onPress({ currentUserId: account });
        return f.pages.at(-1).sections.flatMap(section => section.buttons ?? []);
    }
    const click = (list, label) => list.find(button => button.label === label).onPress();
    const before = buttons();
    click(before, "Copier mes réglages");
    assert.equal(requests, 0);
    assert.equal(f.copies.at(-1).plugins.BlurNSFW, undefined);

    click(before, "Inclure les réglages de masquage des médias dans mes sauvegardes");
    await new Promise(resolve => setImmediate(resolve));
    click(buttons(), "Copier mes réglages");
    assert.equal(requests, 1);
    assert.deepEqual(f.copies.at(-1).plugins.BlurNSFW, { enabled: false, blurAllChannels: false });
    const restore = () => f.commands.get("midnightcord-restaurer").execute("", {
        currentUserId: account,
        options: { fichier: { data: new TextEncoder().encode(JSON.stringify({
            plugins: { BlurNSFW: { enabled: true, blurAllChannels: true, blurAmount: 12 } }
        })) } },
        reply() {}
    });
    await restore();
    assert.deepEqual(writes, [[id, "enabled", false, true]]);
    await restore();
    assert.deepEqual(writes, [[id, "enabled", false, true], [id, "blurAllChannels", false, true]]);
    click(buttons(), "Copier mes réglages");
    assert.deepEqual(f.copies.at(-1).plugins.BlurNSFW, { enabled: true, blurAllChannels: true });
});

test("the built desktop bundle exports only the authorized WASM notification volume", async () => {
    let reads = 0, requests = 0, closes = 0;
    const approval = Promise.withResolvers();
    const f = await startFixture("desktop-suite-entry.mjs", {
        requestSidecarRead(id) {
            assert.equal(id, "Midnightcord-NotificationVolume");
            requests++;
            return {
                approved: approval.promise,
                read() { reads++; return { notificationVolume: 42, other: 15 }; },
                close() { closes++; }
            };
        }
    });
    function buttons() {
        f.composer.find(button => button.label === "Backpack").onPress({ currentUserId: account });
        return f.pages.at(-1).sections.flatMap(section => section.buttons ?? []);
    }
    const click = (list, label) => list.find(button => button.label === label).onPress();
    const initial = buttons();
    click(initial, "Copier mes réglages");
    assert.equal(f.copies.at(-1).plugins.NotificationVolume, undefined);
    assert.equal(reads, 0);
    assert.equal(requests, 0);
    click(initial, "Inclure le volume dans mes sauvegardes");
    click(initial, "Copier mes réglages");
    assert.equal(reads, 0);
    assert.equal(f.copies.at(-1).plugins.NotificationVolume, undefined);
    approval.resolve(true);
    await new Promise(resolve => setImmediate(resolve));
    const consented = buttons();
    click(consented, "Copier mes réglages");
    assert.deepEqual(f.copies.at(-1).plugins.NotificationVolume, { notificationVolume: 42 });
    click(consented, "Retirer le volume des sauvegardes");
    click(consented, "Copier mes réglages");
    assert.equal(closes, 1);
    assert.equal(f.copies.at(-1).plugins.NotificationVolume, undefined);
});
