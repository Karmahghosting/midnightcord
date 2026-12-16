/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { resolveSunbirdCommandAccount } from "./command-account.mts";
import { createGifRoulette } from "./gif-roulette.mts";
import type { SunbirdGifReadHost } from "./gif-teams-native-favorites.mts";
import { type CountdownCommand, registerLocalCountdown } from "./local-countdown.mts";
import type { MessageLogStores } from "./message-log-cache-scope.mts";
import { createNativeMoreCommands, type MoreCommandsNativeUi } from "./more-commands-native.mts";
import { isSnowflake } from "./portable-settings.mjs";

type Options = Record<string, unknown>;
type CommandOption = {
    name: string;
    description: string;
    required?: boolean;
} & (
    { type: "integer"; minValue: number; maxValue: number; }
    | { type: "text"; maxLength: number; choices?: { name: string; value: string; }[]; }
    | { type: "boolean"; }
);
interface Subcommand {
    name: string;
    description: string;
    options?: CommandOption[];
}
export type ToolResult = { text: string; draft?: true; };
export type LocalTool = Subcommand & { title: string; run(options: Options): string | ToolResult; };
interface ToolsContext {
    subcommand?: string[];
    options?: Options;
    reply(text: string): string;
}
interface Host {
    platform?: string;
    discord?: SunbirdGifReadHost;
    stores?: MessageLogStores;
    settings: {
        define(schema: {
            moreCommandsEnabled: { type: "switch"; title: string; default: boolean; onChange(value: boolean): void; };
            moreCommandsOpen?: { type: "button"; title: string; onPress(): void; };
        }): { readonly moreCommandsEnabled: boolean; };
    };
    ui?: MoreCommandsNativeUi;
    commands?: {
        register(command: CountdownCommand | {
            name: string;
            description: string;
            subcommands: Subcommand[];
            execute(args: string, context: ToolsContext): void;
        }): void;
    };
    sleep?(milliseconds: number): Promise<void>;
    onAccountSwitch?(handler: (userId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const maxInput = 1_000;
const maxOutput = 2_000;
const maxFaces = 1_000_000;
const randomBound = 1_000_000_000;
const answers = ["Oui.", "Non.", "Peut-être.", "Redemande plus tard.", "Certainement pas.", "C’est certain."];
const normalization = ["NFC", "NFD", "NFKC", "NFKD"] as const;
const caseModes = [
    { name: "Minuscules", value: "toLowerCase" },
    { name: "Majuscules", value: "toUpperCase" },
    { name: "Minuscules locales", value: "toLocaleLowerCase" },
    { name: "Majuscules locales", value: "toLocaleUpperCase" },
    { name: "Casse inchangée", value: "same" }
];
const morseCodes = [
    ".-", "-...", "-.-.", "-..", ".", "..-.", "--.", "....", "..", ".---", "-.-", ".-..", "--",
    "-.", "---", ".--.", "--.-", ".-.", "...", "-", "..-", "...-", ".--", "-..-", "-.--", "--..",
    "-----", ".----", "..---", "...--", "....-", ".....", "-....", "--...", "---..", "----.", "/"
];
const morseAlphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 ";
const morseChars = new Map(Array.from(morseAlphabet, (letter, index) => [letter, morseCodes[index]]));
const morseText = new Map(morseCodes.map((code, index) => [code, morseAlphabet[index]]));

function textOption(name: string, description: string): CommandOption {
    return { name, description, required: true, type: "text", maxLength: maxInput };
}

function text(value: unknown) {
    return typeof value === "string" && value.length <= maxInput && value.trim() ? value : undefined;
}

function inRange(value: unknown, min: number, max: number): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

function formatTime(date: Date) {
    if (!Number.isFinite(date.getTime())) return "L’heure locale est indisponible.";
    const pad = (part: number) => String(part).padStart(2, "0");
    const calendar = `${pad(date.getDate())}/${pad(date.getMonth() + 1)}/${date.getFullYear()}`;
    const clock = [date.getHours(), date.getMinutes(), date.getSeconds()].map(pad).join(":");
    return `Heure locale du ${calendar} à ${clock}`;
}

function transformText(options: Options): string | ToolResult {
    let value = text(options.text);
    if (!value) return "Entre un texte à transformer.";
    switch (options.mode) {
        case "toLowerCase": value = value.toLowerCase(); break;
        case "toUpperCase": value = value.toUpperCase(); break;
        case "toLocaleLowerCase": value = value.toLocaleLowerCase(); break;
        case "toLocaleUpperCase": value = value.toLocaleUpperCase(); break;
        case "same": break;
        default: return "Sélectionne une transformation.";
    }

    if (options.normalize !== undefined) {
        const form = normalization.find(valid => valid === options.normalize);
        if (!form) return "Sélectionne une normalisation Unicode valide.";
        value = value.normalize(form);
    }
    if (options.reverse === true) value = Array.from(value).reverse().join("");
    const repeat = options.repeat ?? 1;
    if (!inRange(repeat, 1, 100)) return "Entre un nombre de répétitions compris entre 1 et 100.";
    if (value.length * repeat > maxOutput) return "Le résultat dépasse 2 000 caractères.";
    return { text: value.repeat(repeat), draft: true };
}

function convertMorse(input: unknown): string | ToolResult {
    const value = text(input)?.trim().replace(/\s+/gu, " ");
    if (!value) return "Entre du texte ou du code morse.";

    if (/^[.\-/ ]+$/.test(value)) {
        const letters = value.split(" ").map(code => morseText.get(code));
        if (letters.some(letter => letter === undefined)) return "Le code morse contient un symbole inconnu.";
        const decoded = letters.join("").trim().toLowerCase();
        return decoded ? { text: decoded[0].toUpperCase() + decoded.slice(1), draft: true } : "Le code morse est vide.";
    }

    const normalized = value.normalize("NFD").replace(/\p{M}/gu, "").toUpperCase();
    const codes = [...normalized].map(letter => morseChars.get(letter));
    if (codes.some(code => code === undefined)) return "Utilise des lettres et des chiffres pour le texte à convertir en morse.";
    return { text: codes.join(" "), draft: true };
}

function runTool(tool: LocalTool, options: Options): ToolResult {
    const output = tool.run(options);
    const result = typeof output === "string" ? { text: output } : output;
    return result.text.length <= maxOutput ? result : { text: "Le résultat dépasse 2 000 caractères." };
}

export function registerMoreCommands(host: Host, defaults: { enabled?: boolean; } = {}, {
    random = Math.random,
    now = () => new Date()
} = {}) {
    const { commands, ui } = host;
    const register = typeof commands?.register === "function" ? commands.register.bind(commands) : undefined;
    const scoped = typeof ui?.currentPlace === "function" && typeof host.onUnload === "function" && typeof host.onAccountSwitch === "function";
    let countdown: ReturnType<typeof registerLocalCountdown>;
    let active = true;
    let expectedAccount: string | null | undefined;
    const enabled = (): boolean => active && settings.moreCommandsEnabled;
    const gifRoulette = scoped ? createGifRoulette(host, random) : undefined;
    const native = scoped && ui ? createNativeMoreCommands(ui, {
        active: () => active, enabled,
        foreground() {
            const account = resolveSunbirdCommandAccount(ui, {});
            if (account && (expectedAccount === undefined || account === expectedAccount)) return account;
        },
        tools: () => tools,
        run: runTool,
        gifRoulette,
        countdown: () => countdown
    }) : undefined;
    if (!register && !native) return;
    const settings = host.settings.define({
        moreCommandsEnabled: {
            type: "switch", title: "Activer les outils locaux de MoreCommands", default: defaults.enabled === true,
            onChange(value) {
                if (!value) {
                    countdown?.cancel();
                    native?.invalidate();
                }
            }
        },
        ...(native && { moreCommandsOpen: { type: "button", title: native.label, onPress: native.launch } })
    });
    countdown = registerLocalCountdown(host, enabled, !!native);
    host.onAccountSwitch?.(account => {
        expectedAccount = isSnowflake(account) ? account : null;
        native?.invalidate();
    });
    host.onUnload?.(() => {
        active = false;
        native?.invalidate();
    });

    function pick<T>(values: readonly T[]) {
        return values[Math.floor(random() * values.length)];
    }

    const tools: LocalTool[] = [
        {
            name: "choose", title: "Choisir au hasard", description: "Tirer une option au hasard",
            options: [textOption("choices", "Choix séparés par des virgules")],
            run(options) {
                const choices = text(options.choices)?.split(",").map(choice => choice.trim()).filter(Boolean) ?? [];
                return choices.length > 0 && choices.length <= 50
                    ? `Je choisis ${pick(choices)}.`
                    : "Entre jusqu’à 50 choix séparés par des virgules.";
            }
        },
        {
            name: "rolldice", title: "Lancer un dé", description: "Lancer un dé",
            options: [{ name: "sides", description: "Nombre de faces, 6 par défaut", type: "integer", minValue: 1, maxValue: maxFaces }],
            run(options) {
                const sides = options.sides ?? 6;
                if (!inRange(sides, 1, maxFaces)) return "Entre un nombre entier de faces compris entre 1 et 1 000 000.";
                return `Le dé est tombé sur ${Math.floor(random() * sides) + 1}.`;
            }
        },
        {
            name: "flipcoin", title: "Pile ou face", description: "Jouer à pile ou face",
            run: () => random() < 0.5 ? "Face." : "Pile."
        },
        {
            name: "ask", title: "Question au hasard", description: "Tirer une réponse au hasard à une question",
            options: [textOption("question", "Question à poser")],
            run(options) {
                const question = text(options.question);
                return question ? `${question.trim()} — ${pick(answers)}` : "Entre une question.";
            }
        },
        {
            name: "gettime", title: "Heure locale", description: "Afficher l’heure locale",
            run: () => formatTime(now())
        },
        {
            name: "randomnumber", title: "Tirer un nombre", description: "Tirer un nombre entier dans un intervalle inclusif",
            options: [
                { name: "min", description: "Minimum", type: "integer", required: true, minValue: -randomBound, maxValue: randomBound },
                { name: "max", description: "Maximum", type: "integer", required: true, minValue: -randomBound, maxValue: randomBound }
            ],
            run(options) {
                const { min, max } = options;
                if (!inRange(min, -randomBound, randomBound) || !inRange(max, min, randomBound)) return "Entre deux entiers avec un minimum inférieur ou égal au maximum.";
                return `Nombre tiré entre ${min} et ${max} · ${Math.floor(random() * (max - min + 1)) + min}`;
            }
        },
        {
            name: "wordcount", title: "Compter les mots", description: "Compter les mots d’un texte",
            options: [textOption("text", "Texte à compter")],
            run(options) {
                const input = text(options.text);
                if (!input) return "Entre un texte à compter.";
                const count = input.trim().split(/\s+/u).length;
                return `${count} ${count === 1 ? "mot" : "mots"}.`;
            }
        },
        {
            name: "transform", title: "Transformer du texte", description: "Changer la casse ou transformer du texte",
            options: [
                { name: "mode", description: "Transformation de la casse", type: "text", required: true, maxLength: 32, choices: caseModes },
                textOption("text", "Texte à transformer"),
                { name: "repeat", description: "Nombre de répétitions", type: "integer", minValue: 1, maxValue: 100 },
                { name: "reverse", description: "Inverser le texte", type: "boolean" },
                {
                    name: "normalize", description: "Normalisation Unicode", type: "text", maxLength: 4,
                    choices: normalization.map(form => ({ name: form, value: form }))
                }
            ],
            run: transformText
        },
        {
            name: "morse", title: "Convertir le morse", description: "Convertir du texte en morse ou décoder du morse",
            options: [textOption("text", "Texte ou code morse")],
            run: options => convertMorse(options.text)
        },
        {
            name: "mock", title: "Alterner la casse", description: "Alterner majuscules et minuscules",
            options: [textOption("text", "Texte à convertir")],
            run(options) {
                const input = text(options.text);
                if (!input) return "Entre un texte à convertir.";
                return { text: Array.from(input, (letter, index) => index % 2 ? letter.toUpperCase() : letter.toLowerCase()).join(""), draft: true };
            }
        },
        {
            name: "echo", title: "Écho local", description: "Afficher un texte uniquement pour toi",
            options: [textOption("message", "Texte à afficher")],
            run: options => text(options.message) ?? "Entre un texte à afficher."
        }
    ];

    register?.({
        name: "midnightcord-outils",
        description: "Commandes locales Midnightcord",
        subcommands: tools.map(({ name, description, options }) => ({ name, description, options })),
        execute(_args: string, context: ToolsContext) {
            if (!active) return;
            if (!settings.moreCommandsEnabled) {
                context.reply("Active MoreCommands dans les réglages Midnightcord pour utiliser ces commandes.");
                return;
            }
            const subcommand = context.subcommand;
            const command = subcommand?.length === 1 ? tools.find(entry => entry.name === subcommand[0]) : undefined;
            if (!command) return;
            context.reply(runTool(command, context.options ?? {}).text);
        }
    });

    return {
        title: "MoreCommands",
        description: countdown
            ? "Tirages au sort, transformations de texte, heure locale et compte à rebours."
            : "Tirages au sort, transformations de texte et heure locale.",
        ...(native && { buttons: [{ label: native.label, onPress: native.launch }] })
    };
}
