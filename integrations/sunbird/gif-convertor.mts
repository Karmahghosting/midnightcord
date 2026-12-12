/* SPDX-License-Identifier: GPL-3.0-or-later */

import { base64urlnopad } from "@scure/base";

import { resolveSunbirdCommandAccount } from "./command-account.mts";
import { createNativeGifConvertor, type GifConvertorNativeUi } from "./gif-convertor-native.mts";
import {
    gifConversionCode, gifConversionInput, gifConversionJob, gifConversionName, gifConversionPort, gifConversionRoute,
    inspectConvertedGif, maxGifConversionBytes, maxGifOutputEdge, maxGifVideoEdge, maxGifVideoFrames, maxGifVideoSeconds
} from "./gif-convertor-policy.mjs";

type Method = "GET" | "POST" | "PUT" | "DELETE";
type FileDownloadResult = "saved" | "cancelled" | "exists" | "invalid-location" | "unavailable" | "failed";
type Response = { status: number; ok: boolean; text(): string; };
type Current = () => boolean;
type Job = { code: string; id?: string; cancelled: boolean; sourceCurrent: Current; };
type Input = { filename: string; data: Uint8Array; };
type CommandContext = { currentUserId?: string | null; channelId?: string | null; options?: Record<string, unknown>; reply(text: string): string; };
interface Host {
    settings: { define(schema: { gifConvertorEnabled: {
        type: "switch"; title: string; default: boolean; onChange(enabled: boolean): void;
    }; gifConvertorOpen?: { type: "button"; title: string; onPress(): void; }; }): { readonly gifConvertorEnabled: boolean; }; };
    fetch?(url: string, init: { method: Method; headers: Record<string, string>; body?: string; }): Promise<Response>;
    fetchBytes?(url: string, options: { maxBytes: number; }): Promise<{ status: number; body: Uint8Array; }>;
    sleep?(milliseconds: number): Promise<void>;
    onAccountSwitch?(listener: (userId: string) => void): void;
    onUnload?(cleanup: () => void): void;
    ui?: GifConvertorNativeUi & {
        showSheet(sheet: { title: string; text: string; options: string[]; }): Promise<number>;
        offerFileDownload?(file: { filename: string; data: Uint8Array; }): Promise<FileDownloadResult>;
    };
    commands?: { register(command: {
        name: string; description: string;
        options: { name: string; description: string; type: "attachment" | "text"; required: true; minLength?: number; maxLength?: number; }[];
        execute(args: string, context: CommandContext): Promise<void>;
    }): void; };
}

const endpoint = `http://127.0.0.1:${gifConversionPort}${gifConversionRoute}`;
const downloadLabel = "Choisir la destination";
const companionLabel = "Enregistrer dans le dossier du compagnon";
const invalidResult = "Le compagnon a renvoyé un résultat GIF invalide.";
const encodeStep = 48 * 1024;
const decodeStep = encodeStep / 3 * 4;
const statusMessage: Record<number, string> = {
    401: "Le code de conversion est invalide ou expiré.",
    409: "Le compagnon traite déjà un fichier.",
    410: "Cette conversion a expiré. Relance GifConvertor.",
    413: "Le GIF dépasse la limite de 8 Mio.",
    422: "Impossible de convertir ce fichier. Vérifie le format et la durée de la vidéo (15 secondes maximum).",
    507: "Impossible d’enregistrer dans le dossier du compagnon."
};

class GifConvertorError extends Error { }

function readObject(response: Response, expected: number, limit = 1024): Record<string, unknown> {
    if (!response.ok || response.status !== expected) throw new GifConvertorError(statusMessage[response.status] ?? "Le compagnon GIF a rencontré une erreur.");
    const body = response.text();
    try {
        const result = typeof body === "string" && body.length <= limit ? JSON.parse(body) : undefined;
        if (result && typeof result === "object" && !Array.isArray(result)) return result;
    } catch { }
    throw new GifConvertorError(invalidResult);
}

function integer(value: unknown, min: number, max: number): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

function receiptFrom(response: Response, id: string, isVideo: boolean) {
    const { id: returnedId, width, height, frames, durationMs, size, canSave } = readObject(response, 200);
    const edge = isVideo ? maxGifVideoEdge : maxGifOutputEdge;
    if (returnedId !== id || !integer(width, 1, edge) || !integer(height, 1, edge) || !integer(frames, 1, maxGifVideoFrames)
        || !integer(durationMs, isVideo ? 20 : 0, isVideo ? maxGifVideoSeconds * 1_000 : 0)
        || (!isVideo && frames !== 1) || !integer(size, 15, maxGifConversionBytes) || typeof canSave !== "boolean") {
        throw new GifConvertorError(invalidResult);
    }
    return { width, height, frames, durationMs, size, canSave };
}

