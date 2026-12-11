import assert from "node:assert/strict";
import test from "node:test";

import { unzipSync } from "fflate";

import { registerGuildPickerDumper } from "../guild-picker-dumper.mts";

const home = "1020146016109650057";
const away = "1030146016109650057";
const user = "1040146016109650057";
const other = "1050146016109650057";
const resource = number => String(923864127534100000n + BigInt(number));
const megabyte = 1024 * 1024;
const webp = Uint8Array.from(Buffer.from("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA", "base64"));
const png = Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf5sAAAAASUVORK5CYII=", "base64"));
const gif = Uint8Array.from(Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64"));
const lottie = Uint8Array.from(Buffer.from('{"v":"5.6.1","layers":[]}', "utf8"));
const apng = Uint8Array.from([...png.subarray(0, 33), 0, 0, 0, 8, 97, 99, 84, 76, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, ...png.subarray(33)]);

const authorized = { target: "guild", id: home, guildId: home, currentUserId: null };
const emoji = (number, name = "emoji", properties = {}) => ({ id: resource(number), name, roles: [], ...properties });
function gate() {
    let finish;
    const pending = new Promise(resolve => { finish = resolve; });
    return { pending, finish };
}
function json(value, status = 200) { return { status, ok: status === 200, text: () => JSON.stringify(value) }; }

function setup({ enabled = true, list = [], media = webp } = {}) {
    const menus = [];
    const saves = [];
    const calls = [];
    const notifications = [];
    const place = { guildId: home, currentUserId: user };
    const plugged = {};
    let hooks;
    let settings = { guildPickerDumperEnabled: enabled };
    let choose = () => Promise.resolve(0);
    let read = () => Promise.resolve(json(list));
    let fetch = () => Promise.resolve({ status: 200, body: media });
    let save = () => Promise.resolve("saved");
    let time = 10_000;
    const host = {
        platform: "windows",
        ui: {
            currentPlace: () => ({ ...place }),
            addMenuAction(action) {
                menus.push(action);
                return () => { action.removed = true; };
            },
            choose(options) { calls.push(["choose", options]); return choose(); },
            toast(text) { notifications.push(text); },
            offerFileDownload(file) {
                saves.push({ filename: file.filename, data: file.data.slice() });
                return save();
            }
        },
        discord: { get(path) { calls.push(["get", path]); return read(path); } },
        async fetchBytes(url, options) { calls.push(["bytes", url, options.maxBytes]); return fetch(url, options); },
        sleep: async () => { },
        settings: { define(schema) { hooks = schema; return settings; } },
        onAccountSwitch(listener) { plugged.switchAccount = listener; },
        onUnload(listener) { plugged.unload = listener; }
    };
    const module = registerGuildPickerDumper(host, { enabled }, () => time);
    return {
        module, menus, saves, calls, notifications, place, plugged, hooks,
        read: next => { read = next; },
        fetch: next => { fetch = next; },
        choose: next => { choose = next; },
        save: next => { save = next; },
        enable(next) { settings.guildPickerDumperEnabled = next; hooks.guildPickerDumperEnabled.onChange(); },
        advance: ms => { time += ms; }
    };
}

test("exports selectable guild emojis with exact native routes, role filtering and preserved ZIP bytes", async () => {
    const mock = setup({ list: [
        emoji(1, "../étoile"),
        emoji(2, "loop", { animated: true }),
        emoji(3, "rôle", { roles: [resource(41)] }),
        emoji(4, "intégration", { managed: true }),
        emoji(5, "absent", { available: false }),
        emoji(6, "inconnu", { roles: undefined }),
        emoji(7, "extérieur", { guild_id: away }),
        emoji(1, "doublon")
    ] });
    assert.equal(mock.module.title, "GuildPickerDumper");
    assert.equal(mock.hooks.guildPickerDumperEnabled.default, true);
    assert.deepEqual(mock.menus.map(({ target }) => target), ["guild", "guild"]);
    assert.equal(mock.menus[0].visible(authorized), true);
    assert.equal(mock.menus[0].visible({ ...authorized, id: away, guildId: away }), false);
    assert.equal(mock.menus[0].visible({ ...authorized, currentUserId: other }), false);
    assert.equal(mock.menus[0].visible({ ...authorized, target: "channel" }), false);
    assert.deepEqual(mock.calls, []);

    await mock.menus[0].onPress(authorized);
    assert.equal(mock.calls[0][0], "choose");
    assert.deepEqual(mock.calls.slice(1), [
        ["get", "/guilds/" + home + "/emojis"],
        ["bytes", "https://cdn.discordapp.com/emojis/" + resource(1) + ".webp?size=128", megabyte],
        ["bytes", "https://cdn.discordapp.com/emojis/" + resource(2) + ".webp?size=128&animated=true", megabyte]
    ]);
    assert.equal(mock.saves[0].filename, "emojis_" + home + ".zip");
    const files = unzipSync(mock.saves[0].data);
    assert.deepEqual(Object.keys(files), ["___étoile_" + resource(1) + ".webp", "loop_" + resource(2) + ".webp"]);
    for (const body of Object.values(files)) assert.deepEqual(body, webp);
    assert.match(mock.notifications[0], /2 expressions/);
});

test("uses the documented sticker host and original PNG/APNG/GIF/Lottie types", async () => {
    const mock = setup({ list: [1, 2, 3, 4, 5].map(format_type => ({
        id: resource(format_type), name: "test", guild_id: home, type: 2, format_type
    })).concat([
        { id: resource(6), guild_id: away, type: 2, format_type: 1 },
        { id: resource(7), guild_id: home, type: 1, format_type: 1 },
        { id: resource(8), guild_id: home, type: 2, format_type: 1, available: false }
    ]) });
    const data = [png, apng, lottie, gif];
    let index = 0;
    mock.fetch(() => Promise.resolve({ status: 200, body: data[index++] }));
    await mock.menus[1].onPress(authorized);
    assert.deepEqual(mock.calls.slice(1).map(call => call[1]), [
        "/guilds/" + home + "/stickers",
        "https://cdn.discordapp.com/stickers/" + resource(1) + ".png",
        "https://cdn.discordapp.com/stickers/" + resource(2) + ".png",
        "https://cdn.discordapp.com/stickers/" + resource(3) + ".json",
        "https://media.discordapp.net/stickers/" + resource(4) + ".gif"
    ]);
    const archived = unzipSync(mock.saves[0].data);
    for (const [index, format] of ["png", "apng", "json", "gif"].entries())
        assert.deepEqual(archived["test_" + resource(index + 1) + "." + format], data[index]);
});

test("declining confirmation, disabling the plugin and changing account all revoke access", async () => {
    const mock = setup({ enabled: false, list: [emoji(1)] });
    const action = mock.menus[0];
    assert.equal(mock.hooks.guildPickerDumperEnabled.default, false);
    assert.equal(action.visible(authorized), false);
    await action.onPress(authorized);
    assert.deepEqual(mock.calls, []);
    mock.enable(true);
    mock.choose(() => Promise.resolve(-1));
    await action.onPress(authorized);
    assert.equal(mock.calls.length, 1);

    const waiting = gate();
    mock.choose(() => waiting.pending);
    const old = action.onPress(authorized);
    mock.place.currentUserId = other;
    mock.plugged.switchAccount();
    await action.onPress(authorized);
    assert.equal(mock.calls.length, 2);
    assert.match(mock.notifications[0], /déjà ouvert/);
    waiting.finish(0);
    await old;
    assert.equal(mock.calls.length, 2);
    assert.deepEqual(mock.saves, []);
    mock.plugged.unload();
    assert.ok(mock.menus.every(menu => menu.removed));
    await action.onPress(authorized);
    assert.equal(mock.calls.length, 2);
});

test("navigation cancels an outstanding list or media read, and a pending native save owns its dialog", async () => {
    const mock = setup({ list: [emoji(1), emoji(2)] });
    const action = mock.menus[0];
    const pendingList = gate();
    mock.read(() => pendingList.pending);
    const reading = action.onPress(authorized);
    await Promise.resolve();
    mock.place.guildId = away;
    pendingList.finish(json([emoji(1)]));
    await reading;
    assert.equal(mock.calls.filter(call => call[0] === "bytes").length, 0);

    const fetching = gate();
    const fetchingStarted = gate();
    mock.place.guildId = home;
    mock.read(() => Promise.resolve(json([emoji(1), emoji(2)])));
    mock.fetch(() => { fetchingStarted.finish(); return fetching.pending; });
    const old = action.onPress(authorized);
    await fetchingStarted.pending;
    mock.place.guildId = away;
    fetching.finish({ status: 200, body: webp });
    await old;
    assert.equal(mock.calls.filter(call => call[0] === "bytes").length, 1);
    assert.deepEqual(mock.saves, []);

    mock.place.guildId = home;
    mock.fetch(() => Promise.resolve({ status: 200, body: webp }));
    const saving = gate();
    const savingStarted = gate();
    mock.save(() => { savingStarted.finish(); return saving.pending; });
    const firstSave = action.onPress(authorized);
    await savingStarted.pending;
    mock.place.currentUserId = other;
    mock.plugged.switchAccount();
    await action.onPress(authorized);
    assert.equal(mock.saves.length, 1);
    saving.finish("saved");
    await firstSave;
    assert.equal(mock.notifications.length, 1);
    assert.match(mock.notifications[0], /déjà ouvert/);
});

test("refuses unavailable, invalid or partial downloads and respects rate limits without retrying", async () => {
    const mock = setup({ list: [emoji(1), emoji(2)] });
    const action = mock.menus[0];
    let attempt = 0;
    mock.fetch(() => Promise.resolve(++attempt === 1 ? { status: 200, body: webp }
        : { status: 200, body: Uint8Array.from(Buffer.from("<html>refusé</html>")) }));
    await action.onPress(authorized);
    assert.match(mock.notifications.at(-1), /inattendu/);
    assert.deepEqual(mock.saves, []);

    mock.read(() => Promise.resolve(json({}, 403)));
    await action.onPress(authorized);
    assert.match(mock.notifications.at(-1), /n’a pas donné accès/);
    assert.equal(attempt, 2);
    mock.read(() => Promise.resolve(json({}, 429)));
    await action.onPress(authorized);
    assert.match(mock.notifications.at(-1), /une minute/);
    const calls = mock.calls.length;
    await action.onPress(authorized);
    assert.equal(mock.calls.length, calls);
    mock.advance(60_000);
    await action.onPress(authorized);
    assert.ok(mock.calls.length > calls);
    assert.deepEqual(mock.saves, []);
});

test("bounds metadata, asset count, individual files and complete archives", async () => {
    const mock = setup();
    const action = mock.menus[0];
    mock.read(() => Promise.resolve({ status: 200, ok: true, text: () => " ".repeat(512 * 1024 + 1) }));
    await action.onPress(authorized);
    assert.match(mock.notifications.at(-1), /trop volumineuse/);
    mock.read(() => Promise.resolve(json(Array.from({ length: 121 }, (_, index) => emoji(index)))));
    await action.onPress(authorized);
    assert.match(mock.notifications.at(-1), /120 expressions/);
    assert.ok(mock.calls.every(call => call[0] !== "bytes"));

    mock.read(() => Promise.resolve(json([emoji(1)])));
    mock.fetch(() => Promise.resolve({ status: 200, body: new Uint8Array(megabyte + 1) }));
    await action.onPress(authorized);
    assert.match(mock.notifications.at(-1), /inattendu/);

    const big = new Uint8Array(megabyte);
    big.set(webp);
    mock.read(() => Promise.resolve(json(Array.from({ length: 9 }, (_, index) => emoji(index)))));
    mock.fetch((_url, { maxBytes }) => {
        if (maxBytes < megabyte) assert.ok(maxBytes > 0);
        return Promise.resolve({ status: 200, body: big });
    });
    await action.onPress(authorized);
    const transfers = mock.calls.filter(call => call[0] === "bytes");
    assert.ok(transfers.at(-1)[2] < megabyte);
    assert.deepEqual(mock.saves, []);
});
