/*
 * Midnightcord port of the profile image presets from ProfileSets.
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";
import {
    maxProfileSetsFileBytes, maxProfileSetsNameLength, normalizeProfileSetsName, parseProfileSetsImport,
    profileSetsClassicExport, profileSetsNameKey, validateProfileSets, validateProfileSetsImage,
    type ProfileSetsImagePreset as ProfileSet
} from "./profile-sets-import.mts";

type ImageField = "avatar" | "banner";
type Response = { status: number; ok: boolean; text(): string; };
type Button = { label: string; onPress(): void; danger?: boolean; };
type Section = { type: "text"; text: string; title?: string; }
    | { type: "buttons"; title?: string; buttons: Button[]; }
    | { type: "input"; label: string; initial: string; maxLength: number; onSubmit(text: string): void; };
type View = { account: string; presets: ProfileSet[]; handle?: { revoke(): void; }; };
type Confirmation = { title: string; text: string; options: string[]; };
type SaveResult = "saved" | "cancelled" | "exists" | "invalid-location" | "unavailable" | "failed";

interface Host {
    discord?: {
        getForForeground?(account: string, path: string): Promise<Response>;
        patchForForeground?(account: string, path: string, body: Partial<Record<ImageField, string>>): Promise<Response>;
    };
    settings: { define(schema: { profileSetsOpen: { type: "button"; title: string; onPress(): void; }; }): unknown; };
    storage?: { get(key: string): unknown; set(key: string, value: unknown): void; };
    ui: {
        supportsRevocablePageOnClose?: true;
        supportsRevocablePageInput?: true;
        currentPlace?(): { currentUserId?: string | null; };
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): { revoke(): void; };
        chooseLocalFile?(options: { maxBytes: number; }): Promise<Uint8Array | null>;
        offerFileDownload?(file: { filename: string; data: Uint8Array; }): Promise<SaveResult>;
        showSheet?(options: Confirmation): Promise<number>;
        toast?(message: string): void;
    };
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Profils d’images enregistrés";
const localPrefix = "midnightcord.profile-images.v1:";
const path = "/users/@me";
const validHash = /^(?:a_)?[a-f0-9]{32}(?![\s\S])/u;
const imageFields = { avatar: "Avatar", banner: "Bannière" } as const;

function imageOnProfile(response: Response, account: string, field: ImageField) {
    if (!response.ok || response.status !== 200) return;
    const text = response.text();
    if (typeof text !== "string" || text.length > 65_536) return;
    const result = JSON.parse(text);
    if (!result || typeof result !== "object" || Array.isArray(result) || result.id !== account || !Object.hasOwn(result, field)) return;
    const hash = result[field];
    if (hash === null || (typeof hash === "string" && validHash.test(hash))) return hash as string | null;
}

function mergePresets(existing: ProfileSet[], incoming: ProfileSet[]) {
    const presets = new Map(existing.map(item => [profileSetsNameKey(item.name), item]));
    for (const item of incoming) presets.set(profileSetsNameKey(item.name), item);
    return validateProfileSets([...presets.values()]);
}

export function registerProfileSets(host: Host) {
    const { discord, storage, ui } = host;
    if (typeof discord?.getForForeground !== "function" || typeof discord.patchForForeground !== "function"
        || typeof storage?.get !== "function" || typeof storage.set !== "function"
        || typeof ui.currentPlace !== "function" || ui.supportsRevocablePageOnClose !== true
        || typeof ui.openRevocablePage !== "function" || typeof ui.chooseLocalFile !== "function"
        || typeof ui.showSheet !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const get = discord.getForForeground.bind(discord);
    const patch = discord.patchForForeground.bind(discord);
    const read = storage.get.bind(storage);
    const save = storage.set.bind(storage);
    const place = ui.currentPlace.bind(ui);
    const chooseFile = ui.chooseLocalFile.bind(ui);
    const offerFile = typeof ui.offerFileDownload === "function" ? ui.offerFileDownload.bind(ui) : undefined;
    const supportsNameEdit = ui.supportsRevocablePageInput === true;
    const confirm = ui.showSheet.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    let active = true;
    let expectedAccount: string | null | undefined;
    let view: View | undefined;
    let pending: object | undefined;
    let applying = false;
    let fileDialogOpen = false;

    function account() {
        if (!active) return;
        try {
            const id = place()?.currentUserId;
            if (isSnowflake(id) && (expectedAccount === undefined || id === expectedAccount)) return id;
        } catch { }
    }

    function notice(message: string) { try { ui.toast?.(message); } catch { } }

    function clear() {
        const previous = view;
        view = undefined;
        pending = undefined;
        try { previous?.handle?.revoke(); } catch { }
    }

    function current(selected: View) { return view === selected && account() === selected.account; }

    function run(selected: View, action: (isCurrent: () => boolean) => Promise<void>, failure: string) {
        if (applying || pending || !current(selected)) return;
        const ticket = pending = {};
        const isCurrent = () => current(selected) && pending === ticket;
        void action(isCurrent).catch(() => { if (isCurrent()) notice(failure); })
            .finally(() => { if (pending === ticket) pending = undefined; });
    }

    function readPresets(owner: string) {
        const raw = read(localPrefix + owner);
        return raw === undefined ? [] : validateProfileSets(raw);
    }

    function render(owner: string, presets: ProfileSet[], selected?: ProfileSet, renaming = false) {
        clear();
        if (account() !== owner) return;
        const next: View = view = { account: owner, presets };
        const button = (label: string, onPress: () => void, danger?: boolean): Button => ({
            label, onPress() { if (current(next) && !pending && !applying) onPress(); }, ...(danger && { danger: true })
        });
        const sections: Section[] = [];
        if (selected && renaming && supportsNameEdit) {
            sections.push({
                type: "input", label: "Nouveau nom du profil", initial: selected.name, maxLength: maxProfileSetsNameLength,
                onSubmit(text) { renamePreset(next, selected, text); }
            }, {
                type: "buttons", buttons: [button("Annuler", () => render(owner, presets, selected))]
            });
        } else if (selected) {
            sections.push({ type: "text", text: "Choisis l’image à appliquer à ton profil Discord global." });
            const images = (Object.keys(imageFields) as ImageField[]).flatMap(field => selected[field]
                ? [button("Appliquer " + (field === "avatar" ? "l’avatar" : "la bannière"), () => applyImage(next, selected, field))]
                : []);
            sections.push({ type: "buttons", buttons: [
                ...images,
                ...(supportsNameEdit ? [button("Renommer ce profil", () => render(owner, presets, selected, true))] : []),
                button("Retirer ce profil", () => removePreset(next, selected), true),
                button("Retour", () => render(owner, presets))
            ] });
        } else {
            if (!presets.length) sections.push({ type: "text", text: "Aucun profil d’images sur cet appareil." });
            sections.push({ type: "buttons", buttons: [
                ...presets.map(preset => button(preset.name, () => render(owner, presets, preset))),
                button("Importer des profils Classic", () => importPresets(next)),
                ...(offerFile && presets.length ? [button("Exporter les profils d’images", () => exportPresets(next))] : [])
            ] });
        }
        try {
            const handle = open({ title: selected?.name ?? title, sections, onClose() {
                if (view === next) { view = undefined; pending = undefined; }
            } });
            if (current(next)) next.handle = handle;
            else handle.revoke();
        } catch { if (view === next) { clear(); notice("Impossible d’afficher les profils d’images."); } }
    }

    function importPresets(selected: View) {
        if (fileDialogOpen) return;
        run(selected, async isCurrent => {
            let file: Uint8Array | null;
            fileDialogOpen = true;
            try { file = await chooseFile({ maxBytes: maxProfileSetsFileBytes }); } finally { fileDialogOpen = false; }
            if (!file) return;
            let incoming: ProfileSet[] | undefined;
            try {
                if (!isCurrent()) return;
                incoming = parseProfileSetsImport(file);
            } finally { file.fill(0); }
            if (!incoming?.length) return notice("L’export ne contient pas de profils avec une image compatible.");
            const existing = selected.presets;
            const choice = await confirm({
                title: "Importer les profils d’images ?",
                text: "Les avatars et bannières restent sur cet appareil. La fusion remplace les profils de même nom. Choisis ensuite les images à appliquer.",
                options: existing.length ? ["Fusionner", "Remplacer la collection", "Annuler"] : ["Importer", "Annuler"]
            });
            if (!isCurrent() || (choice !== 0 && !(choice === 1 && existing.length))) return;
            const result = choice === 1 ? incoming : mergePresets(existing, incoming);
            if (!result) return notice("La collection est trop volumineuse. Retire quelques profils ou remplace la collection.");
            save(localPrefix + selected.account, result);
            render(selected.account, result);
        }, "Impossible d’importer les profils d’images.");
    }

    function exportPresets(selected: View) {
        if (!offerFile || fileDialogOpen) return;
        run(selected, async isCurrent => {
            const presets = readPresets(selected.account);
            if (!isCurrent()) return;
            if (!presets) return notice("Impossible de relire les profils d’images de ce compte.");
            if (!presets.length) return notice("Aucun profil d’images à exporter.");
            const bytes = profileSetsClassicExport(presets);
            if (!bytes) return notice("Les images enregistrées ne peuvent pas être exportées.");
            try {
                if (!isCurrent()) return;
                fileDialogOpen = true;
                const result = await offerFile({ filename: "profile-presets-midnightcord.json", data: bytes });
                if (!isCurrent() || result === "cancelled") return;
                if (result === "saved") notice("Profils d’images exportés.");
                else if (result === "exists") notice("Le fichier existe déjà. Choisis un autre nom.");
                else notice("Impossible d’enregistrer l’export des profils d’images.");
            } finally {
                fileDialogOpen = false;
                bytes.fill(0);
            }
        }, "Impossible d’exporter les profils d’images.");
    }

    function renamePreset(selected: View, previous: ProfileSet, text: string) {
        run(selected, async isCurrent => {
            const name = normalizeProfileSetsName(text);
            if (!name) return notice("Entre un nom de profil valide de 64 caractères maximum.");
            const stored = readPresets(selected.account);
            if (!isCurrent()) return;
            if (!stored) return notice("Impossible de relire les profils d’images de ce compte.");
            const latest = [...stored];
            const index = latest.findIndex(item =>
                item.name === previous.name && item.avatar === previous.avatar && item.banner === previous.banner);
            if (index < 0) return notice("Ce profil enregistré a changé. Rouvre la liste avant de le renommer.");
            const key = profileSetsNameKey(name);
            if (latest.some((item, position) => position !== index && profileSetsNameKey(item.name) === key)) {
                return notice("Un profil porte déjà ce nom.");
            }
            const renamed = { ...latest[index], name };
            if (name !== previous.name) {
                latest.splice(index, 1, renamed);
                save(localPrefix + selected.account, latest);
                if (isCurrent()) notice("Profil renommé.");
            }
            if (isCurrent()) render(selected.account, latest, renamed);
        }, "Impossible de renommer le profil enregistré.");
    }

    function removePreset(selected: View, preset: ProfileSet) {
        run(selected, async isCurrent => {
            const choice = await confirm({
                title: "Retirer le profil enregistré ?", text: preset.name,
                options: ["Retirer", "Annuler"]
            });
            if (!isCurrent() || choice !== 0) return;
            const presets = selected.presets.filter(item => item !== preset);
            save(localPrefix + selected.account, presets);
            render(selected.account, presets);
        }, "Impossible de retirer le profil enregistré.");
    }

    function applyImage(selected: View, preset: ProfileSet, field: ImageField) {
        const value = preset[field];
        if (!value) return;
        run(selected, async isCurrent => {
            const owner = selected.account;
            const expected = imageOnProfile(await get(owner, path), owner, field);
            if (!isCurrent()) return;
            if (expected === undefined) return notice("Impossible de vérifier l’image de ton profil Discord.");
            const choice = await confirm({
                title: "Remplacer l’image de ton profil Discord ?",
                text: imageFields[field] + " · " + preset.name + ". Cette image sera visible sur ton profil global.",
                options: ["Appliquer l’image", "Annuler"]
            });
            if (!isCurrent() || choice !== 0) return;
            const latest = imageOnProfile(await get(owner, path), owner, field);
            if (!isCurrent()) return;
            if (latest !== expected) return notice("Ton profil a changé. Ouvre à nouveau ce profil enregistré.");
            if (!validateProfileSetsImage(value)) return notice("L’image enregistrée ne peut pas être appliquée.");
            applying = true;
            try {
                const response = await patch(owner, path, { [field]: value });
                if (!isCurrent()) return;
                if (response.status === 429) return notice("Discord limite les changements de profil. Réessaie dans un moment.");
                const updated = imageOnProfile(response, owner, field);
                if (typeof updated !== "string") return notice("Discord n’a pas confirmé le changement d’image.");
                notice(field === "avatar" ? "Avatar mis à jour sur ton profil Discord." : "Bannière mise à jour sur ton profil Discord.");
            } finally { applying = false; }
        }, "Impossible d’appliquer l’image au profil Discord.");
    }

    host.settings.define({
        profileSetsOpen: { type: "button", title: "Gérer mes profils d’images", onPress() {
            if (pending || applying) return;
            const owner = account();
            if (!owner) return notice("Compte Discord actif indisponible.");
            try {
                const presets = readPresets(owner);
                if (!presets) return notice("Impossible de relire les profils d’images de ce compte.");
                render(owner, presets);
            } catch { notice("Impossible de relire les profils d’images de ce compte."); }
        } }
    });
    host.onAccountSwitch(owner => { expectedAccount = owner; clear(); });
    host.onUnload(() => { active = false; clear(); });
    return { title };
}
