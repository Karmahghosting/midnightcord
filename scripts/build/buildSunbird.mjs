/*
 * Midnightcord plugin bundle for an existing Sunbird host
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { build } from "esbuild";
import { zipSync } from "fflate";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, link, mkdtemp, readFile, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { readCloudBackupPreferences, readCloudQuickCss } from "../../integrations/sunbird/cloud-backup.mts";
import { readSunbirdCloudJsonPreferences, updateSunbirdCloudJsonPreferences } from "../../integrations/sunbird/cloud-json-restore.mts";
import { createSunbirdGifTeamsClient } from "../../integrations/sunbird/gif-teams-client.mts";
import preferencesModule from "../../integrations/sunbird/preferences.ts";
import cloudCrypto from "../../src/api/SettingsSync/cloudCrypto.ts";
import migrationEngine from "../../src/midnightcordplugins/vencordMigration/engine.ts";
import { readSunbirdClassicTranslations } from "./sunbirdLocale.mjs";
import { checkNarratorExports } from "./sunbirdNarrator.mjs";

const { readSunbirdPreferences } = preferencesModule;
const { MAX_JSON_BYTES } = migrationEngine;

const { values } = parseArgs({ options: {
    settings: { type: "string" },
    "cloud-key-stdin": { type: "boolean" },
    "cloud-loopback": { type: "boolean" },
    "cloud-loopback-write": { type: "boolean" },
    "cloud-json": { type: "boolean" },
    "cloud-json-update-settings": { type: "string" },
    "cloud-quickcss": { type: "string" },
    "teams-discord-id": { type: "string" },
    "teams-code": { type: "boolean" },
    "teams-membership": { type: "boolean" },
    "teams-invitations": { type: "boolean" },
    "teams-sharing": { type: "boolean" },
    "teams-management": { type: "boolean" },
    "native-cloud-library-url": { type: "string" },
    "native-media-library-url": { type: "string" },
    "native-cursors-library-url": { type: "string" },
    "native-image-viewer-library-url": { type: "string" },
    "native-stream-proof-library-url": { type: "string" },
    "native-vc-narrator-library-url": { type: "string" },
    "native-mic-loopback-library-url": { type: "string" },
    "native-voice-dictation-library-url": { type: "string" },
    "native-discord-bridge-library-url": { type: "string" },
    "native-local-libraries": { type: "boolean" },
    "desktop-suite": { type: "boolean" },
    "wasm": { type: "boolean" },
    "wasm-voice-intent": { type: "boolean" },
    "wasm-choice-settings": { type: "boolean" },
    "restore-json": { type: "boolean" },
    help: { type: "boolean" }
} });

if (values.help) {
    console.log("Usage: corepack pnpm buildSunbird [--settings <Midnightcord settings JSON> | --cloud-key-stdin [--cloud-json [--cloud-json-update-settings <Midnightcord settings JSON>] | --cloud-quickcss <nouveau-fichier.css> | --cloud-loopback [--cloud-loopback-write] | --teams-discord-id <id> [--teams-code [--teams-membership | --teams-invitations | --teams-sharing | --teams-management]]]]");
    console.log("Ajoute --restore-json à --settings ou à une lecture Cloud pour afficher uniquement les réglages importables, sans construire le plugin.");
    console.log("Utilise --cloud-key-stdin --cloud-quickcss <nouveau-fichier.css> pour restaurer le QuickCSS du Cloud dans un nouveau fichier local.");
    console.log("Utilise --cloud-key-stdin --cloud-loopback pour lire temporairement la sauvegarde Cloud dans Sunbird.");
    console.log("Ajoute --cloud-loopback-write pour autoriser aussi l’envoi automatique des réglages pris en charge vers le Cloud.");
    console.log("Ajoute --teams-membership à --teams-code pour créer ou rejoindre une team depuis Sunbird.");
    console.log("Utilise --teams-invitations avec --teams-code pour aussi gérer les invitations de tes teams.");
    console.log("Utilise --teams-sharing avec --teams-code pour aussi publier ou désactiver ton partage manuel de GIF.");
    console.log("Utilise --teams-management avec --teams-code pour aussi quitter une team ou gérer les membres des teams qui t’appartiennent.");
    console.log("Ajoute --native-cloud-library-url <https://…/Midnightcord-CloudEntropy-x64.dll> à la compilation pour produire la variante Cloud bidirectionnelle.");
    console.log("Ajoute --desktop-suite à --native-cloud-library-url pour réunir les outils de bureau dans le fichier Cloud bidirectionnel existant.");
    console.log("Ajoute --native-media-library-url <https://…/Midnightcord-Media-x64.dll> pour inclure MusicControls dans la suite de bureau.");
    console.log("Ajoute --native-cursors-library-url <https://…/Midnightcord-Native-Cursors-x64.dll> pour le plugin séparé CursorMacOS.");
    console.log("Ajoute --native-image-viewer-library-url <https://…/Midnightcord-Native-Image-Viewer-x64.dll> pour inclure ImageZoom et ImageOptimizer dans la suite de bureau.");
    console.log("Ajoute --native-stream-proof-library-url <https://…/Midnightcord-Native-Stream-Proof-x64.dll> pour inclure StreamProof dans la suite de bureau et produire le paquet autonome.");
    console.log("Ajoute --native-vc-narrator-library-url <https://…/Midnightcord-Native-Vc-Narrator-x64.dll> pour inclure VcNarrator dans la suite de bureau et produire le paquet autonome.");
    console.log("Ajoute --native-mic-loopback-library-url <https://…/Midnightcord-Mic-Loopback-x64.dll> pour inclure le test du micro dans la suite de bureau.");
    console.log("Ajoute --native-voice-dictation-library-url <https://…/Midnightcord-Voice-Dictation-x64.dll> pour inclure la dictée vocale Windows.");
    console.log("Ajoute --native-discord-bridge-library-url <https://…/Midnightcord-Discord-Bridge-x64.dll> pour inclure DiscordBridge sur Windows.");
    console.log("Utilise --native-local-libraries pour empaqueter les DLL Windows déjà compilées avec les plugins dans une archive de développement locale.");
    console.log("Ajoute --wasm pour compiler et valider aussi les composants Rust. Cargo, wasm32-unknown-unknown et wasm-tools sont requis.");
    console.log("Utilise --wasm-voice-intent pour lier CallTimer et VoiceStats à la sélection native du salon dans les SDK compatibles.");
    console.log("Utilise --wasm-choice-settings avec un SDK compatible pour partager les choix du module Rust de double-clic.");
    process.exit(0);
}

if (values.settings !== undefined && values["cloud-key-stdin"]) {
    throw new Error("Choisis un fichier de réglages ou une sauvegarde Cloud.");
}

const discordId = values["teams-discord-id"];
const restoreJson = values["restore-json"];
const cloudLoopback = values["cloud-loopback"];
const cloudLoopbackWrite = values["cloud-loopback-write"];
const quickCssFile = values["cloud-quickcss"];
const localNative = values["native-local-libraries"] === true;
const shareChoices = values["wasm-choice-settings"] === true;
const wasm = values.wasm || values["wasm-voice-intent"] || shareChoices || localNative;
if (localNative && Object.keys(values).some(option => option.startsWith("native-") && option.endsWith("-library-url"))) {
    throw new Error("Choisis le paquet natif local ou les adresses des bibliothèques hébergées.");
}
if (wasm && (restoreJson || cloudLoopback || quickCssFile !== undefined || discordId !== undefined || values["cloud-json"])) {
    const option = localNative ? "--native-local-libraries" : "--wasm";
    throw new Error("L’option " + option + " s’utilise pendant la compilation du plugin.");
}
let nativeCloudLibraryUrl;
if (values["native-cloud-library-url"] !== undefined) {
    try { nativeCloudLibraryUrl = new URL(values["native-cloud-library-url"]); } catch { }
    if (nativeCloudLibraryUrl?.protocol !== "https:" || nativeCloudLibraryUrl.username || nativeCloudLibraryUrl.password
        || nativeCloudLibraryUrl.port || nativeCloudLibraryUrl.search || nativeCloudLibraryUrl.hash
        || !nativeCloudLibraryUrl.pathname.toLowerCase().endsWith("/midnightcord-cloudentropy-x64.dll")) {
        throw new Error("Indique l’adresse HTTPS de Midnightcord-CloudEntropy-x64.dll, sans paramètres.");
    }
    if (cloudLoopback || restoreJson || quickCssFile !== undefined || discordId !== undefined || values["cloud-json"]) {
        throw new Error("L’option --native-cloud-library-url s’utilise pendant la compilation du plugin.");
    }
}
let nativeMediaLibraryUrl;
if (values["native-media-library-url"] !== undefined) {
    try { nativeMediaLibraryUrl = new URL(values["native-media-library-url"]); } catch { }
    if (nativeMediaLibraryUrl?.protocol !== "https:" || nativeMediaLibraryUrl.username || nativeMediaLibraryUrl.password
        || nativeMediaLibraryUrl.port || nativeMediaLibraryUrl.search || nativeMediaLibraryUrl.hash
        || !nativeMediaLibraryUrl.pathname.toLowerCase().endsWith("/midnightcord-media-x64.dll")) {
        throw new Error("Indique l’adresse HTTPS de Midnightcord-Media-x64.dll, sans paramètres.");
    }
    if (cloudLoopback || restoreJson || quickCssFile !== undefined || discordId !== undefined || values["cloud-json"]) {
        throw new Error("L’option --native-media-library-url s’utilise pendant la compilation du plugin.");
    }
}
function readWindowsLibraryUrl(option, filename) {
    if (values[option] === undefined) return;
    let url;
    try { url = new URL(values[option]); } catch { }
    if (url?.protocol !== "https:" || url.username || url.password || url.port || url.search || url.hash
        || !/^[a-z0-9][a-z0-9.-]*$/.test(url.hostname) || !url.pathname.toLowerCase().endsWith("/" + filename.toLowerCase())) {
        throw new Error("Indique l’adresse HTTPS de " + filename + ", sans paramètres.");
    }
    if (cloudLoopback || restoreJson || quickCssFile !== undefined || discordId !== undefined || values["cloud-json"]) {
        throw new Error("L’option --" + option + " s’utilise pendant la compilation du plugin.");
    }
    return url;
}
const entropyFile = "Midnightcord-CloudEntropy-x64.dll";
const mediaFile = "Midnightcord-Media-x64.dll";
const cursorsFile = "Midnightcord-Native-Cursors-x64.dll";
const imageViewerFile = "Midnightcord-Native-Image-Viewer-x64.dll";
const streamProofFile = "Midnightcord-Native-Stream-Proof-x64.dll";
const vcNarratorFile = "Midnightcord-Native-Vc-Narrator-x64.dll";
const micLoopbackFile = "Midnightcord-Mic-Loopback-x64.dll";
const voiceDictationFile = "Midnightcord-Voice-Dictation-x64.dll";
const discordBridgeFile = "Midnightcord-Discord-Bridge-x64.dll";
const nativeCursorsLibraryUrl = readWindowsLibraryUrl("native-cursors-library-url", cursorsFile);
const nativeImageViewerLibraryUrl = readWindowsLibraryUrl("native-image-viewer-library-url", imageViewerFile);
const nativeStreamProofLibraryUrl = readWindowsLibraryUrl("native-stream-proof-library-url", streamProofFile);
const nativeVcNarratorLibraryUrl = readWindowsLibraryUrl("native-vc-narrator-library-url", vcNarratorFile);
const nativeMicLoopbackLibraryUrl = readWindowsLibraryUrl("native-mic-loopback-library-url", micLoopbackFile);
const nativeVoiceDictationLibraryUrl = readWindowsLibraryUrl("native-voice-dictation-library-url", voiceDictationFile);
const nativeDiscordBridgeLibraryUrl = readWindowsLibraryUrl("native-discord-bridge-library-url", discordBridgeFile);
if (values["desktop-suite"] && !nativeCloudLibraryUrl && !localNative) {
    throw new Error("L’option --desktop-suite requiert une bibliothèque Cloud native, locale ou hébergée.");
}
if (quickCssFile !== undefined) {
    if (!values["cloud-key-stdin"] || restoreJson || cloudLoopback || cloudLoopbackWrite || values["cloud-json"]
        || values["cloud-json-update-settings"] !== undefined || discordId !== undefined || values["teams-code"]
        || values["teams-membership"] || values["teams-invitations"] || values["teams-sharing"] || values["teams-management"]) {
        throw new Error("--cloud-quickcss s’utilise avec --cloud-key-stdin, indépendamment des autres modes Cloud.");
    }
    if (extname(quickCssFile).toLowerCase() !== ".css") throw new Error("Choisis un nouveau fichier de destination .css.");
}
if (cloudLoopbackWrite && (!cloudLoopback || !values["cloud-key-stdin"])) {
    throw new Error("--cloud-loopback-write requiert --cloud-loopback et --cloud-key-stdin.");
}

if (cloudLoopback && (!values["cloud-key-stdin"] || values.settings !== undefined || values["cloud-json"]
    || values["cloud-json-update-settings"] !== undefined || restoreJson || discordId !== undefined || values["teams-code"])) {
    throw new Error("--cloud-loopback s’utilise uniquement avec --cloud-key-stdin.");
}

if (restoreJson && ((!values.settings && !values["cloud-key-stdin"]) || discordId !== undefined
    || values["teams-code"] || values["cloud-json-update-settings"] !== undefined)) {
    throw new Error("--restore-json requiert --settings ou une lecture Cloud, sans Teams GIF ni mise à jour Cloud.");
}

if (discordId !== undefined && (!values["cloud-key-stdin"] || !/^\d{17,20}$/.test(discordId))) {
    throw new Error("Le contrôle Teams GIF requiert --cloud-key-stdin et un ID Discord valide.");
}

if (values["teams-code"] && !discordId) throw new Error("--teams-code requiert --teams-discord-id.");
const teamScopes = ["membership", "invitations", "sharing", "management"].filter(scope => values["teams-" + scope]);
if (teamScopes.length > 1 || (teamScopes.length && !values["teams-code"])) {
    throw new Error("Choisis un seul type de session Teams GIF avec --teams-code.");
}
if (values["cloud-json"] && (!values["cloud-key-stdin"] || discordId !== undefined)) {
    throw new Error("--cloud-json requiert --cloud-key-stdin et s’utilise indépendamment de Teams GIF.");
}
if (values["cloud-json-update-settings"] !== undefined && (!values["cloud-json"] || !values["cloud-json-update-settings"])) {
    throw new Error("--cloud-json-update-settings requiert --cloud-json et un fichier de réglages.");
}

async function readSettingsFile(filePath) {
    const file = await stat(filePath);
    if (!file.isFile() || file.size > MAX_JSON_BYTES) throw new Error("La sauvegarde doit être un fichier JSON de 8 Mio maximum.");
    return readFile(filePath, "utf8");
}

async function writeRestoredQuickCss(filePath, css) {
    const destination = resolve(filePath);
    let staging;
    let stagedFile;
    try {
        staging = await mkdtemp(join(dirname(destination), ".midnightcord-quickcss-"));
        stagedFile = join(staging, "quickcss.css");
        await writeFile(stagedFile, css, { flag: "wx", mode: 0o600 });
        // Prefer atomic publication and keep the no-overwrite guarantee on volumes that reject hard links.
        try {
            await link(stagedFile, destination);
        } catch (error) {
            if (!["EINVAL", "ENOTSUP", "EPERM", "EXDEV"].includes(error?.code)) throw error;
            await copyFile(stagedFile, destination, constants.COPYFILE_EXCL);
        }
    } catch (error) {
        if (error?.code === "EEXIST") throw new Error("Le fichier QuickCSS de destination existe déjà.");
        throw new Error("Impossible d’enregistrer le QuickCSS dans le fichier demandé.");
    } finally {
        if (stagedFile) await unlink(stagedFile).catch(() => { });
        if (staging) await rmdir(staging).catch(() => { });
    }
}

function requestCloud(url, options) {
    return fetch(url, {
        ...options, redirect: "error", credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(15_000)
    });
}

async function fetchCloudText(url, options) {
    const response = await requestCloud(url, options);
    const text = response.ok ? await response.text() : "";
    return { status: response.status, ok: response.ok, text: () => text };
}

async function readKeyFromPipe() {
    if (process.stdin.isTTY) throw new Error("Fournis la clé Cloud via un flux d’entrée non interactif.");
    const chunks = [];
    let length = 0;
    for await (const chunk of process.stdin) {
        length += chunk.length;
        if (length > 128) throw new Error("L’entrée standard doit contenir une seule clé Cloud.");
        chunks.push(chunk);
    }
    const key = Buffer.concat(chunks).toString("utf8").trim();
    if (!/^mcc1-[A-Za-z0-9_-]{43}$/.test(key)) throw new Error("L’entrée standard doit contenir une clé Cloud Midnightcord valide.");
    return key;
}

async function runCloudLoopback(key, writeEnabled) {
    const { startSunbirdCloudLoopback } = await import("../../integrations/sunbird/cloud-loopback.mjs");
    let bridge;
    if (writeEnabled) {
        const { readCloudBackupSnapshot, writeCloudBackupPreferences } = await import("../../integrations/sunbird/cloud-backup.mts");
        bridge = await startSunbirdCloudLoopback(() => readCloudBackupSnapshot(key), {
            savePreferences: (patch, expected, signal) => writeCloudBackupPreferences(key, expected, patch, undefined, signal)
        });
    } else {
        bridge = await startSunbirdCloudLoopback(() => readCloudBackupPreferences(key, undefined, { preserveMissing: true }));
    }

    let interrupt;
    const interrupted = new Promise(resolve => { interrupt = resolve; });
    const onInterrupt = () => interrupt(130);
    const onTerminate = () => interrupt(143);
    process.once("SIGINT", onInterrupt);
    process.once("SIGTERM", onTerminate);
    try {
        console.log(writeEnabled ? "La réception et l’envoi automatiques des réglages compatibles sont activés." : "La session Cloud est en lecture seule.");
        console.log("Dans Sunbird, sélectionne la commande locale /midnightcord-cloud-demarrer dans le composeur.");
        console.log("Port : " + bridge.port + " · Code : " + bridge.code);
        console.log("Garde ce terminal ouvert. La liaison se ferme après 30 minutes ou avec Ctrl+C.");

        const signalExitCode = await Promise.race([bridge.closed.then(() => undefined), interrupted]);
        if (signalExitCode !== undefined) process.exitCode = signalExitCode;
    } finally {
        process.off("SIGINT", onInterrupt);
        process.off("SIGTERM", onTerminate);
        await bridge.close();
    }
}

const preferenceOptions = restoreJson ? { preserveMissing: true } : undefined;
let preferences = {};
if (values.settings) {
    preferences = readSunbirdPreferences(await readSettingsFile(values.settings), {
        ...preferenceOptions, includeLocalLoggerExclusions: true, includeLocalLanguage: !restoreJson,
        includeLocalRoleColor: !restoreJson, includeLocalVoiceJoin: !restoreJson
    });
} else if (values["cloud-key-stdin"]) {
    const key = await readKeyFromPipe();
    if (quickCssFile !== undefined) {
        await writeRestoredQuickCss(quickCssFile, await readCloudQuickCss(key));
        console.log("QuickCSS restauré dans le fichier demandé. Dans Sunbird, sélectionne ce fichier via /midnightcord-quickcss.");
        process.exit(0);
    } else if (cloudLoopback) {
        try { await runCloudLoopback(key, cloudLoopbackWrite); } catch { throw new Error("Impossible de maintenir la liaison Cloud locale."); }
    } else if (values["cloud-json"]) {
        const source = values["cloud-json-update-settings"];
        if (source !== undefined) {
            const backup = await readSettingsFile(source);
            const { changed, version } = await updateSunbirdCloudJsonPreferences(fetchCloudText, key, backup, cloudCrypto.encryptCloudPayload);
            console.log("Cloud Midnightcord : " + changed + " réglage(s) mis à jour, révision " + version + ".");
            process.exit(0);
        }
        preferences = await readSunbirdCloudJsonPreferences(fetchCloudText, key, preferenceOptions);
    } else if (!discordId) {
        preferences = await readCloudBackupPreferences(key, undefined, preferenceOptions);
    } else {
        const bearer = await cloudCrypto.deriveGifTeamsAuthorization(key, discordId);

        if (values["teams-code"]) {
            const scope = teamScopes[0] ?? "read";
            let code;
            try {
                const url = "https://api.midnightcord.fr/v1/cloud/gif-teams/native-session" + (scope === "read" ? "" : "?scope=" + scope);
                const response = await requestCloud(url, {
                    method: "POST",
                    headers: { Authorization: "Bearer " + bearer }
                });
                if (!response.ok) throw new Error();
                ({ code } = await response.json());
                const prefix = { management: "mct-mgmt.", sharing: "mct-gifs.", invitations: "mct-host.", membership: "mct-team.", read: "mct-link." }[scope];
                if (typeof code !== "string" || !code.startsWith(prefix) || !/^[A-Za-z0-9_-]{22}$/.test(code.slice(prefix.length))) throw new Error();
            } catch {
                throw new Error("Impossible de créer une session Teams GIF. Vérifie que le service accepte les sessions natives.");
            }
            console.log(code);
        } else {
            const teams = createSunbirdGifTeamsClient(fetchCloudText, () => bearer);
            const { teams: available } = await teams.listTeams();
            console.log("Teams GIF : " + available.length + " équipe(s) accessibles.");
        }
        process.exit(0);
    }
}

if (restoreJson) {
    console.log(JSON.stringify({ plugins: preferences }));
} else if (!cloudLoopback) {
    const root = resolve(import.meta.dirname, "../..");
    const { version } = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"));
    const classicTranslations = JSON.stringify(readSunbirdClassicTranslations(await readFile(
        resolve(root, "src/midnightcordplugins/autoTranslateMidnightcord/index.ts"), "utf8"
    )));
    const { ChannelBadges, FindReply, GameActivityToggle, MemberCount, MessageFetchTimer, MessageNotifier, PermissionsViewer, PreviewMessage,
        UnsuppressEmbeds, ...basePreferences } = preferences;
    const installedVersion = JSON.stringify(version);
    const defaults = {
        MIDNIGHTCORD_SUNBIRD_PREFERENCES: JSON.stringify(basePreferences),
        MIDNIGHTCORD_SUNBIRD_NATIVE_ENTROPY: "null",
        MIDNIGHTCORD_SUNBIRD_NATIVE_GIFS: "false",
        MIDNIGHTCORD_SUNBIRD_CLASSIC_TRANSLATIONS: classicTranslations,
        MIDNIGHTCORD_SUNBIRD_VERSION: installedVersion
    };
    const builds = [
        {
            entry: "entry.mjs", name: "Midnightcord.js", permissions: "http messages",
            description: "Midnightcord pour Sunbird (Backpack et outils natifs portés)",
            define: defaults
        },
        {
            entry: "entry.mjs", name: "Midnightcord-TeamsGifNative.js", permissions: "http messages discord-read",
            description: "Midnightcord pour Sunbird avec partage des favoris GIF Discord",
            define: { ...defaults, MIDNIGHTCORD_SUNBIRD_NATIVE_GIFS: "true" }
        },
        {
            entry: "server-list-entry.mjs", name: "Midnightcord-ServerListIndicators.js", permissions: "discord-write",
            description: "Midnightcord · Compteurs locaux d’amis en ligne et de serveurs"
        },
        {
            entry: "secret-guard-edits-entry.mjs", name: "Midnightcord-SecretGuardEdits.js", permissions: "discord-write", platform: "desktop",
            description: "Midnightcord · Vérification locale du texte des modifications de messages"
        },
        {
            entry: "unsuppress-embeds-entry.mjs", name: "Midnightcord-UnsuppressEmbeds.js", permissions: "discord-read discord-write", platform: "windows-x86_64",
            description: "Midnightcord · Masquer et réafficher les aperçus d’un message",
            define: { MIDNIGHTCORD_SUNBIRD_UNSUPPRESS_EMBEDS: JSON.stringify(UnsuppressEmbeds ?? {}) }
        },
        {
            entry: "message-fetch-timer-entry.mjs", name: "Midnightcord-MessageFetchTimer.js", permissions: "discord-write", platform: "windows-x86_64",
            description: "Midnightcord · Temps de réponse réseau des messages",
            define: { MIDNIGHTCORD_SUNBIRD_MESSAGE_FETCH_TIMER: JSON.stringify(MessageFetchTimer ?? {}) }
        },
        {
            entry: "channel-badges-entry.mjs", name: "Midnightcord-ChannelBadges.js", permissions: "gateway",
            description: "Midnightcord · Badges des salons visibles",
            define: { MIDNIGHTCORD_SUNBIRD_CHANNEL_BADGES: JSON.stringify(ChannelBadges ?? {}) }
        },
        {
            entry: "message-notifier-entry.mjs", name: "Midnightcord-MessageNotifier.js", permissions: "gateway",
            description: "Midnightcord · Alertes pour les contacts choisis",
            define: { MIDNIGHTCORD_SUNBIRD_MESSAGE_NOTIFIER: JSON.stringify(MessageNotifier ?? {}) }
        },
        {
            entry: "find-reply-entry.mjs", name: "Midnightcord-FindReply.js", permissions: "gateway",
            description: "Midnightcord · Navigation dans les réponses en cache",
            define: { MIDNIGHTCORD_SUNBIRD_FIND_REPLY: JSON.stringify(FindReply ?? {}) }
        },
        {
            entry: "game-activity-toggle-entry.mjs", name: "Midnightcord-GameActivityToggle.js",
            permissions: "discord-read discord-write", platform: "windows-x86_64",
            description: "Midnightcord · Visibilité de l’activité de jeu près du micro",
            define: { MIDNIGHTCORD_SUNBIRD_GAME_ACTIVITY_TOGGLE: JSON.stringify(GameActivityToggle ?? {}) }
        },
        {
            entry: "fast-pfp-entry.mjs", name: "Midnightcord-FastPFP.js",
            permissions: "discord-read discord-write http", platform: "windows-x86_64",
            description: "Midnightcord · Photo de profil ou bannière depuis une image jointe"
        },
        {
            entry: "profile-sets-entry.mjs", name: "Midnightcord-ProfileSets.js",
            permissions: "discord-read discord-write http", platform: "windows-x86_64",
            description: "Midnightcord · Profils d’images et profils de serveur"
        },
        {
            entry: "pause-invites-forever-entry.mjs", name: "Midnightcord-PauseInvitesForever.js",
            permissions: "discord-read discord-write", platform: "windows-x86_64",
            description: "Midnightcord · Suspension sans limite des invitations du serveur actif"
        },
        {
            entry: "permissions-viewer-entry.mjs", name: "Midnightcord-PermissionsViewer.js", permissions: "discord-read", platform: "desktop",
            description: "Midnightcord · Permissions des rôles et des salons",
            define: { MIDNIGHTCORD_SUNBIRD_PERMISSIONS_VIEWER: JSON.stringify(PermissionsViewer ?? {}) }
        },
        {
            entry: "preview-message-entry.mjs", name: "Midnightcord-PreviewMessage.js", permissions: "gateway", platform: "desktop",
            description: "Midnightcord · Aperçu des conversations depuis le cache",
            define: { MIDNIGHTCORD_SUNBIRD_PREVIEW_MESSAGE: JSON.stringify(PreviewMessage ?? {}) }
        },
        {
            entry: "member-count-entry.mjs", name: "Midnightcord-MemberCount.js", permissions: "discord-read",
            description: "Midnightcord · Compteurs dans les infobulles des serveurs",
            define: { MIDNIGHTCORD_SUNBIRD_MEMBER_COUNT: JSON.stringify(MemberCount ?? {}) }
        }
    ];
    const cachedLibraries = new Map();
    async function readWindowsLibrary(url, filename, maxBytes) {
        if (!url && !localNative) return null;
        const path = resolve(root, "dist/sunbird/native", filename);
        const file = await stat(path).catch(() => undefined);
        if (!file?.isFile() || file.size < 1024 || file.size > maxBytes) {
            throw new Error("Compile d’abord " + filename + " dans dist/sunbird/native.");
        }
        const image = await readFile(path);
        const pe = image.length >= 1024 ? image.readUInt32LE(60) : 0;
        // DOS magic, a complete PE header, AMD64, the DLL flag, and a PE32+ optional header.
        if (image.length !== file.size || image.readUInt16LE(0) !== 0x5a4d || pe < 64 || pe > image.length - 26
            || image.readUInt32LE(pe) !== 0x00004550 || image.readUInt16LE(pe + 4) !== 0x8664
            || (image.readUInt16LE(pe + 22) & 0x2000) === 0 || image.readUInt16LE(pe + 24) !== 0x20b) {
            throw new Error(filename + " doit être une bibliothèque Windows x64.");
        }
        if (filename === vcNarratorFile) checkNarratorExports(image, pe);
        const sha256 = createHash("sha256").update(image).digest("hex");
        if (url) return { url: url.href, sha256 };
        cachedLibraries.set(`native/${sha256}.dll`, image);
        return { cached: true, sha256 };
    }

    let nativeEntropy = null;
    if (nativeCloudLibraryUrl) {
        const path = resolve(root, "dist/sunbird/native", entropyFile);
        const file = await stat(path).catch(() => undefined);
        if (!file?.isFile() || file.size < 256 || file.size > 65_536) {
            throw new Error("Compile d’abord Midnightcord-CloudEntropy-x64.dll avec integrations/sunbird/native-entropy/build.ps1.");
        }
        const sha256 = createHash("sha256").update(await readFile(path)).digest("hex");
        nativeEntropy = { url: nativeCloudLibraryUrl.href, sha256 };
    } else if (localNative) {
        nativeEntropy = await readWindowsLibrary(undefined, entropyFile, 65_536);
    }
    if (nativeEntropy && !localNative && !values["desktop-suite"]) {
        builds.push({
            entry: "entry.mjs", name: "Midnightcord-CloudBidirectional.js", permissions: "http messages native discord-read", platform: "windows-x86_64",
            description: "Midnightcord pour Sunbird avec synchronisation Cloud bidirectionnelle",
            define: {
                ...defaults,
                MIDNIGHTCORD_SUNBIRD_NATIVE_GIFS: "true",
                MIDNIGHTCORD_SUNBIRD_NATIVE_ENTROPY: JSON.stringify(nativeEntropy)
            }
        });
    }
    let nativeMedia = null;
    if (nativeMediaLibraryUrl) {
        const path = resolve(root, "dist/sunbird/native", mediaFile);
        const file = await stat(path).catch(() => undefined);
        if (!file?.isFile() || file.size < 1_024 || file.size > 8 * 1024 * 1024) {
            throw new Error("Compile d’abord Midnightcord-Media-x64.dll avec integrations/sunbird/native-media/build.ps1.");
        }
        nativeMedia = { url: nativeMediaLibraryUrl.href, sha256: createHash("sha256").update(await readFile(path)).digest("hex") };
    } else if (localNative) {
        nativeMedia = await readWindowsLibrary(undefined, mediaFile, 8 * 1024 * 1024);
    }
    const [nativeCursors, nativeImageViewer, nativeStreamProof, nativeVcNarrator, nativeMicLoopback, nativeVoiceDictation, nativeDiscordBridge] = await Promise.all([
        readWindowsLibrary(nativeCursorsLibraryUrl, cursorsFile, 16 * 1024 * 1024),
        readWindowsLibrary(nativeImageViewerLibraryUrl, imageViewerFile, 8 * 1024 * 1024),
        readWindowsLibrary(nativeStreamProofLibraryUrl, streamProofFile, 8 * 1024 * 1024),
        readWindowsLibrary(nativeVcNarratorLibraryUrl, vcNarratorFile, 8 * 1024 * 1024),
        readWindowsLibrary(nativeMicLoopbackLibraryUrl, micLoopbackFile, 8 * 1024 * 1024),
        readWindowsLibrary(nativeVoiceDictationLibraryUrl, voiceDictationFile, 8 * 1024 * 1024),
        readWindowsLibrary(nativeDiscordBridgeLibraryUrl, discordBridgeFile, 1024 * 1024)
    ]);
    if (nativeCursors) {
        builds.push({
            entry: "cursor-macos-entry.mjs", name: "Midnightcord-CursorMacOS.js", permissions: "native", platform: "windows-x86_64",
            description: "Midnightcord · Curseurs macOS temporaires dans la session Windows",
            define: { MIDNIGHTCORD_SUNBIRD_NATIVE_CURSORS: JSON.stringify(nativeCursors) }
        });
    }
    if (nativeStreamProof) {
        builds.push({
            entry: "stream-proof-entry.mjs", name: "Midnightcord-StreamProof.js", permissions: "native", platform: "windows-x86_64",
            description: "Midnightcord · Protection des captures de la fenêtre Discord",
            define: { MIDNIGHTCORD_SUNBIRD_NATIVE_STREAM_PROOF: JSON.stringify(nativeStreamProof) }
        });
    }
    if (nativeVcNarrator) {
        builds.push({
            entry: "vc-narrator-entry.mjs", name: "Midnightcord-VcNarrator.js", permissions: "gateway native", platform: "windows-x86_64",
            description: "Midnightcord · Annonces des événements vocaux",
            define: {
                MIDNIGHTCORD_SUNBIRD_NATIVE_VC_NARRATOR: JSON.stringify(nativeVcNarrator),
                MIDNIGHTCORD_SUNBIRD_VC_NARRATOR: JSON.stringify(preferences.VcNarratorCustom ?? {})
            }
        });
    }
    const desktopNative = Boolean(nativeEntropy || nativeMedia || nativeImageViewer || nativeStreamProof || nativeVcNarrator
        || nativeMicLoopback || nativeVoiceDictation || nativeDiscordBridge);
    const desktopSuite = {
        entry: "desktop-suite-entry.mjs",
        name: values["desktop-suite"] ? "Midnightcord-CloudBidirectional.js" : "Midnightcord-DesktopSuite.js",
        permissions: desktopNative ? "http messages discord-read discord-write gateway native" : "http messages discord-read discord-write gateway",
        platform: desktopNative ? "windows-x86_64" : "windows",
        description: "Midnightcord pour Sunbird · Backpack et modules de bureau avec les réglages Cloud",
        sidecarDeclarations: [],
        define: {
            MIDNIGHTCORD_SUNBIRD_PREFERENCES: JSON.stringify(preferences),
            MIDNIGHTCORD_SUNBIRD_NATIVE_ENTROPY: JSON.stringify(nativeEntropy ?? null),
            MIDNIGHTCORD_SUNBIRD_NATIVE_MEDIA: JSON.stringify(nativeMedia),
            MIDNIGHTCORD_SUNBIRD_NATIVE_IMAGE_VIEWER: JSON.stringify(nativeImageViewer),
            MIDNIGHTCORD_SUNBIRD_NATIVE_STREAM_PROOF: JSON.stringify(nativeStreamProof),
            MIDNIGHTCORD_SUNBIRD_NATIVE_VC_NARRATOR: JSON.stringify(nativeVcNarrator),
            MIDNIGHTCORD_SUNBIRD_NATIVE_MIC_LOOPBACK: JSON.stringify(nativeMicLoopback),
            MIDNIGHTCORD_SUNBIRD_NATIVE_VOICE_DICTATION: JSON.stringify(nativeVoiceDictation),
            MIDNIGHTCORD_SUNBIRD_NATIVE_DISCORD_BRIDGE: JSON.stringify(nativeDiscordBridge),
            MIDNIGHTCORD_SUNBIRD_CLASSIC_TRANSLATIONS: classicTranslations,
            MIDNIGHTCORD_SUNBIRD_VERSION: installedVersion
        }
    };
    builds.push(desktopSuite);
    let wasmComponents = [];
    if (wasm) {
        const { buildSunbirdWasm } = await import("./buildSunbirdWasm.mjs");
        const { wasmSettingsSuite } = await import("../../integrations/sunbird/wasm-settings-providers.mjs");
        const { names, companions, settingsSidecars } = await buildSunbirdWasm(root, desktopSuite.name.slice(0, -3), {
            localVoiceIntent: values["wasm-voice-intent"] === true, shareChoices
        });
        wasmComponents = names;
        desktopSuite.define.MIDNIGHTCORD_SUNBIRD_SHARE_SETTINGS = "true";
        desktopSuite.define.MIDNIGHTCORD_SUNBIRD_SHARE_CHOICE_SETTINGS = JSON.stringify(shareChoices);
        desktopSuite.define.MIDNIGHTCORD_SUNBIRD_COMPANION_MODULES = JSON.stringify(companions.map(({ id }) => id));
        for (const { id, sha256 } of companions) {
            desktopSuite.sidecarDeclarations.push("// @companion-settings " + wasmSettingsSuite + " " + id + " " + sha256);
        }
        for (const { id, sha256, writable, syncable } of settingsSidecars) {
            const peer = wasmSettingsSuite + " " + id + " " + sha256;
            desktopSuite.sidecarDeclarations.push("// @sidecar-read " + peer);
            if (writable) desktopSuite.sidecarDeclarations.push("// @sidecar-write " + peer);
            if (syncable) desktopSuite.sidecarDeclarations.push("// @sidecar-sync " + peer);
        }
        console.log("Sunbird : " + names.length + " composants Rust validés dans dist/sunbird.");
    }
    await Promise.all(builds.map(({ entry, name, permissions, description, define, platform = "windows", sidecarDeclarations = [] }) => build({
        absWorkingDir: root,
        entryPoints: ["integrations/sunbird/" + entry],
        outfile: resolve(root, "dist/sunbird", name),
        bundle: true,
        format: "iife",
        platform: "neutral",
        // Keep the initial QuickJS parse and evaluation inside Sunbird's callback budget.
        ...(entry === "desktop-suite-entry.mjs" && { mainFields: ["main"], minify: true, lineLimit: 240 }),
        target: "es2020",
        legalComments: "inline",
        define,
        banner: { js: [
            "// @description " + description,
            "// @version " + version,
            "// @author Midnightcord contributors",
            "// @platform " + platform,
            "// @permissions " + permissions,
            "// @enabled false",
            ...sidecarDeclarations
        ].join("\n") }
    })));
    if (localNative) {
        const output = resolve(root, "dist/sunbird");
        const files = [desktopSuite.name, "Midnightcord-CursorMacOS.js", ...wasmComponents];
        const plugins = await Promise.all(files.map(async name => [`plugins/${name}`, await readFile(join(output, name))]));
        const libraries = [...cachedLibraries].sort(([first], [second]) => first.localeCompare(second));
        const archive = zipSync(Object.fromEntries([...plugins, ...libraries]), { level: 1, mtime: new Date(1980, 0, 1) });
        const name = "Midnightcord-Sunbird-local.zip";
        const staging = await mkdtemp(join(output, ".sunbird-local-"));
        const stagedArchive = join(staging, name);
        try {
            await writeFile(stagedArchive, archive, { flag: "wx" });
            await rename(stagedArchive, join(output, name));
        } finally {
            await unlink(stagedArchive).catch(error => {
                if (error.code !== "ENOENT") throw error;
            });
            await rmdir(staging);
        }
        console.log("Paquet Sunbird local enregistré dans dist/sunbird/Midnightcord-Sunbird-local.zip.");
    }
    if (!values["desktop-suite"]) console.log("Sunbird : dist/sunbird/Midnightcord-DesktopSuite.js (réglages Cloud réunis pour les modules de bureau).");
    console.log("Sunbird : dist/sunbird/Midnightcord.js (" + Object.keys(basePreferences).length + " plugin(s) avec des réglages importés).");
    console.log("Sunbird : dist/sunbird/Midnightcord-TeamsGifNative.js (lecture des favoris si Sunbird fournit favoriteGifs).");
    console.log("Sunbird : dist/sunbird/Midnightcord-ServerListIndicators.js (compteurs optionnels).");
    console.log("Sunbird : dist/sunbird/Midnightcord-SecretGuardEdits.js (contrôle optionnel des modifications).");
    console.log("Sunbird : dist/sunbird/Midnightcord-UnsuppressEmbeds.js (affichage des aperçus sur demande).");
    console.log("Sunbird : dist/sunbird/Midnightcord-MessageFetchTimer.js (temps de réponse réseau des messages).");
    console.log("Sunbird : dist/sunbird/Midnightcord-ChannelBadges.js (badges optionnels).");
    console.log("Sunbird : dist/sunbird/Midnightcord-MessageNotifier.js (alertes optionnelles, avec l’API du salon actif).");
    console.log("Sunbird : dist/sunbird/Midnightcord-FindReply.js (navigation dans les réponses en cache).");
    console.log("Sunbird : dist/sunbird/Midnightcord-PermissionsViewer.js (lecture des permissions Discord).");
    console.log("Sunbird : dist/sunbird/Midnightcord-PreviewMessage.js (aperçu local via les pages révocables).");
    console.log("Sunbird : dist/sunbird/Midnightcord-ProfileSets.js (application des images de profil depuis les réglages).");
    console.log("Sunbird : dist/sunbird/Midnightcord-MemberCount.js (comptage dans les infobulles).");
    if (nativeCursorsLibraryUrl) console.log("Sunbird : dist/sunbird/Midnightcord-CursorMacOS.js (module optionnel Windows x64).");
    if (nativeStreamProofLibraryUrl) console.log("Sunbird : dist/sunbird/Midnightcord-StreamProof.js (protection optionnelle Windows x64).");
    if (nativeVcNarratorLibraryUrl) console.log("Sunbird : dist/sunbird/Midnightcord-VcNarrator.js (annonces vocales locales sous Windows x64).");
    if (nativeCloudLibraryUrl) console.log("Sunbird : dist/sunbird/Midnightcord-CloudBidirectional.js (pour la bibliothèque native x64 épinglée).");
}
