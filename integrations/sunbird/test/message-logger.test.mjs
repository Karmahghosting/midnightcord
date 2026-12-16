/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerMessageLogger } from "../message-logger.mts";
import { messageLogCacheRetryMs } from "../message-log-cache-scope.mts";
import { messageLogImportMaxBytes } from "../message-logger-import.mts";
import preferencesModule from "../preferences.ts";

const account = "123456789012345678";
const guild = "223456789012345678";
const channel = "323456789012345678";
const author = "423456789012345678";
const id = "523456789012345678";
const edited = "2026-12-12T10:00:00.000Z";
const later = "2026-12-12T11:00:00.000Z";
const exclusionKey = (name, id = account) => "midnightcord.message-journal-exclusions.v1:" + id + ":" + name;
const inclusionKey = (id = account) => "midnightcord.message-journal-inclusions.v1:" + id;
const archiveEraseButtons = page => page.sections.flatMap(section => section.buttons ?? [])
    .filter(button => button.label === "Effacer ce message de la copie");
const archiveEraseDisplayedButton = page => page.sections.flatMap(section => section.buttons ?? [])
    .find(button => button.label === "Effacer les messages affichés");
const archiveExportButton = page => page.sections.flatMap(section => section.buttons ?? [])
    .find(button => button.label === "Exporter la copie en JSON");
const liveExportButton = page => page.sections.flatMap(section => section.buttons ?? [])
    .find(button => button.label === "Exporter le filtre en texte");
const liveEraseButtons = page => page.sections.flatMap(section => section.buttons ?? [])
    .filter(button => button.label === "Effacer cet historique du journal actif");
const liveEraseDisplayed = page => page.sections.flatMap(section => section.buttons ?? [])
    .find(button => button.label === "Effacer les historiques affichés du journal actif");

function fixture(preferences, archiveRecords, supportsInput = true, offerFileDownload, supportsClose = true, chooseLocalFile, readLocale,
    commandSupport = true, copy, openUrl) {
    const hooks = new Map(), actions = new Map(), menuActions = new Map(), userActions = new Map();
    const pages = [], replies = [], reads = [], notices = [], records = new Map();
    const settings = {}, botPolicies = [], webhookPolicies = [], inlineUpdates = [], accountChecks = [], authorLookups = [];
    const authorNames = new Map();
    let place = { currentUserId: account, channelId: channel, guildId: guild };
    let onSwitch, onUnload, schema, command, prompt, wake, readBarrier, scopeReadBarrier, retry, inlineAccessory;
    let cacheAvailable = true;
    let timelinePermission, timelineBarrier;
    let channelName = "atelier", guildName = "labo";
    let privateOrigin;
    let categoryExcluded = false;
    let writingFails = false;
    const module = registerMessageLogger({
        readLocale,
        gateway: {
            messageCreate: "create", messageUpdate: "edit", messageDelete: "delete", messageDeleteBulk: "bulk",
            channelUpdate: "channel-update", channelDelete: "channel-delete"
        },
        hook(signal, handler) { hooks.set(signal, handler.after); },
        storage: archiveRecords && {
            get: key => archiveRecords.get(key),
            set(key, value) {
                if (writingFails) throw new Error("local write failed");
                archiveRecords.set(key, JSON.parse(JSON.stringify(value)));
            },
            delete: key => archiveRecords.delete(key),
            keys: () => [...archiveRecords.keys()]
        },
        settings: { define(definitions) {
            schema = definitions;
            assert.equal(schema.messageLoggerEnabled.default, preferences?.enabled === true);
            for (const [key, spec] of Object.entries(schema)) settings[key] = spec.default;
            return settings;
        } },
        ...(commandSupport && { commands: { register(spec) { command = spec; return () => { command = undefined; }; } } }),
        stores: { async sql(
            query, user, cacheChannel, selectedChannel, selectedGuild, cacheMessage, messageId, excludedChannels, allowBots, webhookId, webhookAuthor
        ) {
            if (query.includes("AS privateOriginType")) {
                assert.equal(user, account);
                assert.equal(selectedChannel, channel);
                assert.equal(selectedGuild, "");
                return privateOrigin ? [privateOrigin] : [];
            }
            if (query.includes("AS guildRoles")) {
                assert.equal(user, account);
                assert.equal(selectedChannel, channel);
                assert.equal(selectedGuild, guild);
                if (timelineBarrier) await timelineBarrier;
                let authors;
                if (query.includes("AS authors")) {
                    const requested = JSON.parse(excludedChannels);
                    authorLookups.push(requested);
                    authors = JSON.stringify(requested.flatMap(id => authorNames.has(id) ? [{ id, ...authorNames.get(id) }] : []));
                }
                return timelinePermission === undefined ? [] : [{
                    owner: author, memberRoles: JSON.stringify([guild]), count: 1,
                    guildRoles: JSON.stringify([{ id: guild, permissions: timelinePermission }]),
                    overwrites: "[]", channelName, guildName, authors
                }];
            }
            if (messageId === undefined) {
                if (cacheChannel === undefined) {
                    assert.match(query, /FROM meta WHERE k = 'me'/u);
                    accountChecks.push(user);
                }
                if (scopeReadBarrier) await scopeReadBarrier;
                return cacheAvailable ? [{ result: cacheMessage && categoryExcluded ? "excluded" : "verified" }] : [];
            }
            reads.push({ cacheChannel, cacheMessage, user, selectedChannel, selectedGuild, messageId });
            botPolicies.push(allowBots);
            webhookPolicies.push(webhookId ? { id: webhookId, authorId: webhookAuthor } : undefined);
            const stored = records.get(messageId);
            const { webhookId: recordedWebhook, ...snapshot } = stored ?? { state: "absent" };
            if (readBarrier) await readBarrier;
            if (categoryExcluded && excludedChannels !== "[]") return [{ state: "excluded" }];
            if (stored && ((recordedWebhook ?? "") !== webhookId || (webhookId && webhookAuthor !== snapshot.authorId))) {
                return [{ state: "unproven" }];
            }
            return [snapshot];
        } },
        ui: {
            ...(supportsInput && { supportsRevocablePageInput: true }),
            ...(supportsClose && { supportsRevocablePageOnClose: true }),
            offerFileDownload,
            chooseLocalFile,
            copy,
            openUrl,
            currentPlace: () => ({ ...place }),
            addMessageAction(action) { actions.set(action.label, action); return () => actions.delete(action.label); },
            addMessageAccessory(spec) {
                assert.equal(spec.placement, "content");
                inlineAccessory = spec;
                return Object.assign(() => { inlineAccessory = undefined; }, { update: messageId => inlineUpdates.push(messageId) });
            },
            addMenuAction(action) {
                menuActions.set(action.label, action);
                if (action.target === "user") userActions.set(action.label, action);
                return () => {
                    menuActions.delete(action.label);
                    if (action.target === "user") userActions.delete(action.label);
                };
            },
            showSheet(sheet) { const choice = Promise.withResolvers(); prompt = { sheet, decide: choice.resolve }; return choice.promise; },
            openRevocablePage(spec) {
                const shown = { ...spec, revoked: false, revoke() { this.revoked = true; } };
                pages.push(shown);
                return shown;
            },
            toast(value) { notices.push(value); }
        },
        sleep(milliseconds) {
            if (milliseconds === messageLogCacheRetryMs) return retry?.() ?? Promise.resolve();
            const next = Promise.withResolvers();
            wake = next.resolve;
            return next.promise;
        },
        onAccountSwitch(listener) { onSwitch = listener; },
        onUnload(listener) { onUnload = listener; }
    }, preferences);
    const tick = () => new Promise(resolve => setImmediate(resolve));
    const f = {
        module, actions, menuActions, userActions, pages, replies, reads, notices, settings, botPolicies, webhookPolicies, tick,
        inlineUpdates, accountChecks, authorLookups, authorNames,
        messageContext(messageId = id) {
            return {
                ...place, currentUserId: null, messageId,
                message: { id: messageId, type: 0, channel_id: channel, guild_id: guild, author: { id: author } }
            };
        },
        get prompt() { return prompt; },
        get inlineActive() { return Boolean(inlineAccessory); },
        setEnabled(value) { settings.messageLoggerEnabled = value; schema.messageLoggerEnabled.onChange(); },
        setPrivateChannels(value) { settings.messageLoggerPrivateChannels = value; schema.messageLoggerPrivateChannels.onChange(); },
        setInlineEdits(value) { settings.messageLoggerInlineEdits = value; schema.messageLoggerInlineEdits.onChange(); },
        setDiffs(value) { settings.messageLoggerShowEditDiffs = value; schema.messageLoggerShowEditDiffs.onChange(); },
        renderInline(context = {}) { return inlineAccessory?.render({ messageId: id, channelId: null, currentUserId: null, ...context }); },
        setIgnoreBots(value) { settings.messageLoggerIgnoreBots = value; schema.messageLoggerIgnoreBots.onChange(); },
        setIgnoreWebhooks(value) { settings.messageLoggerIgnoreWebhooks = value; schema.messageLoggerIgnoreWebhooks.onChange(); },
        setDetectGhostPings(value) { settings.messageLoggerDetectGhostPings = value; schema.messageLoggerDetectGhostPings.onChange(); },
        setIndexMedia(value) { settings.messageLoggerIndexMedia = value; schema.messageLoggerIndexMedia.onChange(); },
        setShowOrigin(value) { settings.messageLoggerShowOrigin = value; schema.messageLoggerShowOrigin.onChange(); },
        setPrivateOrigin(row) { privateOrigin = row; },
        setPageSize(value) { settings.messageLoggerPageSize = value; schema.messageLoggerPageSize.onChange(); },
        setCacheLimit(value) { settings.messageLoggerCacheLimit = value; schema.messageLoggerCacheLimit.onChange(); },
        setArchiveRetention(value) { settings.messageLoggerArchiveRetention = value; schema.messageLoggerArchiveRetention.onChange(); },
        openInSettings() { schema.messageLoggerOpen.onPress(); },
        importInSettings() { schema.messageLoggerImportHistory?.onPress(); return !!schema.messageLoggerImportHistory; },
        clearInSettings() { schema.messageLoggerClear.onPress(); },
        clearAccountInSettings() { schema.messageLoggerClearAccountHistory?.onPress(); return !!schema.messageLoggerClearAccountHistory; },
        editExclusionsInSettings() { schema.messageLoggerEditExclusions.onPress(); },
        editInclusionsInSettings() { schema.messageLoggerEditInclusions?.onPress(); return !!schema.messageLoggerEditInclusions; },
        archiveInSettings(action) {
            const setting = schema[`messageLogger${action}Snapshot`];
            setting?.onPress();
            return !!setting;
        },
        setCacheAvailable(value) { cacheAvailable = value; },
        setTimelinePermission(value) { timelinePermission = value; },
        setLocationNames(names) { ({ channelName, guildName } = names); },
        holdTimelinePermission(promise) { timelineBarrier = promise; },
        setCategoryExcluded(value) { categoryExcluded = value; },
        failStorageWrites(value) { writingFails = value; },
        onRetry(handler) { retry = handler; },
        changeForegroundAccount(next) { place.currentUserId = next; },
        switchTo(next) { place.currentUserId = next; onSwitch(next); },
        navigate(next, nextGuild = place.guildId) { place.channelId = next; place.guildId = nextGuild; wake?.(); },
        pulse() { wake?.(); },
        barrier(next) { readBarrier = next; },
        scopeBarrier(next) { scopeReadBarrier = next; },
        unload() { onUnload(); wake?.(); },
        makeRecord(content, stamp = null, messageId = id, authorId = author, bot = 0, mentionKind, mediaMask, webhookId, attachments) {
            if (content === undefined) records.delete(messageId);
            else records.set(messageId, {
                state: "present", authorId, bot, content, editedTimestamp: stamp, mentionKind, mediaMask, webhookId,
                ...(attachments && { attachments: JSON.stringify(attachments) })
            });
        },
        emit(kind, payload = {}, ok = true) {
            hooks.get(kind)({ id, guild_id: guild, channel_id: channel, author: { id: author }, ...payload }, ok);
        },
        run(action, extra = {}) {
            return command.execute("", { ...place, currentUserId: null, subcommand: [action], reply: value => replies.push(value), ...extra });
        },
        async start() { f.setEnabled(true); f.openInSettings(); await tick(); prompt.decide(0); await tick(); }
    };
    return f;
}

test("the native journal reads the interface language for consent, message history and filters", async () => {
    let language = "es";
    const f = fixture({ enabled: true }, undefined, true, undefined, true, undefined, () => ({ language }));
    assert.equal(f.module.title, "Registro de mensajes");
    assert.equal(f.module.buttons[0].label, "Abrir el registro");
    f.openInSettings();
    await f.tick();
    assert.equal(f.prompt.sheet.title, "Registro de mensajes");
    assert.match(f.prompt.sheet.text, /este canal durante 30 minutos/u);
    assert.match(f.prompt.sheet.text, /se borra al salir del canal/u);
    assert.deepEqual(f.prompt.sheet.options, ["Iniciar el registro", "Cancelar"]);
    f.prompt.decide(0);
    await f.tick();
    f.makeRecord("Avant");
    f.emit("create");
    await f.tick();
    f.makeRecord("Después del café", edited);
    f.emit("edit", { edited_timestamp: edited });
    await f.tick();
    f.run("afficher");
    const page = f.pages.at(-1);
    assert.equal(page.title, "Historial de mensajes");
    assert.ok(page.sections.some(section => section.title === "Antes" && section.text === "Avant"));
    assert.ok(page.sections.some(section => section.title === "Después" && section.text === "Después del café"));
    assert.ok(page.sections.some(section => section.type === "input" && section.label === "Buscar en el registro"));
    assert.ok(page.sections.some(section => section.title === "Mensaje editado" && section.text.endsWith(" UTC")));
    const deletions = page.sections.flatMap(section => section.buttons ?? []).find(button => button.label === "Eliminaciones");
    deletions.onPress();
    assert.ok(f.pages.at(-1).sections.some(section => section.text === "Ningún mensaje coincide con el filtro."));

    language = "fr";
    f.run("afficher");
    assert.equal(f.module.buttons[0].label, "Ouvrir le journal");
    assert.equal(f.pages.at(-1).title, "Historique des messages");
    f.unload();
});

test("opts in for the exact foreground private conversation and tracks verified edits and deletes there", async () => {
    const f = fixture({ enabled: true });
    f.navigate(channel, null);
    assert.equal(f.settings.messageLoggerPrivateChannels, false);
    f.openInSettings();
    await f.tick();
    assert.equal(f.prompt, undefined);
    f.setPrivateChannels(true);
    f.openInSettings();
    await f.tick();
    assert.match(f.prompt.sheet.text, /cette conversation privée/u);
    f.prompt.decide(0);
    await f.tick();
    assert.equal(f.pages.length, 1);
    f.makeRecord("Avant");
    f.emit("create", { guild_id: guild });
    f.emit("create", { guild_id: undefined, channel_id: guild });
    await f.tick();
    assert.deepEqual(f.reads, []);
    f.emit("create", { guild_id: undefined });
    await f.tick();
    f.makeRecord("Après", edited);
    f.emit("edit", { guild_id: null, author: undefined, edited_timestamp: edited });
    await f.tick();
    f.makeRecord(undefined);
    f.emit("delete", { guild_id: undefined });
    await f.tick();
    f.run("afficher");
    const summary = JSON.stringify(f.pages.at(-1).sections);
    assert.match(summary, /Avant/u);
    assert.match(summary, /Après/u);
    assert.match(summary, /Message supprimé/u);
    assert.equal(f.reads.length, 3);
    assert.ok(f.reads.every(read => read.user === account && read.selectedGuild === ""
        && read.cacheChannel === "00000000000000000000:" + channel.padStart(20, "0")));
    const displayed = f.pages.at(-1);
    f.setPrivateChannels(false);
    assert.ok(displayed.revoked);
    assert.equal(f.inlineActive, false);
    f.unload();
});

test("rechecks private consent and revokes pending captures on account and conversation changes", async () => {
    const f = fixture({ enabled: true });
    f.navigate(channel, null);
    f.setPrivateChannels(true);
    f.openInSettings();
    await f.tick();
    f.setCacheAvailable(false);
    f.prompt.decide(0);
    await f.tick();
    assert.equal(f.pages.length, 0);
    f.setCacheAvailable(true);
    await f.start();
    const prior = f.pages.at(-1);
    f.makeRecord("Ancienne conversation");
    const query = Promise.withResolvers();
    f.barrier(query.promise);
    f.emit("create", { guild_id: undefined });
    await f.tick();
    assert.equal(f.reads.length, 1);
    f.navigate(guild, null);
    query.resolve();
    await f.tick();
    assert.ok(prior.revoked);
    f.navigate(channel, null);
    await f.start();
    const next = f.pages.at(-1);
    const pending = Promise.withResolvers();
    f.barrier(pending.promise);
    f.emit("create", { guild_id: undefined });
    await f.tick();
    assert.equal(f.reads.length, 2);
    f.changeForegroundAccount(author);
    pending.resolve();
    await f.tick();
    assert.ok(next.revoked);
    f.switchTo(author);
    f.unload();
});

test("saves a private archive only with explicit consent and can erase it after private capture is disabled", async () => {
    const records = new Map();
    const f = fixture({ enabled: true }, records);
    f.navigate(channel, null);
    f.setPrivateChannels(true);
    await f.start();
    f.makeRecord("Avant DM");
    f.emit("create", { guild_id: undefined });
    await f.tick();
    f.makeRecord("Après DM", edited);
    f.emit("edit", { guild_id: undefined, edited_timestamp: edited });
    await f.tick();
    f.archiveInSettings("Save");
    await f.tick();
    assert.match(f.prompt.sheet.text, /en clair/u);
    assert.equal(records.size, 0);
    f.prompt.decide(0);
    await f.tick();
    const [snapshot] = records.values();
    assert.deepEqual(snapshot.scope, { accountId: account, channelId: channel, guildId: null });
    assert.equal(snapshot.entries[0].before, "Avant DM");
    f.archiveInSettings("Open");
    await f.tick();
    const saved = f.pages.at(-1);
    assert.match(JSON.stringify(saved.sections), /Après DM/u);
    f.setPrivateChannels(false);
    assert.ok(saved.revoked);
    f.archiveInSettings("Open");
    await f.tick();
    assert.equal(f.pages.at(-1), saved);
    f.archiveInSettings("Delete");
    await f.tick();
    f.prompt.decide(0);
    await f.tick();
    assert.equal(records.size, 0);
    f.unload();
});

test("revokes the private journal when the native channel disappears even without inline edits", async () => {
    const f = fixture({ enabled: true });
    f.navigate(channel, null);
    f.setPrivateChannels(true);
    await f.start();
    assert.equal(f.inlineActive, false);
    const prior = f.pages.at(-1);
    f.emit("channel-delete", { id: channel, guild_id: guild });
    assert.equal(prior.revoked, false);
    f.emit("channel-delete", { id: channel, guild_id: undefined });
    assert.equal(prior.revoked, true);
    f.unload();
});

test("hosts without native input can open the journal and use command filters", async t => {
    const f = fixture({}, new Map(), false);
    t.after(f.unload);
    await f.start();
    assert.equal(f.pages.at(-1).title, "Historique des messages");
    assert.equal(f.pages.at(-1).sections.some(section => section.type === "input"), false);
    f.run("afficher", { options: { recherche: `from:${author}` } });
    assert.equal(f.pages.at(-1).sections[0].text, "Aucun message ne correspond au filtre.");
});

test("starts only after permission and local confirmation in the selected guild channel", async t => {
    const f = fixture();
    t.after(f.unload);
    f.makeRecord("Avant accord");
    f.run("demarrer");
    f.emit("create");
    assert.equal(f.prompt, undefined);
    assert.deepEqual(f.reads, []);
    f.setEnabled(true);
    f.run("demarrer", { channelId: "623456789012345678" });
    assert.equal(f.prompt, undefined);
    f.run("demarrer");
    f.emit("create");
    assert.deepEqual(f.reads, []);
    await f.tick();
    assert.match(f.prompt.sheet.text, /30 minutes/);
    f.prompt.decide(1);
    await f.tick();
    f.emit("create");
    assert.deepEqual(f.reads, []);
    await f.start();
    f.emit("create", { guild_id: "723456789012345678" });
    f.emit("create", {}, false);
    await f.tick();
    assert.deepEqual(f.reads, []);
    f.emit("create");
    await f.tick();
    assert.deepEqual(f.reads.map(read => [read.user, read.selectedGuild, read.selectedChannel, read.messageId]), [[account, guild, channel, id]]);
});

