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
            { filename: "paysage.png", content_type: "image/png", url: "https://cdn.discordapp.com/attachments/345/567/paysage.png?hm=fixture-signed" },
            { filename: "notes.txt", content_type: "text/plain", url: "https://example.com/notes.txt" },
            { filename: "corrupt\u0000.png", content_type: "image/png" },
        ],
        embeds: [
            { url: "https://tenor.com/view/exemple-1?share=fixture", image: { url: "https://media.tenor.com/demo.gif?token=fixture" } },
            { image: { url: "https://example.com/static/photo.webp?v=fixture" } }
        ]
    }
};

function fixture({ enabled, delay } = {}) {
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
    }, { enabled });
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

test("uses image addresses without queries and discards a pending copy on account change", async () => {
    let close;
    const f = fixture({ enabled: true, delay: new Promise(resolve => { close = resolve; }) });
    f.values.imageFilenameShowAddress = true;
    const pending = f.action.onPress(context);
    assert.match(f.sheets[0].text, /cdn.discordapp.com\/attachments\/345\/567\/paysage.png\n/);
    assert.doesNotMatch(f.sheets[0].text, /fixture|notes\.txt/);
    f.switchAccount("123456789012345681");
    close(0);
    await pending;
    assert.deepEqual(f.copied, []);
});
