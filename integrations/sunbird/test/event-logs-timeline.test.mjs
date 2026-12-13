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

function source(category, list) {
    const records = list.map(([title, time, detail]) => ({ title, at: timestamp + time * 1_000, detail }));
    const events = { active: true, cached: true, reads: 0, records };
    events.collect = async id => {
        if (id !== account || !events.active) return;
        return makeEventTimelineSnapshot(category, [...records], row => ({ ...row }),
            () => events.active, row => records.includes(row), async entries => {
                events.reads++;
                const gate = events.nextRead;
                events.nextRead = undefined;
                const visible = events.cached;
                if (gate) await gate;
                if (visible) return entries;
            });
    };
    return events;
}

function fixture(t, sources) {
    const location = { currentUserId: account, channelId: channel, guildId: guild };
    const pages = [], downloads = [], toasts = [], prompts = [], waits = [];
    let onAccountSwitch, unload, schema, answer = 0, nextSheet;
    const module = registerEventLogsTimeline({
        settings: { define(spec) { schema = spec; } },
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
            supportsRevocablePageOnClose: true,
            supportsRevocablePageInput: true,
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
        module, location, pages, downloads, toasts, prompts, newest, unload,
        open() { schema.eventLogsTimelineOpen.onPress(); },
        choose(value) { answer = value; },
        deferChoice(promise) { nextSheet = promise; },
        switchTo(id) { location.currentUserId = id; onAccountSwitch(id); },
        textRows() { return newest().sections.filter(section => section.type === "text" && section.title); },
        input() { return newest().sections.find(section => section.type === "input"); },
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
    choice.resolve(5);
    await tick();
    assert.equal(f.pages.length, count);
});

test("fails closed when the native host cannot revoke a page or detect account switches", () => {
    const preventRegistration = () => assert.fail("The native settings action must not register");
    const fixtureHost = { settings: { define: preventRegistration }, ui: {} };
    assert.equal(registerEventLogsTimeline(fixtureHost, [source("voice", []).collect]), undefined);
});