test("the content accessory shows verified old edits only for the message in the active journal", async t => {
    const f = fixture();
    t.after(f.unload);
    await f.start();
    f.makeRecord("Avant la retouche");
    f.emit("create");
    await f.tick();
    f.makeRecord("Après la retouche", edited);
    f.emit("edit", { edited_timestamp: edited });
    await f.tick();
    const reads = f.reads.length;
    assert.equal(await f.renderInline(), undefined);
    assert.equal(f.reads.length, reads);
    assert.equal(f.inlineActive, false);
    f.setInlineEdits(true);
    assert.equal(await f.renderInline({ messageId: "623456789012345678" }), undefined);
    assert.equal(await f.renderInline({ channelId: "623456789012345678" }), undefined);
    assert.equal(f.reads.length, reads);
    assert.match(await f.renderInline(), /Version précédente.*\nAvant la retouche/u);
    assert.equal(f.reads.at(-1).messageId, id);

    f.setDiffs(true);
    const diff = await f.renderInline();
    assert.match(diff, /A\[-vant-\]\[\+près\+\] la retouche/u);
    f.makeRecord("Autres octets pour le même horodatage", edited);
    assert.equal(await f.renderInline(), undefined);
    f.makeRecord("Après la retouche", edited);

    const context = f.messageContext();
    f.actions.get("Effacer l’historique de ce message").onPress(context);
    assert.equal(f.inlineUpdates.at(-1), id);
    assert.equal(await f.renderInline(), undefined);
});

test("the native message menu toggles a single retained edit and refreshes the same live filter", async t => {
    const archive = new Map(), f = fixture({ inlineEdits: true }, archive);
    t.after(f.unload);
    await f.start();
    const other = "623456789012345678";
    for (const [messageId, before, after] of [
        [id, "Avant la retouche", "Après la retouche"],
        [other, "Un mot", "Un autre mot"]
    ]) {
        f.makeRecord(before, null, messageId);
        f.emit("create", { id: messageId });
        await f.tick();
        f.makeRecord(after, edited, messageId);
        f.emit("edit", { id: messageId, edited_timestamp: edited });
        await f.tick();
    }
    const hide = f.actions.get("Masquer les différences de ce message");
    const show = f.actions.get("Afficher les différences de ce message");
    const context = f.messageContext();
    assert.equal(hide.visible(context), false);
    f.setDiffs(true);
    assert.equal(show.visible(context), false);
    const untracked = "723456789012345678";
    assert.equal(hide.visible(f.messageContext(untracked)), false);
    assert.equal(hide.visible({ ...context, currentUserId: untracked }), false);
    assert.equal(hide.visible({ ...context, message: { ...context.message, author: { id: untracked } } }), false);
    f.openInSettings();
    f.pages.at(-1).sections.find(section => section.type === "input").onSubmit("retouche");
    const shown = f.pages.at(-1);
    assert.ok(shown.sections.some(section => section.title?.startsWith("Différence")));
    assert.equal(hide.visible(context), true);
    const reads = f.reads.length;
    hide.onPress(context);
    await f.tick();
    assert.equal(f.reads.length, reads, "the menu does not reread message bodies");
    assert.equal(f.inlineUpdates.at(-1), id);
    assert.equal(shown.revoked, true);
    assert.ok(f.pages.at(-1).sections.some(section => section.title === "Avant" && section.text === "Avant la retouche"));
    assert.ok(!f.pages.at(-1).sections.some(section => section.text?.includes("Un mot")));
    assert.match(await f.renderInline(), /Version précédente.*\nAvant la retouche/u);
    assert.match(await f.renderInline({ messageId: other }), /\[\+autre \+\]/u);
    assert.equal(hide.visible(context), false);
    assert.equal(show.visible(context), true);
    show.onPress(context);
    await f.tick();
    assert.ok(f.pages.at(-1).sections.some(section => section.title?.startsWith("Différence")));
    assert.match(await f.renderInline(), /\[-vant-\].*\[\+près\+\]/u);
    assert.equal(archive.size, 0);
});

test("a deferred native diff choice expires after an account, room, cache, version or diff settings change", async t => {
    for (const invalidated of ["account", "channel", "cache", "version", "settings"]) {
        const f = fixture({ inlineEdits: true, showEditDiffs: true });
        t.after(f.unload);
        await f.start();
        f.makeRecord("Avant la retouche");
        f.emit("create");
        await f.tick();
        f.makeRecord("Après la retouche", edited);
        f.emit("edit", { edited_timestamp: edited });
        await f.tick();
        f.openInSettings();
        const page = f.pages.at(-1);
        const hide = f.actions.get("Masquer les différences de ce message");
        const context = f.messageContext();
        assert.equal(hide.visible(context), true);
        const verify = Promise.withResolvers();
        f.scopeBarrier(verify.promise);
        hide.onPress(context);
        if (invalidated === "account") f.switchTo("923456789012345678");
        if (invalidated === "channel") f.navigate("923456789012345678");
        if (invalidated === "cache") f.setCacheAvailable(false);
        if (invalidated === "version") {
            f.makeRecord("Toute dernière retouche", later);
            f.emit("edit", { edited_timestamp: later });
        }
        if (invalidated === "settings") {
            f.setDiffs(false);
            f.setDiffs(true);
        }
        await f.tick();
        const updates = f.inlineUpdates.length;
        verify.resolve();
        await f.tick();
        assert.equal(f.inlineUpdates.length, updates, invalidated);
        assert.equal(f.pages.at(-1), page, invalidated);
        const show = f.actions.get("Afficher les différences de ce message");
        assert.equal(show.visible(context), false, invalidated);
    }
});

test("an inline render clears on deletion even when the journal queue is full", { timeout: 5_000 }, async t => {
    const f = fixture({ inlineEdits: true });
    t.after(f.unload);
    await f.start();
    f.makeRecord("Avant");
    f.emit("create");
    await f.tick();
    f.makeRecord("Après", edited);
    f.emit("edit", { edited_timestamp: edited });
    await f.tick();
    assert.equal(f.inlineUpdates.at(-1), id);
    assert.match(await f.renderInline(), /Avant/u);

    const held = Promise.withResolvers();
    f.barrier(held.promise);
    for (let i = 0n; i < 66n; i++) f.emit("create", { id: String(900000000000000000n + i) });
    const pending = f.renderInline();
    f.makeRecord(undefined);
    f.emit("bulk", { ids: [id] });
    assert.equal(f.inlineUpdates.at(-1), id);
    assert.equal(await f.renderInline(), undefined);
    f.switchTo("723456789012345678");
    assert.equal(f.inlineActive, false);
    held.resolve();
    assert.equal(await pending, undefined);
    assert.equal(await f.renderInline(), undefined);
});

test("partial edits revoke a pending old version until a new message version is verified", { timeout: 5_000 }, async t => {
    const f = fixture({ inlineEdits: true });
    t.after(f.unload);
    await f.start();
    f.makeRecord("Avant");
    f.emit("create");
    await f.tick();
    f.makeRecord("Après", edited);
    f.emit("edit", { edited_timestamp: edited });
    await f.tick();

    const held = Promise.withResolvers();
    f.barrier(held.promise);
    const pending = f.renderInline();
    f.emit("edit", { author: undefined });
    assert.equal(f.inlineUpdates.at(-1), id);
    assert.equal(await f.renderInline(), undefined);
    held.resolve();
    f.barrier(undefined);
    assert.equal(await pending, undefined);
    f.makeRecord("Version vérifiée", later);
    f.emit("edit", { edited_timestamp: later });
    await f.tick();
    assert.match(await f.renderInline(), /Version précédente.*\nAprès/u);
});

test("an active accessory closes when the channel moves into an excluded category", async t => {
    const category = "623456789012345678";
    const f = fixture({ inlineEdits: true, ignoreChannels: category });
    t.after(f.unload);
    await f.start();
    assert.equal(f.inlineActive, true);
    f.emit("channel-update", { id: channel, parent_id: category }, false);
    assert.equal(f.inlineActive, true);
    f.emit("channel-update", { id: channel, parent_id: category });
    assert.equal(f.inlineActive, false);
    assert.equal(f.pages.at(-1).revoked, true);
});

test("saves a separately approved snapshot and reopens without turning on collection", async t => {
    const disk = new Map();
    const withoutStorage = fixture();
    assert.equal(withoutStorage.archiveInSettings("Save"), false);
    withoutStorage.unload();
    const f = fixture(undefined, disk);
    t.after(f.unload);
    await f.start();
    f.makeRecord("Avant la retouche");
    f.emit("create");
    await f.tick();
    f.makeRecord("Jeton ghp_" + "Ab3C4d5E".repeat(5), edited);
    f.emit("edit", { edited_timestamp: edited });
    await f.tick();
    assert.equal(disk.size, 0);

    assert.equal(f.archiveInSettings("Save"), true);
    await f.tick();
    assert.match(f.prompt.sheet.text, /en clair.*24 heures/);
    assert.equal(disk.size, 0);
    f.prompt.decide(1);
    await f.tick();
    assert.equal(disk.size, 0);
    f.archiveInSettings("Save");
    await f.tick();
    f.prompt.decide(0);
    await f.tick();
    assert.equal(disk.size, 1);
    const archived = JSON.stringify([...disk.values()][0]);
    assert.match(archived, /Avant la retouche/);
    assert.match(archived, /texte sensible masqué/);
    assert.doesNotMatch(archived, /ghp_/);

    const reopened = fixture({ enabled: true }, disk);
    t.after(reopened.unload);
    reopened.archiveInSettings("Open");
    await reopened.tick();
    const nativePage = reopened.pages.at(-1);
    assert.equal(nativePage.title, "Historique enregistré de ce salon");
    assert.match(JSON.stringify(nativePage.sections), /Avant la retouche/);
    reopened.makeRecord("Nouveau texte non journalisé");
    reopened.emit("create");
    await reopened.tick();
    assert.deepEqual(reopened.reads, []);
    assert.equal(reopened.pages.length, 1);

    reopened.switchTo("923456789012345678");
    assert.equal(nativePage.revoked, true);
    reopened.archiveInSettings("Open");
    await reopened.tick();
    assert.equal(reopened.pages.length, 1);
});

test("revalidates visibility when saving or deleting a local history snapshot", async t => {
    const disk = new Map();
    const f = fixture(undefined, disk);
    t.after(f.unload);
    await f.start();
    f.makeRecord("Texte visible");
    f.emit("create");
    await f.tick();
    f.makeRecord(undefined);
    f.emit("delete");
    await f.tick();

    const save = async approvedWhileVisible => {
        f.archiveInSettings("Save");
        await f.tick();
        f.setCacheAvailable(approvedWhileVisible);
        f.prompt.decide(0);
        await f.tick();
    };
    await save(false);
    assert.equal(disk.size, 0);
    f.setCacheAvailable(true);
    await save(true);
    assert.equal(disk.size, 1);

    f.archiveInSettings("Delete");
    await f.tick();
    assert.match(f.prompt.sheet.text, /La session en cours est conservée/);
    f.setCacheAvailable(false);
    f.prompt.decide(0);
    await f.tick();
    assert.equal(disk.size, 1);
    f.setCacheAvailable(true);
    f.archiveInSettings("Delete");
    await f.tick();
    f.prompt.decide(0);
    await f.tick();
    assert.equal(disk.size, 0);
    f.openInSettings();
    assert.match(JSON.stringify(f.pages.at(-1).sections), /Texte visible/);
});

test("offers the whole sanitized JSON copy only after approval and wipes the native payload afterwards", async t => {
    const disk = new Map(), downloads = [];
    const result = Promise.withResolvers();
    const f = fixture(undefined, disk, true, file => {
        downloads.push({ ...file, text: Buffer.from(file.data).toString("utf8") });
        return result.promise;
    });
    t.after(f.unload);
    await f.start();
    f.makeRecord("Avant édition 🪩");
    f.emit("create");
    await f.tick();
    const secret = "ghp_abcdefghijklmnopqrstuvwxyzABCDEFGHIJ";
    f.makeRecord(secret, edited);
    f.emit("edit", { edited_timestamp: edited });
    await f.tick();
    f.makeRecord(undefined);
    f.emit("delete");
    await f.tick();
    f.openInSettings();
    assert.equal(archiveExportButton(f.pages.at(-1)), undefined);

    f.archiveInSettings("Save");
    await f.tick();
    f.prompt.decide(0);
    await f.tick();
    const [[key, stored]] = disk;
    assert.equal(stored.entries.length, 2);
    f.archiveInSettings("Open");
    await f.tick();
    const history = f.pages.at(-1);
    history.sections.find(section => section.type === "input").onSubmit("Avant édition");
    const filtered = f.pages.at(-1);
    assert.match(JSON.stringify(filtered.sections), /Message modifié/);
    assert.doesNotMatch(JSON.stringify(filtered.sections), /Message supprimé/);

    const action = archiveExportButton(filtered);
    action.onPress();
    await f.tick();
    const first = f.prompt;
    action.onPress();
    await f.tick();
    assert.equal(f.prompt, first);
    assert.match(first.sheet.text, /tous les événements.*en clair/);
    assert.deepEqual(downloads, []);
    first.decide(1);
    await f.tick();
    assert.deepEqual(downloads, []);

    action.onPress();
    await f.tick();
    f.prompt.decide(0);
    await f.tick();
    assert.equal(downloads.length, 1);
    const [download] = downloads;
    assert.match(download.filename, /^midnightcord-journal_\d{4}-\d{2}-\d{2}\.json$/);
    assert.deepEqual(JSON.parse(download.text), { format: "midnightcord.sunbird.message-journal", ...stored });
    assert.match(download.text, /Avant édition 🪩/);
    assert.doesNotMatch(download.text, new RegExp(secret));
    assert.ok(download.data.every(value => value === 0));
    result.resolve("saved");
    await f.tick();
    assert.equal(disk.get(key), stored);
    assert.equal(f.notices.at(-1), "Copie du journal exportée.");
});

test("denies export after cache loss, physical changes, or revocation before native handoff", async t => {
    const disk = new Map(), downloads = [];
    const f = fixture(undefined, disk, true, async file => { downloads.push(file); return "saved"; });
    t.after(f.unload);
    await f.start();
    f.makeRecord("Historique du salon");
    f.emit("create");
    await f.tick();
    f.makeRecord(undefined);
    f.emit("delete");
    await f.tick();
    f.archiveInSettings("Save");
    await f.tick();
    f.prompt.decide(0);
    await f.tick();
    const [[key, stored]] = disk;
    f.archiveInSettings("Open");
    await f.tick();
    const history = f.pages.at(-1);
    const action = archiveExportButton(history);

    action.onPress();
    await f.tick();
    f.setCacheAvailable(false);
    f.prompt.decide(0);
    await f.tick();
    assert.deepEqual(downloads, []);
    assert.match(f.notices.at(-1), /Impossible de vérifier/);
    f.setCacheAvailable(true);

    action.onPress();
    await f.tick();
    disk.set(key, { ...stored, entries: [{ ...stored.entries[0], before: "Version plus récente" }] });
    f.prompt.decide(0);
    await f.tick();
    assert.deepEqual(downloads, []);
    assert.match(f.notices.at(-1), /La copie enregistrée a changé/);
    disk.set(key, stored);

    action.onPress();
    await f.tick();
    const read = Promise.withResolvers();
    f.scopeBarrier(read.promise);
    f.prompt.decide(0);
    await f.tick();
    f.navigate("723456789012345678");
    read.resolve();
    await f.tick();
    assert.ok(history.revoked);
    assert.deepEqual(downloads, []);
});

const copyVersionButtons = page => page.sections.flatMap(section => section.buttons ?? [])
    .filter(button => button.label === "Copier cette version");

const originalButtons = page => page.sections.flatMap(section => section.buttons ?? [])
    .filter(button => /^Ouvrir (le message|le salon) dans Discord$/u.test(button.label));

test("opens only the exact message or channel after the user acts on a verified journal row", async t => {
    const destinations = [];
    const f = fixture(undefined, new Map(), true, undefined, true, undefined, undefined, true, undefined, url => destinations.push(url));
    t.after(f.unload);
    await f.start();
    f.makeRecord("Avant");
    f.emit("create");
    await f.tick();
    f.makeRecord("Après", edited);
    f.emit("edit", { edited_timestamp: edited });
    await f.tick();
    f.openInSettings();
    const [openMessage] = originalButtons(f.pages.at(-1));
    assert.equal(openMessage.label, "Ouvrir le message dans Discord");
    assert.deepEqual(destinations, []);
    openMessage.onPress();
    await f.tick();
    const location = "discord://-/channels/" + guild + "/" + channel;
    assert.deepEqual(destinations, [location + "/" + id]);

    f.makeRecord(undefined);
    f.emit("delete");
    await f.tick();
    f.openInSettings();
    const [openChannel, editOfDeleted] = originalButtons(f.pages.at(-1));
    assert.deepEqual([openChannel.label, editOfDeleted.label], Array(2).fill("Ouvrir le salon dans Discord"));
    editOfDeleted.onPress();
    await f.tick();
    assert.deepEqual(destinations, [location + "/" + id, location]);
});

test("rejects a pending journal navigation after scope or page revocation", async t => {
    const changes = {
        closed: (_, page) => page.onClose(),
        account: f => f.switchTo("923456789012345678"),
        channel: f => f.navigate("923456789012345678"),
        permission: f => f.setCacheAvailable(false)
    };
    for (const [reason, change] of Object.entries(changes)) await t.test(reason, async subtest => {
        const destinations = [];
        const f = fixture(undefined, undefined, true, undefined, true, undefined, undefined, true, undefined, url => destinations.push(url));
        subtest.after(f.unload);
        await f.start();
        f.makeRecord("Avant");
        f.emit("create");
        await f.tick();
        f.makeRecord("Après", edited);
        f.emit("edit", { edited_timestamp: edited });
        await f.tick();
        f.openInSettings();
        const page = f.pages.at(-1);
        const check = Promise.withResolvers();
        f.scopeBarrier(check.promise);
        originalButtons(page)[0].onPress();
        change(f, page);
        check.resolve();
        await f.tick();
        assert.deepEqual(destinations, []);
    });
});

test("copies the selected filtered version from the live journal and its saved snapshot", async t => {
    const disk = new Map(), copied = [];
    const f = fixture(undefined, disk, true, undefined, true, undefined, undefined, true, text => copied.push(text));
    t.after(f.unload);
    await f.start();
    assert.equal(copyVersionButtons(f.pages.at(-1)).length, 0);
    f.makeRecord("Avant visible");
    f.emit("create");
    await f.tick();
    const secret = "ghp_" + "Ab3C4d5E".repeat(5);
    f.makeRecord("Jeton " + secret, edited);
    f.emit("edit", { edited_timestamp: edited });
    await f.tick();
    f.makeRecord("Dernier texte visible", later);
    f.emit("edit", { edited_timestamp: later });
    await f.tick();
    f.makeRecord(undefined);
    f.emit("delete");
    await f.tick();

    f.openInSettings();
    const search = f.pages.at(-1).sections.find(section => section.type === "input");
    search.onSubmit("Avant visible");
    const [copyEdit, ...otherRows] = copyVersionButtons(f.pages.at(-1));
    assert.deepEqual(otherRows, []);
    copyEdit.onPress();
    await f.tick();
    assert.deepEqual(f.prompt.sheet.options, ["Avant", "Identifiant du message", "Identifiant du salon", "Identifiant du serveur", "Annuler"]);
    f.prompt.decide(0);
    await f.tick();
    assert.deepEqual(copied, ["Avant visible"]);

    f.archiveInSettings("Save");
    await f.tick();
    f.prompt.decide(0);
    await f.tick();
    f.archiveInSettings("Open");
    await f.tick();
    const page = f.pages.at(-1);
    page.sections.flatMap(section => section.buttons ?? []).find(button => button.label === "Suppressions").onPress();
    const [copyDeleted] = copyVersionButtons(f.pages.at(-1));
    copyDeleted.onPress();
    await f.tick();
    f.prompt.decide(0);
    await f.tick();
    assert.deepEqual(copied, ["Avant visible", "Dernier texte visible"]);

    copyDeleted.onPress();
    await f.tick();
    disk.clear();
    f.prompt.decide(0);
    await f.tick();
    assert.deepEqual(copied, ["Avant visible", "Dernier texte visible"]);
});

