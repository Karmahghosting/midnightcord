/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerVoiceDictation } from "../voice-dictation.mts";

const library = { url: "https://downloads.example.invalid/native/Midnightcord-Voice-Dictation-x64.dll", sha256: "ab".repeat(32) };
const accountId = "123456789012345678";
const channelId = "223456789012345678";
const guildId = "323456789012345678";
const turn = () => new Promise(resolve => setImmediate(resolve));

function fixture({ enabled = false, composer = true, config = library, platform = "windows", scoped = false, longSupported = true } = {}) {
    const calls = [];
    const sheets = [];
    const pages = [];
    const copies = [];
    const writes = [];
    const notices = [];
    const waits = [];
    const loads = [];
    const state = { voiceDictationEnabled: enabled, voiceDictationLanguage: "fr-FR" };
    let response = "playing";
    let place = { currentUserId: accountId, channelId, guildId };
    let schema, button, visual, account, unload;
    let loading;
    const module = registerVoiceDictation({
        platform,
        settings: { define(settings) { schema = settings; return state; } },
        native: {
            load(url, digest) { loads.push({ url, digest }); return loading ?? Promise.resolve(7); },
            call(id, symbol, input) {
                const action = symbol.slice("midnightcord_dictation_".length);
                assert.equal(symbol, `midnightcord_dictation_${action}`);
                calls.push([id, action, input]);
                if (action === "start") return "52";
                if (action === "start_v2") return longSupported ? "52" : undefined;
                if (action === "poll") return response;
                if (action === "finish") return "finishing";
                if (action === "cancel") return "cancelled";
                assert.fail(symbol);
            }
        },
        ui: {
            showSheet(options) { return new Promise(resolve => sheets.push({ ...options, resolve })); },
            copy(text) { copies.push(text); },
            toast(text) { notices.push(text); },
            ...(scoped && {
                supportsRevocablePageOnClose: true,
                openRevocablePage(options) {
                    const page = { ...options, revoked: false };
                    pages.push(page);
                    return { revoke() { page.revoked = true; page.onClose(); } };
                }
            }),
            ...(composer && {
                currentPlace: () => place,
                addComposerButton(options) {
                    button = options;
                    return Object.assign(() => { button = undefined; }, { update(options) { visual = options; } });
                },
                async insertComposerForForeground(options) { writes.push(options); return true; }
            })
        },
        sleep(ms) { return new Promise(resolve => waits.push({ ms, resolve })); },
        onAccountSwitch(fn) { account = fn; },
        onUnload(fn) { unload = fn; }
    }, config, { enabled, language: "fr-FR" });
    return {
        module, calls, loads, sheets, pages, copies, writes, notices, waits,
        get schema() { return schema; },
        get button() { return button; },
        get visual() { return visual; },
        setEnabled(value) { state.voiceDictationEnabled = value; schema.voiceDictationEnabled.onChange(); },
        pressSettings() { schema.voiceDictationToggle.onPress(); },
        pressPage(label, index = pages.length - 1) {
            const button = pages[index].sections.flatMap(section => section.buttons ?? []).find(button => button.label === label);
            assert.ok(button, label);
            button.onPress();
        },
        closePage(index = pages.length - 1) { pages[index].revoked = true; pages[index].onClose(); },
        delayLoad() {
            const gate = Promise.withResolvers();
            loading = gate.promise;
            return () => gate.resolve(7);
        },
        changeResponse(value) { response = value; },
        changePlace(value) { place = value; },
        switchAccount() { account("123456789012345679"); },
        unload() { unload(); }
    };
}

test("requires native settings enablement and explicit microphone consent before loading", async () => {
    const f = fixture();
    assert.equal(f.module.title, "VoiceDictation");
    assert.equal(f.schema.voiceDictationLanguage.default, "fr");
    f.pressSettings();
    assert.equal(f.button, undefined);
    assert.deepEqual(f.sheets, []);
    assert.deepEqual(f.loads, []);
    f.setEnabled(true);
    assert.equal(f.button.backpackId, "voice-dictation");
    f.button.onPress();
    f.button.onPress();
    assert.equal(f.sheets.length, 1);
    assert.match(f.sheets[0].text, /microphone par défaut jusqu’à dix secondes/);
    assert.deepEqual(f.calls, []);
    f.sheets[0].resolve(1);
    await turn();
    assert.deepEqual(f.loads, []);
    assert.deepEqual(f.calls, []);
});

