/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Midnightcord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

import { transformSync } from "esbuild";
import ts from "typescript";

function load(source, globals) {
    const { code } = transformSync(source, { loader: "ts", format: "cjs" });
    const module = { exports: {} };
    runInNewContext(code, { module, exports: module.exports, URL, ...globals });
    return module.exports;
}

const patcher = readFileSync(new URL("../src/main/patcher.ts", import.meta.url), "utf8");
const syntax = ts.createSourceFile("patcher.ts", patcher, ts.ScriptTarget.Latest);
const declarations = new Map();
function visit(node) {
    if (ts.isFunctionDeclaration(node) && node.name) {
        declarations.set(node.name.text, node);
    }
    ts.forEachChild(node, visit);
}
visit(syntax);
const functions = ["isInternalAppUrl", "patchWebContents"].map(name => {
    const declaration = declarations.get(name);
    assert(declaration, `Expected ${name} in the production patcher`);
    return declaration.getText(syntax);
}).join("\n");
const { isDiscordNativePopout } = load(
    readFileSync(new URL("../src/main/utils/discordPopout.ts", import.meta.url), "utf8")
);

function webContents(url) {
    return Object.assign(new EventEmitter(), {
        getURL: () => url,
        setWindowOpenHandler(handler) {
            this.open = handler;
        }
    });
}

function fixture(openerUrl, childUrl, title = "") {
    const windowChanges = [];
    const externalLinks = [];
    const deferred = [];
    const parent = webContents(openerUrl);
    const child = Object.assign(new EventEmitter(), {
        webContents: webContents(childUrl),
        getTitle: () => title,
        isDestroyed: () => windowChanges.some(([action]) => action === "destroy"),
        hide: () => windowChanges.push(["hide"]),
        setOpacity: value => windowChanges.push(["opacity", value]),
        setSkipTaskbar: value => windowChanges.push(["skipTaskbar", value]),
        setBackgroundColor: value => windowChanges.push(["background", value]),
        destroy: () => windowChanges.push(["destroy"])
    });
    const { patchWebContents } = load(`${functions}\nexport { patchWebContents };`, {
        isDiscordNativePopout,
        electron: { shell: { openExternal: async url => { externalLinks.push(url); } } },
        setImmediate: callback => deferred.push(callback)
    });
    patchWebContents(parent);
    return {
        parent,
        child,
        windowChanges,
        externalLinks,
        create(details) {
            parent.emit("did-create-window", child, details);
            deferred.splice(0).forEach(callback => callback());
        }
    };
}

const channels = ["discord.com", "discordapp.com", "canary.discord.com", "ptb.discord.com"];

for (const host of channels) {
    test(`Discord's native popout keeps its window options on ${host}`, () => {
        const parentUrl = `https://${host}/channels/@me`;
        const details = { url: `https://${host}/popout?fixture=voice`, frameName: "DISCORD_TestVoicePopout" };
        const state = fixture(parentUrl, "about:blank", "Discord Popout");

        assert(isDiscordNativePopout(parentUrl, details.url, details.frameName));
        const decision = state.parent.open(details);
        assert.equal(decision.action, "allow");
        assert.equal(decision.overrideBrowserWindowOptions, undefined);

        assert.deepEqual(state.externalLinks, []);
    });
}

test("native setup can open a popout while the child is still loading or has a generic title", () => {
    const state = fixture("https://discord.com/channels/@me", "about:blank", "Discord Popout");
    state.create({ url: "https://discord.com/popout", frameName: "DISCORD_TestStreamPopout" });
    state.child.emit("page-title-updated", {}, "Discord Popup");

    assert.deepEqual(state.windowChanges, []);
    assert.deepEqual(state.externalLinks, []);
});

test("the native popout exception only recognizes the supported Discord origin, route and frame", () => {
    const parent = "https://discord.com/channels/@me";
    const popout = "https://discord.com/popout";
    const frame = "DISCORD_TestStreamPopout";
    for (const [opener, target, name] of [
        [parent, "https://example.com/popout", frame],
        [parent, "https://canary.discord.com/popout", frame],
        [parent, "https://discord.com/popout/other", frame],
        [parent, "http://discord.com/popout", frame],
        [parent, "about:blank", frame],
        [parent, popout, "regular-window"],
        [parent, popout, "DISCORD_OutOfProcessOverlay"],
        ["about:blank", popout, frame]
    ]) {
        assert(!isDiscordNativePopout(opener, target, name));
    }
});

test("the Discord overlay keeps its own handling", () => {
    const parentUrl = "https://discord.com/channels/@me";
    const details = { url: "https://discord.com/popout", frameName: "DISCORD_OutOfProcessOverlay" };
    const state = fixture(parentUrl, details.url, "Discord Overlay");

    const decision = state.parent.open(details);
    assert.equal(decision.action, "allow");
    assert.equal(decision.overrideBrowserWindowOptions?.transparent, true);

    state.create(details);
    assert.deepEqual(state.windowChanges, [["background", "#00000000"]]);
    assert.deepEqual(state.externalLinks, []);
});

test("ordinary blank windows remain hidden and external links still open outside Discord", () => {
    const state = fixture("https://discord.com/channels/@me", "about:blank");
    const blank = { url: "about:blank", frameName: "" };
    const decision = state.parent.open(blank);
    assert.equal(decision.action, "allow");
    assert.equal(decision.overrideBrowserWindowOptions?.show, false);

    state.create(blank);
    assert.deepEqual(state.windowChanges, [
        ["hide"], ["opacity", 0], ["skipTaskbar", true], ["destroy"]
    ]);

    const external = "https://example.com/";
    assert.equal(state.parent.open({ url: external, frameName: "regular-window" }).action, "deny");
    assert.deepEqual(state.externalLinks, [external]);
});