test("revokes a live version clipboard choice after the filter, account, channel or cache changes", async t => {
    for (const reason of ["closed", "filter", "account", "channel", "cache", "category"]) {
        const copied = [];
        const f = fixture({ ignoreChannels: "823456789012345678" }, undefined, true, undefined, true, undefined, undefined, true, text => copied.push(text));
        t.after(f.unload);
        await f.start();
        f.makeRecord("Version anterieure");
        f.emit("create");
        await f.tick();
        f.makeRecord("Version finale", edited);
        f.emit("edit", { edited_timestamp: edited });
        await f.tick();
        f.openInSettings();
        const page = f.pages.at(-1);
        copyVersionButtons(page)[0].onPress();
        await f.tick();
        const { prompt } = f;
        assert.equal(prompt.sheet.title, "Copier cette version");
        if (reason === "closed") page.onClose();
        if (reason === "filter") page.sections.find(section => section.type === "input").onSubmit("nouveau filtre");
        if (reason === "account") f.switchTo("923456789012345678");
        if (reason === "channel") f.navigate("923456789012345678");
        if (reason === "cache") f.setCacheAvailable(false);
        if (reason === "category") f.setCategoryExcluded(true);
        prompt.decide(0);
        await f.tick();
        assert.deepEqual(copied, [], reason);
    }
});

test("exports exactly the live journal filter without a saved copy, later events or newly exposed metadata", async t => {
    const downloads = [], result = Promise.withResolvers();
    const f = fixture(undefined, undefined, true, file => {
        downloads.push({ ...file, text: new TextDecoder().decode(file.data) });
        return result.promise;
    });
    t.after(f.unload);
    await f.start();
    assert.equal(liveExportButton(f.pages.at(-1)), undefined);
    const savedAuthor = "623456789012345678";
    const secret = "ghp_" + "Ab3C4d5E".repeat(5);
    for (const [messageId, authorId, before, after] of [
        [id, author, "Premier message https://example.test/avant", "Jeton " + secret],
        ["723456789012345678", savedAuthor, "Texte non sélectionné https://example.test/auteur", "Autre version"],
        ["823456789012345678", author, "Autre message sans lien", "Autre modification"]
    ]) {
        f.makeRecord(before, null, messageId, authorId);
        f.emit("create", { id: messageId, author: { id: authorId } });
        await f.tick();
        f.makeRecord(after, edited, messageId, authorId);
        f.emit("edit", { id: messageId, author: { id: authorId }, edited_timestamp: edited });
        await f.tick();
    }
    f.makeRecord(undefined);
    f.emit("delete");
    await f.tick();
    f.openInSettings();
    const editedOnly = f.pages.at(-1).sections.flatMap(section => section.buttons ?? []).find(button => button.label === "Modifications");
    editedOnly.onPress();
    f.pages.at(-1).sections.find(section => section.type === "input").onSubmit(`from:${author} has:link`);
    const shown = f.pages.at(-1);
    assert.equal(archiveExportButton(shown), undefined);
    const button = liveExportButton(shown);
    button.onPress();
    await f.tick();
    assert.equal(f.prompt.sheet.title, "Exporter le filtre en texte");
    assert.match(f.prompt.sheet.text, /l’événement affiché.*en clair/);
    assert.equal(downloads.length, 0);

    const laterMessage = "923456789012345678";
    f.makeRecord("Événement arrivé pendant la confirmation https://example.test/tard", null, laterMessage);
    f.emit("create", { id: laterMessage });
    await f.tick();
    f.makeRecord("Nouvelle version", later, laterMessage);
    f.emit("edit", { id: laterMessage, edited_timestamp: later });
    await f.tick();
    const reads = f.reads.length;
    f.prompt.decide(0);
    await f.tick();
    assert.equal(downloads.length, 1);
    assert.equal(f.reads.length, reads);
    assert.match(downloads[0].filename, /^midnightcord-journal_\d{4}-\d{2}-\d{2}\.txt$/);
    assert.match(downloads[0].text, /Message modifié[\s\S]*Avant[\s\S]*Premier message https:\/\/example\.test\/avant[\s\S]*Après[\s\S]*texte sensible masqué/);
    assert.doesNotMatch(downloads[0].text, new RegExp([secret, author, id, guild, channel, account, "Texte non sélectionné",
        "Autre message", "pendant la confirmation", "Message supprimé"].join("|")));
    assert.ok(downloads[0].data.every(byte => byte === 0));
    result.resolve("saved");
    await f.tick();
    assert.equal(f.notices.at(-1), "Filtre du journal exporté.");
});

test("cancels the live export on dismissal, filter changes or loss of the exact source scope", async t => {
    for (const invalidated of ["cancel", "closed", "filter", "account", "channel", "cache", "category"]) {
        const files = [];
        const f = fixture({ ignoreChannels: "823456789012345678" }, undefined, true, async file => { files.push(file); return "saved"; });
        t.after(f.unload);
        await f.start();
        f.makeRecord("Version antérieure visible");
        f.emit("create");
        await f.tick();
        f.makeRecord("Version modifiée visible", edited);
        f.emit("edit", { edited_timestamp: edited });
        await f.tick();
        f.openInSettings();
        const page = f.pages.at(-1);
        const action = liveExportButton(page);
        action.onPress();
        await f.tick();
        const prompt = f.prompt;
        if (invalidated === "closed") page.onClose();
        if (invalidated === "filter") page.sections.find(section => section.type === "input").onSubmit("recherche différente");
        if (invalidated === "account") f.switchTo("923456789012345678");
        if (invalidated === "channel") f.navigate("923456789012345678");
        if (invalidated === "cache") f.setCacheAvailable(false);
        if (invalidated === "category") f.setCategoryExcluded(true);
        prompt.decide(invalidated === "cancel" ? 1 : 0);
        await f.tick();
        assert.deepEqual(files, [], invalidated);
    }
});

test("refuses an evicted live export row even if the native filter view has not changed", async t => {
    const files = [];
    const f = fixture(undefined, undefined, true, async file => { files.push(file); return "saved"; });
    t.after(f.unload);
    await f.start();
    f.makeRecord("Ancienne ligne du journal");
    f.emit("create");
    await f.tick();
    f.makeRecord(undefined);
    f.emit("delete");
    await f.tick();
    f.openInSettings();
    const shown = f.pages.at(-1);
    liveExportButton(shown).onPress();
    await f.tick();
    const prompt = f.prompt;
    for (let index = 0n; index < 80n; index++) {
        const messageId = String(923456789012345678n + index);
        f.makeRecord("Nouvelle ligne du journal", null, messageId);
        f.emit("create", { id: messageId });
        await f.tick();
        f.makeRecord(undefined, null, messageId);
        f.emit("delete", { id: messageId });
        await f.tick();
    }
    assert.equal(f.pages.at(-1), shown);
    prompt.decide(0);
    await f.tick();
    assert.deepEqual(files, []);
    assert.match(f.notices.at(-1), /Actualise le journal/);
});

test("requires a revocable live page and ignores native save results after dismissal", async t => {
    for (const supportsClose of [false, true]) {
        const files = [], save = Promise.withResolvers();
        const f = fixture(undefined, undefined, true, file => { files.push(file); return save.promise; }, supportsClose);
        t.after(f.unload);
        await f.start();
        f.makeRecord("Dernier texte visible avant suppression");
        f.emit("create");
        await f.tick();
        f.makeRecord(undefined);
        f.emit("delete");
        await f.tick();
        f.openInSettings();
        const page = f.pages.at(-1);
        const action = liveExportButton(page);
        assert.equal(Boolean(action), supportsClose);
        if (!action) continue;

        action.onPress();
        await f.tick();
        f.prompt.decide(0);
        await f.tick();
        assert.equal(files.length, 1);
        page.onClose();
        const noticeCount = f.notices.length;
        save.resolve("saved");
        await f.tick();
        assert.equal(f.notices.length, noticeCount);
        assert.ok(files[0].data.every(byte => byte === 0));
    }
});

test("erases the chosen archived message only, revokes the old page, and preserves live history", async t => {
    const disk = new Map(), f = fixture(undefined, disk);
    t.after(f.unload);
    await f.start();
    const other = "823456789012345678";
    f.makeRecord("Texte à conserver", null, other);
    f.emit("create", { id: other });
    await f.tick();
    f.makeRecord(undefined, null, other);
    f.emit("delete", { id: other });
    await f.tick();
    f.makeRecord("Version à effacer");
    f.emit("create");
    await f.tick();
    f.makeRecord("Retouche à effacer", edited);
    f.emit("edit", { edited_timestamp: edited });
    await f.tick();
    f.makeRecord(undefined);
    f.emit("delete");
    await f.tick();
    f.openInSettings();
    assert.deepEqual(archiveEraseButtons(f.pages.at(-1)), []);

    f.archiveInSettings("Save");
    await f.tick();
    f.prompt.decide(0);
    await f.tick();
    const [[key, stored]] = disk;
    f.archiveInSettings("Open");
    await f.tick();
    const archivePage = f.pages.at(-1);
    assert.equal(archiveExportButton(archivePage), undefined, "requires the native file export capability");
    const [erase] = archiveEraseButtons(archivePage);
    assert.equal(archiveEraseButtons(archivePage).length, 2);
    erase.onPress();
    await f.tick();
    assert.match(f.prompt.sheet.text, /toutes les modifications et suppressions de ce message de la copie/);
    assert.deepEqual(disk.get(key), stored);
    f.prompt.decide(1);
    await f.tick();
    assert.equal(archivePage.revoked, false);
    assert.deepEqual(disk.get(key), stored);

    erase.onPress();
    await f.tick();
    f.prompt.decide(0);
    await f.tick();
    assert.equal(archivePage.revoked, true);
    assert.deepEqual(disk.get(key), { ...stored, entries: stored.entries.filter(entry => entry.messageId === other) });
    const remaining = f.pages.at(-1);
    assert.match(JSON.stringify(remaining.sections), /Texte à conserver/);
    assert.doesNotMatch(JSON.stringify(remaining.sections), /à effacer/);
    const prompt = f.prompt;
    erase.onPress();
    await f.tick();
    assert.equal(f.prompt, prompt);

    archiveEraseButtons(remaining)[0].onPress();
    await f.tick();
    f.prompt.decide(0);
    await f.tick();
    assert.equal(remaining.revoked, true);
    assert.equal(disk.size, 0);
    f.openInSettings();
    assert.match(JSON.stringify(f.pages.at(-1).sections), /Texte à conserver/);
    assert.match(JSON.stringify(f.pages.at(-1).sections), /Version à effacer/);
});

function prefillArchive(entries) {
    const savedAt = Date.now();
    const key = `midnightcord.message-journal.v1:${account}:${guild}:${channel}`;
    const snapshot = {
        version: 1, scope: { accountId: account, guildId: guild, channelId: channel },
        savedAt, expiresAt: savedAt + 24 * 60 * 60_000,
        entries: entries.map(entry => ({ timestamp: savedAt - 1, ...entry }))
    };
    return { disk: new Map([[key, snapshot]]), key, snapshot };
}

test("clears only the confirmed account's local archives from native settings outside the source channel", async t => {
    const { disk, snapshot } = prefillArchive([{ kind: "delete", messageId: id, before: "Archive locale" }]);
    const foreignUser = "923456789012345678", otherChannel = "823456789012345678";
    const ownOther = `midnightcord.message-journal.v1:${account}:${guild}:${otherChannel}`;
    const foreign = `midnightcord.message-journal.v1:${foreignUser}:${guild}:${channel}`;
    const foreignValue = { ...snapshot, scope: { ...snapshot.scope, accountId: foreignUser } };
    disk.set(ownOther, { ...snapshot, scope: { ...snapshot.scope, channelId: otherChannel } });
    disk.set(foreign, foreignValue);
    disk.set(inclusionKey(), author);
    const f = fixture({}, disk);
    t.after(f.unload);
    const absent = fixture();
    t.after(absent.unload);
    assert.equal(absent.clearAccountInSettings(), false);
    f.navigate(otherChannel, null);
    assert.ok(f.module.buttons.some(button => button.label === "Effacer tous mes journaux locaux"));
    assert.equal(f.clearAccountInSettings(), true);
    await f.tick();
    assert.match(f.prompt.sheet.text, /les 2 copies enregistrées du compte Discord actif/u);
    assert.equal(disk.size, 4);
    f.prompt.decide(0);
    await f.tick();
    assert.deepEqual(f.accountChecks, [account, account]);
    assert.deepEqual([...disk], [[foreign, foreignValue], [inclusionKey(), author]]);
    assert.equal(f.notices.at(-1), "Journaux locaux effacés pour ce compte.");
});

test("the archive clear-all button closes the verified journal and stops the active capture after approval", async t => {
    const { disk } = prefillArchive([{ kind: "delete", messageId: id, before: "Archive locale" }]);
    const f = fixture({}, disk);
    t.after(f.unload);
    await f.start();
    f.makeRecord("Avant approbation");
    f.emit("create");
    await f.tick();
    const page = f.pages.at(-1);
    f.archiveInSettings("Open");
    await f.tick();
    const saved = f.pages.at(-1);
    assert.equal(saved.title, "Historique enregistré de ce salon");
    const clear = saved.sections.flatMap(section => section.buttons ?? []).find(button => button.label === "Effacer tous mes journaux locaux");
    clear.onPress();
    await f.tick();
    assert.match(f.prompt.sheet.text, /capture en cours s’arrêtera/u);
    assert.equal(disk.size, 1);
    f.prompt.decide(0);
    await f.tick();
    assert.equal(disk.size, 0);
    assert.equal(saved.revoked, true);
    assert.equal(page.revoked, true);
    f.makeRecord("Après destruction du journal");
    const reads = f.reads.length;
    f.emit("create");
    await f.tick();
    assert.equal(f.reads.length, reads);
    const previous = f.prompt;
    clear.onPress();
    await f.tick();
    assert.equal(f.prompt, previous);
});

test("will not clear snapshots after cancelling, changing accounts, losing cache proof or seeing a changed copy", async t => {
    for (const mode of ["cancel", "account", "cache", "revision"]) {
        const { disk, key, snapshot } = prefillArchive([{ kind: "delete", messageId: id, before: "Texte enregistré" }]);
        const f = fixture({}, disk);
        t.after(f.unload);
        assert.equal(f.clearAccountInSettings(), true);
        await f.tick();
        if (mode === "account") f.switchTo(author);
        if (mode === "cache") f.setCacheAvailable(false);
        if (mode === "revision") disk.set(key, { ...snapshot, entries: [{ ...snapshot.entries[0], before: "Texte ultérieur" }] });
        f.prompt.decide(mode === "cancel" ? 1 : 0);
        await f.tick();
        assert.equal(disk.size, 1, mode);
        assert.equal(disk.get(key).entries[0].before, mode === "revision" ? "Texte ultérieur" : "Texte enregistré", mode);
        if (mode === "revision") assert.match(f.notices.at(-1), /ont changé/u);
    }
});

test("removes only the unique messages represented on the current filtered saved page", async t => {
    const second = "623456789012345678", nextPage = "723456789012345678", filteredOut = "823456789012345678";
    const edit = (messageId, before) => ({ kind: "edit", messageId, before, after: "Révision" });
    const { disk, key, snapshot } = prefillArchive([
        edit(filteredOut, "Détail indépendant"),
        edit(id, "Premier du groupe"),
        edit(id, "Autre version du groupe"),
        edit(second, "Deuxième du groupe"),
        edit(nextPage, "Troisième du groupe"),
        { kind: "delete", messageId: id, before: "Suppression liée, hors filtre" }
    ]);
    const f = fixture({ enabled: true }, disk);
    t.after(f.unload);
    f.archiveInSettings("Open");
    await f.tick();
    f.pages.at(-1).sections.find(section => section.type === "input").onSubmit("groupe");
    const filtered = f.pages.at(-1);
    const batch = archiveEraseDisplayedButton(filtered);
    assert.ok(batch.danger);
    assert.equal(archiveEraseButtons(filtered).length, 2);
    batch.onPress();
    await f.tick();
    assert.match(f.prompt.sheet.text, /toutes les modifications et suppressions de ces 2 messages affichés/);
    const first = f.prompt;
    batch.onPress();
    await f.tick();
    assert.equal(f.prompt, first);
    first.decide(1);
    await f.tick();
    assert.equal(disk.get(key), snapshot);
    assert.equal(filtered.revoked, false);

    batch.onPress();
    await f.tick();
    f.prompt.decide(0);
    await f.tick();
    const next = f.pages.at(-1);
    assert.ok(filtered.revoked);
    assert.deepEqual(disk.get(key), { ...snapshot, entries: [snapshot.entries[0], snapshot.entries[4]] });
    assert.match(JSON.stringify(next.sections), /Troisième du groupe/);
    assert.doesNotMatch(JSON.stringify(next.sections), /Détail indépendant|Premier du groupe|Deuxième du groupe/);
    assert.equal(archiveEraseDisplayedButton(next), undefined);
    const prompt = f.prompt;
    batch.onPress();
    await f.tick();
    assert.equal(f.prompt, prompt);
});

test("rejects a stale physical copy before batch confirmation and revalidates the filtered page after approval", async t => {
    const second = "623456789012345678";
    const { disk, key, snapshot } = prefillArchive([
        { kind: "delete", messageId: id, before: "Premier texte" },
        { kind: "delete", messageId: second, before: "Second texte" }
    ]);
    const f = fixture({ enabled: true }, disk);
    t.after(f.unload);
    f.archiveInSettings("Open");
    await f.tick();
    const initial = f.pages.at(-1);
    const newer = { ...snapshot, entries: [{ ...snapshot.entries[0], before: "Autre texte" }, snapshot.entries[1]] };
    disk.set(key, newer);
    archiveEraseDisplayedButton(initial).onPress();
    await f.tick();
    assert.equal(f.prompt, undefined);
    assert.ok(initial.revoked);
    assert.match(f.notices.at(-1), /copie enregistrée a changé/);
    assert.equal(disk.get(key), newer);

    f.archiveInSettings("Open");
    await f.tick();
    const secondView = f.pages.at(-1);
    archiveEraseDisplayedButton(secondView).onPress();
    await f.tick();
    disk.set(key, snapshot);
    f.prompt.decide(0);
    await f.tick();
    assert.ok(secondView.revoked);
    assert.equal(disk.get(key), snapshot);

    f.archiveInSettings("Open");
    await f.tick();
    const third = f.pages.at(-1);
    archiveEraseDisplayedButton(third).onPress();
    await f.tick();
    third.sections.find(section => section.type === "input").onSubmit("second");
    f.prompt.decide(0);
    await f.tick();
    assert.ok(third.revoked);
    assert.equal(disk.get(key), snapshot);
    assert.equal(archiveEraseDisplayedButton(f.pages.at(-1)), undefined);
});

test("denies archive row deletion when access, view generation, account or the physical revision changes", async t => {
    const disk = new Map(), f = fixture(undefined, disk);
    t.after(f.unload);
    await f.start();
    f.makeRecord("Texte initial");
    f.emit("create");
    await f.tick();
    f.makeRecord(undefined);
    f.emit("delete");
    await f.tick();
    f.archiveInSettings("Save");
    await f.tick();
    f.prompt.decide(0);
    await f.tick();
    const [[key, stored]] = disk;
    f.archiveInSettings("Open");
    await f.tick();
    const original = f.pages.at(-1);

    const requestErase = async page => {
        archiveEraseButtons(page)[0].onPress();
        await f.tick();
        return f.prompt;
    };
    const denied = await requestErase(original);
    f.setCacheAvailable(false);
    denied.decide(0);
    await f.tick();
    assert.equal(disk.get(key), stored);
    assert.match(f.notices.at(-1), /Impossible de vérifier/);
    f.setCacheAvailable(true);

    const replacedView = await requestErase(original);
    original.sections.find(section => section.type === "input").onSubmit("initial");
    replacedView.decide(0);
    await f.tick();
    assert.equal(disk.get(key), stored);
    assert.equal(original.revoked, true);

    const filtered = f.pages.at(-1);
    const replacedCopy = await requestErase(filtered);
    const newer = { ...stored, entries: [{ ...stored.entries[0], before: "Nouvelle copie" }] };
    disk.set(key, newer);
    replacedCopy.decide(0);
    await f.tick();
    assert.equal(disk.get(key), newer);
    assert.equal(filtered.revoked, true);
    assert.match(f.notices.at(-1), /copie enregistrée a changé/);

    f.archiveInSettings("Open");
    await f.tick();
    const oldAccount = await requestErase(f.pages.at(-1));
    f.switchTo("923456789012345678");
    oldAccount.decide(0);
    await f.tick();
    assert.equal(disk.get(key), newer);
    assert.equal(f.pages.at(-1).revoked, true);
});

