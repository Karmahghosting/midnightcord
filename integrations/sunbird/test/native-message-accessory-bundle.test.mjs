/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setImmediate as waitForImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";

import { build } from "esbuild";

const account = "123456789012345678";
const otherAccount = "223456789012345678";
const guild = "323456789012345678";
const channel = "423456789012345678";
const otherChannel = "523456789012345678";
const author = "623456789012345678";
const messageId = "723456789012345678";
const foreignMessage = "823456789012345678";
const hiddenMessage = "923456789012345678";
const forgedMessage = "923456789012345679";
const moderatorRole = "923456789012345680";
const timestamp = new Date(2026, 11, 12, 12, 34, 56, 789).toISOString();
const key = (left, right) => left.padStart(20, "0") + ":" + right.padStart(20, "0");

const { outputFiles } = await build({
    entryPoints: ["integrations/sunbird/desktop-suite-entry.mjs"], bundle: true, write: false,
    format: "iife", platform: "neutral", target: "es2020", mainFields: ["main"],
    define: {
        MIDNIGHTCORD_SUNBIRD_PREFERENCES: "{}",
        MIDNIGHTCORD_SUNBIRD_NATIVE_ENTROPY: "null",
        MIDNIGHTCORD_SUNBIRD_NATIVE_GIFS: "false",
        MIDNIGHTCORD_SUNBIRD_NATIVE_MEDIA: "null",
        MIDNIGHTCORD_SUNBIRD_SHARE_SETTINGS: "false",
        MIDNIGHTCORD_SUNBIRD_VERSION: "null"
    }
});

