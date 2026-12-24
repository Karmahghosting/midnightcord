/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import { registerFriendCodes } from "../friend-codes.mts";

const account = "123456789012345678";
const otherAccount = "223456789012345678";
const route = "/users/@me/invites";
const expiry = "2026-12-17T17:14:00.000000+00:00";
const sampleCode = "Friend-X";
const hiddenContent = "response-private-fixture";

function invite(code = sampleCode, fields = {}) {
    return { type: 2, code, expires_at: expiry, uses: 1, max_uses: 5, inviter: { id: account }, ...fields };
}

function fixture({ enabled = true, routeAllowed = true, hasScopedRead = true, writes = {}, shortcuts = false } = {}) {
    const calls = [], pages = [], copies = [], notices = [], home = [];
    const placeAccount = account;
    let activeAccount = account;
    let now = Date.parse("2026-12-16T17:14:00Z");
    let schema, onSwitch, onUnload;
    const values = {};
    const module = registerFriendCodes({
        settings: { define(spec) {
            schema = spec;
            values.friendCodesEnabled = spec.friendCodesEnabled.default;
            return values;
        } },
        discord: {
            ...writes,
            foregroundUser: () => activeAccount,
            canReadForForeground(path) { assert.equal(path, route); return routeAllowed; },
            ...(hasScopedRead && { getForForeground(...args) {
                const pending = Promise.withResolvers();
                calls.push({ args, pending });
                return pending.promise;
            } })
        },
        ui: {
            ...(shortcuts && { addServerListButton(button) {
                if (shortcuts === "unsupported") throw new Error("unsupported");
                home.push(button);
                return () => home.splice(home.indexOf(button), 1);
            } }),
            currentPlace: () => ({ currentUserId: placeAccount, channelId: null }),
            supportsRevocablePageOnClose: true,
            openRevocablePage(options) {
                const page = { ...options, revoked: false };
                pages.push(page);
                return { revoke() {
                    if (page.revoked) return;
                    page.revoked = true;
                    options.onClose();
                } };
            },
            copy: text => copies.push(text),
            toast: text => notices.push(text)
        },
        onAccountSwitch(fn) { onSwitch = fn; },
        onUnload(fn) { onUnload = fn; }
    }, { enabled }, () => now);
    return {
        module, schema, calls, pages, copies, notices, home,
        open() { schema.friendCodesOpen.onPress(); },
        setEnabled(value) { values.friendCodesEnabled = value; schema.friendCodesEnabled.onChange(); },
        advance(ms) { now += ms; },
        switchTo(id, emit = true) {
            activeAccount = id;
            if (emit) onSwitch(id);
        },
        unload() { onUnload(); },
        button(label, page = pages.at(-1), index = 0) {
            const button = page.sections.flatMap(section => section.buttons ?? []).filter(button => button.label === label)[index];
            assert.ok(button, "Unknown button " + label);
            return button;
        },
        async answer(body, status = 200) {
            const text = typeof body === "function" ? body : () => JSON.stringify(body);
            calls.at(-1).pending.resolve({ status, ok: status === 200, text });
            await setImmediate();
        }
    };
}

test("registers an opt-in settings button and Backpack action only with the channel-independent scoped read", () => {
    assert.equal(fixture({ routeAllowed: false }).module, undefined);
    assert.equal(fixture({ hasScopedRead: false }).module, undefined);
    const f = fixture({ enabled: false });
    assert.equal(f.module.enabledSetting, "friendCodesEnabled");
    assert.equal(f.schema.friendCodesOpen.onPress, f.module.buttons[0].onPress);
    f.open();
    assert.deepEqual(f.calls, []);
    f.setEnabled(true);
    assert.deepEqual(f.calls, []);
    f.module.buttons[0].onPress();
    f.open();
    assert.deepEqual(f.calls.map(({ args }) => args), [[account, route]]);
    assert.equal(f.pages[0].title, "Mes codes d’ami");
    assert.deepEqual(f.copies, []);
});

