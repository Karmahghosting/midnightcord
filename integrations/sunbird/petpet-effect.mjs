/*
 * PetPet animation port from Midnightcord Classic.
 * Copyright (c) 2022 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { GIFEncoder, nearestColorIndex, quantize } from "gifenc";

import { petPetFrames, petPetMaxEdge, petPetMaxPixels, petPetOptions, petPetOutputBytes } from "./petpet-policy.mts";

function paletteIndices(data, palette, transparentIndex, cache) {
    const indices = new Uint8Array(data.length / 4);
    for (let pixel = 0, offset = 0; pixel < indices.length; pixel++, offset += 4) {
        if (!data[offset + 3]) {
            indices[pixel] = transparentIndex;
            continue;
        }
        const red = data[offset];
        const green = data[offset + 1];
        const blue = data[offset + 2];
        const rgb565 = ((red << 8) & 0xf800) | ((green << 3) & 0x07e0) | (blue >> 3);
        if (cache[rgb565] < 0) cache[rgb565] = nearestColorIndex(palette, [red, green, blue]);
        indices[pixel] = cache[rgb565];
    }
    return indices;
}

async function decode(blob, decoded, signal) {
    signal.throwIfAborted();
    const bitmap = await createImageBitmap(blob, { imageOrientation: "from-image" });
    decoded.push(bitmap);
    signal.throwIfAborted();
    return bitmap;
}

export async function renderPetPet(source, frames, options, timeoutMs) {
    const checked = petPetOptions(options.resolution, options.delayMs);
    if (!checked || checked.delayMs !== options.delayMs || frames.length !== petPetFrames) throw new TypeError("petpet-options");
    const { resolution, delayMs } = checked;
    const signal = AbortSignal.timeout(timeoutMs);
    const decoded = [];
    try {
        const avatar = await decode(source, decoded, signal);
        if (!avatar.width || !avatar.height || avatar.width > petPetMaxEdge || avatar.height > petPetMaxEdge
            || avatar.width * avatar.height > petPetMaxPixels) throw new RangeError("petpet-image");
        const hand = [];
        for (const frame of frames) {
            const bitmap = await decode(frame, decoded, signal);
            if (bitmap.width !== 112 || bitmap.height !== 112) throw new RangeError("petpet-frame");
            hand.push(bitmap);
        }

        const paletteSize = Math.min(120, resolution);
        const canvas = new OffscreenCanvas(resolution, Math.max(resolution, 2 * paletteSize));
        const context = canvas.getContext("2d", { willReadFrequently: true });
        if (!context) throw new Error("petpet-canvas");

        context.drawImage(avatar, 0, paletteSize, 0.8 * paletteSize, 0.8 * paletteSize);
        context.drawImage(hand[0], 0, 0, paletteSize, paletteSize);
        const palette = quantize(context.getImageData(0, 0, paletteSize, 2 * paletteSize).data, 255);
        const transparentIndex = palette.length;
        const globalPalette = [...palette, [0, 0, 0]];
        const cache = new Int16Array(65_536).fill(-1);
        const gif = GIFEncoder();

        for (let frame = 0; frame < petPetFrames; frame++) {
            signal.throwIfAborted();
            context.clearRect(0, 0, canvas.width, canvas.height);
            const compression = Math.min(frame, petPetFrames - frame);
            const width = 0.8 + compression * 0.02;
            const height = 0.8 - compression * 0.05;
            const x = (1 - width) * 0.5 + 0.1;
            const y = 1 - height - 0.08;
            context.drawImage(avatar, x * resolution, y * resolution, width * resolution, height * resolution);
            context.drawImage(hand[frame], 0, 0, resolution, resolution);

            const rgba = context.getImageData(0, 0, resolution, resolution).data;
            const indexed = paletteIndices(rgba, palette, transparentIndex, cache);
            gif.writeFrame(indexed, resolution, resolution, {
                delay: delayMs,
                dispose: 2,
                repeat: 0,
                transparent: true,
                transparentIndex,
                palette: frame === 0 ? globalPalette : undefined
            });
            if (gif.bytesView().length >= petPetOutputBytes) throw new RangeError("petpet-output");
        }

        gif.finish();
        return gif.bytesView();
    } finally {
        for (const bitmap of decoded) bitmap.close();
    }
}
