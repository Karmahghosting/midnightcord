/*
 * Midnightcord port of FastPing.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import { registerFastPing } from "../fast-ping.mts";

const accountId = "123456789012345678";
const otherAccount = "234567890123456789";
const channelId = "345678901234567890";
const otherChannel = "456789012345678901";
const userId = "567890123456789012";
const mention = "<@" + userId + "> ";

function fixture({ enabled = true, trailingSpace, insert = async () => true, nativeClose = true, nativeDraft = true, panel } = {}) {
    const place = { currentUserId: accountId, channelId };
    const reads = [], notices = [], copies = [], pages = [], composer = new Set();
    const state = {};
    let activePage, settings, accountChanged, unload;
    const host = {
        settings: { define(schema) {
            settings = schema;
            for (const [key, spec] of Object.entries(schema)) state[key] = spec.default;
            return state;
        } },
        ui: {
            ...(panel && { supportsComposerPanelAnchor: true, showFloatingPanel: panel }),
            supportsRevocablePageInput: true,
            ...(nativeClose && { supportsRevocablePageOnClose: true }),
            currentPlace() { return { ...place }; },
            openRevocablePage(spec) {
                const page = { spec, revoked: false, revoke() {
                    if (this.revoked) return;
                    this.revoked = true;
                    if (activePage === this) activePage = undefined;
                    spec.onClose();
                } };
                pages.push(page);
                activePage = page;
                return page;
            },
            addComposerButton(options) { composer.add(options); return () => composer.delete(options); },
            ...(nativeDraft && { async insertComposerForForeground(options) {
                assert.equal(activePage, undefined, "dismiss the native form before the composer handoff");
                reads.push(options);
                return insert(options);
            } }),
            copy: text => copies.push(text),
            toast: notice => notices.push(notice)
        },
        onAccountSwitch(handler) { accountChanged = handler; },
        onUnload(handler) { unload = handler; }
    };
    const module = registerFastPing(host, { enabled, trailingSpace });
    module?.refresh();
    return {
        module, place, notices, copies, pages, composer, insertions: reads,
        get settings() { return settings; },
        change(key, value) { state[key] = value; settings[key].onChange(); },
        switchTo(value) { place.currentUserId = value; accountChanged(value); },
        unload() { unload(); },
        field(page = pages.at(-1)) { return page.spec.sections.find(section => section.type === "input"); },
        preview() { return pages.at(-1).spec.sections.find(section => section.type === "code").text; },
        action(label) { return pages.at(-1).spec.sections.find(section => section.type === "buttons").buttons.find(button => button.label === label).onPress; }
    };
}

test("FastPing only registers on the supported native page and foreground composer API, with native opt-in", () => {
    assert.equal(fixture({ nativeClose: false }).module, undefined);
    assert.equal(fixture({ nativeDraft: false }).settings, undefined);
    const f = fixture({ enabled: false });
    assert.equal(f.settings.fastPingEnabled.default, false);
    assert.equal(f.settings.fastPingTrailingSpace.default, true);
    f.settings.fastPingOpen.onPress();
    assert.equal(f.pages.length, 0);
    assert.match(f.notices.at(-1), /Active FastPing/);
    f.change("fastPingEnabled", true);
    assert.equal(f.composer.size, 1);
    f.change("fastPingEnabled", false);
    assert.equal(f.composer.size, 0);
});

test("the composer popover validates the ID as typed and only converts the current selection on click", async () => {
    let panel, closed = false;
    const f = fixture({ trailingSpace: false, panel(spec) {
        panel = spec;
        return { update(next) { panel = next; return true; }, close() { closed = true; } };
    } });
    [...f.composer][0].onPress(f.place);
    assert.equal(panel.anchor, "composer");
    const input = panel.sections[0].onInput;
    input(userId);
    const stale = panel.sections[1].buttons[0];
    assert.equal(stale.label, "Ping " + userId);
    input(userId + "!");
    assert.equal(panel.sections[1].type, "text");
    stale.onPress();
    assert.deepEqual(f.insertions, []);
    input(otherAccount);
    const button = panel.sections[1].buttons[0];
    button.onPress();
    button.onPress();
    await setImmediate();
    assert.equal(closed, true);
    assert.deepEqual(f.insertions, [{ accountId, channelId, text: "<@" + otherAccount + ">" }]);
    assert.deepEqual(f.pages, []);
});

test("the popover cannot insert after a channel change and falls back when no anchor is available", () => {
    let panel;
    const f = fixture({ panel(spec) {
        panel = spec;
        return { update(next) { panel = next; return true; }, close() {} };
    } });
    [...f.composer][0].onPress(f.place);
    panel.sections[0].onInput(userId);
    f.place.channelId = otherChannel;
    panel.sections[1].buttons[0].onPress();
    assert.deepEqual(f.insertions, []);
    const fallback = fixture({ panel() { throw new Error("not anchored"); } });
    [...fallback.composer][0].onPress(fallback.place);
    assert.equal(fallback.field().type, "input");
});

test("FastPing previews a valid mention from Settings before inserting into the original draft once", async () => {
    const f = fixture();
    f.settings.fastPingOpen.onPress();
    const input = f.pages.at(-1);
    f.field().onSubmit(" " + userId + " ");
    assert.equal(input.revoked, true);
    assert.equal(f.preview(), mention);
    assert.deepEqual(f.insertions, []);
    const insert = f.action("Insérer dans le brouillon");
    insert();
    insert();
    await setImmediate();
    assert.deepEqual(f.insertions, [{ accountId, channelId, text: mention }]);
    assert.deepEqual(f.copies, []);
});

test("FastPing exposes the same native editor from the composer and Backpack and preserves its trailing-space setting", async () => {
    const f = fixture({ trailingSpace: false });
    const composer = [...f.composer][0];
    assert.equal(composer.backpackId, "FastPing");
    assert.equal(typeof composer.icon, "string");
    composer.onPress({ currentUserId: otherAccount, channelId });
    assert.equal(f.pages.length, 0);
    composer.onPress({ currentUserId: null, channelId: null });
    f.field().onSubmit(userId);
    assert.equal(f.preview(), mention.trimEnd());
    f.action("Copier la mention")();
    assert.deepEqual(f.copies, [mention.trimEnd()]);
    f.action("Modifier l’identifiant")();
    assert.equal(f.field().initial, userId);
    f.change("fastPingTrailingSpace", true);
    f.module.buttons[0].onPress();
    f.field().onSubmit(userId);
    f.action("Insérer dans le brouillon")();
    await setImmediate();
    assert.equal(f.insertions[0].text, mention);
});

test("FastPing rejects arbitrary text, decorated mentions and out-of-range snowflakes", () => {
    const f = fixture();
    f.settings.fastPingOpen.onPress();
    const input = f.field();
    for (const bad of [userId + "\n", "0".repeat(18), "18446744073709551616", "<@&" + userId + ">",
        "<@" + userId + ">", "12", userId + " @" + "everyone", "   "]) input.onSubmit(bad);
    assert.equal(f.pages.length, 1);
    assert.deepEqual(f.insertions, []);
    assert.deepEqual(f.copies, []);
    assert.equal(f.notices.length, 8);
});

test("FastPing drops old input, preview and clipboard actions after changing channels, switching accounts or unloading", () => {
    const f = fixture();
    f.settings.fastPingOpen.onPress();
    const input = f.field();
    f.place.channelId = otherChannel;
    input.onSubmit(userId);
    assert.equal(f.pages.length, 1);
    assert.equal(f.pages[0].revoked, true);
    f.settings.fastPingOpen.onPress();
    f.field().onSubmit(userId);
    const staleInsert = f.action("Insérer dans le brouillon");
    const staleCopy = f.action("Copier la mention");
    f.switchTo(otherAccount);
    staleInsert();
    staleCopy();
    f.settings.fastPingOpen.onPress();
    const later = f.field();
    f.unload();
    assert.equal(f.composer.size, 0);
    later.onSubmit(userId);
    assert.equal(f.pages.length, 4);
    assert.equal(f.pages.at(-1).revoked, true);
    assert.deepEqual(f.insertions, []);
    assert.deepEqual(f.copies, []);
});

test("FastPing keeps a failed native insertion recoverable without reopening over another page", async () => {
    const failed = fixture({ insert: async () => false });
    failed.settings.fastPingOpen.onPress();
    failed.field().onSubmit(userId);
    failed.action("Insérer dans le brouillon")();
    await setImmediate();
    assert.equal(failed.pages.length, 3);
    assert.equal(failed.preview(), mention);
    assert.match(failed.notices.at(-1), /brouillon n’est pas accessible/);

    const outcome = Promise.withResolvers();
    const superseded = fixture({ insert: () => outcome.promise });
    superseded.settings.fastPingOpen.onPress();
    superseded.field().onSubmit(userId);
    superseded.action("Insérer dans le brouillon")();
    superseded.settings.fastPingOpen.onPress();
    outcome.resolve(false);
    await setImmediate();
    assert.equal(superseded.pages.length, 3);
    assert.equal(superseded.pages.at(-1).revoked, false);
    assert.deepEqual(superseded.notices, []);
});
