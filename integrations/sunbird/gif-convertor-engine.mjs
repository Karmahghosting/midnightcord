/* SPDX-License-Identifier: GPL-3.0-or-later */

import { applyPalette, GIFEncoder, quantize } from "gifenc";

import { encodeGIF } from "../../src/midnightcordplugins/gifConvertor/gifEncoder.ts";
import { maxGifConversionBytes, maxGifVideoEdge, maxGifVideoSeconds } from "./gif-convertor-policy.mts";

const centisecondsPerFrame = 10;

function videoEvent(video, name, signal, start) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
        function settle(callback, value) {
            video.removeEventListener(name, complete);
            video.removeEventListener("error", fail);
            signal.removeEventListener("abort", abort);
            callback(value);
        }
        const complete = () => settle(resolve);
        const fail = () => settle(reject, new Error("decode"));
        const abort = () => settle(reject, signal.reason);
        video.addEventListener(name, complete, { once: true });
        video.addEventListener("error", fail, { once: true });
        signal.addEventListener("abort", abort, { once: true });
        try { start(); } catch (error) { settle(reject, error); }
    });
}

async function encodeVideo(source, signal) {
    const video = document.createElement("video");
    video.muted = true;
    video.preload = "auto";
    const url = URL.createObjectURL(source);
    try {
        await videoEvent(video, "loadedmetadata", signal, () => { video.src = url; });
        const { duration, videoWidth, videoHeight } = video;
        if (!Number.isFinite(duration) || duration < 0.02 || duration > maxGifVideoSeconds) throw new RangeError("duration");
        if (!videoWidth || !videoHeight || Math.max(videoWidth, videoHeight) > 4096 || videoWidth * videoHeight > 8_294_400) {
            throw new RangeError("pixels");
        }
        if (video.readyState < 2) await videoEvent(video, "loadeddata", signal, () => { });
        const scale = Math.min(1, maxGifVideoEdge / Math.max(videoWidth, videoHeight));
        const width = Math.max(1, Math.round(videoWidth * scale));
        const height = Math.max(1, Math.round(videoHeight * scale));
        const context = new OffscreenCanvas(width, height).getContext("2d", { willReadFrequently: true });
        if (!context) throw new Error("canvas");
        const gif = GIFEncoder();
        const length = Math.round(duration * 100);
        for (let time = 0; time < length; time += centisecondsPerFrame) {
            signal.throwIfAborted();
            if (time) await videoEvent(video, "seeked", signal, () => { video.currentTime = time / 100; });
            context.fillStyle = "#000";
            context.fillRect(0, 0, width, height);
            context.drawImage(video, 0, 0, width, height);
            const rgba = context.getImageData(0, 0, width, height).data;
            const palette = quantize(rgba, 256);
            gif.writeFrame(applyPalette(rgba, palette), width, height, {
                palette, delay: Math.min(centisecondsPerFrame, length - time) * 10, repeat: 0
            });
            if (gif.bytesView().length >= maxGifConversionBytes) throw new RangeError("size");
        }
        gif.finish();
        return gif.bytesView();
    } finally {
        video.removeAttribute("src");
        video.load();
        URL.revokeObjectURL(url);
    }
}

export function convertGif(bytes, contentType, timeout) {
    const source = new Blob([bytes], { type: contentType });
    return contentType.startsWith("video/") ? encodeVideo(source, AbortSignal.timeout(timeout)) : encodeGIF(source);
}
