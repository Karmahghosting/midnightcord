/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import test from "node:test";

import { registerRichMagnetLinks } from "../rich-magnet-links.mts";

const messageId = "123456789012345678";
const accountId = "234567890123456789";
const nextAccount = "345678901234567890";
const v1 = "magnet:?xt=urn:btih:" + "A".repeat(40);
const v2 = "magnet:?xt=urn:btmh:1220" + "B".repeat(64);

function context(content, currentUserId = accountId) {
    return { messageId, currentUserId, message: { id: messageId, content } };
}

function fixture({ enabled = true, canCopy = true, choose = () => -1 } = {}) {
    let accessory, action, unload, switchAccount, spec;
    let updated = 0;
    let removed = 0;
    const settings = { richMagnetLinksEnabled: false };
    const copied = [];
    const choices = [];
    const module = registerRichMagnetLinks({
        settings: {
            define({ richMagnetLinksEnabled }) {
                spec = richMagnetLinksEnabled;
                settings.richMagnetLinksEnabled = spec.default;
                return settings;
            }
        },
        ui: {
            addMessageAccessory(options) {
                accessory = options;
                const remove = () => { removed++; };
                remove.update = () => { updated++; };
                return remove;
            },
            ...(canCopy && {
                addMessageAction(options) {
                    action = options;
                    return () => { removed++; };
                },
                async choose(options) { choices.push(options); return choose(); },
                copy(text) { copied.push(text); }
            })
        },
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { unload = handler; }
    }, { enabled });
    return {
        module, accessory, action, copied, choices, unload, switchAccount, spec,
        counts: () => ({ removed, updated }),
        toggle(value) { settings.richMagnetLinksEnabled = value; spec.onChange(); }
    };
}

test("is opt-in and shows decoded labels as plain native content", async () => {
    assert.equal(registerRichMagnetLinks({ ui: {}, settings: { define() { assert.fail(); } } }), undefined);
    const view = fixture({ enabled: false });
    const uri = v1 + "&dn=Image+du+projet%2B1";
    const row = context("Archive " + uri);
    assert.equal(view.module.title, "Liens magnet");
    assert.equal(view.spec.default, false);
    assert.equal(view.accessory.placement, "content");
    assert.equal(view.accessory.render(row), null);
    assert.equal(view.action.visible(row), false);
    await view.action.onPress(row);
    assert.deepEqual(view.copied, []);
    view.toggle(true);
    assert.deepEqual(view.accessory.render(row), { text: "Magnet · Image du projet+1" });
    assert.equal(view.action.visible(row), true);
    await view.action.onPress(row);
    assert.deepEqual(view.copied, [uri]);
    const noClipboard = fixture({ canCopy: false });
    assert.equal(noClipboard.action, undefined);
    assert.deepEqual(noClipboard.accessory.render(row), { text: "Magnet · Image du projet+1" });
});

test("deduplicates unchanged links, supports v1 and v2 hashes and copies the selected complete URI", async () => {
    const view = fixture({ choose: () => 1 });
    const first = v1 + "&dn=Archive+1";
    const second = v2 + "&dn=Archive+2&tr=https%3A%2F%2Ftracker.example.com%2Fannounce";
    const row = context([first, second, first].join("\n"));
    assert.deepEqual(view.accessory.render(row), { text: "Magnet · Archive 1 · Archive 2" });
    await view.action.onPress(row);
    assert.deepEqual(view.choices[0].options, ["1. Archive 1", "2. Archive 2"]);
    assert.deepEqual(view.copied, [second]);
    const hash32 = "magnet:?xt=urn%3Abtih%3A" + "B".repeat(32);
    assert.deepEqual(view.accessory.render(context(hash32)), { text: "Magnet · Nom inconnu" });
    assert.deepEqual(view.accessory.render(context(v1 + "&dn=%E0%80")), { text: "Magnet · Nom inconnu" });
});

test("ignores links nested in code, spoilers or Markdown and rejects invalid or mismatched content", async () => {
    const view = fixture();
    const hidden = [
        context(`\`${v1}\``),
        context("```text\n" + v1 + "\n```"),
        context("||" + v1 + "||"),
        context("||not a closing delimiter \\|| " + v1 + "||"),
        context("[label](" + v1 + ")"),
        context("<" + v1 + ">"),
        context("https://example.com/?u=" + v1),
        context("magnet:?dn=Nom seul"),
        context("magnet:?xt=urn:btih:not-a-hash"),
        context(v1 + "&dn=" + "a".repeat(4_096)),
        context(v1 + " ".repeat(32_001)),
        { ...context(v1), messageId: accountId },
        { messageId }
    ];
    for (const row of hidden) {
        assert.equal(view.accessory.render(row), null);
        assert.equal(view.action.visible(row), false);
        await view.action.onPress(row);
    }
    assert.deepEqual(view.copied, []);
});

test("does not copy from an old account, setting generation or unloaded choice", async () => {
    for (const stop of [
        view => view.switchAccount(nextAccount),
        view => { view.toggle(false); view.toggle(true); },
        view => view.unload()
    ]) {
        let resume;
        const view = fixture({ choose: () => new Promise(resolve => { resume = resolve; }) });
        const pending = view.action.onPress(context(v1 + "\n" + v2));
        assert.equal(view.choices.length, 1);
        stop(view);
        resume(0);
        await pending;
        assert.deepEqual(view.copied, []);
    }
    const removed = fixture();
    removed.unload();
    removed.unload();
    assert.deepEqual(removed.counts(), { removed: 2, updated: 0 });
});
