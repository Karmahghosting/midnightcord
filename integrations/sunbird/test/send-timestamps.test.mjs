/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import { registerSendTimestamps } from "../send-timestamps.mts";

const accountId = "123456789012345678";
const otherAccount = "234567890123456789";
const channelId = "345678901234567890";
const otherChannel = "456789012345678901";
const date = "2028-02-29 17:05";
const unix = Math.floor(new Date(2028, 1, 29, 17, 5).getTime() / 1000);

function fixture({ enabled = true, nativePages = true, nativeComposer = true, composerPicker, insert = async () => true } = {}) {
    const place = { currentUserId: accountId, channelId };
    const config = {};
    const composer = new Set();
    const notices = [], clipboard = [], writes = [], pages = [], replies = [];
    let activePage, schema, command, switchAccount, unload;
    const module = registerSendTimestamps({
        settings: { define(spec) {
            schema = spec;
            for (const [key, entry] of Object.entries(spec)) if (entry.type === "switch") config[key] = entry.default;
            return config;
        } },
        commands: { register(spec) { command = spec; } },
        ui: {
            ...(nativePages && { supportsRevocablePageInput: true, supportsRevocablePageOnClose: true }),
            currentPlace() { return { ...place }; },
            openRevocablePage(spec) {
                const page = { spec, revoked: false, revoke() {
                    if (page.revoked) return;
                    page.revoked = true;
                    if (activePage === page) activePage = undefined;
                    spec.onClose();
                } };
                activePage = page;
                pages.push(page);
                return page;
            },
            ...(nativeComposer && {
                addComposerButton(spec) { composer.add(spec); return () => composer.delete(spec); },
                async insertComposerForForeground(options) {
                    assert.equal(activePage, undefined);
                    writes.push(options);
                    return insert(options);
                }
            }),
            toast(value) { notices.push(value); },
            copy(value) { clipboard.push(value); }
        },
        onAccountSwitch(change) { switchAccount = change; },
        onUnload(stop) { unload = stop; }
    }, { enabled, composerPicker }, () => new Date(2027, 0, 1, 9));
    module.refresh?.();

    return {
        module, schema, place, composer, notices, clipboard, writes, pages, replies,
        change(key, value) { config[key] = value; schema[key].onChange?.(); },
        fill(value = date) { activePage.spec.sections.find(section => section.type === "input").onSubmit(value); },
        buttons(page = activePage) { return page.spec.sections.flatMap(section => section.buttons ?? []); },
        invoke(label, page = activePage) { return this.buttons(page).find(button => button.label.startsWith(label)).onPress(); },
        openCopy() { schema.sendTimestampsPickerOpen.onPress(); },
        openComposer(context = place) { [...composer][0].onPress(context); },
        runCommand(options) { command.execute("", { options, reply: value => replies.push(value) }); },
        switchTo(value) { place.currentUserId = value; switchAccount(value); },
        unload() { unload(); }
    };
}

test("previews all ten formats from the native composer and inserts into the same draft once", async () => {
    const f = fixture();
    assert.equal(f.schema.sendTimestampsComposerPicker.default, true);
    assert.equal([...f.composer][0].backpackId, "SendTimestamps");
    f.openComposer({ currentUserId: otherAccount, channelId });
    assert.deepEqual(f.pages, []);
    f.openComposer({ currentUserId: null, channelId: null });
    assert.equal(f.pages[0].spec.sections[0].initial, "2027-01-01 09:00");
    f.fill();
    assert.equal(f.pages[0].revoked, true);
    assert.equal(f.buttons().length, 11);
    f.invoke("Date courte et heure avec secondes");
    const preview = f.pages.at(-1);
    assert.deepEqual(preview.spec.sections.slice(0, 2), [
        { type: "text", text: "29/02/2028, 17:05:00" },
        { type: "code", text: `<t:${unix}:S>`, monospace: true }
    ]);
    assert.deepEqual(f.writes, []);
    f.invoke("Insérer dans le brouillon");
    f.invoke("Insérer dans le brouillon", preview);
    await setImmediate();
    assert.deepEqual(f.writes, [{ accountId, channelId, text: `<t:${unix}:S> ` }]);
    assert.deepEqual(f.clipboard, []);
});

