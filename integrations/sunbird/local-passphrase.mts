/* SPDX-License-Identifier: GPL-3.0-or-later */

import { decodeSunbirdCloudText } from "./cloud-crypto.mjs";

const passwordLimit = 1024;

/** Copies a one-line UTF-8 passphrase from a local Sunbird command attachment. */
export function takeLocalPassphrase(file: unknown) {
    if (!file || typeof file !== "object" || !("data" in file) || !(file.data instanceof Uint8Array)) return;
    const data = file.data;
    try {
        if (data.length > passwordLimit + 5 || !("filename" in file)
            || typeof file.filename !== "string" || !/\.txt$/i.test(file.filename)) return;
        const start = data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf ? 3 : 0;
        let end = data.length;
        if (data[end - 1] === 10) {
            end--;
            if (data[end - 1] === 13) end--;
        }
        if (end <= start || end - start > passwordLimit) return;
        const body = data.subarray(start, end);
        if (body.some(byte => byte === 0 || byte === 10 || byte === 13)) return;
        try { decodeSunbirdCloudText(body); } catch { return; }
        return Uint8Array.from(body);
    } finally { data.fill(0); }
}
