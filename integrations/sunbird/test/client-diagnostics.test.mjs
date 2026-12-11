/*
 * Local Midnightcord capability report for Sunbird.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerClientDiagnostics } from "../client-diagnostics.mts";

function fixture() {
    const calls = [];
    const copied = [];
    const sheets = [];
    const settings = { clientDiagnosticsEnabled: false };
    let unload;
    const forbidden = () => assert.fail("diagnostics must inspect API presence only");
    const host = {
        platform: "windows",
        ui: {
            addMessageAction: forbidden,
            hideCount: forbidden,
            showSheet(options) { sheets.push(options); return Promise.resolve(-1); },
            copy: text => copied.push(text)
        },
        fonts: { supported() { calls.push("fonts"); return true; }, list: forbidden },
        themes: { supported() { calls.push("themes"); throw new Error("fixture never to disclose"); }, list: forbidden },
        commands: { register: forbidden, list: forbidden },
        storage: { get: forbidden, set: forbidden },
        fetch: forbidden,
        settings: {
            define({ clientDiagnosticsEnabled }) {
                settings.clientDiagnosticsEnabled = clientDiagnosticsEnabled.default;
                return settings;
            }
        },
        onUnload: cleanup => { unload = cleanup; }
    };
    return { calls, copied, host, settings, sheets, unload: () => unload() };
}

test("runs the report only on request and shares only known feature labels", async () => {
    const { host, calls, settings, sheets, copied } = fixture();
    const module = registerClientDiagnostics(host, undefined, () => [
        { title: "Teams GIF" }, { title: "QuickCSS" }, { title: "Teams GIF" }, { title: "fake-token /private/123456789012345678" }
    ]);
    assert.equal(settings.clientDiagnosticsEnabled, false);
    assert.deepEqual(calls, []);
    await module.buttons[0].onPress();
    assert.deepEqual(calls, []);
    assert.deepEqual(sheets, []);

    settings.clientDiagnosticsEnabled = true;
    await module.buttons[0].onPress();
    assert.deepEqual(calls, ["themes", "fonts"]);
    assert.match(sheets[0].text, /Plateforme Sunbird · Windows/);
    assert.match(sheets[0].text, /Menus de messages · Exposée/);
    assert.match(sheets[0].text, /Menus contextuels · Absente/);
    assert.match(sheets[0].text, /Requêtes HTTP · Exposée/);
    assert.match(sheets[0].text, /Masquage des compteurs · Exposée/);
    assert.match(sheets[0].text, /Thèmes · Vérification indisponible/);
    assert.match(sheets[0].text, /Polices · Prise en charge annoncée/);
    assert.match(sheets[0].text, /• QuickCSS\n• Teams GIF$/);
    assert.doesNotMatch(sheets[0].text, /fixture|123456789012345678|fake-token|\/private/);
    assert.deepEqual(copied, []);
});

test("reads live states of allowlisted modules and leaves tools and unavailable states unlabelled", async () => {
    const { host, settings, sheets } = fixture();
    const mentions = { title: "Mentions" };
    const layout = { title: "Mode discret" };
    const unavailable = { title: "Libellé Webhook" };
    const tool = { title: "Teams GIF" };
    const unknown = { title: "unexpected private label" };
    const states = new Map([[mentions, true], [layout, false]]);
    const stateReads = [];
    const module = registerClientDiagnostics(host, undefined, () => [mentions, layout, unavailable, tool, unknown], feature => {
        assert.notEqual(feature, unknown);
        stateReads.push(feature);
        if (feature === unavailable) throw new Error("private setting path");
        return states.get(feature);
    });

    await module.buttons[0].onPress();
    assert.deepEqual(stateReads, []);
    settings.clientDiagnosticsEnabled = true;
    await module.buttons[0].onPress();
    assert.match(sheets[0].text, /^• Mentions · Activé$/m);
    assert.match(sheets[0].text, /^• Mode discret · Désactivé$/m);
    assert.match(sheets[0].text, /^• Libellé Webhook$/m);
    assert.match(sheets[0].text, /^• Teams GIF$/m);
    assert.doesNotMatch(sheets[0].text, /private|unexpected/);

    states.set(mentions, false);
    states.set(layout, true);
    await module.buttons[0].onPress();
    assert.match(sheets[1].text, /^• Mentions · Désactivé$/m);
    assert.match(sheets[1].text, /^• Mode discret · Activé$/m);
    assert.equal(stateReads.length, 8);
});

test("copies the displayed snapshot only when the user explicitly chooses to copy", async () => {
    const { host, copied } = fixture();
    host.platform = "untrusted metadata";
    host.fonts.supported = () => false;
    let report;
    host.ui.showSheet = async ({ text, options }) => {
        assert.deepEqual(options, ["Copier le rapport", "Fermer"]);
        report = text;
        return 0;
    };
    const module = registerClientDiagnostics(host, { enabled: true }, () => { throw new Error("private path"); });
    await module.buttons[0].onPress();
    assert.deepEqual(copied, [report]);
    assert.match(report, /Plateforme Sunbird · Inconnue/);
    assert.match(report, /Polices · Indisponible sur cet hôte/);
    assert.match(report, /Liste indisponible$/);
    assert.doesNotMatch(report, /untrusted metadata|private path/);
});

test("ignores overlapping requests and clipboard decisions after unload", async () => {
    const { host, calls, copied, unload } = fixture();
    let choose;
    host.ui.showSheet = () => new Promise(resolve => { choose = resolve; });
    const module = registerClientDiagnostics(host, { enabled: true });
    const opening = module.buttons[0].onPress();
    await module.buttons[0].onPress();
    assert.deepEqual(calls, ["themes", "fonts"]);
    unload();
    choose(0);
    await opening;
    assert.deepEqual(copied, []);
});

test("omits the module without the public sheet and clipboard", () => {
    const { host } = fixture();
    delete host.ui.copy;
    assert.equal(registerClientDiagnostics(host), undefined);
});