function start(t, initialSettings, { direct = false, approveJournal = false, readProfile, diagnose = false } = {}) {
    const db = new DatabaseSync(":memory:");
    for (const table of ["meta", "guilds", "channels", "messages", "members"]) {
        db.exec(`CREATE TABLE ${table} (k TEXT NOT NULL PRIMARY KEY, v BLOB NOT NULL) WITHOUT ROWID`);
    }
    function put(table, k, row) {
        db.prepare(`INSERT OR REPLACE INTO ${table} VALUES (?, ?)`).run(k, Buffer.from(JSON.stringify(row)));
    }

    const activeGuild = direct ? null : guild;
    put("meta", "me", { id: account });
    put("guilds", guild.padStart(20, "0"), { id: guild, properties: { id: guild } });
    for (const id of [channel, otherChannel]) {
        put("channels", key(activeGuild ?? "0", id), {
            id, guild_id: activeGuild, type: direct ? 1 : 0, nsfw: false,
            ...(direct ? { recipients: [{ id: author }] } : { permission_overwrites: [] })
        });
    }

    const place = { currentUserId: account, channelId: channel, ...(!direct && { guildId: guild }) };
    const accessories = new Set();
    const messageActions = new Map();
    const accountCallbacks = [];
    const teardown = [];
    const gateway = {
        ready: "ready", messageCreate: "messageCreate", messageUpdate: "messageUpdate",
        messageDelete: "messageDelete", messageDeleteBulk: "messageDeleteBulk"
    };
    let schema, settings, pauseRead, send;
    let queryCount = 0, redraws = 0;
    let lastQuery, lastPayloads;
    const diagnostics = [];
    const listeners = new Map();
    const noop = () => () => {};
    const phoenix = {
        platform: "windows",
        settings: { define(spec) {
            assert.equal(schema, undefined, "the native bundle registers one Settings page");
            schema = spec;
            settings = Object.fromEntries(Object.entries(spec).map(([field, setting]) => [field, initialSettings[field] ?? setting.default]));
            return settings;
        } },
        commands: { register: noop },
        ...(diagnose && { messages: { onSend(handler) { send = handler; return noop(); } } }),
        ...(readProfile && { discord: { getForForeground: readProfile } }),
        gateway,
        on(signal, callback) {
            const registered = listeners.get(signal) ?? [];
            registered.push(callback);
            listeners.set(signal, registered);
        },
        hook(signal, { after }) { this.on(signal, after); },
        onAccountSwitch(change) { accountCallbacks.push(change); },
        onUnload(cleanup) { teardown.push(cleanup); },
        sleep(milliseconds) { return milliseconds <= 200 ? Promise.resolve() : new Promise(() => {}); },
        stores: { async sql(query, ...values) {
            queryCount++;
            lastQuery = query;
            const statement = db.prepare(query);
            const named = Object.fromEntries(values.map((value, i) => ["?" + (i + 1), String(value)]));
            const rows = /\?[1-9]\d*/.test(query) ? statement.all(named) : statement.all(...values.map(String));
            lastPayloads = rows.map(row => row.payload);
            if (pauseRead) {
                const hold = pauseRead;
                hold.entered();
                await hold.ready;
            }
            return rows;
        } },
        ui: {
            supportsMessageAccessoryHeader: true,
            currentPlace: () => ({ ...place }),
            addComposerButton: noop,
            addMessageAction(spec) {
                messageActions.set(spec.label, spec);
                return () => messageActions.delete(spec.label);
            },
            addMessageAccessory(spec) {
                accessories.add(spec);
                return Object.assign(() => accessories.delete(spec), { update() { redraws++; } });
            },
            openPage() { assert.fail("Drawing a message accessory must not open a page"); },
            openRevocablePage() {
                assert.equal(approveJournal, true, "Drawing a message accessory must not open a revocable page");
                return { revoke() {} };
            },
            async showSheet(sheet) {
                if (diagnose && sheet.title === "Performances des modules") {
                    diagnostics.push(sheet.text);
                    return 2;
                }
                assert.equal(approveJournal, true, "Drawing a message accessory must not open a modal");
                assert.equal(sheet.title, "Journal des messages");
                return 0;
            },
            copy() { assert.fail("Drawing a message accessory must not change the clipboard"); },
            toast() {}
        }
    };
    t.after(() => {
        pauseRead?.release();
        for (const cleanup of teardown) cleanup();
        db.close();
    });
    runInNewContext(outputFiles[0].text, { phoenix, Uint8Array });

    return {
        schema, place, diagnostics,
        sendText(text) { return send(text, place) ?? text; },
        set(key, value) { settings[key] = value; schema[key].onChange?.(value); },
        get queryCount() { return queryCount; },
        get redraws() { return redraws; },
        get lastQuery() { return lastQuery; },
        get lastPayloads() { return lastPayloads; },
        emit(signal, event) { for (const listener of listeners.get(signal) ?? []) listener(event, true); },
        setCacheOwner(value) { put("meta", "me", { id: value }); },
        assignModeratorRole() {
            put("guilds", guild.padStart(20, "0"), {
                id: guild, properties: { id: guild, owner_id: account },
                roles: [{ id: guild, permissions: "1024" }, { id: moderatorRole, permissions: "8192" }]
            });
            put("members", key(guild, author), { user_id: author, roles: [moderatorRole] });
        },
        message(id, content, { room = channel, ...fields } = {}) {
            const message = {
                id, timestamp, channel_id: room, guild_id: activeGuild, content, type: 0, author: { id: author }, ...fields
            };
            put("messages", key(room, id), message);
            return message;
        },
        async pressMessageAction(label, message) {
            const action = messageActions.get(label);
            const context = { messageId: message.id, channelId: message.channel_id, currentUserId: place.currentUserId, message };
            assert.ok(action?.visible(context), label);
            await action.onPress(context);
        },
        pause() {
            let entered, release;
            const enteredRead = new Promise(resolve => { entered = resolve; });
            const ready = new Promise(resolve => { release = resolve; });
            pauseRead = { entered, ready, release };
            return { enteredRead, release };
        },
        switchTo(value) {
            place.currentUserId = value;
            for (const change of accountCallbacks) change(value);
        },
        async draw(id, placement) {
            const callbacks = [...accessories].filter(accessory => accessory.placement === placement);
            const results = await Promise.all(callbacks.map(accessory => accessory.render({
                messageId: id, channelId: null, currentUserId: null
            })));
            return results.filter(Boolean).map(value => typeof value === "string" ? { text: value } : { ...value });
        }
    };
}

