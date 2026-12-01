/*
 * Midnightcord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

import { transformSync } from "esbuild";

const source = readFileSync(new URL("../src/midnightcordplugins/uncompressedImages/index.tsx", import.meta.url), "utf8");
const { code } = transformSync(source, { loader: "tsx", format: "cjs" });
const menuItemId = "midnightcord-open-original-image";
const attachmentPath = "/attachments/123/456";
const signature = "ex=abc&is=def&hm=123";
const proxyUrl = `https://media.discordapp.net${attachmentPath}`;
const cdnUrl = `https://cdn.discordapp.com${attachmentPath}`;
const preview4K = `${proxyUrl}/4K.jpg?${signature}&width=640&height=360&format=webp&quality=lossy`;
const preview8K = `${proxyUrl}/8K.png?${signature}&width=1280&height=720&format=webp&quality=lossy`;
const original4K = `${cdnUrl}/4K.jpg?${signature}`;
const original8K = `${cdnUrl}/8K.png?${signature}`;

function fixture({ desktop = true } = {}) {
    class Element {
        #attributes = new Map();

        getAttribute(name) {
            return this.#attributes.get(name) ?? null;
        }

        setAttribute(name, value) {
            this.#attributes.set(name, String(value));
        }
    }

    // Store native property assignments independently of the public DOM methods.
    const { getAttribute, setAttribute } = Element.prototype;
    class HTMLImageElement extends Element {
        dataset = {};

        get src() { return getAttribute.call(this, "src") ?? ""; }
        set src(value) { setAttribute.call(this, "src", value); }
        get srcset() { return getAttribute.call(this, "srcset") ?? ""; }
        set srcset(value) { setAttribute.call(this, "srcset", value); }
    }

    const existing = new HTMLImageElement();
    existing.src = preview4K;
    const requests = [];
    const opened = [];
    const document = {
        getElementsByTagName(tag) {
            assert.equal(tag, "img");
            return [existing];
        }
    };
    const React = {
        createElement: (type, props, ...children) => ({ type, props: { ...props, children } })
    };
    const native = desktop ? {
        native: { openExternal: url => { opened.push({ native: url }); return Promise.resolve(); } }
    } : undefined;
    const window = {
        open: (...args) => { opened.push({ browser: args }); },
        VencordNative: native
    };
    const dependencies = {
        "@api/i18n": { t: value => value },
        "@utils/types": { __esModule: true, default: value => value },
        "@webpack/common": { Menu: { MenuItem: "MenuItem" } }
    };
    const module = { exports: {} };
    const location = new URL("https://discord.com/channels/1/2");
    runInNewContext(code, {
        module, React, URL, location, window, document, Element, HTMLImageElement, Image: HTMLImageElement,
        VencordNative: native, IS_WEB: !desktop, fetch: url => { requests.push(url); },
        require: name => {
            assert(Object.hasOwn(dependencies, name), `Unexpected dependency: ${name}`);
            return dependencies[name];
        }
    });

    return { plugin: module.exports.default, existing, HTMLImageElement, opened, requests };
}

function findMenuItem(children) {
    return children.find(child => child.props?.id === menuItemId)?.props;
}

test("Discord keeps native 4K and 8K preview URLs and responsive candidates", () => {
    const { plugin, existing, HTMLImageElement, opened, requests } = fixture();
    const imageProto = HTMLImageElement.prototype;
    const elementProto = Object.getPrototypeOf(imageProto);
    const srcDescriptor = Object.getOwnPropertyDescriptor(imageProto, "src");
    const srcsetDescriptor = Object.getOwnPropertyDescriptor(imageProto, "srcset");
    const { getAttribute, setAttribute } = elementProto;

    assert.equal(plugin.enabledByDefault, true);
    plugin.start?.();
    assert.deepEqual(Object.getOwnPropertyDescriptor(imageProto, "src"), srcDescriptor);
    assert.deepEqual(Object.getOwnPropertyDescriptor(imageProto, "srcset"), srcsetDescriptor);
    assert.equal(elementProto.getAttribute, getAttribute);
    assert.equal(elementProto.setAttribute, setAttribute);
    assert.equal(existing.src, preview4K);

    const preloader = new HTMLImageElement();
    preloader.src = preview8K;
    assert.equal(preloader.src, preview8K);
    const image = new HTMLImageElement();
    assert.equal(image.getAttribute("src"), null);
    image.setAttribute("src", preview4K);
    assert.equal(image.getAttribute("src"), preview4K);
    assert.equal(image.src, preview4K);

    const candidates = `${preview4K} 1x, ${preview8K} 2x`;
    image.srcset = candidates;
    assert.equal(image.srcset, candidates);
    image.setAttribute("srcset", candidates);
    assert.equal(image.getAttribute("srcset"), candidates);
    assert.deepEqual(opened, []);
    assert.deepEqual(requests, []);
    plugin.stop?.();
});

test("image menus open the signed original only when their action runs", async () => {
    const { plugin, opened, requests } = fixture();
    const menus = plugin.contextMenus;
    const nativeItem = { type: "MenuItem", props: { id: "copy-image" } };
    const cases = [
        ["image-context", { src: preview4K }, original4K],
        ["image-context", { itemHref: original8K }, original8K],
        ["image-context", { itemSrc: preview8K }, original8K],
        ["image-context", { target: { src: preview8K } }, original8K],
        ["image-context", { href: preview8K }, original8K],
        ["image-context", { url: preview8K }, original8K],
        ["message", { reverseImageSearchType: "img", src: preview8K }, original8K]
    ];

    for (const [menu, props, expected] of cases) {
        const children = [nativeItem];
        const before = opened.length;
        menus[menu](children, props);
        assert(children.includes(nativeItem));
        menus[menu](children, props);
        assert.equal(children.filter(child => child.props?.id === menuItemId).length, 1);
        assert.equal(opened.length, before, "Opening the menu must leave the image unloaded");
        const item = findMenuItem(children);
        assert.equal(typeof item?.action, "function");
        await item.action();
        assert.equal(opened.length, before + 1);
        assert.deepEqual(opened.at(-1), { native: expected });
    }
    assert.deepEqual(requests, []);
});

test("ordinary message menus, external images and non-image attachments are left alone", () => {
    const { plugin, opened, requests } = fixture();
    const menus = plugin.contextMenus;
    const cases = [
        ["message", { src: preview4K }],
        ["message", { reverseImageSearchType: "video", src: preview4K }],
        ["image-context", undefined],
        ["image-context", { src: "https://example.test/attachments/123/456/image.png" }],
        ["image-context", { src: "https://media.discordapp.net.example.test/attachments/123/456/image.png" }],
        ["image-context", { src: "https://cdn.discordapp.com/avatars/123/avatar.png" }],
        ["image-context", { src: `${proxyUrl}/clip.mp4?${signature}&format=webp` }],
        ["image-context", { src: `${cdnUrl}/notes.txt?${signature}` }]
    ];

    for (const [menu, props] of cases) {
        const original = { type: "MenuItem", props: { id: "native-item" } };
        const children = [original];
        menus[menu](children, props);
        assert.deepEqual(children, [original]);
    }
    assert.deepEqual(opened, []);
    assert.deepEqual(requests, []);
});

test("the browser opens the original in an isolated tab when native open is unavailable", async () => {
    const { plugin, opened } = fixture({ desktop: false });
    const children = [];
    plugin.contextMenus["image-context"](children, { src: preview8K });
    assert.deepEqual(opened, []);

    await findMenuItem(children).action();
    assert.equal(opened.length, 1);
    const [url, target, features] = opened[0].browser;
    assert.equal(url, original8K);
    assert.equal(target, "_blank");
    assert.match(features, /\bnoopener\b/);
    assert.match(features, /\bnoreferrer\b/);
});
