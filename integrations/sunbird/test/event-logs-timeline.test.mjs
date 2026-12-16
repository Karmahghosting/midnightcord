/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import { makeEventTimelineSnapshot, registerEventLogsTimeline } from "../event-logs-timeline.mts";

const account = "123456789012345678";
const another = "223456789012345678";
const channel = "323456789012345678";
const differentChannel = "423456789012345678";
const guild = "523456789012345678";
const timestamp = Date.parse("2026-12-12T10:00:00Z");
const tick = () => new Promise(resolve => setImmediate(resolve));
const exportTitle = "Exporter les événements filtrés";

function source(category, list, withReadState = false, guildId) {
    const records = list.map(([title, time, detail, messageKind]) => ({ title, at: timestamp + time * 1_000, detail, messageKind, unread: withReadState }));
    const events = { active: true, cached: true, reads: 0, records };
    events.collect = async id => {
        if (id !== account || !events.active) return;
        return makeEventTimelineSnapshot(category, [...records], ({ title, at, detail, messageKind }) => ({ title, at, detail, messageKind }),
            () => events.active, row => records.includes(row), async entries => {
                events.reads++;
                const gate = events.nextRead;
                events.nextRead = undefined;
                const visible = events.cached;
                if (gate) await gate;
                if (visible) return entries;
            }, {
                guildId, ...(withReadState && { readState: { unread: entry => entry.unread, markRead(entry) { entry.unread = false; } } })
            });
    };
    return events;
}

function fixture(t, sources, { supportsInput = true, supportsHeader = false, headerEnabled = false } = {}) {
    const location = { currentUserId: account, channelId: channel, guildId: guild };
    const pages = [], downloads = [], toasts = [], prompts = [], waits = [], headers = [];
    const settings = { eventLogsTimelineHeader: headerEnabled };
    let onAccountSwitch, unload, schema, answer = 0, nextSheet;
    const module = registerEventLogsTimeline({
        settings: { define(spec) { schema = spec; return settings; } },
        onAccountSwitch(callback) { onAccountSwitch = callback; },
        onUnload(callback) { unload = callback; },
        sleep(ms) {
            assert.equal(ms, 1_000);
            const wait = Promise.withResolvers();
            waits.push(wait);
            return wait.promise;
        },
        ui: {
            currentPlace: () => ({ ...location }),
            ...(supportsHeader && { addHeaderButton(options) {
                const button = { ...options, removed: false };
                headers.push(button);
                return () => { button.removed = true; };
            } }),
            supportsRevocablePageOnClose: true,
            ...(supportsInput && { supportsRevocablePageInput: true }),
            openRevocablePage(options) {
                const page = { ...options, revoked: false };
                pages.push(page);
                return { revoke() { page.revoked = true; page.onClose(); } };
            },
            showSheet(options) {
                prompts.push(options);
                const result = nextSheet ?? Promise.resolve(answer);
                nextSheet = undefined;
                return result;
            },
            async offerFileDownload(file) {
                downloads.push({ filename: file.filename, text: new TextDecoder().decode(file.data) });
                return "saved";
            },
            toast(message) { toasts.push(message); }
        }
    }, sources.map(item => item.collect));
    t.after(() => unload());
    function newest() { return pages.at(-1); }
    return {
        module, location, pages, downloads, toasts, prompts, newest, unload, headers,
        open() { schema.eventLogsTimelineOpen.onPress(); },
        headerSetting() { return schema.eventLogsTimelineHeader; },
        setHeader(enabled) {
            settings.eventLogsTimelineHeader = enabled;
            schema.eventLogsTimelineHeader.onChange();
        },
        choose(value) { answer = value; },
        deferChoice(promise) { nextSheet = promise; },
        switchTo(id) { location.currentUserId = id; onAccountSwitch(id); },
        textRows() { return newest().sections.filter(section => section.type === "text" && section.title); },
        input(label) { return newest().sections.find(section => section.type === "input" && (!label || section.label === label)); },
        press(label, page = newest()) {
            const button = page.sections.flatMap(section => section.buttons ?? []).find(button => button.label === label);
            assert.ok(button, label);
            button.onPress();
        },
        async advance(count) {
            for (let index = 0; index < count; index++) {
                assert.ok(waits.length);
                waits.shift().resolve();
                await tick();
            }
        }
    };
}

