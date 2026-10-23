/**
 * Operator-facing i18n (Phase 7).
 *
 * The audit found zero i18n anywhere in the dashboard: every surface
 * hardcoded <html lang="en">, physical-direction CSS, en-GB dates and
 * unlocalized numbers. This module is the seam all of that converts onto:
 *
 *   - OperatorLocale: the operator's UI language (en | ar). This is about
 *     the OPERATOR reading the dashboard, independent of any lead's
 *     language. Resolved per request: ?lang= override (persisted to a
 *     cookie) → cookie → en.
 *   - t(): string catalogue lookup with {var} interpolation and en
 *     fallback, so a missing Arabic string degrades to English, never to a
 *     blank page.
 *   - formatters: dates, numbers and AED in the operator's locale (ar-AE
 *     renders Arabic month names; digits stay Western per UAE business
 *     convention — ar-AE's default numbering system is latn).
 *   - bidiIsolate(): FSI…PDI isolation for embedding opposite-direction
 *     runs — a Latin building name or +971 phone inside an RTL page, or an
 *     Arabic message body inside an LTR page. Without it the Unicode bidi
 *     algorithm visually reorders punctuation and number groups (§7c of
 *     the audit).
 *
 * Pure functions throughout; route handlers use resolveLocaleFromRequest.
 */

export type OperatorLocale = "en" | "ar";

export const OPERATOR_LOCALE_COOKIE = "wos_locale";

export function isOperatorLocale(v: unknown): v is OperatorLocale {
  return v === "en" || v === "ar";
}

/** Query override wins (and the route persists it to the cookie); then cookie; then en. */
export function resolveLocale(
  query: string | undefined,
  cookie: string | undefined,
): { locale: OperatorLocale; persist: boolean } {
  if (isOperatorLocale(query)) return { locale: query, persist: query !== cookie };
  if (isOperatorLocale(cookie)) return { locale: cookie, persist: false };
  return { locale: "en", persist: false };
}

export function dirFor(locale: OperatorLocale): "ltr" | "rtl" {
  return locale === "ar" ? "rtl" : "ltr";
}

/** First Strong Isolate … Pop Directional Isolate — safe to nest, unlike LRM/RLM. */
export function bidiIsolate(text: string): string {
  return `⁨${text}⁩`;
}

// ---------------------------------------------------------------------------
// String catalogue. One flat key space, grown page by page as surfaces
// convert. Keys are dot-namespaced by page; `common.*` is shared chrome.
// ---------------------------------------------------------------------------

type Catalogue = Record<string, { en: string; ar: string }>;

