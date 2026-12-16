/*
 * ProfileSets presets for the active Discord server.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { encodeSunbirdText } from "./cloud-crypto.mts";
import { isSnowflake } from "./portable-settings.mjs";
import {
    maxProfileSetsFileBytes, maxProfileSetsNameLength, maxProfileSetsPresets, normalizeProfileSetsName,
    profileSetsNameKey, readClassicProfileSets, validateProfileSetsImage
} from "./profile-sets-import.mts";
import { allowsForegroundPatch } from "./command-account.mts";
import type { ProfileSetsHost, ProfileSetsPage, ProfileSetsResponse } from "./profile-sets.mts";

type Field = "nick" | "bio" | "avatar" | "banner";
type Values = Partial<Record<Field, string>>;
type Preset = Values & { name: string; };
type Scope = { account: string; guild: string; channel?: string; };
type View = { scope: Scope; handle?: { revoke(): void; }; };
type Section = ProfileSetsPage["sections"][number];

const title = "Profils du serveur actuel";
const prefix = "midnightcord.server-profiles.v1:";
const labels = { nick: "Pseudo", bio: "Bio", avatar: "Avatar", banner: "Bannière" } as const;
const fields = Object.keys(labels) as Field[];
const maxPatchBytes = 256 * 1024;
const maxMemberResponse = 64 * 1024;
const imageHash = /^(?:a_)?[a-f0-9]{32}(?![\s\S])/u;

function object(value: unknown): Record<string, unknown> | undefined {
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function text(value: unknown, field: "nick" | "bio") {
    if (typeof value !== "string" || value.length > (field === "nick" ? 32 : 190) || !value.trim()) return;
    const singleLine = field === "nick" ? value : value.replace(/[\n\t]/gu, "");
    if (!/[\p{Cc}\p{Bidi_Control}\p{Cs}\p{Zl}\p{Zp}]/u.test(singleLine)) return value;
}

function preset(value: unknown) {
    const row = object(value);
    if (!row || Object.keys(row).some(key => key !== "name" && !Object.hasOwn(labels, key))) return;
    const name = normalizeProfileSetsName(row.name);
    if (!name) return;
    const result: Preset = { name };
    for (const field of fields) {
        if (!Object.hasOwn(row, field)) continue;
        const given = row[field];
        const parsed = field === "nick" || field === "bio" ? text(given, field) : validateProfileSetsImage(given) ? given : undefined;
        if (typeof parsed !== "string") return;
        result[field] = parsed;
    }
    if (fields.some(field => result[field] !== undefined)) return result;
}

function parsePresets(value: unknown) {
    if (!Array.isArray(value) || value.length > maxProfileSetsPresets) return;
    const records: Preset[] = [];
    const names = new Set<string>();
    for (const item of value) {
        const record = preset(item);
        if (!record) return;
        const key = profileSetsNameKey(record.name);
        if (names.has(key)) return;
        names.add(key);
        records.push(record);
    }
    return records;
}

function parseClassic(file: Uint8Array) {
    const records = readClassicProfileSets(file);
    if (!records) return;
    const incoming: Preset[] = [];
    for (const { images, row } of records) {
        const hasNick = row.globalName != null && row.globalName !== "";
        const hasBio = row.bio != null && row.bio !== "";
        const nick = hasNick ? text(row.globalName, "nick") : undefined;
        const bio = hasBio ? text(row.bio, "bio") : undefined;
        if ((hasNick && !nick) || (hasBio && !bio)) return;
        const profile = preset({ ...images, ...(nick && { nick }), ...(bio && { bio }) });
        if (profile) incoming.push(profile);
    }
    return incoming.length ? incoming : undefined;
}

function readMember(response: ProfileSetsResponse, scope: Scope) {
    if (!response.ok || response.status !== 200) return;
    const raw = response.text();
    if (typeof raw !== "string" || raw.length > maxMemberResponse) return;
    const member = object(JSON.parse(raw));
    if (!member || object(member.user)?.id !== scope.account || !Array.isArray(member.roles)
        || (Object.hasOwn(member, "guild_id") && member.guild_id !== scope.guild) || (member.pending != null && member.pending !== false)) return;
    return member;
}

function memberValue(member: Record<string, unknown>, field: Field) {
    if (!Object.hasOwn(member, field)) return;
    const value = member[field];
    if (value == null || value === "") return null;
    if (field === "nick" || field === "bio") return text(value, field);
    if (typeof value === "string" && imageHash.test(value)) return value;
}

function samePreset(left: Preset | undefined, right: Preset) {
    return left?.name === right.name && fields.every(field => left[field] === right[field]);
}

export function serverProfileSets(host: ProfileSetsHost, account: () => string | undefined, closeGlobalPage: () => boolean) {
    const { discord, storage, ui } = host;
    if (typeof discord?.getForForeground !== "function"
        || typeof storage?.get !== "function" || typeof storage.set !== "function" || typeof ui.currentPlace !== "function"
        || ui.supportsRevocablePageOnClose !== true || typeof ui.openRevocablePage !== "function"
        || typeof ui.chooseLocalFile !== "function" || typeof ui.showSheet !== "function") return;
    const get = discord.getForForeground.bind(discord);
    const patch = discord.patchForForeground?.bind(discord);
    const patchGuild = discord.patchGuildProfileForForeground?.bind(discord);
    const storageGet = storage.get.bind(storage);
    const save = storage.set.bind(storage);
    const confirm = ui.showSheet.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const chooseFile = ui.chooseLocalFile.bind(ui);
    const offerFile = ui.offerFileDownload?.bind(ui);
    const place = ui.currentPlace.bind(ui);
    let view: View | undefined;
    let operation: object | undefined;
    let fileOpen = false;
    let writing = false;

    function foreground(): Scope | undefined {
        const owner = account();
        if (!owner) return;
        try {
            const current = place();
            if (current.currentUserId === owner && isSnowflake(current.guildId)) {
                const channel = isSnowflake(current.channelId) ? current.channelId : undefined;
                return { account: owner, guild: current.guildId, channel };
            }
        } catch { }
    }

    function matches(scope: Scope) {
        const active = foreground();
        return active?.account === scope.account && active.guild === scope.guild && active.channel === scope.channel;
    }

    function notice(message: string) { try { ui.toast?.(message); } catch { } }
    function key(scope: Scope) { return prefix + scope.account + ":" + scope.guild; }

    function read(scope: Scope) {
        const stored = storageGet(key(scope));
        return stored === undefined ? [] : parsePresets(stored);
    }

    function close() {
        const previous = view;
        view = undefined;
        operation = undefined;
        try { previous?.handle?.revoke(); } catch { }
    }

    function run(selected: View, action: (current: () => boolean) => Promise<void>, failure: string) {
        if (writing || operation || view !== selected || !matches(selected.scope)) return;
        const ticket = operation = {};
        const current = () => operation === ticket && view === selected && matches(selected.scope);
        void action(current).catch(() => { if (current()) notice(failure); })
            .finally(() => { if (operation === ticket) operation = undefined; });
    }

    function find(scope: Scope, item: Preset) {
        return read(scope)?.find(record => samePreset(record, item));
    }

    function getMember(scope: Scope) {
        return get(scope.account, "/users/@me/guilds/" + scope.guild + "/member").then(result => readMember(result, scope));
    }

    function memberPath(scope: Scope) { return "/guilds/" + scope.guild + "/members/@me"; }

    function writable(scope: Scope) {
        return (scope.channel !== undefined && patchGuild !== undefined) || (patch !== undefined && allowsForegroundPatch(discord, memberPath(scope)));
    }

    function render(scope: Scope, records: Preset[], item?: Preset, capture = false) {
        close();
        if (!matches(scope)) return;
        const selected: View = view = { scope };
        const button = (label: string, press: () => void, danger = false) => ({
            label, onPress() { if (view === selected && !operation && matches(scope)) press(); }, danger
        });
        const sections: Section[] = [{ type: "text", text: "Serveur Discord · " + scope.guild }];
        if (capture) sections.push({
            type: "input", label: "Nom du profil", initial: "", maxLength: maxProfileSetsNameLength,
            onSubmit(name) { captureProfile(selected, name); }
        }, { type: "buttons", buttons: [button("Retour", () => render(scope, records))] });
        else if (item) {
            const available = fields.filter(field => item[field] !== undefined);
            sections.push(...available.map(field => ({
                type: "text" as const, title: labels[field], text: field === "nick" || field === "bio" ? item[field]! : "Image du fichier Classic."
            })));
            const canApply = writable(scope);
            sections.push({ type: "buttons", buttons: [
                ...(canApply && available.length > 1 && patchBody(item, available)
                    ? [button("Appliquer tous les champs", () => apply(selected, item, available))] : []),
                ...(canApply ? available.map(field => button("Appliquer · " + labels[field], () => apply(selected, item, [field]))) : []),
                button("Retirer ce profil", () => remove(selected, item), true),
                button("Retour", () => render(scope, records))
            ] });
        } else sections.push({ type: "buttons", buttons: [
            ...records.map(record => button(record.name, () => render(scope, records, record))),
            ...(ui.supportsRevocablePageInput === true
                ? [button("Enregistrer mon pseudo et ma bio", () => render(scope, records, undefined, true))] : []),
            button("Importer des profils serveur Classic", () => importFile(selected)),
            ...(offerFile && records.length ? [button("Exporter les profils de ce serveur", () => exportFile(selected))] : [])
        ] });
        try {
            const handle = open({ title: item?.name ?? title, sections, onClose() {
                if (view === selected) { view = undefined; operation = undefined; }
            } });
            if (view === selected && matches(scope)) selected.handle = handle;
            else handle.revoke();
        } catch { if (view === selected) { close(); notice("Impossible d’afficher les profils du serveur."); } }
    }

    function captureProfile(selected: View, value: string) {
        run(selected, async current => {
            const name = normalizeProfileSetsName(value);
            if (!name) return notice("Entre un nom de profil valide.");
            const { scope } = selected;
            const member = await getMember(scope);
            if (!current()) return;
            if (!member) return notice("Discord n’a pas confirmé ton profil pour ce serveur.");
            const nick = text(member.nick, "nick");
            const bio = text(member.bio, "bio");
            if (!nick && !bio) return notice("Ton profil de ce serveur ne contient ni pseudo ni bio à enregistrer.");
            const item = { name, ...(nick && { nick }), ...(bio && { bio }) };
            const records = read(scope);
            if (!records || records.length >= maxProfileSetsPresets
                || records.some(record => profileSetsNameKey(record.name) === profileSetsNameKey(name))) {
                return notice("Choisis un autre nom ou libère une place dans la liste des profils.");
            }
            const latest = [...records, item];
            save(key(scope), latest);
            if (current()) render(scope, latest, item);
        }, "Impossible d’enregistrer le profil de ce serveur.");
    }

    function importFile(selected: View) {
        if (fileOpen) return;
        run(selected, async current => {
            let bytes: Uint8Array | null;
            fileOpen = true;
            try { bytes = await chooseFile({ maxBytes: maxProfileSetsFileBytes }); } finally { fileOpen = false; }
            if (!bytes) return;
            let incoming: Preset[] | undefined;
            try { if (current()) incoming = parseClassic(bytes); } finally { bytes.fill(0); }
            if (!current()) return;
            if (!incoming) return notice("Ce fichier ne contient pas de profils serveur Classic compatibles.");
            const answer = await confirm({ title: "Importer ces profils serveur ?", text: "Ils rejoindront uniquement la liste du serveur "
                + selected.scope.guild + ". Un profil enregistré de même nom est conservé.",
            options: ["Importer", "Annuler"] });
            if (!current() || answer !== 0) return;
            const { scope } = selected;
            const records = read(scope);
            if (!records) return notice("Impossible de relire les profils du serveur.");
            const existing = new Set(records.map(item => profileSetsNameKey(item.name)));
            const additions = incoming.filter(item => !existing.has(profileSetsNameKey(item.name)));
            if (!additions.length) return notice("Ces noms de profil sont déjà présents sur ce serveur.");
            const combined = [...records, ...additions];
            if (combined.length > maxProfileSetsPresets) return notice("Le fichier ferait dépasser la limite de huit profils.");
            save(key(scope), combined);
            if (current()) render(scope, combined);
        }, "Impossible d’importer les profils serveur.");
    }

    function exportFile(selected: View) {
        if (!offerFile) return;
        const download = offerFile;
        run(selected, async current => {
            const records = read(selected.scope);
            if (!records?.length) return;
            const data = encodeSunbirdText(JSON.stringify(records.map(({ name, nick, bio, avatar, banner }) => ({
                name, globalName: nick, bio, avatarDataUrl: avatar, bannerDataUrl: banner
            }))) + "\n", maxProfileSetsFileBytes);
            if (!data) return notice("Le fichier de profils est trop volumineux.");
            try {
                const result = await download({ filename: "profile-presets-server.json", data });
                if (current() && result !== "saved" && result !== "cancelled") notice("Impossible d’exporter les profils serveur.");
            } finally { data.fill(0); }
        }, "Impossible d’exporter les profils serveur.");
    }

    function remove(selected: View, item: Preset) {
        run(selected, async current => {
            const choice = await confirm({ title: "Retirer le profil enregistré ?", text: item.name, options: ["Retirer", "Annuler"] });
            if (!current() || choice !== 0) return;
            const { scope } = selected;
            const records = read(scope);
            if (!records?.some(record => samePreset(record, item))) return notice("Le profil enregistré a changé.");
            const remaining = records.filter(record => !samePreset(record, item));
            save(key(scope), remaining);
            if (current()) render(scope, remaining);
        }, "Impossible de retirer le profil enregistré.");
    }

    function patchBody(item: Preset, requested: Field[]) {
        const body: Values = {};
        for (const field of requested) body[field] = item[field];
        const bytes = encodeSunbirdText(JSON.stringify(body), maxPatchBytes);
        if (!bytes) return;
        bytes.fill(0);
        return body;
    }

    function apply(selected: View, item: Preset, requested: Field[]) {
        run(selected, async current => {
            const { scope } = selected;
            if (!writable(scope)) return;
            const stored = find(scope, item);
            const body = stored && patchBody(stored, requested);
            if (!body) return notice("Le profil a changé ou les images doivent être appliquées séparément.");
            const before = await getMember(scope);
            if (!current()) return;
            const expected = before && requested.map(field => memberValue(before, field));
            if (!expected || expected.includes(undefined)) return notice("Discord n’a pas confirmé ton profil pour ce serveur.");
            const answer = await confirm({ title: "Appliquer ce profil au serveur ?", text: requested.map(field => labels[field]).join(", ")
                + " · " + item.name + " · Serveur " + scope.guild, options: ["Appliquer", "Annuler"] });
            if (!current() || answer !== 0) return;
            const latest = await getMember(scope);
            if (!current()) return;
            if (!latest || requested.some((field, position) => memberValue(latest, field) !== expected[position])
                || !find(scope, item)) return notice("Le profil a changé depuis l’aperçu. Rouvre-le avant de l’appliquer.");
            if (!current() || !writable(scope)) return;
            const channel = scope.channel;
            writing = true;
            let updated: ReturnType<typeof readMember>;
            try {
                const response = patchGuild && channel
                    ? await patchGuild(scope.account, scope.guild, channel, body)
                    : await patch?.(scope.account, memberPath(scope), body);
                if (!current() || !response) return;
                if (response.status === 429) return notice("Discord limite les changements de profil. Réessaie dans un moment.");
                if (!response.ok || response.status !== 200) return notice("Discord n’a pas confirmé la mise à jour de ce profil serveur.");
                updated = patchGuild && channel ? await getMember(scope) : readMember(response, scope);
            } finally { writing = false; }
            if (!current()) return;
            if (!updated || requested.some((field, position) => {
                const applied = memberValue(updated, field);
                return field === "nick" || field === "bio" ? applied !== body[field]
                    : typeof applied !== "string" || applied === expected[position];
            })) {
                return notice("Discord n’a pas confirmé la mise à jour de ce profil serveur.");
            }
            notice("Profil mis à jour sur ce serveur Discord.");
        }, "Impossible de confirmer la mise à jour du profil serveur.");
    }

    return {
        close, control: { type: "button" as const, title, onPress() {
            if (writing || operation || !closeGlobalPage()) return;
            const scope = foreground();
            if (!scope) return notice("Ouvre un salon de serveur avant de gérer son profil.");
            try {
                const records = read(scope);
                if (records) render(scope, records);
                else notice("Impossible de relire les profils du serveur.");
            } catch { notice("Impossible de relire les profils du serveur."); }
        } }
    };
}
