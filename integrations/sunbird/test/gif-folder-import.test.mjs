/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { readSunbirdGifFolderExport, SunbirdGifFolderImportError } from "../gif-folder-import.mts";

const encoder = new TextEncoder();
const collection = (name, gifs) => ({
    type: "Category", name, gifs, format: 1, src: "https://media.tenor.com/collection-cover.gif", lastUpdated: 1700000000000
});
const exportBytes = (...collections) => encoder.encode(JSON.stringify({ collections }, null, 4));
const failure = (code, skipped = 0) => error => error instanceof SunbirdGifFolderImportError
    && error.code === code && error.skipped === skipped;

test("selects exactly one desktop folder by index, even with duplicate labels and a UTF-8 BOM", () => {
    const bytes = exportBytes(
        collection("gc:Équipe", [{
            id: "gc-item:first", url: "https://TENOR.COM/view/first#preview",
            src: "https://media.tenor.com/first.mp4?size=512#time",
            width: 256.4, height: 128.6, channelId: "private-channel", messageId: "private-message", attachmentId: "private-attachment",
            title: "local-only metadata", addedAt: 1700000000000
        }]),
        collection("gc:Équipe", [{ url: "https://i.imgur.com/second.gif", src: "", width: 110, height: 42 }])
    );
    const withBom = new Uint8Array(bytes.length + 3);
    withBom.set([0xef, 0xbb, 0xbf]);
    withBom.set(bytes, 3);

    const result = readSunbirdGifFolderExport({ filename: "gif-collections.json", data: withBom });
    assert.deepEqual(result.folders, [
        { index: 0, name: "gc:Équipe", count: 1 },
        { index: 1, name: "gc:Équipe", count: 1 }
    ]);
    assert.deepEqual(result.selectFolder(0), {
        name: "gc:Équipe", skipped: 0, duplicates: 0, gifs: [
            { url: "https://tenor.com/view/first", src: "https://media.tenor.com/first.mp4?size=512", width: 256, height: 129, format: 2 }
        ]
    });
    assert.deepEqual(result.selectFolder(1), {
        name: "gc:Équipe", skipped: 0, duplicates: 0, gifs: [
            { url: "https://i.imgur.com/second.gif", src: "https://i.imgur.com/second.gif", width: 110, height: 42, format: 1 }
        ]
    });
    assert.throws(() => result.selectFolder(undefined), failure("unknown_folder"));
    assert.throws(() => result.selectFolder("1"), failure("unknown_folder"));
    assert.throws(() => result.selectFolder(0.5), failure("unknown_folder"));
    assert.throws(() => result.selectFolder(2), failure("unknown_folder"));
});

test("deduplicates cleaned HTTPS links and keeps only preview URLs on the Teams GIF allowlist", () => {
    const result = readSunbirdGifFolderExport(exportBytes(collection("gc:Anime", [
        { url: "https://tenor.com/view/first#one", src: "https://media4.giphy.com/first.webp", width: 500, height: 333 },
        { url: "https://TENOR.COM/view/first#same", src: "https://media.tenor.com/different.mp4" },
        { url: "https://tenor.com/view/second", src: "https://media.tenor.com.other.com/pretend.gif", width: -2, height: 20_000 },
        { url: "https://gif.fxtwitter.com/tweet_video/sample.webp", src: "https://user:pass@media.tenor.com/third.gif" },
        { url: "https://cdn.public-media.com/video.webm", src: "http://c.tenor.com/third.gif", width: "9", height: 16_384 }
    ])));
    assert.deepEqual(result.selectFolder(0), {
        name: "gc:Anime", skipped: 0, duplicates: 1, gifs: [
            { url: "https://tenor.com/view/first", src: "https://media4.giphy.com/first.webp", width: 500, height: 333, format: 1 },
            { url: "https://tenor.com/view/second", src: "", width: 0, height: 0, format: 1 },
            { url: "https://gif.fxtwitter.com/tweet_video/sample.webp", src: "https://gif.fxtwitter.com/tweet_video/sample.webp", width: 0, height: 0, format: 1 },
            { url: "https://cdn.public-media.com/video.webm", src: "", width: 0, height: 16_384, format: 2 }
        ]
    });
});

