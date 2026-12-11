/*
 * Midnightcord WASM components for the Sunbird plugin host.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rename, rmdir, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";

function run(root, command, args, capture = false) {
    const result = spawnSync(command, args, {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", capture ? "pipe" : "inherit", "inherit"],
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024
    });
    if (result.error?.code === "ENOENT") throw new Error(command + " doit être disponible dans le PATH.");
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(command + " " + args[0] + " a échoué (" + (result.signal ?? result.status) + ").");
    return result.stdout;
}

function artifactName(crate) {
    if (!/^midnightcord_[a-z0-9]+(?:_[a-z0-9]+)*$/.test(crate)) throw new Error("Nom de composant Sunbird invalide : " + crate);
    const title = crate.slice("midnightcord_".length).split("_").map(word => word[0].toUpperCase() + word.slice(1)).join("");
    return "Midnightcord-" + title + ".wasm";
}

export async function buildSunbirdWasm(root) {
    const manifest = resolve(root, "integrations/sunbird/Cargo.toml");
    const manifestArg = ["--manifest-path", manifest, "--locked"];
    const output = resolve(root, "dist/sunbird");
    run(root, "wasm-tools", ["--version"], true);
    const metadata = JSON.parse(run(root, "cargo", ["metadata", ...manifestArg, "--no-deps", "--format-version", "1"], true));
    const members = new Set(metadata.workspace_members);
    const targets = new Map(metadata.packages.filter(plugin => members.has(plugin.id)).map(plugin => {
        const [target, ...extra] = plugin.targets.filter(target => target.crate_types.includes("cdylib"));
        if (!target || extra.length) throw new Error("Chaque module Sunbird doit déclarer un composant WASM.");
        return [plugin.id, artifactName(target.name)];
    }));
    if (!targets.size || targets.size !== members.size || new Set(targets.values()).size !== targets.size) throw new Error("Catalogue des composants Sunbird invalide.");

    const build = run(root, "cargo", [
        "build", ...manifestArg, "--workspace", "--release", "--target", "wasm32-unknown-unknown", "--message-format", "json-render-diagnostics"
    ], true);
    const compiled = new Map();
    for (const line of build.trim().split(/\r?\n/)) {
        const artifact = JSON.parse(line);
        const name = targets.get(artifact.package_id);
        if (artifact.reason !== "compiler-artifact" || !name || !artifact.target.crate_types.includes("cdylib")) continue;
        const path = artifact.filenames.find(path => path.endsWith(".wasm"));
        if (path) compiled.set(name, path);
    }
    const names = [...targets.values()].sort();
    const missing = names.filter(name => !compiled.has(name));
    if (missing.length) throw new Error("Composants Sunbird manquants : " + missing.join(", "));

    await mkdir(output, { recursive: true });
    const staging = await mkdtemp(join(output, ".sunbird-wasm-"));
    try {
        for (const name of names) {
            const component = join(staging, name);
            run(root, "wasm-tools", ["component", "new", compiled.get(name), "-o", component]);
            run(root, "wasm-tools", ["validate", "--features", "component-model", component]);
        }
        for (const name of names) await rename(join(staging, name), join(output, name));
    } finally {
        for (const name of names) await unlink(join(staging, name)).catch(error => {
            if (error.code !== "ENOENT") throw error;
        });
        await rmdir(staging);
    }
    return names;
}
