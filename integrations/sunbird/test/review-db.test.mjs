/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import { registerReviewDb } from "../review-db.mts";
import { portableSettingFields } from "../portable-settings.mjs";

const owner = "123456789012345678";
const peer = "223456789012345678";
const alternate = "323456789012345678";
const channel = "423456789012345678";
const occupiedGuild = "523456789012345678";
const path = "https://manti.vendicated.dev/api/reviewdb/users/";
const limit = 64 * 1024;

function review(comment, fields = {}) {
    return { id: 1, type: 0, timestamp: 1_767_225_600, star: 4, comment, sender: { username: "Auteur local\u202E" }, ...fields };
}

function fixture(enabled = true) {
    const place = { currentUserId: owner, channelId: channel, guildId: occupiedGuild };
    const queries = [], pages = [], confirmations = [], sleeps = [], notices = [];
    let tab, onSwitch, onUnload, schema, removed = 0;
    const values = {};
    const deferred = (items, extra = {}) => {
        const { promise, resolve } = Promise.withResolvers();
        items.push({ ...extra, resolve });
        return promise;
    };
    const host = {
        settings: { define(spec) {
            schema = spec.reviewDbEnabled;
            values.reviewDbEnabled = schema.default;
            return values;
        } },
        ui: {
            currentPlace: () => ({ ...place }),
            addProfileTab(spec) { tab = spec; return () => { tab = undefined; removed++; }; },
            openRevocablePage(spec) {
                const shown = { ...spec, revoked: false };
                pages.push(shown);
                return { revoke() { shown.revoked = true; } };
            },
            showSheet: spec => deferred(confirmations, { spec }),
            toast: text => notices.push(text)
        },
        fetchBytes: (url, options) => deferred(queries, { url, options }),
        sleep: milliseconds => deferred(sleeps, { milliseconds }),
        onAccountSwitch(fn) { onSwitch = fn; },
        onUnload(fn) { onUnload = fn; }
    };
    const module = registerReviewDb(host, { enabled });
    return {
        module, place, queries, pages, confirmations, sleeps, notices, values,
        get tab() { return tab; },
        setEnabled(value) { values.reviewDbEnabled = value; schema.onChange(); },
        render(userId = peer, currentUserId = owner) { return tab.render({ userId, currentUserId }); },
        click(label, view = pages.at(-1)?.sections) {
            const button = view.flatMap(section => section.buttons ?? []).find(item => item.label === label);
            assert.ok(button, "Unknown button " + label);
            button.onPress();
        },
        switchTo(id) { place.currentUserId = id; onSwitch(id); },
        unload() { onUnload(); },
        removed: () => removed,
        async allow(profile = peer) {
            this.click("Consulter les avis publics", this.render(profile));
            confirmations.at(-1).resolve(0);
            await setImmediate();
            return queries.at(-1);
        },
        response(data = {}, status = 200) {
            const body = Buffer.from(JSON.stringify({
                success: true, reviewCount: 0, hasNextPage: false, hasOptedOut: false, reviews: [], ...data
            }));
            queries.at(-1).resolve({ status, body });
            return body;
        }
    };
}

test("registers ReviewDB as an opt-in portable setting and never fetches on profile render", async () => {
    const f = fixture(false);
    assert.ok(f.module);
    assert.equal(f.tab, undefined);
    assert.ok(portableSettingFields.some(field => field.plugin === "ReviewDB" && field.option === "enabled" && field.key === "reviewDbEnabled"));
    f.setEnabled(true);
    assert.equal(f.tab.title, "ReviewDB");
    assert.deepEqual(f.render(peer, alternate), []);
    const blocks = f.render(peer, null);
    assert.equal(f.queries.length, 0);
    assert.equal(f.confirmations.length, 0);
    f.click("Consulter les avis publics", blocks);
    f.click("Consulter les avis publics", blocks);
    assert.equal(f.confirmations.length, 1);
    assert.match(f.confirmations[0].spec.text, /transmis à ReviewDB/);
    f.confirmations[0].resolve(1);
    await setImmediate();
    assert.equal(f.queries.length, 0);
    f.setEnabled(false);
    assert.equal(f.removed(), 1);
    f.click("Consulter les avis publics", blocks);
    await setImmediate();
    assert.equal(f.confirmations.length, 1);
});

