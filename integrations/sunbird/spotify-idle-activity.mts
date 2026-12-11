/*
 * Midnightcord port of the Spotify activity-on-idle setting.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

interface Host {
    settings: {
        define(schema: {
            spotifyActivityWhenIdleEnabled: {
                type: "switch"; title: string; default: boolean; onChange(value: boolean): void;
            };
        }): { readonly spotifyActivityWhenIdleEnabled: boolean; };
    };
    spotify?: { keepActivityWhenIdle?(): () => void; };
    onUnload?(cleanup: () => void): void;
}

export function registerSpotifyIdleActivity(
    host: Host,
    preferences: { enabled?: boolean; keepSpotifyActivityOnIdle?: boolean; } = {}
) {
    const spotify = host.spotify;
    if (typeof spotify?.keepActivityWhenIdle !== "function" || typeof host.onUnload !== "function") return;
    const keepActivity = spotify.keepActivityWhenIdle.bind(spotify);

    let active = true;
    let restore: (() => void) | undefined;
    function apply(enabled: boolean) {
        if (!active || enabled !== true) {
            const release = restore;
            restore = undefined;
            release?.();
        } else if (!restore) {
            restore = keepActivity();
        }
    }

    const settings = host.settings.define({
        spotifyActivityWhenIdleEnabled: {
            type: "switch",
            title: "Afficher l’activité Spotify même en cas d’inactivité",
            default: preferences.enabled === true && preferences.keepSpotifyActivityOnIdle === true,
            onChange: apply
        }
    });

    function refresh() {
        apply(settings.spotifyActivityWhenIdleEnabled);
    }

    host.onUnload(() => {
        active = false;
        apply(false);
    });
    refresh();
    return {
        title: "Activité Spotify en cas d’inactivité",
        description: "Garde l’activité Spotify visible pendant ton inactivité si son affichage est autorisé dans Discord.",
        refresh
    };
}
