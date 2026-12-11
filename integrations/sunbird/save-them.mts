/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

interface AccountContext { currentUserId: string | null; }
interface ProfileContext extends AccountContext { userId?: string; }
interface CommandContext extends AccountContext {
    subcommand?: string[];
    options?: Record<string, unknown>;
    reply(text: string): string;
}
type ProfileBlock =
    | { type: "text"; title?: string; text: string; }
    | { type: "input"; placeholder: string; sendButton: boolean; onSubmit(text: string): void; }
    | { type: "buttons"; buttons: { label: string; onPress(): void; }[]; };
interface CommandOption {
    name: string;
    description: string;
    type: "text" | "user";
    required: true;
    maxLength?: number;
}
interface Remover { (): void; update?(id?: string): void; }
interface Host {
    settings: {
        define(schema: { saveThemEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; }; }): { readonly saveThemEnabled: boolean; };
    };
    storage?: { get(key: string): unknown; set(key: string, value: unknown): void; };
    commands?: {
        register(command: {
            name: string;
            description: string;
            subcommands: { name: string; description: string; options?: CommandOption[]; }[];
            execute(args: string, context: CommandContext): Promise<void>;
        }): void;
    };
    ui: {
        addProfileTab?(options: { title: string; render(context: ProfileContext): ProfileBlock[]; }): Remover;
        showSheet(options: { title: string; text: string; monospace: boolean; options: string[]; }): Promise<number>;
        copy(text: string): void;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (userId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

interface Contact { id: string; note: string; }

const storagePrefix = "midnightcord.contacts.v1:";
const maxContacts = 32;
const maxNote = 240;

function isSnowflake(value: unknown): value is string {
    return typeof value === "string" && /^[1-9]\d{16,19}$/.test(value)
        && (value.length < 20 || value <= "18446744073709551615");
}

function cleanNote(note: unknown) {
    if (typeof note !== "string" || note.length > maxNote || /[\u0000-\u001f\u007f]/.test(note)) return;
    return note.trim() || undefined;
}

function readContacts(raw: unknown) {
    if (raw === undefined) return [];
    if (!Array.isArray(raw) || raw.length > maxContacts) throw new Error();
    const records: Contact[] = [];
    for (const row of raw) {
        if (row === null || typeof row !== "object") throw new Error();
        const { id, note } = row as Partial<Contact>;
        if (!isSnowflake(id) || typeof note !== "string" || cleanNote(note) !== note || records.some(record => record.id === id)) throw new Error();
        records.push({ id, note });
    }
    return records;
}

export function registerSaveThem(host: Host, preferences: { enabled?: boolean; } = {}) {
    const { ui, storage, commands } = host;
    if (typeof ui.addProfileTab !== "function" || typeof ui.showSheet !== "function" || typeof ui.copy !== "function"
        || typeof storage?.get !== "function" || typeof storage.set !== "function" || typeof commands?.register !== "function"
        || typeof host.onAccountSwitch !== "function" || typeof host.onUnload !== "function") return;
    const contacts = storage;
    const addTab = ui.addProfileTab.bind(ui);
    let active = true;
    let generation = 0;
    let currentUserId: string | null | undefined;
    let removeTab: Remover | undefined;
    const settings = host.settings.define({
        saveThemEnabled: { type: "switch", title: "Activer les notes locales sur les profils", default: preferences.enabled === true, onChange: refresh }
    });

    function enabled() {
        return active && settings.saveThemEnabled === true;
    }

    function account(context: AccountContext) {
        const id = context.currentUserId;
        if (isSnowflake(id) && (currentUserId === undefined || currentUserId === id)) return id;
    }

    function clearTab() {
        generation++;
        const remove = removeTab;
        removeTab = undefined;
        try { remove?.(); } catch { }
    }

    function refresh() {
        if (!enabled()) {
            clearTab();
        } else if (!removeTab) {
            try { removeTab = addTab({ title: "Note locale", render: profile }); } catch { }
        }
    }

    host.onAccountSwitch(id => {
        currentUserId = isSnowflake(id) ? id : null;
        clearTab();
        refresh();
    });
    host.onUnload(() => { active = false; clearTab(); });

    function refreshContact(id: string) {
        try { removeTab?.update?.(id); } catch { }
    }

    function save(key: string, id: string, value: unknown) {
        const note = cleanNote(value);
        if (!note) return "Écris une note de 1 à 240 caractères sur une seule ligne.";
        const records = readContacts(contacts.get(key));
        const others = records.filter(record => record.id !== id);
        if (others.length >= maxContacts) return "Ce compte a atteint la limite de 32 contacts.";
        contacts.set(key, [{ id, note }, ...others]);
        refreshContact(id);
        return "Note enregistrée.";
    }

    function profile(context: ProfileContext): ProfileBlock[] {
        const accountId = account(context);
        const id = context.userId;
        if (!enabled() || !accountId || !isSnowflake(id)) return [];
        const expected = generation;
        const key = storagePrefix + accountId;
        let contact: Contact | undefined;
        try { contact = readContacts(contacts.get(key)).find(row => row.id === id); }
        catch { return [{ type: "text", text: "Impossible de charger la note locale." }]; }

        return [
            ...(contact ? [{ type: "text" as const, title: "Note enregistrée", text: contact.note }] : []),
            {
                type: "input",
                placeholder: contact ? "Modifier la note" : "Ajouter une note privée",
                sendButton: true,
                onSubmit(note) {
                    if (!enabled() || expected !== generation) return;
                    let feedback;
                    try { feedback = save(key, id, note); }
                    catch { feedback = "Impossible d’enregistrer la note."; }
                    ui.toast?.(feedback);
                }
            },
            ...(contact ? [{
                type: "buttons" as const, buttons: [{
                    label: "Copier l’identifiant",
                    onPress() {
                        if (!enabled() || expected !== generation) return;
                        ui.copy(id);
                        ui.toast?.("Identifiant copié.");
                    }
                }]
            }] : [])
        ];
    }

    const userOption: CommandOption = { name: "user", description: "Utilisateur", type: "user", required: true };
    const idOption: CommandOption = { name: "user", description: "Identifiant du contact enregistré", type: "text", required: true, maxLength: 20 };
    commands.register({
        name: "midnightcord-contacts",
        description: "Gérer les notes de contacts conservées sur cet appareil",
        subcommands: [
            { name: "list", description: "Afficher les contacts enregistrés" },
            {
                name: "save", description: "Ajouter ou modifier une note",
                options: [userOption, { name: "note", description: "Note privée", type: "text", required: true, maxLength: maxNote }]
            },
            { name: "remove", description: "Supprimer une note", options: [idOption] }
        ],
        async execute(_args, context) {
            if (!active) return;
            if (!enabled()) { context.reply("Active SaveThem dans les réglages Midnightcord."); return; }
            const accountId = account(context);
            if (!accountId) { context.reply("Le compte Discord actif n’a pas pu être identifié."); return; }
            const action = context.subcommand?.length === 1 ? context.subcommand[0] : undefined;
            const key = storagePrefix + accountId;
            const expected = generation;
            try {
                if (action === "list") {
                    const records = readContacts(contacts.get(key));
                    const text = records.map(record => `${record.id}\n${record.note}`).join("\n\n");
                    await ui.showSheet({ title: "Contacts enregistrés", text: text || "Aucun contact enregistré.", monospace: true, options: ["Fermer"] });
                    return;
                }
                if (action !== "save" && action !== "remove") return;
                const id = context.options?.user;
                if (!isSnowflake(id)) {
                    context.reply(action === "save" ? "Sélectionne un utilisateur Discord." : "Entre l’identifiant Discord du contact.");
                    return;
                }
                if (action === "save") { context.reply(save(key, id, context.options?.note)); return; }
                const records = readContacts(contacts.get(key));
                const remaining = records.filter(record => record.id !== id);
                if (remaining.length === records.length) { context.reply("Aucune note pour ce contact."); return; }
                contacts.set(key, remaining);
                refreshContact(id);
                context.reply("Note supprimée.");
            } catch {
                if (enabled() && generation === expected) context.reply("Impossible d’accéder aux notes de ce compte.");
            }
        }
    });

    return {
        module: { title: "SaveThem", description: "Garde une note locale depuis un profil ou avec /midnightcord-contacts." },
        refresh
    };
}