test("the built Desktop bundle renders both timestamp formats from the minimal native header callback", async t => {
    const f = start(t, {
        customTimestampsEnabled: true,
        customTimestampsCozyFormat: "[Horloge] DD/MM/YYYY HH:mm:ss.SSS",
        realtimeTimestampsEnabled: true,
        realtimeTimestampsFormat: "HH:mm:ss.SSS"
    });
    f.message(messageId, "Message de vérification");
    assert.equal(f.schema.customTimestampsEnabled.type, "switch");
    assert.equal(f.schema.realtimeTimestampsEnabled.type, "switch");
    const headers = await f.draw(messageId, "header");
    assert.deepEqual(headers.map(item => item.text).sort(), ["12:34:56.789", "Horloge 12/12/2026 12:34:56.789"]);
    assert.equal(f.queryCount, 1, "the two timestamp renderers share the same scoped header read");
});

test("the built Desktop bundle renders opted-in pronouns in the native header from the exact selected author", async t => {
    const calls = [];
    const f = start(t, { userMessagesPronounsEnabled: true, userMessagesPronounsFormat: "LOWERCASE" }, {
        async readProfile(owner, path) {
            calls.push([owner, path]);
            return { ok: true, status: 200, text: () => JSON.stringify({
                user: { id: author },
                user_profile: { pronouns: "Global" },
                guild_member_profile: { guild_id: guild, pronouns: "Elle/She" }
            }) };
        }
    });
    const message = f.message(messageId, "Message de vérification");
    f.message(foreignMessage, "Autre salon", { room: otherChannel });
    f.message(hiddenMessage, "Message système", { author: { id: author, system: true } });
    assert.equal(f.schema.userMessagesPronounsAutoLookup.default, false);
    assert.deepEqual(await f.draw(messageId, "header"), []);
    assert.deepEqual(calls, []);
    await f.pressMessageAction("Afficher les pronoms de cet auteur", message);
    await waitForImmediate();
    assert.deepEqual(calls, [[account, `/users/${author}/profile?with_mutual_guilds=false&guild_id=${guild}`]]);
    assert.deepEqual(await f.draw(messageId, "header"), [{ text: "• elle/she" }]);
    assert.deepEqual(await f.draw(foreignMessage, "header"), []);
    assert.deepEqual(await f.draw(hiddenMessage, "header"), []);
    assert.deepEqual(calls, [[account, `/users/${author}/profile?with_mutual_guilds=false&guild_id=${guild}`]]);
});

test("the built Desktop bundle labels the verified moderator in the native message header", async t => {
    const f = start(t, { moreUserTagsEnabled: true, moreUserTagsTextModerator: "Équipe" });
    f.message(messageId, "Message de vérification");
    f.message(foreignMessage, "Autre salon", { room: otherChannel });
    f.assignModeratorRole();
    assert.equal(f.schema.moreUserTagsShowModerator.type, "switch");
    assert.deepEqual(await f.draw(messageId, "header"), [{ text: "Équipe" }]);
    assert.deepEqual(await f.draw(foreignMessage, "header"), []);
    f.switchTo(otherAccount);
    assert.deepEqual(await f.draw(messageId, "header"), []);
});

test("the built Desktop bundle measures actual native renders and outgoing transforms from the diagnostic settings", async t => {
    const f = start(t, {
        clientDiagnosticsEnabled: true, clientDiagnosticsMeasureCalls: true, realtimeTimestampsEnabled: true, clearUrlsEnabled: true
    }, { diagnose: true });
    f.message(messageId, "Aucun contenu de message dans les mesures");
    assert.equal(f.sendText("https://example.com/?utm_source=trace"), "https://example.com/");
    assert.ok((await f.draw(messageId, "header")).length);
    f.schema.clientDiagnosticsOpenPerformance.onPress();
    await waitForImmediate();
    assert.match(f.diagnostics[0], /RealtimeTimestamps · Rendu des messages/);
    assert.match(f.diagnostics[0], /ClearURLs · Texte sortant/);
    assert.doesNotMatch(f.diagnostics[0], /contenu de message|example\.com|utm_source/);
});

