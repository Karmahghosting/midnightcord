/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { addCompanionSettings, addSettingsShare } from "../../../scripts/build/buildSunbirdWasm.mjs";

const stem = "Midnightcord-DesktopSuite";
const volume = "Midnightcord-NotificationVolume";
const header = Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
const original = '{ "description": "Volume déjà prêt", "version":"0.1.0", "author":"Midnightcord", "platform":["desktop"], "extra":{ "label":"Été" } }\n';

function leb(length) {
    const output = [];
    do {
        const remaining = length >>> 7;
        output.push((length & 127) | (remaining ? 128 : 0));
        length = remaining;
    } while (length);
    return Buffer.from(output);
}

function custom(name, text) {
    const label = Buffer.from(name);
    const payload = Buffer.concat([leb(label.length), label, Buffer.from(text)]);
    return Buffer.concat([Buffer.from([0]), leb(payload.length), payload]);
}

const manifest = custom("sunbird:manifest", original);

function metadata(moduleBytes, name) {
    return WebAssembly.Module.customSections(new WebAssembly.Module(moduleBytes), name).map(payload => Buffer.from(payload));
}

test("enriches only the compiler manifest and preserves original metadata and every other section", () => {
    const prefix = custom("first", Buffer.from([0xff, 0, 0x02]));
    const suffix = custom("last", "inconnu");
    const input = Buffer.concat([header, prefix, manifest, suffix]);
    const previous = Buffer.from(input);
    const enriched = addSettingsShare(input, stem, volume);
    assert.deepEqual(input, previous);
    assert.deepEqual(enriched.core.subarray(0, header.length + prefix.length), Buffer.concat([header, prefix]));
    assert.deepEqual(enriched.core.subarray(-suffix.length), suffix);
    assert.deepEqual(metadata(enriched.core, "first"), metadata(input, "first"));
    const [rewritten] = metadata(enriched.core, "sunbird:manifest");
    assert.deepEqual(rewritten, enriched.manifest);
    const { "settings-share": sharing, ...preserved } = JSON.parse(rewritten);
    assert.deepEqual(preserved, JSON.parse(original));
    assert.deepEqual(sharing, { suite: "org.midnightcord.display", coordinator: stem, keys: [{ key: "notificationVolume", kind: { type: "number", min: 0, max: 100 }, write: true, sync: true }] });
    assert.ok(rewritten.toString().startsWith(original.slice(0, original.lastIndexOf("}"))));
});

