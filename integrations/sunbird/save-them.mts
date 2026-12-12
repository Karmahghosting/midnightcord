/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { resolveSunbirdCommandAccount } from "./command-account.mts";
import { logCacheDocument } from "./message-log-cache-scope.mts";

interface AccountContext { currentUserId: string | null; channelId?: string | null; }
interface ProfileContext extends AccountContext { userId?: string; }
type Place = AccountContext & { guildId?: string | null; };
type UserMenu = Partial<Place> & { target: string; id: string; userId?: string; };
type Selection = { account: string; user: string; channel?: string | null; guild?: string | null; };
type Button = { label: string; danger?: boolean; onPress(): void; };
type Section =
    | { type: "text"; title?: string; text: string; }
    | { type: "buttons"; title?: string; buttons: Button[]; }
    | { type: "input"; label: string; initial?: string; maxLength: number; onSubmit(text: string): void; };
type Page = { revoke(): void; };
type View = { account: string; selection?: Selection; page?: Page; };
type Guard = <Args extends unknown[]>(callback: (...args: Args) => void) => (...args: Args) => void;
type SaveThemSettings = {
    saveThemEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
    saveThemManage?: { type: "button"; title: string; onPress(): void; };
};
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
        define(schema: SaveThemSettings): { readonly saveThemEnabled: boolean; };
    };
    storage?: { get(key: string): unknown; set(key: string, value: unknown): void; };
    stores?: { sql<T>(query: string, ...args: string[]): Promise<T[]>; };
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
        currentPlace?(): Place;
        addMenuAction?(options: { target: "user"; label: string; visible(context: UserMenu): boolean; onPress(context: UserMenu): void; }): Remover;
        supportsRevocablePageInput?: true;
        supportsRevocablePageOnClose?: true;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        showSheet?(options: { title: string; text: string; monospace: boolean; options: string[]; }): Promise<number>;
        copy(text: string): void;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (userId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

type ContactDetails = { username?: string; displayName?: string; savedAt?: number; };
type Contact = ContactDetails & { id: string; note: string; };
type ContactEdit = { original?: Contact; details?: ContactDetails; };
type CachedIdentity = { owner: unknown; id: unknown; username?: unknown; displayName?: unknown; };

const storagePrefix = "midnightcord.contacts.v1:";
const maxContacts = 32;
const maxNote = 240;
const pageSize = 8;
const managerTitle = "Contacts enregistrés";
const managerLabel = "Gérer les contacts enregistrés";
const menuLabel = "Sauvegarder ce contact";
const unavailable = "Impossible d’accéder aux notes de ce compte.";
const changed = "Cette fiche a changé. Ouvre-la à nouveau.";
const discordEpoch = 1_420_070_400_000;
const contactIdentitySql = `
WITH owner AS (
    SELECT ${logCacheDocument} AS doc FROM meta WHERE k = 'me'
), selected AS (
    SELECT ${logCacheDocument} AS doc FROM users WHERE k = ?2
)
SELECT JSON_EXTRACT(owner.doc, '$.id') AS owner, JSON_EXTRACT(selected.doc, '$.id') AS id,
    CASE WHEN JSON_TYPE(selected.doc, '$.username') = 'text'
        AND LENGTH(CAST(JSON_EXTRACT(selected.doc, '$.username') AS BLOB)) <= 256
        THEN JSON_EXTRACT(selected.doc, '$.username') END AS username,
    CASE WHEN JSON_TYPE(selected.doc, '$.global_name') = 'text'
        AND LENGTH(CAST(JSON_EXTRACT(selected.doc, '$.global_name') AS BLOB)) <= 256
        THEN JSON_EXTRACT(selected.doc, '$.global_name') END AS displayName
FROM owner LEFT JOIN selected ON true
WHERE JSON_TYPE(owner.doc, '$.id') = 'text' AND JSON_EXTRACT(owner.doc, '$.id') = ?1
LIMIT 1`;

function isSnowflake(value: unknown): value is string {
    return typeof value === "string" && /^[1-9]\d{16,19}(?![\s\S])/.test(value)
        && (value.length < 20 || value <= "18446744073709551615");
}

function cleanNote(note: unknown) {
    if (typeof note !== "string" || note.length > maxNote || /[\u0000-\u001f\u007f]/.test(note)) return;
    return note.trim() || undefined;
}

function displayName(value: unknown) {
    if (typeof value !== "string" || value.length > 64 || /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(value)) return;
    return value.trim() || undefined;
}

function savedDate(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= discordEpoch && value <= 8_640_000_000_000_000;
}

function sameContact(first?: Contact, second?: Contact) {
    return first?.id === second?.id && first?.note === second?.note && first?.username === second?.username
        && first?.displayName === second?.displayName && first?.savedAt === second?.savedAt;
}

function readContacts(raw: unknown) {
    if (raw === undefined) return [];
    if (!Array.isArray(raw) || raw.length > maxContacts) throw new Error();
    const records: Contact[] = [];
    for (const row of raw) {
        if (row === null || typeof row !== "object") throw new Error();
        const { id, note, username, displayName: nickname, savedAt } = row as Partial<Contact>;
        if (!isSnowflake(id) || typeof note !== "string" || cleanNote(note) !== note || records.some(record => record.id === id)) throw new Error();
        if ((username !== undefined && (!username || displayName(username) !== username))
            || (nickname !== undefined && (!nickname || displayName(nickname) !== nickname))
            || (savedAt !== undefined && !savedDate(savedAt))) throw new Error();
        records.push({
            id, note, ...(username && { username }), ...(nickname && { displayName: nickname }),
            ...(savedAt !== undefined && { savedAt })
        });
    }
    return records;
}

export function registerSaveThem(host: Host, preferences: { enabled?: boolean; } = {}) {
    const { ui, storage, commands, stores } = host;
    if (typeof ui.copy !== "function" || typeof storage?.get !== "function" || typeof storage.set !== "function"
        || typeof host.onAccountSwitch !== "function" || typeof host.onUnload !== "function") return;
    const open = ui.supportsRevocablePageInput === true && ui.supportsRevocablePageOnClose === true
        && typeof ui.currentPlace === "function" && typeof ui.openRevocablePage === "function"
        && typeof ui.addMenuAction === "function" ? ui.openRevocablePage.bind(ui) : undefined;
    const addTab = !open && typeof ui.addProfileTab === "function" ? ui.addProfileTab.bind(ui) : undefined;
    const showSheet = typeof ui.showSheet === "function" ? ui.showSheet.bind(ui) : undefined;
    if (!open && !addTab && (!showSheet || typeof commands?.register !== "function")) return;
    const contacts = storage;
    let active = true;
    let generation = 0;
    let currentUserId: string | null | undefined;
    let removeTab: Remover | undefined;
    let view: View | undefined;
    let offered: Selection | undefined;
    const settings = host.settings.define({
        saveThemEnabled: { type: "switch", title: "Activer les notes locales sur les profils", default: preferences.enabled === true, onChange: refresh },
        ...(open && { saveThemManage: { type: "button", title: managerLabel, onPress: openManager } })
    });

    function enabled() {
        return active && settings.saveThemEnabled === true;
    }

    function account(context: AccountContext) {
        const id = resolveSunbirdCommandAccount(ui, context);
        if (isSnowflake(id) && (currentUserId === undefined || currentUserId === id)) return id;
    }

    function clearTab() {
        generation++;
        offered = undefined;
        revoke();
        const remove = removeTab;
        removeTab = undefined;
        try { remove?.(); } catch { }
    }

    function refresh() {
        if (!enabled()) {
            clearTab();
        } else if (addTab && !removeTab) {
            try { removeTab = addTab({ title: "Note locale", render: profile }); } catch { }
        }
    }

    host.onAccountSwitch(id => {
        currentUserId = isSnowflake(id) ? id : null;
        clearTab();
        refresh();
    });
    let removeAction: Remover | undefined;
    if (open) try {
        removeAction = ui.addMenuAction?.({
            target: "user", label: menuLabel,
            visible(context) {
                offered = selection(context);
                return offered !== undefined;
            },
            onPress(context) {
                const fromMenu = offered;
                offered = undefined;
                const clicked = selection(context);
                if (fromMenu && clicked && fromMenu.account === clicked.account && fromMenu.user === clicked.user
                    && fromMenu.channel === clicked.channel && fromMenu.guild === clicked.guild) void capture(fromMenu);
            }
        });
    } catch { }
    host.onUnload(() => {
        active = false;
        clearTab();
        const remove = removeAction;
        removeAction = undefined;
        try { remove?.(); } catch { }
    });

    function refreshContact(id: string) {
        try { removeTab?.update?.(id); } catch { }
    }

    function save(key: string, id: string, value: unknown, edit?: ContactEdit) {
        const note = cleanNote(value);
        if (!note) return "Écris une note de 1 à 240 caractères sur une seule ligne.";
        const records = readContacts(contacts.get(key));
        const previous = records.find(record => record.id === id);
        if (edit && !sameContact(edit.original, previous)) return changed;
        const others = records.filter(record => record.id !== id);
        if (others.length >= maxContacts) return "Ce compte a atteint la limite de 32 contacts.";
        contacts.set(key, [{ ...previous, id, note, ...edit?.details }, ...others]);
        refreshContact(id);
        return "Note enregistrée.";
    }

    function removeContact(key: string, id: string, original?: Contact) {
        const records = readContacts(contacts.get(key));
        const current = records.find(record => record.id === id);
        if (original && !sameContact(original, current)) return changed;
        if (!current) return "Aucune note pour ce contact.";
        contacts.set(key, records.filter(record => record !== current));
        refreshContact(id);
        return "Note supprimée.";
    }

    function foreground() {
        return enabled() ? account({ currentUserId: null }) : undefined;
    }

    function selection(context: UserMenu): Selection | undefined {
        if (!enabled() || context.target !== "user" || !isSnowflake(context.id)
            || (context.userId !== undefined && context.userId !== context.id)) return;
        try {
            const place = ui.currentPlace?.();
            const current = account({ currentUserId: context.currentUserId ?? null, channelId: context.channelId });
            if (current && current === place?.currentUserId && current !== context.id
                && (context.guildId == null || context.guildId === place.guildId)) {
                return { account: current, user: context.id, channel: place.channelId, guild: place.guildId };
            }
        } catch { }
    }

    function notice(text: string) {
        try { ui.toast?.(text); } catch { }
    }

    function revoke() {
        const previous = view;
        view = undefined;
        try { previous?.page?.revoke(); } catch { }
    }

    function current(next: View) {
        if (view !== next || foreground() !== next.account) return false;
        if (!next.selection) return true;
        try {
            const place = ui.currentPlace?.();
            return place?.currentUserId === next.account && place.channelId === next.selection.channel
                && place.guildId === next.selection.guild;
        } catch { return false; }
    }

    function begin(owner: string, selected?: Selection) {
        revoke();
        return view = { account: owner, selection: selected };
    }

    function show(next: View, sections: (guard: Guard) => Section[]) {
        if (!open || !current(next)) return;
        let opened: Page | undefined;
        try {
            opened = open({
                title: managerTitle,
                sections: sections(callback => (...args) => {
                    if (opened && next.page === opened && current(next)) callback(...args);
                }),
                onClose() { if (next.page === opened && view === next) view = undefined; }
            });
        } catch {
            if (current(next)) notice(unavailable);
            return;
        }
        if (current(next)) next.page = opened;
        else opened.revoke();
    }

    function list(owner: string) {
        return readContacts(contacts.get(storagePrefix + owner));
    }

    function contactName(record: Contact) {
        return record.displayName ?? record.username ?? record.id;
    }

    function contactSections(record: Contact): Section[] {
        const handle = record.username && record.username !== record.displayName ? "@" + record.username + " · " : "";
        const saved = record.savedAt !== undefined ? "\nEnregistré le " + new Date(record.savedAt).toISOString()
            .replace(/T(\d{2}:\d{2}).*/, " à $1 UTC") : "";
        return [
            { type: "text", title: contactName(record), text: handle + record.id + saved },
            { type: "text", title: "Note privée", text: record.note }
        ];
    }

    function openManager() {
        const owner = foreground();
        if (owner) showManager(owner);
        else if (active && !enabled()) notice("Active SaveThem dans les réglages Midnightcord.");
    }

    function showManager(owner: string, offset = 0) {
        try {
            if (foreground() !== owner) return;
            const all = list(owner);
            const start = Math.min(offset, Math.max(0, Math.floor((all.length - 1) / pageSize) * pageSize));
            const next = begin(owner);
            show(next, guard => {
                if (!all.length) return [{ type: "text", text: "Sauvegarde un contact depuis son menu utilisateur." }];
                const rows: Section[] = all.slice(start, start + pageSize).map(record => ({
                    type: "buttons", title: contactName(record),
                    buttons: [{ label: "Voir la fiche", onPress: guard(() => showContact(owner, record.id, start)) }]
                }));
                const navigation: Button[] = [];
                if (start > 0) navigation.push({ label: "Page précédente", onPress: guard(() => showManager(owner, start - pageSize)) });
                if (start + pageSize < all.length) navigation.push({ label: "Page suivante", onPress: guard(() => showManager(owner, start + pageSize)) });
                if (navigation.length) rows.push({ type: "buttons", buttons: navigation });
                return rows;
            });
        } catch { notice(unavailable); }
    }

    function submit(owner: string, user: string, note: string, edit: ContactEdit, done: () => void) {
        try {
            const feedback = save(storagePrefix + owner, user, note, edit);
            notice(feedback);
            if (feedback === "Note enregistrée.") done();
        } catch { notice(unavailable); }
    }

    function showContact(owner: string, user: string, offset: number, confirmRemoval = false) {
        try {
            if (foreground() !== owner) return;
            const record = list(owner).find(contact => contact.id === user);
            if (!record) return showManager(owner, offset);
            const next = begin(owner);
            show(next, guard => confirmRemoval ? [
                ...contactSections(record),
                { type: "buttons", buttons: [
                    { label: "Confirmer la suppression", danger: true, onPress: guard(() => {
                        try {
                            notice(removeContact(storagePrefix + owner, user, record));
                            showManager(owner, offset);
                        } catch { notice(unavailable); }
                    }) },
                    { label: "Annuler", onPress: guard(() => showContact(owner, user, offset)) }
                ] }
            ] : [
                ...contactSections(record),
                { type: "input", label: "Modifier la note", initial: record.note, maxLength: maxNote,
                    onSubmit: guard(note => submit(owner, user, note, { original: record }, () => showContact(owner, user, offset))) },
                { type: "buttons", buttons: [
                    { label: "Copier l’identifiant", onPress: guard(() => ui.copy(user)) },
                    { label: "Supprimer la fiche", danger: true, onPress: guard(() => showContact(owner, user, offset, true)) },
                    { label: "Retour aux contacts", onPress: guard(() => showManager(owner, offset)) }
                ] }
            ]);
        } catch { notice(unavailable); }
    }

    async function capture(selected: Selection) {
        const { account: owner, user } = selected;
        const next = begin(owner, selected);
        if (!current(next)) return;
        try {
            const original = list(owner).find(record => record.id === user);
            const details: ContactDetails = {};
            if (typeof stores?.sql === "function") {
                const [row, extra] = await stores.sql<CachedIdentity>(contactIdentitySql, owner, user.padStart(20, "0"));
                if (!current(next)) return;
                if (extra || row?.owner !== owner || (row.id !== null && row.id !== user)) return notice(unavailable);
                if (row.id === user) {
                    const username = displayName(row.username);
                    const nickname = displayName(row.displayName);
                    if (username) details.username = username;
                    if (username || nickname) details.displayName = nickname;
                }
            }
            const label = details.displayName ?? details.username ?? (original ? contactName(original) : user);
            show(next, guard => [
                { type: "text", title: label, text: user },
                { type: "input", label: original ? "Modifier la note" : "Ajouter une note privée", initial: original?.note, maxLength: maxNote,
                    onSubmit: guard(note => {
                        const savedAt = Date.now();
                        if (savedDate(savedAt)) details.savedAt = savedAt;
                        submit(owner, user, note, { original, details }, () => showContact(owner, user, 0));
                    }) }
            ]);
        } catch { if (current(next)) notice(unavailable); }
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
    commands?.register({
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
                    if (open) {
                        showManager(accountId);
                        return;
                    }
                    const records = readContacts(contacts.get(key));
                    const text = records.map(record => `${record.id}\n${record.note}`).join("\n\n");
                    if (showSheet) await showSheet({ title: managerTitle, text: text || "Aucun contact enregistré.", monospace: true, options: ["Fermer"] });
                    return;
                }
                if (action !== "save" && action !== "remove") return;
                const id = context.options?.user;
                if (!isSnowflake(id)) {
                    context.reply(action === "save" ? "Sélectionne un utilisateur Discord." : "Entre l’identifiant Discord du contact.");
                    return;
                }
                if (action === "save") { context.reply(save(key, id, context.options?.note)); return; }
                context.reply(removeContact(key, id));
            } catch {
                if (enabled() && generation === expected) context.reply(unavailable);
            }
        }
    });

    return {
        module: {
            title: "SaveThem",
            description: open ? "Sauvegarde une fiche depuis le menu utilisateur." : "Garde une note locale depuis un profil ou avec /midnightcord-contacts.",
            get buttons() { return open && foreground() ? [{ label: managerLabel, onPress: openManager }] : []; }
        },
        refresh
    };
}
