/* SPDX-License-Identifier: GPL-3.0-or-later */

import type { MidnightcordLanguage } from "./auto-translate-midnightcord.mts";

type Translation = readonly [fr: string, en: string, ar: string, es: string, ru: string, zh: string];
const column = { fr: 0, en: 1, ar: 2, es: 3, ru: 4, zh: 5 } as const;
const cancel = ["Annuler", "Cancel", "إلغاء", "Cancelar", "Отмена", "取消"] as const satisfies Translation;

const journal = {
    journal: ["Journal des messages", "Message log", "سجل الرسائل", "Registro de mensajes", "Журнал сообщений", "消息日志"],
    history: ["Historique des messages", "Message history", "سجل تعديلات الرسائل", "Historial de mensajes", "История сообщений", "消息记录"],
    directOrigin: ["MP avec {name}", "DM with {name}", "رسالة خاصة مع {name}", "MD con {name}", "ЛС с {name}", "与 {name} 的私信"],
    groupOrigin: ["Groupe privé {name}", "Group DM {name}", "مجموعة خاصة {name}", "Grupo privado {name}", "Группа {name}", "群聊 {name}"],
    privateOrigin: ["Conversation privée", "Private conversation", "محادثة خاصة", "Conversación privada", "Личный чат", "私聊"],
    archive: ["Historique enregistré de ce salon", "Saved history for this channel", "السجل المحفوظ لهذه القناة", "Historial guardado de este canal", "Сохранённая история канала", "此频道的已保存记录"],
    serverArchives: [
        "Journaux enregistrés de ce serveur", "Saved logs for this server", "السجلات المحفوظة لهذا الخادم", "Registros guardados de este servidor",
        "Сохранённые журналы этого сервера", "此服务器的已保存日志"
    ],
    authorArchives: [
        "Journaux enregistrés de cet auteur", "Saved logs for this author", "السجلات المحفوظة لهذا الكاتب", "Registros guardados de este autor",
        "Сохранённые журналы этого автора", "此作者的已保存日志"
    ],
    noAuthorArchives: [
        "Aucun message enregistré de cet auteur dans les salons accessibles.", "No saved messages from this author in accessible channels.",
        "لا توجد رسائل محفوظة لهذا الكاتب في القنوات التي يمكنك الوصول إليها.", "No hay mensajes guardados de este autor en canales accesibles.",
        "В доступных каналах нет сохранённых сообщений этого автора.", "可访问的频道中没有此作者的已保存消息。"
    ],
    noServerArchives: [
        "Aucune copie encore disponible dans les salons accessibles de ce serveur.", "No copies are available in accessible channels on this server.",
        "لا توجد نسخ متاحة في القنوات التي يمكنك الوصول إليها في هذا الخادم.", "No hay copias disponibles en canales accesibles de este servidor.",
        "В доступных каналах этого сервера нет сохранённых копий.", "此服务器可访问的频道中没有可用的副本。"
    ],
    groupMessages: ["Regrouper par message", "Group by message", "التجميع حسب الرسالة", "Agrupar por mensaje", "Группировать по сообщениям", "按消息分组"],
    showEvents: ["Afficher chaque événement", "Show each event", "عرض كل حدث", "Mostrar cada evento", "Показывать каждое событие", "显示每个事件"],
    exportMessage: ["Exporter ce message en JSON", "Export this message as JSON", "تصدير هذه الرسالة بصيغة JSON", "Exportar este mensaje como JSON",
        "Экспортировать это сообщение в JSON", "将此消息导出为 JSON"],
    eraseDisplayedSavedMessages: ["Effacer les messages affichés", "Clear displayed messages", "مسح الرسائل المعروضة",
        "Borrar los mensajes mostrados", "Удалить показанные сообщения", "清除显示的消息"],
    messageVersions: ["Versions enregistrées", "Saved versions", "النسخ المحفوظة", "Versiones guardadas", "Сохранённые версии", "已保存的版本"],
    copyVersion: ["Copier cette version", "Copy this version", "نسخ هذه النسخة", "Copiar esta versión", "Копировать эту версию", "复制此版本"],
    openOriginalMessage: ["Ouvrir le message dans Discord", "Open message in Discord", "فتح الرسالة في Discord",
        "Abrir el mensaje en Discord", "Открыть сообщение в Discord", "在 Discord 中打开消息"],
    openOriginalChannel: ["Ouvrir le salon dans Discord", "Open channel in Discord", "فتح القناة في Discord",
        "Abrir el canal en Discord", "Открыть канал в Discord", "在 Discord 中打开频道"],
    openOriginalFailed: ["Impossible de vérifier ou d’ouvrir cette destination dans Discord.", "Could not verify or open this destination in Discord.",
        "تعذّر التحقق من هذه الوجهة أو فتحها في Discord.", "No se pudo verificar o abrir el destino en Discord.",
        "Не удалось проверить или открыть это место в Discord.", "无法验证此位置或在 Discord 中打开。"],
    copyVersionField: [
        "Choisis ce que tu veux placer dans le presse-papiers.",
        "Choose what to put on the clipboard.",
        "اختر ما تريد نسخه إلى الحافظة.",
        "Elige qué copiar al portapapeles.",
        "Выбери, что скопировать в буфер обмена.",
        "选择要复制到剪贴板的内容。"
    ],
    messageId: ["Identifiant du message", "Message ID", "معرّف الرسالة", "ID del mensaje", "ID сообщения", "消息 ID"],
    authorId: ["Identifiant de l’auteur", "Author ID", "معرّف الكاتب", "ID del autor", "ID автора", "作者 ID"],
    channelId: ["Identifiant du salon", "Channel ID", "معرّف القناة", "ID del canal", "ID канала", "频道 ID"],
    guildId: ["Identifiant du serveur", "Server ID", "معرّف الخادم", "ID del servidor", "ID сервера", "服务器 ID"],
    copiedVersionField: [
        "Copié dans le presse-papiers.", "Copied to the clipboard.", "تم النسخ إلى الحافظة.",
        "Copiado al portapapeles.", "Скопировано в буфер обмена.", "已复制到剪贴板。"
    ],
    copyVersionFailed: [
        "Impossible de copier les données de cette version.", "Could not copy the data from this version.",
        "تعذّر نسخ بيانات هذه النسخة.", "No se pudieron copiar los datos de esta versión.",
        "Не удалось скопировать данные этой версии.", "无法复制此版本的数据。"
    ],
    cancel,
    backToLibrary: ["Retour à la bibliothèque", "Back to the library", "العودة إلى المكتبة", "Volver a la biblioteca", "Назад в библиотеку", "返回资料库"],
    imported: ["Copie issue d’un fichier local", "Copy from a local file", "نسخة من ملف محلي", "Copia de un archivo local", "Копия из локального файла", "本地文件副本"],
    description: [
        "Suit les modifications et suppressions observées dans le salon actif, après confirmation.",
        "Tracks message edits and deletions in the active channel after confirmation.",
        "يتتبع تعديلات الرسائل وحذفها في القناة النشطة بعد التأكيد.",
        "Registra las ediciones y eliminaciones de mensajes en el canal activo tras confirmarlo.",
        "Отслеживает изменения и удаления сообщений в текущем канале после подтверждения.",
        "确认后记录当前频道中发生的消息编辑和删除。"
    ],
    open: ["Ouvrir le journal", "Open message log", "فتح سجل الرسائل", "Abrir el registro", "Открыть журнал", "打开消息日志"],
    before: ["Avant", "Before", "قبل التعديل", "Antes", "До изменения", "编辑前"],
    after: ["Après", "After", "بعد التعديل", "Después", "После изменения", "编辑后"],
    removedDiff: ["Avant (− retiré)", "Before (− removed)", "قبل التعديل (− محذوف)", "Antes (− eliminado)", "До изменения (− удалено)", "编辑前（− 已移除）"],
    addedDiff: ["Après (+ ajouté)", "After (+ added)", "بعد التعديل (+ مضاف)", "Después (+ añadido)", "После изменения (+ добавлено)", "编辑后（+ 已添加）"],
    inlineDiff: ["Différence (− retiré, + ajouté)", "Changes (− removed, + added)", "التغييرات (− محذوف، + مضاف)", "Cambios (− eliminado, + añadido)", "Изменения (− удалено, + добавлено)", "更改（− 移除，+ 添加）"],
    edited: ["Message modifié", "Edited message", "رسالة معدّلة", "Mensaje editado", "Изменённое сообщение", "已编辑的消息"],
    deleted: ["Message supprimé", "Deleted message", "رسالة محذوفة", "Mensaje eliminado", "Удалённое сообщение", "已删除的消息"],
    directMentionDeleted: ["Mention directe supprimée", "Deleted direct mention", "إشارة مباشرة محذوفة", "Mención directa eliminada", "Удалённое личное упоминание", "已删除的直接提及"],
    generalMentionDeleted: ["Mention générale supprimée", "Deleted general mention", "إشارة عامة محذوفة", "Mención general eliminada", "Удалённое общее упоминание", "已删除的全体提及"],
    attachments: ["Pièces jointes enregistrées", "Recorded attachments", "المرفقات المسجّلة", "Adjuntos registrados", "Сохранённые вложения", "已记录的附件"],
    attachmentFile: ["Fichier", "File", "ملف", "Archivo", "Файл", "文件"],
    attachmentImage: ["Image", "Image", "صورة", "Imagen", "Изображение", "图片"],
    attachmentVideo: ["Vidéo", "Video", "فيديو", "Vídeo", "Видео", "视频"],
    attachmentAudio: ["Audio", "Audio", "صوت", "Audio", "Аудио", "音频"],
    lastText: ["Dernier texte enregistré", "Last recorded text", "آخر نص مسجّل", "Último texto registrado", "Последний сохранённый текст", "最近一次记录的文本"],
    noText: ["Aucun texte.", "No text.", "لا يوجد نص.", "Sin texto.", "Нет текста.", "没有文本。"],
    unavailableDate: ["Date indisponible.", "Date unavailable.", "التاريخ غير متاح.", "Fecha no disponible.", "Дата недоступна.", "日期不可用。"],
    unavailableEdit: ["Version modifiée indisponible.", "Edited version unavailable.", "النسخة المعدّلة غير متاحة.", "Versión editada no disponible.", "Изменённая версия недоступна.", "编辑后的版本不可用。"],
    empty: ["Aucune modification ni suppression enregistrée.", "No edits or deletions recorded.", "لا توجد تعديلات أو عمليات حذف مسجّلة.", "No se han registrado ediciones ni eliminaciones.", "Изменения и удаления не зарегистрированы.", "尚无编辑或删除记录。"],
    invalidFilter: ["Le filtre du journal est invalide.", "The log filter is invalid.", "عامل تصفية السجل غير صالح.", "El filtro del registro no es válido.", "Недопустимый фильтр журнала.", "日志筛选条件无效。"],
    noMatches: ["Aucun message ne correspond au filtre.", "No messages match the filter.", "لا توجد رسائل تطابق عامل التصفية.", "Ningún mensaje coincide con el filtro.", "Нет сообщений, соответствующих фильтру.", "没有符合筛选条件的消息。"],
    all: ["Tout", "All", "الكل", "Todo", "Все", "全部"],
    edits: ["Modifications", "Edits", "التعديلات", "Ediciones", "Изменения", "编辑"],
    deletions: ["Suppressions", "Deletions", "عمليات الحذف", "Eliminaciones", "Удаления", "删除"],
    deletedMentions: ["Mentions supprimées", "Deleted mentions", "الإشارات المحذوفة", "Menciones eliminadas", "Удалённые упоминания", "已删除的提及"],
    librarySearchHelp: [
        "Utilise from:auteur, in:salon ou guild:serveur avec un nom ou un identifiant.",
        "Use from:author, in:channel or guild:server with a name or ID.",
        "استخدم from:author أو in:channel أو guild:server مع اسم أو معرّف.",
        "Usa from:autor, in:canal o guild:servidor con un nombre o identificador.",
        "Используй from:автор, in:канал или guild:сервер с именем или ID.",
        "使用 from:作者、in:频道 或 guild:服务器 加名称或 ID。"
    ],
    nameSearchHelp: [
        "Dans un salon de serveur, from:nom, in:salon et guild:serveur acceptent aussi les noms vérifiés.",
        "In server channels, from:name, in:channel and guild:server also accept verified names.",
        "في قنوات الخوادم، تقبل from:name وin:channel وguild:server الأسماء المؤكّدة أيضًا.",
        "En canales de servidor, from:nombre, in:canal y guild:servidor también aceptan nombres verificados.",
        "В каналах серверов from:имя, in:канал и guild:сервер также принимают подтверждённые имена.",
        "在服务器频道中，from:名称、in:频道 和 guild:服务器 也接受已验证的名称。"
    ],
    searchHelp: [
        "Filtre par auteur (from:ID), message (message:ID), salon (in:ID), serveur (guild:ID), date UTC (after:AAAA-MM-JJ, before:AAAA-MM-JJ) ou contenu (has:attachment, has:image, has:video, has:embed, has:link). Ajoute ! devant un filtre pour exclure les correspondances vérifiables.",
        "Filter by author (from:ID), message (message:ID), channel (in:ID), server (guild:ID), UTC date (after:YYYY-MM-DD, before:YYYY-MM-DD) or content (has:attachment, has:image, has:video, has:embed, has:link). Prefix a filter with ! to exclude verified matches.",
        "يمكنك التصفية حسب الكاتب (from:ID) أو الرسالة (message:ID) أو القناة (in:ID) أو الخادم (guild:ID) أو تاريخ UTC (after:YYYY-MM-DD، before:YYYY-MM-DD) أو المحتوى (has:attachment، has:image، has:video، has:embed، has:link). ضع ! في بداية عامل التصفية لاستبعاد النتائج المؤكدة.",
        "Filtra por autor (from:ID), mensaje (message:ID), canal (in:ID), servidor (guild:ID), fecha UTC (after:AAAA-MM-DD, before:AAAA-MM-DD) o contenido (has:attachment, has:image, has:video, has:embed, has:link). Antepón ! a un filtro para excluir las coincidencias verificadas.",
        "Фильтры по автору (from:ID), сообщению (message:ID), каналу (in:ID), серверу (guild:ID), дате UTC (after:ГГГГ-ММ-ДД, before:ГГГГ-ММ-ДД) или содержимому (has:attachment, has:image, has:video, has:embed, has:link). Чтобы исключить подтверждённые совпадения, поставьте ! перед фильтром.",
        "可按作者（from:ID）、消息（message:ID）、频道（in:ID）、服务器（guild:ID）、UTC 日期（after:YYYY-MM-DD、before:YYYY-MM-DD）或内容（has:attachment、has:image、has:video、has:embed、has:link）筛选。在筛选条件前加 ! 可排除已确认的匹配项。"
    ],
    search: ["Rechercher dans le journal", "Search the log", "البحث في السجل", "Buscar en el registro", "Поиск по журналу", "搜索日志"],
    invalidSearch: ["Ce filtre est indisponible.", "This filter is unavailable.", "عامل التصفية هذا غير متاح.", "Este filtro no está disponible.", "Этот фильтр недоступен.", "此筛选条件不可用。"],
    refresh: ["Actualiser", "Refresh", "تحديث", "Actualizar", "Обновить", "刷新"],
    oldestFirst: ["Plus anciens d’abord", "Oldest first", "الأقدم أولاً", "Más antiguos primero", "Сначала старые", "较早的优先"],
    newestFirst: ["Plus récents d’abord", "Newest first", "الأحدث أولاً", "Más recientes primero", "Сначала новые", "较新的优先"],
    clearSearch: ["Effacer la recherche", "Clear search", "مسح البحث", "Borrar la búsqueda", "Очистить поиск", "清除搜索"],
    page: ["Page {page} sur {total}", "Page {page} of {total}", "الصفحة {page} من {total}", "Página {page} de {total}", "Страница {page} из {total}", "第 {page} 页，共 {total} 页"],
    previousPage: ["Page précédente", "Previous page", "الصفحة السابقة", "Página anterior", "Предыдущая страница", "上一页"],
    nextPage: ["Page suivante", "Next page", "الصفحة التالية", "Página siguiente", "Следующая страница", "下一页"]
} as const satisfies Record<string, Translation>;