test("the Home shortcut follows opt-in and account changes, and only reads on a current press", async () => {
    const f = fixture({ shortcuts: true, enabled: false });
    assert.equal(f.home.length, 0);
    f.setEnabled(true);
    const first = f.home[0];
    assert.equal(first.label, "Mes codes d’ami");
    f.switchTo(otherAccount);
    first.onPress();
    assert.deepEqual(f.calls, []);
    assert.equal(f.home.length, 1);
    const second = f.home[0];
    second.onPress();
    assert.deepEqual(f.calls[0].args, [otherAccount, route]);
    f.setEnabled(false);
    await f.answer(() => assert.fail("disabled"));
    assert.equal(f.home.length, 0);
    f.setEnabled(true);
    second.onPress();
    const last = f.home[0];
    f.unload();
    last.onPress();
    assert.equal(f.home.length, 0);
    assert.equal(f.calls.length, 1);
});

test("unavailable Home button leaves settings and Backpack access intact", () => {
    const f = fixture({ shortcuts: "unsupported" });
    assert.equal(f.home.length, 0);
    f.module.buttons[0].onPress();
    assert.deepEqual(f.calls[0].args, [account, route]);
});

test("displays only valid own friend invites, expiry and uses", async () => {
    const f = fixture();
    f.open();
    await f.answer([
        invite(sampleCode, { secret: hiddenContent, channel: { id: otherAccount } }),
        invite("no-expiry", { expires_at: null, uses: 2, max_uses: 0 }),
        invite("guild", { type: 0 }), invite("group", { type: 1 }),
        invite("foreign", { inviter: { id: otherAccount } }), invite("anonymous", { inviter: undefined }),
        invite("slash/code"), invite("newline\n"),
        invite("spent", { uses: 5 }), invite("past", { expires_at: "2026-12-16T16:00:00Z" }),
        invite("invalid-date", { expires_at: "2027-02-29T17:30:00Z" }), invite("invalid-count", { uses: 0.1 })
    ]);
    assert.equal(f.pages[0].revoked, true);
    assert.deepEqual(f.pages[1].sections.filter(section => section.type === "text"), [
        { type: "text", title: sampleCode, text: "Expire dans 1 jour (2026-12-17 à 17:14 UTC) · 1/5 utilisations" },
        { type: "text", title: "no-expiry", text: "Sans expiration · 2 utilisations · sans limite" }
    ]);
    assert.equal(f.pages[1].sections.at(-1).title, "2 codes actifs");
    assert.doesNotMatch(JSON.stringify(f.pages), /response-private-fixture|223456789012345678/);
    assert.deepEqual(f.copies, []);
});

test("copy re-reads the exact account list and copies only the chosen valid URL", async () => {
    const f = fixture();
    f.open();
    await f.answer([invite(), invite("another")]);
    const page = f.pages.at(-1);
    const chosen = f.button("Copier le lien", page, 1);
    chosen.onPress();
    chosen.onPress();
    assert.deepEqual(f.copies, []);
    assert.deepEqual(f.calls.map(({ args }) => args), [[account, route], [account, route]]);
    await f.answer([invite("another", { uses: 2 }), invite()]);
    assert.deepEqual(f.copies, ["https://discord.gg/another"]);
    assert.deepEqual(f.notices, ["Lien d’invitation copié."]);
    assert.match(f.pages.at(-1).sections[0].text, /2\/5 utilisations/u);
    chosen.onPress();
    assert.equal(f.calls.length, 2);
});

