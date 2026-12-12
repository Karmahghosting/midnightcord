/* SPDX-License-Identifier: GPL-3.0-or-later */

import { decodeSunbirdCloudText } from "./cloud-crypto.mts";
import { profileImages, profileMediaArchive, type ProfileByteReader } from "./save-profile-media.mts";
import { profileExportBytes, profileFieldLabels, safeProfileName, usableProfile, validateStoredProfile, type ProfileFields } from "./save-profile-fields.mts";

type SaveResult = "saved" | "cancelled" | "exists" | "invalid-location" | "unavailable" | "failed";
type Button = { label: string; onPress(): void; danger?: boolean; };
type Section = { type: "text"; text: string; title?: string; }
    | { type: "buttons"; buttons: Button[]; }
    | { type: "input"; label: string; maxLength: number; initial?: string; onSubmit(text: string): void; };

export interface ProfilePresetHost {
    fetchBytes?: ProfileByteReader;
    supportsDiscordBannerBytes?: true;
    sleep?(milliseconds: number): Promise<void>;
    storage?: { get(key: string): unknown; set(key: string, value: unknown): void; };
    ui: {
        supportsRevocablePageInput?: true;
        supportsRevocablePageOnClose?: true;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose?(): void; }): { revoke(): void; };
        chooseLocalFile?(options: { maxBytes: number; }): Promise<Uint8Array | null>;
        toast?(text: string): void;
    };
}

type Session = { accountId: string; expiresAt: number; };
type Preset = { name: string; savedAt: number; profile: ProfileFields; };
type Snapshot = { wire: string | undefined; presets: Preset[]; };
type IsCurrent = () => boolean;
interface Dependencies {
    foreground(): string | undefined;
    cacheProfile(accountId: string, current: IsCurrent): Promise<ProfileFields | undefined>;
    confirm(options: { title: string; text: string; options: string[]; }): Promise<number>;
    offer?(file: { filename: string; data: Uint8Array; }): Promise<SaveResult>;
    now(): number;
}

const title = "Profils sauvegardés";
const prefix = "midnightcord.profile-presets.v1:";
const nameLimit = 64;
const presetLimit = 20;
const wireLimit = 16_384;
const pageSize = 5;
const sessionLifetime = 5 * 60_000;
const maxDate = 253_402_300_800_000;
const snapshotError = "Impossible de lire les profils sauvegardés de ce compte.";

function presetName(value: unknown) {
    if (typeof value !== "string" || value.length > nameLimit) return;
    const label = value.normalize("NFC").trim();
    if (label.length <= nameLimit) return safeProfileName(label) ?? undefined;
}

function nameKey(label: string) {
    return label.toLowerCase().normalize("NFC");
}

function timestamp(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value < maxDate;
}

function exportTimestamp(value: unknown) {
    if (typeof value !== "string" || value.length !== 24) return;
    const time = Date.parse(value);
    if (timestamp(time) && new Date(time).toISOString() === value) return time;
}

function readProfileExport(file: Uint8Array, accountId: string): Preset | undefined {
    if (!file.length || file.length > wireLimit) return;
    let data: unknown;
    try { data = JSON.parse(decodeSunbirdCloudText(file)); } catch { return; }
    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    const raw = data as Record<string, unknown>;
    if (raw.version !== 1 || raw.accountId !== accountId) return;
    const named = raw.source === "sunbird-profile-preset";
    if (!named && raw.source !== "sunbird-current-user-cache") return;
    const fields = ["version", "source", "accountId", "exportedAt", "profile"];
    if (named) fields.push("name", "savedAt");
    const keys = Object.keys(raw);
    if (keys.length !== fields.length || keys.some(key => !fields.includes(key))) return;
    const exportedAt = exportTimestamp(raw.exportedAt);
    const savedAt = named ? exportTimestamp(raw.savedAt) : exportedAt;
    const name = named ? presetName(raw.name) : "Profil importé";
    const profile = validateStoredProfile(raw.profile);
    if (exportedAt && savedAt && name && profile && (!named || name === raw.name)) return { name, savedAt, profile };
}

function formatField(field: keyof ProfileFields, value: ProfileFields[keyof ProfileFields]) {
    if (value === undefined) return "Indisponible";
    if (value === null) return "Absent";
    if (field === "accentColor" && typeof value === "number") return "#" + value.toString(16).padStart(6, "0").toUpperCase();
    return String(value);
}