test("ends the recording on a second click and inserts the preview into the exact foreground draft on request", async () => {
    const f = fixture({ enabled: true });
    f.button.onPress();
    f.sheets[0].resolve(0);
    await turn();
    assert.deepEqual(f.loads, [{ url: library.url, digest: library.sha256 }]);
    assert.deepEqual(f.calls, [[7, "start", "fr"], [7, "poll", "52"]]);
    assert.equal(f.waits[0].ms, 200);
    assert.equal(f.visual.label, "Terminer la dictée");
    f.button.onPress();
    assert.deepEqual(f.calls.at(-1), [7, "finish", "52"]);
    f.changeResponse("text:Bonjour !");
    f.waits[0].resolve();
    await turn();
    assert.equal(f.sheets[1].text, "Bonjour !");
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.copies, []);
    f.sheets[1].resolve(0);
    await turn();
    assert.deepEqual(f.writes, [{ accountId, channelId, text: "Bonjour ! " }]);
    assert.deepEqual(f.copies, []);
    assert.deepEqual(f.calls.at(-1), [7, "poll", "52"]);
});

test("cancels the worker on channel change and ignores a confirmed preview after account switch", async () => {
    const f = fixture({ enabled: true });
    f.pressSettings();
    f.sheets[0].resolve(0);
    await turn();
    f.changePlace({ currentUserId: accountId, channelId: "223456789012345679", guildId });
    f.changeResponse("text:À garder privé");
    f.waits[0].resolve();
    await turn();
    assert.deepEqual(f.calls.at(-1), [7, "cancel", "52"]);
    assert.equal(f.sheets.length, 1);
    f.pressSettings();
    f.sheets[1].resolve(0);
    await turn();
    assert.equal(f.sheets[2].text, "À garder privé");
    f.switchAccount();
    f.sheets[2].resolve(0);
    await turn();
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.copies, []);
});

test("offers only explicit copy of the preview on a host without a foreground composer", async () => {
    const f = fixture({ enabled: true, composer: false });
    f.changeResponse("text:Résultat local");
    f.pressSettings();
    f.sheets[0].resolve(0);
    await turn();
    assert.deepEqual(f.sheets[1].options, ["Copier", "Fermer"]);
    assert.deepEqual(f.copies, []);
    f.sheets[1].resolve(0);
    await turn();
    assert.deepEqual(f.copies, ["Résultat local"]);
    assert.deepEqual(f.writes, []);
});

test("discloses missing recognizers and invalidates capture on unload", async () => {
    const f = fixture({ enabled: true });
    f.changeResponse("no-recognizer");
    f.pressSettings();
    f.sheets[0].resolve(0);
    await turn();
    assert.match(f.notices[0], /moteur de reconnaissance Windows installé/);
    f.changeResponse("playing");
    f.button.onPress();
    f.sheets[1].resolve(0);
    await turn();
    f.unload();
    f.waits[0].resolve();
    await turn();
    assert.equal(f.button, undefined);
    assert.deepEqual(f.calls.at(-1), [7, "cancel", "52"]);
    assert.equal(f.sheets.length, 2);
});

test("keeps VoiceDictation unavailable on an unsupported platform or with an unpinned library", () => {
    assert.equal(fixture({ enabled: true, platform: "linux" }).module, undefined);
    assert.equal(fixture({ enabled: true, config: { ...library, sha256: "1" } }).module, undefined);
    assert.equal(fixture({ enabled: true, config: { ...library, url: "https://example.invalid/another.dll" } }).module, undefined);
});

