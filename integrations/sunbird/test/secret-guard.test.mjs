/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerSecretGuard } from "../secret-guard.mts";

const payload = "aB3dE5fG7hJ9kL2mN4pQ6rS8tU0vW1xY";
const discordFixture = `${Buffer.from("123456789012345678").toString("base64url")}.AbC123.${payload}`;

function fixture(defaults, showToast, transform) {
    let interceptor;
    const settings = {};
    const notices = [];
    const module = registerSecretGuard({
        settings: {
            define({ secretGuardEnabled }) {
                assert.equal(secretGuardEnabled.type, "switch");
                settings.secretGuardEnabled = secretGuardEnabled.default;
                return settings;
            }
        },
        messages: {
            onSend(hook) {
                assert.equal(interceptor, undefined);
                interceptor = hook;
                return () => { interceptor = undefined; };
            }
        },
        ui: { toast: showToast ?? (notice => notices.push(notice)) }
    }, defaults, transform);
    return { interceptor, settings, notices, module };
}

test("the live SecretGuard setting defaults off and can be imported or changed", () => {
    const fresh = fixture();
    assert.equal(fresh.settings.secretGuardEnabled, false);
    assert.equal(fresh.interceptor(discordFixture), undefined);
    assert.deepEqual(fresh.notices, []);
    assert.equal(fresh.module.title, "SecretGuard");

    fresh.settings.secretGuardEnabled = true;
    assert.equal(fresh.interceptor(discordFixture), false);
    fresh.settings.secretGuardEnabled = false;
    assert.equal(fresh.interceptor(discordFixture), undefined);
    assert.equal(fixture({ enabled: true }).settings.secretGuardEnabled, true);
});

test("safe text is untouched and fabricated detected secrets produce a redacted local notice", t => {
    const { interceptor, notices } = fixture({ enabled: true });
    t.mock.method(globalThis, "atob", () => assert.fail("the sandbox has no browser decoder"));
    const unavailableContext = new Proxy({}, { get: () => assert.fail("Do not read Discord context") });

    assert.equal(interceptor("Merci pour ton aide !", unavailableContext), undefined);
    assert.equal(interceptor("api_key=process.env.MY_API_KEY", unavailableContext), undefined);
    assert.equal(interceptor(`Bonjour ${discordFixture} ghp_${payload}`, unavailableContext), false);
    assert.equal(notices.length, 1);
    assert.match(notices[0], /jeton Discord, clé API/);
    assert.doesNotMatch(notices[0], /Bonjour|AbC123|aB3dE5/);
});

test("unsupported or overlong text is blocked, even if the notification fails", () => {
    const { interceptor, notices } = fixture({ enabled: true });
    assert.equal(interceptor(null), false);
    assert.match(notices[0], /pas pu être vérifié/);
    assert.equal(interceptor("x".repeat(32_001)), false);
    assert.match(notices[1], /trop long/);

    const brokenNotice = fixture({ enabled: true }, () => { throw new Error("Unavailable"); });
    assert.equal(brokenNotice.interceptor(discordFixture), false);
});

test("the single send interceptor checks both the original and the transformed message", () => {
    let transformations = 0;
    const { interceptor, notices } = fixture({ enabled: true }, undefined, text => {
        transformations++;
        if (text === "fictional transformation") return "ghp_" + payload;
        return text.toUpperCase();
    });
    assert.equal(interceptor(discordFixture), false);
    assert.equal(transformations, 0);
    assert.equal(interceptor("fictional transformation"), false);
    assert.equal(interceptor("bonjour"), "BONJOUR");
    assert.equal(transformations, 2);
    assert.equal(notices.length, 2);
    assert(notices.every(notice => !notice.includes(payload)));
});