const journalConsent = {
    channel: [
        "Suivre les modifications et suppressions des nouveaux messages de ce salon pendant 30 minutes ?",
        "Track edits and deletions of new messages in this channel for 30 minutes?",
        "هل تريد تتبّع تعديلات الرسائل الجديدة وحذفها في هذه القناة لمدة 30 دقيقة؟",
        "¿Registrar las ediciones y eliminaciones de los mensajes nuevos de este canal durante 30 minutos?",
        "Отслеживать изменения и удаления новых сообщений в этом канале в течение 30 минут?",
        "是否在接下来的 30 分钟内记录此频道中新消息的编辑和删除？"
    ],
    direct: [
        "Suivre les modifications et suppressions des nouveaux messages de cette conversation privée pendant 30 minutes ?",
        "Track edits and deletions of new messages in this private conversation for 30 minutes?",
        "هل تريد تتبّع تعديلات الرسائل الجديدة وحذفها في هذه المحادثة الخاصة لمدة 30 دقيقة؟",
        "¿Registrar las ediciones y eliminaciones de los mensajes nuevos de esta conversación privada durante 30 minutos?",
        "Отслеживать изменения и удаления новых сообщений в этой личной беседе в течение 30 минут?",
        "是否在接下来的 30 分钟内记录此私聊中新消息的编辑和删除？"
    ],
    webhooks: [
        "Les messages de webhooks visibles peuvent être suivis.", "Visible webhook messages may be tracked.",
        "قد يشمل التتبّع رسائل خطافات الويب الظاهرة.", "El registro puede incluir los mensajes visibles de webhooks.",
        "Журнал может включать видимые сообщения вебхуков.", "可记录可见的 Webhook 消息。"
    ],
    mentions: [
        "Les suppressions peuvent inclure un indicateur de mention directe ou générale.",
        "Deleted messages may include a direct or general mention indicator.",
        "قد تتضمن الرسائل المحذوفة علامة تشير إلى إشارة مباشرة أو عامة.",
        "Las eliminaciones pueden incluir un indicador de mención directa o general.",
        "Для удалённых сообщений может отображаться отметка о личном или общем упоминании.",
        "已删除的消息可能标注直接提及或全体提及。"
    ],
    media: [
        "Le journal conserve le nom, le type et la taille disponibles des pièces jointes visibles, ainsi que le type des aperçus.",
        "The log keeps the available name, type and size of visible attachments, as well as preview types.",
        "يحتفظ السجل بالاسم والنوع والحجم المتاح للمرفقات الظاهرة، وبأنواع المعاينات.",
        "El registro conserva el nombre, el tipo y el tamaño disponibles de los adjuntos visibles, y el tipo de las vistas previas.",
        "Журнал сохраняет доступные имя, тип и размер видимых вложений, а также типы предпросмотров.",
        "日志会保留可见附件的名称、类型和大小（如可用），以及预览类型。"
    ],
    allowlist: [
        "Le suivi est limité aux auteurs de la liste d’autorisation.",
        "Only messages from authors on the allowlist are tracked.",
        "يقتصر التتبّع على رسائل الكتّاب المدرجين في قائمة السماح.",
        "Solo se registran mensajes de los autores de la lista de permitidos.",
        "Журнал отслеживает только сообщения авторов из списка разрешений.",
        "只记录允许列表中作者的消息。"
    ],
    limit: [
        "Le suivi porte sur {count} messages au maximum.", "The log tracks up to {count} messages.",
        "يتتبّع السجل ما يصل إلى {count} رسالة.", "El registro sigue hasta {count} mensajes.",
        "Журнал отслеживает не более {count} сообщений.", "该日志最多跟踪 {count} 条消息。"
    ],
    retention: [
        "Le journal reste en mémoire et s’efface si tu quittes le salon, changes de compte ou arrêtes le plugin.",
        "The log stays in memory and is cleared when you leave the channel, switch accounts or disable the plugin.",
        "يبقى السجل في الذاكرة ويُمسح عند مغادرة القناة أو تبديل الحساب أو إيقاف الإضافة.",
        "El registro se conserva en memoria y se borra al salir del canal, cambiar de cuenta o desactivar el complemento.",
        "Журнал хранится в памяти и очищается при выходе из канала, смене аккаунта или отключении плагина.",
        "日志仅保存在内存中，离开频道、切换账户或停用插件时会清空。"
    ],

    timeline: [
        "Des extraits masqués sont aussi disponibles dans le journal des événements.",
        "Redacted excerpts are also available in the event log.",
        "تتوفر مقتطفات محجوبة أيضًا في سجل الأحداث.",
        "También hay fragmentos redactados en el registro de eventos.",
        "Фрагменты с замаскированными данными также доступны в журнале событий.",
        "已遮蔽敏感内容的摘录也会显示在事件日志中。"
    ],
    start: ["Démarrer pour ce salon", "Start logging", "بدء التسجيل", "Iniciar el registro", "Начать запись", "开始记录"],
    cancel
} as const satisfies Record<string, Translation>;

