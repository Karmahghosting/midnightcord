/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";

import cloudCrypto from "../../../src/api/SettingsSync/cloudCrypto.ts";
import { readCloudBackupPreferences } from "../cloud-backup.mts";
import { startSunbirdCloudLoopback } from "../cloud-loopback.mjs";
import { startMidnightcord } from "../index.mjs";
import { maxPortableSettingsBytes } from "../portable-settings.mjs";

const code = "mcl1." + "A".repeat(43);
const writeCode = "mcl2." + "A".repeat(43);
const account = "123456789012345678";

const revision = version => '"' + version + "-" + "A".repeat(43) + '"';
const json = (body, status = 200) => ({ status, ok: status === 200, text: () => JSON.stringify(body) });

function fixture(pairingCode = code, writableSwitches = []) {
    const commands = new Map();
    const settings = {};
    const switches = [];
    const wakes = [];
    const requests = [];
    const notices = [];
    let snapshot = { UnitConverter: { myUnits: "metric" }, CopyEmojiMarkdown: { enabled: true } };
    let respond = () => Promise.resolve({ status: 200, ok: true, text: () => JSON.stringify({ schema: 1, plugins: snapshot }) });
    let approval = () => Promise.resolve(0);
    let composer;
    let page;
    let onWrite;
    const host = {
        commands: { register(command) { commands.set(command.name, command); } },
        onAccountSwitch(handler) { switches.push(handler); },
        onUnload() {},
        sleep(ms) { return new Promise(resolve => wakes.push({ ms, resolve })); },
        fetch(url, init) {
            requests.push({ url, init });
            return respond(url, init);
        },
        settings: {
            define(schema) {
                for (const [key, spec] of Object.entries(schema)) {
                    let value = spec.default;
                    Object.defineProperty(settings, key, {
                        get: () => value,
                        // v0.8.1 exposes a setter for the units select only.
                        ...((spec.type === "select" || writableSwitches.includes(key)) && { set(next) { value = next; onWrite?.(key); } })
                    });
                }
                return settings;
            }
        },
        ui: {
            addComposerButton(button) { composer = button; },
            addMessageAction() {},
            showSheet() { return approval(); },
            toast(text) { notices.push(text); },
            copy() {},
            openPage(options) { page = options; }
        }
    };
    startMidnightcord(host);
    const command = commands.get("midnightcord-cloud-demarrer");
    return {
        settings, requests, wakes, notices,
        async pair() {
            await command.execute("", { currentUserId: account, options: { code: pairingCode }, reply() {} });
            await setImmediate();
        },
        setApproval(next) { approval = next; },
        setResponder(next) { respond = next; },
        waitForWrite() { return new Promise(resolve => { onWrite = resolve; }); },
        onSettingWrite(listener) { onWrite = listener; },
        setSnapshot(next) { snapshot = next; },
        async tick() { wakes.shift().resolve(); await setImmediate(); },
        switchAccount() { switches.forEach(handler => handler("123456789012345679")); },
        stop() {
            composer.onPress({ currentUserId: account });
            page.sections.flatMap(section => section.buttons ?? []).find(button => button.label === "Arrêter la synchro Cloud").onPress();
        }
    };
}

test("automatic pull is opt-in, preserves unsupported and edited fields, and stops without another request", async () => {
    const f = fixture();
    f.setApproval(() => Promise.resolve(1));
    await f.pair();
    assert.equal(f.requests.length, 0);

    f.setApproval(() => Promise.resolve(0));
    await f.pair();
    assert.deepEqual(f.requests, [{
        url: "http://127.0.0.1:43919/v1/settings",
        init: { method: "GET", headers: { Accept: "application/json", Authorization: "Bearer " + code } }
    }]);
    assert.equal(f.settings.unitConverterUnits, "metric");
    assert.equal(f.settings.copyEmojiMarkdownEnabled, false);
    assert.equal(f.wakes[0].ms, 60_000);

    f.settings.unitConverterUnits = "imperial";
    await f.tick();
    assert.equal(f.settings.unitConverterUnits, "imperial");
    f.setSnapshot({ UnitConverter: { myUnits: "imperial" } });
    await f.tick();
    f.setSnapshot({ UnitConverter: { myUnits: "metric" } });
    await f.tick();
    assert.equal(f.settings.unitConverterUnits, "imperial");
    f.stop();
    await f.tick();
    assert.equal(f.requests.length, 4);
    assert(f.notices.every(notice => !notice.includes(code)));
});

