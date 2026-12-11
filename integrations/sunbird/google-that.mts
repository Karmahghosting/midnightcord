/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

type Switch = { type: "switch"; title: string; default: boolean; };
type Select = { type: "select"; title: string; default: string; options: { value: string; label: string; }[]; };
interface CommandContext {
    currentUserId?: string | null;
    options?: Record<string, unknown>;
    reply(text: string): string;
}
interface Host {
    settings: {
        define(schema: { googleThatEnabled: Switch; googleThatEngine: Select; googleThatFormat: Select; }): {
            readonly googleThatEnabled: boolean;
            readonly googleThatEngine: string;
            readonly googleThatFormat: string;
        };
    };
    commands?: {
        register(command: {
            name: string;
            description: string;
            options: { name: string; type: "text"; description: string; required: boolean; maxLength: number; }[];
            execute(args: string, context: CommandContext): Promise<void>;
        }): void;
    };
    ui?: {
        showSheet(options: { title: string; text: string; monospace: boolean; options: string[]; }): Promise<number>;
        copy(text: string): void;
    };
    onAccountSwitch?(handler: (userId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const maxQuery = 256;
const maxPreview = 2_000;
const searchEngines = {
    Google: "https://www.google.com/search?q=",
    Bing: "https://www.bing.com/search?q=",
    Yahoo: "https://search.yahoo.com/search?p=",
    DuckDuckGo: "https://duckduckgo.com/?q=",
    Baidu: "https://www.baidu.com/s?wd=",
    Yandex: "https://yandex.com/search/?text=",
    Ecosia: "https://www.ecosia.org/search?q=",
    Ask: "https://www.ask.com/web?q=",
    AOL: "https://search.aol.com/aol/search?q=",
    LetMeGoogleThatForYou: "https://letmegooglethat.com/?q="
};

function searchLink(query: string, engine: string, format: string) {
    const base = Object.hasOwn(searchEngines, engine) ? searchEngines[engine as keyof typeof searchEngines] : searchEngines.Google;
    const encoded = encodeURIComponent(query).replace(/[!'()*]/g, character => "%" + character.charCodeAt(0).toString(16).toUpperCase());
    const url = base + encoded;
    if (format === "url") return url;
    if (format === "no-embed") return `<${url}>`;
    const label = query.replace(/[\\`*_~|\[\]<>]/g, "\\$&");
    if (format === "hyperlink") return `[${label}](${url})`;
    if (format === "hyperlink-no-embed") return `[${label}](<${url}>)`;
    return url;
}

export function registerGoogleThat(host: Host, preferences: { enabled?: boolean; defaultEngine?: string; } = {}) {
    const { commands, ui } = host;
    if (typeof commands?.register !== "function" || typeof ui?.showSheet !== "function" || typeof ui.copy !== "function") return;
    const settings = host.settings.define({
        googleThatEnabled: {
            type: "switch", title: "Activer la commande de recherche GoogleThat", default: preferences.enabled === true
        },
        googleThatEngine: {
            type: "select", title: "Moteur de recherche",
            default: preferences.defaultEngine && Object.hasOwn(searchEngines, preferences.defaultEngine) ? preferences.defaultEngine : "Google",
            options: Object.keys(searchEngines).map(engine => ({ value: engine, label: engine }))
        },
        googleThatFormat: {
            type: "select", title: "Format du lien", default: "url",
            options: [
                { value: "url", label: "Lien direct" },
                { value: "no-embed", label: "Lien direct sans aperçu" },
                { value: "hyperlink", label: "Lien avec le texte de recherche" },
                { value: "hyperlink-no-embed", label: "Lien avec le texte de recherche, sans aperçu" }
            ]
        }
    });

    let active = true;
    let generation = 0;
    let currentUserId: string | undefined;
    host.onAccountSwitch?.(id => { currentUserId = id; generation++; });
    host.onUnload?.(() => { active = false; generation++; });

    commands.register({
        name: "midnightcord-googlethat",
        description: "Préparer un lien de recherche à copier",
        options: [{ name: "query", type: "text", description: "Texte à rechercher", required: true, maxLength: maxQuery }],
        async execute(_args, context) {
            if (!active || (currentUserId !== undefined && context.currentUserId !== currentUserId)) return;
            if (!settings.googleThatEnabled) {
                context.reply("Active GoogleThat dans les réglages Midnightcord pour préparer tes recherches.");
                return;
            }

            const raw = context.options?.query;
            if (typeof raw !== "string" || !raw.trim() || raw.length > maxQuery || /[\u0000-\u001f\u007f]/.test(raw)) {
                context.reply("Entre un texte de recherche sur une ligne, avec 256 caractères au maximum.");
                return;
            }

            let link: string;
            try {
                link = searchLink(raw.trim(), settings.googleThatEngine, settings.googleThatFormat);
            } catch {
                context.reply("Le texte de recherche est invalide.");
                return;
            }
            if (link.length > maxPreview) {
                context.reply("Le lien de recherche est trop long.");
                return;
            }

            const startedIn = generation;
            try {
                const choice = await ui.showSheet({ title: "Lien de recherche", text: link, monospace: true, options: ["Copier le lien"] });
                if (choice !== 0 || startedIn !== generation || !settings.googleThatEnabled) return;
                ui.copy(link);
                context.reply("Lien de recherche copié.");
            } catch {
                if (startedIn === generation && settings.googleThatEnabled) context.reply("Impossible de préparer le lien de recherche.");
            }
        }
    });

    return { title: "GoogleThat", description: "Prépare et copie un lien de recherche avec /midnightcord-googlethat." };
}
