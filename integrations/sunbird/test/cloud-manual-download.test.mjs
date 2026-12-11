/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import { SunbirdCloudJsonError } from "../cloud-json-client.mts";
import { runManualCloudDownload } from "../cloud-manual-download.mts";

const updatedAt = "2026-12-11T13:14:15.000Z";
const entry = (key, version) => ({ key, version, updatedAt, size: 60, checksum: "A".repeat(43), etag: `"${version}-${"A".repeat(43)}"` });
const settings = entry("settings", 4);
const css = entry("quickCss", 2);
const backup = JSON.stringify({ settings: { plugins: { UnitConverter: { myUnits: "metric" }, Unrelated: { secret: "hidden-fixture" } } } });

function fixture({ revisions = [[settings]], answers = [0], quickCss = ".before { }", localCss = ".local { }" } = {}) {
    let active = true;
    let currentCss = localCss;
    let unchanged = true;
    const calls = [];
    const sheets = [];
    const toasts = [];
    let afterReview;
    let beforePayload;
    const options = {
        cloud: {
            async getManifest() {
                calls.push("manifest");
                return { schema: 1, entries: revisions.length > 1 ? revisions.shift() : revisions[0] };
            },
            async getSettings(expected) {
                calls.push(["settings", expected]);
                beforePayload?.();
                return { entry: expected, data: "", ciphertext: Buffer.from(backup) };
            },
            async getQuickCss(expected) {
                calls.push(["quickCss", expected]);
                beforePayload?.();
                return { entry: expected, data: "", ciphertext: Buffer.from(quickCss) };
            }
        },
        crypto: {
            decrypt(ciphertext) {
                calls.push("decrypt");
                return new Uint8Array(ciphertext);
            }
        },
        themes: {
            supported() { return true; },
            quickCss() { return currentCss; },
            setQuickCss(next, expected) {
                calls.push(["local CSS", next, expected]);
                if (expected !== currentCss) return false;
                currentCss = next;
                return true;
            }
        },
        prepareSettingsDownload(preferences) {
            calls.push(["prepare", preferences]);
            return {
                preview: "Système d’unités · impérial → métrique",
                isUnchanged: () => unchanged,
                apply() {
                    calls.push("apply settings");
                    return { applied: true, needsRestart: true };
                }
            };
        },
        ui: {
            async showSheet(sheet) {
                sheets.push(sheet);
                if (sheet.options[0] === "Appliquer sur cet appareil") await afterReview?.();
                return answers.shift();
            },
            toast(message) { toasts.push(message); }
        },
        active: () => active
    };
    return {
        options, calls, sheets, toasts,
        run() { return runManualCloudDownload(options); },
        afterReview(callback) { afterReview = callback; },
        beforePayload(callback) { beforePayload = callback; },
        disable() { active = false; },
        editSettings() { unchanged = false; },
        editCss(text) { currentCss = text; },
        readCss() { return currentCss; }
    };
}

test("downloads and locally applies only the selected Settings revision and its portable fields", async () => {
    const f = fixture({ revisions: [[settings, css], [settings, entry("quickCss", 3)]], answers: [0, 0] });
    await f.run();
    assert.deepEqual(f.sheets[0].options, ["Réglages", "QuickCSS", "Annuler"]);
    assert.equal(f.sheets[1].title, "Réglages Cloud · v4");
    assert.match(f.sheets[1].text, /2026-12-11 13:14 UTC.*impérial → métrique/su);
    assert.deepEqual(f.calls, ["manifest", ["settings", settings], "decrypt",
        ["prepare", { UnitConverter: { myUnits: "metric" } }], "manifest", "apply settings"]);
    assert.match(f.toasts[0], /Réglages reçus.*v4.*Redémarre/su);
    assert.doesNotMatch(JSON.stringify(f.sheets), /hidden-fixture/);
});