test("shows witnessed edits and bulk deletes and masks recognized secret text", async t => {
    const f = fixture();
    t.after(f.unload);
    await f.start();
    f.makeRecord("Version initiale");
    f.emit("create");
    await f.tick();
    f.makeRecord("Version modifiée", edited);
    f.emit("edit", { edited_timestamp: edited });
    await f.tick();
    f.emit("edit", { edited_timestamp: edited });
    await f.tick();
    f.makeRecord("Jeton ghp_" + "Ab3C4d5E".repeat(5), later);
    f.emit("edit", { edited_timestamp: later });
    await f.tick();
    f.emit("delete");
    await f.tick();
    f.makeRecord(undefined);
    f.emit("bulk", { ids: [id, id, "923456789012345678"] });
    await f.tick();
    f.run("afficher");

    const sections = f.pages.at(-1).sections;
    assert.deepEqual(sections.filter(item => /Message (modifié|supprimé)/.test(item.title)).map(item => item.title),
        ["Message supprimé", "Message modifié", "Message modifié"]);
    assert.deepEqual(sections.filter(item => ["Avant", "Après", "Dernier texte enregistré"].includes(item.title)).map(item => item.text),
        ["[texte sensible masqué]", "Version modifiée", "[texte sensible masqué]", "Version initiale", "Version modifiée"]);
    assert.ok(!JSON.stringify(sections).includes("ghp_"));
    assert.equal(f.pages[0].revoked, true);
});

test("tracks an explicitly chosen visible message and opens and erases just its own history", async t => {
    const f = fixture();
    t.after(f.unload);
    await f.start();
    const other = "823456789012345678";
    const context = f.messageContext();
    const watch = f.actions.get("Suivre ce message dans le journal");
    const history = f.actions.get("Historique de ce message");
    const erase = f.actions.get("Effacer l’historique de ce message");
    assert.equal(watch.visible(context), true);
    assert.equal(history.visible(context), false);
    assert.equal(watch.visible({ ...context, currentUserId: other }), false);
    assert.equal(watch.visible({ ...context, message: { ...context.message, flags: 64 } }), false);
    f.makeRecord("Ancien message visible", edited);
    watch.onPress(context);
    await f.tick();
    assert.equal(f.notices.at(-1), "Ce message est suivi pendant la session du journal.");
    assert.equal(watch.visible(context), false);
    f.makeRecord("Message suivi modifié", later);
    f.emit("edit", { edited_timestamp: later });
    await f.tick();
    f.makeRecord("Autre texte", null, other);
    f.emit("create", { id: other });
    await f.tick();
    f.makeRecord(undefined, null, other);
    f.emit("delete", { id: other });
    await f.tick();

    assert.equal(history.visible(context), true);
    history.onPress(context);
    const messagePage = f.pages.at(-1);
    assert.match(JSON.stringify(messagePage.sections), /Ancien message visible/);
    assert.doesNotMatch(JSON.stringify(messagePage.sections), /Autre texte/);

    const barrier = Promise.withResolvers();
    f.barrier(barrier.promise);
    const nextEdit = "2026-12-12T12:00:00.000Z";
    f.makeRecord("Ce texte arrive après effacement", nextEdit);
    f.emit("edit", { edited_timestamp: nextEdit });
    erase.onPress(context);
    barrier.resolve();
    await f.tick();
    assert.equal(messagePage.revoked, true);
    assert.equal(history.visible(context), false);
    assert.equal(watch.visible(context), true);
    f.run("afficher");
    assert.match(JSON.stringify(f.pages.at(-1).sections), /Autre texte/);
    assert.doesNotMatch(JSON.stringify(f.pages.at(-1).sections), /effacement|Ancien message visible/);
});

test("supports local type and literal text filters in the journal command and its navigation buttons", async t => {
    const f = fixture();
    t.after(f.unload);
    await f.start();
    f.makeRecord("Ancien");
    f.emit("create");
    await f.tick();
    f.makeRecord("Réunion demain", edited);
    f.emit("edit", { edited_timestamp: edited });
    await f.tick();
    f.makeRecord(undefined);
    f.emit("delete");
    await f.tick();

    f.run("afficher", { options: { type: "edit", recherche: "RÉUNION" } });
    const first = f.pages.at(-1);
    assert.match(JSON.stringify(first.sections), /Message modifié/);
    assert.doesNotMatch(JSON.stringify(first.sections), /Message supprimé|RÉUNION/);
    const button = first.sections.flatMap(section => section.buttons ?? []).find(button => button.label === "Suppressions");
    button.onPress();
    const second = f.pages.at(-1);
    assert.match(JSON.stringify(second.sections), /Message supprimé/);
    assert.doesNotMatch(JSON.stringify(second.sections), /Message modifié/);
    button.onPress();
    assert.equal(f.pages.at(-1), second);

    f.run("afficher", { options: { type: "unknown" } });
    assert.match(f.replies.at(-1), /filtre est indisponible/);
    f.run("afficher", { options: { recherche: "a".repeat(121) } });
    assert.match(f.replies.at(-1), /filtre est indisponible/);
});

test("filters verified edits and deletes by their original author in the native history", async t => {
    const f = fixture();
    t.after(f.unload);
    await f.start();
    f.makeRecord("Avant la correction");
    f.emit("create");
    await f.tick();
    f.makeRecord("Après la correction", edited);
    f.emit("edit", { edited_timestamp: edited });
    await f.tick();
    f.makeRecord(undefined);
    f.emit("delete", { author: undefined });
    await f.tick();

    f.openInSettings();
    const first = f.pages.at(-1);
    first.sections.find(section => section.type === "input").onSubmit(`from:${author}`);
    const exact = f.pages.at(-1);
    assert.ok(first.revoked);
    assert.deepEqual(exact.sections.filter(section => /Message (modifié|supprimé)/.test(section.title)).map(section => section.title),
        ["Message supprimé", "Message modifié"]);
    assert.doesNotMatch(JSON.stringify(exact.sections), new RegExp(author));
    exact.sections.find(section => section.type === "input").onSubmit(`from:${account}`);
    assert.equal(f.pages.at(-1).sections[0].text, "Aucun message ne correspond au filtre.");
});

test("edits canonical per-account capture exclusions in the native Settings page", async t => {
    const records = new Map();
    const f = fixture({}, records);
    const other = "923456789012345678";
    const field = (page, label) => page.sections.find(section => section.type === "input" && section.label.startsWith(label));
    t.after(f.unload);
    f.editExclusionsInSettings();
    const first = f.pages.at(-1);
    assert.equal(first.title, "Exclusions du journal");
    field(first, "Auteurs").onSubmit(` ${other},  ${author}, ${other} `);
    assert.ok(first.revoked);
    assert.deepEqual([...records.values()], [author + ", " + other]);
    const second = f.pages.at(-1);
    assert.equal(field(second, "Auteurs").initial, author + ", " + other);
    for (const invalid of [author + ",broken", author + ",", "18446744073709551616", "9".repeat(881), Array(41).fill(author).join(",")]) {
        field(second, "Auteurs").onSubmit(invalid);
        assert.equal(f.pages.at(-1), second);
        assert.deepEqual([...records.values()], [author + ", " + other]);
        assert.match(f.notices.at(-1), /identifiants Discord valides/);
    }

    f.switchTo(other);
    assert.ok(second.revoked);
    field(second, "Auteurs").onSubmit("");
    assert.deepEqual([...records.values()], [author + ", " + other]);
    f.editExclusionsInSettings();
    const third = f.pages.at(-1);
    assert.equal(field(third, "Auteurs").initial, "");
    field(third, "Auteurs").onSubmit(account);
    assert.deepEqual([...records.values()], [author + ", " + other, account]);
    f.switchTo(account);
    f.editExclusionsInSettings();
    const reopened = f.pages.at(-1);
    assert.equal(field(reopened, "Auteurs").initial, author + ", " + other);
    field(reopened, "Auteurs").onSubmit("");
    assert.deepEqual([...records.values()], ["", account]);
});

test("edits the account-local inclusion list from settings, Backpack and guarded native menus", async t => {
    const records = new Map(), otherAccount = "623456789012345678";
    const f = fixture({ enabled: true }, records);
    t.after(f.unload);
    const input = page => page.sections.find(section => section.type === "input");
    const openFromBackpack = f.module.buttons.find(button => button.label === "Liste d’autorisation du journal");
    assert.ok(openFromBackpack);
    openFromBackpack.onPress();
    const first = f.pages.at(-1);
    assert.match(first.sections[0].text, /limite le suivi/);
    input(first).onSubmit(` ${author}, ${channel},  ${author} `);
    assert.ok(first.revoked);
    assert.deepEqual([...records], [[inclusionKey(), channel + ", " + author]]);
    const fresh = f.pages.at(-1);
    fresh.onClose();
    input(fresh).onSubmit("");
    assert.equal(records.get(inclusionKey()), channel + ", " + author);
    f.switchTo(otherAccount);
    assert.equal(f.editInclusionsInSettings(), true);
    assert.equal(input(f.pages.at(-1)).initial, "");
    const context = { target: "guild", id: guild, guildId: guild, currentUserId: otherAccount };
    const add = f.menuActions.get("Ajouter ce serveur aux autorisations du journal");
    const remove = f.menuActions.get("Retirer ce serveur des autorisations du journal");
    assert.equal(add.visible({ ...context, currentUserId: account }), false);
    assert.equal(add.visible(context), true);
    add.onPress(context);
    assert.equal(records.get(inclusionKey(otherAccount)), guild);
    assert.equal(records.get(inclusionKey()), channel + ", " + author);
    assert.equal(remove.visible(context), true);
    remove.onPress(context);
    assert.equal(records.get(inclusionKey(otherAccount)), "");
});

test("limits the active journal to whitelisted authors before reading the cache or showing watch actions", async t => {
    const otherAuthor = "623456789012345678", otherId = "723456789012345678";
    const records = new Map([[inclusionKey(), author]]);
    const f = fixture({}, records);
    t.after(f.unload);
    await f.start();
    assert.match(f.prompt.sheet.text, /limité aux auteurs/);
    f.makeRecord("Texte sans autorisation", null, otherId, otherAuthor);
    f.emit("create", { id: otherId, author: { id: otherAuthor } });
    await f.tick();
    assert.deepEqual(f.reads, []);
    const watch = f.actions.get("Suivre ce message dans le journal");
    const context = f.messageContext(otherId);
    context.message.author.id = otherAuthor;
    assert.equal(watch.visible(context), false);

    f.makeRecord("Texte autorisé");
    f.emit("create");
    await f.tick();
    assert.deepEqual(f.reads.map(row => row.messageId), [id]);
    f.makeRecord(undefined);
    f.emit("delete");
    await f.tick();
    f.run("afficher");
    assert.match(JSON.stringify(f.pages.at(-1)), /Texte autorisé/);
    assert.doesNotMatch(JSON.stringify(f.pages.at(-1)), /Texte sans autorisation/);
});

test("accepts allowed channel and guild IDs without overriding exclusions, bot policy or foreground checks", async t => {
    const otherAuthor = "623456789012345678", otherId = "723456789012345678", botId = "823456789012345678";
    for (const wideId of [channel, guild]) {
        const f = fixture({ ignoreUsers: author }, new Map([[inclusionKey(), wideId]]));
        t.after(f.unload);
        await f.start();
        f.emit("create");
        f.emit("create", { id: botId, author: { id: otherAuthor, bot: true } });
        f.emit("create", { id: otherId, author: { id: otherAuthor }, channel_id: otherAuthor });
        await f.tick();
        assert.deepEqual(f.reads, []);
        f.makeRecord("Texte dans le salon confirmé", null, otherId, otherAuthor);
        f.emit("create", { id: otherId, author: { id: otherAuthor } });
        await f.tick();
        assert.deepEqual(f.reads.map(row => row.messageId), [otherId]);
    }
});

test("rejects malformed authorizations and discards an in-flight read when the list is changed", async t => {
    const records = new Map([[inclusionKey(), false]]), other = "923456789012345678";
    const f = fixture({ enabled: true }, records);
    t.after(f.unload);
    f.openInSettings();
    await f.tick();
    assert.equal(f.prompt, undefined);
    assert.match(f.notices.at(-1), /liste d’autorisation/);
    f.editInclusionsInSettings();
    f.pages.at(-1).sections.find(section => section.type === "input").onSubmit(author);
    await f.start();
    const live = f.pages.at(-1);
    const barrier = Promise.withResolvers();
    f.barrier(barrier.promise);
    f.makeRecord("Capture devenue obsolète");
    f.emit("create");
    await f.tick();
    f.editInclusionsInSettings();
    f.pages.at(-1).sections.find(section => section.type === "input").onSubmit(other);
    assert.ok(live.revoked);
    barrier.resolve();
    await f.tick();
    await f.start();
    f.emit("delete");
    await f.tick();
    f.openInSettings();
    assert.match(JSON.stringify(f.pages.at(-1)), /Aucune modification ni suppression/);
});

test("native user, channel and guild menus update only their scoped exclusion list and stop current capture", async t => {
    for (const [target, selected, named, field, label] of [
        ["user", author, "userId", "ignoreUsers", "cet auteur"],
        ["channel", channel, "channelId", "ignoreChannels", "ce salon"],
        ["guild", guild, "guildId", "ignoreGuilds", "ce serveur"]
    ]) {
        const records = new Map(), otherAccount = "623456789012345678";
        const f = fixture({ inlineEdits: true }, records);
        t.after(f.unload);
        await f.start();
        const history = f.pages.at(-1);
        f.editExclusionsInSettings();
        const editor = f.pages.at(-1);
        const context = { target, id: selected, [named]: selected, currentUserId: account };
        const exclude = f.menuActions.get("Exclure " + label + " du journal");
        const include = f.menuActions.get("Retirer " + label + " des exclusions du journal");
        assert.equal(exclude.target, target);
        assert.equal(include.visible(context), false);
        assert.equal(exclude.visible(context), true);
        exclude.onPress(context);
        assert.deepEqual([...records], [[exclusionKey(field), selected]]);
        assert.equal(f.inlineActive, false);
        assert.equal(history.revoked, true);
        assert.equal(editor.revoked, true);
        assert.equal(f.notices.at(-1), "Exclusion enregistrée.");
        const original = editor.sections.find(section => section.type === "input");
        original.onSubmit(otherAccount);
        assert.deepEqual([...records], [[exclusionKey(field), selected]]);
        assert.equal(exclude.visible(context), false);
        assert.equal(include.visible(context), true);
        include.onPress(context);
        assert.deepEqual([...records], [[exclusionKey(field), ""]]);
        assert.equal(f.notices.at(-1), "Exclusion retirée.");
        f.makeRecord("Avant un nouveau consentement");
        f.emit("create");
        await f.tick();
        assert.deepEqual(f.reads, []);
        f.switchTo(otherAccount);
        assert.equal(exclude.visible({ ...context, currentUserId: otherAccount }), true);
        exclude.onPress({ ...context, currentUserId: otherAccount });
        assert.deepEqual([...records], [[exclusionKey(field), ""], [exclusionKey(field, otherAccount), selected]]);
    }
});

test("native exclusion actions reject stale or mismatched menu targets and changed local settings", () => {
    const records = new Map();
    const f = fixture({ enabled: true }, records);
    const other = "623456789012345678";
    const user = { target: "user", id: author, userId: author, currentUserId: account };
    const room = { target: "channel", id: channel, channelId: channel, currentUserId: account };
    const server = { target: "guild", id: guild, guildId: guild, currentUserId: account };
    const excludeUser = f.menuActions.get("Exclure cet auteur du journal");
    const excludeRoom = f.menuActions.get("Exclure ce salon du journal");
    const excludeServer = f.menuActions.get("Exclure ce serveur du journal");
    assert.equal(excludeUser.visible({ ...user, currentUserId: null }), false);
    assert.equal(excludeUser.visible({ ...user, userId: other }), false);
    assert.equal(excludeRoom.visible({ ...room, id: other, channelId: other }), false);
    assert.equal(excludeServer.visible({ ...server, id: other, guildId: other }), false);

    assert.equal(excludeUser.visible(user), true);
    excludeUser.onPress({ ...user, id: other, userId: other });
    excludeUser.onPress(user);
    assert.equal(records.size, 0);

    assert.equal(excludeRoom.visible(room), true);
    f.navigate(other);
    excludeRoom.onPress(room);
    assert.equal(records.size, 0);
    f.navigate(channel);
    assert.equal(excludeServer.visible(server), true);
    f.switchTo(other);
    f.switchTo(account);
    excludeServer.onPress(server);
    assert.equal(records.size, 0);

    assert.equal(excludeUser.visible(user), true);
    records.set(exclusionKey("ignoreUsers"), other);
    excludeUser.onPress(user);
    assert.deepEqual([...records.values()], [other]);
    f.unload();
    assert.equal(f.menuActions.size, 0);
});

test("a failed native exclusion write preserves current capture and oversized lists stay intact", async t => {
    const disk = new Map();
    const f = fixture({ inlineEdits: true }, disk);
    t.after(f.unload);
    const menu = f.menuActions.get("Exclure cet auteur du journal");
    const context = { target: "user", id: author, userId: author, currentUserId: account };
    await f.start();
    const history = f.pages.at(-1);
    f.failStorageWrites(true);
    assert.equal(menu.visible(context), true);
    menu.onPress(context);
    assert.equal(disk.size, 0);
    assert.equal(history.revoked, false);
    assert.equal(f.inlineActive, true);
    assert.match(f.notices.at(-1), /Impossible d’enregistrer/);
    f.makeRecord("Le suivi actif est conservé");
    f.emit("create");
    await f.tick();
    assert.equal(f.reads.length, 1);
    f.failStorageWrites(false);

    const full = Array.from({ length: 40 }, (_, index) => String(923456789012345670n + BigInt(index))).join(", ");
    disk.set(exclusionKey("ignoreUsers"), full);
    assert.equal(menu.visible(context), true);
    menu.onPress(context);
    assert.equal(disk.get(exclusionKey("ignoreUsers")), full);
    assert.equal(history.revoked, false);
    assert.match(f.notices.at(-1), /40 exclusions/);
});

test("native exclusion registration requires local storage and does not expose a DM context", () => {
    const noStorage = fixture({ enabled: true });
    assert.ok([...noStorage.menuActions.keys()].every(label => !label.includes("exclusion") && !label.startsWith("Exclure ")));
    assert.equal(noStorage.menuActions.has("Historique enregistré de ce salon"), false);
    noStorage.unload();
    const records = new Map();
    const f = fixture({ enabled: true }, records);
    const room = { target: "channel", id: channel, channelId: channel, currentUserId: account };
    const exclude = f.menuActions.get("Exclure ce salon du journal");
    assert.equal(exclude.visible(room), true);
    f.navigate(channel, null);
    exclude.onPress(room);
    assert.equal(exclude.visible(room), false);
    assert.equal(f.menuActions.get("Historique de ce salon").visible(room), false);
    assert.equal(f.menuActions.get("Historique enregistré de ce salon").visible(room), false);
    assert.equal(records.size, 0);
    f.unload();
});

test("rejects excluded or malformed channel and guild lists before journal consent without removing previous choices", async t => {
    for (const preferences of [{ ignoreChannels: channel }, { ignoreGuilds: guild }, { ignoreUsers: "invalide" }]) {
        const f = fixture({ enabled: true, ...preferences });
        t.after(f.unload);
        f.openInSettings();
        await f.tick();
        assert.equal(f.prompt, undefined);
        assert.equal(f.pages.length, 0);
        assert.match(f.notices.at(-1), /exclu|Corrige les exclusions/);
    }

    const records = new Map();
    const f = fixture({ enabled: true }, records);
    t.after(f.unload);
    f.editExclusionsInSettings();
    f.pages.at(-1).sections.find(section => section.type === "input" && section.label.startsWith("Salons")).onSubmit(channel);
    const key = records.keys().next().value;
    records.set(key, ["unexpected"]);
    f.openInSettings();
    await f.tick();
    assert.equal(f.prompt, undefined);
    assert.match(f.notices.at(-1), /Corrige les exclusions/);
    f.editExclusionsInSettings();
    const invalid = f.pages.at(-1).sections.find(section => section.type === "input" && section.label.includes("liste invalide"));
    assert.equal(invalid.initial, "");
    invalid.onSubmit("");
    assert.equal(records.get(key), "");
    f.openInSettings();
    await f.tick();
    assert.ok(f.prompt);
});

