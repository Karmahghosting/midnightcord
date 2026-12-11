/* SPDX-License-Identifier: GPL-3.0-or-later */

import { inspectSecretText } from "./secret-guard-detector.mts";

export const aiCompanionPort = 43925;
export const aiRoute = "/v1/ai";
export const aiPairPattern = /^mca1\.[A-Za-z0-9_-]{43}(?![\s\S])/;
export const aiJobPattern = /^[a-f0-9]{32}(?![\s\S])/;
export const aiMaxPrompt = 4_000;
export const aiMaxSystem = 2_000;
export const aiMaxAnswer = 6_000;
export const aiMaxContext = 20_000;
export const aiMaxRequest = 80 * 1024;
export const aiMaxResponse = 64 * 1024;
export const aiMaxTurns = 13;

export const aiProviders = {
    ollama: { label: "Ollama", url: "http://127.0.0.1:11434/api/chat" },
    groq: { label: "Groq", url: "https://api.groq.com/openai/v1/chat/completions" },
    openai: { label: "OpenAI", url: "https://api.openai.com/v1/chat/completions" },
    nanogpt: { label: "NanoGPT", url: "https://api.nano-gpt.com/api/v1/chat/completions" },
    mistral: { label: "Mistral", url: "https://api.mistral.ai/v1/chat/completions" },
    custom: { label: "Fournisseur personnalisé", url: "" }
} as const;

export type AiProvider = keyof typeof aiProviders;
export type AiTurn = { role: "user" | "assistant"; content: string; };
export type AiPayload = { turns: AiTurn[]; system?: string; temperature: number; };
export type AiDescriptor = { provider: AiProvider; model: string; origin: string; };

export function aiRecord(value: unknown): Record<string, unknown> | undefined {
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

export function aiProvider(value: unknown): value is AiProvider {
    return typeof value === "string" && Object.hasOwn(aiProviders, value);
}

export function aiModel(value: unknown): value is string {
    return typeof value === "string" && value.length <= 120 && /^[A-Za-z0-9][A-Za-z0-9._:/@+-]*(?![\s\S])/.test(value);
}

export function aiTemperature(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

export function aiText(value: unknown, max: number) {
    if (typeof value !== "string" || value.length > max || !value.trim()
        || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\p{Bidi_Control}\uD800-\uDFFF]/u.test(value)) return;
    const text = value.replace(/\r\n?/gu, "\n").trim();
    if (/mca1\.[A-Za-z0-9_-]{43}/u.test(text)) return;
    const secrets = inspectSecretText(text);
    if (secrets === "tooLong" || secrets.length) return;
    return text;
}

export function aiTurn(value: unknown, expected: AiTurn["role"]): AiTurn | undefined {
    const turn = aiRecord(value);
    if (!turn || turn.role !== expected || Object.keys(turn).length !== 2) return;
    const content = aiText(turn.content, expected === "user" ? aiMaxPrompt : aiMaxAnswer);
    if (content) return { role: expected, content };
}

export function aiPayload(value: unknown): AiPayload | undefined {
    const body = aiRecord(value);
    if (!body || Object.keys(body).some(name => name !== "turns" && name !== "temperature" && name !== "system")
        || !Array.isArray(body.turns) || body.turns.length > aiMaxTurns || body.turns.length % 2 !== 1
        || !aiTemperature(body.temperature)) return;
    const system = body.system === undefined ? undefined : aiText(body.system, aiMaxSystem);
    if (body.system !== undefined && !system) return;
    const turns: AiTurn[] = [];
    let length = system?.length ?? 0;
    for (const [index, raw] of body.turns.entries()) {
        const turn = aiTurn(raw, index % 2 ? "assistant" : "user");
        if (!turn || (length += turn.content.length) > aiMaxContext) return;
        turns.push(turn);
    }
    return { turns, temperature: body.temperature, ...(system ? { system } : {}) };
}

export function aiHistory(value: unknown): AiTurn[] {
    if (!Array.isArray(value) || value.length > aiMaxTurns - 1 || value.length % 2 !== 0) return [];
    const turns: AiTurn[] = [];
    let length = 0;
    for (const [index, raw] of value.entries()) {
        const turn = aiTurn(raw, index % 2 ? "assistant" : "user");
        if (!turn || (length += turn.content.length) > aiMaxContext) return [];
        turns.push(turn);
    }
    return turns;
}

export function aiDescriptor(value: unknown): AiDescriptor | undefined {
    const item = aiRecord(value);
    if (!item || !aiProvider(item.provider) || !aiModel(item.model) || typeof item.origin !== "string") return;
    const home = aiProviders[item.provider].url;
    if (home) {
        const origin = /^(https?:\/\/[^/]+)/u.exec(home)?.[1];
        if (item.origin !== origin) return;
    } else if (!/^https:\/\/[a-z0-9][a-z0-9.-]{1,253}(?::[1-9]\d{0,4})?(?![\s\S])/i.test(item.origin)) return;
    return { provider: item.provider, model: item.model, origin: item.origin };
}
