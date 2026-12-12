/* SPDX-License-Identifier: GPL-3.0-or-later */

const hour = 3600000;
const day = 24 * hour;

export const ghostedAgeChoices = Object.freeze([
    { label: "Sans limite", value: 0 },
    { label: "1 heure", value: hour },
    { label: "1 jour", value: day },
    { label: "1 semaine", value: 7 * day },
    { label: "1 mois", value: 30 * day }
]);

/** @param {unknown} value @returns {value is number} */
export function isGhostedAge(value) {
    return ghostedAgeChoices.some(choice => choice.value === value);
}
