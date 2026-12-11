/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { maxVencordExportBytes } from "./cloud-file-quickcss.mts";
import { decodeSunbirdCloudText } from "./cloud-crypto.mts";
import { resolveSunbirdCommandAccount } from "./command-account.mts";
import { isSnowflake } from "./portable-settings.mjs";

type Options = Record<string, unknown>;
interface CommandContext {
    currentUserId: string | null;
    channelId?: string | null;
    subcommand?: string[];
    options?: Options;
    reply(text: string): string;
}
type CommandOption = { name: string; description: string; required?: boolean; } & (
    { type: "text"; maxLength: number; } | { type: "boolean"; } | { type: "attachment"; }
);
interface Host {
    settings: {
        define(schema: { customCommandsEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; }; }):
            { readonly customCommandsEnabled: boolean; };
    };
    commands?: {
        register(command: {
            name: string;
            description: string;
            options?: CommandOption[];
            subcommands?: { name: string; description: string; options?: CommandOption[]; }[];
            execute(args: string, context: CommandContext): string | void | Promise<void>;
        }): void | (() => void);
        list?(): ReadonlyArray<{ name: string; }>;
    };
    storage?: { get(key: string): unknown; set(key: string, value: unknown): void; };
    ui?: {
        copy?(text: string): void;
        currentPlace?(): { currentUserId?: string | null; channelId?: string | null; };
        showSheet?(sheet: { title: string; text: string; options: string[]; }): Promise<number>;
    };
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
const aliasPrefix = "mc-tag-";
const tagNamePattern = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const parameterPattern = /^[a-z][a-z0-9_-]{0,31}$/;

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