export const MESSAGES: Catalogue = {
  "common.brand": { en: "Thretrix", ar: "Thretrix" },
  "common.language": { en: "Language", ar: "اللغة" },
  "common.english": { en: "English", ar: "English" },
  "common.arabic": { en: "العربية", ar: "العربية" },
  "common.signOut": { en: "Sign out", ar: "تسجيل الخروج" },

  "login.title": { en: "Sign in — Thretrix", ar: "تسجيل الدخول — Thretrix" },
  "login.heading": { en: "Sign in", ar: "تسجيل الدخول" },
  "login.email": { en: "Email", ar: "البريد الإلكتروني" },
  "login.password": { en: "Password", ar: "كلمة المرور" },
  "login.submit": { en: "Sign in", ar: "تسجيل الدخول" },
  "login.footer": { en: "Thretrix · whatsappOS V2", ar: "Thretrix · whatsappOS V2" },
  "login.errEmailPasswordRequired": {
    en: "Email and password required",
    ar: "البريد الإلكتروني وكلمة المرور مطلوبان",
  },
  "login.errWrongCredentials": {
    en: "Wrong email or password.",
    ar: "البريد الإلكتروني أو كلمة المرور غير صحيح.",
  },
  "login.errSignInFailed": {
    en: "Sign-in failed. Try again in a moment.",
    ar: "تعذّر تسجيل الدخول. حاول مرة أخرى بعد قليل.",
  },
  "login.errNoMembership": {
    en: "Your account isn't a member of any brokerage. Ask your admin for an invite.",
    ar: "حسابك ليس عضواً في أي وساطة عقارية. اطلب دعوة من المسؤول.",
  },

  "me.title": { en: "My day", ar: "يومي" },
  "me.goodMorning": { en: "Good morning", ar: "صباح الخير" },
  "me.goodAfternoon": { en: "Good afternoon", ar: "مساء الخير" },
  "me.goodEvening": { en: "Good evening", ar: "مساء الخير" },
  "me.ledeObserver": {
    en: "You have read-only access. Use the overview to see brokerage metrics.",
    ar: "لديك صلاحية قراءة فقط. استخدم النظرة العامة لعرض مؤشرات الوساطة.",
  },
  "me.ledeLinked": {
    en: "Here's what's on your plate today.",
    ar: "هذا ما لديك اليوم.",
  },
  "me.ledeNotLinked": {
    en: "Your account isn't linked to an agent profile yet.",
    ar: "حسابك غير مرتبط بملف وسيط بعد.",
  },
  "me.observerTitle": { en: "Observer access", ar: "صلاحية مراقب" },
  "me.observerBody": {
    en: "You can view metrics and leads but can't edit anything.",
    ar: "يمكنك عرض المؤشرات والعملاء المحتملين دون تعديل أي شيء.",
  },
  "me.openOverview": { en: "Open the overview", ar: "افتح النظرة العامة" },
  "me.notLinkedTitle": {
    en: "Account not linked to an agent profile",
    ar: "الحساب غير مرتبط بملف وسيط",
  },
  "me.notLinkedBody": {
    en: "Your login ({email}) doesn't match any agent in this brokerage. Ask your admin to either update an agent's email to match yours, or invite you again with the same email used on the agent profile. Until then this page is empty.",
    ar: "بريدك ({email}) لا يطابق أي وسيط في هذه الوساطة. اطلب من المسؤول تحديث بريد أحد الوسطاء ليطابق بريدك، أو دعوتك مجدداً بنفس البريد المسجل في ملف الوسيط. حتى ذلك الحين ستبقى هذه الصفحة فارغة.",
  },
  "me.backToOverview": { en: "Back to overview", ar: "العودة إلى النظرة العامة" },
  "me.qaEscalations": { en: "Escalations", ar: "التصعيدات" },
  "me.qaListings": { en: "Browse listings", ar: "تصفح العقارات" },
  "me.qaOverview": { en: "Brokerage overview", ar: "نظرة عامة على الوساطة" },
  "me.viewingsHeading": { en: "Viewings — next 7 days", ar: "المعاينات — الأيام السبعة القادمة" },
  "me.viewingsEmptyTitle": { en: "Nothing scheduled.", ar: "لا يوجد شيء مجدول." },
  "me.viewingsEmptyBody": {
    en: "No viewings in the next 7 days.",
    ar: "لا معاينات خلال الأيام السبعة القادمة.",
  },
  "me.leadsHeading": { en: "My leads", ar: "عملائي المحتملون" },
  "me.leadsEmptyTitle": { en: "No leads assigned to you.", ar: "لا عملاء محتملون مسندون إليك." },
  "me.leadsEmptyBody": {
    en: "New leads get auto-assigned via round-robin when a booking is requested.",
    ar: "يُسند العملاء الجدد تلقائياً بالتناوب عند طلب حجز معاينة.",
  },
  "me.thWhen": { en: "When", ar: "الموعد" },
  "me.thProperty": { en: "Property", ar: "العقار" },
  "me.thLead": { en: "Lead", ar: "العميل" },
  "me.thStatus": { en: "Status", ar: "الحالة" },
  "me.thLookingFor": { en: "Looking for", ar: "يبحث عن" },
  "me.thBudget": { en: "Budget", ar: "الميزانية" },
  "me.thLastMsg": { en: "Last msg", ar: "آخر رسالة" },
  "me.escalated": { en: "⚠ ESCALATED", ar: "⚠ مُصعَّد" },

  "ov.needsAttention": { en: "Needs your attention", ar: "بحاجة لانتباهك" },
  "ov.allHandled": { en: "Everything's handled", ar: "كل شيء تحت السيطرة" },
  "ov.allHandledSub": {
    en: "No leads waiting, no viewings stuck. The bot's keeping up.",
    ar: "لا عملاء بانتظارك ولا معاينات معلقة. البوت يواكب كل شيء.",
  },
  "ov.aiPausedTitle": { en: "AI is paused", ar: "الذكاء متوقف" },
  "ov.aiPausedSub": {
    en: "Inbound messages aren't being answered. Click <b>Resume AI</b> in the top right when you're ready.",
    ar: "الرسائل الواردة لا يُرد عليها. اضغط <b>استئناف الذكاء</b> في الأعلى عندما تكون جاهزاً.",
  },
  "ov.needHuman": {
    en: "{n} lead(s) need a human",
    ar: "{n} من العملاء بحاجة لتدخل بشري",
  },
  "ov.needHumanSub": {
    en: "Click to see who's waiting and pick up where the bot left off.",
    ar: "اضغط لترى من ينتظر وتكمل من حيث توقف البوت.",
  },
  "ov.awaitingConf": {
    en: "{n} viewing(s) waiting for confirmation",
    ar: "{n} معاينة بانتظار التأكيد",
  },
  "ov.awaitingConfSub": { en: "Check Slack to confirm or reschedule.", ar: "أكد أو أعد الجدولة." },
  "ov.pastOutcome": {
    en: "{n} past viewing(s) need an outcome",
    ar: "{n} معاينة سابقة بحاجة لتسجيل النتيجة",
  },
  "ov.pastOutcomeSub": {
    en: "Tap <b>Completed</b> if the lead showed up, or <b>No-show</b> if they didn't (increments their no-show count for future deprioritization).",
    ar: "اضغط <b>تمت</b> إذا حضر العميل، أو <b>لم يحضر</b> إذا تغيب (يُحتسب الغياب لخفض أولويته مستقبلاً).",
  },
  "ov.completed": { en: "Completed", ar: "تمت" },
  "ov.noShow": { en: "No-show", ar: "لم يحضر" },
  "ov.anonymous": { en: "Anonymous", ar: "بدون اسم" },
  "ov.unassigned": { en: "unassigned", ar: "غير مسند" },
  "ov.leakRate": { en: "Leak rate (last reported)", ar: "نسبة التسرب (آخر تقرير)" },
  "ov.leakEvents": { en: "{n} leak events", ar: "{n} حالة تسرب" },
  "ov.leadsToday": { en: "Leads today", ar: "عملاء اليوم" },
  "ov.qualifiedSub": { en: "{n} qualified", ar: "{n} مؤهل" },
  "ov.viewingsToday": { en: "Viewings today", ar: "معاينات اليوم" },
  "ov.confirmedSub": { en: "{n} confirmed", ar: "{n} مؤكدة" },
  "ov.escalations": { en: "Escalations", ar: "التصعيدات" },
  "ov.handedToHumans": { en: "handed to humans", ar: "سُلمت لموظفين" },
  "ov.aiCostToday": { en: "AI cost today", ar: "تكلفة الذكاء اليوم" },
  "ov.yesterdaySub": { en: "{v} yesterday", ar: "{v} أمس" },
  "ov.trendHeading": { en: "Leak rate · last 14 days", ar: "نسبة التسرب · آخر 14 يوماً" },
  "ov.noReports": { en: "No reports yet", ar: "لا تقارير بعد" },
  "ov.recentLeads": { en: "Recent leads", ar: "أحدث العملاء" },
  "ov.filteredBy": { en: '· filtered by "{q}"', ar: '· مُرشّح بـ "{q}"' },
  "ov.searchPlaceholder": {
    en: "Search by phone, name, or area…",
    ar: "ابحث بالهاتف أو الاسم أو المنطقة…",
  },
  "ov.clear": { en: "Clear", ar: "مسح" },
  "ov.tabAll": { en: "All", ar: "الكل" },
  "ov.tabNeedHuman": { en: "Need human", ar: "بحاجة لإنسان" },
  "ov.tabQualified": { en: "Qualified", ar: "مؤهلون" },
  "ov.tabToday": { en: "Today", ar: "اليوم" },
  "ov.tabWeek": { en: "This week", ar: "هذا الأسبوع" },
  "ov.emptyTitle": { en: "No leads to show", ar: "لا عملاء للعرض" },
  "ov.emptySub": {
    en: "When someone messages your WhatsApp, they'll appear here.",
    ar: "عندما يراسل أحدهم واتساب الوساطة سيظهر هنا.",
  },
  "ov.pillOptedOut": { en: "⊘ Opted out", ar: "⊘ ألغى الاشتراك" },
  "ov.pillNeedsHuman": { en: "! Needs human", ar: "! بحاجة لإنسان" },
  "ov.pillQualified": { en: "✓ Qualified", ar: "✓ مؤهل" },
  "ov.pillQualifying": { en: "⋯ Qualifying", ar: "⋯ قيد التأهيل" },
  "ov.fArea": { en: "Area", ar: "المنطقة" },
  "ov.fBeds": { en: "Beds", ar: "الغرف" },
  "ov.fBudget": { en: "Budget", ar: "الميزانية" },
  "ov.fTimeline": { en: "Timeline", ar: "الإطار الزمني" },
  "ov.fFinancing": { en: "Financing", ar: "التمويل" },
  "ov.viewDetails": { en: "View details", ar: "التفاصيل" },
  "ov.analyse": { en: "Analyse", ar: "تحليل" },
  "ov.openChat": { en: "Open chat", ar: "فتح المحادثة" },

  "list.searchAgentsPh": {
    en: "Search by name, email, or phone…",
    ar: "ابحث بالاسم أو البريد أو الهاتف…",
  },
  "list.clear": { en: "Clear", ar: "مسح" },
  "list.noAgentsMatch": { en: 'No agents match "{q}"', ar: 'لا وسطاء يطابقون "{q}"' },
  "list.tryDifferent": { en: "Try a different search.", ar: "جرّب بحثاً مختلفاً." },
  "list.noAgentsYet": { en: "No agents yet", ar: "لا وسطاء بعد" },
  "list.noAgentsSub": {
    en: "Add your first agent so the bot can route viewing confirmations to them.",
    ar: "أضف أول وسيط ليوجّه البوت تأكيدات المعاينات إليه.",
  },
  "list.thName": { en: "Name", ar: "الاسم" },
  "list.thLanguages": { en: "Languages", ar: "اللغات" },
  "list.thListings": { en: "Listings", ar: "الإعلانات" },
  "list.thStatus": { en: "Status", ar: "الحالة" },
  "list.thTitle": { en: "Title", ar: "العنوان" },
  "list.thArea": { en: "Area", ar: "المنطقة" },
  "list.thBeds": { en: "Beds", ar: "الغرف" },
  "list.thPrice": { en: "Price", ar: "السعر" },
  "list.thType": { en: "Type", ar: "النوع" },
  "list.thAgent": { en: "Agent", ar: "الوسيط" },
  "list.pillActive": { en: "Active", ar: "نشط" },
  "list.pillInactive": { en: "Inactive", ar: "غير نشط" },
  "list.edit": { en: "Edit", ar: "تعديل" },
  "list.addAgent": { en: "+ Add agent", ar: "+ إضافة وسيط" },
  "list.addListing": { en: "+ Add listing", ar: "+ إضافة إعلان" },
  "list.importCsv": { en: "Import CSV", ar: "استيراد CSV" },
  "list.noListingsYet": { en: "No listings yet", ar: "لا إعلانات بعد" },
  "list.noListingsSub": {
    en: "Add your first listing so the bot has something to show leads.",
    ar: "أضف أول إعلان ليكون لدى البوت ما يعرضه على العملاء.",
  },
  "list.sale": { en: "sale", ar: "بيع" },
  "list.rent": { en: "rent", ar: "إيجار" },
  "list.agentsTitle": { en: "Agents", ar: "الوسطاء" },
  "list.listingsTitle": { en: "Listings", ar: "الإعلانات" },
  "list.crumbPeople": { en: "People", ar: "الفريق" },
  "list.crumbInventory": { en: "Inventory", ar: "العقارات" },

  "lead.crumb": { en: "Lead", ar: "عميل محتمل" },
  "lead.capturedReqs": { en: "Captured requirements", ar: "المتطلبات المسجلة" },
  "lead.language": { en: "Language", ar: "اللغة" },
  "lead.convState": { en: "Conversation state", ar: "حالة المحادثة" },
  "lead.status": { en: "Status", ar: "الحالة" },
  "lead.whoHandling": { en: "Who's handling", ar: "من يتولى" },
  "lead.leadChose": { en: "Lead chose", ar: "اختيار العميل" },
  "lead.cameFrom": { en: "Came from", ar: "المصدر" },
  "lead.firstContact": { en: "First contact", ar: "أول تواصل" },
  "lead.lastMessage": { en: "Last message", ar: "آخر رسالة" },
  "lead.handlerAi": { en: "AI receptionist", ar: "موظف الاستقبال الذكي" },
  "lead.handlerEscalated": { en: "Human agent (escalated)", ar: "موظف بشري (مُصعَّد)" },
  "lead.handlerHuman": { en: "Human agent", ar: "موظف بشري" },
  "lead.handlerAwaiting": { en: "Awaiting choice", ar: "بانتظار الاختيار" },
  "lead.stateOpen": { en: "Open", ar: "مفتوحة" },
  "lead.stateNeedsHuman": { en: "Needs human", ar: "بحاجة لإنسان" },
  "lead.stateSpam": { en: "Spam (silent)", ar: "سبام (صامت)" },
  "lead.consentAi": { en: "Talk to AI", ar: "التحدث مع الذكاء" },
  "lead.consentAiImplicit": { en: "Talk to AI (implicit)", ar: "التحدث مع الذكاء (ضمني)" },
  "lead.consentHuman": { en: "Wait for human", ar: "انتظار موظف" },
  "lead.consentPending": { en: "Asked, no reply yet", ar: "سُئل ولم يرد بعد" },
  "lead.consentNone": { en: "Opted out", ar: "ألغى الاشتراك" },
  "lead.viewings": { en: "Viewings", ar: "المعاينات" },
  "lead.thListing": { en: "Listing", ar: "العقار" },
  "lead.thWhen": { en: "When", ar: "الموعد" },
  "lead.thAgent": { en: "Agent", ar: "الوسيط" },
  "lead.thStatus": { en: "Status", ar: "الحالة" },
  "lead.noViewings": { en: "No viewings booked yet.", ar: "لا معاينات محجوزة بعد." },
  "lead.conversation": { en: "Conversation", ar: "المحادثة" },
  "lead.openChatUi": { en: "Open in chat UI →", ar: "فتح في واجهة المحادثة ←" },
  "lead.noMessages": { en: "No messages yet.", ar: "لا رسائل بعد." },
  "lead.showTranslations": { en: "Translate to English", ar: "ترجمة إلى العربية" },
  "lead.hideTranslations": { en: "Hide translations", ar: "إخفاء الترجمات" },
  "lead.translatedLabel": { en: "Translation", ar: "الترجمة" },
  "lead.deletedBody": { en: "(deleted)", ar: "(محذوفة)" },
  "lead.grounded": { en: "grounded", ar: "موثّق" },
  "lead.overviewTitle": { en: "Lead overview", ar: "ملخص العميل" },
  "lead.cached": { en: "Cached", ar: "محفوظ" },
  "lead.justGenerated": { en: "Just generated", ar: "أُنشئ للتو" },
  "lead.refresh": { en: "Refresh", ar: "تحديث" },
  "lead.analyseError": {
    en: "Couldn't generate the overview: {msg}",
    ar: "تعذّر إنشاء الملخص: {msg}",
  },
  "lead.backOverview": { en: "← Overview", ar: "→ النظرة العامة" },
  "lead.backToOverview": { en: "← Back to overview", ar: "→ العودة إلى النظرة العامة" },
  "lead.analyseConversation": { en: "✦ Analyse conversation", ar: "✦ تحليل المحادثة" },
  "lead.openInChat": { en: "Open in chat", ar: "فتح المحادثة" },
  "lead.roleUser": { en: "lead", ar: "العميل" },
  "lead.roleAgent": { en: "bot", ar: "البوت" },

  "esc.emptyTitle": { en: "No escalations", ar: "لا تصعيدات" },
  "esc.emptySub": {
    en: "The bot is handling everyone right now. You'll see leads here when one needs a human touch.",
    ar: "البوت يتولى الجميع حالياً. سيظهر العملاء هنا عندما يحتاج أحدهم لتدخل بشري.",
  },
  "esc.lastMessage": { en: "Last message", ar: "آخر رسالة" },

  "nav.myDay": { en: "My day", ar: "يومي" },
  "nav.overview": { en: "Overview", ar: "نظرة عامة" },
  "nav.escalations": { en: "Escalations", ar: "التصعيدات" },
  "nav.inventory": { en: "Inventory", ar: "العقارات" },
  "nav.listings": { en: "Listings", ar: "الإعلانات" },
  "nav.addListing": { en: "+ Add listing", ar: "+ إضافة إعلان" },
  "nav.offPlan": { en: "Off-plan", ar: "على الخارطة" },
  "nav.addOffPlan": { en: "+ Add off-plan", ar: "+ إضافة مشروع" },
  "nav.eois": { en: "EOIs", ar: "طلبات الاهتمام" },
  "nav.people": { en: "People", ar: "الفريق" },
  "nav.agents": { en: "Agents", ar: "الوسطاء" },
  "nav.addAgent": { en: "+ Add agent", ar: "+ إضافة وسيط" },
  "nav.members": { en: "Members", ar: "الأعضاء" },
  "nav.configuration": { en: "Configuration", ar: "الإعدادات" },
  "nav.settings": { en: "Settings", ar: "الإعدادات" },
  "nav.activityLog": { en: "Activity log", ar: "سجل النشاط" },
  "shell.aiActive": { en: "AI active", ar: "الذكاء نشط" },
  "shell.aiPausedBadge": { en: "Paused", ar: "متوقف" },
  "shell.installApp": { en: "Install app", ar: "تثبيت التطبيق" },
  "shell.devMode": { en: "Developer mode", ar: "وضع المطور" },
  "shell.devModeOn": { en: "Showing internal flow", ar: "يعرض التدفق الداخلي" },
  "shell.devModeOff": { en: "Show internal flow", ar: "عرض التدفق الداخلي" },
  "shell.devBanner": {
    en: "⚡ Developer mode is on — internal trace shown on lead pages and agent_action_json expanded under each bot turn.",
    ar: "⚡ وضع المطور مفعّل — يظهر التتبع الداخلي في صفحات العملاء مع تفاصيل agent_action_json تحت كل رد للبوت.",
  },
  "shell.pauseAi": { en: "Pause AI", ar: "إيقاف الذكاء" },
  "shell.resumeAi": { en: "Resume AI", ar: "استئناف الذكاء" },
  "shell.pauseModalTitle": { en: "Pause the AI receptionist?", ar: "إيقاف موظف الاستقبال الذكي؟" },
  "shell.pauseModalBody": {
    en: "Inbound messages will keep arriving and be stored — but the bot won't reply until you resume.<br><br>Use this if you're stepping in to handle leads manually, or doing a content update.",
    ar: "ستستمر الرسائل الواردة بالوصول والحفظ — لكن البوت لن يرد حتى تستأنف.<br><br>استخدم هذا إذا كنت ستتولى العملاء يدوياً أو تقوم بتحديث المحتوى.",
  },
  "shell.pauseConfirm": { en: "Yes, pause", ar: "نعم، أوقف" },
  "shell.resumeModalTitle": { en: "Resume AI?", ar: "استئناف الذكاء؟" },
  "shell.resumeModalBody": {
    en: "The bot will start replying to inbound messages again. Any messages received while paused are still in the queue.",
    ar: "سيعود البوت للرد على الرسائل الواردة. الرسائل التي وصلت أثناء التوقف ما تزال في قائمة الانتظار.",
  },
  "shell.cancel": { en: "Cancel", ar: "إلغاء" },
  "shell.gotIt": { en: "Got it", ar: "فهمت" },
  "shell.pwaTitle": { en: "Add to your iPhone home screen", ar: "أضِف إلى شاشة iPhone الرئيسية" },
  "shell.pwaStep1": {
    en: "Tap the <b>Share icon</b> at the bottom of Safari (square with arrow up)",
    ar: "اضغط <b>أيقونة المشاركة</b> أسفل Safari (مربع بسهم للأعلى)",
  },
  "shell.pwaStep2": {
    en: 'Scroll down and tap <b>"Add to Home Screen"</b>',
    ar: 'مرر للأسفل واضغط <b>"إضافة إلى الشاشة الرئيسية"</b>',
  },
  "shell.pwaStep3": {
    en: "Tap <b>Add</b> in the top-right corner",
    ar: "اضغط <b>إضافة</b> في الزاوية العلوية",
  },
  "shell.pwaFoot": {
    en: "The Thretrix icon will appear on your home screen. Tap it any time — it opens fullscreen, like a native app.",
    ar: "ستظهر أيقونة Thretrix على شاشتك الرئيسية. اضغطها في أي وقت — تفتح بملء الشاشة كتطبيق أصلي.",
  },
  "toast.agent-created": { en: "Agent created", ar: "تمت إضافة الوسيط" },
  "toast.agent-updated": { en: "Agent updated", ar: "تم تحديث الوسيط" },
  "toast.listing-created": { en: "Listing created", ar: "تمت إضافة الإعلان" },
  "toast.listing-updated": { en: "Listing updated", ar: "تم تحديث الإعلان" },
  "toast.settings-saved": { en: "Settings saved", ar: "تم حفظ الإعدادات" },
  "toast.saved": { en: "Saved", ar: "تم الحفظ" },
  "common.justNow": { en: "just now", ar: "الآن" },
  "common.todayAt": { en: "Today at {time}", ar: "اليوم {time}" },
  "common.yesterdayAt": { en: "Yesterday at {time}", ar: "أمس {time}" },

  "members.title": { en: "Members", ar: "الأعضاء" },
  "members.lede": {
    en: "Manage who can log in and what they can do.",
    ar: "إدارة من يمكنه تسجيل الدخول وما يمكنه فعله.",
  },
  "members.inviteHeading": { en: "Invite a member", ar: "دعوة عضو" },
  "members.email": { en: "Email", ar: "البريد الإلكتروني" },
  "members.role": { en: "Role", ar: "الدور" },
  "members.roleAgentOpt": {
    en: "Agent — sees only their own leads",
    ar: "وسيط — يرى عملاءه فقط",
  },
  "members.roleAdminOpt": { en: "Admin — full access", ar: "مسؤول — صلاحية كاملة" },
  "members.roleObserverOpt": {
    en: "Observer — read-only metrics",
    ar: "مراقب — عرض المؤشرات فقط",
  },
  "members.sendInvite": { en: "Send invite", ar: "إرسال الدعوة" },
  "members.inviteHint": {
    en: "They'll receive an email with a link to set their password. If their email matches an existing agent profile, the accounts will be linked automatically.",
    ar: "سيصلهم بريد برابط لتعيين كلمة المرور. إذا طابق بريدهم ملف وسيط موجود فسيُربط الحسابان تلقائياً.",
  },
  "members.currentMembers": { en: "Current members ({n})", ar: "الأعضاء الحاليون ({n})" },
  "members.emptyMembers": {
    en: "No members yet. Invite someone above.",
    ar: "لا أعضاء بعد. ادعُ أحداً من الأعلى.",
  },
  "members.thEmail": { en: "Email", ar: "البريد" },
  "members.thRole": { en: "Role", ar: "الدور" },
  "members.thJoined": { en: "Joined", ar: "تاريخ الانضمام" },
  "members.youPill": { en: "YOU", ar: "أنت" },
  "members.remove": { en: "Remove", ar: "إزالة" },
  "members.changeRoleAria": { en: "Change role", ar: "تغيير الدور" },
  "members.confirmRemove": {
    en: "Remove {email}? They will lose access immediately.",
    ar: "إزالة {email}؟ سيفقد الوصول فوراً.",
  },
  "members.roleAdmin": { en: "Admin", ar: "مسؤول" },
  "members.roleAgent": { en: "Agent", ar: "وسيط" },
  "members.roleObserver": { en: "Observer", ar: "مراقب" },
  "members.flashInvited": { en: "Invited {email} as {role}.", ar: "تمت دعوة {email} بدور {role}." },
  "members.flashRoleUpdated": { en: "Role updated to {role}.", ar: "تم تحديث الدور إلى {role}." },
  "members.flashRemoved": { en: "Removed {email}.", ar: "تمت إزالة {email}." },
  "members.errValidEmail": {
    en: "Enter a valid email address.",
    ar: "أدخل بريداً إلكترونياً صحيحاً.",
  },
  "members.errInvalidRole": { en: "Invalid role.", ar: "دور غير صالح." },
  "members.errMemberNotFound": { en: "Member not found.", ar: "العضو غير موجود." },
  "members.errLastAdminDemote": {
    en: "Can't demote the last admin. Promote someone else first.",
    ar: "لا يمكن تخفيض آخر مسؤول. قم بترقية شخص آخر أولاً.",
  },
  "members.errLastAdminRemove": {
    en: "Can't remove the last admin. Promote someone else first.",
    ar: "لا يمكن إزالة آخر مسؤول. قم بترقية شخص آخر أولاً.",
  },
  "members.errRemoveSelf": { en: "You can't remove yourself.", ar: "لا يمكنك إزالة نفسك." },

  "status.new": { en: "new", ar: "جديد" },
  "status.qualifying": { en: "qualifying", ar: "قيد التأهيل" },
  "status.qualified": { en: "qualified", ar: "مؤهل" },
  "status.disqualified": { en: "disqualified", ar: "غير مؤهل" },
  "status.viewing_requested": { en: "viewing requested", ar: "طلب معاينة" },
  "status.proposed": { en: "proposed", ar: "مقترح" },
  "status.confirmed": { en: "confirmed", ar: "مؤكد" },
  "status.booked": { en: "booked", ar: "محجوز" },
  "status.completed": { en: "completed", ar: "مكتمل" },
  "status.cancelled": { en: "cancelled", ar: "ملغى" },
  "status.won": { en: "won", ar: "تم الكسب" },
  "status.lost": { en: "lost", ar: "خسر" },
};

