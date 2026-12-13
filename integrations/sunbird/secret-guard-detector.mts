/* SPDX-License-Identifier: GPL-3.0-or-later */

import { base64 } from "@scure/base";

import * as detectorModule from "../../src/midnightcordplugins/secretGuard/detector.ts";
import type { SecretKind } from "../../src/midnightcordplugins/secretGuard/detector.ts";

const detectorCommonJs: Pick<typeof detectorModule, "scanSecrets"> | undefined = Reflect.get(detectorModule, "default");
const { scanSecrets } = detectorCommonJs ?? detectorModule;
const decodeBase64 = (padded: string) => String.fromCharCode(...base64.decode(padded));
const discordBridgeCode = /\bmcdb1\.[a-f0-9]{32}\.[a-f0-9]{64}(?![a-z0-9_-])/iu;

const labels: Record<SecretKind, string> = {
    discord: "jeton Discord",
    apiKey: "clé API",
    privateKey: "clé privée",
    assignment: "valeur sensible",
    credentialUrl: "identifiants dans une URL"
};

export function inspectSecretText(text: string) {
    const result = scanSecrets(text, decodeBase64);
    if (result.tooLong) return "tooLong";
    const kinds = result.findings.map(({ kind }) => kind);
    if (discordBridgeCode.test(text) && !kinds.includes("assignment")) kinds.push("assignment");
    return kinds;
}

export function describeSecretKinds(kinds: SecretKind[]) {
    return kinds.map(kind => labels[kind]).join(", ");
}
