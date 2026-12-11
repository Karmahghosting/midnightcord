/*
 * Midnightcord port of ImageOptimizer for Sunbird.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { base64urlnopad } from "@scure/base";

import * as imagePolicy from "../../src/midnightcordplugins/imageOptimizer/helpers.ts";

interface Job { id?: string; code: string; cancelled: boolean; }
type DownloadResult = "saved" | "cancelled" | "exists" | "invalid-location" | "unavailable" | "failed";
interface Receipt {
    id: string;
    width: number;
    height: number;
    originalWidth: number;
    originalHeight: number;
    mime: ImageMime;
    bytes: number;
}
interface Response { status: number; ok: boolean; text(): string; }
interface CommandOption {
    name: string;
    description: string;
    type: "attachment" | "text" | "integer";
    required?: boolean;
    minLength?: number;
    maxLength?: number;
    minValue?: number;
    maxValue?: number;
    choices?: { name: string; value: string; }[];
}
interface Host {
    settings: {
        define(schema: { imageOptimizerEnabled: {
            type: "switch"; title: string; default: boolean; onChange(value: boolean): void;
        }; }): { readonly imageOptimizerEnabled: boolean; };
    };
    commands?: {
        register(command: {
            name: string;
            description: string;
            options: CommandOption[];
            execute(args: string, context: {
                currentUserId?: string | null;
                options?: Record<string, unknown>;
                reply(text: string): string;
            }): Promise<void>;
        }): void;
    };
    ui?: {
        showSheet(sheet: { title: string; text: string; options: string[]; }): Promise<number>;
        offerFileDownload?(options: { filename: string; data: Uint8Array; }): Promise<DownloadResult>;
    };
    sleep?(milliseconds: number): Promise<void>;
    fetch?(url: string, init: {
        method: "POST" | "GET" | "PUT" | "DELETE";
        headers: Record<string, string>;
        body?: string;
    }): Promise<Response>;
    onAccountSwitch?(handler: (id: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

type ImageMime = imagePolicy.ImageMime;
const { inspectBytes, MAX_INPUT_BYTES, MAX_INPUT_EDGE, MAX_INPUT_PIXELS, MAX_OUTPUT_EDGE, outputName } =
    (Reflect.get(imagePolicy, "default") as typeof imagePolicy | undefined) ?? imagePolicy;
const endpoint = "http://127.0.0.1:43921/v1/image";
const jobId = /^[a-f0-9]{32}$/;
const pairingCode = /^mci1\.[A-Za-z0-9_-]{43}$/;
const accountId = /^\d{17,20}$/;
const imageFormats = ["image/webp", "image/jpeg", "image/png"] as const;
const maxNativeSaveBytes = 8 * 1024 * 1024;
const pollDelay = 250;
const maxPolls = 120;
const waitExpired = "La préparation locale a dépassé le délai imparti.";
const filesize = (bytes: number) => (bytes / 1024).toFixed(1) + " Kio";
const responseErrors: Record<number, string> = {
    401: "Le code du compagnon est invalide ou expiré.",
    409: "Le compagnon traite déjà une image. Réessaie dans un instant.",
    410: "L’aperçu a expiré. Relance la commande.",
    413: "Le fichier est trop volumineux.",
    422: "Le compagnon n’a pas pu lire cette image statique.",
    507: "Le compagnon n’a pas pu enregistrer la copie."
};

function responseObject(response: Response, expected: number, maxLength = 1024): Record<string, unknown> {
    if (!response.ok || response.status !== expected) {
        throw new Error(responseErrors[response.status] ?? "Le compagnon ImageOptimizer a rencontré une erreur.");
    }
    const body = response.text();
    if (typeof body !== "string" || body.length > maxLength) throw new Error("Réponse locale invalide.");
    const value: unknown = JSON.parse(body);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Réponse locale invalide.");
    return value as Record<string, unknown>;
}

function integerInRange(value: unknown, min: number, max: number): value is number {
    return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

function readReceipt(data: Record<string, unknown>, maximum: number): Receipt | undefined {
    const { id, width, height, originalWidth, originalHeight, mime, bytes } = data;
    if (typeof id !== "string" || !jobId.test(id)
        || !integerInRange(width, 1, maximum) || !integerInRange(height, 1, maximum)
        || !integerInRange(originalWidth, width, MAX_INPUT_EDGE) || !integerInRange(originalHeight, height, MAX_INPUT_EDGE)
        || originalWidth * originalHeight > MAX_INPUT_PIXELS
        || !imageFormats.includes(mime as ImageMime) || !integerInRange(bytes, 1, MAX_INPUT_BYTES)) return;
    return { id, width, height, originalWidth, originalHeight, mime: mime as ImageMime, bytes };
}

export function registerImageOptimizer(host: Host, preferences: { enabled?: boolean; } = {}) {
    const { commands, ui } = host;
    if (typeof commands?.register !== "function" || typeof ui?.showSheet !== "function"
        || typeof host.fetch !== "function" || typeof host.sleep !== "function" || typeof host.onAccountSwitch !== "function"
        || typeof host.onUnload !== "function") return;
    const fetch = host.fetch.bind(host);
    const sleep = host.sleep.bind(host);
    let account: string | undefined;
    let active = true;
    let pending: Job | undefined;
    const settings = host.settings.define({
        imageOptimizerEnabled: {
            type: "switch", title: "Activer la préparation d’images avec ImageOptimizer", default: preferences.enabled === true,
            onChange(enabled) { if (!enabled) cancel(); }
        }
    });

    function request(method: "POST" | "GET" | "PUT" | "DELETE", code: string, id?: string, body?: string) {
        return fetch(id ? endpoint + "/" + id : endpoint, {
            method, headers: {
                Authorization: "Bearer " + code,
                Accept: "application/json",
                ...(body !== undefined ? { "Content-Type": "application/json" } : {})
            },
            ...(body !== undefined ? { body } : {})
        });
    }

    function cancel() {
        if (!pending) return;
        pending.cancelled = true;
        if (pending.id) {
            try { void request("DELETE", pending.code, pending.id).catch(() => { }); } catch { }
            pending.id = undefined;
        }
    }
    host.onAccountSwitch(id => { account = id; cancel(); });
    host.onUnload(() => { active = false; cancel(); });

    commands.register({
        name: "midnightcord-optimiser-image",
        description: "Préparer une copie d’image compressée localement",
        options: [
            { name: "image", description: "PNG, JPEG ou WebP statique", type: "attachment", required: true },
            { name: "code", description: "Code temporaire du compagnon", type: "text", required: true, minLength: 48, maxLength: 48 },
            { name: "taille", description: "Côté le plus long en pixels (1920 par défaut)", type: "integer", minValue: 64, maxValue: MAX_OUTPUT_EDGE },
            { name: "format", description: "Format de sortie (WebP par défaut)", type: "text", choices: [
                { name: "WebP", value: "image/webp" }, { name: "JPEG", value: "image/jpeg" }, { name: "PNG", value: "image/png" }
            ] },
            { name: "qualite", description: "Qualité du JPEG ou WebP (85 par défaut)", type: "integer", minValue: 10, maxValue: 100 },
            { name: "fond", description: "Fond des zones transparentes pour le JPEG", type: "text", choices: [
                { name: "Blanc", value: "#ffffff" }, { name: "Noir", value: "#000000" }
            ] }
        ],
        async execute(_args, context) {
            const userId = context.currentUserId;
            if (!active || typeof userId !== "string" || !accountId.test(userId) || (account && account !== userId)) return;
            if (!settings.imageOptimizerEnabled) {
                context.reply("Active ImageOptimizer dans les réglages Midnightcord.");
                return;
            }
            if (pending) {
                context.reply("Termine la préparation de l’image en cours.");
                return;
            }
            const { image, code, taille = 1920, format = "image/webp", qualite = 85, fond = "#ffffff" } = context.options ?? {};
            if (typeof code !== "string" || !pairingCode.test(code)
                || !integerInRange(taille, 64, MAX_OUTPUT_EDGE) || !integerInRange(qualite, 10, 100)
                || !imageFormats.includes(format as ImageMime) || (fond !== "#ffffff" && fond !== "#000000")) {
                context.reply("Vérifie le code du compagnon et les réglages d’optimisation.");
                return;
            }
            if (!image || typeof image !== "object" || !("data" in image) || !(image.data instanceof Uint8Array)
                || !("filename" in image) || typeof image.filename !== "string" || image.filename.length > 255) {
                context.reply("Choisis un fichier PNG, JPEG ou WebP.");
                return;
            }
            try { inspectBytes(image.data); } catch {
                context.reply("Choisis une image statique valide de 20 Mio et 16 mégapixels maximum.");
                return;
            }
            const job: Job = { code, cancelled: false };
            pending = job;
            const canShow = () => active && settings.imageOptimizerEnabled && !job.cancelled;
            context.reply("Préparation locale de l’image…");
            try {
                const response = await request("POST", code, undefined, JSON.stringify({
                    data: base64urlnopad.encode(image.data), filename: image.filename,
                    maximum: taille, format, quality: qualite / 100, background: fond
                }));
                const { id } = responseObject(response, 202);
                if (typeof id !== "string" || !jobId.test(id)) throw new Error("Réponse locale invalide.");
                job.id = id;
                let receipt: Receipt | undefined;
                for (let poll = 0; poll < maxPolls && canShow(); poll++) {
                    await sleep(pollDelay);
                    if (!canShow()) return;
                    const progress = await request("GET", code, id);
                    if (!canShow()) return;
                    if (progress.status === 202) continue;
                    receipt = readReceipt(responseObject(progress, 200), taille);
                    if (!receipt || receipt.id !== id) throw new Error("Réponse locale invalide.");
                    break;
                }
                if (!canShow()) return;
                if (!receipt) throw new Error(waitExpired);
                const name = outputName(image.filename, receipt.mime);
                const change = receipt.bytes < image.data.length
                    ? "Réduction de " + ((1 - receipt.bytes / image.data.length) * 100).toFixed(1) + " %."
                    : "La copie est aussi lourde ou plus lourde que l’original.";
                const download = receipt.bytes <= maxNativeSaveBytes && typeof ui.offerFileDownload === "function"
                    ? ui.offerFileDownload.bind(ui) : undefined;
                const choice = await ui.showSheet({
                    title: "ImageOptimizer",
                    text: name + "\n"
                        + receipt.originalWidth + " × " + receipt.originalHeight + " → " + receipt.width + " × " + receipt.height + " px\n"
                        + filesize(image.data.length) + " → " + filesize(receipt.bytes) + "\n" + change,
                    options: download ? ["Choisir un fichier de destination", "Enregistrer dans le dossier du compagnon", "Annuler"]
                        : ["Enregistrer une copie", "Annuler"]
                });
                if (!canShow()) return;
                if (download && choice === 0) {
                    const { data } = responseObject(await request("GET", code, receipt.id + "/data"), 200, Math.ceil(4 * receipt.bytes / 3) + 32);
                    if (!canShow()) return;
                    if (typeof data !== "string" || data.length !== Math.ceil(4 * receipt.bytes / 3)) throw new Error("Réponse locale invalide.");
                    let copy;
                    try {
                        copy = base64urlnopad.decode(data);
                        const checked = inspectBytes(copy);
                        if (copy.length !== receipt.bytes || checked.width !== receipt.width || checked.height !== receipt.height
                            || checked.mime !== receipt.mime) throw new Error();
                    } catch { throw new Error("Réponse locale invalide."); }
                    let result: DownloadResult;
                    try { result = await download({ filename: name, data: copy }); }
                    catch { result = "failed"; }
                    if (!canShow() || result === "cancelled") return;
                    if (result === "saved") context.reply("Copie optimisée enregistrée.");
                    else if (result === "exists") context.reply("Ce fichier de destination existe déjà. Choisis un nouveau nom.");
                    else if (result === "invalid-location") context.reply("Choisis un dossier local pour enregistrer la copie.");
                    else context.reply("Impossible d’enregistrer avec le sélecteur Sunbird. Relance la commande et choisis le dossier du compagnon.");
                    return;
                }
                if (choice !== (download ? 1 : 0)) return;
                const saved = responseObject(await request("PUT", code, receipt.id), 200);
                if (!canShow()) return;
                if (typeof saved.filename !== "string" || saved.filename.length > 120 || /[\\/:*?"<>|\u0000-\u001f]/.test(saved.filename)
                    || !saved.filename.endsWith("." + name.split(".").at(-1))) throw new Error("Réponse locale invalide.");
                context.reply("Copie enregistrée dans le dossier du compagnon.\n" + saved.filename);
            } catch (error) {
                if (canShow()) {
                    const message = error instanceof Error ? error.message : "";
                    const known = message === waitExpired || message === "Réponse locale invalide." || message === "Le compagnon ImageOptimizer a rencontré une erreur."
                        || Object.values(responseErrors).includes(message);
                    context.reply(known ? message : "Impossible de joindre le compagnon ImageOptimizer.");
                }
            } finally {
                cancel();
                pending = undefined;
            }
        }
    });

    return {
        title: "ImageOptimizer",
        description: "Prépare une copie compressée avec /midnightcord-optimiser-image et le compagnon local."
    };
}