/** Catalogue lookup with {var} interpolation; en fallback; key echo as last resort. */
export function t(
  locale: OperatorLocale,
  key: string,
  vars?: Record<string, string | number>,
): string {
  const entry = MESSAGES[key];
  let text = entry ? (entry[locale] ?? entry.en) : key;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      text = text.replaceAll(`{${k}}`, String(v));
    }
  }
  return text;
}

// ---------------------------------------------------------------------------
// Locale-aware formatting. Digits stay Western in both locales (UAE business
// convention; ar-AE's default numbering is latn anyway) — what changes is
// month names, order, and the currency word.
// ---------------------------------------------------------------------------

const INTL_LOCALE: Record<OperatorLocale, string> = { en: "en-GB", ar: "ar-AE" };

export function formatNumber(n: number, locale: OperatorLocale): string {
  return n.toLocaleString(INTL_LOCALE[locale]);
}

/** "AED 2,700,000" / "2,700,000 درهم" — currency placement follows the locale. */
export function formatAed(n: number, locale: OperatorLocale): string {
  const num = formatNumber(n, locale);
  return locale === "ar" ? `${num} درهم` : `AED ${num}`;
}

export function formatDate(d: Date, locale: OperatorLocale, timeZone = "Asia/Dubai"): string {
  return d.toLocaleDateString(INTL_LOCALE[locale], {
    timeZone,
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

/** Localized label for a lead/viewing status enum; unknown values pass through. */
export function statusLabel(locale: OperatorLocale, status: string): string {
  const entry = MESSAGES[`status.${status}`];
  return entry ? (entry[locale] ?? entry.en) : status;
}

/** "5m ago" / "قبل ٥ دقائق" via Intl.RelativeTimeFormat; falls back to the raw ISO date. */
export function formatRelative(iso: string, locale: OperatorLocale, now = Date.now()): string {
  try {
    const rtf = new Intl.RelativeTimeFormat(INTL_LOCALE[locale], { numeric: "auto" });
    const ms = now - new Date(iso).getTime();
    const minutes = Math.floor(ms / 60_000);
    if (minutes < 1) return rtf.format(0, "minute");
    if (minutes < 60) return rtf.format(-minutes, "minute");
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return rtf.format(-hours, "hour");
    return rtf.format(-Math.floor(hours / 24), "day");
  } catch {
    return iso.slice(0, 10);
  }
}

export function formatDateTime(d: Date, locale: OperatorLocale, timeZone = "Asia/Dubai"): string {
  return d.toLocaleString(INTL_LOCALE[locale], {
    timeZone,
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
}
