/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

type Options = Record<string, unknown>;
interface CommandContext {
    currentUserId: string | null;
    subcommand?: string[];
    options?: Options;
    reply(text: string): string;
}
type CommandOption = { name: string; description: string; required?: boolean; } & (
    { type: "text"; maxLength: number; } | { type: "boolean"; }
);
interface Host {
    settings: {
        define(schema: { customCommandsEnabled: { type: "switch"; title: string; default: boolean; }; }): { readonly customCommandsEnabled: boolean; };
    };
    commands?: {
        register(command: {
            name: string;
            description: string;
            subcommands: { name: string; description: string; options?: CommandOption[]; }[];
            execute(args: string, context: CommandContext): void;
        }): void;
    };
    storage?: { get(key: string): unknown; set(key: string, value: unknown): void; };
    ui?: { copy?(text: string): void; };
    onAccountSwitch?(listener: (userId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

interface Tag { name: string; body: string; }
interface Placeholder { name: string; start: number; end: number; defaultValue?: string; }

const storagePrefix = "midnightcord.tags.v1:";
const maxTags = 32;
const maxName = 32;
const maxBody = 1_600;
const maxParameter = 256;
const maxValues = 1_600;
const maxPlaceholderOccurrences = 24;
const maxDistinctPlaceholders = 12;
const maxPreview = 2_000;
const tagNamePattern = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const parameterPattern = /^[a-z][a-z0-9_-]{0,31}$/;

function isAccountId(value: unknown): value is string {
    return typeof value === "string" && /^[1-9]\d{16,19}$/.test(value)
        && (value.length < 20 || value <= "18446744073709551615");
}

function cleanName(value: unknown) {
    if (typeof value !== "string" || value.length > maxName) return;
    const name = value.trim().toLowerCase();
    return tagNamePattern.test(name) ? name : undefined;
}

function parseTemplate(body: unknown) {
    if (typeof body !== "string" || body.length > maxBody || !body.trim() || body.includes("\0")) return;
    const placeholders: Placeholder[] = [];
    const names = new Set<string>();
    let end = 0;
    for (const match of body.matchAll(/{{([^{}\r\n]*)}}/g)) {
        if (placeholders.length >= maxPlaceholderOccurrences || body.slice(end, match.index).includes("{{")) return;
        const [expression, raw] = match;
        const name = raw.split("=", 1)[0].trim().toLowerCase();
        if (!parameterPattern.test(name)) return;
        const equals = raw.indexOf("=");
        const defaultValue = equals === -1 ? undefined : raw.slice(equals + 1).trim();
        if (defaultValue !== undefined && defaultValue.length > maxParameter) return;
        end = match.index + expression.length;
        placeholders.push({ name, start: match.index, end, defaultValue });
        names.add(name);
    }

    return names.size <= maxDistinctPlaceholders && !body.slice(end).includes("{{") ? placeholders : undefined;
}

function readTags(value: unknown): Tag[] {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > maxTags) throw new Error();
    const tags: Tag[] = [];
    for (const row of value) {
        if (row === null || typeof row !== "object") throw new Error();
        const { name, body } = row as Partial<Tag>;
        if (typeof name !== "string" || cleanName(name) !== name || typeof body !== "string"
            || !parseTemplate(body) || tags.some(tag => tag.name === name)) throw new Error();
        tags.push({ name, body });
    }
    return tags;
}

function parseValues(raw: unknown) {
    const values = new Map<string, string>();
    if (raw === undefined) return values;
    if (typeof raw !== "string" || raw.length > maxValues || raw.includes("\0")) return;
    for (const field of raw.split(/[;\r\n]+/).map(piece => piece.trim()).filter(Boolean)) {
        const equals = field.indexOf("=");
        if (equals === -1 || values.size >= maxDistinctPlaceholders) return;
        const name = field.slice(0, equals).trim().toLowerCase();
        const value = field.slice(equals + 1).trim();
        if (!parameterPattern.test(name) || values.has(name) || value.length > maxParameter) return;
        values.set(name, value);
    }
    return values;
}

function previewTag(tag: Tag, rawValues: unknown): { preview: string; } | { error: string; } {
    const placeholders = parseTemplate(tag.body);
    const values = parseValues(rawValues);
    if (!placeholders || !values) return { error: "Indique les valeurs au format nom=valeur, séparées par un point-virgule." };
    const names = new Set(placeholders.map(placeholder => placeholder.name));
    for (const name of values.keys()) {
        if (!names.has(name)) return { error: `Paramètre inconnu \`${name}\`.` };
    }
    const missing = new Set(placeholders
        .filter(placeholder => placeholder.defaultValue === undefined && !values.has(placeholder.name))
        .map(placeholder => placeholder.name));
    if (missing.size) return { error: `Renseigne ${[...missing].map(name => `\`${name}\``).join(", ")} avant l’aperçu.` };

    let output = "";
    let offset = 0;
    for (const placeholder of placeholders) {
        output += tag.body.slice(offset, placeholder.start) + (values.get(placeholder.name) ?? placeholder.defaultValue ?? "");
        offset = placeholder.end;
    }
    const preview = (output + tag.body.slice(offset)).replaceAll("\\n", "\n");
    if (preview.length > maxPreview) return { error: "L’aperçu dépasse 2 000 caractères." };
    return preview.trim() ? { preview } : { error: "L’aperçu du modèle est vide." };
}

export function registerCustomCommands(host: Host, preferences: { enabled?: boolean; } = {}) {
    const { storage, commands } = host;
    if (typeof storage?.get !== "function" || typeof storage.set !== "function" || typeof commands?.register !== "function") return;
    const tagStore = storage;
    const settings = host.settings.define({
        customCommandsEnabled: {
            type: "switch", title: "Activer les modèles locaux de CustomCommands", default: preferences.enabled === true
        }
    });

    let active = true;
    let currentAccount: string | null | undefined;
    host.onAccountSwitch?.(id => { currentAccount = isAccountId(id) ? id : null; });
    host.onUnload?.(() => { active = false; });

    const supportsCopy = typeof host.ui?.copy === "function";
    const nameOption: CommandOption = { name: "name", description: "Nom du modèle", type: "text", required: true, maxLength: maxName };
    const copyOption: CommandOption = { name: "copy", description: "Copier le résultat dans le presse-papiers", type: "boolean" };

    commands.register({
        name: "midnightcord-tags",
        description: "Créer et utiliser des modèles de texte locaux",
        subcommands: [
            {
                name: "create", description: "Créer un modèle",
                options: [nameOption, {
                    name: "body", description: "Texte avec {{nom}} ou {{nom=valeur par défaut}}",
                    type: "text", required: true, maxLength: maxBody
                }]
            },
            { name: "list", description: "Lister les modèles du compte" },
            { name: "delete", description: "Supprimer un modèle", options: [nameOption] },
            {
                name: "preview", description: "Prévisualiser un modèle",
                options: [nameOption, ...(supportsCopy ? [copyOption] : []), {
                    name: "values", description: "Valeurs séparées par un point-virgule",
                    type: "text", maxLength: maxValues
                }]
            }
        ],
        execute(_args, context) {
            if (!active) return;
            if (!settings.customCommandsEnabled) {
                context.reply("Active CustomCommands dans les réglages Midnightcord pour utiliser les modèles.");
                return;
            }
            const { currentUserId, subcommand, options } = context;
            const action = subcommand?.length === 1 ? subcommand[0] : undefined;
            if (action !== "create" && action !== "list" && action !== "delete" && action !== "preview") return;
            if (!isAccountId(currentUserId) || (currentAccount !== undefined && currentUserId !== currentAccount)) {
                context.reply("Le compte Discord actif n’a pas pu être identifié.");
                return;
            }
            const key = storagePrefix + currentUserId;
            let reply: string;
            try {
                const tags = readTags(tagStore.get(key));
                reply = run(action, key, tags, options ?? {});
            } catch {
                reply = "Impossible d’accéder aux modèles locaux de ce compte.";
            }
            context.reply(reply);
        }
    });

    function run(action: "create" | "list" | "delete" | "preview", key: string, tags: Tag[], options: Options) {
        if (action === "list") {
            return tags.length ? tags.map(tag => `\`${tag.name}\``).sort().join("\n") : "Aucun modèle sur ce compte.";
        }

        const name = cleanName(options.name);
        if (!name) return "Utilise un nom de 1 à 32 lettres, chiffres, tirets ou underscores.";
        const existing = tags.find(tag => tag.name === name);
        if (action === "create") {
            if (existing) return `Le modèle \`${name}\` existe déjà.`;
            if (tags.length >= maxTags) return "Ce compte a atteint la limite de 32 modèles.";
            const { body } = options;
            if (typeof body !== "string" || !parseTemplate(body)) return "Entre un texte valide avec des variables comme {{nom}} ou {{nom=valeur}}.";
            tagStore.set(key, [...tags, { name, body }]);
            return `Modèle \`${name}\` créé.`;
        }

        if (!existing) return `Le modèle \`${name}\` est introuvable.`;
        if (action === "delete") {
            tagStore.set(key, tags.filter(tag => tag !== existing));
            return `Modèle \`${name}\` supprimé.`;
        }

        const result = previewTag(existing, options.values);
        if ("error" in result) return result.error;
        if (options.copy !== true) return result.preview;
        if (!supportsCopy) return "La copie dans le presse-papiers est indisponible.";
        try {
            host.ui?.copy?.(result.preview);
            return "Aperçu copié.";
        } catch {
            return "Impossible de copier l’aperçu.";
        }
    }

    return { title: "CustomCommands", description: "Crée et prévisualise des modèles propres à ton compte avec /midnightcord-tags." };
}
