/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { maxVencordExportBytes } from "./cloud-file-quickcss.mts";
import { decodeSunbirdCloudText } from "./cloud-crypto.mts";
import { resolveSunbirdCommandAccount } from "./command-account.mts";
import {
    cleanName, maxBody, maxDistinctPlaceholders, maxName, maxParameter, maxTags, parameterPattern, parseTemplate,
    readClassicTagSettings, readNativeTagSettings, readTags, serializeTagSettings,
    type Placeholder, type SunbirdTagSettingsStore, type Tag
} from "./custom-command-tags.mts";
import { createNativeCustomCommands, type CustomCommandsNativeUi, type TagMutation, type TagResult } from "./custom-commands-native.mts";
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
        define(schema: {
            customCommandsEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
            customCommandsOpen?: { type: "button"; title: string; onPress(): void; };
        }): { readonly customCommandsEnabled: boolean; };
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
    ui?: CustomCommandsNativeUi & {
        copy?(text: string): void;
        currentPlace?(): { currentUserId?: string | null; channelId?: string | null; };
        showSheet?(sheet: { title: string; text: string; options: string[]; }): Promise<number>;
    };
    onAccountSwitch?(listener: (userId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const storagePrefix = "midnightcord.tags.v1:";
const aliasPrefix = "mc-tag-";
const maxValues = 1_600;
const maxPreview = 2_000;

function record(value: unknown): Record<string, unknown> | undefined {
    if (value !== null && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function readClassicTags(file: unknown) {
    const data = record(file)?.data;
    if (!(data instanceof Uint8Array) || !data.byteLength || data.byteLength > maxVencordExportBytes) throw new Error();
    const result = readClassicTagSettings(JSON.parse(decodeSunbirdCloudText(data)), true);
    if (!result?.tags) throw new Error();
    return result.tags;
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
    if (typeof storage?.get !== "function" || typeof storage.set !== "function") return;
    const tagStore = storage;
    const register = typeof commands?.register === "function" ? commands.register.bind(commands) : undefined;
    const ui = host.ui ?? {};
    const scoped = typeof ui.currentPlace === "function" && typeof host.onAccountSwitch === "function"
        && typeof host.onUnload === "function";
    const listCommands = scoped ? commands?.list?.bind(commands) : undefined;
    const showSheet = scoped ? ui.showSheet?.bind(ui) : undefined;
    const chooseFile = showSheet && typeof ui.chooseLocalFile === "function" ? ui.chooseLocalFile.bind(ui) : undefined;
    const aliases = new Map<string, { account: string; body: string; remove(): void; }>();
    let pendingImport: object | undefined;
    let active = true;
    let currentAccount: string | null | undefined;
    const enabled = (): boolean => active && settings.customCommandsEnabled;
    const native = scoped ? createNativeCustomCommands(ui, {
        active: () => active,
        enabled,
        foreground: () => accountFor({ currentUserId: null }),
        list: nativeTags,
        change(account, action, options, expected) {
            const tags = nativeTags(account);
            if (expected && !tags.some(tag => tag.name === expected.name && tag.body === expected.body)) {
                return { message: "Ce modèle a changé. Rouvre-le avant de le modifier." };
            }
            return run(action, storagePrefix + account, tags, options);
        },
        ...(chooseFile && { importFile(account, current, report) {
            return importClassicTags(account, current, report, undefined, () => chooseFile({ maxBytes: maxVencordExportBytes }));
        } })
    }) : undefined;
    if (!register && !native) return;
    const settings = host.settings.define({
        customCommandsEnabled: {
            type: "switch", title: "Activer les modèles locaux de CustomCommands", default: preferences.enabled === true,
            onChange: invalidate
        },
        ...(native && { customCommandsOpen: { type: "button", title: native.label, onPress: native.openManager } })
    });

    host.onAccountSwitch?.(id => {
        currentAccount = isSnowflake(id) ? id : null;
        invalidate();
    });
    host.onUnload?.(() => {
        active = false;
        invalidate();
    });

    function invalidate() {
        pendingImport = undefined;
        native?.invalidate();
        refresh();
    }

    function accountFor(context: Pick<CommandContext, "currentUserId" | "channelId">) {
        const id = resolveSunbirdCommandAccount(ui, context);
        if (id && (currentAccount === undefined || id === currentAccount)) return id;
    }

    function nativeTags(account: string) {
        if (!enabled() || accountFor({ currentUserId: account }) !== account) throw new Error();
        return readTags(tagStore.get(storagePrefix + account));
    }

    function refresh() {
        if (!listCommands || !register) return;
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
                const remove = register({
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

    async function importClassicTags(accountId: string, inScope: () => boolean, report: (text: string) => void, file: unknown,
        pick?: () => Promise<Uint8Array | null>) {
        if (!showSheet || !inScope()) return false;
        if (pendingImport) { report("Un import de modèles est déjà en cours."); return false; }
        const ticket = pendingImport = {};
        const current = () => enabled() && pendingImport === ticket && inScope();
        const key = storagePrefix + accountId;
        let picked: Uint8Array | null | undefined;
        try {
            if (pick) {
                const selected = await pick();
                if (selected !== null && !(selected instanceof Uint8Array)) throw new Error();
                picked = selected;
                if (!picked || !current()) return false;
                file = { data: picked };
            }
            let supplied: Tag[];
            try { supplied = readClassicTags(file); }
            finally {
                if (picked) {
                    picked.fill(0);
                    picked = undefined;
                    file = undefined;
                }
            }
            const existing = readTags(tagStore.get(key));
            const existingByName = new Map(existing.map(tag => [tag.name, tag.body]));
            const newTags = supplied.filter(tag => !existingByName.has(tag.name));
            const changed = supplied.filter(tag => existingByName.has(tag.name) && existingByName.get(tag.name) !== tag.body);
            if (!newTags.length && !changed.length) { report("Aucun nouveau modèle à importer."); return false; }
            if (existing.length + newTags.length > maxTags) { report("Cet import dépasserait la limite de 32 modèles."); return false; }
            const options: { label: string; replace: boolean; }[] = [];
            if (newTags.length) options.push({ label: "Ajouter les nouveaux modèles", replace: false });
            if (changed.length) options.push({ label: "Importer et remplacer les noms identiques", replace: true });
            const selected = options[await showSheet({
                title: "Importer les modèles Classic",
                text: newTags.length + " nouveau(x) modèle(s) et " + changed.length + " modèle(s) à remplacer sur ce compte.",
                options: [...options.map(option => option.label), "Annuler"]
            })];
            if (!selected || !current()) return false;
            if (JSON.stringify(readTags(tagStore.get(key))) !== JSON.stringify(existing)) {
                report("Les modèles de ce compte ont changé pendant l’aperçu. Relance l’import.");
                return false;
            }
            const result = new Map(existing.map(tag => [tag.name, tag]));
            for (const tag of newTags) result.set(tag.name, tag);
            if (selected.replace) for (const tag of changed) result.set(tag.name, tag);
            saveTags(key, [...result.values()]);
            report((newTags.length + (selected.replace ? changed.length : 0)) + " modèle(s) importé(s).");
            return true;
        } catch {
            if (current()) report("Impossible d’importer cet export JSON Classic.");
            return false;
        } finally {
            picked?.fill(0);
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

    register?.({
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
            if (action === "importer") return importClassicTags(currentUserId, () => accountFor(context) === currentUserId,
                text => context.reply(text), options?.fichier).then(() => { });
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
                reply = run(action, key, tags, options ?? {}).message;
            } catch {
                reply = "Impossible d’accéder aux modèles locaux de ce compte.";
            }
            context.reply(reply);
        }
    });

    function run(action: TagMutation | "list" | "preview", key: string, tags: Tag[], options: Options): TagResult {
        if (action === "list") {
            return { message: tags.length ? tags.map(tag => `\`${tag.name}\``).sort().join("\n") : "Aucun modèle sur ce compte." };
        }

        const name = cleanName(options.name);
        if (!name) return { message: "Utilise un nom de 1 à 32 lettres, chiffres, tirets ou underscores." };
        const existing = tags.find(tag => tag.name === name);
        if (action === "create") {
            if (existing) return { message: `Le modèle \`${name}\` existe déjà.` };
            if (tags.length >= maxTags) return { message: "Ce compte a atteint la limite de 32 modèles." };
            const { body } = options;
            if (typeof body !== "string" || !parseTemplate(body)) return { message: "Entre un texte valide avec des variables comme {{nom}} ou {{nom=valeur}}." };
            saveTags(key, [...tags, { name, body }]);
            return { message: `Modèle \`${name}\` créé.`, changed: true };
        }

        if (!existing) return { message: `Le modèle \`${name}\` est introuvable.` };
        if (action === "edit") {
            const renamed = options.rename === undefined ? name : cleanName(options.rename);
            const body = options.body === undefined ? existing.body : options.body;
            if (!renamed || typeof body !== "string" || !parseTemplate(body)) return { message: "Entre un nom ou un texte de modèle valide." };
            if (renamed !== name && tags.some(tag => tag.name === renamed)) return { message: `Le modèle \`${renamed}\` existe déjà.` };
            if (renamed === name && body === existing.body) return { message: "Aucune modification de ce modèle." };
            saveTags(key, tags.map(tag => tag === existing ? { name: renamed, body } : tag));
            return { message: `Modèle \`${renamed}\` modifié.`, changed: true };
        }
        if (action === "delete") {
            saveTags(key, tags.filter(tag => tag !== existing));
            return { message: `Modèle \`${name}\` supprimé.`, changed: true };
        }

        const result = previewTag(existing, options.values);
        if ("error" in result) return { message: result.error };
        if (options.copy !== true) return { message: result.preview };
        if (!supportsCopy) return { message: "La copie dans le presse-papiers est indisponible." };
        try {
            host.ui?.copy?.(result.preview);
            return { message: "Aperçu copié." };
        } catch {
            return { message: "Impossible de copier l’aperçu." };
        }
    }

    const cloudTags: SunbirdTagSettingsStore | undefined = scoped ? {
        read(accountId) {
            if (!active || accountFor({ currentUserId: accountId }) !== accountId) return;
            try { return serializeTagSettings(tagStore.get(storagePrefix + accountId)); } catch {}
        },
        compareAndSet(accountId, previous, next) {
            if (cloudTags?.read(accountId) !== previous) return false;
            const decoded = readNativeTagSettings(next);
            if (!decoded || next !== decoded.serialized) return false;
            saveTags(storagePrefix + accountId, decoded.tags);
            return cloudTags?.read(accountId) === next;
        }
    } : undefined;
    return {
        title: "CustomCommands",
        description: "Gère les modèles de texte de ton compte Discord.",
        ...(native && { buttons: [{ label: native.label, onPress: native.openManager }] }),
        refresh,
        cloudTags
    };
}
