/*
 * Midnightcord port of the CommandPalette calculator.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import * as evaluatorModule from "../../src/plugins/commandPalette/commands/calculator/evaluator.ts";

const evaluatorCommonJs: Pick<typeof evaluatorModule, "evaluateExpression"> | undefined = Reflect.get(evaluatorModule, "default");
const { evaluateExpression } = evaluatorCommonJs ?? evaluatorModule;

const maxExpressionLength = 256;
const groupedNumber = /^[1-9]\d{0,2}(?:,\d{3})+(?:\.\d+)?$/;
const invalidExpression = "Entre un calcul valide et utilise un point pour les décimales.";

interface Host {
    settings: {
        define(schema: { commandPaletteCalculatorEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; }; }):
        { readonly commandPaletteCalculatorEnabled: boolean; };
    };
    commands?: {
        register(command: {
            name: string;
            description: string;
            options: ({ name: string; description: string; } & (
                { type: "text"; required: boolean; minLength: number; maxLength: number; } | { type: "boolean"; }
            ))[];
            execute(args: string, context: { options?: Record<string, unknown>; reply(text: string): string; }): void;
        }): () => void;
    };
    ui: { copy(text: string): void; };
    onUnload?(cleanup: () => void): void;
}

function isUnambiguousExpression(input: unknown): input is string {
    if (typeof input !== "string" || !input || input.length > maxExpressionLength) return false;
    // The original parser treats commas as separators for groups of thousands.
    // A malformed group must not silently turn a decimal into a different number.
    for (const [number] of input.matchAll(/\d[\d,]*(?:\.\d+)?/g)) {
        if (number.includes(",") && !groupedNumber.test(number)) return false;
    }
    // The legacy evaluator's dictionary objects have Object.prototype in their
    // lookup chain. Inherited identifiers are outside the calculator grammar.
    return !input.match(/[a-z]+/gi)?.some(word => Object.hasOwn(Object.prototype, word.toLowerCase()));
}

export function registerCommandPaletteCalculator(host: Host, defaults: { enabled?: boolean; } = {}) {
    const commands = host.commands;
    if (typeof commands?.register !== "function" || typeof host.ui.copy !== "function" || typeof host.onUnload !== "function") return;
    const register = commands.register.bind(commands);
    let active = true;
    let unregister: (() => void) | undefined;

    function removeCommand() {
        const remove = unregister;
        unregister = undefined;
        remove?.();
    }

    const settings = host.settings.define({
        commandPaletteCalculatorEnabled: {
            type: "switch", title: "Activer la calculatrice locale", default: defaults.enabled === true, onChange: refresh
        }
    });

    function refresh() {
        if (!active || settings.commandPaletteCalculatorEnabled !== true) {
            removeCommand();
            return;
        }
        unregister ??= register({
            name: "midnightcord-calcul",
            description: "Évaluer une expression mathématique localement",
            options: [
                {
                    name: "expression", type: "text", required: true, minLength: 1, maxLength: maxExpressionLength,
                    description: "Exemple sqrt(81) + 2. Utilise un point pour les décimales."
                },
                { name: "copier", type: "boolean", description: "Copier le résultat dans le presse-papiers" }
            ],
            execute(_args, context) {
                if (!active || settings.commandPaletteCalculatorEnabled !== true) return;
                const expression = context.options?.expression;
                const result = isUnambiguousExpression(expression) ? evaluateExpression(expression) : null;
                if (!result) {
                    context.reply(invalidExpression);
                    return;
                }
                if (context.options?.copier === true) {
                    try {
                        host.ui.copy(result.plain);
                    } catch {
                        context.reply(`Résultat ${result.plain}. La copie a échoué.`);
                        return;
                    }
                    context.reply(`Résultat ${result.plain} copié.`);
                    return;
                }
                context.reply(`Résultat ${result.plain}`);
            }
        });
    }

    host.onUnload(() => {
        active = false;
        removeCommand();
    });

    return {
        title: "Calculatrice locale",
        description: "La commande /midnightcord-calcul réutilise la calculatrice de la palette et affiche le résultat sur cet appareil.",
        refresh
    };
}
