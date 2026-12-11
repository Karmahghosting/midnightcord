/* SPDX-License-Identifier: GPL-3.0-or-later */

import { base64urlnopad } from "@scure/base";

import { resolveSunbirdCommandAccount } from "./command-account.mts";
import {
    inspectPetPetImage, isPetPetGif, petPetCode, petPetMaxDelay, petPetMaxResolution, petPetMinDelay,
    petPetMinResolution, petPetOptions, petPetOutputBytes, petPetPort, petPetRoute
} from "./petpet-policy.mts";
import { isSnowflake } from "./portable-settings.mjs";

type Place = { currentUserId?: string | null; channelId?: string | null; };
type CommandContext = Place & { options?: Record<string, unknown>; reply(text: string): string; };
type CommandOption = { name: string; description: string; type: "attachment" | "text" | "integer";
    required?: boolean; minLength?: number; maxLength?: number; minValue?: number; maxValue?: number; };
type FileDownloadResult = "saved" | "cancelled" | "exists" | "invalid-location" | "unavailable" | "failed";

interface Host {
    platform?: string;
    settings: { define(schema: { petPetEnabled: { type: "switch"; title: string; default: boolean; onChange(enabled: boolean): void; }; }):
        { readonly petPetEnabled: boolean; }; };
    onAccountSwitch?(listener: () => void): void;
    onUnload?(cleanup: () => void): void;
    sleep?(milliseconds: number): Promise<void>;
    fetch?(url: string, init: { method: "POST"; headers: Record<string, string>; body: string; }):
        Promise<{ status: number; ok: boolean; text(): string; }>;
    commands?: { register(command: { name: string; description: string; options: CommandOption[];
        execute(args: string, context: CommandContext): Promise<void>; }): void; };
    ui?: { currentPlace?(): Place; offerFileDownload?(file: { filename: string; data: Uint8Array; }): Promise<FileDownloadResult>; };
}

const inputError = "Choisis une image PNG, JPEG ou WebP statique de 4 Mio et 8 mégapixels maximum.";
const outputError = "Le compagnon a renvoyé un GIF invalide.";
const statusError: Record<number, string> = {
    401: "Le code du compagnon PetPet est invalide ou expiré.",
    409: "Le compagnon traite déjà une image.",
    413: "L’image ou le GIF dépasse la taille maximale.",
    422: "Le compagnon n’a pas pu lire l’image ou créer le GIF.",
    504: "Le compagnon PetPet a dépassé le délai imparti."
};
const endpoint = "http://127.0.0.1:" + petPetPort + petPetRoute;
const encodeStep = 96 * 1024;
const decodeStep = 128 * 1024;
const maxEncodedResult = Math.ceil(4 * petPetOutputBytes / 3);

