/*
 * Local Midnightcord capability report for Sunbird.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

type SupportProbe = { supported?(): boolean; };
type Feature = { title: string; };
type RegisteredFeatures = () => readonly Feature[];
type ReadModuleState = (feature: Feature) => boolean | undefined;

interface Host {
    platform?: unknown;
    settings: {
        define(schema: { clientDiagnosticsEnabled: { type: "switch"; title: string; default: boolean; }; }): { clientDiagnosticsEnabled: boolean; };
    };
    ui: {
        showSheet?(options: { title: string; text: string; options: string[]; }): Promise<number>;
        copy?(text: string): void;
        toast?(text: string): void;
        addComposerButton?: unknown;
        addMessageAction?: unknown;
        addMenuAction?: unknown;
        addMessageAccessory?: unknown;
        addProfileSection?: unknown;
        addProfileTab?: unknown;
        notify?: unknown;
        openUrl?: unknown;
        disableCallIdle?: unknown;
        hideCount?: unknown;
        hide?: unknown;
    };
    messages?: { onSend?: unknown; };
    storage?: { get?: unknown; set?: unknown; };
    commands?: { register?: unknown; };
    fetch?: unknown;
    fonts?: SupportProbe;
    themes?: SupportProbe;
    onUnload?(cleanup: () => void): void;
}

const title = "Diagnostic client";
const platforms = new Map<string, string>([
    ["windows", "Windows"], ["linux", "Linux"], ["macos", "macOS"], ["android", "Android"], ["ios", "iOS"]
]);
const knownFeatures = [
    title, "Convertisseur d’unités", "Liens de messages", "Markdown des émojis", "Mentions", "Liens de profils", "Identifiant Discord",
    "Liens de stickers", "Données des messages", "Délai des messages", "Heure des réponses", "QuickCSS", "Indicateurs de ton",
    "Avatars des auteurs", "MoreCommands", "Polices installées", "Unindent", "TalkInReverse", "Horodatages Discord",
    "Majuscules automatiques", "ClearURLs", "SecretGuard", "Rappels de messages", "Restauration Cloud", "Teams GIF",
    "Messages épinglés", "Signature", "Remplacement de texte", "CustomCommands", "Noms des images",
    "GoogleThat", "Mise en forme du texte", "LocalOCR", "ImageOptimizer", "GifConvertor", "NoPendingCount", "Appels en cas d’inactivité", "Simplifier l’interface", "SaveThem",
    "Heure précise des messages", "Calculatrice locale", "Badges publics Discord", "Noms des auteurs", "Abréviations", "Couleurs des messages",
    "Visionneuse d’avatars", "Tableaux Markdown", "Blocs de code", "Lien des images", "Puces en texte", "Libellés des GIF", "Ingtoninator",
    "Aperçu des messages liés", "Aperçu ZIP", "Mode compact", "Copier le contenu d’un fichier", "Liens magnet",
    "Recherche d’image inversée", "Boutons du composeur", "Mode discret", "Horodatages personnalisés", "Durée du timeout",
    "DeArrow", "Téléchargement des vocaux", "Afficher les spoilers", "Libellé Webhook", "Bibliothèque de thèmes",
    "Activité Spotify en cas d’inactivité", "Images originales", "Favoris chiffrés",
    "ChannelBadges", "FindReply", "MemberCount", "MessageNotifier", "Couronne du propriétaire", "Aperçu des conversations", "Permissions",
    "EncryptedMessage", "Exporter les GIF favoris", "Exporter le DM en cache", "Sauvegarder mon profil", "Enregistrer une vidéo jointe"
];

function nativeSupport(probe: SupportProbe | undefined) {
    try {
        if (typeof probe?.supported !== "function") return "Vérification indisponible";
        return probe.supported() === true ? "Prise en charge annoncée" : "Indisponible sur cet hôte";
    } catch { return "Vérification indisponible"; }
}

function selectedFeatures(registeredFeatures?: RegisteredFeatures, readModuleState?: ReadModuleState) {
    if (!registeredFeatures) return "Liste indisponible";
    try {
        const registered = registeredFeatures();
        if (!Array.isArray(registered)) return "Liste indisponible";
        const byTitle = new Map(registered.map(feature => [feature.title, feature]));
        const lines = [];
        for (const name of knownFeatures) {
            const feature = byTitle.get(name);
            if (!feature) continue;
            let enabled: boolean | undefined;
            try { enabled = readModuleState?.(feature); } catch { }
            const state = enabled === true ? " · Activé" : enabled === false ? " · Désactivé" : "";
            lines.push(`• ${name}${state}`);
        }
        return lines.length ? lines.join("\n") : "Aucune fonction du catalogue détectée";
    } catch { return "Liste indisponible"; }
}

function report(host: Host, registeredFeatures?: RegisteredFeatures, readModuleState?: ReadModuleState) {
    const { ui, platform } = host;
    const platformName = typeof platform === "string" ? platforms.get(platform) : undefined;
    const interfaces = [
        ["Bouton du composeur", typeof ui.addComposerButton === "function"],
        ["Menus de messages", typeof ui.addMessageAction === "function"],
        ["Menus contextuels", typeof ui.addMenuAction === "function"],
        ["Accessoires de messages", typeof ui.addMessageAccessory === "function"],
        ["Sections de profil", typeof ui.addProfileSection === "function"],
        ["Onglets de profil", typeof ui.addProfileTab === "function"],
        ["Commandes locales", typeof host.commands?.register === "function"],
        ["Traitement du texte à l’envoi", typeof host.messages?.onSend === "function"],
        ["Stockage local", typeof host.storage?.get === "function" && typeof host.storage.set === "function"],
        ["Notifications", typeof ui.notify === "function"],
        ["Ouverture de liens", typeof ui.openUrl === "function"],
        ["Requêtes HTTP", typeof host.fetch === "function"],
        ["Contrôle de la déconnexion pour inactivité", typeof ui.disableCallIdle === "function"],
        ["Masquage des compteurs", typeof ui.hideCount === "function"],
        ["Masquage d’éléments d’interface", typeof ui.hide === "function"]
    ] as const;
    return [
        `Plateforme Sunbird · ${platformName ?? "Inconnue"}`,
        "",
        "Interfaces exposées par Sunbird",
        ...interfaces.map(([name, present]) => `${name} · ${present ? "Exposée" : "Absente"}`),
        "",
        "Prise en charge déclarée par l’hôte",
        `Thèmes · ${nativeSupport(host.themes)}`,
        `Polices · ${nativeSupport(host.fonts)}`,
        "",
        "Fonctions Midnightcord enregistrées",
        selectedFeatures(registeredFeatures, readModuleState)
    ].join("\n");
}

export function registerClientDiagnostics(
    host: Host, defaults: { enabled?: boolean; } = {},
    registeredFeatures?: RegisteredFeatures, readModuleState?: ReadModuleState
) {
    const { ui } = host;
    if (typeof ui.showSheet !== "function" || typeof ui.copy !== "function") return;
    const settings = host.settings.define({
        clientDiagnosticsEnabled: { type: "switch", title: "Activer le diagnostic local Sunbird", default: defaults.enabled === true }
    });
    let active = true;
    let pending = false;
    host.onUnload?.(() => { active = false; });

    return {
        title,
        description: "Vérifie les interfaces Sunbird et les fonctions Midnightcord disponibles dans cette session.",
        buttons: [{
            label: "Ouvrir le diagnostic",
            async onPress() {
                if (!active || pending) return;
                if (settings.clientDiagnosticsEnabled !== true) {
                    ui.toast?.("Active le diagnostic local dans les réglages Midnightcord.");
                    return;
                }
                pending = true;
                try {
                    const text = report(host, registeredFeatures, readModuleState);
                    const choice = await ui.showSheet?.({ title, text, options: ["Copier le rapport", "Fermer"] });
                    if (choice === 0 && active && settings.clientDiagnosticsEnabled === true) ui.copy?.(text);
                } catch {
                    if (active) ui.toast?.("Impossible d’afficher le diagnostic Sunbird.");
                } finally { pending = false; }
            }
        }]
    };
}