export function registerGifConvertor(host: Host, preferences: { enabled?: boolean; } = {}) {
    const { ui, commands } = host;
    if (typeof host.fetch !== "function" || typeof host.sleep !== "function" || typeof host.onUnload !== "function"
        || typeof host.onAccountSwitch !== "function" || typeof ui?.showSheet !== "function") return;
    const fetch = host.fetch.bind(host);
    const sleep = host.sleep.bind(host);
    const showSheet = ui.showSheet.bind(ui);
    const download = typeof ui.offerFileDownload === "function" ? ui.offerFileDownload.bind(ui) : undefined;
    let active = true;
    let account: string | undefined;
    let pending: Job | undefined;
    const accountIsCurrent = (id: string) => !account || account === id;
    const native = createNativeGifConvertor(host, (): boolean => active && settings.gifConvertorEnabled,
        accountIsCurrent, () => !!pending, (code, file, current, report) => convert(code, file, current, report, true), current => {
            if (pending?.sourceCurrent === current) clear(pending);
        });
    if (typeof commands?.register !== "function" && !native) return;

    function request(method: Method, job: Job, suffix = "", body?: string) {
        return fetch(endpoint + (job.id ? `/${job.id}${suffix}` : ""), { method, headers: {
            Accept: "application/json", Authorization: "Bearer " + job.code,
            ...(body === undefined ? {} : { "Content-Type": "application/json" })
        }, ...(body === undefined ? {} : { body }) });
    }

    function clear(job: Job | undefined) {
        if (!job) return;
        job.cancelled = true;
        if (!job.id) return;
        try { void request("DELETE", job).catch(() => { }); } catch { }
        job.id = undefined;
    }

    function invalidate() {
        native?.invalidate();
        clear(pending);
    }

    const settings = host.settings.define({
        gifConvertorEnabled: {
            type: "switch", title: "Activer la conversion GIF locale", default: preferences.enabled === true,
            onChange(enabled) { if (!enabled) invalidate(); }
        },
        ...(native?.openFile && { gifConvertorOpen: { type: "button", title: native.label, onPress: native.openFile } })
    });
    const unregisterAction = native?.registerMessageAction();
    host.onAccountSwitch(id => { account = id; invalidate(); });
    host.onUnload(() => { active = false; invalidate(); unregisterAction?.(); });

    async function convert(code: string, file: Input, sourceCurrent: Current, reply: (text: string) => void, owned = false) {
        if (!active || !settings.gifConvertorEnabled || !sourceCurrent()) return;
        if (pending) return reply("Une conversion GIF est déjà en cours.");
        let mime;
        try { mime = gifConversionInput(file.data); }
        catch { return reply("Choisis une image PNG, JPEG ou WebP statique, ou une vidéo MP4/WebM, de 8 Mio maximum."); }
        const isVideo = mime.startsWith("video/");
        const job: Job = { code, cancelled: false, sourceCurrent };
        pending = job;
        const current = () => active && pending === job && !job.cancelled && settings.gifConvertorEnabled && sourceCurrent();
        try {
            let body: string | undefined;
            try {
                // QuickJS has a bounded heap. Joining base64 chunks directly avoids another full copy in JSON.stringify.
                const filename = JSON.stringify(file.filename).replace(/[\u007f-\uffff]/g,
                    character => "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"));
                const chunks = [`{"filename":${filename},"data":"`];
                for (let offset = 0; offset < file.data.length; offset += encodeStep) {
                    if (offset > 0) await sleep(0);
                    if (!current()) return;
                    chunks.push(base64urlnopad.encode(file.data.subarray(offset, offset + encodeStep)));
                }
                chunks.push('"}');
                body = chunks.join("");
            } finally {
                if (owned) {
                    file.data.fill(0);
                    file.data = new Uint8Array();
                }
            }
            const submitted = request("POST", job, "", body);
            body = undefined;
            const initial = await submitted;
            const { id } = readObject(initial, 202);
            if (typeof id !== "string" || !gifConversionJob.test(id)) throw new GifConvertorError(invalidResult);
            job.id = id;
            if (!current()) return;
            let receipt: ReturnType<typeof receiptFrom> | undefined;
            for (let poll = 0; poll < 80 && current(); poll++) {
                await sleep(500);
                if (!current()) return;
                const response = await request("GET", job);
                if (!current()) return;
                if (response.status === 202) continue;
                receipt = receiptFrom(response, id, isVideo);
                break;
            }
            if (!receipt) throw new GifConvertorError("La conversion GIF a dépassé le délai imparti.");
            if (!download && !receipt.canSave) return reply("Redémarre le compagnon avec un dossier local de destination pour enregistrer le GIF.");
            const options = [...(download ? [downloadLabel] : []), ...(receipt.canSave ? [companionLabel] : []), "Annuler"];
            const name = gifConversionName(file.filename);
            const confirmed = await showSheet({
                title: "GifConvertor",
                text: `${name}\n${receipt.width} × ${receipt.height} px · ${(receipt.size / 1024).toFixed(1)} Kio`
                    + (isVideo ? `\n${receipt.frames} images · ${(receipt.durationMs / 1000).toFixed(2)} s` : ""),
                options
            });
            if (!current()) return;
            if (options[confirmed] === companionLabel) {
                const { filename } = readObject(await request("PUT", job), 200);
                if (typeof filename !== "string" || filename.length > 121 || /[\p{Cc}<>:"/\\|?*\p{Bidi_Control}]/u.test(filename)
                    || !filename.endsWith(".gif")) throw new GifConvertorError(invalidResult);
                if (current()) reply("GIF enregistré dans le dossier du compagnon.\n" + filename);
                return;
            }
            if (options[confirmed] !== downloadLabel || !download) return;
            const encodedLimit = Math.ceil(4 * receipt.size / 3);
            const { data } = readObject(await request("GET", job, "/data"), 200, encodedLimit + 32);
            if (!current()) return;
            if (typeof data !== "string" || data.length !== encodedLimit) throw new GifConvertorError(invalidResult);
            const bytes = new Uint8Array(receipt.size);
            try {
                for (let offset = 0; offset < data.length; offset += decodeStep) {
                    if (offset > 0) await sleep(0);
                    if (!current()) return;
                    try { bytes.set(base64urlnopad.decode(data.slice(offset, offset + decodeStep)), offset / 4 * 3); }
                    catch { throw new GifConvertorError(invalidResult); }
                }
                const checked = inspectConvertedGif(bytes);
                if (!checked || checked.width !== receipt.width || checked.height !== receipt.height
                    || checked.frames !== receipt.frames || checked.durationMs !== receipt.durationMs) throw new GifConvertorError(invalidResult);
                const result = await download({ filename: name, data: bytes });
                if (!current() || result === "cancelled") return;
                if (result === "saved") reply("GIF enregistré.");
                else if (result === "exists") reply("Le fichier existe déjà. Choisis un autre nom.");
                else reply("Impossible d’enregistrer le GIF avec le sélecteur Sunbird.");
            } finally { if (owned) bytes.fill(0); }
        } catch (error) {
            if (current()) reply(error instanceof GifConvertorError ? error.message : "Impossible de terminer la conversion avec le compagnon GIF local.");
        } finally {
            clear(job);
            if (pending === job) pending = undefined;
        }
    }

    if (typeof commands?.register === "function") commands.register({
        name: "midnightcord-convertir-gif",
        description: "Convertir un fichier local en GIF",
        options: [
            { name: "fichier", description: "Image PNG, JPEG, WebP ou vidéo MP4/WebM", type: "attachment", required: true },
            { name: "code", description: "Code temporaire du compagnon GIF", type: "text", required: true, minLength: 48, maxLength: 48 }
        ],
        async execute(_args, context) {
            const user = resolveSunbirdCommandAccount(ui, context);
            if (!active || !user || !accountIsCurrent(user)) return;
            const reply = (text: string) => { try { context.reply(text); } catch { } };
            if (!settings.gifConvertorEnabled) return reply("Active GifConvertor dans les réglages Midnightcord.");
            if (pending || native?.isRunning()) return reply("Une conversion GIF est déjà en cours.");
            const { fichier, code } = context.options ?? {};
            if (typeof code !== "string" || !gifConversionCode.test(code)) return reply("Renseigne le code temporaire du compagnon GIF.");
            if (!fichier || typeof fichier !== "object" || !("data" in fichier) || !(fichier.data instanceof Uint8Array)
                || !("filename" in fichier) || typeof fichier.filename !== "string" || !fichier.filename.length || fichier.filename.length > 255) {
                return reply("Choisis un fichier local à convertir.");
            }
            await convert(code, { filename: fichier.filename, data: fichier.data },
                () => accountIsCurrent(user) && resolveSunbirdCommandAccount(ui, context) === user, reply);
        }
    });

    return {
        title: "GifConvertor",
        description: "Convertit une image ou une courte vidéo en GIF avec le compagnon local.",
        ...(native?.openFile && { buttons: [{ label: native.label, onPress: native.openFile }] })
    };
}