test("rechecks the category after consent and stops a live journal when its parent is excluded", async t => {
    const f = fixture({ ignoreChannels: "823456789012345678" });
    t.after(f.unload);
    f.setEnabled(true);
    f.setCategoryExcluded(true);
    f.openInSettings();
    await f.tick();
    assert.equal(f.prompt, undefined);
    assert.match(f.notices.at(-1), /catégorie/);

    f.setCategoryExcluded(false);
    f.openInSettings();
    await f.tick();
    f.setCategoryExcluded(true);
    f.prompt.decide(0);
    await f.tick();
    assert.equal(f.pages.length, 0);

    f.setCategoryExcluded(false);
    f.openInSettings();
    await f.tick();
    f.prompt.decide(0);
    await f.tick();
    const original = f.pages.at(-1);
    f.makeRecord("Avant le déplacement");
    f.emit("create");
    await f.tick();
    f.setCategoryExcluded(true);
    f.makeRecord(undefined);
    f.emit("delete");
    await f.tick();
    assert.ok(original.revoked);
    assert.match(f.notices.at(-1), /Journal arrêté/);
    const count = f.reads.length;
    f.emit("create");
    await f.tick();
    assert.equal(f.reads.length, count);
});

test("omits excluded authors before cache reads and revokes an in-flight read when exclusions change", async t => {
    const f = fixture({ ignoreUsers: author }, new Map());
    const other = "923456789012345678";
    const otherId = "623456789012345678";
    t.after(f.unload);
    await f.start();
    f.makeRecord("Texte à exclure");
    f.emit("create");
    await f.tick();
    assert.equal(f.reads.length, 0);
    assert.equal(f.actions.get("Suivre ce message dans le journal").visible(f.messageContext()), false);

    const barrier = Promise.withResolvers();
    f.barrier(barrier.promise);
    f.makeRecord("Texte en cours de vérification", null, otherId, other);
    f.emit("create", { id: otherId, author: { id: other } });
    await f.tick();
    assert.equal(f.reads.at(-1).messageId, otherId);
    const journal = f.pages.at(-1);
    f.editExclusionsInSettings();
    f.pages.at(-1).sections.find(section => section.type === "input" && section.label.startsWith("Auteurs"))
        .onSubmit(author + ", " + other);
    assert.ok(journal.revoked);
    barrier.resolve();
    await f.tick();

    await f.start();
    const previousReads = f.reads.length;
    f.emit("create", { id: otherId, author: { id: other } });
    f.emit("delete", { id: otherId });
    await f.tick();
    assert.equal(f.reads.length, previousReads);
    f.openInSettings();
    assert.match(JSON.stringify(f.pages.at(-1)), /Aucune modification ni suppression/);
    assert.doesNotMatch(JSON.stringify(f.pages.at(-1)), /Texte en cours de vérification/);
});

test("only reads explicitly imported Classic author, channel and guild exclusions", () => {
    const { readSunbirdPreferencesFromObject } = preferencesModule;
    const source = { plugins: { MessageLogger: {
        enabled: true, ignoreUsers: " " + author + ",\n " + author, ignoreChannels: channel, ignoreGuilds: guild
    } } };
    assert.deepEqual(readSunbirdPreferencesFromObject(source), { MessageLogger: { enabled: true } });
    assert.deepEqual(readSunbirdPreferencesFromObject(source, { includeLocalLoggerExclusions: true }), { MessageLogger: {
        enabled: true, ignoreUsers: author, ignoreChannels: channel, ignoreGuilds: guild
    } });
    assert.throws(() => readSunbirdPreferencesFromObject({ plugins: { MessageLogger: { ignoreUsers: "invalide" } } },
        { includeLocalLoggerExclusions: true }), /Liste d’exclusions MessageLogger invalide/);
});

test("keeps historical Rust bot exclusion and skips known bot events and watch actions before lookup", async t => {
    const f = fixture();
    t.after(f.unload);
    await f.start();
    assert.equal(f.settings.messageLoggerIgnoreBots, true);
    const bot = { id: author, bot: true };
    const watch = f.actions.get("Suivre ce message dans le journal");
    const context = f.messageContext();
    context.message.author = bot;
    assert.equal(watch.visible(context), false);
    watch.onPress(context);
    f.makeRecord("Bot ignoré", null, id, author, 1);
    f.emit("create", { author: bot });
    f.emit("edit", { author: bot, edited_timestamp: edited });
    await f.tick();
    assert.deepEqual(f.reads, []);

    // A gateway omitting the bot marker still has to pass the cache policy.
    f.emit("create");
    await f.tick();
    assert.deepEqual(f.botPolicies, ["0"]);
    f.makeRecord(undefined);
    f.emit("delete");
    await f.tick();
    assert.equal(f.reads.length, 1);
    f.openInSettings();
    assert.doesNotMatch(JSON.stringify(f.pages.at(-1)), /Bot ignoré/);
});

test("imports and exports the Classic bot preference and logs only ordinary witnessed bot versions", async t => {
    const { readSunbirdPreferencesFromObject, mergeSunbirdPreferences } = preferencesModule;
    const source = { plugins: { MessageLogger: { ignoreBots: false } } };
    const imported = readSunbirdPreferencesFromObject(source, { preserveMissing: true });
    assert.deepEqual(imported, source.plugins);
    const exported = { MessageLogger: { ignoreBots: true, logEdits: true } };
    assert.equal(mergeSunbirdPreferences(exported, imported), 1);
    assert.deepEqual(exported, { MessageLogger: { ignoreBots: false, logEdits: true } });
    assert.deepEqual(readSunbirdPreferencesFromObject({ plugins: { MessageLogger: { ignoreBots: "false" } } }), {});

    const f = fixture(imported.MessageLogger);
    t.after(f.unload);
    await f.start();
    assert.equal(f.settings.messageLoggerIgnoreBots, false);
    const bot = { id: author, bot: true };
    const watch = f.actions.get("Suivre ce message dans le journal");
    const context = f.messageContext();
    for (const fields of [{ flags: 64 }, { webhook_id: id }, { type: 7 }, { redacted: true }, { author: { ...bot, system: true } }]) {
        assert.equal(watch.visible({ ...context, message: { ...context.message, author: bot, ...fields } }), false);
    }
    context.message.author = bot;
    assert.equal(watch.visible(context), true);
    f.makeRecord("Bot après consentement", null, id, author, 1);
    watch.onPress(context);
    await f.tick();
    f.makeRecord("Bot modifié", edited, id, author, 1);
    f.emit("edit", { author: bot, edited_timestamp: edited });
    await f.tick();
    f.makeRecord(undefined);
    f.emit("delete");
    await f.tick();
    assert.deepEqual(f.botPolicies, ["1", "1", "1"]);
    f.openInSettings();
    const rendered = JSON.stringify(f.pages.at(-1));
    assert.match(rendered, /Message modifié.*Bot après consentement.*Bot modifié/);
    assert.match(rendered, /Message supprimé/);
});

test("discards conflicting author markers and clears bot history and pending reads when the policy changes", async t => {
    const f = fixture();
    t.after(f.unload);
    f.setIgnoreBots(false);
    await f.start();
    const bot = { id: author, bot: true };
    f.makeRecord("Contradiction du cache", null, id, author, 0);
    f.emit("create", { author: bot });
    await f.tick();
    f.makeRecord(undefined);
    f.emit("delete");
    await f.tick();
    assert.equal(f.reads.length, 1);
    f.makeRecord("Bot admissible", null, id, author, 1);
    f.emit("create", { author: { ...bot, bot: 1 } });
    await f.tick();
    assert.equal(f.reads.length, 1);
    f.emit("create", { author: bot });
    await f.tick();

    const pending = Promise.withResolvers();
    f.barrier(pending.promise);
    f.makeRecord("Bot en attente", edited, id, author, 1);
    f.emit("edit", { author: bot, edited_timestamp: edited });
    await f.tick();
    const original = f.pages.at(-1);
    // Also cover a programmatic setting assignment without a callback.
    f.settings.messageLoggerIgnoreBots = true;
    pending.resolve();
    await f.tick();
    assert.ok(original.revoked);
    f.barrier(undefined);
    f.setIgnoreBots(false);
    await f.start();
    f.makeRecord(undefined);
    const readsBeforeDelete = f.reads.length;
    f.emit("delete");
    await f.tick();
    assert.equal(f.reads.length, readsBeforeDelete);
    f.openInSettings();
    assert.doesNotMatch(JSON.stringify(f.pages.at(-1)), /Contradiction du cache|Bot admissible|Bot en attente/);
});

test("restores Classic capture filters while retaining a valid deletion baseline for ignored edits", async t => {
    const selected = { enabled: true, logEdits: true, logDeletes: true, ignoreSelfEdits: true };
    const imported = preferencesModule.readSunbirdPreferencesFromObject({
        plugins: { MessageLogger: { ...selected, alwaysLogDirectMessages: true, saveMessages: true } }
    }, { preserveMissing: true });
    assert.deepEqual(imported.MessageLogger, selected);
    const f = fixture(imported.MessageLogger);
    t.after(f.unload);
    f.makeRecord("Avant la session", null, id, account);
    f.emit("create", { author: { id: account } });
    assert.equal(f.reads.length, 0, "an imported enabled flag does not start capture");
    f.openInSettings();
    await f.tick();
    f.prompt.decide(0);
    await f.tick();
    f.emit("create", { author: { id: account } });
    await f.tick();
    f.makeRecord("Dernière version", edited, id, account);
    f.emit("edit", { author: { id: account }, edited_timestamp: edited });
    await f.tick();
    f.makeRecord(undefined);
    f.emit("delete");
    await f.tick();
    f.run("afficher");
    assert.match(JSON.stringify(f.pages.at(-1).sections), /Dernière version/);
    assert.doesNotMatch(JSON.stringify(f.pages.at(-1).sections), /Message modifié|Avant la session/);

    f.settings.messageLoggerIgnoreSelf = true;
    f.makeRecord("Message exclu", null, id, account);
    const before = f.reads.length;
    f.emit("create", { author: { id: account } });
    await f.tick();
    assert.equal(f.reads.length, before);
    f.settings.messageLoggerLogDeletes = false;
    f.settings.messageLoggerLogEdits = false;
    f.makeRecord("Autre texte");
    f.emit("create");
    await f.tick();
    f.makeRecord("Autre texte modifié", later);
    f.emit("edit", { edited_timestamp: later });
    await f.tick();
    f.makeRecord(undefined);
    f.emit("delete");
    await f.tick();
    f.run("afficher");
    assert.doesNotMatch(JSON.stringify(f.pages.at(-1).sections), /Autre texte/);
});

test("checks the native text channel before prompting and allows opening, searching and stopping from the settings UI", async t => {
    const f = fixture();
    t.after(f.unload);
    f.openInSettings();
    await f.tick();
    assert.equal(f.prompt, undefined);
    f.setEnabled(true);
    f.setCacheAvailable(false);
    f.openInSettings();
    await f.tick();
    assert.equal(f.prompt, undefined);
    assert.match(f.notices.at(-1), /salons textuels/);
    f.setCacheAvailable(true);
    await f.start();
    f.makeRecord("Avant réunion");
    f.emit("create");
    await f.tick();
    f.makeRecord("Après la réunion", edited);
    f.emit("edit", { edited_timestamp: edited });
    await f.tick();
    f.openInSettings();
    const input = f.pages.at(-1).sections.find(section => section.type === "input");
    input.onSubmit("Inexistant");
    assert.match(f.pages.at(-1).sections[0].text, /Aucun message ne correspond/);
    input.onSubmit("réunion");
    assert.match(f.pages.at(-1).sections[0].text, /Aucun message ne correspond/, "old input is revoked");
    f.pages.at(-1).sections.find(section => section.type === "input").onSubmit("Réunion");
    assert.equal(f.pages.at(-1).sections.some(section => section.text === "Après la réunion"), true);
    f.clearInSettings();
    assert.equal(f.pages.at(-1).revoked, true);
    assert.match(f.notices.at(-1), /effacé/);
});

test("rechecks an exact older cache row once and abandons deferred reads after a scope switch", async t => {
    const f = fixture();
    t.after(f.unload);
    await f.start();
    f.makeRecord("Initial");
    f.emit("create");
    await f.tick();
    let retries = 0;
    f.onRetry(() => { retries++; f.makeRecord("Mis à jour après le callback", edited); return Promise.resolve(); });
    f.emit("edit", { edited_timestamp: edited });
    await f.tick();
    assert.equal(retries, 1);
    f.openInSettings();
    assert.match(JSON.stringify(f.pages.at(-1).sections), /Mis à jour après le callback/);

    const paused = Promise.withResolvers();
    f.onRetry(() => { retries++; return paused.promise; });
    f.emit("delete");
    await f.tick();
    assert.equal(retries, 2);
    const readsBeforeSwitch = f.reads.length;
    f.switchTo("923456789012345678");
    f.makeRecord(undefined);
    paused.resolve();
    await f.tick();
    assert.equal(f.reads.length, readsBeforeSwitch);
    assert.equal(f.pages.at(-1).revoked, true);
});

test("drops an outdated baseline when an intervening edit cannot be verified in the cache", async t => {
    const f = fixture();
    t.after(f.unload);
    await f.start();
    f.makeRecord("Texte avant la modification");
    f.emit("create");
    await f.tick();
    f.makeRecord(undefined);
    f.emit("edit", { edited_timestamp: edited });
    await f.tick();
    f.makeRecord("Nouvelle version", later);
    f.emit("edit", { edited_timestamp: later });
    await f.tick();
    f.makeRecord(undefined);
    f.emit("delete");
    await f.tick();
    f.run("afficher");
    assert.match(f.pages.at(-1).sections[0].text, /Aucune modification/);
});

test("rejects unwitnessed edits and revokes existing history on navigation or account changes during a read", async t => {
    const f = fixture();
    t.after(f.unload);
    await f.start();
    f.makeRecord("Historique avant activation", edited);
    f.emit("edit", { edited_timestamp: edited });
    await f.tick();
    assert.deepEqual(f.reads, []);

    const pending = Promise.withResolvers();
    f.barrier(pending.promise);
    f.makeRecord("Texte du premier compte");
    f.emit("create");
    assert.equal(f.reads.length, 1);
    f.switchTo("923456789012345678");
    pending.resolve();
    await f.tick();
    assert.equal(f.pages[0].revoked, true);
    f.run("afficher");
    assert.match(f.replies.at(-1), /Démarre le journal/);
    await f.start();
    const otherPage = f.pages.at(-1);
    f.navigate("623456789012345678");
    await f.tick();
    assert.equal(otherPage.revoked, true);
    f.run("afficher");
    assert.match(f.replies.at(-1), /Démarre le journal/);
});

test("shows opted-in ghost pings only after a verified local mention and handled deletion", async t => {
    const f = fixture();
    t.after(f.unload);
    f.setDetectGhostPings(true);
    await f.start();
    assert.match(f.prompt.sheet.text, /mention directe/);
    f.makeRecord("mention", null, id, author, 0, "direct");
    f.emit("create");
    await f.tick();
    f.makeRecord(undefined);
    f.emit("delete", {}, false);
    await f.tick();
    f.run("afficher");
    assert.ok(!f.pages.at(-1).sections.some(row => row.title === "Mention directe supprimée"));
    f.emit("delete");
    await f.tick();
    f.run("afficher");
    assert.ok(f.pages.at(-1).sections.some(row => row.title === "Mention directe supprimée"));
});

test("clears a stale ghost-ping witness on an accepted partial edit during a cache read", async t => {
    const f = fixture();
    t.after(f.unload);
    f.setDetectGhostPings(true);
    await f.start();
    const gate = Promise.withResolvers();
    f.makeRecord("ancienne mention", null, id, author, 0, "direct");
    f.barrier(gate.promise);
    f.emit("create");
    f.emit("edit", { author: undefined, guild_id: undefined, edited_timestamp: undefined });
    f.barrier(undefined);
    gate.resolve();
    await f.tick();
    f.makeRecord(undefined);
    f.emit("delete");
    await f.tick();
    f.run("afficher");
    assert.ok(f.pages.at(-1).sections.some(row => row.title === "Message supprimé"));
    assert.ok(!f.pages.at(-1).sections.some(row => row.title === "Mention directe supprimée"));
});

test("uses the last verified edited witness and disables classification by default", async t => {
    for (const [enabled, afterEdit, label] of [
        [false, "direct", "Message supprimé"],
        [true, undefined, "Message supprimé"],
        [true, "direct", "Mention directe supprimée"],
        [true, "general", "Mention générale supprimée"]
    ]) {
        const f = fixture();
        t.after(f.unload);
        assert.equal(f.settings.messageLoggerDetectGhostPings, false);
        f.setDetectGhostPings(enabled);
        await f.start();
        f.makeRecord("mention initiale", null, id, author, 0, "direct");
        f.emit("create");
        await f.tick();
        f.makeRecord("édition", edited, id, author, 0, afterEdit);
        f.emit("edit", { edited_timestamp: edited });
        await f.tick();
        f.makeRecord(undefined);
        f.emit("delete");
        await f.tick();
        f.run("afficher");
        assert.ok(f.pages.at(-1).sections.some(row => row.title === label));
    }
});

test("ignores unrelated edits when retaining ghost-ping witnesses", async t => {
    const f = fixture();
    t.after(f.unload);
    f.setDetectGhostPings(true);
    await f.start();
    f.makeRecord("mention vérifiée", null, id, author, 0, "direct");
    f.emit("create");
    await f.tick();
    const reads = f.reads.length;
    for (let index = 0n; index < 220n; index++) {
        f.emit("edit", { id: String(623456789012345678n + index), author: undefined });
    }
    assert.equal(f.reads.length, reads);
    f.makeRecord(undefined);
    f.emit("delete");
    await f.tick();
    f.run("afficher");
    assert.ok(f.pages.at(-1).sections.some(row => row.title === "Mention directe supprimée"));
});

test("prunes revision tokens when old messages leave the bounded live journal", async t => {
    const f = fixture({ cacheLimit: 32 });
    t.after(f.unload);
    f.setDetectGhostPings(true);
    await f.start();
    for (let index = 0n; index < 220n; index++) {
        const messageId = String(623456789012345678n + index);
        f.makeRecord("ancien message", null, messageId, author, 0, "direct");
        f.emit("create", { id: messageId });
        await f.tick();
        f.emit("edit", { id: messageId, author: undefined });
    }
    f.makeRecord("nouvelle mention", null, id, author, 0, "general");
    f.emit("create");
    await f.tick();
    f.makeRecord(undefined);
    f.emit("delete");
    await f.tick();
    f.run("afficher");
    assert.ok(f.pages.at(-1).sections.some(row => row.title === "Mention générale supprimée"));
});

test("offers the Classic ghost-ping filter in the live journal and its approved saved copy", async t => {
    const disk = new Map(), f = fixture(undefined, disk);
    t.after(f.unload);
    f.setDetectGhostPings(true);
    await f.start();
    const direct = "623456789012345678", general = "723456789012345678";
    for (const [messageId, content, mentionKind] of [
        [id, "suppression courante", undefined],
        [direct, "discussion directe", "direct"],
        [general, "annonce de groupe", "general"]
    ]) {
        f.makeRecord(content, null, messageId, author, 0, mentionKind);
        f.emit("create", { id: messageId });
        await f.tick();
        f.makeRecord(undefined, null, messageId);
        f.emit("delete", { id: messageId });
        await f.tick();
    }
    const chooseGhosts = () => f.pages.at(-1).sections.flatMap(row => row.buttons ?? [])
        .find(action => action.label === "Mentions supprimées").onPress();
    f.run("afficher", { options: { recherche: "discussion" } });
    chooseGhosts();
    assert.match(JSON.stringify(f.pages.at(-1).sections), /Mention directe supprimée/);
    assert.doesNotMatch(JSON.stringify(f.pages.at(-1).sections), /Mention générale|suppression courante/);

    f.run("afficher", { options: { type: "ghost" } });
    assert.match(JSON.stringify(f.pages.at(-1).sections), /Mention générale supprimée/);
    assert.match(JSON.stringify(f.pages.at(-1).sections), /Mention directe supprimée/);
    assert.doesNotMatch(JSON.stringify(f.pages.at(-1).sections), /suppression courante/);

    f.archiveInSettings("Save");
    await f.tick();
    f.prompt.decide(0);
    await f.tick();
    f.archiveInSettings("Open");
    await f.tick();
    chooseGhosts();
    const archived = f.pages.at(-1);
    assert.match(JSON.stringify(archived.sections), /Mention générale supprimée/);
    assert.match(JSON.stringify(archived.sections), /Mention directe supprimée/);
    assert.doesNotMatch(JSON.stringify(archived.sections), /suppression courante/);
    archiveEraseDisplayedButton(archived).onPress();
    await f.tick();
    f.prompt.decide(0);
    await f.tick();
    assert.deepEqual([...disk.values()][0].entries.map(row => row.messageId), [id]);
});

