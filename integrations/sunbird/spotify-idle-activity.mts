/*
 * Midnightcord port of Spotify playback and presence settings.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

interface SpotifySwitch {
    type: "switch";
    title: string;
    default: boolean;
    onChange(value: boolean): void;
}

interface Host {
    settings: {
        define<Key extends string>(schema: Record<Key, SpotifySwitch>): Readonly<Record<Key, boolean>>;
    };
    spotify?: {
        keepActivityWhenIdle?(): () => void;
        keepPlayingInVoice?(): () => void;
    };
    onUnload?(cleanup: () => void): void;
}

function holdBehavior(keep: () => () => void) {
    let active = true;
    let restore: (() => void) | undefined;
    function apply(enabled: boolean) {
        if (!active || enabled !== true) {
            const release = restore;
            restore = undefined;
            release?.();
        } else if (!restore) {
            restore = keep();
        }
    }

    function stop() {
        active = false;
        apply(false);
    }

    return { apply, stop };
}

export function registerSpotifyIdleActivity(
    host: Host,
    preferences: { enabled?: boolean; keepSpotifyActivityOnIdle?: boolean; } = {}
) {
    const spotify = host.spotify;
    if (typeof spotify?.keepActivityWhenIdle !== "function" || typeof host.onUnload !== "function") return;
    const hold = holdBehavior(spotify.keepActivityWhenIdle.bind(spotify));

    const settings = host.settings.define({
        spotifyActivityWhenIdleEnabled: {
            type: "switch",
            title: "Afficher l’activité Spotify même en cas d’inactivité",
            default: preferences.enabled === true && preferences.keepSpotifyActivityOnIdle === true,
            onChange: hold.apply
        }
    });

    function refresh() {
        hold.apply(settings.spotifyActivityWhenIdleEnabled);
    }

    host.onUnload(hold.stop);
    refresh();
    return {
        title: "Activité Spotify en cas d’inactivité",
        description: "Garde l’activité Spotify visible pendant ton inactivité si son affichage est autorisé dans Discord.",
        refresh
    };
}

export function registerSpotifyVoicePlayback(
    host: Host,
    preferences: { enabled?: boolean; noSpotifyAutoPause?: boolean; } = {}
) {
    const spotify = host.spotify;
    if (typeof spotify?.keepPlayingInVoice !== "function" || typeof host.onUnload !== "function") return;
    const hold = holdBehavior(spotify.keepPlayingInVoice.bind(spotify));

    const settings = host.settings.define({
        spotifyVoicePlaybackEnabled: {
            type: "switch",
            title: "Continuer la lecture Spotify pendant les appels vocaux",
            default: preferences.enabled === true && preferences.noSpotifyAutoPause === true,
            onChange: hold.apply
        }
    });

    function refresh() {
        hold.apply(settings.spotifyVoicePlaybackEnabled);
    }

    host.onUnload(hold.stop);
    refresh();
    return {
        title: "Lecture Spotify en vocal",
        description: "Garde la lecture Spotify active quand tu parles pendant un appel vocal.",
        refresh
    };
}
