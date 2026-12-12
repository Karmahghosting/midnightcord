/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { base64urlnopad } from "@scure/base";

import { createSunbirdNativeOcr, maxOcrImageBytes, ocrCodePattern, type OcrLanguage, type OcrResult, type SunbirdNativeOcrUI } from "./local-ocr-native.mts";
type Method = "POST" | "GET" | "DELETE";
interface Response { status: number; ok: boolean; text(): string; }
interface CommandContext {
    currentUserId?: string | null;
    options?: Record<string, unknown>;
    reply(text: string): string;
}
interface CommandOption {
    name: string;
    description: string;
    type: "attachment" | "text";
    required?: boolean;
    minLength?: number;
    maxLength?: number;
    choices?: { name: string; value: OcrLanguage; }[];
}
interface Host {
    settings: {
        define(schema: {
            localOcrEnabled: { type: "switch"; title: string; default: boolean; onChange(value: boolean): void; };
            localOcrOpen?: { type: "button"; title: string; onPress(): void; };
        }): { readonly localOcrEnabled: boolean; };
    };
    commands?: {
        register(command: {
            name: string;
            description: string;
            options: CommandOption[];
            execute(args: string, context: CommandContext): Promise<void>;
        }): void;
    };
    fetch?(url: string, init: { method: Method; headers: Record<string, string>; body?: string; }): Promise<Response>;
    sleep?(milliseconds: number): Promise<void>;
    fetchBytes?(url: string, options: { maxBytes: number; }): Promise<{ status: number; body: Uint8Array; }>;
    ui?: SunbirdNativeOcrUI & {
        showSheet?(sheet: { title: string; text: string; monospace: boolean; options: string[]; }): Promise<number>;
    };
    onAccountSwitch?(handler: (userId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

interface Job { id?: string; code: string; generation: number; deadline: number; foreground(): boolean; }

const endpoint = "http://127.0.0.1:43920/v1/ocr";
const jobIdPattern = /^[a-f0-9]{32}$/;
const pngSignature = [137, 80, 78, 71, 13, 10, 26, 10];
const maxPixels = 12_000_000;
const maxText = 32_000;
const maxJson = maxText * 6 + 128;
const maxWait = 105_000;
const pollInterval = 1_000;
const responseErrors: Record<number, string> = {
    400: "La demande OCR est invalide.",
    401: "Le code du compagnon OCR est invalide ou expiré.",
    403: "Le compagnon a refusé la demande locale.",
    404: "La tâche OCR a expiré ou a été annulée.",
    409: "Le compagnon traite déjà une image.",
    410: "La session du compagnon ou la tâche OCR est terminée.",
    413: "L’image est trop volumineuse.",
    422: "Le compagnon n’a pas pu lire cette image PNG.",
    504: "Le moteur OCR a dépassé le délai imparti."
};

class OcrError extends Error { }

function isLanguage(value: unknown): value is OcrLanguage {
    return value === "eng" || value === "fra" || value === "fra+eng";
}

function pngBytes(value: unknown) {
    if (!value || typeof value !== "object" || !("data" in value) || !(value.data instanceof Uint8Array)) return;
    const bytes = value.data;
    if (bytes.length < 33 || bytes.length > maxOcrImageBytes || !pngSignature.every((byte, index) => bytes[index] === byte)) return;
    const header = new DataView(bytes.buffer, bytes.byteOffset, 24);
    if (header.getUint32(8) !== 13 || header.getUint32(12) !== 0x49484452) return;
    const width = header.getUint32(16);
    const height = header.getUint32(20);
    return width && height && width * height <= maxPixels ? bytes : undefined;
}

function readObject(response: Response, maxLength: number): Record<string, unknown> {
    const invalid = "Le compagnon OCR a renvoyé une réponse invalide.";
    try {
        const body = response.text();
        if (typeof body !== "string" || body.length > maxLength) throw new Error();
        const result: unknown = JSON.parse(body);
        if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error();
        return result as Record<string, unknown>;
    } catch {
        throw new OcrError(invalid);
    }
}

function jobId(response: Response) {
    const { id } = readObject(response, 256);
    if (typeof id !== "string" || !jobIdPattern.test(id)) throw new OcrError("Le compagnon OCR a renvoyé une référence invalide.");
    return id;
}

export function registerLocalOcr(host: Host, preferences: { enabled?: boolean; } = {}, now = Date.now) {
    const { commands, ui } = host;
    if (typeof ui?.copy !== "function" || typeof host.fetch !== "function" || typeof host.sleep !== "function") return;
    const showSheet = ui.showSheet?.bind(ui);
    const register = showSheet && typeof commands?.register === "function" ? commands.register.bind(commands) : undefined;
    const fetch = host.fetch.bind(host);
    const sleep = host.sleep.bind(host);

    let active = true;
    let generation = 0;
    let currentUserId: string | undefined;
    let pending: Job | undefined;
    const native = typeof host.onUnload === "function" && typeof host.onAccountSwitch === "function"
        ? createSunbirdNativeOcr(host, () => active && settings.localOcrEnabled === true,
            accountId => currentUserId === undefined || currentUserId === accountId, readNativeImage)
        : undefined;
    if (!register && !native) return;
    const settings = host.settings.define({
        localOcrEnabled: {
            type: "switch", title: "Activer la reconnaissance de texte avec le compagnon OCR", default: preferences.enabled === true,
            onChange(enabled) { if (!enabled) invalidate(); }
        },
        ...(native?.openFile && { localOcrOpen: { type: "button", title: native.label, onPress: native.openFile } })
    });
    const removeAction = native?.registerMessageAction();

    function request(method: Method, code: string, id?: string, body?: string) {
        return fetch(id ? `${endpoint}/${id}` : endpoint, {
            method,
            headers: {
                Accept: "application/json",
                Authorization: `Bearer ${code}`,
                ...(body !== undefined && { "Content-Type": "application/json" })
            },
            ...(body !== undefined && { body })
        });
    }

    function forgetJob(job: Job) {
        const { id, code } = job;
        if (!id || !code) return;
        job.code = "";
        try { void request("DELETE", code, id).catch(() => { }); } catch { }
    }

    function invalidate() {
        generation++;
        native?.invalidate();
        if (pending) forgetJob(pending);
    }

    host.onAccountSwitch?.(id => { currentUserId = id; invalidate(); });
    host.onUnload?.(() => { active = false; invalidate(); removeAction?.(); });

    function canShow(job: Job) {
        return active && job.generation === generation && settings.localOcrEnabled && job.foreground();
    }

    function requireStatus(response: Response, expected: number) {
        if (!response.ok || response.status !== expected) {
            throw new OcrError(responseErrors[response.status] ?? "Le compagnon OCR n’a pas pu terminer la demande.");
        }
    }

    async function waitForResult(job: Job, id: string) {
        for (let poll = 0; poll < maxWait / pollInterval && canShow(job); poll++) {
            const remaining = job.deadline - now();
            if (remaining <= 0) break;
            await sleep(Math.min(pollInterval, remaining));
            if (!canShow(job) || now() >= job.deadline) break;
            const response = await request("GET", job.code, id);
            if (!canShow(job) || now() >= job.deadline) break;
            if (response.status === 202) {
                requireStatus(response, 202);
                if (jobId(response) !== id) throw new OcrError("Le compagnon OCR a renvoyé une référence incohérente.");
                continue;
            }
            requireStatus(response, 200);
            const { text, truncated } = readObject(response, maxJson);
            if (typeof text !== "string" || text.length > maxText || typeof truncated !== "boolean" || text.includes("\0")) {
                throw new OcrError("Le compagnon OCR a renvoyé un résultat invalide.");
            }
            return { text: truncated ? text.replace(/[\uD800-\uDBFF]$/, "") : text, truncated };
        }
        if (canShow(job)) throw new OcrError("La reconnaissance OCR a dépassé le délai imparti.");
    }

    async function recognize(code: string, language: OcrLanguage, image: Uint8Array, report: (text: string) => void,
        foreground: () => boolean, owned = false): Promise<OcrResult | undefined> {
        if (pending || !foreground()) {
            if (owned) image.fill(0);
            if (pending && foreground()) report("Une reconnaissance OCR est déjà en cours.");
            return;
        }
        const job: Job = { code, generation, deadline: now() + maxWait, foreground };
        pending = job;
        let result: Awaited<ReturnType<typeof waitForResult>>;
        try {
            let body: string;
            try { body = JSON.stringify({ data: base64urlnopad.encode(image), language }); }
            finally { if (owned) image.fill(0); }
            const response = await request("POST", job.code, undefined, body);
            requireStatus(response, 202);
            job.id = jobId(response);
            if (!canShow(job)) return;
            report("Reconnaissance OCR en cours…");
            result = await waitForResult(job, job.id);
        } catch (error) {
            if (canShow(job)) report(error instanceof OcrError ? error.message : "Impossible de joindre le compagnon OCR local.");
            return;
        } finally {
            forgetJob(job);
            job.code = "";
            pending = undefined;
        }
        if (!result || !canShow(job)) return;
        if (!result.text.trim()) {
            report("Aucun texte détecté.");
            return;
        }
        return result;
    }

    function readNativeImage(code: string, language: OcrLanguage, bytes: Uint8Array, current: () => boolean, report: (text: string) => void) {
        const image = pngBytes({ data: bytes });
        if (!image) {
            bytes.fill(0);
            if (current()) report("Sélectionne un PNG valide de 4 Mio et 12 mégapixels maximum.");
            return Promise.resolve(undefined);
        }
        return recognize(code, language, image, report, current, true);
    }

    if (register && showSheet) register({
        name: "midnightcord-ocr",
        description: "Reconnaître le texte d’un PNG avec le compagnon OCR local",
        options: [
            { name: "image", type: "attachment", required: true, description: "Image PNG de 4 Mio maximum" },
            { name: "code", type: "text", required: true, minLength: 48, maxLength: 48, description: "Code temporaire du compagnon OCR" },
            {
                name: "language", type: "text", description: "Langue du texte à reconnaître",
                choices: [
                    { name: "Français et anglais", value: "fra+eng" },
                    { name: "Français", value: "fra" },
                    { name: "Anglais", value: "eng" }
                ]
            }
        ],
        async execute(_args, context) {
            if (!active || (currentUserId !== undefined && context.currentUserId !== currentUserId)) return;
            if (!settings.localOcrEnabled) {
                context.reply("Active LocalOCR dans les réglages Midnightcord pour utiliser le compagnon.");
                return;
            }
            if (pending) {
                context.reply("Une reconnaissance OCR est déjà en cours.");
                return;
            }
            const code = context.options?.code;
            if (typeof code !== "string" || !ocrCodePattern.test(code)) {
                context.reply("Entre le code temporaire affiché par le compagnon OCR.");
                return;
            }
            const language = context.options?.language ?? "fra+eng";
            if (!isLanguage(language)) {
                context.reply("Sélectionne le français, l’anglais ou les deux.");
                return;
            }
            const image = pngBytes(context.options?.image);
            if (!image) {
                context.reply("Sélectionne un PNG valide de 4 Mio et 12 mégapixels maximum.");
                return;
            }
            const started = generation;
            const stillCurrent = () => active && settings.localOcrEnabled && generation === started;
            const result = await recognize(code, language, image, message => { context.reply(message); }, stillCurrent);
            if (!result || !stillCurrent()) return;
            try {
                const choice = await showSheet({
                    title: result.truncated ? "Texte détecté (tronqué)" : "Texte détecté",
                    text: result.text, monospace: true, options: ["Copier le texte"]
                });
                if (choice !== 0 || !stillCurrent()) return;
                ui.copy(result.text);
                context.reply("Texte copié.");
            } catch {
                if (stillCurrent()) context.reply("Impossible d’afficher le résultat de la reconnaissance.");
            }
        }
    });

    return {
        title: "LocalOCR",
        description: "Reconnais le texte d’un fichier PNG avec le compagnon OCR local.",
        ...(native?.openFile && { buttons: [{ label: native.label, onPress: native.openFile }] })
    };
}