const colors = { messageColorsEnabled: true };
const blue = { text: "◼ #112233", color: 0xff112233 };

test("the built Desktop bundle hydrates visible color previews using exact SQLite keys", async t => {
    const f = start(t, colors);
    f.message(messageId, "Palette #112233");
    f.message(foreignMessage, "Autre salon #112233", { room: otherChannel });
    f.message(hiddenMessage, "Éphémère #112233", { flags: 1 << 6 });
    f.message(forgedMessage, "Mauvaise provenance #112233", { channel_id: otherChannel });
    assert.equal(f.schema.messageColorsEnabled.type, "switch");
    assert.deepEqual(await f.draw(messageId, "content"), [blue]);
    assert.deepEqual(await f.draw(foreignMessage, "content"), []);
    assert.deepEqual(await f.draw(hiddenMessage, "content"), []);
    assert.deepEqual(await f.draw(forgedMessage, "content"), []);
});

test("the built Desktop bundle reads private color previews from the zero-guild cache key", async t => {
    const f = start(t, colors, { direct: true });
    f.message(messageId, "Palette privée #112233");
    assert.deepEqual(await f.draw(messageId, "content"), [blue]);
});

test("the built Desktop bundle ignores exact-looking message keys from the wrong account cache", async t => {
    const f = start(t, colors);
    f.setCacheOwner(otherAccount);
    f.message(messageId, "Palette #112233");
    assert.deepEqual(await f.draw(messageId, "content"), []);
});

test("an account switch invalidates an in-flight native accessory read even if the original account returns", { timeout: 5_000 }, async t => {
    const f = start(t, colors);
    f.message(messageId, "Palette #112233");
    const read = f.pause();
    const pending = f.draw(messageId, "content");
    assert.equal(await Promise.race([read.enteredRead.then(() => "reading"), pending.then(() => "returned")]), "reading");
    f.switchTo(otherAccount);
    f.switchTo(account);
    read.release();
    assert.deepEqual(await pending, []);
    assert.deepEqual(await f.draw(messageId, "content"), [blue]);
});

test("the media projection omits malformed nested values and preserves visible ImageLink and GIF results", async t => {
    const f = start(t, { imageLinkEnabled: true, betterGifAltTextEnabled: true });
    const asset = "https://cdn.discordapp.com/attachments/423456789012345678/923456789012345678/fleur-qui-tourne.gif";
    const source = asset + "?ex=123&hm=signature";
    f.message(messageId, source, {
        embeds: [
            "plain text that is not JSON",
            null,
            [{ type: "image", url: source }],
            { type: "image", image: "https://cdn.discordapp.com/invalide.gif", video: true, thumbnail: { url: [source] } },
            { type: "image", thumbnail: { url: source, content_type: "image/gif" } }
        ],
        attachments: [
            true,
            "another non-JSON string",
            [{ filename: "enfant-cache.gif" }],
            { filename: ["fichier-invalide.gif"], url: { address: source }, content_type: 17 },
            { filename: "chien-qui-joue.gif", content_type: "image/gif" },
            { filename: "SPOILER_jeu-cache.gif", content_type: "image/gif", is_spoiler: true }
        ]
    });
    const content = await f.draw(messageId, "content");
    assert.deepEqual(content.map(({ text }) => text).sort(), [
        "GIF · chien qui joue · fleur qui tourne",
        asset
    ].sort());
});

