/*
 * Midnightcord port of the Quoter rendering format by Samwich, thororen,
 * neoarz, prism and contributors.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { applyPalette, GIFEncoder, quantize } from "gifenc";

const width = 1200;
const height = 600;
const areaWidth = 520;
const textCenter = 900;
const fonts = {
    "M PLUS Rounded 1c": '"M PLUS Rounded 1c", "Arial Rounded MT Bold", "Segoe UI", sans-serif',
    "Open Sans": '"Open Sans", "Segoe UI", sans-serif',
    "Momo Signature": '"Momo Signature", "Segoe Print", cursive',
    Lora: 'Lora, Georgia, serif',
    Merriweather: 'Merriweather, Georgia, serif'
};

function visibleLines(ctx, text, count) {
    const lines = [];
    for (const paragraph of text.split("\n")) {
        let line = "";
        for (const { segment } of new Intl.Segmenter(undefined, { granularity: "word" }).segment(paragraph)) {
            if (ctx.measureText(line + segment).width <= areaWidth) {
                line += segment;
                continue;
            }
            if (line.trim()) lines.push(line.trimEnd());
            line = segment.trimStart();
            if (ctx.measureText(line).width > areaWidth) {
                let remainder = "";
                for (const { segment: character } of new Intl.Segmenter().segment(line)) {
                    if (ctx.measureText(remainder + character).width > areaWidth) {
                        lines.push(remainder);
                        remainder = "";
                        if (lines.length > count) return;
                    }
                    remainder += character;
                }
                line = remainder;
            }
            if (lines.length > count) return;
        }
        lines.push(line.trimEnd());
        if (lines.length > count) return;
    }
    return lines;
}

function quoteLayout(ctx, text, quoteFont) {
    const family = Object.hasOwn(fonts, quoteFont) ? fonts[quoteFont] : fonts["M PLUS Rounded 1c"];
    for (let fontSize = 42; fontSize >= 18; fontSize -= 2) {
        const font = "300 " + fontSize + "px " + family;
        ctx.font = font;
        const lineHeight = fontSize * 1.25;
        const authorSize = Math.max(22, fontSize * 0.6);
        const usernameSize = Math.max(18, fontSize * 0.45);
        const authorSpace = 70 + authorSize + usernameSize;
        const lines = visibleLines(ctx, text, Math.floor((480 - authorSpace) / lineHeight));
        if (lines) return { lines, font, lineHeight, authorSize, usernameSize, height: lines.length * lineHeight + authorSpace };
    }
    throw new Error("La citation ne tient pas dans l’image.");
}

function drawCover(ctx, avatar) {
    const size = Math.min(avatar.width, avatar.height);
    ctx.drawImage(avatar, (avatar.width - size) / 2, (avatar.height - size) / 2, size, size, 0, 0, height, height);
}

async function drawAvatar(ctx, avatar, grayScale, displayName) {
    ctx.fillStyle = grayScale ? "#141416" : "#182139";
    ctx.fillRect(0, 0, height, height);
    if (avatar) {
        let bitmap;
        try {
            bitmap = await createImageBitmap(new Blob([avatar.bytes], { type: avatar.type }));
            if (grayScale) ctx.filter = "grayscale(1)";
            drawCover(ctx, bitmap);
        } finally {
            ctx.filter = "none";
            bitmap?.close();
        }
    } else {
        const initial = new Intl.Segmenter().segment(displayName).containing(0)?.segment ?? "?";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.font = '600 180px "Segoe UI", sans-serif';
        ctx.fillStyle = grayScale ? "#949499" : "#a5b1d5";
        ctx.fillText(initial.toLocaleUpperCase(), 250, 300, 240);
        ctx.textBaseline = "alphabetic";
    }
    const fade = ctx.createLinearGradient(200, 0, height, 0);
    fade.addColorStop(0, "transparent");
    fade.addColorStop(1, "#000");
    ctx.fillStyle = fade;
    ctx.fillRect(200, 0, height - 200, height);
}

export async function renderQuoteCard(input) {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", { willReadFrequently: input.format === "gif" });
    if (!ctx) throw new Error("Le moteur de rendu est indisponible.");
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, width, height);
    await drawAvatar(ctx, input.avatar, input.grayScale, input.displayName);

    const layout = quoteLayout(ctx, input.text, input.quoteFont);
    ctx.textAlign = "center";
    ctx.fillStyle = "#fff";
    ctx.font = layout.font;
    let y = (height - layout.height) / 2;
    for (const line of layout.lines) {
        y += layout.lineHeight;
        ctx.fillText(line, textCenter, y, areaWidth);
    }
    y += 60;
    ctx.font = "italic " + layout.authorSize + "px " + fonts["M PLUS Rounded 1c"];
    ctx.fillText("– " + input.displayName, textCenter, y, areaWidth);
    ctx.fillStyle = "#999";
    ctx.font = layout.usernameSize + "px " + fonts["M PLUS Rounded 1c"];
    ctx.fillText("@" + input.username, textCenter, y + 10 + layout.usernameSize, areaWidth);

    if (input.watermark) {
        ctx.textAlign = "right";
        ctx.font = '18px "Segoe UI", sans-serif';
        ctx.fillText(input.watermark, width - 20, height - 20, areaWidth);
    }

    if (input.format === "gif") {
        const rgba = ctx.getImageData(0, 0, width, height).data;
        const palette = quantize(rgba, 256);
        const encoder = GIFEncoder();
        encoder.writeFrame(applyPalette(rgba, palette), width, height, { palette });
        encoder.finish();
        return new Blob([new Uint8Array(encoder.bytesView())], { type: "image/gif" });
    }
    return new Promise((resolve, reject) => canvas.toBlob(blob => {
        if (blob) resolve(blob);
        else reject(new Error("Impossible d’encoder la citation."));
    }, "image/png"));
}