test("unifies already active EventLogs from native settings and Backpack by time with pagination and refresh", async t => {
    const mentions = source("mentions", [["Mention directe", 3], ["Mention dans un message modifié", 1], ["Mention supprimée", 9]]);
    const members = source("members", [["Arrivée confirmée", 4, "Camille"]]);
    const relationships = source("relationships", [["Demande reçue", 6, "Anaïs"], ["Amitié ajoutée", 2, "Anaïs"]]);
    const restrictions = source("timeouts", [["Exclusion temporaire levée", 5]]);
    const voice = source("voice", [["Micro réactivé", 7, "Léon"]]);
    const f = fixture(t, [mentions, members, relationships, restrictions, voice]);
    assert.deepEqual([mentions, members, relationships, restrictions, voice].map(item => item.reads), [0, 0, 0, 0, 0]);
    f.open();
    await tick();
    assert.equal(f.newest().title, "Journal des événements");
    assert.deepEqual(f.prompts, []);
    assert.deepEqual(f.textRows().map(row => row.title), [
        "Mention supprimée", "Micro réactivé", "Demande reçue", "Exclusion temporaire levée", "Arrivée confirmée", "Mention directe"
    ]);
    assert.match(f.textRows()[1].text, /^Appel vocal · Léon · 2026-12-12T10:00:07/u);
    f.press("Plus anciens");
    await tick();
    assert.deepEqual(f.textRows().map(row => row.title), ["Amitié ajoutée", "Mention dans un message modifié"]);
    f.press("Plus récents");
    await tick();
    voice.records.push({ title: "Léon a quitté l’appel", at: timestamp + 11_000 });
    f.press("Actualiser");
    await tick();
    assert.equal(f.textRows()[0].title, "Léon a quitté l’appel");

    const previous = f.newest();
    f.module.buttons[0].onPress();
    await tick();
    assert.equal(previous.revoked, true);
    assert.deepEqual(f.prompts, []);
});

test("the optional native channel toolbar opens the unified log in the verified conversation", async t => {
    const mentions = source("mentions", [["Mention directe", 3]]);
    const f = fixture(t, [mentions], { supportsHeader: true });
    assert.equal(f.headerSetting().default, false);
    assert.equal(f.headers.length, 0);
    f.setHeader(true);
    f.module.refresh();
    assert.equal(f.headers.length, 1);
    assert.equal(mentions.reads, 0);
    const [header] = f.headers;
    assert.equal(header.label, "Journal des événements");
    header.onPress({ currentUserId: another, channelId: channel });
    header.onPress({ currentUserId: account, channelId: differentChannel });
    await tick();
    assert.equal(mentions.reads, 0);

    // The pinned Desktop SDK leaves the header callback context empty.
    header.onPress({ currentUserId: null, channelId: null });
    await tick();
    assert.equal(f.newest().title, "Journal des événements");
    assert.deepEqual(f.textRows().map(row => row.title), ["Mention directe"]);

    const pending = Promise.withResolvers();
    mentions.nextRead = pending.promise;
    header.onPress();
    f.setHeader(false);
    assert.equal(header.removed, true);
    pending.resolve();
    await tick();
    assert.equal(f.pages.length, 1);
    header.onPress();
    await tick();
    assert.equal(mentions.reads, 2);
    f.open();
    await tick();
    assert.equal(f.pages.length, 2);
});

test("replaces the restored toolbar on account switches and prevents stale journal reads", async t => {
    const mentions = source("mentions", [["Mention directe", 3]]);
    const f = fixture(t, [mentions], { supportsHeader: true, headerEnabled: true });
    const first = f.headers[0];
    const pending = Promise.withResolvers();
    mentions.nextRead = pending.promise;
    first.onPress();
    f.switchTo(another);
    f.switchTo(account);
    pending.resolve();
    await tick();
    assert.equal(first.removed, true);
    assert.equal(f.headers.length, 3);
    assert.equal(f.pages.length, 0);

    first.onPress();
    await tick();
    assert.equal(mentions.reads, 1);
    const last = f.headers.at(-1);
    last.onPress();
    await tick();
    assert.equal(f.pages.length, 1);

    f.unload();
    assert.equal(last.removed, true);
    assert.equal(f.newest().revoked, true);
    last.onPress();
    await tick();
    assert.equal(mentions.reads, 2);
});

