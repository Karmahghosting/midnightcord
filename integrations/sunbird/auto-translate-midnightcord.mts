/*
 * Midnightcord localization for plugin-owned Sunbird views.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { messageLoggerSettingTranslations, translatedLabel } from "./message-logger-locale.mts";

const languages = [
    { value: "fr", label: "Français" },
    { value: "en", label: "English" },
    { value: "ar", label: "العربية" },
    { value: "es", label: "Español" },
    { value: "ru", label: "Русский" },
    { value: "zh", label: "中文" }
] as const;

export type MidnightcordLanguage = typeof languages[number]["value"];
type Language = MidnightcordLanguage;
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
    backpackTools: { fr: "Tous les outils", en: "All tools", ar: "جميع الأدوات", es: "Todas las herramientas", ru: "Все инструменты", zh: "全部工具" },
    sortModules: { fr: "Trier les modules", en: "Sort plugins", ar: "ترتيب الإضافات", es: "Ordenar complementos", ru: "Сортировать плагины", zh: "排序插件" },
    backToModules: { fr: "Retour aux modules", en: "Back to plugins", ar: "العودة إلى الإضافات", es: "Volver a los complementos", ru: "Назад к плагинам", zh: "返回插件列表" },
    backToBackpack: { fr: "Retour au Backpack", en: "Back to Backpack", ar: "العودة إلى Backpack", es: "Volver a Backpack", ru: "Назад в Backpack", zh: "返回 Backpack" },
    sort: { fr: "Trier", en: "Sort", ar: "ترتيب", es: "Ordenar", ru: "Сортировать", zh: "排序" },
    status: { fr: "État", en: "Status", ar: "الحالة", es: "Estado", ru: "Состояние", zh: "状态" },
    openPluginSettings: { fr: "Ouvrir les réglages", en: "Open settings", ar: "فتح الإعدادات", es: "Abrir ajustes", ru: "Открыть настройки", zh: "打开设置" },
    pluginUnsupported: { fr: "Incompatible avec ce client", en: "Unsupported on this client", ar: "غير متوافق مع هذا العميل", es: "Incompatible con este cliente", ru: "Не поддерживается в этом клиенте", zh: "此客户端不支持" },
    pluginFailed: { fr: "Échec du chargement", en: "Failed to load", ar: "تعذر التحميل", es: "Error de carga", ru: "Ошибка загрузки", zh: "加载失败" },
    enabledFilter: { fr: "Activés", en: "Enabled", ar: "مفعّلة", es: "Activados", ru: "Включённые", zh: "已启用" },
    disabledFilter: { fr: "Désactivés", en: "Disabled", ar: "معطّلة", es: "Desactivados", ru: "Отключённые", zh: "已禁用" },
    nameAsc: { fr: "Nom A–Z", en: "Name A–Z", ar: "الاسم تصاعديًا", es: "Nombre A–Z", ru: "Имя по возрастанию", zh: "名称升序" },
    nameDesc: { fr: "Nom Z–A", en: "Name Z–A", ar: "الاسم تنازليًا", es: "Nombre Z–A", ru: "Имя по убыванию", zh: "名称降序" },
    enabledFirst: { fr: "Activés d’abord", en: "Enabled first", ar: "المفعّلة أولًا", es: "Activados primero", ru: "Сначала включённые", zh: "已启用优先" },
    backpackOrder: { fr: "Ordre du Backpack", en: "Backpack order", ar: "ترتيب Backpack", es: "Orden de Backpack", ru: "Порядок Backpack", zh: "Backpack 顺序" },
    packed: { fr: "Boutons rangés", en: "Packed buttons", ar: "الأزرار المحفوظة", es: "Botones guardados", ru: "Сохранённые кнопки", zh: "已收纳的按钮" },
    searchModules: { fr: "Rechercher un module", en: "Search plugins", ar: "البحث عن إضافة", es: "Buscar complementos", ru: "Поиск плагинов", zh: "搜索插件" },
    clearSearch: { fr: "Effacer la recherche", en: "Clear search", ar: "مسح البحث", es: "Borrar búsqueda", ru: "Очистить поиск", zh: "清除搜索" },
    previousPage: { fr: "Page précédente", en: "Previous page", ar: "الصفحة السابقة", es: "Página anterior", ru: "Предыдущая страница", zh: "上一页" },
    nextPage: { fr: "Page suivante", en: "Next page", ar: "الصفحة التالية", es: "Página siguiente", ru: "Следующая страница", zh: "下一页" },
    page: { fr: "Page", en: "Page", ar: "الصفحة", es: "Página", ru: "Страница", zh: "页码" },
    emptySearch: { fr: "Aucun module ne correspond à la recherche et aux filtres.", en: "No plugins match the search and filters.", ar: "لا توجد إضافات تطابق البحث والمرشحات.", es: "Ningún complemento coincide con la búsqueda y los filtros.", ru: "Нет плагинов, соответствующих поиску и фильтрам.", zh: "没有符合搜索和筛选条件的插件。" },
    emptyFilter: { fr: "Aucun module pour ce filtre.", en: "No plugins match this filter.", ar: "لا توجد إضافات تطابق هذا الفلتر.", es: "Ningún complemento coincide con este filtro.", ru: "Нет плагинов, соответствующих этому фильтру.", zh: "没有符合筛选条件的插件。" },
    emptyBackpack: { fr: "Aucun outil Midnightcord disponible.", en: "No Midnightcord tools available.", ar: "لا تتوفر أدوات Midnightcord.", es: "No hay herramientas de Midnightcord disponibles.", ru: "Инструменты Midnightcord недоступны.", zh: "没有可用的 Midnightcord 工具。" },
    languageDescription: {
        fr: "Langue de Backpack, du catalogue et du journal des messages.",
        en: "Language for Backpack, the plugin catalogue and the message log.",
        ar: "لغة Backpack ودليل الإضافات وسجل الرسائل.",
        es: "Idioma de Backpack, del catálogo de complementos y del registro de mensajes.",
        ru: "Язык Backpack, каталога плагинов и журнала сообщений.",
        zh: "Backpack、插件目录和消息日志使用的语言。"
    }
} satisfies Record<string, Record<Language, string>>;

const settingTitles = {
    midnightcordPlugins: ["Plugins Midnightcord", "Midnightcord plugins", "إضافات Midnightcord", "Complementos de Midnightcord", "Плагины Midnightcord", "Midnightcord 插件"],
    midnightcordImportExport: ["Importer un export", "Import a backup", "استيراد نسخة احتياطية", "Importar una copia de seguridad", "Импортировать резервную копию", "导入备份"],
    midnightcordSaveExport: ["Enregistrer une sauvegarde JSON", "Save a JSON backup", "حفظ نسخة احتياطية بصيغة JSON", "Guardar una copia de seguridad JSON", "Сохранить резервную копию JSON", "保存 JSON 备份"],
    midnightcordVencordMigration: ["Migrer depuis Vencord", "Migrate from Vencord", "النقل من Vencord", "Migrar desde Vencord", "Перенести настройки из Vencord", "从 Vencord 迁移"],
    ...messageLoggerSettingTranslations
} as const;

/** Rebuild only translated descriptors and preserve setting keys, values and callbacks. */
export function localizeMidnightcordSettings<T extends Record<string, { title: string; }>>(schema: T, language: Language): T {
    if (language === "fr") return schema;
    return Object.fromEntries(Object.entries(schema).map(([key, spec]) => {
        if (key === "midnightcordLanguage") return [key, {
            ...spec, title: nativeLabels.language[language], description: nativeLabels.languageDescription[language]
        }];
        const label = Object.hasOwn(settingTitles, key) && settingTitles[key as keyof typeof settingTitles];
        return [key, label ? { ...spec, title: translatedLabel(label, language) } : spec];
    })) as T;
}

export function readMidnightcordLanguage(value: unknown): Language | undefined {
    return languages.find(option => option.value === value)?.value;
}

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
        onChange?: (language: string) => void;
    };
};

export function registerAutoTranslateMidnightcord(
    host: { settings: { define(schema: Settings): { readonly midnightcordLanguage: string; }; }; },
    translations = typeof MIDNIGHTCORD_SUNBIRD_CLASSIC_TRANSLATIONS === "undefined" ? {} : MIDNIGHTCORD_SUNBIRD_CLASSIC_TRANSLATIONS,
    { defaultLanguage = "fr", onChange }: { defaultLanguage?: Language; onChange?: (language: Language) => void; } = {}
): () => MidnightcordLocale {
    const settings = host.settings.define({
        midnightcordLanguage: {
            type: "select",
            title: nativeLabels.language.fr,
            description: nativeLabels.languageDescription.fr,
            options: languages,
            default: defaultLanguage,
            ...(onChange && { onChange(value: string) {
                const language = readMidnightcordLanguage(value);
                if (language) onChange(language);
            } })
        }
    });
    return () => {
        const language = readMidnightcordLanguage(settings.midnightcordLanguage) ?? defaultLanguage;
        return { label: key => label(language, key, translations), language };
    };
}
