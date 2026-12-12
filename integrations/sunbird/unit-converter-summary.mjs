/* SPDX-License-Identifier: GPL-3.0-or-later */

import { convertUnits } from "../../services/community-bot/unit-converter.mjs";

const maxContentLength = 8_000;
const maxMeasurements = 6;
const quantity = "\\d{1,9}(?:\\.\\d{1,6})?";
const spaces = "[ \\t]*";
const before = "(?<![\\p{L}\\p{N}.,:/@+_-])";
const after = "(?![\\p{L}\\p{N}_]|/\\w|\\^[+-]?\\d)";
const scalar = units => "(?<amount>-?" + quantity + ")" + spaces + "(?<unit>" + units + ")";
const measurements = {
    imperial: new RegExp(before + scalar("°?c|kilometers?/h|km/h|kmph|kph|kilometers?|kms?|centimeters?|cm|meters?|m|kilograms?|kilos?|kg|grams?|g") + after, "giu"),
    metric: new RegExp(before + "(?:" +
        "(?<feet>-?" + quantity + ")" + spaces + "(?:['′]" + spaces + "(?<markedInches>" + quantity + ")" + spaces + "(?:[\"″]|'')?|" +
        "(?:feet|foot|ft)" + spaces + "(?<spelledInches>" + quantity + ")" + spaces + "(?:inches|inch|in))|" +
        "(?<pounds>-?" + quantity + ")" + spaces + "(?:pounds?|lbs?)" + spaces + "(?<ounces>" + quantity + ")" + spaces + "(?:ounces?|ozs?)|" +
        scalar("°?f|mph|feet|foot|ft|inches|inch|in(?![ \\t]+\\p{L})|pounds?|lbs?|ounces?|ozs?") + ")" + after, "giu")
};
const opaque = /\|\|[\s\S]*?(?:\|\||$)|\x60\x60\x60[\s\S]*?(?:\x60\x60\x60|$)|\x60+[^\x60\r\n]*(?:\x60+|(?=[\r\n]|$))|\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.|discord\.(?:gg|com)\/)[^\s<>]+|<[^<>\r\n]+>/giu;

export function hasUnitText(content) {
    return typeof content === "string" && content.length <= maxContentLength && Boolean(content.trim());
}

function resultFor({ amount, unit, feet, markedInches, spelledInches, pounds, ounces }, target) {
    if (feet !== undefined) {
        const meters = Math.abs(Number(feet)) * 0.3048 + Number(markedInches ?? spelledInches) * 0.0254;
        return (feet.startsWith("-") ? "-" : "") + meters.toFixed(2) + "m";
    }
    if (pounds !== undefined) {
        const kilograms = Math.abs(Number(pounds)) * 0.45359237 + Number(ounces) * 0.028349523125;
        return (pounds.startsWith("-") ? "-" : "") + kilograms.toFixed(2) + "kg";
    }

    const normalized = unit.toLowerCase();
    if (target === "metric" && /^in(?:ch(?:es)?)?$/u.test(normalized)) return (Number(amount) * 2.54).toFixed(2) + "cm";
    if (target === "imperial" && /^m(?:eters?)?$/u.test(normalized)) {
        const hundredths = Math.round(Math.abs(Number(amount)) / 0.0254 * 100);
        const inches = (hundredths % 1200) / 100;
        return (amount.startsWith("-") && hundredths > 0 ? "-" : "") + Math.floor(hundredths / 1200) + "ft" + (inches ? inches.toFixed(2) + "in" : "");
    }

    // Disambiguate km/h before passing the recognized measurement to the shared converter.
    const normalizedUnit = /^(?:kph|kmph|km\/h|kilometers?\/h)$/u.test(normalized) ? "kph"
        : normalized === "foot" ? "ft" : normalized === "ozs" ? "oz" : normalized;
    const input = amount + (/^°?[cf]$/u.test(normalizedUnit) ? "" : " ") + normalizedUnit;
    const output = convertUnits(input, target);
    if (output !== input) return output;
}

export function unitConversionSummary(content, target) {
    if (!hasUnitText(content) || (target !== "metric" && target !== "imperial")) return "";
    const results = new Set();
    const visible = content.replace(opaque, " ");
    for (const match of visible.matchAll(measurements[target])) {
        const output = resultFor(match.groups, target);
        if (!output) continue;
        results.add(match[0].replace(/[ \t]+/gu, " ") + " → " + output);
        if (results.size >= maxMeasurements) break;
    }
    return [...results].join(" · ");
}
