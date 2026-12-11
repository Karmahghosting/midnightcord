/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerClearUrls, removeTrackingParameters } from "../clear-urls.mts";

test("cleans standard tracking parameters while preserving URL spelling and surrounding markup", () => {
    const input = "Voir [le lien](https://Example.com/path%2F?q=a%2Bb&%75tm_source=example&FBCLID=no#section).";
    assert.equal(removeTrackingParameters(input), "Voir [le lien](https://Example.com/path%2F?q=a%2Bb#section).");
    assert.equal(removeTrackingParameters("<https://example.com/?utm_medium=email&utm_id=42>"), "<https://example.com/>");
    assert.equal(removeTrackingParameters("https://example.com/a_(b)?utm_source=x."), "https://example.com/a_(b).");
});

test("signed, authenticated and malformed URLs retain the original bytes", () => {
    const urls = [
        "https://example.com/file?utm_source=demo&X-Amz-Signature=synthetic",
        "https://example.com/post?utm_source=demo&token=example",
        "https://cdn.discordapp.com/attachments/123/456/a.png?utm_source=demo",
        "https://user:example@example.com/page?utm_source=demo",
        "https://example.com/page?utm_source=demo&invalid%XY=true",
        "https://example.com/page?ref=source&keep=1",
        "https://example.com/page#bookmark?utm_source=demo"
    ];
    for (const url of urls) assert.equal(removeTrackingParameters(url), url);
});

test("leaves inline, fenced and unfinished code intact and cleans adjacent text", () => {
    const link = "https://example.com/?utm_source=demo";
    const message = `[lien](${link}) \`${link}\`\n\`\`\`\n${link}\n\`\`\`\n${link} aussi\n\`\`\`\n${link}`;
    const expected = `[lien](https://example.com/) \`${link}\`\n\`\`\`\n${link}\n\`\`\`\nhttps://example.com/ aussi\n\`\`\`\n${link}`;
    assert.equal(removeTrackingParameters(message), expected);
});

test("cleaning is opt-in with a live switch and no host operations", () => {
    const settings = { clearUrlsEnabled: false };
    const tool = registerClearUrls({ settings: { define(schema) {
        assert.equal(schema.clearUrlsEnabled.default, false);
        return settings;
    } } });
    const text = "https://example.com/?utm_source=demo";
    assert.equal(tool.transform(text), text);
    settings.clearUrlsEnabled = true;
    assert.equal(tool.transform(text), "https://example.com/");
});