test("filters and exports the full selection across pages while keeping local summaries only", async t => {
    const members = source("members", Array.from({ length: 8 }, (_, index) => ["Arrivée confirmée", index, "Camille"]));
    const voice = source("voice", [["Camille a rejoint l’appel", 15, "Prénom\nTest"]]);
    const f = fixture(t, [members, voice]);
    f.open();
    await tick();
    const previous = f.newest();
    f.input().onSubmit("Camille\n");
    assert.equal(f.newest(), previous);
    assert.deepEqual(f.toasts, ["Saisis une recherche sur une seule ligne."]);
    f.input().onSubmit("ＣＡＭＩＬＬＥ");
    await tick();
    assert.equal(f.textRows().length, 6);
    f.choose(2);
    f.press("Filtrer par catégorie");
    await tick();
    assert.deepEqual(f.textRows().map(row => row.title), Array(6).fill("Arrivée confirmée"));
    f.choose(0);
    f.press(exportTitle);
    await tick();
    assert.equal(f.downloads.length, 1);
    const [download] = f.downloads;
    assert.equal(download.filename, "midnightcord_evenements.txt");
    const lines = download.text.trimEnd().split("\r\n");
    assert.equal(lines.length, 8);
    assert.equal(lines[0], "2026-12-12T10:00:07.000Z\tArrivées et départs\tArrivée confirmée\tCamille");
    assert.ok(lines.every(line => !line.includes("Prénom") && !line.includes(account)));
    assert.equal(f.toasts.at(-1), "Journal des événements exporté.");
});

test("will not mount a late snapshot after an account switch, and skips unavailable source caches", async t => {
    const members = source("members", [["Arrivée cachée", 4, "Camille"]]);
    const relationships = source("relationships", [["Demande visible", 6]]);
    const f = fixture(t, [members, relationships]);
    const gate = Promise.withResolvers();
    members.nextRead = gate.promise;
    f.open();
    f.switchTo(another);
    f.switchTo(account);
    gate.resolve();
    await tick();
    assert.equal(f.pages.length, 0);
    members.cached = false;
    f.open();
    await tick();
    assert.deepEqual(f.textRows().map(row => row.title), ["Demande visible"]);
});

test("revokes the view promptly after navigation, loss of a source, or account unload", async t => {
    const active = source("voice", [["Départ", 3]]);
    const f = fixture(t, [active]);
    f.open();
    await tick();
    f.location.channelId = differentChannel;
    await f.advance(1);
    assert.equal(f.newest().revoked, true);

    f.open();
    await tick();
    active.active = false;
    await f.advance(1);
    assert.equal(f.newest().revoked, true);

    f.open();
    await tick();
    assert.deepEqual(f.textRows(), []);
    f.unload();
    assert.equal(f.newest().revoked, true);
});

test("periodically rechecks view witnesses and drops an export or filter response after its source changes", async t => {
    const voice = source("voice", [["Sortie de l’appel", 4]]);
    const f = fixture(t, [voice]);
    f.open();
    await tick();
    const first = f.newest();
    const approval = Promise.withResolvers();
    f.deferChoice(approval.promise);
    f.press(exportTitle);
    await tick();
    assert.equal(f.prompts[0].title, exportTitle);
    voice.cached = false;
    approval.resolve(0);
    await tick();
    assert.deepEqual(f.downloads, []);
    assert.equal(first.revoked, false);
    await f.advance(5);
    assert.equal(first.revoked, true);

    voice.cached = true;
    f.open();
    await tick();
    const choice = Promise.withResolvers();
    f.deferChoice(choice.promise);
    f.press("Filtrer par catégorie");
    const count = f.pages.length;
    f.newest().onClose();
    choice.resolve(6);
    await tick();
    assert.equal(f.pages.length, count);
});

