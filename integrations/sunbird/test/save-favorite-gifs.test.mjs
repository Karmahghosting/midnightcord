/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";

import { readSunbirdGifSelection } from "../gif-teams-client.mts";
import { registerSaveFavoriteGifs } from "../save-favorite-gifs.mts";

const owner = "222222222222222221";
const other = "222222222222222222";
const cat = "https://tenor.com/view/cat-101";
const dog = "https://giphy.com/gifs/dog-102?ref=gif";
const now = () => Date.UTC(2026, 11, 11);

function fixture({
    defaults = { enabled: true }, read = async () => [{ url: cat }],
    download = async () => "saved", platform = "windows", nativeSave = true, nativeToast = true, commandApi = true
} = {}) {
    let command, accountSwitch, unload, schema, removed = false;
    const accounts = { foreground: owner, native: owner };
    const settings = { saveFavoriteGifsEnabled: false, saveFavoriteGifsShowToolboxButton: false };
    const replies = [], toasts = [], reads = [], offers = [];
    const host = {
        platform,
        settings: { define(spec) {
            schema = spec;
            for (const [k, field] of Object.entries(spec)) settings[k] = field.default;
            return settings;
        } },
        commands: commandApi ? { register(spec) { command = spec; return () => { removed = true; }; } } : undefined,
        ui: {
            currentPlace: () => ({ currentUserId: accounts.foreground }),
            ...(nativeToast && { toast: value => toasts.push(value) }),
            ...(nativeSave && { async offerFileDownload(file) {
                offers.push({ ...file, snapshot: file.data.slice() });
                return await download(file);
            } })
        },
        discord: {
            async me() { reads.push("me"); return { id: accounts.native }; },
            async favoriteGifs() { reads.push("favorites"); return await read(); }
        },
        onAccountSwitch(handler) { accountSwitch = handler; },
        onUnload(handler) { unload = handler; }
    };
    const module = registerSaveFavoriteGifs(host, defaults, now);
    return {
        module, command, accounts, replies, toasts, reads, offers, settings,
        exportSetting: schema?.saveFavoriteGifsExport,
        get removed() { return removed; },
        set(key, value) { settings[key] = value; schema[key].onChange?.(); },
        switchTo(id) { accountSwitch(id); accounts.foreground = accounts.native = id; },
        unload,
        async execute(id = owner) {
            await command?.execute("", { currentUserId: id, reply: text => replies.push(text) });
        }
    };
}

test("exports native ordered public GIF links in the Classic format, directly consumable by Teams", async () => {
    const f = fixture({ read: async () => [
        { url: cat, src: "https://media.tenor.com/test/cat.gif", width: 100, height: 100 },
        { url: dog },
        { url: cat + "#duplicate" },
        { url: "https://cdn.discordapp.com/attachments/222222222222222240/222222222222222241/a.gif?ex=ffff&hm=secret" },
        { url: "http://127.0.0.1/a.gif" }
    ] });
    assert.equal(f.command.name, "midnightcord-exporter-gifs");
    await f.execute(null);
    assert.deepEqual(f.reads, ["me", "favorites", "me"]);
    assert.equal(f.offers[0].filename, "favorite-gifs-2026-12-11.txt");
    const { data, snapshot } = f.offers[0];
    assert.equal(new TextDecoder().decode(snapshot), cat + "\n" + dog);
    assert.deepEqual(readSunbirdGifSelection({ data: snapshot }), [cat, dog]);
    assert.ok(data.every(value => value === 0));
    assert.deepEqual(f.replies, ["2 GIF favoris exportés. 3 liens ignorés."]);
});

test("only registers on a supported host and only reads the foreground account after opting in", async () => {
    for (const options of [{ nativeSave: false }, { platform: "linux" }]) {
        const f = fixture(options);
        assert.equal(f.module, undefined);
        assert.equal(f.command, undefined);
    }
    const disabled = fixture({ defaults: {} });
    await disabled.execute();
    assert.deepEqual(disabled.reads, []);
    assert.deepEqual(disabled.offers, []);
    assert.match(disabled.replies[0], /Active l’export/);
    const f = fixture();
    await f.execute(other);
    assert.deepEqual(f.reads, []);
    f.accounts.foreground = null;
    await f.execute(null);
    assert.deepEqual(f.reads, []);
    f.accounts.foreground = owner;
    f.accounts.native = other;
    await f.execute(owner);
    assert.deepEqual(f.reads, ["me"]);
    assert.deepEqual(f.offers, []);
    assert.deepEqual(f.replies, ["Impossible d’exporter les GIF favoris."]);
});