test("UrlHighlighter opts in to scoped titled embed links in the real desktop accessory projection", { timeout: 5_000 }, async t => {
    const f = start(t, {
        urlHighlighterEnabled: true,
        urlHighlighterPatterns: JSON.stringify([{ pattern: "*.example.com/*", color: "#eb7396" }])
    }, { direct: true });
    const body = "https://body.example.com/read";
    const link = "https://linked.example.com/read?key=synthetic";
    const titledEmbed = { title: "A private-looking synthetic label" + "é".repeat(150), url: link };
    f.message(messageId, body, {
        embeds: [null, "invalid JSON", { title: "   \t", url: "https://blank.example.com/doc" },
            { title: "Malformed", url: ["https://nested.example.com/doc"] },
            { title: "Media only", thumbnail: { url: "https://thumbnail.example.com/doc" } },
            { title: "Credentials", url: "https://user:pass@credentials.example.com/doc" },
            { title: "Duplicate body link", url: body }, titledEmbed],
        attachments: [{ filename: "SPOILER_thing.png", url: "https://attachment.example.com/read", is_spoiler: true }]
    });
    f.message(hiddenMessage, "", { embeds: [titledEmbed], flags: 1 << 2 });
    f.message(foreignMessage, "", { room: otherChannel, embeds: [titledEmbed] });
    f.message(forgedMessage, "", { embeds: [{ ...titledEmbed, url: "https://new.example.com/read" }] });

    const label = host => ({ text: `Lien correspondant · ${host}.example.com`, color: 0xffeb7396 });
    assert.equal(f.schema.urlHighlighterEmbeds.default, false);
    assert.equal(f.queryCount, 0);
    assert.deepEqual(await f.draw(messageId, "content"), [label("body")]);
    assert.doesNotMatch(f.lastQuery, /embed_links/u);
    f.set("urlHighlighterEmbeds", true);
    assert.equal(f.queryCount, 1, "restoring the switch changes the renderer without immediately reading messages");
    assert.deepEqual(await f.draw(messageId, "content"), [label("body"), label("linked")]);
    assert.equal(f.queryCount, 2, "all three accessory positions share the bounded embed query");
    assert.match(f.lastQuery, /embed_links/u);
    assert.doesNotMatch(f.lastPayloads[0], /synthetic label|blank\.example|nested\.example|thumbnail\.example|attachment\.example/u);
    assert.deepEqual(await f.draw(hiddenMessage, "content"), []);
    assert.deepEqual(await f.draw(foreignMessage, "content"), []);

    const read = f.pause();
    const pending = f.draw(forgedMessage, "content");
    assert.equal(await Promise.race([read.enteredRead.then(() => "reading"), pending.then(() => "returned")]), "reading");
    f.set("urlHighlighterEmbeds", false);
    read.release();
    assert.deepEqual(await pending, []);
    assert.deepEqual(await f.draw(forgedMessage, "content"), []);
    assert.doesNotMatch(f.lastQuery, /embed_links/u);
});

test("disabled native accessory modules do not request SQLite rows", async t => {
    const f = start(t, {
        customTimestampsEnabled: false, realtimeTimestampsEnabled: false,
        imageLinkEnabled: false, betterGifAltTextEnabled: false, messageColorsEnabled: false
    });
    f.message(messageId, "Palette #112233");
    assert.deepEqual(await f.draw(messageId, "header"), []);
    assert.deepEqual(await f.draw(messageId, "content"), []);
    assert.equal(f.queryCount, 0);
});

test("native UnitConverter reads only the selected message and stops hydration after dismissal", async t => {
    const f = start(t, { unitConverterEnabled: true, unitConverterUnits: "imperial" });
    const selected = f.message(messageId, "La température est à 20°C.");
    f.message(foreignMessage, "Une autre température de 18°C.");
    assert.deepEqual(await f.draw(messageId, "content"), []);
    assert.equal(f.queryCount, 0);

    await f.pressMessageAction("Convertir les unités", selected);
    assert.deepEqual(await f.draw(foreignMessage, "content"), []);
    assert.equal(f.queryCount, 0);
    const conversion = await f.draw(messageId, "content");
    assert.equal(conversion.length, 1);
    assert.match(conversion[0].text, /20°C → 68(?:\.00)?°?F/u);
    assert.equal(f.queryCount, 1);

    await f.pressMessageAction("Masquer la conversion", selected);
    assert.deepEqual(await f.draw(messageId, "content"), []);
    assert.equal(f.queryCount, 1);
});