test("restores chronological journal sorting across filtered live and saved pages", async t => {
    const disk = new Map(), f = fixture(undefined, disk);
    t.after(f.unload);
    let clock = Date.parse("2026-12-12T10:00:00.000Z");
    t.mock.method(Date, "now", () => clock);
    f.setDetectGhostPings(true);
    await f.start();
    for (const [offset, note, mentionKind] of [
        [1_000, "première discussion", "direct"],
        [2_000, "deuxième discussion", "general"],
        [2_000, "troisième discussion", "direct"],
        [3_000, "quatrième discussion", "general"],
        [4_000, "suppression courante", undefined]
    ]) {
        const messageId = String(623456789012345678n + BigInt(f.reads.length));
        clock = Date.parse("2026-12-12T10:00:00.000Z") + offset;
        f.makeRecord(note, null, messageId, author, 0, mentionKind);
        f.emit("create", { id: messageId });
        await f.tick();
        f.makeRecord(undefined, null, messageId);
        f.emit("delete", { id: messageId });
        await f.tick();
    }

    const top = () => f.pages.at(-1);
    const notes = () => top().sections.filter(row => row.title === "Dernier texte enregistré").map(row => row.text);
    const button = label => top().sections.flatMap(row => row.buttons ?? []).find(row => row.label === label);
    f.run("afficher", { options: { type: "ghost", recherche: "discussion" } });
    assert.equal(f.settings.messageLoggerSortNewest, true);
    assert.deepEqual(notes(), ["quatrième discussion", "troisième discussion", "deuxième discussion"]);
    const sort = button("Plus anciens d’abord");
    sort.onPress();
    assert.equal(f.settings.messageLoggerSortNewest, false);
    assert.deepEqual(notes(), ["première discussion", "deuxième discussion", "troisième discussion"]);
    sort.onPress();
    assert.equal(f.settings.messageLoggerSortNewest, false);
    button("Page suivante").onPress();
    assert.deepEqual(notes(), ["quatrième discussion"]);

    f.archiveInSettings("Save");
    await f.tick();
    f.prompt.decide(0);
    await f.tick();
    const [snapshot] = disk.values();
    assert.deepEqual(snapshot.entries.map(row => row.before), [
        "suppression courante", "quatrième discussion", "troisième discussion", "deuxième discussion", "première discussion"
    ]);
    f.archiveInSettings("Open");
    await f.tick();
    button("Mentions supprimées").onPress();
    assert.deepEqual(notes(), ["première discussion", "deuxième discussion", "troisième discussion"]);
    button("Plus récents d’abord").onPress();
    assert.equal(f.settings.messageLoggerSortNewest, true);
    assert.deepEqual(notes(), ["quatrième discussion", "troisième discussion", "deuxième discussion"]);
    assert.equal([...disk.values()][0], snapshot);
});

test("supports a view-local sort on hosts with a read-only settings object", async t => {
    const f = fixture();
    t.after(f.unload);
    Object.defineProperty(f.settings, "messageLoggerSortNewest", { value: true, writable: false });
    await f.start();
    for (const [index, note] of ["première version", "seconde version"].entries()) {
        const messageId = String(623456789012345678n + BigInt(index));
        f.makeRecord(note, null, messageId);
        f.emit("create", { id: messageId });
        await f.tick();
        f.makeRecord(undefined, null, messageId);
        f.emit("delete", { id: messageId });
        await f.tick();
    }
    const notes = () => f.pages.at(-1).sections.filter(row => row.title === "Dernier texte enregistré").map(row => row.text);
    const button = label => f.pages.at(-1).sections.flatMap(row => row.buttons ?? []).find(row => row.label === label);
    f.run("afficher");
    button("Plus anciens d’abord").onPress();
    assert.equal(f.settings.messageLoggerSortNewest, true);
    assert.deepEqual(notes(), ["première version", "seconde version"]);
    button("Suppressions").onPress();
    assert.deepEqual(notes(), ["première version", "seconde version"]);
    f.run("afficher");
    assert.deepEqual(notes(), ["seconde version", "première version"]);
});

test("media indexing requires local consent and uses the last witnessed version", async t => {
    for (const enabled of [false, true]) {
        const f = fixture();
        t.after(f.unload);
        assert.equal(f.settings.messageLoggerIndexMedia, false);
        f.setIndexMedia(enabled);
        await f.start();
        assert.equal(f.prompt.sheet.text.includes("nom, le type et la taille disponibles des pièces jointes"), enabled);
        f.makeRecord("Première version", null, id, author, 0, undefined, 3);
        f.emit("create");
        await f.tick();
        f.makeRecord("Version modifiée", edited, id, author, 0, undefined, 12);
        f.emit("edit", { edited_timestamp: edited });
        await f.tick();
        f.makeRecord(undefined);
        f.emit("delete");
        await f.tick();

        f.run("afficher", { options: { recherche: "has:image" } });
        assert.ok(f.pages.at(-1).sections.some(section => section.text === "Aucun message ne correspond au filtre."));
        f.run("afficher", { options: { recherche: "has:embed has:video" } });
        assert.equal(f.pages.at(-1).sections.some(section => section.title === "Message modifié"), enabled);
        assert.equal(f.pages.at(-1).sections.some(section => section.title === "Message supprimé"), enabled);
        f.run("afficher");
        assert.ok(f.pages.at(-1).sections.some(section => section.title === "Message supprimé"));
    }
});

test("a partial accepted edit revokes a pending media witness before a tracked deletion", async t => {
    const f = fixture();
    t.after(f.unload);
    f.setIndexMedia(true);
    await f.start();
    const gate = Promise.withResolvers();
    f.makeRecord("Première version", null, id, author, 0, undefined, 3, undefined, [
        { kind: "image", name: "ancienne-capture.png", size: 2_500 }
    ]);
    f.barrier(gate.promise);
    f.emit("create");
    f.emit("edit", { author: undefined, guild_id: undefined, edited_timestamp: undefined });
    f.barrier(undefined);
    gate.resolve();
    await f.tick();
    f.makeRecord(undefined);
    f.emit("delete");
    await f.tick();

    f.run("afficher", { options: { recherche: "has:attachment" } });
    assert.ok(f.pages.at(-1).sections.some(section => section.text === "Aucun message ne correspond au filtre."));
    f.run("afficher");
    assert.ok(f.pages.at(-1).sections.some(section => section.title === "Message supprimé"));
    assert.doesNotMatch(JSON.stringify(f.pages.at(-1).sections), /ancienne-capture\.png/u);
});

test("applies the native settings page size to live and saved filtered rows and revokes older actions", async t => {
    const disk = new Map(), f = fixture({ pageSize: 5 }, disk);
    t.after(f.unload);
    assert.equal(f.settings.messageLoggerPageSize, "5");
    await f.start();
    for (const [index, note] of [
        "sans adresse", "https://example.invalid/1", "https://example.invalid/2", "https://example.invalid/3",
        "https://example.invalid/4", "https://example.invalid/5", "https://example.invalid/6"
    ].entries()) {
        const messageId = String(623456789012345678n + BigInt(index));
        f.makeRecord(note, null, messageId);
        f.emit("create", { id: messageId });
        await f.tick();
        f.makeRecord(undefined, null, messageId);
        f.emit("delete", { id: messageId });
        await f.tick();
    }
    const latest = () => f.pages.at(-1);
    const notes = () => latest().sections.filter(row => row.title === "Dernier texte enregistré").map(row => row.text);
    const setLinkFilter = () => latest().sections.find(row => row.type === "input").onSubmit("has:link");
    const more = () => latest().sections.flatMap(row => row.buttons ?? []).find(button => button.label === "Page suivante").onPress();
    f.run("afficher", { options: { recherche: "has:link" } });
    assert.equal(notes().length, 5);
    assert.ok(notes().every(note => note.startsWith("https://")));
    more();
    assert.deepEqual(notes(), ["https://example.invalid/1"]);

    f.archiveInSettings("Save");
    await f.tick();
    f.prompt.decide(0);
    await f.tick();
    f.archiveInSettings("Open");
    await f.tick();
    setLinkFilter();
    assert.equal(notes().length, 5);
    const stale = latest();
    const previousPrompt = f.prompt;
    f.setPageSize("10");
    assert.equal(stale.revoked, true);
    archiveEraseDisplayedButton(stale).onPress();
    assert.equal(f.prompt, previousPrompt);
    f.archiveInSettings("Open");
    await f.tick();
    setLinkFilter();
    assert.equal(notes().length, 6);
    archiveEraseDisplayedButton(latest()).onPress();
    await f.tick();
    f.prompt.decide(0);
    await f.tick();
    assert.deepEqual([...disk.values()][0].entries.map(row => row.before), ["sans adresse"]);
});

test("invalid imported and native page sizes fall back to the existing bound", async t => {
    const f = fixture({ pageSize: 100 });
    t.after(f.unload);
    assert.equal(f.settings.messageLoggerPageSize, "3");
    await f.start();
    f.setPageSize("05");
    for (let index = 0n; index < 4n; index++) {
        const messageId = String(623456789012345678n + index);
        f.makeRecord("message", null, messageId);
        f.emit("create", { id: messageId });
        await f.tick();
        f.makeRecord(undefined, null, messageId);
        f.emit("delete", { id: messageId });
        await f.tick();
    }
    f.run("afficher");
    assert.equal(f.pages.at(-1).sections[0].text, "Page 1 sur 2");
});

test("the native channel menu opens the exact live or saved history without starting a session", async t => {
    const { disk, key, snapshot } = prefillArchive([{ kind: "delete", messageId: id, before: "Archive du salon actif" }]);
    const f = fixture(undefined, disk);
    t.after(f.unload);
    const liveMenu = f.menuActions.get("Historique de ce salon");
    const savedMenu = f.menuActions.get("Historique enregistré de ce salon");
    const context = { target: "channel", id: channel, channelId: channel, currentUserId: account };
    const other = "923456789012345678";
    assert.equal(liveMenu.target, "channel");
    assert.equal(savedMenu.target, "channel");
    assert.equal(savedMenu.visible(context), false);
    f.setEnabled(true);
    assert.equal(liveMenu.visible(context), false);
    assert.equal(savedMenu.visible({ ...context, currentUserId: null }), false);
    assert.equal(savedMenu.visible({ ...context, currentUserId: other }), false);
    assert.equal(savedMenu.visible({ ...context, channelId: other }), false);
    assert.equal(savedMenu.visible({ ...context, id: other, channelId: other }), false);
    assert.equal(savedMenu.visible({ ...context, target: "user" }), false);
    savedMenu.onPress(context);
    await f.tick();
    assert.equal(f.pages.length, 0);

    assert.equal(savedMenu.visible(context), true);
    savedMenu.onPress(context);
    await f.tick();
    assert.equal(f.pages.at(-1).title, "Historique enregistré de ce salon");
    assert.match(JSON.stringify(f.pages.at(-1).sections), /Archive du salon actif/);
    assert.equal(f.prompt, undefined);
    f.makeRecord("Texte hors session");
    f.emit("create");
    await f.tick();
    assert.deepEqual(f.reads, []);
    assert.equal(disk.get(key), snapshot);

    await f.start();
    f.makeRecord("Historique valide de la session");
    f.emit("create");
    await f.tick();
    f.makeRecord(undefined);
    f.emit("delete");
    await f.tick();
    const page = f.pages.at(-1);
    const prompt = f.prompt;
    const reads = f.reads.length;
    assert.equal(liveMenu.visible(context), true);
    liveMenu.onPress(context);
    await f.tick();
    assert.equal(page.revoked, true);
    assert.equal(f.pages.at(-1).title, "Historique des messages");
    assert.match(JSON.stringify(f.pages.at(-1).sections), /Historique valide de la session/);
    assert.doesNotMatch(JSON.stringify(f.pages.at(-1).sections), /Archive du salon actif|Texte hors session/);
    assert.equal(f.prompt, prompt);
    assert.equal(f.reads.length, reads);
    assert.equal(disk.get(key), snapshot);
});

test("stale live and saved channel actions cannot reopen history after verification", async t => {
    const context = { target: "channel", id: channel, channelId: channel, currentUserId: account };
    const other = "923456789012345678";
    for (const [label, invalidated] of [
        ["Historique de ce salon", "category"],
        ["Historique de ce salon", "account"],
        ["Historique enregistré de ce salon", "channel"],
        ["Historique enregistré de ce salon", "cache"],
        ["Historique enregistré de ce salon", "view"]
    ]) {
        const { disk, key, snapshot } = prefillArchive([{ kind: "delete", messageId: id, before: "Copie inactive" }]);
        const f = fixture({ ignoreChannels: other }, disk);
        t.after(f.unload);
        await f.start();
        const action = f.menuActions.get(label);
        assert.equal(action.visible(context), true);
        const gate = Promise.withResolvers();
        f.scopeBarrier(gate.promise);
        action.onPress(context);
        if (invalidated === "category") f.setCategoryExcluded(true);
        if (invalidated === "account") f.switchTo(other);
        if (invalidated === "channel") f.navigate(other);
        if (invalidated === "cache") f.setCacheAvailable(false);
        if (invalidated === "view") f.pages.at(-1).onClose();
        await f.tick();
        const pages = f.pages.length;
        gate.resolve();
        await f.tick();
        assert.equal(f.pages.length, pages, invalidated);
        assert.equal(disk.get(key), snapshot, invalidated);
        assert.deepEqual(f.reads, [], invalidated);
    }
});

test("opens only the selected in-room author's verified live history from the native user menu", async t => {
    const f = fixture();
    t.after(f.unload);
    await f.start();
    const another = "623456789012345678";
    for (const [messageId, authorId, text] of [[id, author, "Historique ciblé"], ["723456789012345678", another, "Autre historique"]]) {
        f.makeRecord(text, null, messageId, authorId);
        f.emit("create", { id: messageId, author: { id: authorId } });
        await f.tick();
        f.makeRecord(undefined, null, messageId);
        f.emit("delete", { id: messageId });
        await f.tick();
    }
    const action = f.userActions.get("Historique de cet auteur dans ce salon");
    const context = { target: "user", id: author, userId: author, currentUserId: account };
    const previous = f.pages.length;
    assert.equal(action.visible({ ...context, currentUserId: null }), false);
    assert.equal(action.visible({ ...context, userId: another }), false);
    assert.equal(action.visible({ ...context, id: account, userId: account }), false);
    assert.equal(action.visible(context), true);
    action.onPress({ ...context, id: another, userId: another });
    action.onPress(context);
    await f.tick();
    assert.equal(f.pages.length, previous);

    assert.equal(action.visible(context), true);
    action.onPress(context);
    await f.tick();
    const shown = f.pages.at(-1);
    assert.equal(f.pages.length, previous + 1);
    assert.match(JSON.stringify(shown.sections), /Historique ciblé/);
    assert.doesNotMatch(JSON.stringify(shown.sections), /Autre historique/);
    assert.equal(f.userActions.size, 1);
    f.unload();
    assert.equal(f.userActions.size, 0);
});

test("rechecks the user's click against captured account, channel access and generation", async t => {
    const f = fixture();
    t.after(f.unload);
    await f.start();
    f.makeRecord("Témoin unique");
    f.emit("create");
    await f.tick();
    f.makeRecord(undefined);
    f.emit("delete");
    await f.tick();
    const action = f.userActions.get("Historique de cet auteur dans ce salon");
    const context = { target: "user", id: author, userId: author, currentUserId: account };
    const before = f.pages.length;
    assert.equal(action.visible(context), true);
    f.setCacheAvailable(false);
    action.onPress(context);
    await f.tick();
    assert.equal(f.pages.length, before);

    f.setCacheAvailable(true);
    assert.equal(action.visible(context), true);
    const gate = Promise.withResolvers();
    f.scopeBarrier(gate.promise);
    action.onPress(context);
    f.switchTo("923456789012345678");
    f.scopeBarrier(undefined);
    gate.resolve();
    await f.tick();
    assert.equal(f.pages.length, before);
    assert.equal(action.visible(context), false);
});

test("restricts the user menu in a saved view to the exact previously opened snapshot", async t => {
    const disk = new Map(), f = fixture(undefined, disk);
    t.after(f.unload);
    await f.start();
    const otherAuthor = "623456789012345678", otherMessage = "723456789012345678";
    for (const [messageId, authorId, text] of [[id, author, "Message filtré"], [otherMessage, otherAuthor, "Message voisin"]]) {
        f.makeRecord(text, null, messageId, authorId);
        f.emit("create", { id: messageId, author: { id: authorId } });
        await f.tick();
        f.makeRecord(undefined, null, messageId);
        f.emit("delete", { id: messageId });
        await f.tick();
    }
    f.archiveInSettings("Save");
    await f.tick();
    f.prompt.decide(0);
    await f.tick();
    f.run("effacer");
    f.archiveInSettings("Open");
    await f.tick();

    const action = f.userActions.get("Historique de cet auteur dans ce salon");
    const context = { target: "user", id: author, userId: author, currentUserId: account };
    const [[key, stored]] = disk;
    const before = f.pages.length;
    assert.equal(action.visible(context), true);
    disk.set(key, { ...stored, entries: stored.entries.map(row => ({ ...row, before: "copie modifiée" })) });
    action.onPress(context);
    await f.tick();
    assert.equal(f.pages.length, before);

    disk.set(key, stored);
    assert.equal(action.visible(context), true);
    action.onPress(context);
    await f.tick();
    const page = f.pages.at(-1);
    assert.equal(page.title, "Historique enregistré de ce salon");
    assert.match(JSON.stringify(page.sections), /Message filtré/);
    assert.doesNotMatch(JSON.stringify(page.sections), /Message voisin/);
    f.navigate("923456789012345678");
    await f.tick();
    assert.equal(page.revoked, true);
    assert.equal(action.visible(context), false);
});

test("clears every version of only the displayed live messages and preserves the approved saved copy", async t => {
    const disk = new Map(), f = fixture(undefined, disk);
    t.after(f.unload);
    await f.start();
    const ids = Array.from({ length: 6 }, (_, index) => String(623456789012345678n + BigInt(index)));
    for (const [index, messageId] of ids.entries()) {
        const note = index === 3 ? "hors filtre" : `choisi ${index}`;
        f.makeRecord(note, null, messageId);
        f.emit("create", { id: messageId });
        await f.tick();
        if (index === 5) {
            f.makeRecord(note + " édité", edited, messageId);
            f.emit("edit", { id: messageId, edited_timestamp: edited });
            await f.tick();
        }
        f.makeRecord(undefined, null, messageId);
        f.emit("delete", { id: messageId });
        await f.tick();
    }
    f.archiveInSettings("Save");
    await f.tick();
    f.prompt.decide(0);
    await f.tick();
    const copy = [...disk.values()][0];
    const latest = () => f.pages.at(-1);
    f.run("afficher", { options: { recherche: "choisi" } });
    assert.equal(liveEraseButtons(latest()).length, 2);
    assert.ok(liveEraseDisplayed(latest()).danger);
    liveEraseDisplayed(latest()).onPress();
    await f.tick();
    assert.match(f.prompt.sheet.text, /ces 2 messages affichés/);
    f.prompt.decide(0);
    await f.tick();
    const afterBatch = JSON.stringify(latest().sections);
    assert.doesNotMatch(afterBatch, /choisi [45]|hors filtre/);
    assert.match(afterBatch, /choisi [012]/);
    assert.equal([...disk.values()][0], copy);

    liveEraseButtons(latest())[0].onPress();
    await f.tick();
    assert.match(f.prompt.sheet.text, /de ce message/);
    f.prompt.decide(0);
    await f.tick();
    f.run("afficher");
    assert.match(JSON.stringify(latest().sections), /hors filtre/);
    assert.doesNotMatch(JSON.stringify(latest().sections), /choisi [245]/);
    assert.equal([...disk.values()][0], copy);
    assert.equal(f.settings.messageLoggerEnabled, true);
});

