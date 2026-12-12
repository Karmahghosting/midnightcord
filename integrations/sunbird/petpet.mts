/* SPDX-License-Identifier: GPL-3.0-or-later */

import { base64urlnopad } from "@scure/base";

import { resolveSunbirdCommandAccount } from "./command-account.mts";
import { createNativePetPet, type PetPetLoad, type PetPetNativeUi, type PetPetOptions } from "./petpet-native.mts";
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
    settings: { define(schema: {
        petPetEnabled: { type: "switch"; title: string; default: boolean; onChange(enabled: boolean): void; };
        petPetOpen?: { type: "button"; title: string; onPress(): void; };
    }): { readonly petPetEnabled: boolean; }; };
    onAccountSwitch?(listener: (id: string) => void): void;
    onUnload?(cleanup: () => void): void;
    sleep?(milliseconds: number): Promise<void>;
    fetch?(url: string, init: { method: "POST"; headers: Record<string, string>; body: string; }):
        Promise<{ status: number; ok: boolean; text(): string; }>;
    commands?: { register(command: { name: string; description: string; options: CommandOption[];
        execute(args: string, context: CommandContext): Promise<void>; }): void; };
    ui?: PetPetNativeUi & {
        currentPlace?(): Place;
        offerFileDownload?(file: { filename: string; data: Uint8Array; }): Promise<FileDownloadResult>;
    };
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
    const { commands, ui } = host;
    if (host.platform !== "windows" || typeof ui?.currentPlace !== "function" || typeof ui.offerFileDownload !== "function"
        || typeof host.fetch !== "function" || typeof host.sleep !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const save = ui.offerFileDownload.bind(ui);
    const currentPlace = ui.currentPlace.bind(ui);
    const sleep = host.sleep.bind(host);
    const fetch = host.fetch.bind(host);
    let active = true;
    let generation = 0;
    let busy = false;
    let expectedAccount: string | undefined;
    const enabled = (): boolean => active && settings.petPetEnabled;
    const accountIsCurrent = (account: string) => !expectedAccount || expectedAccount === account;
    const foreground = () => {
        const account = resolveSunbirdCommandAccount(ui, {});
        if (account && accountIsCurrent(account)) return account;
    };
    const native = createNativePetPet(ui, enabled, foreground, () => busy,
        (code, options, current, reply, load) => animate(code, options, current, reply, load, true));
    if (typeof commands?.register !== "function" && !native) return;

    const settings = host.settings.define({
        petPetEnabled: {
            type: "switch", title: "Activer PetPet", default: preferences.enabled === true,
            onChange(enabled) { if (!enabled) invalidate(); }
        },
        ...(native && { petPetOpen: { type: "button", title: native.label, onPress: native.openFile } })
    });
    function invalidate() {
        generation++;
        native?.invalidate();
    }

    host.onAccountSwitch(id => { expectedAccount = id; invalidate(); });
    host.onUnload(() => { active = false; invalidate(); });

    async function animate(code: string, options: PetPetOptions, current: () => boolean, reply: (message: string) => void,
        load: PetPetLoad, owned = false) {
        if (!current()) return;
        if (busy) return reply("Une animation PetPet est déjà en cours.");
        busy = true;
        let input: Uint8Array | null | undefined;
        let output: Uint8Array | undefined;
        try {
            try { input = await load(); }
            catch { if (current()) reply("Impossible d’ouvrir la sélection d’image."); return; }
            if (!current() || input === null) return;
            if (!(input instanceof Uint8Array)) return reply(inputError);
            try { inspectPetPetImage(input); }
            catch { reply(inputError); return; }

            const chunks: string[] = [];
            for (let offset = 0; offset < input.length; offset += encodeStep) {
                if (offset > 0) await sleep(0);
                if (!current()) return;
                chunks.push(base64urlnopad.encode(input.subarray(offset, offset + encodeStep)));
            }
            let body: string | undefined = JSON.stringify({ data: chunks.join(""), ...options });
            chunks.length = 0;
            if (owned) {
                input.fill(0);
                input = undefined;
            }
            if (!current()) return;
            const submitted = fetch(endpoint, { method: "POST", headers: {
                Accept: "application/json", "Content-Type": "application/json", Authorization: "Bearer " + code
            }, body });
            body = undefined;
            const response = await submitted;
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
            try {
                output = new Uint8Array(Math.floor(encoded.length * 3 / 4));
                for (let offset = 0; offset < encoded.length; offset += decodeStep) {
                    if (offset > 0) await sleep(0);
                    if (!current()) return;
                    output.set(base64urlnopad.decode(encoded.slice(offset, offset + decodeStep)), offset * 3 / 4);
                }
            } catch { reply(outputError); return; }
            if (!isPetPetGif(output, options)) { reply(outputError); return; }
            if (!current()) return;
            const result = await save({ filename: "petpet.gif", data: output });
            if (!current() || result === "cancelled") return;
            if (result === "saved") reply("GIF PetPet enregistré.");
            else if (result === "exists") reply("Ce fichier existe déjà. Choisis un autre nom.");
            else reply("Impossible d’enregistrer le GIF avec le sélecteur Sunbird.");
        } catch {
            if (current()) reply("Impossible de joindre le compagnon PetPet local.");
        } finally {
            if (owned) {
                input?.fill(0);
                output?.fill(0);
            }
            busy = false;
        }
    }

    if (typeof commands?.register === "function") commands.register({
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
            if (!active || !account || !accountIsCurrent(account)) return;
            let channel: string | null | undefined;
            try {
                const place = currentPlace();
                if (place.currentUserId !== account || !isSnowflake(place.channelId)) return;
                channel = place.channelId;
            } catch { return; }
            const started = generation;
            const current = () => {
                if (!enabled() || generation !== started) return false;
                try {
                    const place = currentPlace();
                    return place.currentUserId === account && place.channelId === channel;
                } catch { return false; }
            };
            const reply = (message: string) => { try { context.reply(message); } catch { } };
            if (!settings.petPetEnabled) { reply("Active PetPet dans les réglages Midnightcord."); return; }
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
            await animate(code, options, current, reply, async () => input);
        }
    });

    return {
        title: "PetPet", description: "Anime une image locale et enregistre le GIF via le sélecteur Windows.",
        ...(native && { buttons: [{ label: native.label, onPress: native.openFile }] })
    };
}