export function messageLoggerConsent(language: MidnightcordLanguage, options: {
    direct: boolean; webhooks: boolean; mentions: boolean; media: boolean; allowlist: boolean; limit: number;
}) {
    const text = (key: keyof typeof journalConsent) => translatedLabel(journalConsent[key], language);
    return {
        title: messageLoggerLabel(language, "journal"),
        text: [
            text(options.direct ? "direct" : "channel"), options.webhooks && text("webhooks"), options.mentions && text("mentions"),
            options.media && text("media"), options.allowlist && text("allowlist"),
            text("limit").replace("{count}", String(options.limit)), text("retention"), !options.direct && text("timeline")
        ].filter(Boolean).join(" "),
        options: [text("start"), text("cancel")]
    };
}

export type MessageLoggerLabel = keyof typeof journal;

export function messageLoggerLabel(language: MidnightcordLanguage, key: MessageLoggerLabel) {
    return translatedLabel(journal[key], language);
}

export const messageLoggerSettingTranslations = {
    messageLoggerEnabled: ["Autoriser un journal local des messages", "Enable the local message log", "تشغيل سجل الرسائل المحلي", "Activar el registro local de mensajes", "Включить локальный журнал сообщений", "启用本地消息日志"],
    messageLoggerPrivateChannels: ["Autoriser le journal dans mes messages privés", "Allow logging in direct messages", "السماح بالتسجيل في الرسائل الخاصة", "Permitir el registro en mensajes directos", "Разрешить журнал в личных сообщениях", "允许记录私信"],
    messageLoggerLogEdits: ["Consigner les modifications", "Record edits", "تسجيل التعديلات", "Registrar ediciones", "Записывать изменения", "记录编辑"],
    messageLoggerLogDeletes: ["Consigner les suppressions", "Record deletions", "تسجيل عمليات الحذف", "Registrar eliminaciones", "Записывать удаления", "记录删除"],
    messageLoggerDetectGhostPings: ["Repérer les mentions supprimées", "Detect deleted mentions", "رصد الإشارات المحذوفة", "Detectar menciones eliminadas", "Отмечать удалённые упоминания", "检测已删除的提及"],
    messageLoggerIndexMedia: ["Filtrer par type de pièce jointe ou d’aperçu", "Filter by attachment or preview type", "التصفية حسب نوع المرفق أو المعاينة", "Filtrar por tipo de adjunto o vista previa", "Фильтровать по типу вложения или предпросмотра", "按附件或预览类型筛选"],
    messageLoggerIgnoreBots: ["Ignorer les messages des bots", "Ignore bot messages", "تجاهل رسائل البوتات", "Ignorar los mensajes de bots", "Игнорировать сообщения ботов", "忽略机器人的消息"],
    messageLoggerIgnoreWebhooks: ["Ignorer les messages des webhooks", "Ignore webhook messages", "تجاهل رسائل خطافات الويب", "Ignorar los mensajes de webhooks", "Игнорировать сообщения вебхуков", "忽略 Webhook 消息"],
    messageLoggerIgnoreSelf: ["Ignorer mes messages", "Ignore my messages", "تجاهل رسائلي", "Ignorar mis mensajes", "Игнорировать мои сообщения", "忽略我的消息"],
    messageLoggerIgnoreSelfEdits: ["Ignorer mes propres modifications", "Ignore my own edits", "تجاهل تعديلاتي", "Ignorar mis propias ediciones", "Игнорировать мои изменения", "忽略我自己的编辑"],
    messageLoggerInlineEdits: ["Afficher les anciennes versions sous les messages", "Show previous versions below messages", "إظهار النسخ السابقة أسفل الرسائل", "Mostrar las versiones anteriores debajo de los mensajes", "Показывать прошлые версии под сообщениями", "在消息下方显示旧版本"],
    messageLoggerShowEditDiffs: ["Mettre en évidence le texte ajouté et retiré", "Highlight added and removed text", "تمييز النص المضاف والمحذوف", "Resaltar el texto añadido y eliminado", "Выделять добавленный и удалённый текст", "突出显示添加和移除的文本"],
    messageLoggerSeparatedDiffs: ["Séparer les ajouts et les retraits", "Show additions and removals separately", "عرض الإضافات والمحذوفات بشكل منفصل", "Separar el texto añadido y el eliminado", "Показывать добавления и удаления отдельно", "分别显示添加和移除的文本"],
    messageLoggerSortNewest: ["Afficher les événements les plus récents d’abord", "Show newest events first", "عرض الأحداث الأحدث أولاً", "Mostrar primero los eventos más recientes", "Сначала показывать новые события", "优先显示较新的事件"],
    messageLoggerCacheLimit: ["Messages maximum suivis en mémoire", "Maximum messages tracked in memory", "الحد الأقصى للرسائل المتتبعة في الذاكرة", "Máximo de mensajes seguidos en memoria", "Максимум сообщений для отслеживания в памяти", "在内存中跟踪的消息上限"],
    messageLoggerPageSize: ["Événements par page dans le journal", "Log events per page", "عدد أحداث السجل في كل صفحة", "Eventos del registro por página", "Число событий журнала на странице", "每页显示的日志事件数"],
    messageLoggerOpen: ["Ouvrir le journal des messages", "Open the message log", "فتح سجل الرسائل", "Abrir el registro de mensajes", "Открыть журнал сообщений", "打开消息日志"],
    messageLoggerEditExclusions: ["Exclusions du journal", "Log exclusions", "استثناءات السجل", "Exclusiones del registro", "Исключения журнала", "日志排除规则"],
    messageLoggerEditInclusions: ["Liste d’autorisation du journal", "Log allowlist", "قائمة السماح للسجل", "Lista de permitidos del registro", "Список разрешений журнала", "日志允许列表"],
    messageLoggerClear: ["Arrêter et effacer le journal des messages", "Stop and clear the message log", "إيقاف سجل الرسائل ومسحه", "Detener y borrar el registro de mensajes", "Остановить и очистить журнал сообщений", "停止并清除消息日志"],
    messageLoggerImportHistory: ["Ouvrir un fichier d’historique", "Open a message history file", "فتح ملف سجل الرسائل", "Abrir un archivo de historial", "Открыть файл истории сообщений", "打开消息记录文件"],
    messageLoggerArchiveRetention: ["Durée de conservation des nouvelles copies du journal", "Retention period for new log copies", "مدة الاحتفاظ بنسخ السجل الجديدة", "Periodo de conservación de las nuevas copias del registro", "Срок хранения новых копий журнала", "新日志副本的保留时长"],
    messageLoggerSaveSnapshot: ["Enregistrer l’historique de ce salon", "Save this channel’s history", "حفظ سجل هذه القناة", "Guardar el historial de este canal", "Сохранить историю этого канала", "保存此频道的记录"],
    messageLoggerOpenSnapshot: ["Ouvrir l’historique enregistré de ce salon", "Open this channel’s saved history", "فتح السجل المحفوظ لهذه القناة", "Abrir el historial guardado de este canal", "Открыть сохранённую историю этого канала", "打开此频道的已保存记录"],
    messageLoggerDeleteSnapshot: ["Effacer l’historique enregistré de ce salon", "Erase this channel’s saved history", "مسح السجل المحفوظ لهذه القناة", "Borrar el historial guardado de este canal", "Удалить сохранённую историю этого канала", "清除此频道的已保存记录"],
    messageLoggerClearAccountHistory: ["Effacer tous mes journaux locaux", "Erase all my local message logs", "مسح جميع سجلات رسائلي المحلية", "Borrar todos mis registros locales de mensajes", "Удалить все мои локальные журналы сообщений", "清除我的所有本地消息日志"]
} as const satisfies Record<string, Translation>;

export function translatedLabel(translation: Translation, language: MidnightcordLanguage) {
    return translation[column[language] ?? 0];
}