test("expiry, revocation or exhaustion on a fresh read prevents copying", async t => {
    for (const reason of ["expired", "revoked", "exhausted"]) await t.test(reason, async () => {
        const f = fixture();
        f.open();
        await f.answer([invite()]);
        f.button("Copier le lien").onPress();
        if (reason === "expired") f.advance(86_400_000);
        await f.answer(reason === "revoked" ? [] : [invite(sampleCode, reason === "exhausted" ? { uses: 5 } : {})]);
        assert.deepEqual(f.copies, []);
        assert.deepEqual(f.notices, ["Ce code d’ami n’est plus actif."]);
        assert.deepEqual(f.pages.at(-1).sections[0], { type: "text", text: "Aucun code d’ami actif disponible." });
        assert.equal(f.pages.at(-1).sections.at(-1).title, "0 codes actifs");
    });
});

test("rejects prior-page results on close, account change, toggle or unload", async t => {
    for (const reason of ["close loading", "close copy", "session changed", "account returned", "toggle", "unload"]) {
        await t.test(reason, async () => {
            const f = fixture();
            f.open();
            if (reason !== "close loading") {
                await f.answer([invite()]);
                f.button("Copier le lien").onPress();
            }
            const previous = f.pages.at(-1);
            const pageCount = f.pages.length;
            if (reason.startsWith("close")) previous.onClose();
            if (reason === "session changed") f.switchTo(otherAccount, false);
            if (reason === "account returned") { f.switchTo(otherAccount); f.switchTo(account); }
            if (reason === "toggle") f.setEnabled(false);
            if (reason === "unload") f.unload();
            await f.answer(() => assert.fail("A revoked response body must not be read"));
            assert.equal(previous.revoked, true);
            assert.equal(f.pages.length, pageCount);
            assert.deepEqual(f.copies, []);
            assert.deepEqual(f.notices, []);
        });
    }
});

test("pages through a bounded list locally and ignores the replaced page's close callback", async () => {
    const f = fixture();
    f.open();
    await f.answer(Array.from({ length: 7 }, (_, index) => invite("invite-" + (index + 1))));
    const first = f.pages.at(-1);
    assert.equal(first.sections.at(-1).title, "7 codes actifs · Page 1/2");
    f.button("Page suivante").onPress();
    assert.equal(f.pages.at(-1).sections.at(-1).title, "7 codes actifs · Page 2/2");
    first.onClose();
    assert.equal(f.pages.at(-1).revoked, false);
    assert.deepEqual(f.pages.at(-1).sections.filter(section => section.type === "text").map(section => section.title),
        ["invite-6", "invite-7"]);
    assert.equal(f.calls.length, 1);
    f.button("Copier le lien", first).onPress();
    assert.equal(f.calls.length, 1);
    f.button("Page précédente").onPress();
    assert.equal(f.pages.at(-1).sections[0].title, "invite-1");
    assert.equal(f.calls.length, 1);
});

test("refresh recalculates remaining time, drops inactive codes and clamps the current page without copying", async () => {
    const f = fixture();
    f.open();
    await f.answer(Array.from({ length: 6 }, (_, index) => invite("invite-" + (index + 1))));
    f.button("Page suivante").onPress();
    const refresh = f.button("Actualiser");
    f.advance(86_400_000 - 59_000);
    refresh.onPress();
    refresh.onPress();
    assert.equal(f.calls.length, 2);
    await f.answer([invite(), invite("spent", { uses: 5 })]);
    assert.match(f.pages.at(-1).sections[0].text, /Expire dans moins d’une minute/u);
    assert.equal(f.pages.at(-1).sections.at(-1).title, "1 code actif");
    refresh.onPress();
    assert.equal(f.calls.length, 2);
    f.advance(60_000);
    f.button("Actualiser").onPress();
    await f.answer([invite()]);
    assert.equal(f.pages.at(-1).sections.at(-1).title, "0 codes actifs");
    assert.deepEqual(f.copies, []);
});