test("shares only the named module's approved setting declarations", () => {
    const core = Buffer.concat([header, manifest]);
    for (const [component, keys] of [
        ["Midnightcord-PlainFolderIcon", ["enabled"]],
        ["Midnightcord-RoleColorEverywhere", ["chatMentions", "memberList", "voiceUsers", "reactorsList", "pollResults"]],
        ["Midnightcord-AlwaysSuper", ["superReactByDefault"]],
        ["Midnightcord-IgnoreActivities", ["ignorePlaying", "ignoreStreaming", "ignoreListening", "ignoreWatching", "ignoreCompeting"]],
        ["Midnightcord-CharacterCounter", ["colorEffects"]],
        ["Midnightcord-SpotifyActivityToggle", ["showAccountButton"]],
        ["Midnightcord-BetterActivities", ["memberList", "specialFirst", "userPopout"]],
        ["Midnightcord-NoBlockedMessages", ["alsoHideIgnoredUsers", "allowAutoModMessages", "hideBlockedUserReplies", "defaultHideUsers"]],
        ["Midnightcord-BetterFolders", ["sidebar", "sidebarAnim", "closeAllFolders", "closeAllHomeButton", "closeOthers", "closeServerFolder", "forceOpen"]],
        ["Midnightcord-BlurNsfw", ["enabled", "blurAllChannels"]],
        ["Midnightcord-UserVoiceShow", ["showInMemberList", "showInMessages"]],
        ["Midnightcord-TypingIndicator", ["includeCurrentChannel", "includeBlockedUsers"]],
        ["Midnightcord-SilentTyping", ["enabledGlobally", "defaultHidden"]],
        ["Midnightcord-StreamingCodecDisabler", ["disableAv1Codec", "disableH265Codec", "disableH264Codec", "disableVP8Codec", "disableVP9Codec"]],
        ["Midnightcord-CallTimer", ["showSeconds", "allCallTimers", "trackSelf"]]
    ]) {
        const { manifest: enriched } = addSettingsShare(core, stem, component);
        assert.deepEqual(JSON.parse(enriched)["settings-share"], {
            suite: "org.midnightcord.display", coordinator: stem,
            keys: keys.map(key => ({ key, kind: { type: "switch" }, write: true, sync: true }))
        });
    }
    const { manifest: colors } = addSettingsShare(core, stem, "Midnightcord-IrcColors");
    assert.deepEqual(JSON.parse(colors)["settings-share"], {
        suite: "org.midnightcord.display", coordinator: stem,
        keys: [
            ...["applyColorOnlyToUsersWithoutColor", "applyColorOnlyInDms", "memberListColors"]
                .map(key => ({ key, kind: { type: "switch" }, write: true, sync: true })),
            { key: "lightness", kind: { type: "number", min: 0, max: 100 }, write: true, sync: true }
        ]
    });
    const { manifest: voice } = addSettingsShare(core, stem, "Midnightcord-VoiceChannelLog");
    assert.deepEqual(JSON.parse(voice)["settings-share"], {
        suite: "org.midnightcord.display", coordinator: stem,
        keys: [
            ...["logJoinLeave", "logSoundboard", "logMuteDeafen", "logVideo", "logStream", "ignoreBlockedUsers"]
                .map(key => ({ key, kind: { type: "switch" }, write: true, sync: true })),
            { key: "soundboardVolume", kind: { type: "number", min: 0, max: 1 }, write: true, sync: true }
        ]
    });
    const { manifest: quietHours } = addSettingsShare(core, stem, "Midnightcord-QuietHoursSounds");
    assert.deepEqual(JSON.parse(quietHours)["settings-share"], {
        suite: "org.midnightcord.display", coordinator: stem,
        keys: [
            { key: "quietHoursEnabled", kind: { type: "switch" }, write: true, sync: true },
            { key: "quietStart", kind: { type: "local-time" }, write: true, sync: true },
            { key: "quietEnd", kind: { type: "local-time" }, write: true, sync: true }
        ]
    });
    const { manifest: reactions } = addSettingsShare(core, stem, "Midnightcord-MoreQuickReactions");
    assert.deepEqual(JSON.parse(reactions)["settings-share"], {
        suite: "org.midnightcord.display", coordinator: stem,
        keys: [{ key: "reactionCount", kind: { type: "number", min: 1, max: 20 }, "integer-only": true, write: true, sync: true }]
    });
    assert.throws(() => addSettingsShare(core, stem, "Midnightcord-TimestampPicker"), /inconnu/);
});

test("rejects unsafe stems and missing, duplicated, oversized or malformed compiler manifests", () => {
    const core = Buffer.concat([header, manifest]);
    for (const bad of ["../Midnightcord-DesktopSuite", "Midnightcord-DesktopSuite.js", "Midnightcord-Foo\n", "", 42]) {
        assert.throws(() => addSettingsShare(core, bad, volume), /coordinateur/);
    }
    for (const artifact of [
        header, Buffer.concat([header, manifest, manifest]), Buffer.concat([header, custom("sunbird:manifest", "null")]),
        Buffer.concat([header, custom("sunbird:manifest", Buffer.from([0xff]))]),
        Buffer.concat([header, custom("sunbird:manifest", original + " ".repeat(17_000))]),
        Buffer.concat([core, Buffer.from([0, 0x80])]), Buffer.concat([core, Buffer.from([0, 255, 255, 255, 255, 0x20])]),
        Buffer.concat([header, custom("sunbird:manifest", JSON.stringify({ ...JSON.parse(original), "settings-share": null }))])
    ]) assert.throws(() => addSettingsShare(artifact, stem, volume), /Manifeste/);
});