test("fails closed when the native host cannot revoke a page or detect account switches", () => {
    const preventRegistration = () => assert.fail("The native settings action must not register");
    const fixtureHost = { settings: { define: preventRegistration }, ui: {} };
    assert.equal(registerEventLogsTimeline(fixtureHost, [source("voice", []).collect]), undefined);
});
test("filters verified UTC dates and inclusive periods, and applies the same range to TXT", async t => {
    const mentions = source("mentions", [
        ["Fin du 11", -36_001], ["Début du 12", -36_000],
        ["Fin du 12", 50_399], ["Début du 13", 50_400]
    ]);
    const f = fixture(t, [mentions]);
    f.open();
    await tick();
    f.choose(1);
    f.press("Filtrer par date");
    await tick();
    assert.deepEqual(f.prompts[0].options, [
        "Toutes les dates", "2026-12-13", "2026-12-12", "2026-12-11", "Saisir une date ou une période…"
    ]);
    assert.deepEqual(f.textRows().map(row => row.title), ["Début du 13"]);
    f.choose(4);
    f.press("Filtrer par date · 2026-12-13");
    await tick();
    const dateInput = f.input("Date ou période en UTC");
    assert.equal(dateInput.initial, "2026-12-13");
    const previous = f.newest();
    for (const invalid of ["2026-02-29", "2026-12-13..2026-12-11", "2026-12-12\n", "2026-12-123"]) {
        dateInput.onSubmit(invalid);
        assert.equal(f.newest(), previous);
    }
    assert.equal(f.toasts.length, 4);
    dateInput.onSubmit("2026-12-11..2026-12-12");
    await tick();
    assert.deepEqual(f.textRows().map(row => row.title), ["Fin du 12", "Début du 12", "Fin du 11"]);
    f.choose(0);
    f.press(exportTitle);
    await tick();
    assert.equal(f.downloads.length, 1);
    assert.deepEqual(f.downloads[0].text.trimEnd().split("\r\n").map(line => line.split("\t")[2]),
        ["Fin du 12", "Début du 12", "Fin du 11"]);
    f.press("Filtrer par date · 2026-12-11..2026-12-12");
    await tick();
    assert.equal(f.textRows().length, 4);
});

test("supports selecting verified dates through native sheets without the text input capability", async t => {
    const f = fixture(t, [source("members", [["Arrivée", -36_000]])], { supportsInput: false });
    f.open();
    await tick();
    f.choose(1);
    f.press("Filtrer par date");
    await tick();
    assert.deepEqual(f.prompts[0].options, ["Toutes les dates", "2026-12-12"]);
    assert.equal(f.textRows()[0].title, "Arrivée");
    assert.equal(f.input(), undefined);
});

test("acknowledges only unread notifications on the displayed page, leaving other kinds and pages untouched", async t => {
    const mentions = source("mentions", Array.from({ length: 8 }, (_, index) => ["Mention " + index, index]), true);
    const relationships = source("relationships", [["Ami ajouté", 100, "Camille"]], true);
    const voice = source("voice", [["Arrivée dans l’appel", 110]]);
    const f = fixture(t, [mentions, relationships, voice]);
    f.open();
    await tick();
    assert.ok(f.newest().sections.some(section => section.text === "9 événements non lus"));
    assert.doesNotMatch(f.textRows()[0].text, /Non lu/u);
    f.press("Non lus uniquement");
    await tick();
    assert.deepEqual(f.textRows().map(row => row.title),
        ["Ami ajouté", "Mention 7", "Mention 6", "Mention 5", "Mention 4", "Mention 3"]);

    f.press("Marquer les événements affichés comme lus");
    await tick();
    assert.equal(relationships.records[0].unread, false);
    assert.deepEqual(mentions.records.map(entry => entry.unread), [true, true, true, false, false, false, false, false]);
    assert.deepEqual(f.textRows().map(row => row.title), ["Mention 2", "Mention 1", "Mention 0"]);
    f.press(exportTitle);
    await tick();
    assert.deepEqual(f.downloads[0].text.trimEnd().split("\r\n").map(line => line.split("\t")[2]), ["Mention 2", "Mention 1", "Mention 0"]);
});

