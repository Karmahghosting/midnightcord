/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerMessageLogger } from "../message-logger.mts";

const account = "123456789012345678";
const guild = "223456789012345678";
const channel = "323456789012345678";
const author = "423456789012345678";
const id = "523456789012345678";
const edited = "2026-12-12T10:00:00.000Z";
const later = "2026-12-12T11:00:00.000Z";

function fixture() {
    const hooks = new Map(), pages = [], replies = [], reads = [], notices = [], records = new Map();
    const settings = { messageLoggerEnabled: false };
    let place = { currentUserId: account, channelId: channel, guildId: guild };
    let onSwitch, onUnload, onChange, command, prompt, wake, readBarrier;
    const module = registerMessageLogger({
        gateway: { messageCreate: "create", messageUpdate: "edit", messageDelete: "delete", messageDeleteBulk: "bulk" },
        hook(signal, handler) { hooks.set(signal, handler.after); },
        settings: { define(schema) {
            assert.equal(schema.messageLoggerEnabled.default, false);
            onChange = schema.messageLoggerEnabled.onChange;
            return settings;
        } },
        commands: { register(spec) { command = spec; return () => { command = undefined; }; } },
        stores: { async sql(_query, _meta, cacheChannel, cacheMessage, user, selectedChannel, selectedGuild, messageId) {
            reads.push({ cacheChannel, cacheMessage, user, selectedChannel, selectedGuild, messageId });
            const snapshot = records.get(messageId) ?? { state: "absent" };
            if (readBarrier) await readBarrier;
            return [snapshot];
        } },
        ui: {
            currentPlace: () => ({ ...place }),
            showSheet(sheet) { const choice = Promise.withResolvers(); prompt = { sheet, decide: choice.resolve }; return choice.promise; },
            openRevocablePage(spec) {
                const shown = { ...spec, revoked: false, revoke() { this.revoked = true; } };
                pages.push(shown);
                return shown;
            },
            toast(value) { notices.push(value); }
        },
        sleep() { const later = Promise.withResolvers(); wake = later.resolve; return later.promise; },
        onAccountSwitch(listener) { onSwitch = listener; },
        onUnload(listener) { onUnload = listener; }
    });
    const tick = () => new Promise(resolve => setImmediate(resolve));
    const f = {
        module, pages, replies, reads, notices, tick,
        get prompt() { return prompt; },
        setEnabled(value) { settings.messageLoggerEnabled = value; onChange(); },
        switchTo(next) { place.currentUserId = next; onSwitch(next); },
        navigate(next) { place.channelId = next; wake?.(); },
        barrier(next) { readBarrier = next; },
        unload() { onUnload(); wake?.(); },
        makeRecord(content, stamp = null, messageId = id) {
            if (content === undefined) records.delete(messageId);
            else records.set(messageId, { state: "present", authorId: author, content, editedTimestamp: stamp });
        },
        emit(kind, payload = {}, ok = true) {
            hooks.get(kind)({ id, guild_id: guild, channel_id: channel, author: { id: author }, ...payload }, ok);
        },
        run(action, extra = {}) {
            return command.execute("", { ...place, currentUserId: null, subcommand: [action], reply: value => replies.push(value), ...extra });
        },
        async start() { f.setEnabled(true); f.run("demarrer"); prompt.decide(0); await tick(); }
    };
    return f;
}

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