test("exports from native settings without commands or a Backpack shortcut", async () => {
    const f = fixture({ commandApi: false, defaults: { enabled: false, showToolboxButton: false } });
    assert.ok(f.module);
    assert.equal(f.command, undefined);
    assert.equal(f.module.buttons, undefined);
    assert.equal(f.exportSetting.type, "button");
    f.exportSetting.onPress();
    assert.match(f.toasts.at(-1), /Active l’export/);
    assert.deepEqual(f.reads, []);

    f.set("saveFavoriteGifsEnabled", true);
    f.accounts.foreground = null;
    f.exportSetting.onPress();
    assert.match(f.toasts.at(-1), /compte Discord actif est indisponible/);
    assert.deepEqual(f.reads, []);

    f.accounts.foreground = owner;
    f.exportSetting.onPress();
    await setImmediate();
    assert.equal(f.module.buttons, undefined);
    assert.equal(f.offers[0].filename, "favorite-gifs-2026-12-11.txt");
    assert.equal(new TextDecoder().decode(f.offers[0].snapshot), cat);
    assert.ok(f.offers[0].data.every(byte => byte === 0));
    assert.deepEqual(f.reads, ["me", "favorites", "me"]);
    assert.equal(f.toasts.at(-1), "1 GIF favori exporté.");
});

test("keeps the existing command and hides the settings export on a host without native status feedback", async () => {
    const f = fixture({ nativeToast: false });
    assert.equal(f.exportSetting, undefined);
    assert.equal(f.module.buttons, undefined);
    await f.execute();
    assert.equal(f.replies.at(-1), "1 GIF favori exporté.");
    assert.equal(fixture({ commandApi: false, nativeToast: false }).module, undefined);
});

test("abandons pending reads when switching account, disabling the module or unloading it", async () => {
    for (const invalidate of [
        f => f.switchTo(other),
        f => { f.accounts.foreground = other; },
        f => f.set("saveFavoriteGifsEnabled", false),
        f => f.unload()
    ]) {
        let settle;
        const f = fixture({ read: () => new Promise(resolve => { settle = resolve; }) });
        const pending = f.execute();
        await setImmediate();
        invalidate(f);
        settle([{ url: cat }]);
        await pending;
        assert.deepEqual(f.offers, []);
        assert.deepEqual(f.replies, []);
    }
    let finish;
    const f = fixture({ download: () => new Promise(resolve => { finish = resolve; }) });
    const pending = f.execute();
    await setImmediate();
    f.switchTo(other);
    finish("saved");
    await pending;
    assert.deepEqual(f.replies, []);
    assert.ok(f.offers[0].data.every(value => value === 0));
    f.unload();
    assert.equal(f.removed, true);
});

test("honors the byte limit, and reports empty, cancelled and existing destinations accurately", async () => {
    const long = "x".repeat(1_750);
    const large = fixture({ read: async () => Array.from({ length: 5_000 }, (_, i) => ({ url: `https://tenor.com/view/${long}-${i}` })) });
    await large.execute();
    assert.deepEqual(large.offers, []);
    assert.match(large.replies[0], /8 Mio/);
    const empty = fixture({ read: async () => [] });
    await empty.execute();
    assert.deepEqual(empty.offers, []);
    assert.match(empty.replies[0], /aucun GIF/);
    const cancelled = fixture({ download: async () => "cancelled" });
    await cancelled.execute();
    assert.deepEqual(cancelled.replies, []);
    const existing = fixture({ download: async () => "exists" });
    await existing.execute();
    assert.match(existing.replies[0], /existe déjà/);
});

test("Backpack honors the shortcut setting and a second action cannot start a second export", async () => {
    let finish;
    const f = fixture({
        defaults: { enabled: true, showToolboxButton: false },
        download: () => new Promise(resolve => { finish = resolve; })
    });
    assert.equal(f.module.buttons, undefined);
    f.set("saveFavoriteGifsShowToolboxButton", true);
    const [button] = f.module.buttons;
    button.onPress();
    await setImmediate();
    f.exportSetting.onPress();
    await f.execute();
    assert.deepEqual(f.replies, ["Un export de GIF est déjà en cours."]);
    assert.deepEqual(f.toasts, ["Un export de GIF est déjà en cours."]);
    assert.equal(f.offers.length, 1);
    finish("saved");
    await setImmediate();
    assert.deepEqual(f.toasts, ["Un export de GIF est déjà en cours.", "1 GIF favori exporté."]);
    f.set("saveFavoriteGifsShowToolboxButton", false);
    button.onPress();
    await setImmediate();
    assert.equal(f.offers.length, 1);
});