test("does not commit read acknowledgments from stale views or export notifications already read during consent", async t => {
    const mentions = source("mentions", [["Mention", 3]], true);
    const f = fixture(t, [mentions]);
    f.open();
    await tick();
    mentions.cached = false;
    f.press("Marquer les événements affichés comme lus");
    await tick();
    assert.equal(mentions.records[0].unread, true);

    mentions.cached = true;
    const cache = Promise.withResolvers();
    mentions.nextRead = cache.promise;
    f.press("Marquer les événements affichés comme lus");
    f.newest().onClose();
    cache.resolve();
    await tick();
    assert.equal(mentions.records[0].unread, true);

    f.open();
    await tick();
    f.press("Non lus uniquement");
    await tick();
    const consent = Promise.withResolvers();
    f.deferChoice(consent.promise);
    f.press(exportTitle);
    await tick();
    assert.equal(f.prompts.at(-1).title, exportTitle);
    mentions.records[0].unread = false;
    consent.resolve(0);
    await tick();
    assert.deepEqual(f.downloads, []);
    assert.match(f.toasts.at(-1), /marqués comme lus/u);
});

test("filters to the Messages category and exports its displayed excerpts after verification", async t => {
    const messages = source("messages", [["Message modifié", 1, "Avant · Bonjour · Après · Salut"],
        ["Message supprimé", 2, "Dernier texte enregistré · Salut"]]);
    const mentions = source("mentions", [["Mention directe", 3, "Autre source"]]);
    const f = fixture(t, [messages, mentions]);
    f.open();
    await tick();
    assert.deepEqual(f.textRows().map(row => row.title), ["Mention directe", "Message supprimé", "Message modifié"]);
    const choice = Promise.withResolvers();
    f.deferChoice(choice.promise);
    f.press("Filtrer par catégorie");
    const index = f.prompts.at(-1).options.indexOf("Messages");
    assert.ok(index > 0);
    choice.resolve(index);
    await tick();
    assert.deepEqual(f.textRows().map(row => row.title), ["Message supprimé", "Message modifié"]);
    f.press(exportTitle);
    await tick();
    assert.match(f.prompts.at(-1).text, /détails affichés/u);
    assert.deepEqual(f.downloads[0].text.trimEnd().split("\r\n"), [
        "2026-12-12T10:00:02.000Z\tMessages\tMessage supprimé\tDernier texte enregistré · Salut",
        "2026-12-12T10:00:01.000Z\tMessages\tMessage modifié\tAvant · Bonjour · Après · Salut"
    ]);
});

test("filters message edits and deletions by verified kind without inferring it from titles", async t => {
    const messages = source("messages", [
        ["Entrée du journal", 1, "Avant · Bonjour", "edit"],
        ["Entrée du journal", 2, "Dernier texte · Bonjour", "delete"],
        ["Autre suppression", 3, "Hors recherche", "delete"],
        ["Message supprimé", 4, "Bonjour, type inconnu"]
    ], false, guild);
    const mentions = source("mentions", [["Mention supprimée", 5, "Bonjour", "delete"]], false, guild);
    const f = fixture(t, [messages, mentions]);
    f.open();
    await tick();
    async function category(label, current = "Filtrer par catégorie") {
        const choice = Promise.withResolvers();
        f.deferChoice(choice.promise);
        f.press(current);
        const index = f.prompts.at(-1).options.indexOf(label);
        assert.ok(index >= 0, label);
        choice.resolve(index);
        await tick();
    }
    await category("Messages supprimés");
    assert.deepEqual(f.textRows().map(row => row.title), ["Autre suppression", "Entrée du journal"]);
    f.input().onSubmit("Bonjour");
    await tick();
    assert.deepEqual(f.textRows().map(row => row.title), ["Entrée du journal"]);
    f.press(exportTitle);
    await tick();
    assert.equal(f.downloads[0].text, "2026-12-12T10:00:02.000Z\tMessages\tEntrée du journal\tDernier texte · Bonjour\r\n");
    await category("Messages modifiés", "Filtrer par catégorie · Messages supprimés");
    assert.deepEqual(f.textRows().map(row => row.title), ["Entrée du journal"]);
    assert.match(f.textRows()[0].text, /Avant · Bonjour/u);
    await category("Messages", "Filtrer par catégorie · Messages modifiés");
    assert.deepEqual(f.textRows().map(row => row.title), ["Message supprimé", "Entrée du journal", "Entrée du journal"]);
});