function profileSections(profile: ProfileFields, comparison?: ProfileFields): Section[] {
    const sections: Section[] = [];
    for (const field of Object.keys(profileFieldLabels) as (keyof ProfileFields)[]) {
        const before = profile[field];
        const after = comparison?.[field];
        if (before === undefined && after === undefined) continue;
        const text = comparison ? "Sauvegarde · " + formatField(field, before) + "\nProfil actuel · " + formatField(field, after)
            : formatField(field, before);
        sections.push({ type: "text", title: profileFieldLabels[field], text });
    }
    return sections;
}

export function createSaveProfilePresets(host: ProfilePresetHost, dependencies: Dependencies) {
    const { ui, storage } = host;
    if (ui.supportsRevocablePageInput !== true || typeof ui.openRevocablePage !== "function" || typeof host.sleep !== "function"
        || typeof storage?.get !== "function" || typeof storage.set !== "function") return;
    const store = storage;
    const open = ui.openRevocablePage.bind(ui);
    const choose = typeof ui.chooseLocalFile === "function" ? ui.chooseLocalFile.bind(ui) : undefined;
    const sleep = host.sleep.bind(host);
    const readImage = ui.supportsRevocablePageOnClose === true && typeof host.fetchBytes === "function" ? host.fetchBytes.bind(host) : undefined;
    const supportsBanner = host.supportsDiscordBannerBytes === true;
    const { foreground, cacheProfile, confirm, offer, now } = dependencies;
    let session: Session | undefined;
    let view: object | undefined;
    let operation: object | undefined;
    let page: ReturnType<typeof open> | undefined;
    let fileDialogOpen = false;

    function notify(text: string) {
        try { ui.toast?.(text); } catch { }
    }

    function close() {
        view = undefined;
        const previous = page;
        page = undefined;
        try { previous?.revoke(); } catch { }
    }

    function revoke() {
        session = undefined;
        operation = undefined;
        close();
    }

    function live(expected: Session) {
        if (session !== expected) return false;
        if (now() < expected.expiresAt && foreground() === expected.accountId) return true;
        revoke();
        return false;
    }

    async function watch(expected: Session) {
        try {
            while (live(expected)) await sleep(Math.min(1_000, Math.max(1, expected.expiresAt - now())));
        } catch { if (session === expected) revoke(); }
    }

    function read(accountId: string): Snapshot {
        const wire = store.get(prefix + accountId);
        if (wire === undefined) return { wire, presets: [] };
        if (typeof wire !== "string" || wire.length > wireLimit) throw new Error(snapshotError);
        const data = JSON.parse(wire);
        if (data?.version !== 1 || data.accountId !== accountId || !Array.isArray(data.presets)
            || data.presets.length > presetLimit) throw new Error(snapshotError);
        const names = new Set<string>();
        const presets: Preset[] = [];
        for (const raw of data.presets) {
            const name = presetName(raw?.name);
            const profile = validateStoredProfile(raw?.profile);
            if (!name || name !== raw.name || !profile || !timestamp(raw.savedAt) || names.has(nameKey(name))) throw new Error(snapshotError);
            names.add(nameKey(name));
            presets.push({ name, savedAt: raw.savedAt, profile });
        }
        return { wire, presets };
    }

    function sameSnapshot(expected: Session, snapshot: Snapshot, position: number) {
        if (!live(expected)) return false;
        const latest = read(expected.accountId);
        if (!live(expected)) return false;
        if (latest.wire === snapshot.wire) return true;
        notify("Ces profils ont changé. La liste a été actualisée.");
        showList(expected, latest, position);
        return false;
    }

    function write(expected: Session, snapshot: Snapshot, presets: Preset[], position: number) {
        if (!sameSnapshot(expected, snapshot, position)) return false;
        const wire = JSON.stringify({ version: 1, accountId: expected.accountId, presets });
        if (wire.length > wireLimit) throw new Error();
        store.set(prefix + expected.accountId, wire);
        showList(expected, { wire, presets }, position);
        return true;
    }

    function present(expected: Session, build: (valid: IsCurrent) => Section[]) {
        if (!live(expected)) return;
        close();
        const ticket = view = {};
        const valid = () => view === ticket && live(expected);
        const shown = open({
            title, sections: build(valid),
            ...(ui.supportsRevocablePageOnClose === true && { onClose() {
                if (view === ticket && session === expected) revoke();
            } })
        });
        if (valid()) page = shown;
        else shown.revoke();
    }

    async function run(expected: Session, valid: IsCurrent, task: (current: IsCurrent) => void | Promise<void>) {
        if (operation || !valid() || !live(expected)) return;
        const ticket = operation = {};
        const current = () => operation === ticket && valid() && live(expected);
        try { await task(current); }
        catch { if (current()) notify("Impossible de terminer l’action sur ce profil sauvegardé."); }
        finally { if (operation === ticket) operation = undefined; }
    }

    function navigate(valid: IsCurrent, action: () => void) {
        if (!valid() || operation) return;
        try { action(); } catch { if (valid()) notify(snapshotError); }
    }

    async function verified(expected: Session, current: IsCurrent) {
        const profile = await cacheProfile(expected.accountId, current);
        if (!current()) return;
        if (!profile) notify("Le compte Discord actif n’a pas pu être vérifié dans le cache.");
        return profile;
    }

    function showList(expected: Session, snapshot: Snapshot, requested = 0) {
        present(expected, valid => {
            const { presets } = snapshot;
            const last = Math.max(0, Math.ceil(presets.length / pageSize) - 1);
            const position = Math.min(requested, last);
            const sections: Section[] = [
                { type: "text", text: presets.length ? "Tes profils nommés sur cet appareil." : "Aucun profil nommé enregistré." },
                { type: "input", label: "Enregistrer mon profil sous un nom", maxLength: nameLimit, onSubmit(text) {
                    void run(expected, valid, async current => {
                        const name = presetName(text);
                        if (!name) return notify("Saisis un nom de 1 à 64 caractères pour cette sauvegarde.");
                        if (presets.some(preset => nameKey(preset.name) === nameKey(name))) return notify("Un profil porte déjà ce nom.");
                        if (presets.length >= presetLimit) return notify("Supprime un profil avant d’en enregistrer un nouveau.");
                        const profile = await verified(expected, current);
                        if (!profile || !current()) return;
                        if (!usableProfile(profile)) return notify("Le profil en cache ne contient aucun champ utilisable.");
                        const savedAt = now();
                        if (!timestamp(savedAt)) return;
                        if (write(expected, snapshot, [{ name, savedAt, profile }, ...presets], 0)) notify("Profil nommé enregistré.");
                    });
                } }
            ];
            const buttons = presets.slice(position * pageSize, (position + 1) * pageSize).map((preset): Button => ({
                label: "Ouvrir " + preset.name, onPress() {
                    navigate(valid, () => {
                        if (sameSnapshot(expected, snapshot, position)) details(expected, snapshot, preset, position);
                    });
                }
            }));
            if (buttons.length) sections.push({ type: "buttons", buttons });
            const navigation: Button[] = [];
            if (readImage && offer) navigation.push(
                {
                    label: supportsBanner ? "Exporter mon profil avec ses images" : "Exporter mon profil et mon avatar",
                    onPress() { void run(expected, valid, current => exportMedia(expected, current, readImage, offer)); }
                },
                {
                    label: "Exporter des images réutilisables dans ProfileSets",
                    onPress() { void run(expected, valid, current => exportMedia(expected, current, readImage, offer, true)); }
                }
            );
            if (choose) navigation.push({ label: "Importer un profil", onPress() {
                void run(expected, valid, async current => {
                    if (fileDialogOpen) return;
                    fileDialogOpen = true;
                    let file: Uint8Array | null = null;
                    let imported: Preset | undefined;
                    try {
                        file = await choose({ maxBytes: wireLimit });
                        if (!file || !current()) return;
                        imported = readProfileExport(file, expected.accountId);
                    } finally {
                        file?.fill(0);
                        fileDialogOpen = false;
                    }
                    if (!imported) return notify("Ce fichier doit être une sauvegarde Sunbird valide de ton compte Discord actif.");
                    if (!await verified(expected, current) || !current() || !sameSnapshot(expected, snapshot, position)) return;
                    reviewImport(expected, snapshot, imported, position);
                });
            } });
            const flip = (next: number) => navigate(valid, () => showList(expected, read(expected.accountId), next));
            if (position > 0) navigation.push({ label: "Page précédente", onPress() { flip(position - 1); } });
            if (position < last) navigation.push({ label: "Page suivante", onPress() { flip(position + 1); } });
            if (navigation.length) sections.push({ type: "buttons", buttons: navigation });
            return sections;
        });
    }

    async function exportMedia(expected: Session, current: IsCurrent, readImage: ProfileByteReader,
        save: NonNullable<Dependencies["offer"]>, restorable = false) {
        if (fileDialogOpen) return;
        const before = await verified(expected, current);
        if (!before || !current()) return;
        const images = profileImages(expected.accountId, before, supportsBanner, restorable);
        if (!images.length) {
            notify(supportsBanner ? "Le profil actif ne contient aucune image à exporter." : "Le profil actif ne contient aucun avatar personnalisé à exporter.");
            return;
        }
        const names = images.map(image => image.filename.startsWith("avatar.") ? "avatar" : "bannière").join(" et ");
        const decision = await confirm({
            title, text: "L’archive contient les réglages publics de ton profil actif et ses images (" + names
                + "). Les images sont lues depuis le CDN public de Discord."
                + (restorable ? " ProfileSets accepte cette archive avec des images de 190 Kio maximum chacune." : ""),
            options: ["Télécharger les images et choisir le fichier", "Annuler"]
        });
        if (decision !== 0 || !current()) return;
        const unchanged = async () => {
            const updated = await verified(expected, current);
            if (!current() || !updated) return false;
            if (JSON.stringify(before) === JSON.stringify(updated)) return true;
            notify("Le profil actif a changé. Relance l’export avec ses nouvelles images.");
            return false;
        };
        if (!await unchanged() || !current()) return;
        let archive: Uint8Array | undefined;
        try {
            const time = now();
            if (!timestamp(time)) return;
            const exportedAt = new Date(time).toISOString();
            archive = await profileMediaArchive(expected.accountId, before, exportedAt, supportsBanner, readImage, current, sleep, restorable);
            if (!current()) return;
            if (!archive) return notify("Impossible de sauvegarder les images du profil. Vérifie leur disponibilité et leur taille.");
            if (!await unchanged() || !current()) return;
            fileDialogOpen = true;
            try {
                const filename = (restorable ? "midnightcord-images-profil-" : "midnightcord-profil-") + exportedAt.slice(0, 10) + ".zip";
                const result = await save({ filename, data: archive });
                if (!current() || result === "cancelled") return;
                if (result === "saved") notify("Archive du profil enregistrée.");
                else if (result === "exists") notify("Ce fichier existe déjà. Choisis un autre nom.");
                else notify("Impossible d’enregistrer l’archive avec le sélecteur Sunbird.");
            } finally { fileDialogOpen = false; }
        } catch {
            if (current()) notify("Impossible de sauvegarder les images du profil. Vérifie leur disponibilité et leur taille.");
        } finally { archive?.fill(0); }
    }

    function reviewImport(expected: Session, snapshot: Snapshot, imported: Preset, position: number) {
        present(expected, valid => [
            { type: "text", title: "Importer un profil", text: "Vérifie les champs avant d’ajouter ce profil à tes sauvegardes sur cet appareil." },
            ...profileSections(imported.profile),
            { type: "input", label: "Enregistrer l’importation sous ce nom", initial: imported.name, maxLength: nameLimit, onSubmit(text) {
                void run(expected, valid, async current => {
                    const name = presetName(text);
                    if (!name) return notify("Saisis un nom de 1 à 64 caractères pour cette sauvegarde.");
                    if (!sameSnapshot(expected, snapshot, position)) return;
                    const existing = snapshot.presets.find(preset => nameKey(preset.name) === nameKey(name));
                    if (existing) {
                        const choice = await confirm({
                            title, text: "Remplacer la sauvegarde locale « " + existing.name + " » par le profil importé ?",
                            options: ["Remplacer la sauvegarde", "Annuler"]
                        });
                        if (choice !== 0 || !current()) return;
                    } else if (snapshot.presets.length >= presetLimit) {
                        return notify("Supprime un profil avant d’en enregistrer un nouveau.");
                    }
                    if (!await verified(expected, current) || !current()) return;
                    const preset = { ...imported, name };
                    const next = existing ? snapshot.presets.map(other => other === existing ? preset : other)
                        : [preset, ...snapshot.presets];
                    if (write(expected, snapshot, next, existing ? position : 0)) notify("Profil importé.");
                });
            } },
            { type: "buttons", buttons: [{ label: "Retour aux profils", onPress() {
                navigate(valid, () => showList(expected, read(expected.accountId), position));
            } }] }
        ]);
    }

    function details(expected: Session, snapshot: Snapshot, preset: Preset, position: number, comparison?: ProfileFields) {
        present(expected, valid => {
            const sections: Section[] = [
                { type: "text", title: preset.name, text: "Enregistré le " + new Date(preset.savedAt).toISOString().slice(0, 10) + " (UTC)" },
                ...profileSections(preset.profile, comparison)
            ];
            const list = () => showList(expected, read(expected.accountId), position);
            sections.push({ type: "input", label: "Renommer le profil", initial: preset.name, maxLength: nameLimit, onSubmit(text) {
                void run(expected, valid, async current => {
                    const name = presetName(text);
                    if (!name) return notify("Saisis un nom de 1 à 64 caractères pour cette sauvegarde.");
                    if (name === preset.name) return;
                    if (snapshot.presets.some(other => other !== preset && nameKey(other.name) === nameKey(name))) {
                        return notify("Un profil porte déjà ce nom.");
                    }
                    if (!await verified(expected, current) || !current()) return;
                    if (write(expected, snapshot, snapshot.presets.map(other => other === preset ? { ...preset, name } : other), position)) {
                        notify("Profil renommé.");
                    }
                });
            } });
            sections.push({ type: "buttons", buttons: [
                { label: "Comparer avec mon profil actuel", onPress() {
                    void run(expected, valid, async current => {
                        const profile = await verified(expected, current);
                        if (profile && current() && sameSnapshot(expected, snapshot, position)) details(expected, snapshot, preset, position, profile);
                    });
                } },
                ...(offer ? [{ label: "Exporter le JSON", onPress() {
                    void run(expected, valid, async current => {
                        if (fileDialogOpen || !await verified(expected, current) || !current() || !sameSnapshot(expected, snapshot, position)) return;
                        const exportedAt = new Date(now()).toISOString();
                        const bytes = profileExportBytes({ version: 1, source: "sunbird-profile-preset", accountId: expected.accountId,
                            name: preset.name, savedAt: new Date(preset.savedAt).toISOString(), exportedAt, profile: preset.profile });
                        fileDialogOpen = true;
                        try {
                            const result = await offer({ filename: "midnightcord-profil-" + exportedAt.slice(0, 10) + ".json", data: bytes });
                            if (!current() || result === "cancelled") return;
                            if (result === "saved") notify("Sauvegarde du profil enregistrée.");
                            else if (result === "exists") notify("Ce fichier existe déjà. Choisis un autre nom.");
                            else notify("Impossible d’enregistrer la sauvegarde avec le sélecteur Sunbird.");
                        } finally {
                            bytes.fill(0);
                            fileDialogOpen = false;
                        }
                    });
                } }] : []),
                { label: "Supprimer le profil", danger: true, onPress() {
                    void run(expected, valid, async current => {
                        const choice = await confirm({
                            title, text: "Supprimer la sauvegarde locale « " + preset.name + " » ?",
                            options: ["Supprimer la sauvegarde", "Annuler"]
                        });
                        if (choice !== 0 || !current() || !await verified(expected, current) || !current()) return;
                        if (write(expected, snapshot, snapshot.presets.filter(other => other !== preset), position)) notify("Profil supprimé.");
                    });
                } },
                { label: "Retour aux profils", onPress() { navigate(valid, list); } }
            ] });
            return sections;
        });
    }

    function openManager() {
        const accountId = foreground();
        if (!accountId) return notify("Active SaveProfile dans les paramètres et ouvre un compte Discord.");
        if (operation) return;
        revoke();
        const expected = session = { accountId, expiresAt: now() + sessionLifetime };
        void run(expected, () => true, async current => {
            if (!await verified(expected, current) || !current()) return;
            showList(expected, read(accountId));
            void watch(expected);
        });
    }

    return { openManager, revoke };
}
