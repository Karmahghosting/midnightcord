/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import gifenc from "gifenc";

import { inspectConvertedGif } from "../gif-convertor-policy.mts";
import { createPetPetRuntime, startPetPetCompanion } from "../petpet-companion.mjs";
import { petPetInputBytes } from "../petpet-policy.mts";
import { registerPetPet } from "../petpet.mts";

const source = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAA0AAAARCAYAAAAG/yacAAAAaklEQVR4nJXDrRJBAQCE0S8IgiAIgiAIgiAIguAB93U3rxHMmDv3b8/MwYiFGcYbzc1YvNXUTMU7jc1cvNdwluKD/mdNfNRv1sYnfaeJz0obX5Q2viptfFPa+K608UNp46fSxi+ljd9K+wOx1CBj4pl/xAAAAABJRU5ErkJggg==", "base64");
const owner = "123456789012345678";
const other = "123456789012345679";
const channel = "234567890123456789";

function syntheticGif({ resolution, delayMs }) {
    const gif = gifenc.GIFEncoder();
    const pixels = new Uint8Array(resolution * resolution);
    for (let frame = 0; frame < 10; frame++) {
        pixels.fill(frame % 2);
        gif.writeFrame(pixels, resolution, resolution, { palette: [[255, 0, 0], [0, 0, 0]], delay: delayMs });
    }
    gif.finish();
    return gif.bytes();
}

async function setup(t, overrides = {}) {
    const renders = [];
    const saves = [];
    const replies = [];
    let command, switchAccount, unload, setting;
    const place = { currentUserId: owner, channelId: channel };
    const state = {};
    let beforeResponse, tamper;
    const companion = await startPetPetCompanion({
        async render(bytes, options, mime, signal) {
            assert.deepEqual(bytes, source);
            assert.equal(mime, "image/png");
            renders.push(options);
            return overrides.runtime
                ? overrides.runtime.render(bytes, options, mime, signal)
                : syntheticGif(options);
        }
    }, { port: 0 });
    t.after(companion.close);

    const url = "http://127.0.0.1:" + companion.port + "/v1/petpet";
    const requests = [];
    const module = registerPetPet({
        platform: "windows",
        settings: { define(schema) {
            state.petPetEnabled = schema.petPetEnabled.default;
            setting = schema.petPetEnabled.onChange;
            return state;
        } },
        commands: { register(spec) { command = spec; } },
        onAccountSwitch(listener) { switchAccount = listener; },
        onUnload(listener) { unload = listener; },
        async sleep() { },
        async fetch(target, init) {
            assert.equal(target, "http://127.0.0.1:43923/v1/petpet");
            assert.equal(init.method, "POST");
            assert.deepEqual(Object.keys(JSON.parse(init.body)).sort(), ["data", "delayMs", "resolution"]);
            requests.push(target);
            const response = await fetch(url, init);
            const text = await response.text();
            beforeResponse?.();
            return { status: response.status, ok: response.ok, text: () => tamper?.(text) ?? text };
        },
        ui: {
            currentPlace: () => ({ ...place }),
            async offerFileDownload(file) { saves.push(file); return overrides.save ?? "saved"; }
        }
    }, { enabled: overrides.enabled ?? true });

    async function run(options = {}, context = {}) {
        assert.equal(await command.execute("", {
            channelId: channel,
            currentUserId: null,
            options: { image: { filename: "local.png", data: source }, code: companion.code, ...options },
            reply(message) { replies.push(message); return "local"; },
            ...context
        }), undefined, "a returned command result could be sent to a Discord channel");
    }

    return {
        module, command, run, renders, requests, saves, replies, companion, place,
        call(options = {}) {
            return fetch(url, {
                method: "POST",
                ...options,
                headers: { Authorization: "Bearer " + companion.code, ...options.headers }
            });
        },
        prepareOnResponse(callback) { beforeResponse = callback; },
        replaceResponse(callback) { tamper = callback; },
        disable() { state.petPetEnabled = false; setting(false); },
        switchAccount,
        unload
    };
}

