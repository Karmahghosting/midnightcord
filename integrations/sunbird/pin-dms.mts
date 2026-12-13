/*
 * Midnightcord port of PinDMs by Ven and Aria.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { readPrivateConversations } from "./private-dm-cache.mts";
import { isSnowflake } from "./portable-settings.mjs";
import {
    categoryName, defaultCategory, encodePinDmsBackup, maxCategories, maxName, maxPinDmsBackupBytes, maxPins,
    projectCloudPinDms, readCloudPinDmsSetting, readPinDmsBackup, readPinDmsCategories as readCategories,
    type PinCategory as Category, type SunbirdPinDmsCloudStore, withClassicPinDmsIds
} from "./pin-dms-archive.mts";

type Details = { name: string; last: string; };
type Scope = { account: string; channel: string | undefined; guild: string | undefined; };
type Order = "0" | "1";
type Button = { label: string; onPress(): void; };
type Section = { type: "text"; text: string; } | { type: "buttons"; title?: string; buttons: Button[]; }
    | { type: "input"; label: string; initial: string; maxLength: number; onSubmit(text: string): void; };
type Page = { revoke(): void; };
type SettingsButton = { type: "button"; title: string; onPress(): void; };
type SaveResult = "saved" | "cancelled" | "exists" | "invalid-location" | "unavailable" | "failed";
type Destination =
    | { type: "home"; }
    | { type: "category"; index: number; offset: number; }
    | { type: "name"; index?: number; }
    | { type: "remove"; index: number; }
    | { type: "manage"; index: number; id: string; offset: number; }
    | { type: "move"; id: string; source?: number; };

interface Host {
    storage?: { get(key: string): unknown; set(key: string, value: unknown): void; };
    stores?: { sql<T>(query: string, ...args: string[]): Promise<T[]>; };
    settings: { define(schema: {
        pinDmsEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
        pinDmsPinOrder: { type: "select"; title: string; default: Order; options: { label: string; value: Order; }[]; onChange(): void; };
        pinDmsOpen: SettingsButton;
        pinDmsImport?: SettingsButton;
        pinDmsExport?: SettingsButton;
        pinDmsCloud?: SettingsButton;
        pinDmsCloudSend?: SettingsButton;
    }): { readonly pinDmsEnabled: boolean; readonly pinDmsPinOrder: Order; }; };
    ui: {
        currentPlace?(): { channelId?: string | null; guildId?: string | null; currentUserId?: string | null; };
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        chooseLocalFile?(options: { maxBytes: number; }): Promise<Uint8Array | null>;
        offerFileDownload?(file: { filename: string; data: Uint8Array; }): Promise<SaveResult>;
        showSheet?(sheet: { title: string; text: string; options: string[]; }): Promise<number>;
        supportsRevocablePageOnClose?: boolean;
        supportsRevocablePageInput?: boolean;
        openUrl?(url: string): void;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Conversations épinglées";
const openLabel = "Gérer les conversations épinglées";
const importLabel = "Importer mes conversations épinglées";
const exportLabel = "Sauvegarder mes conversations épinglées";
const cloudLabel = "Recevoir mes épingles depuis le Cloud";
const sendLabel = "Envoyer mes catégories épinglées vers le Cloud";
const prefix = "midnightcord.pin-dms.v1:";
const cloudPrefix = "midnightcord.pin-dms.cloud-receive.v1:";
const sendPrefix = "midnightcord.pin-dms.cloud-send.v1:";
const unavailable = "Cette conversation n’est plus disponible dans le cache du compte actif.";
const pageSize = 6;
const home: Destination = { type: "home" };

function tabOrder(left: Details | undefined, right: Details | undefined) {
    const a = left?.last ?? "";
    const b = right?.last ?? "";
    return b.length - a.length || (a === b ? 0 : a < b ? 1 : -1);
}

export function registerPinDms(host: Host, defaults: { enabled?: boolean; pinOrder?: number; } = {}) {
    const { ui, stores, storage } = host;
    if (ui.supportsRevocablePageOnClose !== true || typeof ui.currentPlace !== "function" || typeof ui.openRevocablePage !== "function"
        || typeof ui.openUrl !== "function" || typeof stores?.sql !== "function" || typeof storage?.get !== "function"
        || typeof storage.set !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const getPlace = ui.currentPlace.bind(ui);
    const openPage = ui.openRevocablePage.bind(ui);
    const openUrl = ui.openUrl.bind(ui);
    const get = storage.get.bind(storage);
    const set = storage.set.bind(storage);
    const confirmArchive = ui.showSheet?.bind(ui);
    const chooseArchive = confirmArchive && ui.chooseLocalFile?.bind(ui);
    const saveArchive = confirmArchive && ui.offerFileDownload?.bind(ui);
    const cache = stores;
    let active = true;
    let trackedAccount: string | null | undefined;
    let page: { handle?: Page; } | undefined;
    let task: object | undefined;
    const settings = host.settings.define({
        pinDmsEnabled: { type: "switch", title, default: defaults.enabled === true, onChange: invalidate },
        pinDmsPinOrder: {
            type: "select", title: "Ordre des conversations épinglées", default: defaults.pinOrder === 1 ? "1" : "0",
            options: [{ label: "Dernier message", value: "0" }, { label: "Ordre manuel", value: "1" }], onChange: invalidate
        },
        pinDmsOpen: { type: "button", title: openLabel, onPress: browse },
        ...(chooseArchive && { pinDmsImport: { type: "button", title: importLabel, onPress: importPins } }),
        ...(saveArchive && { pinDmsExport: { type: "button", title: exportLabel, onPress: exportPins } }),
        ...(confirmArchive && {
            pinDmsCloud: { type: "button", title: cloudLabel, onPress: () => configureCloud("receive") },
            pinDmsCloudSend: { type: "button", title: sendLabel, onPress: () => configureCloud("send") }
        })
    });

    function capture(): Scope | undefined {
        if (!active || settings.pinDmsEnabled !== true) return;
        try {
            const { currentUserId, channelId, guildId } = getPlace();
            if (isSnowflake(currentUserId) && (trackedAccount === undefined || trackedAccount === currentUserId) && (guildId == null || isSnowflake(guildId))) {
                return { account: currentUserId, channel: isSnowflake(channelId) ? channelId : undefined, guild: guildId ?? undefined };
            }
        } catch { }
    }

    function sameScope(scope: Scope) {
        const here = capture();
        return here?.account === scope.account && here.channel === scope.channel && here.guild === scope.guild;
    }

    function revoke() {
        const previous = page;
        page = undefined;
        try { previous?.handle?.revoke(); } catch { }
    }

    function invalidate() { task = undefined; revoke(); }
    function note(text: string) { try { ui.toast?.(text); } catch { } }

    function run(scope: Scope, action: (valid: () => boolean) => Promise<void>, owner = page) {
        if (task || !sameScope(scope) || owner !== page) return;
        const ticket = task = {};
        const valid = () => task === ticket && owner === page && sameScope(scope);
        void action(valid).catch(() => {
            if (valid()) note("Impossible de vérifier ou d’enregistrer les conversations épinglées.");
        }).finally(() => { if (task === ticket) task = undefined; });
    }

    async function load(scope: Scope, categories: Category[], destination: Destination, valid: () => boolean) {
        let ids: string[] = [];
        if (destination.type === "home" && !scope.guild && scope.channel) ids = [scope.channel];
        if (destination.type === "category") ids = categories[destination.index].ids;
        if (destination.type === "manage") ids = [destination.id];
        const names = await readPrivateConversations(cache, scope.account, ids);
        if (valid()) render(scope, categories, destination, names);
    }

    function browse() {
        const scope = capture();
        if (scope) run(scope, async valid => load(scope, readCategories(get(prefix + scope.account)), home, valid));
    }

    function consent(accountId: string, keyPrefix: string) {
        try { return capture()?.account === accountId && get(keyPrefix + accountId) === true; }
        catch { return false; }
    }

    function receiveCategories(accountId: string, next: string) {
        if (capture()?.account !== accountId) return;
        const incoming = readCloudPinDmsSetting(next);
        if (!incoming) return;
        try {
            const [uncategorized] = readCategories(get(prefix + accountId));
            return readCategories([uncategorized, ...incoming.categories.slice(1)]);
        } catch { }
    }

    const cloudPins: SunbirdPinDmsCloudStore = {
        read(accountId) {
            if (capture()?.account !== accountId) return;
            try { return projectCloudPinDms(readCategories(get(prefix + accountId)), accountId); } catch { }
        },
        acceptsAutomaticReceive: accountId => consent(accountId, cloudPrefix),
        acceptsAutomaticSend: accountId => consent(accountId, sendPrefix),
        canApply: (accountId, next) => Boolean(receiveCategories(accountId, next)),
        compareAndSet(accountId, previous, next) {
            if (cloudPins.read(accountId) !== previous) return false;
            const categories = receiveCategories(accountId, next);
            if (!categories || capture()?.account !== accountId) return false;
            try {
                set(prefix + accountId, categories);
                if (cloudPins.read(accountId) !== next) return false;
                invalidate();
                return true;
            } catch { return false; }
        }
    };

    function configureCloud(direction: "receive" | "send") {
        const scope = capture();
        if (!scope || !confirmArchive) return;
        run(scope, async valid => {
            const sending = direction === "send";
            const key = (sending ? sendPrefix : cloudPrefix) + scope.account;
            const enabled = get(key) === true;
            const text = sending
                ? (enabled ? "Arrêter l’envoi automatique ? La dernière sauvegarde Cloud est conservée."
                    : "Envoyer les catégories nommées et leurs épingles au Cloud chiffré du compte actif ? Les épingles sans catégorie restent sur cet appareil. Active aussi l’envoi des réglages dans le Cloud Midnightcord.")
                : (enabled ? "Arrêter la réception automatique sur cet appareil ? Les épingles locales sont conservées."
                    : "Recevoir automatiquement les catégories sauvegardées dans le Cloud pour ce compte Discord ? Active aussi la réception des réglages dans le Cloud Midnightcord. Les épingles sans catégorie et les modifications locales en conflit restent en place.");
            const action = sending ? (enabled ? "Arrêter l’envoi" : "Activer l’envoi")
                : (enabled ? "Arrêter la réception" : "Activer la réception");
            const answer = await confirmArchive({
                title: sending ? sendLabel : cloudLabel, text, options: [action, "Annuler"]
            });
            if (answer !== 0 || !valid() || (get(key) === true) !== enabled) return;
            if (sending && !enabled) {
                const pinsKey = prefix + scope.account;
                const prior = readCategories(get(pinsKey));
                const stamped = withClassicPinDmsIds(prior, scope.account);
                if (JSON.stringify(prior) !== JSON.stringify(stamped)) {
                    set(pinsKey, stamped);
                    if (JSON.stringify(readCategories(get(pinsKey))) !== JSON.stringify(stamped)) return;
                    revoke();
                }
            }
            set(key, !enabled);
            if (get(key) === !enabled) {
                if (sending) note(enabled ? "Envoi automatique des épingles arrêté." : "Envoi automatique des épingles activé pour ce compte.");
                else note(enabled ? "Réception automatique des épingles arrêtée." : "Réception automatique des épingles activée pour ce compte.");
            }
        });
    }

    function importPins() {
        const scope = capture();
        if (!scope || !chooseArchive || !confirmArchive) return;
        const key = prefix + scope.account;
        run(scope, async valid => {
            const snapshot = JSON.stringify(readCategories(get(key)));
            await readPrivateConversations(cache, scope.account, []);
            if (!valid()) return;
            const data = await chooseArchive({ maxBytes: maxPinDmsBackupBytes });
            if (!data) return;
            let categories: Category[];
            try {
                if (!valid()) return;
                categories = readPinDmsBackup(data, scope.account);
            } catch {
                return note("Choisis un export PinDMs de ce compte, avec au plus sept catégories nommées et 48 épingles.");
            } finally { data.fill(0); }
            const ids = categories.flatMap(category => category.ids);
            const verified = await readPrivateConversations(cache, scope.account, ids);
            if (!valid()) return;
            const named = categories.length - 1;
            const result = await confirmArchive({
                title: importLabel,
                text: `Remplacer les épingles et les catégories locales par cette sauvegarde de ${named} ${named === 1 ? "catégorie" : "catégories"} `
                    + `et ${ids.length} ${ids.length === 1 ? "conversation" : "conversations"} ?`
                    + (verified.size < ids.length ? `\nÉpingles indisponibles pour le moment · ${ids.length - verified.size}` : ""),
                options: ["Remplacer mes épingles locales", "Annuler"]
            });
            if (result !== 0 || !valid()) return;
            await readPrivateConversations(cache, scope.account, []);
            if (!valid()) return;
            if (JSON.stringify(readCategories(get(key))) !== snapshot) return note("Les épingles locales ont changé. Relance l’import.");
            set(key, categories);
            note("Conversations épinglées importées.");
            await load(scope, categories, home, valid);
        });
    }

    function exportPins() {
        const scope = capture();
        if (!scope || !saveArchive || !confirmArchive) return;
        const key = prefix + scope.account;
        run(scope, async valid => {
            await readPrivateConversations(cache, scope.account, []);
            if (!valid()) return;
            const categories = readCategories(get(key));
            const snapshot = JSON.stringify(categories);
            const result = await confirmArchive({
                title: exportLabel,
                text: "Enregistrer les catégories et les identifiants des conversations épinglées du compte actif dans un fichier JSON local.",
                options: ["Continuer vers l’enregistrement", "Annuler"]
            });
            if (result !== 0 || !valid()) return;
            await readPrivateConversations(cache, scope.account, []);
            if (!valid()) return;
            if (JSON.stringify(readCategories(get(key))) !== snapshot) return note("Les épingles locales ont changé. Relance la sauvegarde.");
            const data = encodePinDmsBackup(categories, scope.account);
            if (!data) return note("Impossible de préparer la sauvegarde PinDMs.");
            try {
                const saved = await saveArchive({ filename: "midnightcord-epingles-dm.json", data });
                if (!valid() || saved === "cancelled") return;
                if (saved === "saved") note("Conversations épinglées sauvegardées.");
                else if (saved === "exists") note("Le fichier existe déjà. Choisis un autre nom.");
                else note("Impossible d’enregistrer la sauvegarde PinDMs.");
            } finally { data.fill(0); }
        });
    }

    function render(scope: Scope, categories: Category[], destination: Destination, names: Map<string, Details>) {
        revoke();
        const view: NonNullable<typeof page> = page = {};
        const here = () => {
            if (page !== view) return false;
            if (sameScope(scope)) return !task;
            invalidate();
            return false;
        };
        const categoryLabel = (index: number) => categories[index].name ?? defaultCategory;
        const button = (label: string, onPress: () => void): Button => ({ label, onPress() { if (here()) onPress(); } });
        const go = (to: Destination) => run(scope, valid => load(scope, categories, to, valid), view);
        const back = (to: Destination = home) => button("Retour", () => go(to));
        const categoryPage = (index: number, offset = 0): Destination => ({ type: "category", index, offset });
        const save = async (next: Category[], to: Destination, valid: () => boolean) => {
            if (!valid()) return;
            const validated = readCategories(next);
            const stored = consent(scope.account, sendPrefix) ? withClassicPinDmsIds(validated, scope.account) : validated;
            set(prefix + scope.account, stored);
            await load(scope, stored, to, valid);
        };
        const change = (next: Category[], to: Destination) => run(scope, valid => save(next, to, valid), view);
        const replace = (index: number, category: Category) => categories.map((item, position) => position === index ? category : item);
        const unpin = (id: string) => categories.map(category => ({ ...category, ids: category.ids.filter(pin => pin !== id) }));
        const verify = (id: string, action: (valid: () => boolean) => Promise<void>) => run(scope, async valid => {
            const checked = await readPrivateConversations(cache, scope.account, [id]);
            if (!valid()) return;
            if (!checked.has(id)) return note(unavailable);
            await action(valid);
        }, view);
        const sections: Section[] = [];
        if (destination.type === "home") {
            const id = scope.channel;
            const canPin = id && names.has(id);
            const buttons: Button[] = [];
            if (canPin) {
                if (categories.some(category => category.ids.includes(id))) buttons.push(button("Désépingler la conversation ouverte", () =>
                    verify(id, valid => save(unpin(id), home, valid))));
                else buttons.push(button("Épingler la conversation ouverte", () => {
                    if (categories.reduce((count, category) => count + category.ids.length, 0) >= maxPins) return note("Tu as atteint la limite de 48 conversations épinglées.");
                    if (categories.length > 1) return go({ type: "move", id });
                    verify(id, valid => save(replace(0, { name: null, ids: [...categories[0].ids, id] }), categoryPage(0), valid));
                }));
            }
            if (ui.supportsRevocablePageInput === true && categories.length < maxCategories) {
                buttons.push(button("Créer une catégorie", () => go({ type: "name" })));
            }
            if (chooseArchive) buttons.push(button(importLabel, importPins));
            if (saveArchive) buttons.push(button(exportLabel, exportPins));
            if (buttons.length) sections.push({ type: "buttons", buttons });
            for (const [index, category] of categories.entries()) {
                if (index === 0 && !category.ids.length) continue;
                sections.push({ type: "buttons", buttons: [button(categoryLabel(index) + " · " + category.ids.length, () => go(categoryPage(index)))] });
            }
            if (categories.every(category => category.ids.length === 0)) sections.push({ type: "text", text: "Aucune conversation épinglée." });
        } else if (destination.type === "category") {
            const { index } = destination;
            const ids = [...categories[index].ids];
            if (settings.pinDmsPinOrder === "0") ids.sort((left, right) => tabOrder(names.get(left), names.get(right)));
            const offset = Math.min(destination.offset, Math.max(0, Math.ceil(ids.length / pageSize) - 1) * pageSize);
            const buttons = [back()];
            if (index > 0) {
                if (ui.supportsRevocablePageInput === true) buttons.push(button("Renommer", () => go({ type: "name", index })));
                function moveCategory(target: number) {
                    const next = [...categories];
                    [next[index], next[target]] = [next[target], next[index]];
                    change(next, categoryPage(target, offset));
                }
                if (index > 1) buttons.push(button("Monter la catégorie", () => moveCategory(index - 1)));
                if (index + 1 < categories.length) buttons.push(button("Descendre la catégorie", () => moveCategory(index + 1)));
                buttons.push(button("Supprimer", () => go({ type: "remove", index })));
            }
            sections.push({ type: "buttons", title: categoryLabel(index), buttons });
            for (const id of ids.slice(offset, offset + pageSize)) {
                const name = names.get(id)?.name;
                const actions = [button("Gérer", () => go({ type: "manage", index, id, offset }))];
                if (name) actions.unshift(button("Ouvrir", () => verify(id, async valid => {
                    if (!valid()) return;
                    openUrl("discord://-/channels/@me/" + id);
                    invalidate();
                })));
                sections.push({ type: "buttons", title: name ?? "Conversation indisponible", buttons: actions });
            }
            const nav: Button[] = [];
            if (offset > 0) nav.push(button("Précédente", () => go(categoryPage(index, offset - pageSize))));
            if (offset + pageSize < ids.length) nav.push(button("Suivante", () => go(categoryPage(index, offset + pageSize))));
            if (nav.length) sections.push({ type: "buttons", buttons: nav });
        } else if (destination.type === "manage") {
            const { id, index, offset } = destination;
            const category = categories[index];
            const position = category.ids.indexOf(id);
            const buttons = [back(categoryPage(index, offset)), button("Désépingler", () => change(unpin(id), categoryPage(index, offset)))];
            if (names.has(id) && categories.length > 1) buttons.push(button("Déplacer vers une catégorie", () => go({ type: "move", id, source: index })));
            if (settings.pinDmsPinOrder === "1") {
                function move(to: number) {
                    const ids = [...category.ids];
                    [ids[position], ids[to]] = [ids[to], ids[position]];
                    change(replace(index, { ...category, ids }), categoryPage(index, offset));
                }
                if (position > 0) buttons.push(button("Déplacer avant", () => move(position - 1)));
                if (position < category.ids.length - 1) buttons.push(button("Déplacer après", () => move(position + 1)));
            }
            sections.push({ type: "buttons", title: names.get(id)?.name ?? "Conversation indisponible", buttons });
        } else if (destination.type === "move") {
            const { id, source } = destination;
            const buttons = [back(source === undefined ? home : categoryPage(source))];
            for (const [index, category] of categories.entries()) {
                if (index === source) continue;
                buttons.push(button(categoryLabel(index), () => verify(id, valid => {
                    const next = unpin(id);
                    next[index] = { ...category, ids: [...next[index].ids, id] };
                    return save(next, categoryPage(index), valid);
                })));
            }
            sections.push({ type: "buttons", title: "Choisir une catégorie", buttons });
        } else if (destination.type === "name") {
            const { index } = destination;
            sections.push({ type: "input", label: "Nom de la catégorie", initial: index === undefined ? "" : categoryLabel(index), maxLength: maxName,
                onSubmit(input) {
                    if (!here()) return;
                    const name = categoryName(input);
                    if (!name || categories.some((category, position) => position !== index && category.name?.toLowerCase() === name.toLowerCase())) {
                        return note("Choisis un nom de catégorie valide et unique.");
                    }
                    if (index === undefined) change([...categories, { name, ids: [] }], categoryPage(categories.length));
                    else change(replace(index, { ...categories[index], name }), categoryPage(index));
                }
            }, { type: "buttons", buttons: [back(index === undefined ? home : categoryPage(index))] });
        } else {
            const { index } = destination;
            sections.push({ type: "text", text: "Les conversations épinglées seront déplacées vers « Sans catégorie »." },
                { type: "buttons", title: categoryLabel(index), buttons: [back(categoryPage(index)), button("Supprimer cette catégorie", () => {
                    const next = categories.filter((_category, position) => position !== index);
                    next[0] = { name: null, ids: [...next[0].ids, ...categories[index].ids] };
                    change(next, home);
                })] });
        }
        try {
            const handle = openPage({ title, sections, onClose() { if (page === view) invalidate(); } });
            if (page === view && sameScope(scope)) view.handle = handle;
            else handle.revoke();
        } catch { if (page === view) { invalidate(); note("Impossible d’afficher les conversations épinglées."); } }
    }

    host.onAccountSwitch(account => { trackedAccount = account; invalidate(); });
    host.onUnload(() => { active = false; invalidate(); });
    return { title, description: "Épingle et classe tes conversations privées depuis Midnightcord.", cloudPins,
        get buttons() { return capture() ? [{ label: openLabel, onPress: browse }] : []; }
    };
}
