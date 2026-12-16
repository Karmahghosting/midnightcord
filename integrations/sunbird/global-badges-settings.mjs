/* SPDX-License-Identifier: GPL-3.0-or-later */

/** @type {{ mod: string; label: string; option: `show${string}`; key: `globalBadgesShow${string}`; }[]} */
export const globalBadgeProviders = [
    ["badgevault", "BadgeVault", "Custom"],
    ["nekocord", "Nekocord", "Nekocord"],
    ["reviewdb", "ReviewDB", "ReviewDB"],
    ["aero", "Aero", "Aero"],
    ["aliucord", "Aliucord", "Aliucord"],
    ["raincord", "Raincord", "Raincord"],
    ["velocity", "Velocity", "Velocity"],
    ["enmity", "Enmity", "Enmity"],
    ["paicord", "Paicord", "Paicord"],
    ["bunny", "Bunny", "Bunny"],
    ["goosemod", "GooseMod", "GooseMod"],
    ["replugged", "Replugged", "Replugged"],
    ["betterdiscord", "BetterDiscord", "BetterDiscord"],
    ["vendroidenhanced", "Vendroid Enhanced", "VendroidEnhanced"],
    ["revenge", "Revenge", "Revenge"],
    ["record", "ReCord", "ReCord"]
].map(([mod, label, name]) => ({ mod, label, option: `show${name}`, key: `globalBadgesShow${name}` }));

export const globalBadgeModStyles = /** @type {const} */ ([
    { value: "none", label: "Masquer le nom" },
    { value: "prefix", label: "Afficher le nom avant le badge" },
    { value: "suffix", label: "Afficher le nom après le badge" }
]);
