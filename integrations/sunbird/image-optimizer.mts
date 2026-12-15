/*
 * Midnightcord port of ImageOptimizer for Sunbird.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { base64urlnopad } from "@scure/base";

import * as imagePolicy from "../../src/midnightcordplugins/imageOptimizer/helpers.ts";

import { resolveSunbirdCommandAccount } from "./command-account.mts";
import { type LocalImageOptimizer, LocalImageOptimizerError } from "./image-optimizer-local.mts";
import {
    createNativeImageOptimizer, imageOptimizationDefaults, imageOptimizerPairingCode, maxNativeImageOptimizerBytes,
    type ImageOptimizationOptions, type ImageOptimizerInput, type ImageOptimizerNativeUi
} from "./image-optimizer-native.mts";

interface Job { id?: string; code: string; cancelled: boolean; current(): boolean; }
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
        define(schema: {
            imageOptimizerEnabled: { type: "switch"; title: string; default: boolean; onChange(value: boolean): void; };
            imageOptimizerOpen?: { type: "button"; title: string; onPress(): void; };
        }): { readonly imageOptimizerEnabled: boolean; };
    };
    commands?: {
        register(command: {
            name: string;
            description: string;
            options: CommandOption[];
            execute(args: string, context: {
                currentUserId?: string | null;
                channelId?: string | null;
                options?: Record<string, unknown>;
                reply(text: string): string;
            }): Promise<void>;
        }): void;
    };
    ui?: ImageOptimizerNativeUi & {
        showSheet(sheet: { title: string; text: string; options: string[]; }): Promise<number>;
        offerFileDownload?(options: { filename: string; data: Uint8Array; }): Promise<DownloadResult>;
    };
    sleep?(milliseconds: number): Promise<void>;
    fetchBytes?(url: string, options: { maxBytes: number; }): Promise<{ status: number; body: Uint8Array; }>;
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
const imageFormats = ["image/webp", "image/jpeg", "image/png"] as const;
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

function summary(name: string, receipt: Omit<Receipt, "id" | "mime">, originalBytes: number) {
    const change = receipt.bytes < originalBytes
        ? "Réduction de " + ((1 - receipt.bytes / originalBytes) * 100).toFixed(1) + " %."
        : "La copie est aussi lourde ou plus lourde que l’original.";
    return name + "\n" + receipt.originalWidth + " × " + receipt.originalHeight
        + " → " + receipt.width + " × " + receipt.height + " px\n"
        + filesize(originalBytes) + " → " + filesize(receipt.bytes) + "\n" + change;
}

export function registerImageOptimizer(host: Host, preferences: { enabled?: boolean; } = {}, encoder?: LocalImageOptimizer) {
    const { commands, ui } = host;
    if (typeof ui?.showSheet !== "function" || typeof host.onAccountSwitch !== "function" || typeof host.onUnload !== "function") return;
    const fetch = typeof host.fetch === "function" ? host.fetch.bind(host) : undefined;
    const sleep = typeof host.sleep === "function" ? host.sleep.bind(host) : undefined;
    const showSheet = ui.showSheet.bind(ui);
    const offerFileDownload = ui.offerFileDownload?.bind(ui);
    const companion = fetch && sleep;
    const direct = offerFileDownload && encoder;
    if (!companion && !direct) return;
    let account: string | undefined;
    let active = true;
    let pending: Job | undefined;
    let localRun: (() => boolean) | undefined;
    const accountIsCurrent = (id: string) => !account || account === id;
    const native = createNativeImageOptimizer(host, () => active && settings.imageOptimizerEnabled, accountIsCurrent, MAX_OUTPUT_EDGE,
        (code, image, options, current, report) => direct ? optimizeLocally(image, options, current, report)
            : optimize(code, image, options, current, report, true), current => {
            if (pending?.current === current) cancel(pending);
            if (localRun === current) direct?.cancel();
        }, !!direct);
    if ((!companion || typeof commands?.register !== "function") && !native) return;
    const settings = host.settings.define({
        imageOptimizerEnabled: {
            type: "switch", title: "Activer la préparation d’images avec ImageOptimizer", default: preferences.enabled === true,
            onChange(enabled) { if (!enabled) invalidate(); }
        },
        ...(native?.openFile && { imageOptimizerOpen: { type: "button", title: native.label, onPress: native.openFile } })
    });
    const unregisterAction = native?.registerMessageAction();

    function request(method: "POST" | "GET" | "PUT" | "DELETE", code: string, id?: string, body?: string) {
        if (!fetch) throw new Error("Le compagnon ImageOptimizer est indisponible.");
        return fetch(id ? endpoint + "/" + id : endpoint, {
            method, headers: {
                Authorization: "Bearer " + code,
                Accept: "application/json",
                ...(body !== undefined ? { "Content-Type": "application/json" } : {})
            },
            ...(body !== undefined ? { body } : {})
        });
    }

    function cancel(job = pending) {
        if (!job) return;
        job.cancelled = true;
        if (job.id) {
            try { void request("DELETE", job.code, job.id).catch(() => { }); } catch { }
            job.id = undefined;
        }
    }
    function invalidate() {
        native?.invalidate();
        cancel();
        direct?.cancel();
    }
    host.onAccountSwitch(id => { account = id; invalidate(); });
    host.onUnload(() => { active = false; invalidate(); unregisterAction?.(); });

    async function optimizeLocally(image: ImageOptimizerInput, options: ImageOptimizationOptions, current: () => boolean,
        report: (text: string) => void) {
        const ready = () => active && settings.imageOptimizerEnabled && current();
        if (!direct || !offerFileDownload || !ready() || pending || localRun) {
            image.data.fill(0);
            if (ready()) report("Termine la préparation de l’image en cours.");
            return;
        }
        localRun = current;
        let output: Uint8Array | undefined;
        try {
            const originalBytes = image.data.length;
            const result = await direct.encode(image.data, options, ready);
            output = result?.data;
            if (!ready() || !result || !output) return;
            const name = outputName(image.filename, result.mime);
            const answer = await showSheet({
                title: "ImageOptimizer",
                text: summary(name, { ...result, bytes: output.length }, originalBytes),
                options: ["Choisir un fichier de destination", "Annuler"]
            });
            if (answer !== 0 || !ready()) return;
            const saved = await offerFileDownload({ filename: name, data: output });
            if (!ready() || saved === "cancelled") return;
            if (saved === "saved") report("Copie optimisée enregistrée.");
            else if (saved === "exists") report("Ce fichier de destination existe déjà. Choisis un nouveau nom.");
            else if (saved === "invalid-location") report("Choisis un dossier local pour enregistrer la copie.");
            else report("Impossible d’enregistrer la copie avec le sélecteur Sunbird.");
        } catch (error) {
            if (ready()) report(error instanceof LocalImageOptimizerError ? error.message : "Impossible de préparer cette image.");
        } finally {
            image.data.fill(0);
            output?.fill(0);
            localRun = undefined;
        }
    }

    async function optimize(code: string, image: ImageOptimizerInput, options: ImageOptimizationOptions, current: () => boolean,
        report: (text: string) => void, owned = false) {
        const ready = () => active && settings.imageOptimizerEnabled && current();
        if (!sleep || !ready() || pending || localRun) {
            if (owned) image.data.fill(0);
            if (ready()) report("Termine la préparation de l’image en cours.");
            return;
        }
        try { inspectBytes(image.data); } catch {
            if (owned) image.data.fill(0);
            if (ready()) report("Choisis une image statique valide de 20 Mio et 16 mégapixels maximum.");
            return;
        }
        const { maximum, format, quality, background } = options;
        const originalBytes = image.data.length;
        const job: Job = { code, cancelled: false, current };
        pending = job;
        const canShow = () => ready() && !job.cancelled;
        try {
            let body: string;
            try {
                body = JSON.stringify({
                    data: base64urlnopad.encode(image.data), filename: image.filename,
                    maximum, format, quality: quality / 100, background
                });
            } finally { if (owned) image.data.fill(0); }
            report("Préparation locale de l’image…");
            if (!canShow()) return;
            const response = await request("POST", code, undefined, body);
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
                receipt = readReceipt(responseObject(progress, 200), maximum);
                if (!receipt || receipt.id !== id) throw new Error("Réponse locale invalide.");
                break;
            }
            if (!canShow()) return;
            if (!receipt) throw new Error(waitExpired);
            const name = outputName(image.filename, receipt.mime);
            const download = receipt.bytes <= maxNativeImageOptimizerBytes ? offerFileDownload : undefined;
            const choice = await showSheet({
                title: "ImageOptimizer",
                text: summary(name, receipt, originalBytes),
                options: download ? ["Choisir un fichier de destination", "Enregistrer dans le dossier du compagnon", "Annuler"]
                    : ["Enregistrer une copie", "Annuler"]
            });
            if (!canShow()) return;
            if (download && choice === 0) {
                const { data } = responseObject(await request("GET", code, receipt.id + "/data"), 200, Math.ceil(4 * receipt.bytes / 3) + 32);
                if (!canShow()) return;
                if (typeof data !== "string" || data.length !== Math.ceil(4 * receipt.bytes / 3)) throw new Error("Réponse locale invalide.");
                let copy: Uint8Array | undefined;
                let result: DownloadResult;
                try {
                    try {
                        copy = base64urlnopad.decode(data);
                        const checked = inspectBytes(copy);
                        if (copy.length !== receipt.bytes || checked.width !== receipt.width || checked.height !== receipt.height
                            || checked.mime !== receipt.mime) throw new Error();
                    } catch { throw new Error("Réponse locale invalide."); }
                    try { result = await download({ filename: name, data: copy }); }
                    catch { result = "failed"; }
                } finally { copy?.fill(0); }
                if (!canShow() || result === "cancelled") return;
                if (result === "saved") report("Copie optimisée enregistrée.");
                else if (result === "exists") report("Ce fichier de destination existe déjà. Choisis un nouveau nom.");
                else if (result === "invalid-location") report("Choisis un dossier local pour enregistrer la copie.");
                else report("Impossible d’enregistrer avec le sélecteur Sunbird. Relance la préparation et choisis le dossier du compagnon.");
                return;
            }
            if (choice !== (download ? 1 : 0)) return;
            const saved = responseObject(await request("PUT", code, receipt.id), 200);
            if (!canShow()) return;
            if (typeof saved.filename !== "string" || saved.filename.length > 120 || /[\\/:*?"<>|\u0000-\u001f]/.test(saved.filename)
                || !saved.filename.endsWith("." + name.split(".").at(-1))) throw new Error("Réponse locale invalide.");
            report("Copie enregistrée dans le dossier du compagnon.\n" + saved.filename);
        } catch (error) {
            if (canShow()) {
                const message = error instanceof Error ? error.message : "";
                const known = message === waitExpired || message === "Réponse locale invalide." || message === "Le compagnon ImageOptimizer a rencontré une erreur."
                    || Object.values(responseErrors).includes(message);
                report(known ? message : "Impossible de joindre le compagnon ImageOptimizer.");
            }
        } finally {
            cancel(job);
            pending = undefined;
        }
    }

    if (companion && typeof commands?.register === "function") commands.register({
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
            const userId = resolveSunbirdCommandAccount(ui, context);
            if (!active || !userId || !accountIsCurrent(userId)) return;
            if (!settings.imageOptimizerEnabled) {
                context.reply("Active ImageOptimizer dans les réglages Midnightcord.");
                return;
            }
            if (pending || localRun) {
                context.reply("Termine la préparation de l’image en cours.");
                return;
            }
            const defaults = imageOptimizationDefaults;
            const { image, code, taille = defaults.maximum, format = defaults.format,
                qualite = defaults.quality, fond = defaults.background } = context.options ?? {};
            if (typeof code !== "string" || !imageOptimizerPairingCode.test(code)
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
            await optimize(code, { data: image.data, filename: image.filename }, { maximum: taille, format: format as ImageMime, quality: qualite, background: fond },
                () => accountIsCurrent(userId) && resolveSunbirdCommandAccount(ui, context) === userId, message => { context.reply(message); });
        }
    });

    return {
        title: "ImageOptimizer",
        description: direct ? "Prépare une copie PNG, JPEG ou WebP dans l’optimiseur natif Windows."
            : "Prépare une copie compressée avec le compagnon ImageOptimizer local.",
        ...(native?.openFile && { buttons: [{ label: native.label, onPress: native.openFile }] })
    };
}