function record(value: unknown): Record<string, unknown> | undefined {
    if (value !== null && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function readClassicTags(file: unknown) {
    const data = record(file)?.data;
    if (!(data instanceof Uint8Array) || !data.byteLength || data.byteLength > maxVencordExportBytes) throw new Error();
    const value = record(JSON.parse(decodeSunbirdCloudText(data)));
    const settings = value && Object.hasOwn(value, "settings") ? record(value.settings) : value;
    const plugins = record(settings?.plugins);
    const list = record(record(plugins?.CustomCommands)?.tagsList ?? record(plugins?.MessageTags)?.tagsList);
    if (!list) throw new Error();
    const entries = Object.entries(list);
    if (entries.length > maxTags) throw new Error();
    const tags = entries.map(([key, item]) => {
        const tag = record(item);
        if (!tag || key !== tag.name) throw new Error();
        return { name: cleanName(tag.name), body: tag.message };
    });
    return readTags(tags);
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

function renderTag(
    tag: Tag, placeholders: readonly Placeholder[], values: ReadonlyMap<string, string>
): { preview: string; } | { error: string; } {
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

function previewTag(tag: Tag, rawValues: unknown) {
    const placeholders = parseTemplate(tag.body);
    const values = parseValues(rawValues);
    if (!placeholders || !values) return { error: "Indique les valeurs au format nom=valeur, séparées par un point-virgule." };
    return renderTag(tag, placeholders, values);
}

const localOption: CommandOption = {
    name: "ephemeral", description: "Afficher le résultat seulement pour toi", type: "boolean"
};

export function registerCustomCommands(host: Host, preferences: { enabled?: boolean; } = {}) {
    const { storage, commands } = host;
    if (typeof storage?.get !== "function" || typeof storage.set !== "function" || typeof commands?.register !== "function") return;
    const tagStore = storage;
    const commandHost = commands;
    const ui = host.ui ?? {};
    const scoped = typeof ui.currentPlace === "function" && typeof host.onAccountSwitch === "function"
        && typeof host.onUnload === "function";
    const listCommands = scoped ? commands.list?.bind(commands) : undefined;
    const showSheet = scoped ? ui.showSheet?.bind(ui) : undefined;
    const aliases = new Map<string, { account: string; body: string; remove(): void; }>();
    let pendingImport: object | undefined;
    let active = true;
    let currentAccount: string | null | undefined;
    const settings = host.settings.define({
        customCommandsEnabled: {
            type: "switch", title: "Activer les modèles locaux de CustomCommands", default: preferences.enabled === true,
            onChange() { pendingImport = undefined; refresh(); }
        }
    });

    host.onAccountSwitch?.(id => {
        currentAccount = isSnowflake(id) ? id : null;
        pendingImport = undefined;
        refresh();
    });
    host.onUnload?.(() => {
        active = false;
        pendingImport = undefined;
        refresh();
    });

    function accountFor(context: Pick<CommandContext, "currentUserId" | "channelId">) {
        const id = resolveSunbirdCommandAccount(ui, context);
        if (id && (currentAccount === undefined || id === currentAccount)) return id;
    }

    function refresh() {
        if (!listCommands) return;
        const account = active && settings.customCommandsEnabled ? accountFor({ currentUserId: null }) : undefined;
        let tags: Tag[] = [];
        if (account) {
            try { tags = readTags(tagStore.get(storagePrefix + account)); } catch {}
        }
        const desired = new Map(tags.filter(tag => aliasPrefix.length + tag.name.length <= maxName)
            .map(tag => [aliasPrefix + tag.name, tag]));
        for (const [name, alias] of aliases) {
            if (alias.account === account && alias.body === desired.get(name)?.body) continue;
            aliases.delete(name);
            try { alias.remove(); } catch {}
        }
        if (!account || !desired.size) return;
        let reserved: Set<string>;
        try { reserved = new Set(listCommands().map(command => command.name)); } catch { return; }
        for (const [name, tag] of desired) {
            if (reserved.has(name) || aliases.has(name)) continue;
            const placeholders = parseTemplate(tag.body);
            if (!placeholders) continue;
            const parameters = new Map<string, boolean>();
            for (const placeholder of placeholders) {
                parameters.set(placeholder.name, !!parameters.get(placeholder.name) || placeholder.defaultValue === undefined);
            }
            if (parameters.has(localOption.name)) continue;
            const options: CommandOption[] = Array.from(parameters, ([name, required]) => ({
                name, description: name, type: "text", maxLength: maxParameter, required
            }));
            options.sort((left, right) => Number(right.required === true) - Number(left.required === true));
            try {
                const remove = commandHost.register({
                    name, description: `Utiliser le modèle ${tag.name}`, options: [...options, localOption],
                    execute(_args, context) {
                        if (!active || !settings.customCommandsEnabled || typeof remove !== "function" || aliases.get(name)?.remove !== remove
                            || !isSnowflake(context.channelId) || accountFor(context) !== account) return;
                        const options = context.options ?? {};
                        if (options.ephemeral !== undefined && typeof options.ephemeral !== "boolean") return;
                        const values = new Map<string, string>();
                        for (const parameter of parameters.keys()) {
                            if (!Object.hasOwn(options, parameter)) continue;
                            const value = options[parameter];
                            if (typeof value !== "string" || value.length > maxParameter || value.includes("\0")) return;
                            values.set(parameter, value);
                        }
                        return answer(renderTag(tag, placeholders, values), context, options.ephemeral === true);
                    }
                });
                if (typeof remove === "function") aliases.set(name, { account, body: tag.body, remove });
            } catch {}
        }
    }

    function answer(result: ReturnType<typeof renderTag>, context: CommandContext, local: boolean) {
        if ("error" in result) {
            context.reply(result.error);
            return;
        }
        if (local) {
            context.reply(result.preview);
            return;
        }
        return result.preview;
    }

    function saveTags(key: string, tags: Tag[]) {
        tagStore.set(key, tags);
        refresh();
    }

    async function importClassicTags(context: CommandContext, accountId: string) {
        if (!showSheet) return;
        if (pendingImport) { context.reply("Un import de modèles est déjà en cours."); return; }
        const ticket = pendingImport = {};
        const current = () => active && settings.customCommandsEnabled && pendingImport === ticket && accountFor(context) === accountId;
        const key = storagePrefix + accountId;
        try {
            const supplied = readClassicTags(context.options?.fichier);
            const existing = readTags(tagStore.get(key));
            const existingByName = new Map(existing.map(tag => [tag.name, tag.body]));
            const newTags = supplied.filter(tag => !existingByName.has(tag.name));
            const changed = supplied.filter(tag => existingByName.has(tag.name) && existingByName.get(tag.name) !== tag.body);
            if (!newTags.length && !changed.length) { context.reply("Aucun nouveau modèle à importer."); return; }
            if (existing.length + newTags.length > maxTags) { context.reply("Cet import dépasserait la limite de 32 modèles."); return; }
            const options: { label: string; replace: boolean; }[] = [];
            if (newTags.length) options.push({ label: "Ajouter les nouveaux modèles", replace: false });
            if (changed.length) options.push({ label: "Importer et remplacer les noms identiques", replace: true });
            const selected = options[await showSheet({
                title: "Importer les modèles Classic",
                text: newTags.length + " nouveau(x) modèle(s) et " + changed.length + " modèle(s) à remplacer sur ce compte.",
                options: [...options.map(option => option.label), "Annuler"]
            })];
            if (!selected || !current()) return;
            if (JSON.stringify(readTags(tagStore.get(key))) !== JSON.stringify(existing)) {
                context.reply("Les modèles de ce compte ont changé pendant l’aperçu. Relance l’import.");
                return;
            }
            const result = new Map(existing.map(tag => [tag.name, tag]));
            for (const tag of newTags) result.set(tag.name, tag);
            if (selected.replace) for (const tag of changed) result.set(tag.name, tag);
            saveTags(key, [...result.values()]);
            context.reply((newTags.length + (selected.replace ? changed.length : 0)) + " modèle(s) importé(s).");
        } catch {
            if (current()) context.reply("Impossible d’importer cet export JSON Classic.");
        } finally {
            if (pendingImport === ticket) pendingImport = undefined;
        }
    }

    const supportsCopy = typeof host.ui?.copy === "function";
    const nameOption: CommandOption = { name: "name", description: "Nom du modèle", type: "text", required: true, maxLength: maxName };
    const bodyOption: CommandOption = {
        name: "body", description: "Texte avec {{nom}} ou {{nom=valeur par défaut}}", type: "text", maxLength: maxBody
    };
    const copyOption: CommandOption = { name: "copy", description: "Copier le résultat dans le presse-papiers", type: "boolean" };

    const valuesOption: CommandOption = {
        name: "values", description: "Valeurs séparées par un point-virgule", type: "text", maxLength: maxValues
    };

    commands.register({
        name: "midnightcord-tags",
        description: "Créer et utiliser des modèles de texte locaux",
        subcommands: [
            {
                name: "create", description: "Créer un modèle",
                options: [nameOption, { ...bodyOption, required: true }]
            },
            {
                name: "edit", description: "Modifier le nom ou le texte d’un modèle", options: [nameOption, {
                    name: "rename", description: "Nouveau nom facultatif du modèle", type: "text", maxLength: maxName
                }, bodyOption]
            },
            { name: "list", description: "Lister les modèles du compte" },
            { name: "delete", description: "Supprimer un modèle", options: [nameOption] },
            ...(showSheet ? [{ name: "importer", description: "Importer les modèles depuis un export JSON Classic", options: [{
                name: "fichier", description: "Export de réglages Midnightcord ou Vencord", type: "attachment" as const, required: true
            }] }] : []),
            {
                name: "preview", description: "Prévisualiser un modèle",
                options: [nameOption, ...(supportsCopy ? [copyOption] : []), valuesOption]
            },
            ...(scoped ? [{
                name: "send", description: "Utiliser un modèle dans la conversation",
                options: [nameOption, valuesOption, localOption]
            }] : [])
        ],
        execute(_args, context) {
            if (!active) return;
            if (!settings.customCommandsEnabled) {
                context.reply("Active CustomCommands dans les réglages Midnightcord pour utiliser les modèles.");
                return;
            }
            const { subcommand, options } = context;
            const action = subcommand?.length === 1 ? subcommand[0] : undefined;
            if (action !== "create" && action !== "edit" && action !== "list" && action !== "delete"
                && action !== "preview" && action !== "importer" && action !== "send") return;
            if (action === "send" && (!scoped || !isSnowflake(context.channelId)
                || (options?.ephemeral !== undefined && typeof options.ephemeral !== "boolean"))) return;
            const currentUserId = accountFor(context);
            if (!currentUserId) {
                context.reply("Le compte Discord actif n’a pas pu être identifié.");
                return;
            }
            if (action === "importer") return importClassicTags(context, currentUserId);
            const key = storagePrefix + currentUserId;
            let reply: string;
            try {
                const tags = readTags(tagStore.get(key));
                if (action === "send") {
                    const name = cleanName(options?.name);
                    const tag = tags.find(tag => tag.name === name);
                    if (tag) return answer(previewTag(tag, options?.values), context, options?.ephemeral === true);
                    return answer({ error: "Ce modèle est introuvable." }, context, true);
                }
                reply = run(action, key, tags, options ?? {});
            } catch {
                reply = "Impossible d’accéder aux modèles locaux de ce compte.";
            }
            context.reply(reply);
        }
    });

    function run(action: "create" | "edit" | "list" | "delete" | "preview", key: string, tags: Tag[], options: Options) {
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
            saveTags(key, [...tags, { name, body }]);
            return `Modèle \`${name}\` créé.`;
        }

        if (!existing) return `Le modèle \`${name}\` est introuvable.`;
        if (action === "edit") {
            const renamed = options.rename === undefined ? name : cleanName(options.rename);
            const body = options.body === undefined ? existing.body : options.body;
            if (!renamed || typeof body !== "string" || !parseTemplate(body)) return "Entre un nom ou un texte de modèle valide.";
            if (renamed !== name && tags.some(tag => tag.name === renamed)) return `Le modèle \`${renamed}\` existe déjà.`;
            if (renamed === name && body === existing.body) return "Aucune modification de ce modèle.";
            saveTags(key, tags.map(tag => tag === existing ? { name: renamed, body } : tag));
            return `Modèle \`${renamed}\` modifié.`;
        }
        if (action === "delete") {
            saveTags(key, tags.filter(tag => tag !== existing));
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

    return {
        title: "CustomCommands",
        description: "Gère tes modèles de texte avec /midnightcord-tags.",
        refresh
    };
}