export function registerPetPet(host: Host, preferences: { enabled?: boolean; } = {}) {
    const { ui } = host;
    if (host.platform !== "windows" || typeof ui?.currentPlace !== "function" || typeof ui.offerFileDownload !== "function"
        || typeof host.commands?.register !== "function" || typeof host.fetch !== "function" || typeof host.sleep !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const save = ui.offerFileDownload.bind(ui);
    const currentPlace = ui.currentPlace.bind(ui);
    const sleep = host.sleep.bind(host);
    const fetch = host.fetch.bind(host);
    let active = true;
    let generation = 0;
    let busy = false;

    const settings = host.settings.define({
        petPetEnabled: {
            type: "switch", title: "Activer la commande PetPet", default: preferences.enabled === true,
            onChange(enabled) { if (!enabled) generation++; }
        }
    });
    host.onAccountSwitch(() => { generation++; });
    host.onUnload(() => { active = false; generation++; });

    host.commands.register({
        name: "petpet",
        description: "Animer une image locale en GIF PetPet",
        options: [
            { name: "image", description: "Image locale PNG, JPEG ou WebP", type: "attachment", required: true },
            { name: "code", description: "Code temporaire du compagnon PetPet", type: "text", required: true, minLength: 48, maxLength: 48 },
            { name: "resolution", description: "Côté du GIF en pixels (128 par défaut)", type: "integer", minValue: petPetMinResolution, maxValue: petPetMaxResolution },
            { name: "delai", description: "Durée par image, en millisecondes (20 par défaut)", type: "integer", minValue: petPetMinDelay, maxValue: petPetMaxDelay }
        ],
        async execute(_args, context) {
            const account = resolveSunbirdCommandAccount(ui, context);
            if (!active || !account) return;
            let channel: string | null | undefined;
            try {
                const place = currentPlace();
                if (place.currentUserId !== account || !isSnowflake(place.channelId)) return;
                channel = place.channelId;
            } catch { return; }
            const started = generation;
            const current = () => {
                if (!active || !settings.petPetEnabled || generation !== started) return false;
                try {
                    const place = currentPlace();
                    return place.currentUserId === account && place.channelId === channel;
                } catch { return false; }
            };
            const reply = (message: string) => { try { context.reply(message); } catch { } };
            if (!settings.petPetEnabled) { reply("Active PetPet dans les réglages Midnightcord."); return; }
            if (busy) { reply("Une animation PetPet est déjà en cours."); return; }
            const { code, image, resolution, delai } = context.options ?? {};
            const options = petPetOptions(resolution, delai);
            if (!options || typeof code !== "string" || !petPetCode.test(code)) {
                reply("Vérifie le code du compagnon PetPet, la résolution et le délai.");
                return;
            }
            if (!image || typeof image !== "object" || !("data" in image) || !(image.data instanceof Uint8Array)) {
                reply(inputError);
                return;
            }
            const input = image.data;
            try { inspectPetPetImage(input); }
            catch { reply(inputError); return; }

            busy = true;
            try {
                const chunks: string[] = [];
                for (let offset = 0; offset < input.length; offset += encodeStep) {
                    if (offset > 0) await sleep(0);
                    if (!current()) return;
                    chunks.push(base64urlnopad.encode(input.subarray(offset, offset + encodeStep)));
                }
                const body = JSON.stringify({ data: chunks.join(""), ...options });
                if (!current()) return;
                const response = await fetch(endpoint, { method: "POST", headers: {
                    Accept: "application/json", "Content-Type": "application/json", Authorization: "Bearer " + code
                }, body });
                if (!current()) return;
                if (!response.ok || response.status !== 200) {
                    reply(statusError[response.status] ?? "Le compagnon PetPet a rencontré une erreur.");
                    return;
                }
                let encoded: unknown;
                try {
                    const text = response.text();
                    if (typeof text === "string" && text.length <= maxEncodedResult + 32) encoded = JSON.parse(text)?.data;
                } catch { }
                if (typeof encoded !== "string" || !encoded.length || encoded.length > maxEncodedResult) { reply(outputError); return; }
                let bytes: Uint8Array;
                try {
                    bytes = new Uint8Array(Math.floor(encoded.length * 3 / 4));
                    for (let offset = 0; offset < encoded.length; offset += decodeStep) {
                        if (offset > 0) await sleep(0);
                        if (!current()) return;
                        bytes.set(base64urlnopad.decode(encoded.slice(offset, offset + decodeStep)), offset * 3 / 4);
                    }
                } catch { reply(outputError); return; }
                if (!isPetPetGif(bytes, options)) { reply(outputError); return; }
                if (!current()) return;
                const result = await save({ filename: "petpet.gif", data: bytes });
                if (!current() || result === "cancelled") return;
                if (result === "saved") reply("GIF PetPet enregistré.");
                else if (result === "exists") reply("Ce fichier existe déjà. Choisis un autre nom.");
                else reply("Impossible d’enregistrer le GIF avec le sélecteur Sunbird.");
            } catch {
                if (current()) reply("Impossible de joindre le compagnon PetPet local.");
            } finally { busy = false; }
        }
    });

    return { title: "PetPet", description: "Anime une image locale avec /petpet et enregistre le GIF via le sélecteur Windows." };
}