test("clearing a displayed message revokes its pending or active read and preserves unrelated reads", async t => {
    const f = fixture();
    t.after(f.unload);
    await f.start();
    const another = "623456789012345678";
    for (const [messageId, text] of [[id, "ceci"], [another, "autre"]]) {
        f.makeRecord(text, null, messageId);
        f.emit("create", { id: messageId });
        await f.tick();
        f.makeRecord(text + " modifié", edited, messageId);
        f.emit("edit", { id: messageId, edited_timestamp: edited });
        await f.tick();
    }
    const erase = async query => {
        f.run("afficher", { options: { recherche: query } });
        liveEraseButtons(f.pages.at(-1))[0].onPress();
        await f.tick();
        f.prompt.decide(0);
        await f.tick();
    };
    const first = Promise.withResolvers();
    f.barrier(first.promise);
    f.makeRecord("autre nouveau texte", later, another);
    f.emit("edit", { id: another, edited_timestamp: later });
    f.makeRecord("ceci nouveau texte", later, id);
    f.emit("edit", { id, edited_timestamp: later });
    await erase("ceci");
    f.barrier(undefined);
    first.resolve();
    await f.tick();
    f.run("afficher");
    assert.match(JSON.stringify(f.pages.at(-1).sections), /autre nouveau texte/);
    assert.doesNotMatch(JSON.stringify(f.pages.at(-1).sections), /ceci/);
    assert.equal(f.reads.filter(row => row.messageId === id).length, 2);

    const second = Promise.withResolvers();
    f.barrier(second.promise);
    const final = "2026-12-12T12:00:00.000Z";
    f.makeRecord("autre texte retenu", final, another);
    f.emit("edit", { id: another, edited_timestamp: final });
    await erase("autre");
    f.barrier(undefined);
    second.resolve();
    await f.tick();
    f.run("afficher");
    assert.match(JSON.stringify(f.pages.at(-1).sections), /Aucune modification ni suppression enregistrée/);
});

test("dismissal and a lost cache scope invalidate the live erase confirmation", async t => {
    for (const mode of ["close", "cache", "cancel"]) {
        const f = fixture();
        t.after(f.unload);
        await f.start();
        f.makeRecord("Historique à conserver");
        f.emit("create");
        await f.tick();
        f.makeRecord(undefined);
        f.emit("delete");
        await f.tick();
        f.run("afficher");
        const page = f.pages.at(-1);
        liveEraseButtons(page)[0].onPress();
        await f.tick();
        if (mode === "close") page.onClose();
        if (mode === "cache") f.setCacheAvailable(false);
        f.prompt.decide(mode === "cancel" ? 1 : 0);
        await f.tick();
        f.run("afficher");
        assert.match(JSON.stringify(f.pages.at(-1).sections), /Historique à conserver/);
    }
});

test("uses the chosen retention in consent and revokes an expired copy at its original deadline", async t => {
    const disk = new Map(), f = fixture(undefined, disk);
    t.after(f.unload);
    let clock = Date.parse("2026-12-12T10:00:00.000Z");
    t.mock.method(Date, "now", () => clock);
    assert.equal(f.settings.messageLoggerArchiveRetention, "86400000");
    f.setArchiveRetention("3600000");
    await f.start();
    f.makeRecord("Témoin");
    f.emit("create");
    await f.tick();
    f.makeRecord(undefined);
    f.emit("delete");
    await f.tick();

    f.archiveInSettings("Save");
    await f.tick();
    assert.match(f.prompt.sheet.text, /pendant 1 heure puis/);
    f.prompt.decide(0);
    await f.tick();
    const [snapshot] = disk.values();
    assert.equal(snapshot.savedAt, clock);
    assert.equal(snapshot.expiresAt, clock + 3_600_000);
    f.archiveInSettings("Open");
    await f.tick();
    const shown = f.pages.at(-1);
    assert.equal(shown.title, "Historique enregistré de ce salon");
    f.setArchiveRetention("21600000");
    assert.equal(shown.revoked, false);
    assert.equal([...disk.values()][0], snapshot);
    clock = snapshot.expiresAt;
    f.navigate(channel);
    await f.tick();
    assert.equal(shown.revoked, true);
    assert.equal(disk.size, 0);
});

test("cancels a save when its approved retention changes, including change-and-restore", async t => {
    const disk = new Map(), f = fixture(undefined, disk);
    t.after(f.unload);
    f.setArchiveRetention("3600000");
    await f.start();
    f.makeRecord("Témoin");
    f.emit("create");
    await f.tick();
    f.makeRecord(undefined);
    f.emit("delete");
    await f.tick();
    f.archiveInSettings("Save");
    await f.tick();
    assert.match(f.prompt.sheet.text, /pendant 1 heure puis/);
    const pending = f.prompt;
    f.setArchiveRetention("21600000");
    f.setArchiveRetention("3600000");
    pending.decide(0);
    await f.tick();
    assert.equal(disk.size, 0);

    f.setArchiveRetention("7200000");
    f.archiveInSettings("Save");
    await f.tick();
    assert.equal(f.prompt, pending);
    assert.equal(disk.size, 0);

    f.setArchiveRetention("21600000");
    f.archiveInSettings("Save");
    await f.tick();
    assert.match(f.prompt.sheet.text, /pendant 6 heures puis/);
    f.prompt.decide(0);
    await f.tick();
    const [sixHours] = disk.values();
    assert.equal(sixHours.expiresAt - sixHours.savedAt, 21_600_000);
});

test("webhook capture additionally requires the native setting, exact bot policy and fresh consent", async t => {
    const f = fixture();
    t.after(f.unload);
    const webhookId = "623456789012345678";
    const payload = { webhook_id: webhookId, author: { id: webhookId, bot: true } };
    assert.equal(f.settings.messageLoggerIgnoreWebhooks, true);
    f.setIgnoreBots(false);
    await f.start();
    assert.doesNotMatch(f.prompt.sheet.text, /messages de webhooks/);
    f.makeRecord("Webhook", null, id, webhookId, 1, undefined, undefined, webhookId);
    f.emit("create", payload);
    assert.equal(f.reads.length, 0);
    f.setIgnoreWebhooks(false);
    f.emit("create", payload);
    assert.equal(f.reads.length, 0);

    f.setIgnoreBots(true);
    await f.start();
    assert.match(f.prompt.sheet.text, /messages de webhooks visibles/);
    f.emit("create", payload);
    assert.equal(f.reads.length, 0);
    f.setIgnoreBots(false);
    await f.start();
    f.emit("create", payload);
    await f.tick();
    assert.deepEqual(f.webhookPolicies, [{ id: webhookId, authorId: webhookId }]);
});

test("uses a stable webhook origin for witnessed edits and deletions without storing any webhook identity or admin route", async t => {
    const disk = new Map(), f = fixture({ ignoreWebhooks: false, ignoreBots: false }, disk);
    t.after(f.unload);
    const webhookId = "623456789012345678";
    const payload = { webhook_id: webhookId, author: { id: webhookId, bot: true } };
    const withWebhook = (content, stamp = null) => f.makeRecord(content, stamp, id, webhookId, 1, undefined, undefined, webhookId);
    await f.start();
    withWebhook("Webhook avant");
    f.emit("create", payload);
    await f.tick();
    const adminId = "723456789012345678";
    const admin = "https://discord.com/api/v10/webhooks/" + adminId + "/fixture-admin-token";
    withWebhook(admin, edited);
    f.emit("edit", { ...payload, edited_timestamp: edited });
    await f.tick();
    withWebhook("Webhook après", later);
    f.emit("edit", { ...payload, edited_timestamp: later });
    await f.tick();
    withWebhook(undefined);
    f.emit("delete", { author: undefined });
    await f.tick();

    f.archiveInSettings("Save");
    await f.tick();
    f.prompt.decide(0);
    await f.tick();
    const [snapshot] = disk.values();
    assert.deepEqual(snapshot.entries.map(row => [row.kind, row.before, row.after]), [
        ["delete", "Webhook après", undefined],
        ["edit", "[texte sensible masqué]", "Webhook après"],
        ["edit", "Webhook avant", "[texte sensible masqué]"]
    ]);
    assert.ok(snapshot.entries.every(row => !Object.hasOwn(row, "authorId")));
    assert.doesNotMatch(JSON.stringify(snapshot), new RegExp(webhookId + "|" + adminId + "|fixture-admin-token|https://discord.com"));
    assert.deepEqual(f.webhookPolicies, Array(4).fill({ id: webhookId, authorId: webhookId }));
});

test("drops an accepted partial or divergent webhook origin including a create read still in flight", async t => {
    const webhookId = "623456789012345678";
    const alternate = "723456789012345678";
    const payload = { webhook_id: webhookId, author: { id: author } };
    for (const [mode, changed] of [
        ["pending", { webhook_id: undefined, author: undefined, guild_id: undefined }],
        ["established", { webhook_id: alternate }],
        ["established", { author: { id: alternate } }],
        ["established", { edited_timestamp: undefined }],
        ["cache only", {}]
    ]) {
        const f = fixture({ ignoreWebhooks: false });
        t.after(f.unload);
        await f.start();
        f.makeRecord("Ancienne version", null, id, author, 0, undefined, undefined, webhookId);
        const gate = mode === "pending" && Promise.withResolvers();
        if (gate) f.barrier(gate.promise);
        f.emit("create", payload);
        if (!gate) await f.tick();
        if (mode === "cache only") f.makeRecord("Cache divergent", edited, id, author, 0, undefined, undefined, alternate);
        f.emit("edit", { ...payload, edited_timestamp: edited, ...changed });
        if (gate) {
            f.barrier(undefined);
            gate.resolve();
        }
        await f.tick();
        f.makeRecord(undefined);
        f.emit("delete");
        await f.tick();
        f.run("afficher");
        assert.ok(f.pages.at(-1).sections.some(section => section.text === "Aucune modification ni suppression enregistrée."));
    }
});

test("watches an explicitly selected webhook only when its cache origin matches the native message menu", async t => {
    const f = fixture({ ignoreWebhooks: false });
    t.after(f.unload);
    await f.start();
    const webhookId = "623456789012345678";
    const context = f.messageContext();
    context.message.webhook_id = webhookId;
    const watch = f.actions.get("Suivre ce message dans le journal");
    f.makeRecord("Témoin d’un autre webhook", null, id, author, 0, undefined, undefined, "723456789012345678");
    assert.equal(watch.visible(context), true);
    watch.onPress(context);
    await f.tick();
    assert.equal(watch.visible(context), true);
    f.makeRecord("Témoin exact", null, id, author, 0, undefined, undefined, webhookId);
    watch.onPress(context);
    await f.tick();
    assert.equal(watch.visible(context), false);
    f.makeRecord(undefined);
    f.emit("delete");
    await f.tick();
    f.run("afficher");
    assert.match(JSON.stringify(f.pages.at(-1).sections), /Témoin exact/);
    assert.doesNotMatch(JSON.stringify(f.pages.at(-1).sections), /Témoin d’un autre webhook/);
});

test("bounds witnessed live baselines at the approved native cache limit", async t => {
    const f = fixture({ cacheLimit: 32 });
    t.after(f.unload);
    assert.equal(f.settings.messageLoggerCacheLimit, "32");
    await f.start();
    assert.match(f.prompt.sheet.text, /32 messages au maximum/);
    const ids = Array.from({ length: 34 }, (_, index) => String(623456789012345678n + BigInt(index)));
    for (const [index, messageId] of ids.entries()) {
        f.makeRecord(`Témoin ${index}`, null, messageId);
        f.emit("create", { id: messageId });
        await f.tick();
        if (index === 5) {
            f.makeRecord("Témoin révisé", edited, ids[0]);
            f.emit("edit", { id: ids[0], edited_timestamp: edited });
            await f.tick();
        }
    }

    const checkpoints = [ids[1], ids[2], ids[0], ids.at(-1)];
    for (const messageId of checkpoints) f.makeRecord(undefined, null, messageId);
    const before = f.reads.length;
    f.emit("bulk", { ids: checkpoints });
    await f.tick();
    assert.deepEqual(f.reads.slice(before).map(row => row.messageId), [ids[0], ids.at(-1)]);
    f.run("afficher", { options: { type: "delete" } });
    const text = JSON.stringify(f.pages.at(-1).sections);
    assert.match(text, /Témoin révisé/);
    assert.match(text, /Témoin 33/);
});

test("requires renewed consent after changing the native cache limit and keeps approved archives", async t => {
    const disk = new Map(), f = fixture({ cacheLimit: 1_000 }, disk);
    t.after(f.unload);
    assert.equal(f.settings.messageLoggerCacheLimit, "128");
    await f.start();
    f.makeRecord("Historique avant réglage");
    f.emit("create");
    await f.tick();
    f.makeRecord(undefined);
    f.emit("delete");
    await f.tick();
    f.archiveInSettings("Save");
    await f.tick();
    f.prompt.decide(0);
    await f.tick();
    const [archive] = disk.values();
    assert.equal(archive.entries[0].before, "Historique avant réglage");

    f.setCacheLimit("32");
    assert.equal(f.pages.at(-1).revoked, true);
    f.openInSettings();
    await f.tick();
    const pending = f.prompt;
    f.setCacheLimit("64");
    f.setCacheLimit("32");
    pending.decide(0);
    await f.tick();
    const before = f.reads.length;
    f.makeRecord("Sans accord");
    f.emit("create");
    assert.equal(f.reads.length, before);
    assert.equal([...disk.values()][0], archive);

    f.setCacheLimit("032");
    f.openInSettings();
    await f.tick();
    assert.equal(f.prompt, pending);
    f.setCacheLimit("64");
    f.openInSettings();
    await f.tick();
    assert.match(f.prompt.sheet.text, /64 messages au maximum/);
    f.prompt.decide(0);
    await f.tick();
    f.emit("create");
    await f.tick();
    assert.equal(f.reads.length, before + 1);
    assert.equal([...disk.values()][0], archive);
});

test("keeps owned scope and verified absence through negative filtering of live and saved history", async t => {
    const disk = new Map(), f = fixture(undefined, disk);
    t.after(f.unload);
    f.setIndexMedia(true);
    await f.start();
    const another = "623456789012345678", sibling = "723456789012345678";
    for (const [messageId, from, note, media] of [
        [id, author, "Sans média attesté", 0],
        [another, author, "Contenu non indexé", undefined],
        [sibling, another, "Média inclus", 3]
    ]) {
        f.makeRecord(note, null, messageId, from, 0, undefined, media);
        f.emit("create", { id: messageId, author: { id: from } });
        await f.tick();
        f.makeRecord(undefined, null, messageId);
        f.emit("delete", { id: messageId });
        await f.tick();
    }
    const query = `!has:image in:${channel} guild:${guild}`;
    f.run("afficher", { options: { recherche: query } });
    assert.match(JSON.stringify(f.pages.at(-1).sections), /Sans média attesté/);
    assert.doesNotMatch(JSON.stringify(f.pages.at(-1).sections), /Contenu non indexé|Média inclus/);
    f.run("afficher", { options: { recherche: `!from:${author} in:${channel}` } });
    assert.match(JSON.stringify(f.pages.at(-1).sections), /Média inclus/);
    assert.doesNotMatch(JSON.stringify(f.pages.at(-1).sections), /Sans média attesté|Contenu non indexé/);
    f.archiveInSettings("Save");
    await f.tick();
    f.prompt.decide(0);
    await f.tick();
    assert.equal([...disk.values()][0].entries.find(row => row.messageId === id).media, 0);

    f.archiveInSettings("Open");
    await f.tick();
    const page = f.pages.at(-1);
    const search = page.sections.find(row => row.type === "input");
    search.onSubmit(query);
    assert.match(JSON.stringify(f.pages.at(-1).sections), /Sans média attesté/);
    assert.doesNotMatch(JSON.stringify(f.pages.at(-1).sections), /Contenu non indexé|Média inclus/);
    f.pages.at(-1).sections.find(row => row.type === "input").onSubmit(`!server:${guild}`);
    assert.ok(f.pages.at(-1).sections.some(section => section.text === "Aucun message ne correspond au filtre."));
});

test("the native settings journal searches verified author names in live and saved server history without slash commands", async t => {
    const disk = new Map();
    const f = fixture(undefined, disk, true, undefined, true, undefined, undefined, false);
    t.after(f.unload);
    f.setTimelinePermission("66560");
    const otherAuthor = "623456789012345678";
    const unknownAuthor = "723456789012345678";
    const maskedAuthor = "823456789012345678";
    f.authorNames.set(author, { username: "flocon", displayName: "Élodie", displayNameType: "text" });
    f.authorNames.set(otherAuthor, { username: "atelier", displayNameType: "null" });
    f.authorNames.set(maskedAuthor, { username: "élodie", displayNameType: "null" });
    await f.start();
    for (const [from, note] of [
        [author, "Texte biscuits"],
        [otherAuthor, "Texte souvenirs"],
        [unknownAuthor, "Texte nocturne"],
        [maskedAuthor, "Jeton ghp_" + "Ab3C4d5E".repeat(5)]
    ]) {
        f.makeRecord(note, null, from, from);
        f.emit("create", { id: from, author: { id: from } });
        await f.tick();
        f.makeRecord(undefined, null, from);
        f.emit("delete", { id: from });
        await f.tick();
    }

    f.openInSettings();
    const latest = () => f.pages.at(-1);
    const search = async value => {
        latest().sections.find(row => row.type === "input").onSubmit(value);
        await f.tick();
        return JSON.stringify(latest().sections);
    };
    assert.deepEqual(f.authorLookups, []);
    assert.match(await search(`from:${author}`), /Texte biscuits/u);
    assert.deepEqual(f.authorLookups, []);
    const live = await search("user:E\u0301LO");
    assert.match(live, /Texte biscuits/u);
    assert.doesNotMatch(live, /Texte souvenirs|Texte nocturne|texte sensible masqué/u);
    assert.deepEqual(new Set(f.authorLookups[0]), new Set([author, otherAuthor, unknownAuthor]));
    const negative = await search("!from:élo");
    assert.match(negative, /Texte souvenirs/u);
    assert.doesNotMatch(negative, /Texte biscuits|Texte nocturne|texte sensible masqué/u);

    f.archiveInSettings("Save");
    await f.tick();
    f.prompt.decide(0);
    await f.tick();
    f.archiveInSettings("Open");
    await f.tick();
    assert.match(await search("from:flocon"), /Texte biscuits/u);
    assert.doesNotMatch(JSON.stringify([...disk.values()]), /flocon|Élodie|atelier/u);
});

test("revoked author evidence cancels the named journal export before the file picker", async t => {
    const offered = [];
    const f = fixture(undefined, undefined, true, file => { offered.push(file); return Promise.resolve("saved"); });
    t.after(f.unload);
    f.setTimelinePermission("66560");
    f.authorNames.set(author, { username: "flocon", displayNameType: "null" });
    await f.start();
    f.makeRecord("Texte à relire");
    f.emit("create");
    await f.tick();
    f.makeRecord(undefined);
    f.emit("delete");
    await f.tick();

    f.openInSettings();
    f.pages.at(-1).sections.find(row => row.type === "input").onSubmit("from:flocon");
    await f.tick();
    const filtered = f.pages.at(-1);
    liveExportButton(filtered).onPress();
    await f.tick();
    assert.equal(f.prompt.sheet.title, "Exporter le filtre en texte");
    f.authorNames.set(author, { username: "aurore", displayNameType: "null" });
    f.prompt.decide(0);
    await f.tick();
    assert.deepEqual(offered, []);
    assert.match(f.notices.at(-1), /filtre affiché ou l’accès au salon a changé/u);

    for (let second = 0; second < 5; second++) {
        f.pulse();
        await f.tick();
    }
    assert.equal(filtered.revoked, true);
});

