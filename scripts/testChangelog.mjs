/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Midnightcord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

import { transformSync } from "esbuild";

const source = readFileSync(new URL("../src/components/settings/tabs/changelog/index.tsx", import.meta.url), "utf8");
const { code } = transformSync(source, { loader: "tsx", format: "cjs", jsxFactory: "createElement", jsxFragment: "Fragment" });
const createElement = (type, props, ...children) => ({ type, props: { ...props, children } });
const hash = "d51b367";
const upToDate = { ok: true, value: [] };
const flush = () => new Promise(setImmediate);

function renderTree(value) {
    if (Array.isArray(value)) return value.flatMap(renderTree);
    if (!value || typeof value !== "object") return [];
    if (typeof value.type === "function") return renderTree(value.type(value.props));
    return [value, ...renderTree(value.props.children)];
}

function text(value) {
    if (Array.isArray(value)) return value.map(text).join("");
    if (value == null || typeof value === "boolean") return "";
    return typeof value === "object" ? text(value.props.children) : String(value);
}

function fixture({ lastRepoCheck = hash, result = upToDate, failToast = true } = {}) {
    const state = [];
    const effects = [];
    const calls = { notices: [], errors: [], saved: [] };
    const empty = async () => [];
    let cursor = 0;
    const React = {
        useState(initial) {
            const index = cursor++;
            if (!(index in state)) state[index] = typeof initial === "function" ? initial() : initial;
            return [state[index], value => {
                state[index] = typeof value === "function" ? value(state[index]) : value;
            }];
        },
        useEffect(effect) {
            const index = cursor++;
            if (!(index in state)) {
                state[index] = true;
                effects.push(effect);
            }
        },
        useCallback: callback => callback
    };
    function notify(message, type) {
        calls.notices.push({ message, type });
        if (failToast) Reflect.apply(undefined, null, []);
    }
    const dependencies = {
        "@api/i18n": { t: value => value },
        "@components/Icons": { DeleteIcon: "DeleteIcon" },
        "@components/settings/tabs/BaseTab": { SettingsTab: "SettingsTab", wrapTab: component => component },
        "@components/settings/tabs/updater/Components": { HashLink: "HashLink" },
        "@utils/margins": { Margins: {} },
        "@utils/updater": { UpdateLogger: { error: (...args) => calls.errors.push(args) } },
        "@webpack/common": {
            Alerts: {},
            React,
            showToast: notify,
            Toasts: {
                genId: () => "toast-id",
                show: ({ message, type }) => notify(message, type),
                Type: { SUCCESS: "success", MESSAGE: "message", FAILURE: "failure" },
                Position: { BOTTOM: 1 }
            }
        },
        "~git-hash": hash,
        "./styles.css": {},
        "./changelogManager": {
            MIDNIGHTCORD_REPO_URL: "https://github.com/Karmahghosting/midnightcord",
            initializeChangelog: async () => {},
            getChangelogHistory: empty,
            getCommitsSinceLastSeen: empty,
            getLastRepositoryCheckHash: async () => lastRepoCheck,
            getNewPlugins: empty,
            getUpdatedPlugins: empty,
            getNewSettings: async () => new Map(),
            getNewSettingsSize: () => 0,
            saveUpdateSession: async (...args) => { calls.saved.push(args); }
        },
        "./NewPluginsSection": { NewPluginsCompact: "NewPluginsCompact", NewPluginsSection: "NewPluginsSection" }
    };
    for (const name of ["Button", "Card", "Divider", "ErrorCard", "Heading", "Link", "Paragraph"])
        dependencies["@components/" + name] = { [name]: name };

    const module = { exports: {} };
    runInNewContext(code, {
        module, exports: module.exports, createElement, Fragment: Symbol("Fragment"),
        VencordNative: { updater: { getUpdates: async () => result } },
        require(name) {
            assert(Object.hasOwn(dependencies, name), "Unexpected changelog dependency: " + name);
            return dependencies[name];
        }
    });

    function render() {
        cursor = 0;
        return renderTree(module.exports.default());
    }
    const button = () => render().find(node => node.type === "Button");
    render();

    return {
        calls,
        button,
        errors: () => render().filter(node => node.type === "ErrorCard").map(text),
        content: () => render().map(text).join(" "),
        async mount() {
            for (const effect of effects.splice(0)) effect();
            await flush();
        },
        async check(nextResult) {
            result = nextResult;
            await button().props.onClick();
            await flush();
        }
    };
}

for (const lastRepoCheck of [hash, "previous-hash"]) {
    test("a failed Discord notification cannot turn a successful repository check into an error (" + lastRepoCheck + ")", async () => {
        const f = fixture({ lastRepoCheck });
        await f.mount();

        assert.equal(text(f.button()), "Repository Up to Date");
        assert.equal(f.button().props.variant, "positive");
        assert.equal(f.button().props.disabled, false);
        assert.deepEqual(f.errors(), []);
        assert.equal(f.calls.errors.length, 0);
        assert.equal(f.calls.notices.length, 1);
    });
}

test("new results are saved and displayed even when the Discord notification fails", async () => {
    const entry = { hash: "v1.32.5", message: "New changes", author: "Midnightcord" };
    const f = fixture({ result: { ok: true, value: [entry] } });
    await f.mount();

    assert.match(f.content(), /New changes/);
    assert.deepEqual(f.errors(), []);
    assert.equal(f.calls.saved[0][0][0], entry);
    assert.equal(f.calls.notices[0].type, "success");
});

test("a real GitHub failure supersedes a matching saved hash and a successful retry clears it", async () => {
    const f = fixture();
    await f.mount();
    assert.equal(f.button().props.variant, "positive");

    await f.check({ ok: false, error: { message: "GitHub unavailable" } });
    assert.equal(f.button().props.variant, "primary");
    assert.equal(f.button().props.disabled, false);
    assert.match(f.errors()[0], /GitHub unavailable/);
    assert.equal(f.calls.errors.length, 1);
    assert.equal(f.calls.notices.at(-1).type, "failure");

    await f.check(upToDate);
    assert.equal(text(f.button()), "Repository Up to Date");
    assert.deepEqual(f.errors(), []);
});
