/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";
import { registerStartupTimings } from "../startup-timings.mts";

const timings = { engineMs: 2, pluginsPreparedMs: 8, javascriptMs: 18, wasmMs: 47, totalMs: 51, wasmAvailable: true };

function fixture(initial = timings, enabled = false) {
    const pages = [];
    const notices = [];
    let schema, onUnload, onSwitch, duringOpen, reads = 0;
    const settings = { startupTimingsEnabled: enabled };
    const host = {
        startupTimings() { reads++; return initial; },
        settings: { define(spec) { schema = spec; return settings; } },
        ui: {
            supportsRevocablePageOnClose: true,
            toast: message => notices.push(message),
            openRevocablePage(options) {
                const page = { options, revoked: false, revoke() { this.revoked = true; options.onClose(); } };
                pages.push(page);
                duringOpen?.();
                return page;
            }
        },
        onUnload(fn) { onUnload = fn; },
        onAccountSwitch(fn) { onSwitch = fn; }
    };
    return {
        host, pages, notices,
        get reads() { return reads; },
        setEnabled(value) { settings.startupTimingsEnabled = value; schema.startupTimingsEnabled.onChange(); },
        duringOpen(fn) { duringOpen = fn; },
        switchAccount() { onSwitch(); },
        stop() { onUnload(); }
    };
}

test("opens measured native startup stages only from an enabled settings action", () => {
    const f = fixture();
    const tool = registerStartupTimings(f.host);
    tool.buttons[0].onPress();
    assert.equal(f.reads, 0);
    f.setEnabled(true);
    tool.buttons[0].onPress();
    assert.deepEqual(f.pages[0].options.sections.map(item => item.text), [
        "2 ms · depuis le démarrage 2 ms", "6 ms · depuis le démarrage 8 ms",
        "10 ms · depuis le démarrage 18 ms", "29 ms · depuis le démarrage 47 ms",
        "4 ms · depuis le démarrage 51 ms"
    ]);
    f.setEnabled(false);
    assert.equal(f.pages[0].revoked, true);
});

test("does not render a partial or nonmonotonic trace, and labels unavailable WASM initialization", () => {
    for (const value of [null, { ...timings, javascriptMs: 5 }, { ...timings, wasmMs: Infinity }]) {
        const f = fixture(value, true);
        registerStartupTimings(f.host).buttons[0].onPress();
        assert.equal(f.pages.length, 0);
        assert.equal(f.notices.length, 1);
    }
    const f = fixture({ ...timings, wasmAvailable: false }, true);
    registerStartupTimings(f.host).buttons[0].onPress();
    assert.match(f.pages[0].options.sections[3].text, /composants indisponibles$/u);
    assert.equal(registerStartupTimings({ ...f.host, startupTimings: undefined }), undefined);
});

test("revokes replacement pages, account changes while opening, and the final page on unload", () => {
    const f = fixture(timings, true);
    const view = registerStartupTimings(f.host).buttons[0];
    view.onPress();
    f.duringOpen(() => f.switchAccount());
    view.onPress();
    assert.deepEqual(f.pages.map(p => p.revoked), [true, true]);
    f.duringOpen(undefined);
    view.onPress();
    assert.equal(f.pages[2].revoked, false);
    f.stop();
    view.onPress();
    assert.equal(f.pages[2].revoked, true);
    assert.equal(f.pages.length, 3);
});