test("declares permission to open a companion’s native settings without sharing undeclared values", () => {
    const core = Buffer.concat([header, manifest]);
    const identity = { suite: "org.midnightcord.display", coordinator: stem };
    const attached = addCompanionSettings(core, stem, volume);
    const companion = JSON.parse(attached.manifest);
    assert.deepEqual(companion["companion-settings"], identity);
    assert.deepEqual(companion["settings-share"], JSON.parse(addSettingsShare(core, stem, volume).manifest)["settings-share"]);
    const picker = JSON.parse(addCompanionSettings(core, stem, "Midnightcord-TimestampPicker").manifest);
    assert.deepEqual(picker, { ...JSON.parse(original), "companion-settings": identity });
    assert.throws(() => addCompanionSettings(attached.core, stem, volume), /Manifeste/);
    assert.throws(() => addCompanionSettings(core, stem, "Midnightcord-A/../B"), /invalide/);
});

test("legacy artifacts keep double-click settings private and the choice build declares only manual choices", () => {
    const core = Buffer.concat([header, manifest]);
    const id = "Midnightcord-MessageClickActions";
    const baseline = JSON.parse(addCompanionSettings(core, stem, id).manifest);
    assert.deepEqual(baseline["companion-settings"], { suite: "org.midnightcord.display", coordinator: stem });
    assert.equal(Object.hasOwn(baseline, "settings-share"), false);
    const candidate = JSON.parse(addCompanionSettings(core, stem, id, true).manifest);
    assert.deepEqual(candidate["settings-share"], {
        suite: "org.midnightcord.display", coordinator: stem,
        keys: [
            { key: "doubleClickAction", kind: { type: "choice", values: ["EDIT", "REPLY", "COPY_LINK", "COPY_ID", "COPY_CONTENT", "COPY_USER_ID", "NONE"] }, write: true },
            { key: "doubleClickOthersAction", kind: { type: "choice", values: ["REPLY", "COPY_LINK", "COPY_ID", "COPY_CONTENT", "COPY_USER_ID", "NONE"] }, write: true },
            { key: "doubleClickModifier", kind: { type: "choice", values: ["NONE", "CTRL", "SHIFT"] }, write: true }
        ]
    });
});

test("the choice build shares only display preferences for the server list indicators", () => {
    const core = Buffer.concat([header, manifest]);
    const id = "Midnightcord-ServerListIndicators";
    const baseline = JSON.parse(addCompanionSettings(core, stem, id).manifest);
    assert.deepEqual(baseline["companion-settings"], { suite: "org.midnightcord.display", coordinator: stem });
    assert.equal(Object.hasOwn(baseline, "settings-share"), false);
    const candidate = JSON.parse(addCompanionSettings(core, stem, id, true).manifest);
    assert.deepEqual(candidate["settings-share"], {
        suite: "org.midnightcord.display", coordinator: stem,
        keys: [
            { key: "mode", kind: { type: "choice", values: ["servers", "friends", "both"] }, write: true },
            { key: "useCompact", kind: { type: "switch" }, write: true }
        ]
    });
});

test("componentizes and validates a real pinned NotificationVolume core offline", {
    skip: !process.env.MIDNIGHTCORD_NOTIFICATION_CORE || !process.env.MIDNIGHTCORD_WASM_TOOLS
}, async t => {
    const input = await readFile(process.env.MIDNIGHTCORD_NOTIFICATION_CORE);
    const directory = await mkdtemp(join(tmpdir(), "midnightcord-settings-wasm-test-"));
    const core = join(directory, "volume.core.wasm");
    const component = join(directory, "volume.wasm");
    t.after(async () => {
        for (const path of [core, component]) await unlink(path).catch(error => { if (error.code !== "ENOENT") throw error; });
        await rmdir(directory);
    });
    const enriched = addSettingsShare(input, stem, volume);
    await writeFile(core, enriched.core, { flag: "wx" });
    const wasm = (...args) => {
        const result = spawnSync(process.env.MIDNIGHTCORD_WASM_TOOLS, args, { encoding: "utf8", windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
        assert.equal(result.status, 0, result.stderr || String(result.error));
        return result.stdout;
    };
    wasm("component", "new", core, "-o", component);
    wasm("validate", "--features", "component-model", component);
    const verified = await readFile(component);
    assert.ok(verified.includes(enriched.manifest));
    assert.deepEqual(await readFile(process.env.MIDNIGHTCORD_NOTIFICATION_CORE), input);
});