test("the automatic pull counts UTF-8 bytes against the shared limit", async () => {
    const serialized = JSON.stringify({ schema: 1, plugins: {
        UnitConverter: { myUnits: "metric" },
        CustomTimestamps: { formats: { cozyFormat: "時😀 [date] HH:mm" } }
    } });
    const padded = serialized + " ".repeat(maxPortableSettingsBytes - Buffer.byteLength(serialized));
    const f = fixture();
    function respond(body) { f.setResponder(async () => ({ status: 200, ok: true, text: () => body })); }
    respond(padded + " ");
    await f.pair();
    assert.equal(f.settings.unitConverterUnits, "imperial");
    assert.match(f.notices.at(-1), /en attente/);
    respond(padded);
    await f.tick();
    assert.equal(f.settings.unitConverterUnits, "metric");
    f.stop();
});

test("a late Cloud response after switching accounts is discarded before reading its body", async () => {
    const f = fixture();
    let resolve;
    f.setResponder(() => new Promise(next => { resolve = next; }));
    await f.pair();
    f.switchAccount();
    let bodyRead = false;
    resolve({ status: 200, ok: true, text() { bodyRead = true; return "{}"; } });
    await setImmediate();
    assert.equal(bodyRead, false);
    assert.equal(f.settings.unitConverterUnits, "imperial");
    assert.equal(f.wakes.length, 0);
});

test("two-way pairing starts with a pull and sends only the local patch against the observed revision", async () => {
    const f = fixture(writeCode, ["copyEmojiMarkdownEnabled"]);
    let remote = { schema: 1, write: true, revision: revision(3), plugins: { UnitConverter: { myUnits: "metric" } } };
    f.setResponder(async (_, init) => {
        if (init.method === "GET") return json(remote);
        assert.equal(init.headers["If-Match"], revision(4));
        assert.deepEqual(JSON.parse(init.body), { schema: 1, plugins: { UnitConverter: { myUnits: "imperial" } } });
        remote = {
            ...remote, revision: revision(5),
            plugins: { ...remote.plugins, UnitConverter: { myUnits: "imperial" } }
        };
        return json({ schema: 1, revision: remote.revision });
    });

    await f.pair();
    assert.equal(f.settings.unitConverterUnits, "metric");
    assert.deepEqual(f.requests.map(({ init }) => init.method), ["GET"]);
    f.settings.unitConverterUnits = "imperial";
    remote = { ...remote, revision: revision(4), plugins: { ...remote.plugins, CopyEmojiMarkdown: { enabled: true } } };
    await f.tick();
    assert.equal(f.settings.copyEmojiMarkdownEnabled, true);
    await f.tick();
    assert.deepEqual(f.requests.map(({ init }) => init.method), ["GET", "GET", "PUT", "GET"]);
    f.stop();
    await f.tick();
});

test("the companion skips a queued switch write if applying another Cloud setting supersedes it", async () => {
    const f = fixture(writeCode, ["copyEmojiMarkdownEnabled"]);
    let remote = { schema: 1, write: true, revision: revision(1), plugins: {
        UnitConverter: { myUnits: "metric" }, CopyEmojiMarkdown: { enabled: false }
    } };
    f.setResponder(async (_, init) => {
        if (init.method === "GET") return json(remote);
        assert.fail("a stale switch should not be published");
    });
    await f.pair();
    assert.equal(f.settings.unitConverterUnits, "metric");
    f.settings.copyEmojiMarkdownEnabled = true;
    f.onSettingWrite(key => {
        if (key === "unitConverterUnits") f.settings.copyEmojiMarkdownEnabled = false;
    });
    remote = { ...remote, revision: revision(2), plugins: { ...remote.plugins, UnitConverter: { myUnits: "imperial" } } };
    await f.tick();
    assert.equal(f.settings.unitConverterUnits, "imperial");
    assert.equal(f.settings.copyEmojiMarkdownEnabled, false);
    await f.tick();
    assert.deepEqual(f.requests.map(({ init }) => init.method), ["GET", "GET", "GET"]);
    f.stop();
    await f.tick();
});

test("a rejected revision is checked again and a simultaneous change of that setting pauses only its upload", async () => {
    const f = fixture(writeCode, ["copyEmojiMarkdownEnabled"]);
    const remote = { schema: 1, write: true, revision: revision(2), plugins: { UnitConverter: { myUnits: "metric" } } };
    let rejected = false;
    f.setResponder(async (_, init) => {
        if (init.method === "GET") {
            return json(rejected ? { ...remote, revision: revision(3), plugins: { CopyEmojiMarkdown: { enabled: true } } } : remote);
        }
        assert.equal(rejected, false);
        assert.equal(init.headers["If-Match"], revision(2));
        rejected = true;
        return json({ error: "version_conflict" }, 412);
    });

    await f.pair();
    f.settings.unitConverterUnits = "imperial";
    await f.tick();
    await f.tick();
    await f.tick();
    assert.equal(f.settings.unitConverterUnits, "imperial");
    assert.equal(f.settings.copyEmojiMarkdownEnabled, true);
    assert.equal(f.requests.filter(({ init }) => init.method === "PUT").length, 1);
    assert.equal(f.notices.filter(text => text.includes("conflit")).length, 1);
    f.stop();
    await f.tick();
});

