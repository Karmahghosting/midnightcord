/*
 * Midnightcord port of the CommandPalette calculator.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import * as evaluatorModule from "../../src/plugins/commandPalette/commands/calculator/evaluator.ts";

import { resolveSunbirdCommandAccount } from "./command-account.mts";

const evaluatorCommonJs: Pick<typeof evaluatorModule, "evaluateExpression"> | undefined = Reflect.get(evaluatorModule, "default");
const { evaluateExpression } = evaluatorCommonJs ?? evaluatorModule;

const maxExpressionLength = 256;
const groupedNumber = /^[1-9]\d{0,2}(?:,\d{3})+(?:\.\d+)?$/;
const invalidExpression = "Entre un calcul valide et utilise un point pour les décimales.";
const title = "Calculatrice locale";
const openLabel = "Ouvrir la calculatrice";

type Button = { label: string; onPress(): void; };
type Section =
    | { type: "text"; text: string; }
    | { type: "input"; label: string; initial: string; maxLength: number; onSubmit(text: string): void; }
    | { type: "buttons"; buttons: Button[]; };
type Page = { revoke(): void; };

interface Host {
    settings: {
        define(schema: {
            commandPaletteCalculatorEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
            commandPaletteCalculatorOpen?: { type: "button"; title: string; onPress(): void; };
        }): { readonly commandPaletteCalculatorEnabled: boolean; };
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
    ui: {
        copy(text: string): void;
        currentPlace?(): { currentUserId?: string | null; channelId?: string | null; };
        supportsRevocablePageInput?: true;
        openRevocablePage?(options: { title: string; sections: Section[]; }): Page;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (accountId: string) => void): void;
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

function calculate(expression: unknown) {
    return isUnambiguousExpression(expression) ? evaluateExpression(expression) : null;
}

export function registerCommandPaletteCalculator(host: Host, defaults: { enabled?: boolean; } = {}, onChange?: () => void) {
    const { commands, ui } = host;
    if (typeof ui.copy !== "function" || typeof host.onUnload !== "function") return;
    const register = typeof commands?.register === "function" ? commands.register.bind(commands) : undefined;
    const open = ui.supportsRevocablePageInput === true && typeof ui.currentPlace === "function"
        && typeof ui.openRevocablePage === "function" && typeof host.onAccountSwitch === "function"
        ? ui.openRevocablePage.bind(ui) : undefined;
    if (!register && !open) return;
    let active = true;
    let unregister: (() => void) | undefined;
    let expectedAccount: string | undefined;
    let view: { page?: Page; } | undefined;

    function removeCommand() {
        const remove = unregister;
        unregister = undefined;
        remove?.();
    }

    const settings = host.settings.define({
        commandPaletteCalculatorEnabled: {
            type: "switch", title: "Activer la calculatrice locale", default: defaults.enabled === true, onChange: refresh
        },
        ...(open && { commandPaletteCalculatorOpen: { type: "button", title: openLabel, onPress: openCalculator } })
    });

    function enabled() {
        return active && settings.commandPaletteCalculatorEnabled === true;
    }

    function foreground() {
        if (!enabled()) return;
        const account = resolveSunbirdCommandAccount(ui, {});
        if (account && (!expectedAccount || expectedAccount === account)) return account;
    }

    function closeView() {
        const previous = view;
        view = undefined;
        try { previous?.page?.revoke(); } catch { }
    }

    function notice(text: string) {
        try { ui.toast?.(text); } catch { }
    }

    function openCalculator() {
        if (!active) return;
        if (!enabled()) return notice("Active la calculatrice dans les réglages Midnightcord.");
        const account = foreground();
        if (!account) return notice("Compte Discord actif indisponible.");
        showCalculator(account, "");
    }

    function showCalculator(account: string, expression: string, result?: string, error?: string) {
        closeView();
        if (!open || foreground() !== account) return;
        const ticket: NonNullable<typeof view> = {};
        view = ticket;
        function current() {
            if (view !== ticket) return false;
            if (foreground() === account) return true;
            closeView();
            return false;
        }
        const sections: Section[] = [
            {
                type: "input", label: "Saisir une expression", initial: expression, maxLength: maxExpressionLength,
                onSubmit(input) {
                    if (!current()) return;
                    if (typeof input !== "string" || input.length > maxExpressionLength || /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(input)) {
                        showCalculator(account, "", undefined, invalidExpression);
                        return;
                    }
                    const calculated = calculate(input);
                    showCalculator(account, input, calculated?.plain, calculated ? undefined : invalidExpression);
                }
            },
            { type: "text", text: result !== undefined ? `Résultat ${result}` : error ?? "Exemple sqrt(81) + 2. Utilise un point pour les décimales." }
        ];
        if (result !== undefined) sections.push({
            type: "buttons", buttons: [{ label: "Copier le résultat", onPress() {
                if (!current()) return;
                try {
                    ui.copy(result);
                    notice("Résultat copié.");
                } catch { notice("Impossible de copier le résultat."); }
            } }]
        });
        try {
            const page = open({ title, sections });
            if (current()) ticket.page = page;
            else page.revoke();
        } catch {
            if (current()) {
                closeView();
                notice("Impossible d’ouvrir la calculatrice.");
            }
        }
    }

    function refresh() {
        onChange?.();
        if (!enabled()) {
            closeView();
            removeCommand();
            return;
        }
        unregister ??= register?.({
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
                if (!enabled()) return;
                const result = calculate(context.options?.expression);
                if (!result) {
                    context.reply(invalidExpression);
                    return;
                }
                if (context.options?.copier === true) {
                    try {
                        ui.copy(result.plain);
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

    if (open) host.onAccountSwitch?.(account => {
        expectedAccount = account;
        closeView();
    });
    host.onUnload(() => {
        active = false;
        closeView();
        removeCommand();
    });

    return {
        title,
        description: "Évalue des expressions mathématiques sur cet appareil.",
        isEnabled: enabled,
        get buttons(): Button[] | undefined {
            if (open) return enabled() ? [{ label: openLabel, onPress: openCalculator }] : [];
        },
        refresh
    };
}
