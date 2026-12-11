/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerSunbirdCloudFirstRun } from "../cloud-first-run.mts";
import { createSunbirdNativeCloud } from "../cloud-native-entropy.mts";

const marker = "cloudOnboarding.v1";

function fixture(records = new Map(), storage = records) {
    const prompts = [];
    const calls = [];
    const delay = Promise.withResolvers();
    const answer = Promise.withResolvers();
    let visible = true;
    let activeCloud = false;
    let existingIdentity = false;
    const controller = registerSunbirdCloudFirstRun({
        storage,
        sleep(ms) {
            calls.push(ms);
            return delay.promise;
        },
        showSheet(sheet) {
            prompts.push(sheet);
            return answer.promise;
        }
    }, {
        canPresent: () => visible,
        isCloudActive: () => activeCloud,
        hasIdentity: () => existingIdentity,
        async openSettings() { calls.push("configure"); }
    });
    return {
        prompts, records, calls, delay, answer, controller,
        hide: () => { visible = false; },
        connect: () => { activeCloud = true; },
        restoreIdentity: () => { existingIdentity = true; }
    };
}

test("the first launch offers Cloud once and only an explicit choice opens setup", async () => {
    const run = fixture();
    const scheduled = run.controller.start();
    assert.deepEqual(run.calls, [4_000]);
    assert.deepEqual(run.prompts, []);
    assert.equal(run.records.size, 0);
    run.delay.resolve();
    await scheduled;
    assert.equal(run.records.get(marker), "handled");
    assert.deepEqual(run.prompts[0].options, ["Configurer le Cloud", "Plus tard"]);
    assert.deepEqual(run.calls, [4_000]);
    run.answer.resolve(0);
    await run.answer.promise;
    assert.deepEqual(run.calls, [4_000, "configure"]);

    const nextLaunch = fixture(run.records);
    await nextLaunch.controller.start();
    assert.deepEqual(nextLaunch.calls, []);
    assert.deepEqual(nextLaunch.prompts, []);
});

test("active or saved Cloud sessions, dismissal and a failed marker leave setup inactive", async () => {
    for (const skip of ["connect", "restoreIdentity"]) {
        const run = fixture();
        const scheduled = run.controller.start();
        run[skip]();
        run.delay.resolve();
        await scheduled;
        assert.deepEqual(run.prompts, []);
        assert.equal(run.records.get(marker), "handled");
    }

    const declined = fixture();
    declined.delay.resolve();
    await declined.controller.start();
    declined.answer.resolve(-1);
    await declined.answer.promise;
    assert.deepEqual(declined.calls, [4_000]);
    assert.equal(declined.records.get(marker), "handled");

    const storage = new Map();
    const unavailable = fixture(storage, { get: storage.get.bind(storage), set() {} });
    unavailable.delay.resolve();
    await unavailable.controller.start();
    assert.deepEqual(unavailable.prompts, []);
    assert.equal(storage.size, 0);
});

test("discreet mode and unload prevent deferred onboarding actions", async () => {
    const hidden = fixture();
    hidden.hide();
    hidden.delay.resolve();
    await hidden.controller.start();
    assert.deepEqual(hidden.prompts, []);
    assert.equal(hidden.records.size, 0);

    const unloaded = fixture();
    unloaded.delay.resolve();
    await unloaded.controller.start();
    unloaded.controller.stop();
    unloaded.answer.resolve(0);
    await unloaded.answer.promise;
    assert.deepEqual(unloaded.calls, [4_000]);
});

test("the native Cloud key generator returns only a canonical key while its pairing is current", async () => {
    const library = { url: "https://port-fixture.invalid/Midnightcord-CloudEntropy-x64.dll", sha256: "a".repeat(64) };
    const key = "mcc1-" + "A".repeat(43);
    const calls = [];
    let result = key;
    const generator = createSunbirdNativeCloud({
        async load(...args) { calls.push(args); return 42; },
        call(...args) { calls.push(args); return result; }
    }, library);
    assert.equal(await generator.createKey(() => true), key);
    assert.deepEqual(calls, [[library.url, library.sha256], [42, "midnightcord_cloud_key"]]);
    result = undefined;
    await assert.rejects(generator.createKey(() => true), /indisponible/);
    await assert.rejects(generator.createKey(() => false), /annulée/);
    assert.equal(calls.length, 3);
});
