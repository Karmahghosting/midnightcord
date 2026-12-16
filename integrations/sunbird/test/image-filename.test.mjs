/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerImageFilename } from "../image-filename.mts";

const context = {
    messageId: "123456789012345680",
    currentUserId: "123456789012345679",
    message: {
        id: "123456789012345680",
        attachments: [
            { filename: "paysage.png", content_type: "image/png",
                url: "https://cdn.discordapp.com/attachments/345/567/paysage.png?ex=66b6c000&is=66b57000&hm=" + "a".repeat(64) + "#private-fragment" },
            { filename: "notes.txt", content_type: "text/plain", url: "https://example.com/notes.txt" },
            { filename: "corrupt\u0000.png", content_type: "image/png" },
        ],
        embeds: [
            { url: "https://tenor.com/view/exemple-1?share=fixture", image: { url: "https://media.tenor.com/demo.gif?token=fixture" } },
            { image: { url: "https://example.com/static/photo.webp?v=fixture" } }
        ]
    }
};

function fixture({ enabled, showFullUrl, delay } = {}) {
    let action;
    let switchAccount;
    const values = {};
    const sheets = [];
    const copied = [];
    registerImageFilename({
        settings: { define(schema) {
            for (const [key, spec] of Object.entries(schema)) values[key] = spec.default;
            return values;
        } },
        ui: {
            addMessageAction(options) { action = options; },
            showSheet(options) { sheets.push(options); return delay ?? Promise.resolve(0); },
            copy(text) { copied.push(text); }
        },
        onAccountSwitch(handler) { switchAccount = handler; }
    }, { enabled, showFullUrl });
    return { action, values, sheets, copied, switchAccount };
}

test("displays cached image names and public GIF pages only after opt-in", async () => {
    const f = fixture();
    assert.equal(f.action.visible(context), false);
    f.values.imageFilenameEnabled = true;
    assert.equal(f.action.visible({ ...context, messageId: "123456789012345681" }), false);
    assert.equal(f.action.visible(context), true);
    await f.action.onPress(context);
    assert.equal(f.sheets[0].text, "paysage.png\nhttps://tenor.com/view/exemple-1\nphoto.webp");
    assert.deepEqual(f.copied, [f.sheets[0].text]);
});

test("restores the Classic address preference without enabling the module or exposing signed URL parameters", async () => {
    const f = fixture({ showFullUrl: true });
    assert.equal(f.values.imageFilenameEnabled, false);
    assert.equal(f.values.imageFilenameShowAddress, true);
    assert.equal(f.action.visible(context), false);
    await f.action.onPress(context);
    assert.deepEqual(f.sheets, []);
    f.values.imageFilenameEnabled = true;
    await f.action.onPress(context);
    const text = [
        "https://cdn.discordapp.com/attachments/345/567/paysage.png",
        "https://tenor.com/view/exemple-1",
        "https://example.com/static/photo.webp"
    ].join("\n");
    assert.equal(f.sheets[0].text, text);
    assert.deepEqual(f.copied, [text]);
});

test("discards a pending address copy on account change", async () => {
    let close;
    const f = fixture({ enabled: true, showFullUrl: true, delay: new Promise(resolve => { close = resolve; }) });
    const pending = f.action.onPress(context);
    assert.match(f.sheets[0].text, /cdn.discordapp.com\/attachments\/345\/567\/paysage.png\n/);
    assert.doesNotMatch(f.sheets[0].text, /66b6c000|66b57000|private-fragment|fixture|notes\.txt/);
    f.switchAccount("123456789012345681");
    close(0);
    await pending;
    assert.deepEqual(f.copied, []);
});
