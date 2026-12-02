/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { Patch } from "@utils/types";

const RECOVERY_GRACE_MS = 12_000;

interface StopTimer {
    isStarted(): boolean;
    start(delay: number, callback: () => void): void;
}

const pendingSessions = new WeakMap<StopTimer, object>();

export function deferSpotifyListenAlongStop(
    timer: StopTimer,
    getSession: () => object | null | undefined,
    log: (delay: number) => void,
    stop: () => void
) {
    const session = getSession();
    if (!session || timer.isStarted() && pendingSessions.get(timer) === session) return;

    pendingSessions.set(timer, session);
    log(RECOVERY_GRACE_MS);
    timer.start(RECOVERY_GRACE_MS, () => {
        pendingSessions.delete(timer);
        // An old timeout must not stop a new or already-finished session.
        if (getSession() === session) stop();
    });
}

export const listenAlongStopPatch: Omit<Patch, "plugin"> = {
    find: "Listen along active but playback stopped or track changed.",
    replacement: {
        // Leave Discord's normal resume and explicit stop paths in place.
        match: /(null!=(\i)&&\([^?]{1,200}\)\?\()(\i)\.info\(\x60(Listen along active but playback stopped or track changed\. Stopping listen along in )\$\{\i\}ms\x60\),(\i)\.start\(\i,(\(\)=>\{\3\.info\("Stopping listening along"\)[^{}]*\})\)/,
        replace: "$1$self.deferSpotifyListenAlongStop($5,()=>$2,delay=>$3.info(\"$4\"+delay+\"ms\"),$6)"
    }
};
