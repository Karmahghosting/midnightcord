/*
 * Midnightcord localization for plugin-owned Sunbird views.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

const languages = [
    { value: "fr", label: "Français" },
    { value: "en", label: "English" },
    { value: "ar", label: "العربية" },
    { value: "es", label: "Español" },
    { value: "ru", label: "Русский" },
    { value: "zh", label: "中文" }
] as const;

type Language = typeof languages[number]["value"];
type Message = Partial<Record<Language, string>>;
type Dictionary = Readonly<Record<string, Message>>;

declare const MIDNIGHTCORD_SUNBIRD_CLASSIC_TRANSLATIONS: Dictionary | undefined;

// Keep the wording already used by the French native views, and use the
// Classic catalogue for shared labels in the other languages.
const classicLabels = {
    all: { key: "All", fr: "Tous" },
    enable: { key: "Enable", fr: "Activer" },
    disable: { key: "Disable", fr: "Désactiver" },
    enabled: { key: "Enabled", fr: "Activé" },
    disabled: { key: "Disabled", fr: "Désactivé" }
} as const;

export const classicLocaleKeys = Object.values(classicLabels).map(({ key }) => key);

const nativeLabels = {
    language: { fr: "Langue de Midnightcord", en: "Midnightcord language", ar: "لغة Midnightcord", es: "Idioma de Midnightcord", ru: "Язык Midnightcord", zh: "Midnightcord 语言" },
    catalogue: { fr: "Modules de Midnightcord", en: "Midnightcord plugins", ar: "إضافات Midnightcord", es: "Complementos de Midnightcord", ru: "Плагины Midnightcord", zh: "Midnightcord 插件" },
    sortModules: { fr: "Trier les modules", en: "Sort plugins", ar: "ترتيب الإضافات", es: "Ordenar complementos", ru: "Сортировать плагины", zh: "排序插件" },
    backToModules: { fr: "Retour aux modules", en: "Back to plugins", ar: "العودة إلى الإضافات", es: "Volver a los complementos", ru: "Назад к плагинам", zh: "返回插件列表" },
    backToBackpack: { fr: "Retour au Backpack", en: "Back to Backpack", ar: "العودة إلى Backpack", es: "Volver a Backpack", ru: "Назад в Backpack", zh: "返回 Backpack" },
    sort: { fr: "Trier", en: "Sort", ar: "ترتيب", es: "Ordenar", ru: "Сортировать", zh: "排序" },
    status: { fr: "État", en: "Status", ar: "الحالة", es: "Estado", ru: "Состояние", zh: "状态" },
    enabledFilter: { fr: "Activés", en: "Enabled", ar: "مفعّلة", es: "Activados", ru: "Включённые", zh: "已启用" },
    disabledFilter: { fr: "Désactivés", en: "Disabled", ar: "معطّلة", es: "Desactivados", ru: "Отключённые", zh: "已禁用" },
    nameAsc: { fr: "Nom A–Z", en: "Name A–Z", ar: "الاسم تصاعديًا", es: "Nombre A–Z", ru: "Имя по возрастанию", zh: "名称升序" },
    nameDesc: { fr: "Nom Z–A", en: "Name Z–A", ar: "الاسم تنازليًا", es: "Nombre Z–A", ru: "Имя по убыванию", zh: "名称降序" },
    enabledFirst: { fr: "Activés d’abord", en: "Enabled first", ar: "المفعّلة أولًا", es: "Activados primero", ru: "Сначала включённые", zh: "已启用优先" },
    backpackOrder: { fr: "Ordre du Backpack", en: "Backpack order", ar: "ترتيب Backpack", es: "Orden de Backpack", ru: "Порядок Backpack", zh: "Backpack 顺序" },
    packed: { fr: "Boutons rangés", en: "Packed buttons", ar: "الأزرار المحفوظة", es: "Botones guardados", ru: "Сохранённые кнопки", zh: "已收纳的按钮" },
    emptyFilter: { fr: "Aucun module pour ce filtre.", en: "No plugins match this filter.", ar: "لا توجد إضافات تطابق هذا الفلتر.", es: "Ningún complemento coincide con este filtro.", ru: "Нет плагинов, соответствующих этому фильтру.", zh: "没有符合筛选条件的插件。" },
    emptyBackpack: { fr: "Aucun outil Midnightcord disponible.", en: "No Midnightcord tools available.", ar: "لا تتوفر أدوات Midnightcord.", es: "No hay herramientas de Midnightcord disponibles.", ru: "Инструменты Midnightcord недоступны.", zh: "没有可用的 Midnightcord 工具。" }
} satisfies Record<string, Record<Language, string>>;

export type LocaleLabel = keyof typeof classicLabels | keyof typeof nativeLabels;

export type MidnightcordLocale = {
    label(key: LocaleLabel): string;
    language: Language;
};

function isClassicLabel(key: LocaleLabel): key is keyof typeof classicLabels {
    return Object.hasOwn(classicLabels, key);
}

function label(language: Language, key: LocaleLabel, translations: Dictionary): string {
    if (!isClassicLabel(key)) return nativeLabels[key][language];
    const source = classicLabels[key];
    if (language === "fr") return source.fr;
    return translations[source.key]?.[language] ?? source.key;
}

export const frenchLocale = (): MidnightcordLocale => ({
    label: key => label("fr", key, {}),
    language: "fr"
});

type Settings = {
    midnightcordLanguage: {
        type: "select";
        title: string;
        description: string;
        options: typeof languages;
        default: Language;
    };
};

export function registerAutoTranslateMidnightcord(
    host: { settings: { define(schema: Settings): { readonly midnightcordLanguage: string; }; }; },
    translations = typeof MIDNIGHTCORD_SUNBIRD_CLASSIC_TRANSLATIONS === "undefined" ? {} : MIDNIGHTCORD_SUNBIRD_CLASSIC_TRANSLATIONS
): () => MidnightcordLocale {
    const settings = host.settings.define({
        midnightcordLanguage: {
            type: "select",
            title: nativeLabels.language.fr,
            description: "Langue de la navigation du Backpack et du catalogue de modules.",
            options: languages,
            default: "fr"
        }
    });
    return () => {
        const selected = settings.midnightcordLanguage;
        const language = languages.find(option => option.value === selected)?.value ?? "fr";
        return { label: key => label(language, key, translations), language };
    };
}