test("starts one longer ticket only from the scoped page and inserts only from the final preview", async () => {
    const f = fixture({ enabled: true, scoped: true });
    f.pressSettings();
    assert.equal(f.pages.length, 1);
    assert.deepEqual(f.sheets, []);
    assert.deepEqual(f.loads, []);
    assert.deepEqual(f.calls, []);
    assert.equal(f.waits[0].ms, 1_000);
    f.pressPage("Dicter jusqu’à trente secondes");
    f.pressPage("Dicter jusqu’à dix secondes");
    await turn();
    assert.deepEqual(f.calls, [[7, "start_v2", "fr"], [7, "poll", "52"]]);
    assert.equal(f.waits.at(-1).ms, 200);
    for (let count = 0; count < 61; count++) {
        f.waits.at(-1).resolve();
        await turn();
    }
    assert.deepEqual(f.calls.at(-1), [7, "poll", "52"]);
    assert.equal(f.pages[0].revoked, false);
    f.pressPage("Terminer et relire");
    assert.deepEqual(f.calls.at(-1), [7, "finish", "52"]);
    f.changeResponse("text:Un résultat à relire.");
    f.waits.at(-1).resolve();
    await turn();
    assert.equal(f.pages[0].revoked, true);
    assert.equal(f.pages[1].sections[0].text, "Un résultat à relire.");
    assert.deepEqual(f.copies, []);
    assert.deepEqual(f.writes, []);
    f.pressPage("Insérer dans le brouillon");
    f.pressPage("Insérer dans le brouillon");
    await turn();
    assert.deepEqual(f.writes, [{ accountId, channelId, text: "Un résultat à relire. " }]);
    assert.equal(f.pages[1].revoked, true);
});

test("closing the recording page prevents a pending load from touching the microphone", async () => {
    const f = fixture({ enabled: true, scoped: true });
    const release = f.delayLoad();
    f.pressSettings();
    f.pressPage("Dicter jusqu’à trente secondes");
    assert.equal(f.loads.length, 1);
    f.closePage();
    release();
    await turn();
    assert.deepEqual(f.calls, []);
    assert.equal(f.pages[0].revoked, true);
});

test("revokes a long recording on close, cancel, account switch or a changed verified room", async t => {
    for (const [label, revoke] of [
        ["page closed", f => f.closePage()],
        ["cancel button", f => f.pressPage("Annuler")],
        ["account switched", f => f.switchAccount()],
        ["channel changed", f => {
            f.changePlace({ currentUserId: accountId, channelId: "223456789012345679", guildId });
            f.waits.at(-1).resolve();
        }],
        ["guild witness changed", f => {
            f.changePlace({ currentUserId: accountId, channelId, guildId: "323456789012345679" });
            f.waits.at(-1).resolve();
        }]
    ]) await t.test(label, async () => {
        const f = fixture({ enabled: true, scoped: true });
        f.pressSettings();
        f.pressPage("Dicter jusqu’à trente secondes");
        await turn();
        f.changeResponse("text:Ce texte privé ne doit pas parvenir à l’aperçu.");
        revoke(f);
        if (label === "channel changed" || label === "guild witness changed") await turn();
        assert.deepEqual(f.calls.at(-1), [7, "cancel", "52"]);
        f.waits.forEach(wait => wait.resolve());
        await turn();
        assert.equal(f.pages.length, 1);
        assert.equal(f.pages[0].revoked, true);
        assert.deepEqual(f.writes, []);
        assert.deepEqual(f.copies, []);
    });
});

test("revokes the visible transcript on account change and ignores its old actions", async () => {
    const f = fixture({ enabled: true, scoped: true });
    f.pressSettings();
    f.changeResponse("text:Résultat privé");
    f.pressPage("Dicter jusqu’à trente secondes");
    await turn();
    f.switchAccount();
    assert.equal(f.pages[1].revoked, true);
    f.pressPage("Copier", 1);
    f.pressPage("Insérer dans le brouillon", 1);
    assert.deepEqual(f.copies, []);
    assert.deepEqual(f.writes, []);
});

test("leaves the older DLL's short path explicit when long dictation is unavailable", async () => {
    const f = fixture({ enabled: true, scoped: true, longSupported: false });
    f.pressSettings();
    f.pressPage("Dicter jusqu’à trente secondes");
    await turn();
    assert.deepEqual(f.calls, [[7, "start_v2", "fr"]]);
    assert.match(f.notices[0], /trente secondes est indisponible/);
    f.pressSettings();
    f.pressPage("Dicter jusqu’à dix secondes");
    await turn();
    assert.deepEqual(f.calls.slice(1), [[7, "start", "fr"], [7, "poll", "52"]]);
    f.closePage();
    assert.deepEqual(f.calls.at(-1), [7, "cancel", "52"]);
});