test("bounds parsing and page output, and keeps service errors out of the interface", async t => {
    for (const [label, body, status] of [
        ["too many rows", Array.from({ length: 51 }, (_, index) => invite("too-many-" + index)), 200],
        ["oversized body", () => " ".repeat(32 * 1024 + 1), 200],
        ["duplicate active codes", [invite(), invite()], 200],
        ["malformed JSON", () => hiddenContent, 200],
        ["wrong response shape", { response: hiddenContent }, 200],
        ["rate limited", () => assert.fail("Error body must not be read"), 429]
    ]) await t.test(label, async () => {
        const f = fixture();
        f.open();
        await f.answer(body, status);
        const shown = f.pages.at(-1);
        assert.deepEqual(shown.sections.map(section => section.type), ["text"]);
        assert.match(shown.sections[0].text, status === 429 ? /limite la consultation/u : /Impossible de consulter/u);
        assert.doesNotMatch(JSON.stringify(shown), /response-private-fixture|Friend-X/u);
        assert.deepEqual(f.copies, []);
    });
});

test("creates once from an empty list, verifies by reading the same account and never copies silently", async () => {
    const writes = [];
    const f = fixture({ writes: { async createFriendInviteForForeground(id) { writes.push(id); return true; } } });
    f.open();
    await f.answer([]);
    const button = f.button("Créer un code");
    button.onPress();
    button.onPress();
    await setImmediate();
    assert.deepEqual(writes, [account]);
    assert.deepEqual(f.calls[1].args, [account, route]);
    await f.answer([invite()]);
    assert.match(f.notices.at(-1), /créé/);
    assert.ok(f.button("Copier le lien"));
    assert.deepEqual(f.copies, []);
});

test("cancel and stale button cannot revoke; changed codes require a fresh confirmation", async () => {
    const writes = [];
    const f = fixture({ writes: { async revokeFriendInvitesForForeground(id) { writes.push(id); return true; } } });
    f.open();
    await f.answer([invite()]);
    f.button("Révoquer tous les codes").onPress();
    const stale = f.button("Confirmer la révocation");
    f.button("Annuler").onPress();
    stale.onPress();
    assert.equal(f.calls.length, 1);
    f.button("Révoquer tous les codes").onPress();
    f.button("Confirmer la révocation").onPress();
    await f.answer([invite("changed")]);
    assert.deepEqual(writes, []);
    assert.match(f.notices.at(-1), /changé/);
    f.button("Révoquer tous les codes").onPress();
    const confirm = f.button("Confirmer la révocation");
    confirm.onPress();
    confirm.onPress();
    await f.answer([invite("changed")]);
    assert.deepEqual(writes, [account]);
    assert.equal(f.calls.length, 4);
    await f.answer([]);
    assert.match(f.notices.at(-1), /révoqués/);
    assert.match(f.pages.at(-1).sections[0].text, /Aucun code/);
});

test("a switch, close, disable or unload during the last read cancels revocation", async () => {
    for (const stop of [f => f.switchTo(otherAccount, false), f => f.pages.at(-1).onClose(), f => f.setEnabled(false), f => f.unload()]) {
        let calls = 0;
        const f = fixture({ writes: { async revokeFriendInvitesForForeground() { calls++; return true; } } });
        f.open();
        await f.answer([invite()]);
        f.button("Révoquer tous les codes").onPress();
        f.button("Confirmer la révocation").onPress();
        stop(f);
        await f.answer([invite()]);
        assert.equal(calls, 0);
    }
});

test("ambiguous create results never replay a write or display private errors", async () => {
    for (const result of [true, false, new Error(hiddenContent)]) {
        let calls = 0;
        const f = fixture({ writes: { async createFriendInviteForForeground() {
            calls++;
            if (result instanceof Error) throw result;
            return result;
        } } });
        f.open();
        await f.answer([]);
        f.button("Créer un code").onPress();
        await setImmediate();
        await f.answer([]);
        assert.equal(calls, 1);
        assert.match(f.notices.at(-1), /Impossible de confirmer/);
        assert.ok(!JSON.stringify(f.notices).includes(hiddenContent));
    }
});
