/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import test from "node:test";

import { registerBetterBanReasons } from "../better-ban-reasons.mts";

const owner = "10000000000000001", other = "10000000000000002", user = "10000000000000003";
const channel = "10000000000000004", guild = "10000000000000005";
const menu = { target: "user", id: user, userId: user, currentUserId: owner };
const prefix = "midnightcord.better-ban-reasons.v1:";

function fixture({ enabled = true, without, brokenCopy = false } = {}) {
    const store = new Map(), pages = [], notices = [], copies = [], reads = [];
    const site = { currentUserId: owner, channelId: channel, guildId: guild };
    const state = { foreground: owner, removed: false, fail: false };
    let schema, action, unload, switchAccount;
    const host = {
        settings: { define(spec) {
            schema = spec;
            state.betterBanReasonsEnabled = spec.betterBanReasonsEnabled.default;
            return state;
        } },
        discord: { foregroundUser: () => state.foreground },
        storage: {
            get(key) { reads.push(key); return structuredClone(store.get(key)); },
            set(key, data) {
                if (state.fail) throw new Error("PRIVATE FAILURE");
                store.set(key, structuredClone(data));
            }
        },
        ui: {
            currentPlace: () => ({ ...site }),
            supportsRevocablePageInput: true,
            supportsRevocablePageOnClose: true,
            addMenuAction(spec) { action = spec; return () => { state.removed = true; }; },
            openRevocablePage(spec) {
                const page = { ...spec, closed: false, revoke() { this.closed = true; spec.onClose(); } };
                pages.push(page);
                return page;
            },
            copy(text) {
                if (brokenCopy) throw new Error(text);
                copies.push(text);
            },
            toast: text => notices.push(text)
        },
        onAccountSwitch(fn) { switchAccount = fn; },
        onUnload(fn) { unload = fn; }
    };
    if (without) delete host.ui[without];
    const module = registerBetterBanReasons(host, { enabled });
    const page = () => pages.at(-1);
    const buttons = label => page().sections.flatMap(row => row.buttons ?? []).filter(button => button.label === label);
    const input = () => page().sections.find(row => row.type === "input");
    const manage = () => schema.betterBanReasonsManage.onPress();
    const submit = text => input().onSubmit(text);
    return {
        module, action, pages, state, store, copies, reads, notices, site, schema, page, buttons, input, manage, submit,
        press: (label, index = 0) => buttons(label)[index].onPress(),
        add(text) { manage(); submit(text); },
        open(context = menu) { action.visible(context); action.onPress(context); },
        switchTo(id) { site.currentUserId = state.foreground = id; switchAccount(id); },
        toggle(value) { state.betterBanReasonsEnabled = value; schema.betterBanReasonsEnabled.onChange(); },
        unload: () => unload()
    };
}

test("BetterBanReasons requires revocable input, safe account context, clipboard and explicit activation", () => {
    for (const without of ["currentPlace", "supportsRevocablePageOnClose", "supportsRevocablePageInput", "openRevocablePage", "copy", "addMenuAction"])
        assert.equal(fixture({ without }).module, undefined);
    const f = fixture({ enabled: false });
    f.manage();
    assert.equal(f.action.visible(menu), false);
    assert.deepEqual(f.reads, []);
    f.toggle(true);
    for (const wrong of [{ target: "channel" }, { id: owner, userId: owner }, { userId: other }, { currentUserId: other }])
        assert.equal(f.action.visible({ ...menu, ...wrong }), false);
    f.action.onPress(menu);
    f.action.visible(menu);
    f.action.onPress({ ...menu, id: other, userId: other });
    f.site.guildId = null;
    f.open();
    f.site.guildId = guild;
    f.state.foreground = other;
    f.manage();
    f.open();
    assert.deepEqual(f.reads, []);
    assert.deepEqual(f.pages, []);
});

test("local editor adds, edits, confirms removal and exposes only a switch and button to portable settings", () => {
    const f = fixture();
    f.add(" Motif privé ");
    f.submit("Autre motif");
    assert.deepEqual(Object.keys(f.schema), ["betterBanReasonsEnabled", "betterBanReasonsManage"]);
    assert.deepEqual(f.store.get(prefix + owner), { owner, reasons: ["Motif privé", "Autre motif"] });
    f.press("Modifier");
    assert.equal(f.input().initial, "Motif privé");
    f.submit("Nouvelle version");
    f.press("Modifier", 1);
    f.press("Supprimer…");
    f.press("Annuler");
    assert.equal(f.store.get(prefix + owner).reasons.length, 2);
    f.press("Modifier", 1);
    f.press("Supprimer…");
    f.press("Supprimer");
    assert.deepEqual(f.store.get(prefix + owner).reasons, ["Nouvelle version"]);
    assert.deepEqual(f.copies, []);
    assert.doesNotMatch(JSON.stringify([f.schema, f.action, f.notices]), /Motif privé|Nouvelle version/);
});

