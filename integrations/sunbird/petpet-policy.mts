/* SPDX-License-Identifier: GPL-3.0-or-later */

import * as imagePolicy from "../../src/midnightcordplugins/imageOptimizer/helpers.ts";
import { inspectConvertedGif } from "./gif-convertor-policy.mts";

const { inspectBytes } = (Reflect.get(imagePolicy, "default") as typeof imagePolicy | undefined) ?? imagePolicy;
export const petPetPort = 43923;
export const petPetRoute = "/v1/petpet";
export const petPetCode = /^mcp1\.[A-Za-z0-9_-]{43}(?![\s\S])/;
export const petPetFrames = 10;
export const petPetInputBytes = 4 * 1024 * 1024;
export const petPetOutputBytes = 2 * 1024 * 1024;
export const petPetMaxPixels = 8_000_000;
export const petPetMaxEdge = 4096;
export const petPetMinResolution = 32;
export const petPetMaxResolution = 256;
export const petPetMinDelay = 20;
export const petPetMaxDelay = 1_000;

export function petPetOptions(resolution: unknown = 128, delay: unknown = 20) {
    if (typeof resolution !== "number" || !Number.isInteger(resolution)
        || resolution < petPetMinResolution || resolution > petPetMaxResolution
        || typeof delay !== "number" || !Number.isInteger(delay)
        || delay < petPetMinDelay || delay > petPetMaxDelay) return;
    return { resolution, delayMs: Math.round(delay / 10) * 10 };
}

export function inspectPetPetImage(bytes: Uint8Array) {
    if (bytes.length > petPetInputBytes) throw new RangeError("petpet-input");
    const { mime, width, height } = inspectBytes(bytes);
    if (width > petPetMaxEdge || height > petPetMaxEdge || width * height > petPetMaxPixels) {
        throw new RangeError("petpet-input");
    }
    return { mime, width, height };
}

export function isPetPetGif(bytes: Uint8Array, { resolution, delayMs }: NonNullable<ReturnType<typeof petPetOptions>>) {
    if (bytes.length > petPetOutputBytes) return false;
    const info = inspectConvertedGif(bytes);
    return info?.width === resolution && info.height === resolution
        && info.frames === petPetFrames && info.durationMs === petPetFrames * delayMs;
}