test("the built Desktop bundle displays only the verified and redacted old version under a journaled message", async t => {
    const f = start(t, { messageLoggerEnabled: true, messageLoggerInlineEdits: true }, { approveJournal: true });
    const secret = "ghp_" + "Ab3C4d5E".repeat(5);
    const baseline = f.message(messageId, secret);
    const flush = () => new Promise(resolve => setImmediate(resolve));
    f.schema.messageLoggerOpen.onPress();
    await flush();
    f.emit("messageCreate", baseline);
    await flush();
    const edit = new Date(Date.parse(timestamp) + 60_000).toISOString();
    f.emit("messageUpdate", f.message(messageId, "Cette version est publique.", { edited_timestamp: edit }));
    await flush();
    const [history] = await f.draw(messageId, "content");
    assert.match(history.text, /Version précédente.*\n\[texte sensible masqué\]/u);
    assert.ok(!history.text.includes(secret));
    f.setCacheOwner(otherAccount);
    assert.deepEqual(await f.draw(messageId, "content"), []);
    f.switchTo(otherAccount);
    assert.deepEqual(await f.draw(messageId, "content"), []);
});

test("native reply headers read only a same-channel cached parent when the inline reply is absent", async t => {
    const f = start(t, { replyTimestampEnabled: true });
    const parent = "923456789012345680";
    const hiddenParent = "923456789012345681";
    const parentTime = new Date(2026, 11, 12, 11, 9).toISOString();
    f.message(parent, "Message cité visible", { timestamp: parentTime });
    f.message(hiddenParent, "Message cité éphémère", { timestamp: parentTime, flags: 1 << 6 });
    f.message(messageId, "Réponse avec référence seule", {
        type: 19, message_reference: { message_id: parent, channel_id: channel }
    });
    f.message(foreignMessage, "Réponse avec citation explicitement indisponible", {
        type: 19, message_reference: { message_id: parent, channel_id: channel }, referenced_message: null
    });
    f.message(hiddenMessage, "Réponse au message masqué", {
        type: 19, message_reference: { message_id: hiddenParent, channel_id: channel }
    });

    assert.deepEqual(await f.draw(messageId, "header"), [{ text: "Message cité · 11:09" }]);
    assert.deepEqual(await f.draw(foreignMessage, "header"), []);
    assert.deepEqual(await f.draw(hiddenMessage, "header"), []);
    f.emit("messageDelete", { id: parent, channel_id: channel });
    assert.deepEqual(await f.draw(messageId, "header"), []);
});

test("a deletion evicts already drawn native rows even after moving to another channel", async t => {
    const f = start(t, { messageColorsEnabled: true });
    f.message(messageId, "Couleur #112233");
    f.message(foreignMessage, "Autre couleur #445566", { room: otherChannel });
    assert.equal((await f.draw(messageId, "content")).length, 1);
    f.place.channelId = otherChannel;
    assert.equal((await f.draw(foreignMessage, "content")).length, 1);
    const before = f.redraws;
    f.emit("messageDelete", { id: messageId, channel_id: channel });
    assert.equal(f.redraws, before + 1);
    f.place.channelId = channel;
    assert.deepEqual(await f.draw(messageId, "content"), []);
});

test("an edit notice prevents the old cached accessory from rendering before SQLite catches up", async t => {
    const f = start(t, { messageColorsEnabled: true });
    const edited = "2026-12-12T13:00:00.000Z";
    f.message(messageId, "Ancienne couleur #112233");
    assert.equal((await f.draw(messageId, "content")).length, 1);
    f.emit("messageUpdate", { id: messageId, channel_id: channel, edited_timestamp: edited });
    assert.deepEqual(await f.draw(messageId, "content"), []);
    f.message(messageId, "Nouvelle couleur #445566", { edited_timestamp: edited });
    const current = await f.draw(messageId, "content");
    assert.equal(current.length, 1);
    assert.match(current[0].text, /#445566/);
});