test("the native live and per-channel saved journals search verified channel and server names", async t => {
    const disk = new Map();
    const f = fixture(undefined, disk, true, undefined, true, undefined, undefined, false);
    t.after(f.unload);
    f.setLocationNames({ channelName: "Échanges", guildName: "Labo" });
    await f.start();
    f.makeRecord("Texte issu du cache");
    f.emit("create");
    await f.tick();
    f.makeRecord(undefined);
    f.emit("delete");
    await f.tick();

    f.openInSettings();
    const search = async value => {
        f.pages.at(-1).sections.find(row => row.type === "input").onSubmit(value);
        await f.tick();
        return JSON.stringify(f.pages.at(-1).sections);
    };
    assert.match(await search(`in:${channel} guild:${guild}`), /Texte issu du cache/u);
    assert.doesNotMatch(await search("!in:absent"), /Texte issu du cache/u);
    assert.equal(f.notices.length, 0);
    f.setTimelinePermission("66560");
    assert.match(await search("in:E\u0301CH guild:LAB"), /Texte issu du cache/u);
    assert.match(await search("!channel:archive server:labo"), /Texte issu du cache/u);
    assert.doesNotMatch(await search("channel:échanges !server:labo"), /Texte issu du cache/u);

    f.archiveInSettings("Save");
    await f.tick();
    f.prompt.decide(0);
    await f.tick();
    f.archiveInSettings("Open");
    await f.tick();
    assert.match(await search("channel:échanges server:labo"), /Texte issu du cache/u);
    f.setLocationNames({ channelName: undefined, guildName: "Labo" });
    assert.doesNotMatch(await search("!in:absent server:labo"), /Texte issu du cache/u);
    assert.doesNotMatch(JSON.stringify([...disk.values()]), /Échanges|Labo/u);
});

test("the native origin setting labels verified live and saved rows without persisting names", async t => {
    const disk = new Map();
    const f = fixture(undefined, disk, true, undefined, true, undefined, undefined, false);
    t.after(f.unload);
    f.setTimelinePermission("66560");
    f.setLocationNames({ channelName: "Échanges", guildName: "Labo" });
    f.authorNames.set(author, { username: "flocon", displayName: "Luciole", displayNameType: "text" });
    await f.start();
    f.makeRecord("Texte à relire");
    f.emit("create");
    await f.tick();
    f.makeRecord(undefined);
    f.emit("delete");
    await f.tick();

    const latest = () => f.pages.at(-1);
    const originDisplay = () => latest().sections.find(row => row.title === "Message supprimé").text;
    f.openInSettings();
    assert.equal(f.settings.messageLoggerShowOrigin, false);
    assert.doesNotMatch(originDisplay(), /Échanges|Labo|Luciole/u);
    assert.deepEqual(f.authorLookups, []);

    const previous = latest();
    f.setShowOrigin(true);
    assert.equal(previous.revoked, true);
    f.openInSettings();
    await f.tick();
    assert.match(originDisplay(), /^#Échanges · Labo · Luciole · /u);
    assert.deepEqual(f.authorLookups, [[author]]);

    f.archiveInSettings("Save");
    await f.tick();
    f.prompt.decide(0);
    await f.tick();
    assert.doesNotMatch(JSON.stringify([...disk.values()]), /Échanges|Labo|Luciole/u);

    f.archiveInSettings("Open");
    await f.tick();
    assert.match(originDisplay(), /^#Échanges · Labo · Luciole · /u);
    const named = latest();
    f.authorNames.set(author, { username: "flocon", displayNameType: "null" });
    for (let second = 0; second < 5; second++) {
        f.pulse();
        await f.tick();
    }
    assert.equal(named.revoked, true);
    f.archiveInSettings("Open");
    await f.tick();
    assert.match(originDisplay(), /^#Échanges · Labo · flocon · /u);

    const revised = latest();
    f.setTimelinePermission("1024");
    for (let second = 0; second < 5; second++) {
        f.pulse();
        await f.tick();
    }
    assert.equal(revised.revoked, true);
    f.archiveInSettings("Open");
    await f.tick();
    assert.doesNotMatch(originDisplay(), /Échanges|Labo|flocon/u);

    const gate = Promise.withResolvers();
    f.setTimelinePermission("66560");
    f.holdTimelinePermission(gate.promise);
    f.openInSettings();
    const pageCount = f.pages.length;
    f.switchTo("923456789012345678");
    gate.resolve();
    await f.tick();
    assert.equal(f.pages.length, pageCount);
});

test("private origin uses a verified current conversation label and falls back without a name", async t => {
    const f = fixture({ showOrigin: true }, undefined, true, undefined, true, undefined, undefined, false);
    t.after(f.unload);
    f.navigate(channel, null);
    f.setPrivateChannels(true);
    f.setPrivateOrigin({ privateOriginType: 1, peer: JSON.stringify({ id: author, global_name: "Luciole" }) });
    await f.start();
    f.makeRecord("Texte du MP");
    f.emit("create", { guild_id: undefined });
    await f.tick();
    f.makeRecord(undefined);
    f.emit("delete", { guild_id: undefined });
    await f.tick();

    f.openInSettings();
    await f.tick();
    const latest = () => f.pages.at(-1);
    const originDisplay = () => latest().sections.find(row => row.title === "Message supprimé").text;
    assert.match(originDisplay(), /^MP avec Luciole · /u);
    assert.deepEqual(f.authorLookups, []);
    const named = latest();

    f.setPrivateOrigin({ privateOriginType: 1, peer: JSON.stringify({ id: account, global_name: "Compte local" }) });
    for (let second = 0; second < 5; second++) {
        f.pulse();
        await f.tick();
    }
    assert.equal(named.revoked, true);
    f.openInSettings();
    await f.tick();
    assert.match(originDisplay(), /^Conversation privée · /u);
    assert.doesNotMatch(originDisplay(), /Luciole|Compte local/u);
});

test("location changes cancel native export and saved erase under a named filter", async t => {
    const disk = new Map(), downloads = [];
    const f = fixture(undefined, disk, true, async file => { downloads.push(file); return "saved"; });
    t.after(f.unload);
    f.setTimelinePermission("66560");
    await f.start();
    f.makeRecord("Texte issu du cache");
    f.emit("create");
    await f.tick();
    f.makeRecord(undefined);
    f.emit("delete");
    await f.tick();
    f.openInSettings();

    const search = async value => {
        f.pages.at(-1).sections.find(row => row.type === "input").onSubmit(value);
        await f.tick();
        return f.pages.at(-1);
    };
    const live = await search("in:atelier");
    liveExportButton(live).onPress();
    await f.tick();
    assert.equal(f.prompt.sheet.title, "Exporter le filtre en texte");
    f.setLocationNames({ channelName: "studio", guildName: "labo" });
    f.prompt.decide(0);
    await f.tick();
    assert.deepEqual(downloads, []);
    assert.match(f.notices.at(-1), /filtre affiché ou l’accès au salon a changé/u);

    f.archiveInSettings("Save");
    await f.tick();
    f.prompt.decide(0);
    await f.tick();
    const [[key, stored]] = disk;
    f.archiveInSettings("Open");
    await f.tick();
    const saved = await search("server:labo");
    const runWithRenamedServer = async action => {
        action.onPress();
        await f.tick();
        assert.ok(f.prompt.sheet);
        f.setLocationNames({ channelName: "studio", guildName: "bibliothèque" });
        f.prompt.decide(0);
        await f.tick();
        assert.match(f.notices.at(-1), /Impossible de vérifier l’accès/u);
        f.setLocationNames({ channelName: "studio", guildName: "labo" });
    };
    await runWithRenamedServer(archiveExportButton(saved));
    await runWithRenamedServer(archiveEraseButtons(saved)[0]);
    assert.deepEqual(downloads, []);
    assert.equal(disk.get(key), stored);
});

test("does not reopen the author search when its pending lookup returns for a previous account", async t => {
    const f = fixture();
    t.after(f.unload);
    f.setTimelinePermission("66560");
    f.authorNames.set(author, { username: "flocon", displayNameType: "null" });
    await f.start();
    f.makeRecord("Texte à relire");
    f.emit("create");
    await f.tick();
    f.makeRecord(undefined);
    f.emit("delete");
    await f.tick();
    f.openInSettings();
    const prior = f.pages.at(-1), count = f.pages.length;
    const pending = Promise.withResolvers();
    f.holdTimelinePermission(pending.promise);
    prior.sections.find(row => row.type === "input").onSubmit("from:flocon");
    assert.equal(prior.revoked, true);
    f.switchTo("923456789012345678");
    pending.resolve();
    await f.tick();
    assert.equal(f.pages.length, count);
    assert.equal(prior.revoked, true);
});

function historyFile(overrides = {}, entries = []) {
    const savedAt = Date.now() - 3_600_000;
    return new TextEncoder().encode(JSON.stringify({
        format: "midnightcord.sunbird.message-journal",
        version: 1,
        scope: { accountId: account, channelId: channel, guildId: guild },
        savedAt,
        expiresAt: savedAt + 3_600_000,
        entries: entries.map((entry, index) => ({
            kind: "edit", messageId: String(923456789012345678n + BigInt(index)), timestamp: savedAt,
            before: "Historique lu dans le fichier", after: "Modifié dans le fichier", ...entry
        })),
        ...overrides
    }));
}

test("opens a confirmed local file as a temporary view without adding it to the live journal or verified archives", async t => {
    const disk = new Map(), file = historyFile(undefined, [
        { authorId: author, ghostPing: "direct", media: 3 },
        { before: "Jeton ghp_" + "Ab3C4d5E".repeat(5), after: "https://example.invalid/fixture-secret" },
        { before: "Archive locale 3" },
        { before: "Archive locale 4" }
    ]);
    const picks = [];
    const f = fixture(undefined, disk, true, undefined, true, options => { picks.push(options); return Promise.resolve(file); });
    t.after(f.unload);
    assert.equal(f.importInSettings(), true);
    await f.tick();
    assert.equal(picks.length, 0);
    await f.start();
    f.makeRecord("Témoin actif");
    f.emit("create");
    await f.tick();
    f.makeRecord(undefined);
    f.emit("delete");
    await f.tick();
    f.archiveInSettings("Save");
    await f.tick();
    f.prompt.decide(0);
    await f.tick();
    const [saved] = disk.values();
    const journalPage = f.pages.at(-1);
    const reads = f.reads.length;
    f.importInSettings();
    await f.tick();
    assert.deepEqual(picks, [{ maxBytes: messageLogImportMaxBytes }]);
    assert.match(f.prompt.sheet.text, /4 événements déclarés/);
    assert.ok(file.every(byte => byte === 0));
    assert.equal(f.pages.at(-1), journalPage);
    f.prompt.decide(0);
    await f.tick();
    const first = f.pages.at(-1);
    assert.equal(first.title, "Copie issue d’un fichier local");
    assert.match(JSON.stringify(first.sections), /Historique lu dans le fichier|texte sensible masqué/);
    assert.doesNotMatch(JSON.stringify(first.sections), /fixture-secret|ghp_|Mention directe|Effacer|Exporter/);
    assert.equal(f.reads.length, reads);
    assert.equal([...disk.values()][0], saved);

    const next = first.sections.flatMap(section => section.buttons ?? []).find(button => button.label === "Page suivante");
    next.onPress();
    await f.tick();
    const second = f.pages.at(-1);
    assert.equal(first.revoked, true);
    assert.match(JSON.stringify(second.sections), /Archive locale 4/);
    second.onClose();
    const count = f.pages.length;
    next.onPress();
    await f.tick();
    assert.equal(f.pages.length, count);
    f.run("afficher");
    assert.match(JSON.stringify(f.pages.at(-1).sections), /Témoin actif/);
    assert.doesNotMatch(JSON.stringify(f.pages.at(-1).sections), /lu dans le fichier|Archive locale/);
    assert.equal([...disk.values()][0], saved);
});

test("refuses foreign or unverified scope and revokes authorization while a picker or confirmation is outstanding", async t => {
    for (const mode of ["foreign", "guild", "cache-picker", "account-picker", "room-approval", "cancel"]) {
        const foreignScope = mode === "foreign" ? { accountId: author, channelId: channel, guildId: guild }
            : mode === "guild" ? { accountId: account, channelId: channel, guildId: author } : { accountId: account, channelId: channel, guildId: guild };
        const file = historyFile({ scope: foreignScope }, [{}]);
        const gate = Promise.withResolvers();
        let picks = 0;
        const f = fixture(undefined, new Map(), true, undefined, true, () => { picks++; return gate.promise; });
        t.after(f.unload);
        await f.start();
        const previous = f.prompt, pages = f.pages.length;
        f.importInSettings();
        await f.tick();
        assert.equal(picks, 1);
        if (mode === "cache-picker") f.setCacheAvailable(false);
        if (mode === "account-picker") f.switchTo(author);
        gate.resolve(file);
        await f.tick();
        assert.ok(file.every(byte => byte === 0));
        if (mode === "room-approval" || mode === "cancel") {
            assert.notEqual(f.prompt, previous);
            if (mode === "room-approval") f.navigate(author);
            f.prompt.decide(mode === "cancel" ? 1 : 0);
            await f.tick();
        } else assert.equal(f.prompt, previous);
        assert.equal(f.pages.length, pages);
        assert.ok(!f.pages.some(page => page.title === "Copie issue d’un fichier local"));
    }
});

test("requires native close support and dismisses a local copy immediately on lost scope or at its deadline", async t => {
    const notSupported = fixture(undefined, undefined, true, undefined, false, assert.fail);
    t.after(notSupported.unload);
    assert.equal(notSupported.importInSettings(), false);
    let clock = Date.parse("2026-12-12T10:00:00Z");
    t.mock.method(Date, "now", () => clock);
    for (const mode of ["cache", "account", "expiry"]) {
        const file = historyFile(undefined, [{}]);
        const f = fixture(undefined, undefined, true, undefined, true, () => Promise.resolve(file));
        t.after(f.unload);
        await f.start();
        f.importInSettings();
        await f.tick();
        f.prompt.decide(0);
        await f.tick();
        const page = f.pages.at(-1);
        assert.equal(page.title, "Copie issue d’un fichier local");
        if (mode === "cache") f.setCacheAvailable(false);
        if (mode === "account") f.switchTo(author);
        if (mode === "expiry") clock += 2 * 60_000;
        f.pulse();
        await f.tick();
        assert.equal(page.revoked, true);
    }
});

test("refuses local import before invoking the chooser in a DM, excluded category or unverified room", async t => {
    for (const mode of ["dm", "category", "cache"]) {
        let picks = 0;
        const f = fixture({ ignoreChannels: "823456789012345678" }, undefined, true, undefined, true,
            () => { picks++; return Promise.resolve(null); });
        t.after(f.unload);
        await f.start();
        const oldPrompt = f.prompt, pages = f.pages.length;
        if (mode === "dm") f.navigate(author, null);
        if (mode === "category") f.setCategoryExcluded(true);
        if (mode === "cache") f.setCacheAvailable(false);
        f.importInSettings();
        await f.tick();
        assert.equal(picks, 0);
        assert.equal(f.prompt, oldPrompt);
        assert.equal(f.pages.length, pages);
        assert.ok(f.notices.length > 0);
    }
});

test("shows and searches only the verified attachment revision in the active journal and archive", async t => {
    const disk = new Map(), downloads = [];
    const f = fixture({}, disk, true, async file => {
        downloads.push(new TextDecoder().decode(file.data));
        return "saved";
    });
    t.after(f.unload);
    f.setIndexMedia(true);
    await f.start();
    f.makeRecord("Avant", null, id, author, 0, undefined, 3, undefined, [
        { kind: "image", name: "ancien.png", size: 100 }
    ]);
    f.emit("create");
    await f.tick();
    f.makeRecord("Après", edited, id, author, 0, undefined, 5, undefined, [
        { kind: "video", name: "final.webm", size: 1_536 }
    ]);
    f.emit("edit", { edited_timestamp: edited });
    await f.tick();
    f.makeRecord(undefined);
    f.emit("delete");
    await f.tick();

    f.run("afficher", { options: { recherche: "has:video final.webm" } });
    const rows = f.pages.at(-1).sections.filter(section => section.title === "Pièces jointes enregistrées");
    assert.deepEqual(rows.map(row => row.text), ["final.webm · Vidéo · 1536 B", "final.webm · Vidéo · 1536 B"]);
    assert.doesNotMatch(JSON.stringify(f.pages.at(-1).sections), /ancien\.png|https?:\/\//u);
    liveExportButton(f.pages.at(-1)).onPress();
    await f.tick();
    f.prompt.decide(0);
    await f.tick();
    assert.match(downloads[0], /final\.webm · Vidéo · 1536 B/u);

    f.archiveInSettings("Save");
    await f.tick();
    f.prompt.decide(0);
    await f.tick();
    f.run("effacer");
    f.archiveInSettings("Open");
    await f.tick();
    assert.equal(f.pages.at(-1).title, "Historique enregistré de ce salon");
    assert.deepEqual(f.pages.at(-1).sections.filter(section => section.title === "Pièces jointes enregistrées").map(section => section.text),
        ["final.webm · Vidéo · 1536 B", "final.webm · Vidéo · 1536 B"]);
});

test("projects only confirmed live message edits and deletions into the unified journal", async () => {
    const f = fixture({ enabled: true }, new Map());
    f.setTimelinePermission("66560");
    assert.equal(await f.module.timeline(account), undefined);
    f.openInSettings();
    await f.tick();
    assert.match(f.prompt.sheet.text, /extraits masqués.*journal des événements/u);
    assert.equal(await f.module.timeline(account), undefined);
    f.prompt.decide(0);
    await f.tick();

    f.makeRecord("Avant <@" + author + ">");
    f.emit("create");
    await f.tick();
    f.makeRecord("Après la modification", edited);
    f.emit("edit", { edited_timestamp: edited });
    await f.tick();
    f.makeRecord(undefined);
    f.emit("delete");
    await f.tick();

    const opaque = "623456789012345678";
    f.makeRecord("Un document https://private.example/path?secret=private", null, opaque);
    f.emit("create", { id: opaque });
    await f.tick();
    f.makeRecord("x".repeat(300), later, opaque);
    f.emit("edit", { id: opaque, edited_timestamp: later });
    await f.tick();
    const snapshot = await f.module.timeline(account);
    assert.equal(snapshot.category, "messages");
    assert.equal(snapshot.guildId, guild);
    assert.deepEqual(snapshot.rows.map(row => row.messageKind), ["edit", "delete", "edit"]);
    const rows = snapshot.rows.map(({ title, detail }) => ({ title, detail }));
    assert.equal(rows[2].title, "Message modifié");
    assert.equal(rows[2].detail, "Avant · Avant [mention masquée] · Après · Après la modification");
    assert.equal(rows[1].title, "Message supprimé");
    assert.equal(rows[1].detail, "Dernier texte enregistré · Après la modification");
    assert.equal(rows[0].detail, "Avant · [texte sensible masqué] · Après · " + "x".repeat(149) + "…");
    assert.doesNotMatch(JSON.stringify(rows), /private|523456789012345678|423456789012345678/u);
    assert.equal(await f.module.timeline(author), undefined);
    assert.ok(await snapshot.verify());

    f.setTimelinePermission("1024");
    assert.equal(await f.module.timeline(account), undefined);
    assert.equal(await snapshot.verify(), false);
    f.setTimelinePermission("66560");
    f.run("effacer");
    assert.equal(snapshot.current(), false);
    assert.equal(await f.module.timeline(account), undefined);
    f.unload();
});

test("discards a unified projection when switching accounts before its permission witness returns", async () => {
    const f = fixture({ enabled: true });
    f.setTimelinePermission("66560");
    await f.start();
    f.makeRecord("Avant");
    f.emit("create");
    await f.tick();
    f.makeRecord("Après", edited);
    f.emit("edit", { edited_timestamp: edited });
    await f.tick();
    const barrier = Promise.withResolvers();
    f.holdTimelinePermission(barrier.promise);
    const pending = f.module.timeline(account);
    await f.tick();
    f.switchTo(author);
    f.switchTo(account);
    barrier.resolve();
    assert.equal(await pending, undefined);
    assert.equal(await f.module.timeline(account), undefined);
    f.unload();
});

test("keeps the existing private message journal restricted to its own native history", async () => {
    const f = fixture({ enabled: true });
    f.setTimelinePermission("66560");
    f.navigate(channel, null);
    f.setPrivateChannels(true);
    await f.start();
    f.makeRecord("Message privé");
    f.emit("create", { guild_id: undefined });
    await f.tick();
    f.makeRecord("Révision privée", edited);
    f.emit("edit", { guild_id: undefined, edited_timestamp: edited });
    await f.tick();
    f.run("afficher");
    assert.match(JSON.stringify(f.pages.at(-1)), /Révision privée/u);
    assert.equal(await f.module.timeline(account), undefined);
    f.unload();
});
