/*
 * Extract only the Classic translation strings used by the Sunbird catalogue.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import ts from "typescript";

import { classicLocaleKeys } from "../../integrations/sunbird/auto-translate-midnightcord.mts";

export function readSunbirdClassicTranslations(source) {
    const file = ts.createSourceFile("index.ts", source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
    const declaration = file.statements
        .filter(ts.isVariableStatement)
        .flatMap(statement => [...statement.declarationList.declarations])
        .find(item => ts.isIdentifier(item.name) && item.name.text === "translations");
    const table = declaration?.initializer;
    if (!table || !ts.isObjectLiteralExpression(table)) throw new Error("Missing Classic translations table");

    const keys = new Set(classicLocaleKeys);
    const translations = {};
    for (const entry of table.properties) {
        if (!ts.isPropertyAssignment(entry) || !ts.isStringLiteral(entry.name) || !keys.has(entry.name.text)) continue;
        if (!ts.isObjectLiteralExpression(entry.initializer)) throw new Error("Invalid Classic translation: " + entry.name.text);
        translations[entry.name.text] = Object.fromEntries(entry.initializer.properties
            .filter(part => ts.isPropertyAssignment(part) && ts.isIdentifier(part.name) && ts.isStringLiteral(part.initializer))
            .map(part => [part.name.text, part.initializer.text]));
    }
    for (const key of keys) {
        if (!Object.hasOwn(translations, key)) throw new Error("Missing Classic translation: " + key);
    }
    return translations;
}
