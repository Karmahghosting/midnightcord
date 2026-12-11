/*
 * Midnightcord port of the ReportServer help flow for Sunbird.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import preferencesModule from "../preferences.ts";
import { registerReportServer } from "../report-server.mts";

const { readSunbirdPreferencesFromObject } = preferencesModule;
const account = "123456789012345678";
const secondAccount = "223456789012345678";
const guildId = "323456789012345678";
const secondGuild = "423456789012345678";
const context = { target: "guild", id: guildId, guildId, currentUserId: account };

function fixture({ defaults = {}, hasOpenUrl = true } = {}) {
    let action;
    let definition;
    let unload;
    let switchAccount;
    let removed = 0;
    const settings = {};
    const sheets = [];
    const copied = [];
    const opened = [];
    const host = {
        settings: {
            define({ reportServerEnabled }) {
                definition = reportServerEnabled;
                settings.reportServerEnabled = definition.default;
                return settings;
            }
        },
        ui: {
            addMenuAction(spec) { action = spec; return () => { removed++; }; },
            showSheet(options) {
                const pending = Promise.withResolvers();
                sheets.push({ ...options, choose: pending.resolve });
                return pending.promise;
            },
            copy: id => copied.push(id),
            openUrl: hasOpenUrl ? url => opened.push(url) : undefined
        },
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { unload = handler; }
    };
    const module = registerReportServer(host, defaults);
    return {
        module, action, settings, sheets, copied, opened, host, switchAccount, unload, removed: () => removed,
        setEnabled(value) {
            settings.reportServerEnabled = value;
            definition.onChange();
        }
    };
}

test("the guild menu copies only the selected ID or opens the fixed official guide on request", async () => {
    const f = fixture();
    assert.equal(f.module.title, "Aide au signalement d’un serveur");
    assert.equal(f.action.target, "guild");
    assert.equal(f.settings.reportServerEnabled, true);
    assert.equal(f.action.visible(context), true);

    const opening = f.action.onPress(context);
    await f.action.onPress({ ...context, id: secondGuild, guildId: secondGuild });
    assert.equal(f.sheets.length, 1);
    assert.match(f.sheets[0].text, new RegExp(guildId));
    assert.doesNotMatch(f.sheets[0].text, new RegExp(account));
    assert.deepEqual(f.sheets[0].options, ["Copier l’identifiant", "Guide officiel Discord", "Fermer"]);
    assert.deepEqual(f.copied, []);
    assert.deepEqual(f.opened, []);
    f.sheets[0].choose(0);
    await opening;
    assert.deepEqual(f.copied, [guildId]);
    assert.deepEqual(f.opened, []);

    const next = f.action.onPress(context);
    f.sheets[1].choose(1);
    await next;
    assert.deepEqual(f.opened, ["https://discord.com/safety/360044103651-reporting-abusive-behavior-to-discord"]);
    assert.deepEqual(f.copied, [guildId]);
});

test("rejects malformed, ambiguous or stale selections and decisions", async () => {
    const f = fixture();
    for (const invalid of [
        { ...context, target: "channel" },
        { ...context, currentUserId: null },
        { ...context, id: guildId + "\n" },
        { ...context, id: "18446744073709551616" },
        { ...context, guildId: secondGuild }
    ]) {
        assert.equal(f.action.visible(invalid), false);
        await f.action.onPress(invalid);
    }
    assert.deepEqual(f.sheets, []);

    const old = f.action.onPress(context);
    f.switchAccount(secondAccount);
    assert.equal(f.action.visible(context), false);
    const current = f.action.onPress({ ...context, currentUserId: secondAccount });
    f.sheets[0].choose(0);
    await old;
    const currentEnabled = f.sheets[1];
    f.setEnabled(false);
    f.setEnabled(true);
    currentEnabled.choose(1);
    await current;
    assert.deepEqual(f.copied, []);
    assert.deepEqual(f.opened, []);

    const last = f.action.onPress({ ...context, currentUserId: secondAccount });
    f.unload();
    f.sheets[2].choose(0);
    await last;
    assert.equal(f.removed(), 1);
    assert.deepEqual(f.copied, []);
});

test("honors Classic's enable preference and works when the desktop cannot open links", async () => {
    const { ReportServer } = readSunbirdPreferencesFromObject({ plugins: { ReportServer: { enabled: false } } });
    assert.deepEqual(ReportServer, { enabled: false });
    const f = fixture({ defaults: ReportServer, hasOpenUrl: false });
    assert.equal(f.action.visible(context), false);
    f.setEnabled(true);
    const opening = f.action.onPress(context);
    assert.deepEqual(f.sheets[0].options, ["Copier l’identifiant", "Fermer"]);
    f.sheets[0].choose(1);
    await opening;
    assert.deepEqual(f.copied, []);
    assert.deepEqual(f.opened, []);
    delete f.host.ui.addMenuAction;
    assert.equal(registerReportServer(f.host), undefined);
});