test("a lost write response cannot replace a newer local edit with the already-sent value", async () => {
    const f = fixture(writeCode);
    let remote = { schema: 1, write: true, revision: revision(1), plugins: { UnitConverter: { myUnits: "metric" } } };
    const requests = [];
    f.setResponder(async (_, init) => {
        if (init.method === "GET") return json(remote);
        const { plugins } = JSON.parse(init.body);
        requests.push({ revision: init.headers["If-Match"], plugins });
        remote = { ...remote, revision: revision(requests.length + 1), plugins };
        if (requests.length === 1) throw new Error("Synthetic lost write response");
        return json({ schema: 1, revision: remote.revision });
    });

    await f.pair();
    f.settings.unitConverterUnits = "imperial";
    await f.tick();
    assert.equal(requests.length, 1);
    f.settings.unitConverterUnits = "metric";
    await f.tick();
    assert.equal(f.settings.unitConverterUnits, "metric");
    assert.deepEqual(requests, [
        { revision: revision(1), plugins: { UnitConverter: { myUnits: "imperial" } } },
        { revision: revision(2), plugins: { UnitConverter: { myUnits: "metric" } } }
    ]);
    f.stop();
    await f.tick();
});

test("a snapshot must confirm every field before acknowledging an uncertain write", async () => {
    const f = fixture(writeCode, ["copyEmojiMarkdownEnabled"]);
    let remote = { schema: 1, write: true, revision: revision(1), plugins: {
        UnitConverter: { myUnits: "metric" }, CopyEmojiMarkdown: { enabled: false }
    } };
    const requests = [];
    f.setResponder(async (_, init) => {
        if (init.method === "GET") return json(remote);
        const { plugins } = JSON.parse(init.body);
        requests.push({ revision: init.headers["If-Match"], plugins });
        if (requests.length === 1) {
            remote = { ...remote, revision: revision(2), plugins: { ...remote.plugins, UnitConverter: { myUnits: "imperial" } } };
            throw new Error("Synthetic ambiguous write response");
        }
        return json({ schema: 1, revision: revision(3) });
    });

    await f.pair();
    f.settings.unitConverterUnits = "imperial";
    f.settings.copyEmojiMarkdownEnabled = true;
    await f.tick();
    f.settings.unitConverterUnits = "metric";
    await f.tick();
    assert.equal(f.settings.unitConverterUnits, "imperial");
    assert.deepEqual(requests, [
        { revision: revision(1), plugins: { UnitConverter: { myUnits: "imperial" }, CopyEmojiMarkdown: { enabled: true } } },
        { revision: revision(2), plugins: { CopyEmojiMarkdown: { enabled: true } } }
    ]);
    f.stop();
    await f.tick();
});

test("the companion restores a Cloud ciphertext fixture through the real loopback transport", { timeout: 5000 }, async () => {
    const key = cloudCrypto.createCloudKey();
    const bytes = await cloudCrypto.encryptCloudPayload(key, JSON.stringify({
        settings: { plugins: { UnitConverter: { myUnits: "metric" }, PrivatePlugin: { token: "fixture-private" } } }
    }));
    const checksum = await cloudCrypto.checksumBytes(bytes);
    const entry = { key: "settings", version: 3, size: bytes.length, checksum, etag: '"3-' + checksum + '"' };
    const remoteRequests = [];
    const bridge = await startSunbirdCloudLoopback(() => readCloudBackupPreferences(key, async (url, init) => {
        remoteRequests.push(init.method);
        if (url.endsWith("/manifest")) return Response.json({ schema: 1, entries: [entry] });
        return new Response(bytes, { headers: {
            "Content-Type": "application/octet-stream",
            ETag: entry.etag,
            "X-Midnightcord-Version": String(entry.version),
            "X-Midnightcord-Checksum": checksum
        } });
    }, { preserveMissing: true }), { port: 0 });
    try {
        const f = fixture(bridge.code);
        let body;
        f.setResponder(async (url, init) => {
            const target = new URL(url);
            target.port = bridge.port;
            const response = await fetch(target, init);
            body = await response.text();
            return { status: response.status, ok: response.ok, text: () => body };
        });
        const applied = f.waitForWrite();
        await f.pair();
        assert.equal(await applied, "unitConverterUnits");
        assert.equal(f.settings.unitConverterUnits, "metric");
        f.stop();
        await f.tick();
        assert.deepEqual(remoteRequests, ["GET", "GET"]);
        assert.deepEqual(JSON.parse(body), { schema: 1, plugins: { UnitConverter: { myUnits: "metric" } } });
    } finally {
        await bridge.close();
    }
});