test("reads a local native attachment with omitted command account, preserves Classic defaults and uses one native save", async t => {
    const f = await setup(t);
    assert.equal(f.module.title, "PetPet");
    assert.equal(f.command.name, "petpet");
    assert.deepEqual(f.command.options.map(({ name, type }) => [name, type]), [
        ["image", "attachment"], ["code", "text"], ["resolution", "integer"], ["delai", "integer"]
    ]);
    await f.run();
    assert.deepEqual(f.renders, [{ resolution: 128, delayMs: 20 }]);
    assert.deepEqual(f.replies, ["GIF PetPet enregistré."]);
    assert.equal(f.saves[0].filename, "petpet.gif");
    assert.deepEqual(inspectConvertedGif(f.saves[0].data), { width: 128, height: 128, frames: 10, durationMs: 200 });
});

test("cancelled save gives no sent result or companion fallback; validates Classic delay rounding", async t => {
    const f = await setup(t, { save: "cancelled" });
    await f.run({ resolution: 64, delai: 74 });
    assert.deepEqual(f.renders, [{ resolution: 64, delayMs: 70 }]);
    assert.equal(f.saves.length, 1);
    assert.equal(f.requests.length, 1);
    assert.deepEqual(f.replies, []);
});

test("invalid inputs, stale scope or tampered companion bytes never save", async t => {
    const invalid = await setup(t);
    await invalid.run({ code: "mcp1.invalid\n" });
    await invalid.run({ image: { data: new Uint8Array(petPetInputBytes + 1) } });
    await invalid.run({ image: { data: Uint8Array.from(Buffer.from("not an image")) } });
    await invalid.run({ delai: 10 });
    await invalid.run({}, { currentUserId: other });
    assert.equal(invalid.requests.length, 0);
    assert.equal(invalid.saves.length, 0);

    for (const mode of ["channel", "account", "disable", "unload", "tampered"]) await t.test(mode, async sub => {
        const f = await setup(sub);
        f.prepareOnResponse(() => {
            if (mode === "channel") f.place.channelId = other;
            if (mode === "account") f.switchAccount(other);
            if (mode === "disable") f.disable();
            if (mode === "unload") f.unload();
        });
        if (mode === "tampered") {
            f.replaceResponse(() => JSON.stringify({
                data: Buffer.from(syntheticGif({ resolution: 64, delayMs: 20 })).toString("base64url")
            }));
        }
        await f.run();
        assert.equal(f.requests.length, 1);
        assert.equal(f.saves.length, 0);
        if (mode === "tampered") assert.match(f.replies[0], /GIF invalide/);
        else assert.equal(f.replies.length, 0);
    });
});

test("the companion accepts only local native requests with valid pairing and bounded attachment data", async t => {
    const f = await setup(t);
    assert.equal((await f.call({ headers: { Authorization: "Bearer invalid" } })).status, 401);
    assert.equal((await f.call({ headers: { Origin: "https://example.test" } })).status, 403);
    assert.equal((await f.call({ method: "GET" })).status, 405);
    assert.equal((await f.call({ body: "{}", headers: { "Content-Type": "text/plain" } })).status, 415);
    assert.equal((await f.call({
        body: JSON.stringify({ data: source.toString("base64url"), resolution: 128, delayMs: 20, url: "https://example.test" }),
        headers: { "Content-Type": "application/json" }
    })).status, 400);
    assert.equal((await f.call({
        body: JSON.stringify({ data: "AA==", resolution: 128, delayMs: 20 }),
        headers: { "Content-Type": "application/json" }
    })).status, 422);
    assert.deepEqual(f.renders, []);
});

test("offline Chromium renders the original PetPet hand frames and composition to a native downloadable GIF", {
    skip: !process.env.MIDNIGHTCORD_PETPET_RENDER
}, async t => {
    const runtime = await createPetPetRuntime();
    t.after(() => runtime.close());
    const f = await setup(t, { runtime });
    await f.run({ resolution: 192, delai: 45 });
    assert.deepEqual(f.replies, ["GIF PetPet enregistré."]);
    assert.equal(f.saves.length, 1);
    assert.deepEqual(inspectConvertedGif(f.saves[0].data), { width: 192, height: 192, frames: 10, durationMs: 500 });
    assert.ok(f.saves[0].data.length > 10_000, "the encoded frames include the hand artwork");
});
