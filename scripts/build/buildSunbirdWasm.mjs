/*
 * Midnightcord WASM components for the Sunbird plugin host.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { selectWasmSettingsProviders, wasmSettingsSuite } from "../../integrations/sunbird/wasm-settings-providers.mjs";

const providerMap = shareChoices => new Map(selectWasmSettingsProviders(shareChoices).map(provider => [provider.id + ".wasm", provider]));
const baseProvidersByArtifact = providerMap(false);
const allProvidersByArtifact = providerMap(true);
const manifestName = Buffer.from("sunbird:manifest");
const coreHeader = Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
const componentHeader = Buffer.from([0, 0x61, 0x73, 0x6d, 0x0d, 0, 1, 0]);
const maxManifestBytes = 16 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function manifestError() {
    return new Error("Manifeste WASM Sunbird invalide ou ambigu.");
}

function readU32(bytes, offset, end) {
    let value = 0;
    for (let shift = 0; shift <= 28 && offset < end; shift += 7) {
        const byte = bytes[offset++];
        if (shift === 28 && byte > 15) break;
        value += (byte & 0x7f) * 2 ** shift;
        if (!(byte & 0x80)) return { value, offset };
    }
    throw manifestError();
}

function writeU32(value) {
    const bytes = [];
    while (value >= 128) {
        bytes.push((value % 128) | 0x80);
        value = Math.floor(value / 128);
    }
    bytes.push(value);
    return Buffer.from(bytes);
}

function* manifests(bytes, component, depth = 0) {
    const header = component ? componentHeader : coreHeader;
    if (depth > 16 || !bytes.subarray(0, header.length).equals(header)) throw manifestError();
    for (let start = header.length; start < bytes.length;) {
        const kind = bytes[start];
        const size = readU32(bytes, start + 1, bytes.length);
        const end = size.offset + size.value;
        if (end > bytes.length) throw manifestError();
        if (kind === 0) {
            const name = readU32(bytes, size.offset, end);
            const payload = name.offset + name.value;
            if (payload > end) throw manifestError();
            if (bytes.subarray(name.offset, payload).equals(manifestName)) {
                if (end === payload || end - payload > maxManifestBytes) throw manifestError();
                yield { start, end, sectionPrefix: bytes.subarray(size.offset, payload), data: bytes.subarray(payload, end) };
            }
        } else if (component && (kind === 1 || kind === 4)) {
            yield* manifests(bytes.subarray(size.offset, end), kind === 4, depth + 1);
        }
        start = end;
    }
}

function oneManifest(bytes, component = false) {
    const found = manifests(bytes, component);
    const first = found.next().value;
    if (!first || !found.next().done) throw manifestError();
    return first;
}

function validateCoordinator(coordinator) {
    if (typeof coordinator !== "string" || !/^Midnightcord-[A-Za-z][A-Za-z0-9-]{0,80}(?![\s\S])/.test(coordinator)) {
        throw new Error("Nom de fichier du coordinateur Sunbird invalide.");
    }
}

function enrichManifest(core, declarations) {
    const { start, end, sectionPrefix, data } = oneManifest(core);
    let text, manifest;
    try { text = utf8.decode(data); manifest = JSON.parse(text); } catch { throw manifestError(); }
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)
        || Object.keys(declarations).some(key => Object.hasOwn(manifest, key))
        || typeof manifest.description !== "string" || typeof manifest.version !== "string" || typeof manifest.author !== "string"
        || !Array.isArray(manifest.platform) || !manifest.platform.length || !manifest.platform.every(variant => typeof variant === "string")) {
        throw manifestError();
    }
    const closing = text.lastIndexOf("}");
    const additions = JSON.stringify(declarations).slice(1, -1);
    const updatedManifest = Buffer.from(text.slice(0, closing) + "," + additions + text.slice(closing));
    if (updatedManifest.length > maxManifestBytes) throw manifestError();
    const section = Buffer.concat([Buffer.from([0]), writeU32(sectionPrefix.length + updatedManifest.length), sectionPrefix, updatedManifest]);
    return { core: Buffer.concat([core.subarray(0, start), section, core.subarray(end)]), manifest: updatedManifest };
}

function shareSettings(coordinator, provider) {
    return {
        suite: wasmSettingsSuite, coordinator,
        keys: provider.fields.map(({ option, kind, integerOnly, writable, syncable }) => ({
            key: option, kind, ...(integerOnly && { "integer-only": true }),
            ...(writable && { write: true }), ...(writable && syncable && { sync: true })
        }))
    };
}

export function addSettingsShare(core, coordinator, id) {
    validateCoordinator(coordinator);
    const provider = allProvidersByArtifact.get(id + ".wasm");
    if (!provider) throw new Error("Composant de partage Sunbird inconnu.");
    return enrichManifest(core, { "settings-share": shareSettings(coordinator, provider) });
}

export function addCompanionSettings(core, coordinator, id, shareChoices = false) {
    validateCoordinator(coordinator);
    validateCoordinator(id);
    const providersByArtifact = shareChoices ? allProvidersByArtifact : baseProvidersByArtifact;
    const provider = providersByArtifact.get(id + ".wasm");
    return enrichManifest(core, {
        "companion-settings": { suite: wasmSettingsSuite, coordinator },
        ...(provider && { "settings-share": shareSettings(coordinator, provider) })
    });
}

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

export async function buildSunbirdWasm(root, coordinator, { localVoiceIntent = false, shareChoices = false } = {}) {
    if (coordinator !== undefined) validateCoordinator(coordinator);
    const providersByArtifact = shareChoices ? allProvidersByArtifact : baseProvidersByArtifact;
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
    if (coordinator !== undefined) {
        for (const [artifact, provider] of providersByArtifact) {
            if (!metadata.packages.some(plugin => plugin.name === provider.package && targets.get(plugin.id) === artifact)) {
                throw new Error("Composant " + provider.id + " introuvable.");
            }
        }
    }

    const features = localVoiceIntent ? [
        "--features", "midnightcord-call-timer/local-voice-intent,midnightcord-voice-stats/local-voice-intent"
    ] : [];
    const build = run(root, "cargo", [
        "build", ...manifestArg, "--workspace", "--release", "--target", "wasm32-unknown-unknown",
        ...features, "--message-format", "json-render-diagnostics"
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
    const stagedCore = join(staging, "declared-companion.core.wasm");
    const settingsSidecars = [];
    const companions = [];
    try {
        for (const name of names) {
            const component = join(staging, name);
            let core = compiled.get(name);
            let expected;
            const provider = providersByArtifact.get(name);
            if (coordinator !== undefined) {
                const enriched = addCompanionSettings(await readFile(core), coordinator, name.slice(0, -5), shareChoices);
                await writeFile(stagedCore, enriched.core);
                core = stagedCore;
                expected = enriched.manifest;
            }
            run(root, "wasm-tools", ["component", "new", core, "-o", component]);
            run(root, "wasm-tools", ["validate", "--features", "component-model", component]);
            if (expected) {
                const validated = await readFile(component);
                if (!oneManifest(validated, true).data.equals(expected)) throw manifestError();
                const sha256 = createHash("sha256").update(validated).digest("hex");
                companions.push({ id: name.slice(0, -5), sha256 });
                if (provider) settingsSidecars.push({
                    id: provider.id, sha256,
                    writable: provider.fields.some(field => field.writable),
                    syncable: provider.fields.some(field => field.writable && field.syncable)
                });
            }
        }
        for (const name of names) await rename(join(staging, name), join(output, name));
    } finally {
        for (const path of [stagedCore, ...names.map(name => join(staging, name))]) await unlink(path).catch(error => {
            if (error.code !== "ENOENT") throw error;
        });
        await rmdir(staging);
    }
    return coordinator === undefined ? names : { names, companions, settingsSidecars };
}