const serverFilter = "Filtrer par serveur";
const activeServerFilter = serverFilter + " · Serveur affiché";
const anotherGuild = "723456789012345678";

test("filters and exports only certified current-server events while combining existing filters", async t => {
    const messages = source("messages", [
        ["Message modifié", 1, "Bonjour · Salon"],
        ["Message supprimé", -36_001, "Dernier texte enregistré · Bonjour"]
    ], false, guild);
    const members = source("members", [["Arrivée confirmée", 4, "Camille"]], false, guild);
    const relations = source("relationships", [["Contact ajouté", 6, "Bonjour"]], true);
    const outside = source("messages", [["Événement d’un autre serveur", 7, "Bonjour"]], false, anotherGuild);
    const f = fixture(t, [messages, members, relations, outside]);

    f.open();
    await tick();
    assert.deepEqual(f.textRows().map(row => row.title), [
        "Contact ajouté", "Arrivée confirmée", "Message modifié", "Message supprimé"
    ]);
    f.choose(1);
    f.press(serverFilter);
    await tick();
    assert.deepEqual(f.prompts[0].options, ["Tous les événements", "Serveur affiché"]);
    assert.deepEqual(f.textRows().map(row => row.title), ["Arrivée confirmée", "Message modifié", "Message supprimé"]);
    assert.ok(!f.newest().sections.some(section => section.text === "1 événement non lu"));

    f.input().onSubmit("Bonjour");
    await tick();
    assert.deepEqual(f.textRows().map(row => row.title), ["Message modifié", "Message supprimé"]);
    f.choose(1);
    f.press("Filtrer par date");
    await tick();
    assert.equal(f.newest().sections.some(section => section.buttons?.some(button => button.label === activeServerFilter)), true);
    assert.deepEqual(f.textRows().map(row => row.title), ["Message modifié"]);
    f.choose(0);
    f.press(exportTitle);
    await tick();
    assert.equal(f.downloads.length, 1);
    assert.equal(f.downloads[0].text, "2026-12-12T10:00:01.000Z\tMessages\tMessage modifié\tBonjour · Salon\r\n");
    assert.ok(!f.downloads[0].text.includes(guild));

    f.press(activeServerFilter);
    await tick();
    assert.deepEqual(f.textRows().map(row => row.title), ["Contact ajouté", "Message modifié"]);
});

test("discards a pending server choice after navigation and keeps its selector out of private views", async t => {
    const mentions = source("mentions", [["Mention de serveur", 3]], false, guild);
    const privateVoice = source("voice", [["Appel privé", 4]], false, null);
    const relations = source("relationships", [["Demande d’ami", 2]], true);
    const f = fixture(t, [mentions, privateVoice, relations]);
    f.open();
    await tick();
    const previous = f.newest();
    const choice = Promise.withResolvers();
    f.deferChoice(choice.promise);
    f.press(serverFilter);
    f.location.channelId = differentChannel;
    f.location.guildId = null;
    mentions.active = false;
    choice.resolve(1);
    await tick();
    assert.equal(f.newest(), previous);
    await f.advance(1);
    assert.equal(previous.revoked, true);

    f.open();
    await tick();
    assert.deepEqual(f.textRows().map(row => row.title), ["Appel privé", "Demande d’ami"]);
    assert.ok(!f.newest().sections.some(section => section.buttons?.some(button => button.label === serverFilter)));
});

test("keeps a source-verified channel journal visible when the native foreground omits the guild ID", async t => {
    const messages = source("messages", [["Message confirmé", 1]], false, guild);
    const f = fixture(t, [messages]);
    delete f.location.guildId;
    f.open();
    await tick();
    assert.deepEqual(f.textRows().map(row => row.title), ["Message confirmé"]);
    assert.ok(!f.newest().sections.some(section => section.buttons?.some(button => button.label === serverFilter)));
});