test("rejects unsafe URLs and never forwards signed Discord attachments as links or previews", () => {
    const wrongLinks = [
        "http://media.tenor.com/clear.gif",
        "https://127.0.0.1/image.gif",
        "https://a.internal/image.gif",
        "https://printer.home.arpa/image.gif",
        "https://media.tenor.com:8443/image.gif",
        "https://user:pass@media.tenor.com/image.gif",
        "https://media.tenor.com\\@elsewhere.com/image.gif",
        "https://media.tenor.com/%0A/image.gif",
        "https://media.tenor.com/directory/../image.gif",
        "https://cdn.discordapp.com/attachments/42/43/sample.gif?ex=fake&is=fake&hm=fake",
        "https://media.discordapp.net/%61ttachments/42/43/sample.gif?%68m=fake",
        "https://media.discordapp.net/ephemeral-attachments/42/43/sample.gif",
        "https://images-ext-1.discordapp.net/external/abc/https%3A%2F%2Fcdn.discordapp.com%2Fattachments%2F42%2F43%2Fx.gif%3Fhm%3Dfake"
    ].map(url => ({ url, src: "https://media.tenor.com/no-rescue.gif" }));
    const result = readSunbirdGifFolderExport(exportBytes(collection("gc:Public", [
        ...wrongLinks,
        { url: "https://tenor.com/view/valid", src: "https://cdn.discordapp.com/attachments/42/43/sample.gif?hm=fake" },
        { url: "https://cdn.discordapp.com/attachments/42/43/sample.gif?size=512" }
    ])));
    assert.deepEqual(result.selectFolder(0), {
        name: "gc:Public", skipped: wrongLinks.length, duplicates: 0, gifs: [
            { url: "https://tenor.com/view/valid", src: "", width: 0, height: 0, format: 1 },
            { url: "https://cdn.discordapp.com/attachments/42/43/sample.gif?size=512",
                src: "https://cdn.discordapp.com/attachments/42/43/sample.gif?size=512", width: 0, height: 0, format: 1 }
        ]
    });
});

test("bounds export bytes, structure, folder counts and selected GIF counts without blocking other folders", () => {
    assert.throws(() => readSunbirdGifFolderExport(new Uint8Array(1_048_577)), failure("invalid_export"));
    assert.throws(() => readSunbirdGifFolderExport(new Uint8Array([0xc3, 0x28])), failure("invalid_export"));
    assert.throws(() => readSunbirdGifFolderExport(encoder.encode('{"collections":{}}')), failure("invalid_export"));
    assert.throws(() => readSunbirdGifFolderExport(exportBytes({ type: "Trending", name: "gc:trending", gifs: [] })), failure("invalid_export"));
    assert.throws(() => readSunbirdGifFolderExport(exportBytes(...Array(101).fill(collection("too many", [])))), failure("invalid_export"));
    const result = readSunbirdGifFolderExport(exportBytes(
        collection("too large", Array(1_001).fill(null)),
        collection("empty", []),
        collection("unshareable", [{ url: "https://a.invalid/image.gif" }]),
        collection("still selectable", [{ url: "https://c.tenor.com/file.gif" }])
    ));
    assert.throws(() => result.selectFolder(0), failure("folder_too_large"));
    assert.throws(() => result.selectFolder(1), failure("no_shareable_gifs"));
    assert.throws(() => result.selectFolder(2), failure("no_shareable_gifs", 1));
    assert.equal(result.selectFolder(3).gifs.length, 1);
    assert.throws(() => result.readFolders(), failure("folder_too_large"));
});

test("reads every collection for a backup, including empty folders and skipped links", () => {
    const result = readSunbirdGifFolderExport(exportBytes(
        collection("gc:Vide", []),
        collection("gc:Non partageable", [{ url: "https://a.internal/sample.gif" }]),
        collection("gc:Disponible", [{ url: "https://c.tenor.com/known.gif" }])
    ));
    const [empty, omitted, valid] = result.readFolders();
    assert.deepEqual(empty, { name: "gc:Vide", gifs: [], skipped: 0, duplicates: 0 });
    assert.deepEqual(omitted, { name: "gc:Non partageable", gifs: [], skipped: 1, duplicates: 0 });
    assert.equal(valid.gifs[0].url, "https://c.tenor.com/known.gif");
});
