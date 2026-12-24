/*
 * Midnightcord port of the profile image presets from ProfileSets.
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { allowsForegroundPatch, sunbirdAccountLocation } from "./command-account.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { parseProfileSetsArchive } from "./profile-sets-archive.mts";
import { serverProfileSets } from "./profile-sets-server.mts";
import {
    encodeProfileSetsImage, maxProfileSetsFileBytes, maxProfileSetsImageBytes, maxProfileSetsNameLength, maxProfileSetsPresets,
    normalizeProfileSetsName, parseProfileSetsImport, readClassicProfileSets,
    profileSetsClassicExport, profileSetsNameKey, validateProfileSets, validateProfileSetsImage,
    type ProfileSetsImagePreset as ProfileSet
} from "./profile-sets-import.mts";

type ImageField = "avatar" | "banner";
type CaptureImage = { field: ImageField; hash: string; format: "png" | "gif"; url: string; };
export type ProfileSetsResponse = { status: number; ok: boolean; text(): string; };
type Button = { label: string; onPress(): void; danger?: boolean; };
type Section = { type: "text"; text: string; title?: string; }
    | { type: "buttons"; title?: string; buttons: Button[]; }
    | { type: "input"; label: string; initial: string; maxLength: number; onSubmit(text: string): void; };
export type ProfileSetsPage = { title: string; sections: Section[]; onClose(): void; };
type View = { account: string; presets: ProfileSet[]; handle?: { revoke(): void; }; };
type Confirmation = { title: string; text: string; options: string[]; };
type SaveResult = "saved" | "cancelled" | "exists" | "invalid-location" | "unavailable" | "failed";

type SettingsButton = { type: "button"; title: string; onPress(): void; };
type SettingsSwitch = { type: "switch"; title: string; default: boolean; onChange(): void; };

export interface ProfileSetsHost {
    discord?: {
        foregroundUser?(): string | null;
        getForForeground?(account: string, path: string): Promise<ProfileSetsResponse>;
        canPatchForForeground?(path: string): boolean;
        patchForForeground?(account: string, path: string, body: Partial<Record<ImageField | "nick" | "bio", string>>): Promise<ProfileSetsResponse>;
        patchGuildProfileForForeground?(account: string, guild: string, channel: string,
            body: Partial<Record<ImageField | "nick" | "bio", string>>): Promise<ProfileSetsResponse>;
    };
    settings: { define(schema: {
        profileSetsEnabled?: SettingsSwitch;
        profileSetsOpen: SettingsButton;
        profileSetsServerOpen?: SettingsButton;
    }): { readonly profileSetsEnabled?: boolean; } | void; };
    storage?: { get(key: string): unknown; set(key: string, value: unknown): void; };
    fetchBytes?(url: string, options: { maxBytes: number; }): Promise<{ status: number; body: Uint8Array; }>;
    supportsDiscordBannerBytes?: true;
    ui: {
        supportsRevocablePageOnClose?: true;
        supportsRevocablePageInput?: true;
        currentPlace?(): { currentUserId?: string | null; guildId?: string | null; channelId?: string | null; };
        openRevocablePage?(options: ProfileSetsPage): { revoke(): void; };
        chooseLocalFile?(options: { maxBytes: number; }): Promise<Uint8Array | null>;
        offerFileDownload?(file: { filename: string; data: Uint8Array; }): Promise<SaveResult>;
        showSheet?(options: Confirmation): Promise<number>;
        toast?(message: string): void;
        copy?(text: string): void;
    };
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Profils d’images enregistrés";
const localPrefix = "midnightcord.profile-images.v1:";
const path = "/users/@me";
const validHash = /^(?:a_)?[a-f0-9]{32}(?![\s\S])/u;
const imageFields = { avatar: "Avatar", banner: "Bannière" } as const;
// The foreground write API accepts at most 256 KiB of serialized JSON.
const maxProfilePatchBytes = 256 * 1024;

function ownProfile(response: ProfileSetsResponse, account: string): Record<string, unknown> | undefined {
    if (!response.ok || response.status !== 200) return;
    const text = response.text();
    if (typeof text !== "string" || text.length > 65_536) return;
    const result = JSON.parse(text);
    if (result && typeof result === "object" && !Array.isArray(result) && result.id === account) return result;
}

function imageHash(profile: Record<string, unknown>, field: ImageField) {
    if (!Object.hasOwn(profile, field)) return;
    const hash = profile[field];
    if (hash === null || (typeof hash === "string" && validHash.test(hash))) return hash as string | null;
}

function captureImage(profile: Record<string, unknown>, account: string, field: ImageField): CaptureImage | undefined {
    const hash = imageHash(profile, field);
    if (!hash) return;
    const format = hash.startsWith("a_") ? "gif" : "png";
    const segment = field === "avatar" ? "avatars" : "banners";
    const size = field === "avatar" ? "256" : "512";
    return { field, hash, format, url: `https://cdn.discordapp.com/${segment}/${account}/${hash}.${format}?size=${size}` };
}

function samePreset(current: ProfileSet | undefined, previous: ProfileSet) {
    return current?.name === previous.name && current.avatar === previous.avatar && current.banner === previous.banner;
}

function mergePresets(existing: ProfileSet[], incoming: ProfileSet[]) {
    const presets = new Map(existing.map(item => [profileSetsNameKey(item.name), item]));
    for (const item of incoming) presets.set(profileSetsNameKey(item.name), item);
    return validateProfileSets([...presets.values()]);
}

export function registerProfileSets(host: ProfileSetsHost, defaults?: { enabled?: boolean; }) {
    const { discord, storage, ui } = host;
    const accountLocation = sunbirdAccountLocation(host);
    if (typeof storage?.get !== "function" || typeof storage.set !== "function"
        || typeof accountLocation.currentPlace !== "function" || ui.supportsRevocablePageOnClose !== true
        || typeof ui.openRevocablePage !== "function" || typeof ui.chooseLocalFile !== "function"
        || typeof ui.showSheet !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const get = typeof discord?.getForForeground === "function" ? discord.getForForeground.bind(discord) : undefined;
    const patch = typeof discord?.patchForForeground === "function" && allowsForegroundPatch(discord, path)
        ? discord.patchForForeground.bind(discord) : undefined;
    const canApply = get !== undefined && patch !== undefined;
    const read = storage.get.bind(storage);
    const save = storage.set.bind(storage);
    const place = accountLocation.currentPlace.bind(accountLocation);
    const chooseFile = ui.chooseLocalFile.bind(ui);
    const offerFile = typeof ui.offerFileDownload === "function" ? ui.offerFileDownload.bind(ui) : undefined;
    const supportsNameEdit = ui.supportsRevocablePageInput === true;
    const readImage = typeof host.fetchBytes === "function" ? host.fetchBytes.bind(host) : undefined;
    const canReadImages = get !== undefined && readImage !== undefined;
    const canCapture = supportsNameEdit && canReadImages;
    const supportsBannerCapture = host.supportsDiscordBannerBytes === true;
    const confirm = ui.showSheet.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    let active = true;
    let expectedAccount: string | null | undefined;
    let view: View | undefined;
    let pending: object | undefined;
    let applying = false;
    let fileDialogOpen = false;

    function enabled() { return defaults === undefined || settings?.profileSetsEnabled === true; }

    function account() {
        if (!active || !enabled()) return;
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

    function render(owner: string, presets: ProfileSet[], selected?: ProfileSet, editor?: "rename" | "capture") {
        clear();
        if (account() !== owner) return;
        const next: View = view = { account: owner, presets };
        const button = (label: string, onPress: () => void, danger?: boolean): Button => ({
            label, onPress() { if (current(next) && !pending && !applying) onPress(); }, ...(danger && { danger: true })
        });
        const sections: Section[] = [];
        if (editor === "capture" && canCapture) {
            sections.push({
                type: "input", label: "Nom du profil à enregistrer", initial: "", maxLength: maxProfileSetsNameLength,
                onSubmit(text) { capturePreset(next, text); }
            }, {
                type: "buttons", buttons: [button("Annuler", () => render(owner, presets))]
            });
        } else if (selected && editor === "rename" && supportsNameEdit) {
            sections.push({
                type: "input", label: "Nouveau nom du profil", initial: selected.name, maxLength: maxProfileSetsNameLength,
                onSubmit(text) { renamePreset(next, selected, text); }
            }, {
                type: "buttons", buttons: [button("Annuler", () => render(owner, presets, selected))]
            });
        } else if (selected) {
            const fields = (Object.keys(imageFields) as ImageField[]).filter(field => selected[field]);
            sections.push({ type: "text", title: "Images enregistrées", text: fields.map(field => imageFields[field]).join("\n") });
            sections.push({ type: "buttons", buttons: [
                ...(canApply && fields.length === 2
                    ? [button("Appliquer l’avatar et la bannière", () => applyImages(next, selected, fields))]
                    : []),
                ...(canApply ? fields.map(field => button("Appliquer " + (field === "avatar" ? "l’avatar" : "la bannière"),
                    () => applyImages(next, selected, [field]))) : []),
                ...(canReadImages ? [button("Actualiser depuis mon profil Discord", () => capturePreset(next, selected.name, selected))] : []),
                ...(supportsNameEdit ? [button("Renommer ce profil", () => render(owner, presets, selected, "rename"))] : []),
                button("Retirer ce profil", () => removePreset(next, selected), true),
                button("Retour", () => render(owner, presets))
            ] });
            const position = presets.indexOf(selected);
            if (position >= 0 && presets.length > 1) sections.push({
                type: "buttons", title: "Ordre du profil", buttons: [
                    ...(position > 1 ? [button("Placer en tête", () => movePreset(next, selected, 0))] : []),
                    ...(position > 0 ? [button("Monter", () => movePreset(next, selected, position - 1))] : []),
                    ...(position < presets.length - 1 ? [button("Descendre", () => movePreset(next, selected, position + 1))] : [])
                ]
            });
        } else {
            if (!presets.length) sections.push({ type: "text", text: "Aucun profil d’images sur cet appareil." });
            sections.push({ type: "buttons", buttons: [
                ...presets.map(preset => button(preset.name, () => render(owner, presets, preset))),
                ...(canCapture ? [button("Enregistrer mes images actuelles", () => render(owner, presets, undefined, "capture"))] : []),
                button("Importer des profils Classic", () => importPresets(next)),
                ...(ui.copy ? [button("Reprendre les textes d’un profil Classic", () => readProfileText(next))] : []),
                button("Importer une archive SaveProfile", () => importPresets(next, true)),
                ...(offerFile && presets.length ? [button("Exporter les profils d’images", () => exportPresets(next))] : [])
            ] });
        }
        try {
            const handle = open({ title: editor === "capture" ? "Enregistrer mes images actuelles" : selected?.name ?? title, sections, onClose() {
                if (view === next) { view = undefined; pending = undefined; }
            } });
            if (current(next)) next.handle = handle;
            else handle.revoke();
        } catch { if (view === next) { clear(); notice("Impossible d’afficher les profils d’images."); } }
    }

    function presetsForCapture(owner: string, name: string, previous?: ProfileSet) {
        const presets = readPresets(owner);
        if (!presets) return notice("Impossible de relire les profils d’images de ce compte.");
        const key = profileSetsNameKey(name);
        const index = presets.findIndex(item => profileSetsNameKey(item.name) === key);
        if (previous) {
            if (!samePreset(presets[index], previous)) return notice("Le profil enregistré a changé. Ouvre-le à nouveau pour l’actualiser.");
            return { presets, index };
        }
        if (index >= 0) return notice("Un profil porte déjà ce nom.");
        if (presets.length >= maxProfileSetsPresets) return notice("Retire un profil enregistré avant d’en créer un autre.");
        return { presets, index: presets.length };
    }

    function capturePreset(selected: View, text: string, previous?: ProfileSet) {
        if (!get || !readImage) return;
        const read = readImage;
        const getProfile = get;
        run(selected, async isCurrent => {
            const name = normalizeProfileSetsName(text);
            if (!name) return notice("Entre un nom de profil valide de 64 caractères maximum.");
            const owner = selected.account;
            if (!presetsForCapture(owner, name, previous)) return;
            const profile = ownProfile(await getProfile(owner, path), owner);
            if (!isCurrent()) return;
            if (!profile) return notice("Impossible de vérifier les images de ton profil Discord.");
            const avatar = captureImage(profile, owner, "avatar");
            const banner = supportsBannerCapture ? captureImage(profile, owner, "banner") : undefined;
            const options: { label: string; images: CaptureImage[]; }[] = [];
            const action = previous ? "Actualiser" : "Enregistrer";
            if (avatar && banner) options.push({ label: action + " l’avatar et la bannière", images: [avatar, banner] });
            if (avatar) options.push({ label: action + " l’avatar", images: [avatar] });
            if (banner) options.push({ label: action + " la bannière", images: [banner] });
            if (!options.length) return notice("Aucune image personnalisée compatible sur ton profil.");
            const answer = await confirm({
                title: previous ? "Actualiser ce profil enregistré ?" : "Enregistrer les images de ton profil ?",
                text: previous ? "Les images choisies remplaceront celles de « " + name + " » sur cet appareil."
                    : "Les images choisies seront conservées sur cet appareil dans « " + name + " ».",
                options: [...options.map(option => option.label), "Annuler"]
            });
            const chosen = options[answer]?.images;
            if (!isCurrent() || !chosen) return;

            async function matchesCurrentProfile() {
                const currentProfile = ownProfile(await getProfile(owner, path), owner);
                return currentProfile !== undefined && chosen.every(image => imageHash(currentProfile, image.field) === image.hash);
            }
            const stillMatches = await matchesCurrentProfile();
            if (!isCurrent()) return;
            if (!stillMatches) return notice("Tes images de profil ont changé. Relance l’enregistrement.");
            if (previous && !presetsForCapture(owner, name, previous)) return;

            const preset: ProfileSet = previous ? { ...previous } : { name };
            for (const image of chosen) {
                if (!isCurrent()) return;
                const result = await read(image.url, { maxBytes: maxProfileSetsImageBytes });
                if (!(result.body instanceof Uint8Array)) return;
                const imageBytes = result.body;
                try {
                    if (!isCurrent()) return;
                    const value = result.status === 200 ? encodeProfileSetsImage(imageBytes, image.format) : undefined;
                    if (!value) {
                        return notice("L’image " + imageFields[image.field].toLowerCase() + " est indisponible ou dépasse la limite de 190 Kio.");
                    }
                    preset[image.field] = value;
                } finally { imageBytes.fill(0); }
            }
            const matchesAfterDownload = await matchesCurrentProfile();
            if (!isCurrent()) return;
            if (!matchesAfterDownload) return notice("Tes images de profil ont changé. Relance l’enregistrement.");
            const latest = presetsForCapture(owner, name, previous);
            if (!latest || !isCurrent()) return;
            const next = latest.presets.slice();
            next[latest.index] = preset;
            save(localPrefix + owner, next);
            render(owner, next, preset);
            notice(previous ? "Profil d’images actualisé." : "Images de profil enregistrées sur cet appareil.");
        }, "Impossible d’enregistrer les images actuelles de ton profil.");
    }

    // The global profile writer only accepts images. Keep these fields in the current
    // view and let the user copy one reviewed field at a time into Discord.
    function readProfileText(selected: View) {
        if (fileDialogOpen || !ui.copy) return;
        const copy = ui.copy.bind(ui);
        run(selected, async isCurrent => {
            let file: Uint8Array | null;
            fileDialogOpen = true;
            try { file = await chooseFile({ maxBytes: maxProfileSetsFileBytes }); }
            finally { fileDialogOpen = false; }
            if (!file) return;
            const profiles: { name: string; fields: [string, string][] }[] = [];
            try {
                if (!isCurrent()) return;
                for (const { images, row } of readClassicProfileSets(file) ?? []) {
                    if (row.guildId != null || row.isGuildProfile === true) continue;
                    const fields: [string, string][] = [];
                    const field = (label: string, value: unknown, limit: number, multiline = false) => {
                        if (typeof value !== "string" || !value.trim() || value.length > limit
                            || /[\p{Cc}\p{Bidi_Control}\p{Surrogate}\u2028\u2029]/u.test(multiline ? value.replace(/\n/g, "") : value)) return;
                        fields.push([label, value]);
                    };
                    field("Nom affiché", row.globalName, 32);
                    field("Bio", row.bio, 190, true);
                    field("Pronoms", row.pronouns, 40);
                    if (row.customStatus && typeof row.customStatus === "object" && !Array.isArray(row.customStatus)) {
                        field("Statut personnalisé", (row.customStatus as Record<string, unknown>).text, 128);
                    }
                    if (fields.length) profiles.push({ name: images.name, fields });
                }
            } finally { file.fill(0); }
            if (!profiles.length) return notice("Aucun texte de profil global compatible dans ce fichier Classic.");
            const index = profiles.length === 1 ? 0 : await confirm({
                title: "Reprendre un profil Classic", text: "Choisis le profil dont tu veux reprendre les textes.",
                options: [...profiles.map(profile => profile.name), "Annuler"]
            });
            if (!isCurrent() || !Number.isInteger(index) || !profiles[index]) return;
            const { name, fields } = profiles[index];
            const sections: Section[] = [{ type: "text", text: "Copie les champs à coller dans Discord. Ces textes restent dans cet aperçu." }];
            clear();
            const page: View = view = { account: selected.account, presets: selected.presets };
            const buttons: Button[] = fields.map(([label, text]) => {
                sections.push({ type: "text", title: label, text });
                return { label: "Copier · " + label, onPress() {
                    if (!current(page)) return;
                    try { copy(text); notice("Texte copié."); } catch { notice("Impossible de copier ce texte."); }
                } };
            });
            buttons.push({ label: "Retour", onPress() { if (current(page)) render(page.account, page.presets); } });
            sections.push({ type: "buttons", buttons });
            try {
                const handle = open({ title: name, sections, onClose() { if (view === page) view = undefined; } });
                if (current(page)) page.handle = handle;
                else handle.revoke();
            } catch { if (current(page)) { clear(); notice("Impossible d’afficher les textes de ce profil."); } }
        }, "Impossible de relire ce profil Classic.");
    }

    function importPresets(selected: View, mediaArchive = false) {
        if (fileDialogOpen) return;
        run(selected, async isCurrent => {
            let file: Uint8Array | null;
            fileDialogOpen = true;
            try { file = await chooseFile({ maxBytes: maxProfileSetsFileBytes }); } finally { fileDialogOpen = false; }
            if (!file) return;
            let incoming: ProfileSet[] | undefined;
            try {
                if (!isCurrent()) return;
                if (mediaArchive) {
                    const preset = parseProfileSetsArchive(file, selected.account);
                    if (preset) incoming = [preset];
                } else incoming = parseProfileSetsImport(file);
            } finally { file.fill(0); }
            if (!incoming?.length) return notice(mediaArchive
                ? "Choisis une archive SaveProfile du compte actif avec des images de 190 Kio maximum chacune."
                : "L’export ne contient pas de profils avec une image compatible.");
            const existing = selected.presets;
            const replacesCollection = !mediaArchive && existing.length > 0;
            const duplicate = mediaArchive && existing.some(preset => profileSetsNameKey(preset.name) === profileSetsNameKey(incoming[0].name));
            const summary = mediaArchive
                ? "Les images seront enregistrées sur cet appareil sous « " + incoming[0].name + " »."
                : "Les avatars et bannières restent sur cet appareil. La fusion remplace les profils de même nom.";
            const choice = await confirm({
                title: "Importer les profils d’images ?",
                text: summary + (canApply ? " Choisis ensuite les images à appliquer." : ""),
                options: replacesCollection ? ["Fusionner", "Remplacer la collection", "Annuler"] : [duplicate ? "Remplacer ce profil" : "Importer", "Annuler"]
            });
            if (!isCurrent() || (choice !== 0 && !(choice === 1 && replacesCollection))) return;
            const latest = readPresets(selected.account);
            if (!isCurrent()) return;
            if (!latest || latest.length !== existing.length || existing.some((item, index) => !samePreset(latest[index], item))) {
                return notice("Les profils enregistrés ont changé. Rouvre la liste avant de réimporter.");
            }
            const result = choice === 1 ? incoming : mergePresets(latest, incoming);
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
            const index = latest.findIndex(item => samePreset(item, previous));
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

    function movePreset(selected: View, preset: ProfileSet, destination: number) {
        run(selected, async isCurrent => {
            const position = selected.presets.indexOf(preset);
            const target = selected.presets[destination];
            if (position < 0 || !target || destination === position) return;
            const latest = readPresets(selected.account);
            if (!isCurrent()) return;
            if (!latest) return notice("Impossible de relire les profils d’images de ce compte.");
            if (!samePreset(latest[position], preset) || !samePreset(latest[destination], target)) {
                notice("L’ordre des profils a changé. Vérifie la liste avant de déplacer le profil.");
                render(selected.account, latest);
                return;
            }
            const [moved] = latest.splice(position, 1);
            latest.splice(destination, 0, moved);
            save(localPrefix + selected.account, latest);
            if (isCurrent()) render(selected.account, latest, moved);
        }, "Impossible de déplacer le profil enregistré.");
    }

    function removePreset(selected: View, preset: ProfileSet) {
        run(selected, async isCurrent => {
            const choice = await confirm({
                title: "Retirer le profil enregistré ?", text: preset.name,
                options: ["Retirer", "Annuler"]
            });
            if (!isCurrent() || choice !== 0) return;
            const latest = readPresets(selected.account);
            if (!isCurrent()) return;
            if (!latest) return notice("Impossible de relire les profils d’images de ce compte.");
            const index = latest.findIndex(item => samePreset(item, preset));
            if (index < 0) return notice("Ce profil enregistré a changé. Rouvre la liste avant de le retirer.");
            latest.splice(index, 1);
            save(localPrefix + selected.account, latest);
            if (isCurrent()) render(selected.account, latest);
        }, "Impossible de retirer le profil enregistré.");
    }

    function applyImages(selected: View, preset: ProfileSet, fields: readonly ImageField[]) {
        if (!get || !patch || !allowsForegroundPatch(discord, path)) return;
        const values = fields.map(field => [field, preset[field]] as const);
        const both = fields.length === 2;
        const invalid = both ? "Les images enregistrées ne peuvent pas être appliquées." : "L’image enregistrée ne peut pas être appliquée.";
        const unchanged = (profile: Record<string, unknown> | undefined, expected: (string | null | undefined)[]) =>
            profile && fields.every((field, index) => imageHash(profile, field) === expected[index]);
        run(selected, async isCurrent => {
            if (values.some(([, value]) => !validateProfileSetsImage(value))) return notice(invalid);
            const body = Object.fromEntries(values) as Partial<Record<ImageField, string>>;
            // These payloads are ASCII data URLs, so the serialized length is also its byte length.
            const split = JSON.stringify(body).length > maxProfilePatchBytes;
            const requests = split ? values.map(([field, value]) => ({ [field]: value })) : [body];
            const owner = selected.account;
            const before = ownProfile(await get(owner, path), owner);
            if (!isCurrent()) return;
            const expected = fields.map(field => before && imageHash(before, field));
            if (expected.some(hash => hash === undefined)) return notice("Impossible de vérifier les images de ton profil Discord.");
            const choice = await confirm({
                title: both ? "Remplacer l’avatar et la bannière Discord ?" : "Remplacer l’image de ton profil Discord ?",
                text: fields.map(field => imageFields[field]).join(" et ") + " · " + preset.name
                    + ". " + (both ? "Ces images seront visibles sur ton profil global." : "Cette image sera visible sur ton profil global.")
                    + (split ? " Le volume des images demande deux mises à jour successives." : ""),
                options: [both ? "Appliquer les images" : "Appliquer l’image", "Annuler"]
            });
            if (!isCurrent() || choice !== 0) return;
            let avatarConfirmed = false;
            const report = (message: string) => notice((avatarConfirmed ? "Avatar mis à jour. " : "") + message);
            applying = true;
            try {
                for (const request of requests) {
                    if (JSON.stringify(request).length > maxProfilePatchBytes) return report(invalid);
                    const latest = ownProfile(await get(owner, path), owner);
                    if (!isCurrent()) return;
                    if (!unchanged(latest, expected)) return report("Ton profil a changé. Ouvre à nouveau ce profil enregistré.");
                    const stored = readPresets(owner)?.find(item => item.name === preset.name);
                    if (!stored || values.some(([field, value]) => stored[field] !== value)) {
                        return report("Le profil enregistré a changé. Ouvre-le à nouveau avant de l’appliquer.");
                    }
                    if (!allowsForegroundPatch(discord, path) || !isCurrent()) return report(invalid);
                    const requested = fields.filter(field => Object.hasOwn(request, field));
                    const response = await patch(owner, path, request);
                    if (!isCurrent()) return;
                    if (response.status === 429) return report("Discord limite les changements de profil. Réessaie dans un moment.");
                    const updated = ownProfile(response, owner);
                    if (!updated || requested.some(field => typeof imageHash(updated, field) !== "string")) {
                        return report(both ? "Discord n’a pas confirmé les deux images." : "Discord n’a pas confirmé le changement d’image.");
                    }
                    if (split && requested[0] === "avatar") {
                        avatarConfirmed = true;
                        expected[0] = imageHash(updated, "avatar");
                    }
                }
                notice(both ? "Avatar et bannière mis à jour sur ton profil Discord."
                    : fields[0] === "avatar" ? "Avatar mis à jour sur ton profil Discord." : "Bannière mise à jour sur ton profil Discord.");
            } catch {
                if (isCurrent()) report("Impossible de confirmer la mise à jour du profil Discord.");
            } finally { applying = false; }
        }, "Impossible d’appliquer le profil d’images à Discord.");
    }

    const server = serverProfileSets(host, account, () => {
        if (pending || applying) return false;
        clear();
        return true;
    });
    function reset() { clear(); server?.close(); }

    function openProfiles() {
        if (pending || applying || !enabled()) return;
        server?.close();
        const owner = account();
        if (!owner) return notice("Compte Discord actif indisponible.");
        try {
            const presets = readPresets(owner);
            if (!presets) return notice("Impossible de relire les profils d’images de ce compte.");
            render(owner, presets);
        } catch { notice("Impossible de relire les profils d’images de ce compte."); }
    }

    const profileControl = { type: "button" as const, title: "Gérer mes profils d’images", onPress: openProfiles };
    const settings = host.settings.define({
        ...(defaults && { profileSetsEnabled: {
            type: "switch", title: "Activer les profils d’images", default: defaults.enabled === true, onChange: reset
        } }),
        profileSetsOpen: profileControl,
        ...(server && { profileSetsServerOpen: { ...server.control, onPress() { if (enabled()) server.control.onPress(); } } })
    });
    host.onAccountSwitch(owner => { expectedAccount = owner; reset(); });
    host.onUnload(() => { active = false; reset(); });
    return {
        title: "ProfileSets", description: "Gère tes profils d’images enregistrés pour le compte actif.",
        buttons: [profileControl, ...(server ? [server.control] : [])].map(control => ({
            label: control.title, onPress() { if (enabled()) control.onPress(); }
        }))
    };
}
