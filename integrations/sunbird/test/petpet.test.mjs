/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";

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
    const pages = [];
    const notices = [];
    const saveBuffers = [];
    let command, switchAccount, unload, setting, launcher;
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
            launcher = schema.petPetOpen;
            return state;
        } },
        commands: overrides.commands === false ? undefined : { register(spec) { command = spec; } },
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
            ...(overrides.native && {
                supportsRevocablePageInput: true,
                chooseLocalFile: overrides.pick ?? (() => Uint8Array.from(source)),
                toast(text) { notices.push(text); },
                openRevocablePage(spec) {
                    const page = { ...spec, revoked: false, revoke() { this.revoked = true; } };
                    pages.push(page);
                    return page;
                }
            }),
            async offerFileDownload(file) {
                saveBuffers.push(file.data);
                saves.push({ ...file, data: file.data.slice() });
                return overrides.save ?? "saved";
            }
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
        module, command, run, renders, requests, saves, saveBuffers, replies, pages, notices, launcher, companion, place,
        submit(label, value) {
            const field = pages.at(-1).sections.find(section => section.type === "input" && section.label === label);
            assert.ok(field, label);
            field.onSubmit(value);
        },
        press(label) {
            const button = pages.at(-1).sections.flatMap(section => section.buttons ?? []).find(button => button.label === label);
            assert.ok(button, label);
            button.onPress();
        },
        async complete() {
            for (let attempt = 0; attempt < 1_000 && !pages.at(-1)?.revoked; attempt++) await setTimeout(5);
            assert.ok(pages.at(-1)?.revoked, "the native operation must finish and revoke its page");
        },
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

test("native PetPet opens from settings and Backpack with no command support", async t => {
    const chosen = Uint8Array.from(source);
    const picker = [];
    const f = await setup(t, { native: true, commands: false, pick(options) { picker.push(options); return chosen; } });
    f.place.channelId = null;
    assert.equal(f.command, undefined);
    assert.equal(f.launcher.type, "button");
    assert.equal(f.launcher.onPress, f.module.buttons[0].onPress);
    f.launcher.onPress();
    const oldInput = f.pages[0].sections.find(section => section.label === "Code temporaire du compagnon");
    f.press("Choisir l’image…");
    assert.deepEqual(picker, []);
    f.submit("Code temporaire du compagnon", "incorrect");
    assert.match(f.notices.at(-1), /code temporaire/);

    f.submit("Code temporaire du compagnon", f.companion.code);
    assert.equal(f.pages[0].revoked, true);
    oldInput.onSubmit("mcp1." + "A".repeat(43));
    f.submit("Résolution du GIF (px)", "12");
    assert.match(f.notices.at(-1), /32 et 256/);
    f.submit("Résolution du GIF (px)", "96");
    f.submit("Durée par image (ms)", "74");
    assert.equal(f.pages.at(-1).sections.find(section => section.label === "Durée par image (ms)").initial, "70");
    assert.deepEqual(f.requests, []);
    f.press("Choisir l’image…");
    await f.complete();
    assert.deepEqual(picker, [{ maxBytes: petPetInputBytes }]);
    assert.deepEqual(f.renders, [{ resolution: 96, delayMs: 70 }]);
    assert.equal(f.saves[0].filename, "petpet.gif");
    assert.deepEqual(inspectConvertedGif(f.saves[0].data), { width: 96, height: 96, frames: 10, durationMs: 700 });
    assert.equal(f.notices.at(-1), "GIF PetPet enregistré.");
    assert.ok(chosen.every(byte => byte === 0));
    assert.ok(f.saveBuffers[0].every(byte => byte === 0));
    assert.doesNotMatch(JSON.stringify(f.pages), /mcp1\./);
    assert.deepEqual(f.replies, []);
});

test("native cancellation, malformed files and stale scopes cannot start or save a PetPet GIF", async t => {
    for (const mode of ["cancel", "account", "oversize", "picker closed", "disable", "unload", "save cancelled"]) {
        await t.test(mode, async sub => {
            let finishPicker;
            const chosen = mode === "oversize" ? new Uint8Array(petPetInputBytes + 1).fill(1) : Uint8Array.from(source);
            const f = await setup(sub, {
                native: true, save: mode === "save cancelled" ? "cancelled" : "saved",
                pick() { return new Promise(resolve => { finishPicker = resolve; }); }
            });
            f.prepareOnResponse(() => {
                if (mode === "disable") f.disable();
                if (mode === "unload") f.unload();
            });
            f.module.buttons[0].onPress();
            f.submit("Code temporaire du compagnon", f.companion.code);
            f.press("Choisir l’image…");
            if (mode === "cancel") {
                await f.run();
                assert.deepEqual(f.replies, ["Une animation PetPet est déjà en cours."]);
                f.press("Annuler");
            }
            if (mode === "account") f.switchAccount(other);
            finishPicker(mode === "picker closed" ? null : chosen);
            await f.complete();
            await setTimeout(0);
            if (mode !== "picker closed") assert.ok(chosen.every(byte => byte === 0));
            const posted = ["disable", "unload", "save cancelled"].includes(mode);
            assert.equal(f.requests.length, Number(posted));
            assert.equal(f.saves.length, Number(mode === "save cancelled"));
            if (mode === "save cancelled") assert.ok(f.saveBuffers[0].every(byte => byte === 0));
            assert.equal(f.notices.includes("GIF PetPet enregistré."), false);
        });
    }
});

test("offline Chromium renders the original PetPet animation from the native picker to the native save dialog", {
    skip: !process.env.MIDNIGHTCORD_PETPET_RENDER
}, async t => {
    const runtime = await createPetPetRuntime();
    t.after(() => runtime.close());
    const f = await setup(t, { runtime, native: true, commands: false });
    f.launcher.onPress();
    f.submit("Code temporaire du compagnon", f.companion.code);
    f.submit("Résolution du GIF (px)", "192");
    f.submit("Durée par image (ms)", "45");
    f.press("Choisir l’image…");
    await f.complete();
    assert.deepEqual(f.notices, ["GIF PetPet enregistré."]);
    assert.equal(f.saves.length, 1);
    assert.deepEqual(inspectConvertedGif(f.saves[0].data), { width: 192, height: 192, frames: 10, durationMs: 500 });
    assert.ok(f.saves[0].data.length > 10_000, "the encoded frames include the hand artwork");
});