test("cancel, changed revision and changed local settings prevent the apply", async () => {
    const cancelChoice = fixture({ revisions: [[settings, css]], answers: [2] });
    await cancelChoice.run();
    assert.deepEqual(cancelChoice.calls, ["manifest"]);
    const cancelReview = fixture({ answers: [1] });
    await cancelReview.run();
    assert.equal(cancelReview.calls.filter(call => call === "manifest").length, 1);
    assert.ok(!cancelReview.calls.includes("apply settings"));
    const changed = fixture({ revisions: [[settings], [entry("settings", 5)]] });
    await changed.run();
    assert.ok(!changed.calls.includes("apply settings"));
    assert.match(changed.toasts[0], /sauvegarde Cloud a changé/u);
    const localEdit = fixture();
    localEdit.afterReview(localEdit.editSettings);
    await localEdit.run();
    assert.ok(!localEdit.calls.includes("apply settings"));
    assert.match(localEdit.toasts[0], /valeurs locales ont changé/u);
});

test("receiving QuickCSS previews the remote sheet and writes it against the original local bytes only", async () => {
    const original = "\n .local { }\n";
    const sheet = "/* A */\n" + " ".repeat(1_250) + ".tail { }";
    const f = fixture({ revisions: [[settings, css]], answers: [1, 0], localCss: original, quickCss: sheet });
    await f.run();
    assert.equal(f.sheets[1].title, "QuickCSS Cloud · v2");
    assert.match(f.sheets[1].text, /Début du QuickCSS Cloud.*\/\* A \*\//su);
    assert.doesNotMatch(f.sheets[1].text, /\.tail/u);
    assert.deepEqual(f.calls, ["manifest", ["quickCss", css], "decrypt", "manifest", ["local CSS", sheet, original]]);
    assert.equal(f.readCss(), sheet);
    const clear = fixture({ revisions: [[css]], quickCss: "" });
    await clear.run();
    assert.match(clear.sheets[0].text, /effacera le QuickCSS local/u);
    assert.equal(clear.readCss(), "");
});

test("never overwrites local QuickCSS edits, including a change at the native compare-and-set", async () => {
    const beforeApply = fixture({ revisions: [[css]] });
    beforeApply.afterReview(() => beforeApply.editCss(".new {}"));
    await beforeApply.run();
    assert.equal(beforeApply.readCss(), ".new {}");
    assert.ok(!beforeApply.calls.some(call => call[0] === "local CSS"));
    const cas = fixture({ revisions: [[css]] });
    const write = cas.options.themes.setQuickCss;
    cas.options.themes.setQuickCss = (next, expected) => {
        cas.editCss(".concurrent {}");
        return write(next, expected);
    };
    await cas.run();
    assert.equal(cas.readCss(), ".concurrent {}");
    assert.match(cas.toasts[0], /Impossible d’appliquer/u);
});

test("an account switch prevents local apply and stops late data before decryption", async () => {
    const review = fixture();
    review.afterReview(review.disable);
    await review.run();
    assert.equal(review.calls.filter(call => call === "manifest").length, 1);
    assert.ok(!review.calls.includes("apply settings"));
    assert.deepEqual(review.toasts, []);
    const fetch = fixture();
    fetch.beforePayload(fetch.disable);
    await fetch.run();
    assert.deepEqual(fetch.calls, ["manifest", ["settings", settings]]);
    assert.deepEqual(fetch.sheets, []);
    const finalCheck = fixture();
    const prepare = finalCheck.options.prepareSettingsDownload;
    finalCheck.options.prepareSettingsDownload = preferences => ({
        ...prepare(preferences),
        isUnchanged() { finalCheck.disable(); return true; }
    });
    await finalCheck.run();
    assert.ok(!finalCheck.calls.includes("apply settings"));
    assert.deepEqual(finalCheck.toasts, []);
});

test("returns only the unauthorised Cloud error to the session owner", async () => {
    const f = fixture();
    const unauthorized = new SunbirdCloudJsonError("unauthorized");
    f.options.cloud.getManifest = async () => { throw unauthorized; };
    await assert.rejects(f.run(), error => error === unauthorized);
    assert.deepEqual(f.toasts, []);
    f.options.cloud.getManifest = async () => { throw new Error("local-sensitive-fixture"); };
    await f.run();
    assert.deepEqual(f.toasts, ["Impossible de recevoir cette sauvegarde Cloud."]);
});