test("menu previews local reasons and copies exactly one selected text on explicit press", () => {
    const f = fixture();
    f.add("Premier motif");
    f.submit("Second motif");
    f.open();
    assert.deepEqual(f.copies, []);
    assert.equal(f.input(), undefined);
    assert.deepEqual(f.page().sections.filter(row => row.type === "code").map(row => row.text), ["Premier motif", "Second motif"]);
    const copy = f.buttons("Copier")[1].onPress;
    copy();
    copy();
    assert.deepEqual(f.copies, ["Second motif"]);
    assert.equal(f.page().closed, true);
    assert.ok(!JSON.stringify([...f.store]).includes(user));
    assert.deepEqual(f.notices, ["Motif copié."]);
});

test("account, guild, channel, close, disable and unload boundaries revoke callbacks", () => {
    for (const change of [
        f => f.switchTo(other), f => { f.site.guildId = other; }, f => { f.site.channelId = other; },
        f => { f.state.foreground = null; }, f => f.page().onClose(), f => f.toggle(false), f => f.unload()
    ]) {
        const f = fixture();
        f.add("Confidentiel");
        f.open();
        const copy = f.buttons("Copier")[0].onPress;
        change(f);
        copy();
        assert.deepEqual(f.copies, []);
    }
    const f = fixture();
    f.add("Premier compte");
    const stale = f.input().onSubmit;
    f.switchTo(other);
    stale("Écriture tardive");
    f.add("Deuxième compte");
    assert.deepEqual(f.store.get(prefix + owner).reasons, ["Premier compte"]);
    assert.deepEqual(f.store.get(prefix + other).reasons, ["Deuxième compte"]);
    f.unload();
    assert.equal(f.state.removed, true);
    assert.equal(f.page().closed, true);
});

test("corruption, stale writes and failed clipboard accesses never leak or replace prior entries", () => {
    const f = fixture({ brokenCopy: true });
    f.add("Confidentiel");
    f.open();
    f.press("Copier");
    assert.deepEqual(f.copies, []);
    f.manage();
    f.state.fail = true;
    f.submit("Autre");
    assert.deepEqual(f.store.get(prefix + owner).reasons, ["Confidentiel"]);
    f.state.fail = false;
    f.manage();
    f.store.get(prefix + owner).reasons[0] = "Modifié ailleurs";
    f.submit("Conflit");
    assert.deepEqual(f.store.get(prefix + owner).reasons, ["Modifié ailleurs"]);
    const count = f.pages.length;
    for (const bad of [{ owner: other, reasons: ["Confidentiel"] }, null, { owner, reasons: ["Confidentiel", null] }]) {
        f.store.set(prefix + owner, bad);
        f.open();
        f.manage();
        assert.equal(f.pages.length, count);
        assert.equal(f.store.get(prefix + owner), bad);
    }
    assert.doesNotMatch(JSON.stringify(f.notices), /Confidentiel|PRIVATE|Conflit|Modifié/);
});

test("one-line validation, bounded reasons and pagination preserve exact choices", () => {
    const f = fixture();
    f.manage();
    for (const bad of [" ", "a\nb", "a\u202eb", "a\u0000", "\ud800", "A".repeat(513), "\u200d", 3]) f.submit(bad);
    assert.equal(f.store.size, 0);
    for (let i = 0; i < 32; i++) f.submit("Motif " + i);
    assert.equal(f.input(), undefined);
    f.open();
    f.press("Page suivante");
    f.press("Copier", 2);
    assert.deepEqual(f.copies, ["Motif 7"]);
});

test("duration hints follow edits and removals, never touching clipboard text or Discord", () => {
    const f = fixture();
    f.add("Premier");
    f.submit("Deuxième");
    f.press("Modifier", 1);
    f.press("Période de suppression…");
    f.press("Ne rien supprimer");
    f.press("Modifier", 1);
    f.submit("Mis à jour");
    f.press("Modifier");
    f.press("Supprimer…");
    f.press("Supprimer");
    assert.deepEqual(f.store.get(prefix + owner), { owner, reasons: ["Mis à jour"], deleteSeconds: [0] });
    f.open();
    f.press("Copier");
    assert.deepEqual(f.copies, ["Mis à jour"]);
    assert.match(f.notices.at(-1), /Ne rien supprimer/);
    f.manage();
    f.press("Modifier");
    f.press("Période de suppression…");
    f.press("7 derniers jours");
    assert.deepEqual(f.store.get(prefix + owner).deleteSeconds, [604800]);
});

test("one-off reasons are validated and copied without storage or a stale callback", () => {
    const f = fixture();
    f.open();
    f.press("Motif libre…");
    f.submit("a\nb");
    assert.deepEqual(f.copies, []);
    f.submit(" Ponctuel ");
    assert.deepEqual(f.copies, ["Ponctuel"]);
    assert.equal(f.store.size, 0);
    f.open();
    f.press("Motif libre…");
    const submit = f.input().onSubmit;
    f.switchTo(other);
    submit("Tardif");
    assert.deepEqual(f.copies, ["Ponctuel"]);
});

test("invalid or concurrently edited durations fail closed", () => {
    const f = fixture();
    f.add("Privé");
    f.open();
    const stale = f.buttons("Copier")[0].onPress;
    const row = f.store.get(prefix + owner);
    row.deleteSeconds = [3600];
    stale();
    assert.deepEqual(f.copies, []);
    const count = f.pages.length;
    for (const invalid of [[], [null, 0], ["3600"], [-1], [1], null]) {
        row.deleteSeconds = invalid;
        f.open();
        assert.equal(f.pages.length, count);
    }
});
