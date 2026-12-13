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

test("the local DiscordBridge pairing code is withheld and redacted in SecretGuard", () => {
    const { interceptor, notices } = fixture({ enabled: true });
    const pairing = "mcdb1." + "a".repeat(32) + "." + "b".repeat(64);
    assert.equal(interceptor("Code : " + pairing), false);
    assert.match(notices[0], /valeur sensible/u);
    assert.doesNotMatch(notices[0], /mcdb1|aaaa|bbbb/u);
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

const scope = { currentUserId: "123456789012345678", channelId: "223456789012345678" };

function nativeFixture(transform, currentPlace) {
    let interceptor;
    let switchAccount;
    let unload;
    let settingChanged;
    let removals = 0;
    const prompts = [];
    const notices = [];
    const settings = { secretGuardEnabled: true };
    registerSecretGuard({
        settings: {
            define({ secretGuardEnabled }) {
                settingChanged = secretGuardEnabled.onChange;
                return settings;
            }
        },
        messages: {
            onSend(hook) {
                interceptor = hook;
                return () => { removals++; };
            }
        },
        ui: {
            ...(currentPlace && { currentPlace }),
            choose(options) {
                const choice = Promise.withResolvers();
                prompts.push({ options, ...choice });
                return choice.promise;
            },
            toast(value) { notices.push(value); }
        },
        onAccountSwitch(fn) { switchAccount = fn; },
        onUnload(fn) { unload = fn; }
    }, { enabled: true }, transform);
    return {
        prompts, notices, switchAccount, unload, interceptor,
        get removals() { return removals; },
        change(enabled) { settings.secretGuardEnabled = enabled; settingChanged(); },
        async settle(index, choice) {
            prompts[index].resolve(choice);
            await Promise.resolve();
        }
    };
}

test("the native prompt is redacted and approves only one manual retry of the exact text", async () => {
    const f = nativeFixture(text => text + " suffix");
    const text = "private note ghp_" + payload;
    assert.equal(f.interceptor(text, scope), false);
    assert.equal(f.interceptor(text, scope), false);
    assert.equal(f.prompts.length, 1);
    const { message, options } = f.prompts[0].options;
    assert.equal(options[0], "Annuler");
    assert.match(message, /clé API/);
    assert.doesNotMatch(JSON.stringify(f.prompts[0].options), new RegExp(payload + "|private note"));

    await f.settle(0, 1);
    assert.equal(f.interceptor(text, scope), text + " suffix");
    assert.equal(f.interceptor(text, scope), false);
    assert.equal(f.prompts.length, 2);
    assert(f.notices.every(notice => !notice.includes(payload) && !notice.includes("private note")));
});

test("desktop confirmations with no cached sender are bound to the native foreground account and channel", async () => {
    let place = { ...scope };
    const f = nativeFixture(undefined, () => place);
    const text = "ghp_" + payload;
    const commandContext = { currentUserId: null, channelId: scope.channelId };
    assert.equal(f.interceptor(text, { ...commandContext, channelId: "323456789012345678" }), false);
    assert.equal(f.prompts.length, 0);

    assert.equal(f.interceptor(text, commandContext), false);
    place = { ...scope, currentUserId: "423456789012345678" };
    await f.settle(0, 1);
    place = { ...scope };
    assert.equal(f.interceptor(text, commandContext), false);
    assert.equal(f.prompts.length, 2);

    await f.settle(1, 1);
    assert.equal(f.interceptor(text, commandContext), undefined);
    assert.equal(f.interceptor(text, commandContext), false);
    assert.equal(f.prompts.length, 3);
});

test("the approval checks both original and transformed text and ignores superseded modal results", async () => {
    let suffix = " alpha";
    const f = nativeFixture(() => `ghp_${payload}${suffix}`);
    const original = "review me";
    assert.equal(f.interceptor(original, scope), false);
    await f.settle(0, 1);
    assert.equal(f.interceptor("changed original", scope), false);
    await f.settle(1, 1);
    suffix = " beta";
    assert.equal(f.interceptor("changed original", scope), false);
    suffix = " gamma";
    assert.equal(f.interceptor("changed original", scope), false);
    await f.settle(2, 1);
    assert.equal(f.interceptor("changed original", scope), false);
    await f.settle(3, 1);
    assert.equal(f.interceptor("changed original", scope), `ghp_${payload} gamma`);
});

test("scope changes, disabled protection, unload and expiry revoke pending or approved retries", async t => {
    let now = 123_000;
    t.mock.method(Date, "now", () => now);
    const f = nativeFixture();
    const text = `ghp_${payload}`;
    const otherChannel = { ...scope, channelId: "323456789012345678" };
    const otherAccount = { ...scope, currentUserId: "423456789012345678" };
    assert.equal(f.interceptor(text, scope), false);
    await f.settle(0, 1);
    assert.equal(f.interceptor(text, otherChannel), false);
    await f.settle(1, 1);
    assert.equal(f.interceptor(text, { ...otherChannel, currentUserId: otherAccount.currentUserId }), false);

    f.switchAccount();
    await f.settle(2, 1);
    assert.equal(f.interceptor(text, scope), false);
    await f.settle(3, 1);
    now += 30_000;
    assert.equal(f.interceptor(text, scope), false);
    await f.settle(4, 1);
    f.change(false);
    f.change(true);
    assert.equal(f.interceptor(text, scope), false);

    f.unload();
    const notifications = f.notices.length;
    await f.settle(5, 1);
    assert.equal(f.notices.length, notifications);
    assert.equal(f.removals, 1);
});

test("a dismiss, a rejected or expired prompt and unsupported text never permit a retry", async t => {
    let now = 456_000;
    t.mock.method(Date, "now", () => now);
    const f = nativeFixture();
    const text = `ghp_${payload}`;
    assert.equal(f.interceptor(null, scope), false);
    assert.equal(f.interceptor("x".repeat(32_001), scope), false);
    assert.equal(f.interceptor(text, { ...scope, channelId: null }), false);
    assert.equal(f.prompts.length, 0);

    assert.equal(f.interceptor(text, scope), false);
    await f.settle(0, -1);
    assert.equal(f.interceptor(text, scope), false);
    f.prompts[1].reject(new Error(text));
    await Promise.resolve();
    assert.equal(f.interceptor(text, scope), false);
    now += 30_001;
    await f.settle(2, 1);
    assert.equal(f.interceptor(text, scope), false);
    assert.equal(f.prompts.length, 4);
    assert(f.notices.every(notice => !notice.includes(payload)));
});