test("copies an unformatted code from settings or Backpack without an open conversation", () => {
    const f = fixture({ nativeComposer: false });
    f.place.channelId = null;
    assert.equal(f.schema.sendTimestampsComposerPicker, undefined);
    f.openCopy();
    f.fill();
    f.invoke("Date longue et heure (par défaut)");
    assert.equal(f.pages.at(-1).spec.sections[1].text, `<t:${unix}>`);
    assert.equal(f.buttons().some(button => button.label === "Insérer dans le brouillon"), false);
    f.invoke("Copier l’horodatage");
    assert.deepEqual(f.clipboard, [`<t:${unix}>`]);
    f.module.module.buttons[0].onPress();
    assert.equal(f.pages.at(-1).spec.sections[0].type, "input");
});

test("rejects invalid calendar input and resets the revocable composer UI when settings change", () => {
    const f = fixture({ enabled: false });
    assert.equal(f.composer.size, 0);
    f.openCopy();
    assert.deepEqual(f.pages, []);
    f.change("sendTimestampsEnabled", true);
    f.openComposer();
    const bad = f.pages.at(-1);
    for (const value of ["2027-02-29 17:05", "2028-02-29 24:00", "2028-02-29 17:05\n", "1970-00-01 00:00"]) f.fill(value);
    assert.equal(f.pages.at(-1), bad);
    assert.match(f.notices.at(-1), /date et une heure/);
    f.fill();
    const choice = f.pages.at(-1);
    f.change("sendTimestampsComposerPicker", false);
    assert.equal(choice.revoked, true);
    assert.equal(f.composer.size, 0);
    f.invoke("Temps relatif", choice);
    assert.equal(f.pages.at(-1), choice);
    f.openCopy();
    f.change("sendTimestampsEnabled", false);
    assert.equal(f.pages.at(-1).revoked, true);
});

test("does not insert or copy from a stale native page and drops failed results from another place", async () => {
    const pending = Promise.withResolvers();
    const f = fixture({ insert: () => pending.promise });
    f.openComposer();
    f.fill();
    f.invoke("Temps relatif");
    const stale = f.pages.at(-1);
    f.place.channelId = otherChannel;
    f.invoke("Insérer dans le brouillon", stale);
    assert.deepEqual(f.writes, []);
    assert.equal(stale.revoked, true);

    f.openComposer();
    f.fill();
    f.invoke("Temps relatif");
    f.invoke("Insérer dans le brouillon");
    assert.deepEqual(f.writes, [{ accountId, channelId: otherChannel, text: `<t:${unix}:R> ` }]);
    const before = f.pages.length;
    f.switchTo(otherAccount);
    pending.resolve(false);
    await setImmediate();
    assert.equal(f.pages.length, before);

    f.openCopy();
    f.fill();
    f.invoke("Temps relatif");
    const closed = f.pages.at(-1);
    f.unload();
    f.invoke("Copier l’horodatage", closed);
    assert.deepEqual(f.clipboard, []);
    assert.equal(f.composer.size, 0);
});

test("after a failed native insertion leaves the confirmed code available to copy", async () => {
    const f = fixture({ insert: async () => false });
    f.openComposer();
    f.fill();
    f.invoke("Date courte ·");
    f.invoke("Insérer dans le brouillon");
    await setImmediate();
    assert.match(f.notices.at(-1), /brouillon/);
    f.invoke("Copier l’horodatage");
    assert.deepEqual(f.clipboard, [`<t:${unix}:d>`]);
});

test("the existing copy command and outgoing transform still work without native pages", () => {
    const f = fixture({ nativePages: false });
    assert.equal(f.module.refresh, undefined);
    assert.equal(f.schema.sendTimestampsPickerOpen, undefined);
    f.runCommand({ date });
    f.runCommand({ date, format: "s" });
    assert.deepEqual(f.clipboard, [`<t:${unix}:f>`, `<t:${unix}:s>`]);
    f.runCommand({ date: "2027-02-29 17:05" });
    assert.match(f.replies.at(-1), /date et une heure/);
    const expectedTime = Math.floor(new Date(2027, 0, 1, 11, 45).getTime() / 1000);
    assert.equal(f.module.transform("Vers `11:45` et ```\n`11:45`\n```"), `Vers <t:${expectedTime}:t> et \`\`\`\n\`11:45\`\n\`\`\``);
});