test("loads quoted public content as native literal text and pages with a single bounded request", async () => {
    const f = fixture();
    const first = await f.allow();
    assert.deepEqual({ url: first.url, options: first.options }, {
        url: path + peer + "/reviews?limit=6&offset=0&flags=2", options: { maxBytes: limit }
    });
    const data = f.response({
        reviewCount: 7, hasNextPage: true,
        reviews: [review("Bonjour **le monde** 🧪\nSuite", { replies: [{ comment: "métadonnées non affichées" }] }),
            review("Message système", { id: 9, type: 3 }), review(["contenu mal formé"])]
    });
    await setImmediate();
    assert.ok(data.every(byte => byte === 0));
    const page = f.pages[0];
    assert.deepEqual(page.sections.slice(0, 2), [
        { type: "text", text: "7 avis publics" },
        { type: "text", title: "Auteur local · ★ 4/5 · 2026-01-01", text: "Bonjour **le monde** 🧪\nSuite" }
    ]);
    assert.doesNotMatch(JSON.stringify(page), /Message système|métadonnées|mal formé|discordID/);

    f.click("Page suivante");
    f.click("Page suivante");
    assert.equal(f.confirmations.length, 1);
    assert.equal(f.queries.length, 2);
    assert.equal(f.queries.at(-1).url, path + peer + "/reviews?limit=6&offset=6&flags=2");
    const prefix = "A".repeat(998);
    f.response({ reviewCount: 7, reviews: [review(prefix + "🧪 texte après", { id: 7 })] });
    await setImmediate();
    assert.equal(page.revoked, true);
    assert.equal(f.pages.at(-1).sections[1].text, prefix + "…");
    f.click("Page suivante", page.sections);
    assert.equal(f.queries.length, 2);
    f.click("Page précédente");
    assert.equal(f.queries.at(-1).url, first.url);
    f.response({ hasOptedOut: true, hasNextPage: true, reviewCount: 9, reviews: [review("profil désinscrit")] });
    await setImmediate();
    assert.deepEqual(f.pages.at(-1).sections, [{ type: "text", text: "Ce profil n’accepte pas les avis ReviewDB." }]);
});

test("ignores stale confirmations, account-switched reads and native page callbacks after leaving the channel", async () => {
    const f = fixture();
    const initial = f.render();
    f.click("Consulter les avis publics", initial);
    f.render(alternate);
    f.confirmations.at(-1).resolve(0);
    await setImmediate();
    assert.equal(f.queries.length, 0);

    await f.allow();
    f.switchTo(alternate);
    f.switchTo(owner);
    const staleResponse = f.response({ reviewCount: 1, reviews: [review("stale")] });
    await setImmediate();
    assert.ok(staleResponse.every(byte => byte === 0));
    assert.deepEqual(f.pages, []);

    await f.allow();
    f.response({ reviewCount: 14, hasNextPage: true, reviews: [review("sûr")] });
    await setImmediate();
    const rendered = f.pages.at(-1);
    f.place.channelId = peer;
    f.sleeps.at(-1).resolve();
    await setImmediate();
    assert.ok(rendered.revoked);
    f.click("Page suivante", rendered.sections);
    f.click("Consulter les avis publics", initial);
    assert.equal(f.queries.length, 2);
    f.unload();
    assert.equal(f.removed(), 1);
});

test("fails closed on malformed or oversized responses and rate limits", async () => {
    const f = fixture();
    const reply = await f.allow();
    const huge = Buffer.alloc(limit + 1, 0x43);
    reply.resolve({ status: 200, body: huge });
    await setImmediate();
    assert.ok(huge.every(byte => byte === 0));
    assert.deepEqual(f.pages, []);
    assert.match(f.notices.at(-1), /Impossible/);
    await f.allow();
    f.response({}, 429);
    await setImmediate();
    assert.match(f.notices.at(-1), /limite les demandes/);
    assert.equal(f.queries.length, 2);
    await f.allow();
    f.response({ success: false, message: "message distant privé", reviews: [review("untrusted")] });
    await setImmediate();
    assert.deepEqual(f.pages, []);
    assert.doesNotMatch(f.notices.join(" "), /message distant|untrusted/);
});
