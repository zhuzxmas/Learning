/* ============================================================================
 * Family Spending Tracker
 * Sign in with Microsoft (MSAL, PKCE) + Microsoft Graph read/write of a JSON
 * file in personal OneDrive. All in-browser; no secrets stored.
 * ==========================================================================*/

/* ----------------------------- CONFIG ------------------------------------ */
// Paste your Azure app registration "Application (client) ID" here:
const CLIENT_ID = "d85a5f93-4dd1-4bec-84ac-f3a9e2953e43";

// SHARED-FOLDER MODE (append-oriented storage):
// Paste the OneDrive "edit" share link of the FOLDER /Apps/SpendingTracker here
// so BOTH accounts (owner + family member) read/write the same family data. The data
// is split across two files inside that folder:
//   records-current.json  = the current month (small; written on every add)
//   records-archive.json  = everything older  (large; rarely written)
// Leave "" to use the signed-in user's own OneDrive (owner mode, for seeding).
const FOLDER_SHARE_URL = "https://1drv.ms/f/c/7f804b34b24d36bb/IgCGdH0TNLOIQInfHmoTAnSYAanpUnbuXtyJrp43lNZa8Dw";

// Owner-mode fallback folder path (used only when FOLDER_SHARE_URL is empty):
const FOLDER_PATH = "/Apps/SpendingTracker";

// File names inside the folder.
const HOT_FILE = "records-current.json";   // current-month bucket (hot)
const COLD_FILE = "records-archive.json";   // older records bucket (cold)
const LEGACY_FILE = "records.json";         // single-file layout (auto-migrated)
const CATS_FILE = "categories-custom.json"; // user-added categories (delta tree)

/* ------------------------ IndexedDB record cache -------------------------- *
 * Best-effort local cache of the (large) archive file keyed by its eTag, so a
 * session whose archive is unchanged skips the ~1MB download entirely. All
 * operations fail silently — the cache only accelerates, never affects data. */
const IDB_NAME = "spending-cache";
const IDB_STORE = "files";
let _idbPromise = null;
function idbOpen() {
  if (_idbPromise) return _idbPromise;
  _idbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) db.createObjectStore(IDB_STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch { resolve(null); }
  });
  return _idbPromise;
}
async function idbGet(key) {
  const db = await idbOpen();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    } catch { resolve(null); }
  });
}
async function idbSet(key, etag, records) {
  const db = await idbOpen();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).put({ etag, records }, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch { resolve(); }
  });
}

// Graph scopes. Files.ReadWrite.All is needed to read/write a file shared by
// another user (the shared-file mode); User.Read = your display name.
const SCOPES = ["User.Read", "Files.ReadWrite", "Files.ReadWrite.All"];

// "consumers" = personal Microsoft accounts only. If your app registration is
// multi-tenant + personal, "common" also works. Keep "consumers" for personal
// OneDrive to avoid work-account confusion.
const AUTHORITY = "https://login.microsoftonline.com/consumers";

const GRAPH = "https://graph.microsoft.com/v1.0";

/* --------------------------- INCOME CONFIG ------------------------------- */
// Separate OneDrive folder for the income tracker (both accounts have access).
const INCOME_FOLDER_SHARE_URL = "https://1drv.ms/f/c/7f804b34b24d36bb/IgDkv42DfbuDTJfM1C3hWX1FAXlv1jCiXLSpnrL-BqpZhQU";
const INCOME_RECORDS_FILE = "income-records.json";
const INCOME_CSV_FILE = "income-records.csv"; // Excel-friendly mirror of income-records.json
const INCOME_META_FILE = "income-meta.json"; // {cats:{custom,hidden}, payees:{custom,hidden}}

// Base (seed) income categories + payees, from the migrated data.
const INCOME_BASE_TITLES = [
  "工资收入", "年终奖(含13薪)", "项目奖金收入", "南昌外派补贴", "南京人才安居",
  "育儿补贴", "看病报销", "节日红包收入", "理财收益", "股票投资收入",
  "闲鱼卖出", "其他收入",
  "Ford AA Plan", "Ford储蓄计划", "Ford弹性福利", "Ford股票权益",
];
const INCOME_BASE_PAYEES = ["Nathan Zhu", "Celine Rao", "Cloud Zhu"];
// Adding an income of this title auto-deposits half of 实际收入 into Celine's
// piggy bank (celine-income.json). One-time on add only; see maybeAddCelineSubsidy.
const NANJING_SUBSIDY_TITLE = "南京人才安居";

/* --------------------------- STOCK CONFIG -------------------------------- */
// Stock files live in a dedicated folder. By default we reuse the income
// folder's share URL (files are separately named, so data stays independent).
// Replace with a dedicated folder's 1drv.ms share URL if you want them apart.
const STOCK_FOLDER_SHARE_URL = INCOME_FOLDER_SHARE_URL;
const STOCK_RECORDS_FILE = "stock-records.json";
const STOCK_META_FILE = "stock-meta.json"; // {codes:{custom,hidden}, accounts:{custom,hidden}, fees}
const STOCK_CSV_FILE = "stock-records.csv"; // human-readable mirror of stock-records.json, for viewing in Excel
const STOCK_SUBACCOUNTS_FILE = "stock-subaccounts.json"; // virtual sub-accounts + cash ledger (logical split only)

/* --------------------------- MEDICAL CONFIG ------------------------------ */
// Medical records live in their own dedicated shared folder (both accounts
// must have access). File sits at the folder root.
const MEDICAL_FOLDER_SHARE_URL = "https://1drv.ms/f/c/7f804b34b24d36bb/IgBiVoPS0SYBSbfbXr-vtMdnAUqsXIOMJFgfPigTUBFY4Ok";
const MEDICAL_RECORDS_FILE = "medical-records.json";

/* --------------------------- EXTRA MODULES CONFIG ------------------------ */
// A single shared folder holds the data files for all the extra modules
// (Celine 收入, 借还款, 理财, 储值卡, 车辆保养, 健康, 共享信息). One JSON per module.
const EXTRA_FOLDER_SHARE_URL = "https://1drv.ms/f/c/7f804b34b24d36bb/IgCbS1q24rUkSajMLkNxkDtLAcWbFicegxxe-3yOfzGATqc";
const CELINE_INCOME_FILE = "celine-income.json";
const BORROW_REPAY_FILE = "borrow-repay.json";
const INVEST_FILE = "invest.json";
const STORED_CARD_FILE = "stored-value-cards.json";
const VEHICLE_FILE = "vehicle-maintenance.json";
const HEALTH_WEIGHT_FILE = "health-weight.json";
const HEALTH_BP_FILE = "health-bp.json";
const HEALTH_PERIOD_FILE = "health-period.json";
const REMINDERS_FILE = "reminders.json";
const REMINDER_SETTINGS_FILE = "reminder-settings.json";
const FEISHU_MAIL_SETTINGS_FILE = "feishu-mail-settings.json";
const REMINDER_CATEGORIES_FILE = "reminder-categories.json";
const INFORMATION_LINKS_FILE = "information-links.json";

const MORE_GROUPS = [
  {
    title: "财务",
    items: [
      { mode: "stock", label: "股票", description: "交易明细、收益与持仓" },
      { mode: "invest", label: "理财", description: "产品、期限与到期收益" },
      { mode: "borrow", label: "借还款", description: "家庭借款与还款记录" },
      { mode: "cards", label: "储值卡", description: "余额、充值与消费" },
      { mode: "celine", label: "Celine 存钱罐", description: "收入与支出统计" },
    ],
  },
  {
    title: "生活",
    items: [
      { mode: "reminders", label: "生活提醒", description: "生日、证件与生活倒计时" },
      { mode: "health", label: "健康", description: "体重、血压与经期记录" },
      { mode: "medical", label: "看病", description: "就诊、费用与报销" },
      { mode: "vehicle", label: "车辆保养", description: "保养、维修与里程" },
      { mode: "travel", label: "旅行地图", description: "旅行足迹、记录与心愿单" },
      { mode: "podcast", label: "播客", description: "收听历史、记录单集与评价" },
    ],
  },
  {
    title: "工具",
    items: [
      { mode: "deepseek", label: "DeepSeek", description: "打开独立 DeepSeek 对话" },
    ],
  },
];
const MORE_MODE_NAMES = new Set(MORE_GROUPS.flatMap((group) => group.items.map((item) => item.mode)));

/* --------------------------- TRAVEL CONFIG ------------------------------- */
// Travel records live in the shared "OtherTracker" folder (the same one that
// holds Celine income, 借还款, 理财, 储值卡, 车辆保养, 健康). File: travel.json
const TRAVEL_FOLDER_SHARE_URL = EXTRA_FOLDER_SHARE_URL;
const TRAVEL_RECORDS_FILE = "travel.json";
// Tencent Map (GL JS API) key — a public client-side key, protected by the
// domain whitelist (a.cnmas.top) set in the Tencent LBS console (lbs.qq.com).
const TENCENT_MAP_KEY = "X4DBZ-ZKUCQ-UCE5T-4ARHR-2DF67-BZBKL";
const TENCENT_MAP_LIB_URL = "https://map.qq.com/api/gljs?v=1.exp&libraries=geometry,service&key=";

/* --------------------------- PODCAST CONFIG ------------------------------ */
// Podcast history lives in its own OneDrive folder: /Apps/PodcastTracker.
// Paste the folder's 1drv.ms "Can edit" share link here so both accounts can
// read it. Leave "" to use the signed-in owner's own /Apps/PodcastTracker.
const PODCAST_FOLDER_SHARE_URL = "https://1drv.ms/f/c/7f804b34b24d36bb/IgAJ-dsthXBsT5hnIGnbNL-CAcBnA74C_DXvRDqm14gQ7wI?e=YMq36B";
const PODCAST_FOLDER_PATH = "/Apps/PodcastTracker";
const PODCAST_HISTORY_FILE = "podcast-history.json";

/* --------------------------- BLOG CONFIG -------------------------------- */
// The blog/life-journal lives in its OWN dedicated OneDrive shared folder.
// Structure inside it:  blog-index.json  +  posts/<id>.md  +  images/<file>
const BLOG_FOLDER_SHARE_URL = "https://1drv.ms/f/c/7f804b34b24d36bb/IgD_C9X6ML7pSIzB8ZAu2f_4ARA-fo_-qD1BfUXva3Tcegg";
const BLOG_INDEX_FILE = "blog-index.json";
const BLOG_TAGS_FILE = "blog-tags.json";
const SUMMARY_SETTINGS_FILE = "summary-settings.json";
const SUMMARY_MODEL_DEFAULT = "deepseek-v4-flash";
// 贴吧 (forum) lives in the SAME OneDrive folder as the blog (family members
// already have edit access). Structure: forum-index.json + forum/<id>.json
const FORUM_INDEX_FILE = "forum-index.json";

/* --------------------------- AI 对话 (chat) CONFIG ---------------------- */
// DeepSeek is reached through our own Cloudflare Worker (keeps the API key
// secret + restricts use to the allowed Microsoft accounts). Set this to the
// Worker's custom domain.
const CHAT_API_URL = "https://api.cnmas.top";
// Conversations are stored in their OWN dedicated OneDrive shared folder.
// Structure inside it:  chat-index.json  +  chats/<id>.json
// PASTE the 1drv.ms share link of that folder here (create a folder named e.g.
// "Chats" in OneDrive, share it, and drop the link below):
const CHAT_FOLDER_SHARE_URL = "https://1drv.ms/f/c/7f804b34b24d36bb/IgB5autcGzJOSKCznhJ1X0n3AVgMO_Xx2FjWRhpgk4vP1ag";
const CHAT_INDEX_FILE = "chat-index.json";
// User-defined custom model names are synced across devices in this file
// (stored in the same Chats folder). Shape: { "custom": ["Qwen-xxx", ...] }.
const CHAT_MODELS_FILE = "chat-models.json";
const DEEPSEEK_INDEX_FILE = "deepseek-chat-index.json";
const DEEPSEEK_SESSION_PREFIX = "deepseek-chat-";
// Model choices shown in the dropdown. Default is the first.
// A "Qwen-" prefix marks an Aliyun Bailian (DashScope) model; the front-end
// strips the prefix to get the real model name and tells the Worker to route to
// Bailian (see chatSend). Non-prefixed entries go to DeepSeek official.
const CHAT_MODELS = [
  "deepseek-v4-flash",
  "deepseek-v4-pro",
  "Qwen-deepseek-v4-flash-0731",
  "Qwen-deepseek-v4-pro",
];

// Default fee rates (editable in the stock Settings tab, stored in stock-meta.json).
// Rates are plain decimals (0.0001 = 万一); commMin is a flat 元 floor.
const STK_FEE_DEFAULTS = {
  a: { comm: 0.0001, commMin: 5, stamp: 0.0005,   transfer: 0.00001 }, // A股(非H)
  h: { comm: 0.0002, commMin: 5, stamp: 0.001127, transfer: 0 },       // H股(H开头)
};

// Base (seed) stock codes + accounts, from the migrated data.
const STOCK_BASE_CODES = [
  "000999华润三九", "600132重庆啤酒", "600690海尔智家", "600845宝信软件",
  "600885宏发股份", "603259药明康德", "603369今世缘", "603899晨光文具",
  "H01548金斯瑞", "东方电气600875", "隆基绿能601012",
];
const STOCK_BASE_ACCOUNTS = ["15--7583教", "88--5302"];

/* --------------------------- MSAL setup ---------------------------------- */
const msalConfig = {
  auth: {
    clientId: CLIENT_ID,
    authority: AUTHORITY,
    redirectUri: window.location.origin,
  },
  cache: {
    cacheLocation: "localStorage",
    storeAuthStateInCookie: false,
  },
};

// Created during boot() after we confirm the MSAL library loaded (see boot()).
let msalApp = null;
let account = null;

/* --------------------------- App state ----------------------------------- */
let records = [];          // combined view (archive + current), for rendering
let currentRecords = [];   // hot bucket: records in the current month
let archiveRecords = [];   // cold bucket: older records
let etagHot = null;        // eTag of the hot file (optimistic concurrency)
let etagCold = null;       // eTag of the cold file
let customCats = {};       // user-added categories (delta over base CATEGORIES)
let hiddenCats = { l1: [], l2: {}, l3: {} }; // hidden categories per level
let etagCats = null;       // eTag of categories-custom.json
// Legacy field {createdDate, validityDays, modified} kept as-is when rewriting
// categories-custom.json so older data is never dropped; no UI uses it.
let legacySecretExpiry = null;
// Blog form setup runs during boot, before the blog module's lazy-load block.
let blogTagCandidates = [];
let blogSelectedTags = new Set();
let blogTagsEtag = null;
let dirty = false;         // unsaved changes flag
let formTouched = false;   // user edited the add/edit form since the last reset
let spendingLoaded = false; // spending data fetched once per session (lazy + cached)
let archiveLoaded = false;  // cold (archive) file fetched? Deferred until 显示全部 etc.

/* --------------------------- DOM refs ------------------------------------ */
const $ = (id) => document.getElementById(id);
const els = {
  startupView: $("startupView"),
  startupMessage: $("startupMessage"),
  startupRetryBtn: $("startupRetryBtn"),
  loginView: $("loginView"),
  appView: $("appView"),
  loginBtn: $("loginBtn"),
  loginBtn2: $("loginBtn2"),
  logoutBtn: $("logoutBtn"),
  commentReminderWrap: $("commentReminderWrap"), commentReminderBtn: $("commentReminderBtn"), commentReminderCount: $("commentReminderCount"), commentReminderPanel: $("commentReminderPanel"),
  userName: $("userName"),
  form: $("recordForm"),
  editId: $("editId"),
  iCat: $("iCat"),
  iiCat: $("iiCat"),
  iiiCat: $("iiiCat"),
  addICat: $("addICat"),
  addIICat: $("addIICat"),
  addIIICat: $("addIIICat"),
  hideICat: $("hideICat"),
  hideIICat: $("hideIICat"),
  hideIIICat: $("hideIIICat"),
  catManager: $("catManager"),
  tabSettingsBtn: $("tabSettingsBtn"),
  tabSettings: $("tabSettings"),
  hiddenList: $("hiddenList"),
  feishuIgnoreInput: $("feishuIgnoreInput"),
  feishuIgnoreAddBtn: $("feishuIgnoreAddBtn"),
  feishuIgnoreList: $("feishuIgnoreList"),
  feishuIgnoreStatus: $("feishuIgnoreStatus"),
  amount: $("amount"),
  date: $("date"),
  note: $("note"),
   addBtn: $("addBtn"),
   medCatHint: $("medCatHint"),
   cancelEditBtn: $("cancelEditBtn"),
  deleteEditBtn: $("deleteEditBtn"),
  formTitle: $("formTitle"),
  tabAddBtn: $("tabAddBtn"),
  tabListBtn: $("tabListBtn"),
  tabChartBtn: $("tabChartBtn"),
  tabAdd: $("tabAdd"),
  tabList: $("tabList"),
  tabChart: $("tabChart"),
  chartYearTitle: $("chartYearTitle"),
  chartTotal: $("chartTotal"),
  chartYear: $("chartYear"),
  chartEmpty: $("chartEmpty"),
  pieTitle: $("pieTitle"),
  barChart: $("barChart"),
  pieChart: $("pieChart"),
  pieLegend: $("pieLegend"),
  chartDrillDetails: $("chartDrillDetails"),
  statusMsg: $("statusMsg"),
  savebar: $("savebar"),
  bootStatus: $("bootStatus"),
  recordsBody: $("recordsBody"),
  recordCount: $("recordCount"),
  emptyHint: $("emptyHint"),
  spendingFilterToggle: $("spendingFilterToggle"),
  spendingFilterPanel: $("spendingFilterPanel"),
  filterDate: $("filterDate"),
  searchInput: $("searchInput"),
  catFilterL1: $("catFilterL1"),
  catFilterL2: $("catFilterL2"),
  catFilterL3: $("catFilterL3"),
  clearFilterBtn: $("clearFilterBtn"),
  showAllBtn: $("showAllBtn"),
  // --- mode switch ---
  modeSpendingBtn: $("modeSpendingBtn"),
  modeIncomeBtn: $("modeIncomeBtn"),
  modeStocksBtn: $("modeStocksBtn"),
  spendingApp: $("spendingApp"),
  incomeApp: $("incomeApp"),
  // --- income tabs ---
  incTabAddBtn: $("incTabAddBtn"),
  incTabListBtn: $("incTabListBtn"),
  incTabChartBtn: $("incTabChartBtn"),
  incTabSettingsBtn: $("incTabSettingsBtn"),
  incTabAdd: $("incTabAdd"),
  incTabList: $("incTabList"),
  incTabChart: $("incTabChart"),
  incTabSettings: $("incTabSettings"),
  // --- income form ---
  incForm: $("incForm"),
  incEditId: $("incEditId"),
  incTitle: $("incTitle"),
  incPayee: $("incPayee"),
  incAddTitle: $("incAddTitle"),
  incHideTitle: $("incHideTitle"),
  incAddPayee: $("incAddPayee"),
  incHidePayee: $("incHidePayee"),
  incDate: $("incDate"),
  incBase: $("incBase"),
  incOvertime: $("incOvertime"),
  incBonus: $("incBonus"),
  incOther: $("incOther"),
  incSocial: $("incSocial"),
  incFund: $("incFund"),
  incTax: $("incTax"),
  incGross: $("incGross"),
  incNet: $("incNet"),
  incNote: $("incNote"),
  incAddBtn: $("incAddBtn"),
  incCancelBtn: $("incCancelBtn"),
  incFormTitle: $("incFormTitle"),
  // --- income list ---
  incBody: $("incBody"),
  incRecordCount: $("incRecordCount"),
  incEmptyHint: $("incEmptyHint"),
  incFilterDate: $("incFilterDate"),
  incFilterYear: $("incFilterYear"),
  incFilterCat: $("incFilterCat"),
  incFilterPayee: $("incFilterPayee"),
  incClearFilterBtn: $("incClearFilterBtn"),
  incShowAllBtn: $("incShowAllBtn"),
  incFilterToggle: $("incFilterToggle"),
  incFilterPanel: $("incFilterPanel"),
  // --- income charts ---
  incChartTitle: $("incChartTitle"),
  incChartTotal: $("incChartTotal"),
  incChartGrossTotal: $("incChartGrossTotal"),
  incChartHousingFund: $("incChartHousingFund"),
  incChartSocialSecurity: $("incChartSocialSecurity"),
  incChartIncomeTax: $("incChartIncomeTax"),
  incChartYear: $("incChartYear"),
  incWaterfall: $("incWaterfall"),
  incMonthBars: $("incMonthBars"),
  incCatLegend: $("incCatLegend"),
  incMonthDetails: $("incMonthDetails"),
  incMonthHint: $("incMonthHint"),
  incGroupPie: $("incGroupPie"),
  incGroupLegend: $("incGroupLegend"),
  incGroupNegNote: $("incGroupNegNote"),
  incGroupDetails: $("incGroupDetails"),
  incChartEmpty: $("incChartEmpty"),
  // --- income settings ---
  incHiddenCats: $("incHiddenCats"),
  incHiddenPayees: $("incHiddenPayees"),
  // --- stock mode ---
  modeBlogBtn: $("modeBlogBtn"),
  modeInfoBtn: $("modeInfoBtn"),
  infoApp: $("infoApp"),
  infoAddBtn: $("infoAddBtn"),
  infoHeaderActions: $("infoHeaderActions"),
  infoManageBtn: $("infoManageBtn"),
  infoManageHint: $("infoManageHint"),
  infoSearch: $("infoSearch"),
  infoCount: $("infoCount"),
  infoList: $("infoList"),
  infoEmpty: $("infoEmpty"),
  infoEditModal: $("infoEditModal"),
  infoEditCard: $("infoEditCard"),
  infoForm: $("infoForm"),
  infoEditId: $("infoEditId"),
  infoName: $("infoName"),
  infoUrl: $("infoUrl"),
  infoFolderPath: $("infoFolderPath"),
  infoResolveStatus: $("infoResolveStatus"),
  infoOrder: $("infoOrder"),
  infoFormTitle: $("infoFormTitle"),
  infoSaveBtn: $("infoSaveBtn"),
  infoCancelBtn: $("infoCancelBtn"),
  infoDeleteBtn: $("infoDeleteBtn"),
  podcastApp: $("podcastApp"),
  podcastTabListBtn: $("podcastTabListBtn"),
  podcastTabAddBtn: $("podcastTabAddBtn"),
  podcastTabSettingsBtn: $("podcastTabSettingsBtn"),
  podcastTabList: $("podcastTabList"),
  podcastTabAdd: $("podcastTabAdd"),
  podcastTabSettings: $("podcastTabSettings"),
  podcastSearch: $("podcastSearch"),
  podcastShowFilter: $("podcastShowFilter"),
  podcastYearFilter: $("podcastYearFilter"),
  podcastClearFilterBtn: $("podcastClearFilterBtn"),
  podcastRefreshBtn: $("podcastRefreshBtn"),
  podcastCount: $("podcastCount"),
  podcastList: $("podcastList"),
  podcastEmpty: $("podcastEmpty"),
  podcastForm: $("podcastForm"),
  podcastUrlInput: $("podcastUrlInput"),
  podcastSubmitBtn: $("podcastSubmitBtn"),
  podcastCancelBtn: $("podcastCancelBtn"),
  podcastSubmitHint: $("podcastSubmitHint"),
  stockApp: $("stockApp"),
  // --- 股票基本面 (StockBatchTracker) mode ---
  stocksApp: $("stocksApp"),
  sbtSelect: $("sbtSelect"),
  sbtReloadBtn: $("sbtReloadBtn"),
  sbtResetSortBtn: $("sbtResetSortBtn"),
  sbtTabDetailBtn: $("sbtTabDetailBtn"),
  sbtTabChipBtn: $("sbtTabChipBtn"),
  sbtTabSettingsBtn: $("sbtTabSettingsBtn"),
  sbtTabDetail: $("sbtTabDetail"),
  sbtTabChip: $("sbtTabChip"),
  sbtTabSettings: $("sbtTabSettings"),
  sbtChipCard: $("sbtChipCard"),
  sbtChipHidden: $("sbtChipHidden"),
  sbtChipTitle: $("sbtChipTitle"),
  sbtChipActions: $("sbtChipActions"), sbtChipUpdateBtn: $("sbtChipUpdateBtn"),
  sbtChipForceBtn: $("sbtChipForceBtn"), sbtChipDeleteBtn: $("sbtChipDeleteBtn"),
  sbtChipMeta: $("sbtChipMeta"),
  sbtChipMetrics: $("sbtChipMetrics"),
  sbtChipSvg: $("sbtChipSvg"),
  sbtChipEmpty: $("sbtChipEmpty"),
  sbtChipRankTable: $("sbtChipRankTable"),
  sbtChipRankBody: $("sbtChipRankBody"),
  sbtChipRankMeta: $("sbtChipRankMeta"),
  sbtChipRankEmpty: $("sbtChipRankEmpty"),
  sbtChipRankPriceTh: $("sbtChipRankPriceTh"),
  sbtAddBtn: $("sbtAddBtn"),
  sbtCodeList: $("sbtCodeList"),
  sbtRecordCount: $("sbtRecordCount"),
  sbtDetailCard: $("sbtDetailCard"),
  sbtDetailTitle: $("sbtDetailTitle"),
  sbtDetailMailBtn: $("sbtDetailMailBtn"),
  sbtChecks: $("sbtChecks"),
  sbtGenerated: $("sbtGenerated"),
  sbtLast7: $("sbtLast7"),
  sbtCombinedTable: $("sbtCombinedTable"),
  sbtDividendTable: $("sbtDividendTable"),
  sbtValuationCard: $("sbtValuationCard"), sbtValuationMeta: $("sbtValuationMeta"),
  sbtValuationMessage: $("sbtValuationMessage"), sbtValuationSummary: $("sbtValuationSummary"),
  sbtValuationDetails: $("sbtValuationDetails"), sbtValuationAudit: $("sbtValuationAudit"),
  sbtValSensitivity: $("sbtValSensitivity"), sbtValReceivables: $("sbtValReceivables"),
  sbtValInventory: $("sbtValInventory"), sbtValFixed: $("sbtValFixed"),
  sbtValOther: $("sbtValOther"), sbtValCapRate: $("sbtValCapRate"),
  sbtValTax: $("sbtValTax"), sbtValSaveBtn: $("sbtValSaveBtn"), sbtValResetBtn: $("sbtValResetBtn"),
  sbtOpportunityCard: $("sbtOpportunityCard"), sbtOpportunityUpdated: $("sbtOpportunityUpdated"),
  sbtOpportunitySelect: $("sbtOpportunitySelect"), sbtOpportunityTarget: $("sbtOpportunityTarget"),
  sbtOpportunityCurrency: $("sbtOpportunityCurrency"), sbtOpportunityReason: $("sbtOpportunityReason"),
  sbtOpportunitySaveBtn: $("sbtOpportunitySaveBtn"),
  // --- 聊天 (chat) mode ---
  modeChatBtn: $("modeChatBtn"),
  aiApp: $("aiApp"),
  deepSeekApp: $("deepSeekApp"),
  deepSeekFrame: $("deepSeekFrame"),
  aiConvList: $("aiConvList"),
  aiConvSearch: $("aiConvSearch"),
  aiConvMenu: $("aiConvMenu"),
  aiNewChatBtn: $("aiNewChatBtn"),
  aiMessages: $("aiMessages"),
  aiStreamStatus: $("aiStreamStatus"),
  aiInput: $("aiInput"),
  aiSendBtn: $("aiSendBtn"),
  aiModel: $("aiModel"),
  aiThinking: $("aiThinking"),
  aiTitle: $("aiTitle"),
  aiSidebar: $("aiSidebar"),
  aiToggleSidebar: $("aiToggleSidebar"),
  aiBackdrop: $("aiBackdrop"),
  // --- stock tabs ---
  stkTabAddBtn: $("stkTabAddBtn"),
  stkTabListBtn: $("stkTabListBtn"),
  stkTabChartBtn: $("stkTabChartBtn"),
  stkTabHoldingsBtn: $("stkTabHoldingsBtn"),
  stkTabSettingsBtn: $("stkTabSettingsBtn"),
  stkTabAdd: $("stkTabAdd"),
  stkTabList: $("stkTabList"),
  stkTabChart: $("stkTabChart"),
  stkTabHoldings: $("stkTabHoldings"),
  stkTabSettings: $("stkTabSettings"),
  stkHoldingsTotal: $("stkHoldingsTotal"),
  stkHoldingsTotalLabel: $("stkHoldingsTotalLabel"),
  stkHoldingsPies: $("stkHoldingsPies"),
  stkHoldingsBody: $("stkHoldingsBody"),
  stkHoldingsEmpty: $("stkHoldingsEmpty"),
  stkSubField: $("stkSubField"),
  stkSubAccount: $("stkSubAccount"),
  stkSubAccountsSection: $("stkSubAccountsSection"),
  stkSubAccountsList: $("stkSubAccountsList"),
  stkSubAddBtn: $("stkSubAddBtn"),
  stkSubAccountsEmpty: $("stkSubAccountsEmpty"),
  stkSubForm: $("stkSubForm"),
  stkSubFormId: $("stkSubFormId"),
  stkSubFormName: $("stkSubFormName"),
  stkSubFormParent: $("stkSubFormParent"),
  stkSubFormNote: $("stkSubFormNote"),
  stkSubFormSave: $("stkSubFormSave"),
  stkSubFormCancel: $("stkSubFormCancel"),
  // --- stock form ---
  stkForm: $("stkForm"),
  stkEditId: $("stkEditId"),
  stkCode: $("stkCode"),
  stkAccount: $("stkAccount"),
  stkAddCode: $("stkAddCode"),
  stkHideCode: $("stkHideCode"),
  stkAddAccount: $("stkAddAccount"),
  stkHideAccount: $("stkHideAccount"),
  stkPrice: $("stkPrice"),
  stkShares: $("stkShares"),
  stkFx: $("stkFx"),
  stkFxField: $("stkFxField"),
  stkDate: $("stkDate"),
  stkAmount: $("stkAmount"),
  stkCommission: $("stkCommission"),
  stkStamp: $("stkStamp"),
  stkTransfer: $("stkTransfer"),
  stkTotal: $("stkTotal"),
  stkDerivedTitle: $("stkDerivedTitle"),
  stkDerivedNote: $("stkDerivedNote"),
  stkAddBtn: $("stkAddBtn"),
  stkCancelBtn: $("stkCancelBtn"),
  stkFormTitle: $("stkFormTitle"),
  // --- stock list ---
  stkBody: $("stkBody"),
  stkRecordCount: $("stkRecordCount"),
  stkFilterToggle: $("stkFilterToggle"),
  stkFilterPanel: $("stkFilterPanel"),
  stkEmptyHint: $("stkEmptyHint"),
  stkFilterDate: $("stkFilterDate"),
  stkSearchInput: $("stkSearchInput"),
  stkFilterCode: $("stkFilterCode"),
  stkFilterAccount: $("stkFilterAccount"),
  stkClearFilterBtn: $("stkClearFilterBtn"),
  stkShowAllBtn: $("stkShowAllBtn"),
  // --- stock charts ---
  stkChartTotal: $("stkChartTotal"),
  stkChartTotalLabel: $("stkChartTotalLabel"),
  stkChartYear: $("stkChartYear"),
  stkPnlDetails: $("stkPnlDetails"),
  stkPnlDetailsTitle: $("stkPnlDetailsTitle"),
  stkPnlDetailsSummary: $("stkPnlDetailsSummary"),
  stkPnlDetailsBody: $("stkPnlDetailsBody"),
  stkPnlDetailsClose: $("stkPnlDetailsClose"),
  stkAcctBreakdown: $("stkAcctBreakdown"),
  stkPnlBars: $("stkPnlBars"),
  stkPnlLegend: $("stkPnlLegend"),
  stkFeeBars: $("stkFeeBars"),
  stkChartEmpty: $("stkChartEmpty"),
  // --- stock settings ---
  stkHiddenCodes: $("stkHiddenCodes"),
  stkHiddenAccounts: $("stkHiddenAccounts"),
  // --- stock fee settings ---
  feeAComm: $("feeAComm"),
  feeACommMin: $("feeACommMin"),
  feeAStamp: $("feeAStamp"),
  feeATransfer: $("feeATransfer"),
  feeHComm: $("feeHComm"),
  feeHCommMin: $("feeHCommMin"),
  feeHStamp: $("feeHStamp"),
  feeHTransfer: $("feeHTransfer"),
  feeSaveBtn: $("feeSaveBtn"),
  feeResetBtn: $("feeResetBtn"),
  // --- medical mode ---
  medicalApp: $("medicalApp"),
  // --- medical tabs ---
  medTabAddBtn: $("medTabAddBtn"),
  medTabListBtn: $("medTabListBtn"),
  medTabChartBtn: $("medTabChartBtn"),
  medTabAdd: $("medTabAdd"),
  medTabList: $("medTabList"),
  medTabChart: $("medTabChart"),
  // --- medical form ---
   medForm: $("medForm"),
   medEditId: $("medEditId"),
   medPerson: $("medPerson"),
   medPersonCustom: $("medPersonCustom"),
   medTitle: $("medTitle"),
  medTitleList: $("medTitleList"),
  medDate: $("medDate"),
  medPersonal: $("medPersonal"),
  medInsurance: $("medInsurance"),
  medTotal: $("medTotal"),
  medNote: $("medNote"),
  medAddBtn: $("medAddBtn"),
  medCancelBtn: $("medCancelBtn"),
  medFormTitle: $("medFormTitle"),
  // --- medical list ---
  medBody: $("medBody"),
  medRecordCount: $("medRecordCount"),
  medEmptyHint: $("medEmptyHint"),
  medFilterDate: $("medFilterDate"),
  medSearchInput: $("medSearchInput"),
  medClearFilterBtn: $("medClearFilterBtn"),
  medShowAllBtn: $("medShowAllBtn"),
  // --- medical charts ---
  medChartTitle: $("medChartTitle"),
  medChartTotal: $("medChartTotal"),
  medChartYear: $("medChartYear"),
  medWaterfall: $("medWaterfall"),
   medMonthBars: $("medMonthBars"),
   medCatLegend: $("medCatLegend"),
   medPersonBars: $("medPersonBars"),
   medPersonLegend: $("medPersonLegend"),
   medChartEmpty: $("medChartEmpty"),
  // --- more hub + celine mode ---
  modeMoreWrap: $("modeMoreWrap"),
  modeMoreBtn: $("modeMoreBtn"),
  moreApp: $("moreApp"),
  moreGroups: $("moreGroups"),
  celineApp: $("celineApp"),
  // --- celine tabs ---
  celTabAddBtn: $("celTabAddBtn"),
  celTabListBtn: $("celTabListBtn"),
  celTabChartBtn: $("celTabChartBtn"),
  celTabAdd: $("celTabAdd"),
  celTabList: $("celTabList"),
  celTabChart: $("celTabChart"),
  // --- celine form ---
  celForm: $("celForm"),
  celEditId: $("celEditId"),
  celDate: $("celDate"),
  celType: $("celType"),
  celAmount: $("celAmount"),
  celNote: $("celNote"),
  celAddBtn: $("celAddBtn"),
  celCancelBtn: $("celCancelBtn"),
  celFormTitle: $("celFormTitle"),
  // --- celine list ---
  celBody: $("celBody"),
  celRecordCount: $("celRecordCount"),
  celEmptyHint: $("celEmptyHint"),
  celFilterDate: $("celFilterDate"),
  celSearchInput: $("celSearchInput"),
  celClearFilterBtn: $("celClearFilterBtn"),
  celShowAllBtn: $("celShowAllBtn"),
  // --- celine charts ---
  celChartTitle: $("celChartTitle"),
  celChartTotal: $("celChartTotal"),
  celChartYear: $("celChartYear"),
  celWaterfall: $("celWaterfall"),
  celMonthBars: $("celMonthBars"),
  celCatLegend: $("celCatLegend"),
  celChartEmpty: $("celChartEmpty"),
  // --- borrow-repay mode ---
  borrowApp: $("borrowApp"),
  brwTabAddBtn: $("brwTabAddBtn"),
  brwTabListBtn: $("brwTabListBtn"),
  brwTabChartBtn: $("brwTabChartBtn"),
  brwTabAdd: $("brwTabAdd"),
  brwTabList: $("brwTabList"),
  brwTabChart: $("brwTabChart"),
  brwForm: $("brwForm"),
  brwEditId: $("brwEditId"),
  brwPerson: $("brwPerson"),
  brwPersonCustom: $("brwPersonCustom"),
  brwRemovePersonBtn: $("brwRemovePersonBtn"),
  brwDate: $("brwDate"),
  brwType: $("brwType"),
  brwAmount: $("brwAmount"),
  brwNote: $("brwNote"),
  brwAddBtn: $("brwAddBtn"),
  brwCancelBtn: $("brwCancelBtn"),
  brwFormTitle: $("brwFormTitle"),
  brwBody: $("brwBody"),
  brwRecordCount: $("brwRecordCount"),
  brwEmptyHint: $("brwEmptyHint"),
  brwFilterDate: $("brwFilterDate"),
  brwSearchInput: $("brwSearchInput"),
  brwClearFilterBtn: $("brwClearFilterBtn"),
  brwShowAllBtn: $("brwShowAllBtn"),
  brwChartTitle: $("brwChartTitle"),
  brwChartTotal: $("brwChartTotal"),
  brwPersonBars: $("brwPersonBars"),
  brwPersonLegend: $("brwPersonLegend"),
  brwChartEmpty: $("brwChartEmpty"),
  // --- invest mode ---
  investApp: $("investApp"),
  invTabAddBtn: $("invTabAddBtn"),
  invTabListBtn: $("invTabListBtn"),
  invTabChartBtn: $("invTabChartBtn"),
  invTabAdd: $("invTabAdd"),
  invTabList: $("invTabList"),
  invTabChart: $("invTabChart"),
  invForm: $("invForm"),
  invEditId: $("invEditId"),
  invName: $("invName"),
  invNameList: $("invNameList"),
  invDate: $("invDate"),
  invAmount: $("invAmount"),
  invRate: $("invRate"),
  invTerm: $("invTerm"),
  invEarn: $("invEarn"),
  invNote: $("invNote"),
  invAddBtn: $("invAddBtn"),
  invCancelBtn: $("invCancelBtn"),
  invFormTitle: $("invFormTitle"),
  invBody: $("invBody"),
  invRecordCount: $("invRecordCount"),
  invEmptyHint: $("invEmptyHint"),
  invFilterDate: $("invFilterDate"),
  invSearchInput: $("invSearchInput"),
  invClearFilterBtn: $("invClearFilterBtn"),
  invShowAllBtn: $("invShowAllBtn"),
  invChartTitle: $("invChartTitle"),
  invChartTotal: $("invChartTotal"),
  invChartYear: $("invChartYear"),
  invWaterfall: $("invWaterfall"),
  invMonthBars: $("invMonthBars"),
  invChartEmpty: $("invChartEmpty"),
  // --- reminders mode ---
  remindersApp: $("remindersApp"),
  remTabListBtn: $("remTabListBtn"),
  remTabAddBtn: $("remTabAddBtn"),
  remTabSettingsBtn: $("remTabSettingsBtn"),
  remTabList: $("remTabList"),
  remTabAdd: $("remTabAdd"),
  remTabSettings: $("remTabSettings"),
  remForm: $("remForm"),
  remEditId: $("remEditId"),
  remFormTitle: $("remFormTitle"),
  remAddBtn: $("remAddBtn"),
  remCancelBtn: $("remCancelBtn"),
  remDeleteBtn: $("remDeleteBtn"),
  remTitle: $("remTitle"),
  remCategory: $("remCategory"),
  remAddCategoryBtn: $("remAddCategoryBtn"),
  remHideCategoryBtn: $("remHideCategoryBtn"),
  remCategoryHiddenList: $("remCategoryHiddenList"),
  remCalendar: $("remCalendar"),
  remDate: $("remDate"),
  remSolarFields: $("remSolarFields"),
  remLunarFields: $("remLunarFields"),
  remLunarMonth: $("remLunarMonth"),
  remLunarDay: $("remLunarDay"),
  remLunarLeap: $("remLunarLeap"),
  remRepeat: $("remRepeat"),
  remRepeatN: $("remRepeatN"),
  remRepeatNWrap: $("remRepeatNWrap"),
  remAdvance30: $("remAdvance30"),
  remAdvance7: $("remAdvance7"),
  remAdvance3: $("remAdvance3"),
  remAdvance1: $("remAdvance1"),
  remAdvance0: $("remAdvance0"),
  remExpireDate: $("remExpireDate"),
  remExpireEnable: $("remExpireEnable"),
  remEmail: $("remEmail"),
  remEmailRemember: $("remEmailRemember"),
  remEmailOptions: $("remEmailOptions"),
  remEmailSuggest: $("remEmailSuggest"),
  remWecom: $("remWecom"),
  remNote: $("remNote"),
  remDone: $("remDone"),
  remDoneWrap: $("remDoneWrap"),
  remNextPreview: $("remNextPreview"),
  remBody: $("remBody"),
  remRecordCount: $("remRecordCount"),
  remEmptyHint: $("remEmptyHint"),
  remImportantDates: $("remImportantDates"),
  remSearchInput: $("remSearchInput"),
  remShowDone: $("remShowDone"),
  // --- stored-value cards mode ---
  cardsApp: $("cardsApp"),
  svcTabAddBtn: $("svcTabAddBtn"),
  svcTabListBtn: $("svcTabListBtn"),
  svcTabChartBtn: $("svcTabChartBtn"),
  svcTabAdd: $("svcTabAdd"),
  svcTabList: $("svcTabList"),
  svcTabChart: $("svcTabChart"),
  svcForm: $("svcForm"),
  svcEditId: $("svcEditId"),
  svcCard: $("svcCard"),
  svcCardCustom: $("svcCardCustom"),
  svcDate: $("svcDate"),
  svcType: $("svcType"),
  svcAmount: $("svcAmount"),
  svcAccount: $("svcAccount"),
  svcExpiry: $("svcExpiry"),
  svcNote: $("svcNote"),
  svcAddBtn: $("svcAddBtn"),
  svcCancelBtn: $("svcCancelBtn"),
  svcFormTitle: $("svcFormTitle"),
  svcBody: $("svcBody"),
  svcRecordCount: $("svcRecordCount"),
  svcEmptyHint: $("svcEmptyHint"),
  svcFilterDate: $("svcFilterDate"),
  svcSearchInput: $("svcSearchInput"),
  svcClearFilterBtn: $("svcClearFilterBtn"),
  svcShowAllBtn: $("svcShowAllBtn"),
  svcChartTotal: $("svcChartTotal"),
  svcSummaryBody: $("svcSummaryBody"),
  svcChartEmpty: $("svcChartEmpty"),

  // 车辆保养 (veh*)
  vehicleApp: $("vehicleApp"),
  vehTabAddBtn: $("vehTabAddBtn"),
  vehTabListBtn: $("vehTabListBtn"),
  vehTabChartBtn: $("vehTabChartBtn"),
  vehTabAdd: $("vehTabAdd"),
  vehTabList: $("vehTabList"),
  vehTabChart: $("vehTabChart"),
  vehForm: $("vehForm"),
  vehEditId: $("vehEditId"),
  vehVehicle: $("vehVehicle"),
  vehVehicleCustom: $("vehVehicleCustom"),
  vehCategory: $("vehCategory"),
  vehCategoryCustom: $("vehCategoryCustom"),
  vehDate: $("vehDate"),
  vehCost: $("vehCost"),
  vehOdometer: $("vehOdometer"),
  vehNote: $("vehNote"),
  vehAddBtn: $("vehAddBtn"),
  vehCancelBtn: $("vehCancelBtn"),
  vehFormTitle: $("vehFormTitle"),
  vehBody: $("vehBody"),
  vehRecordCount: $("vehRecordCount"),
  vehEmptyHint: $("vehEmptyHint"),
  vehFilterDate: $("vehFilterDate"),
  vehSearchInput: $("vehSearchInput"),
  vehClearFilterBtn: $("vehClearFilterBtn"),
  vehShowAllBtn: $("vehShowAllBtn"),
  vehChartTitle: $("vehChartTitle"),
  vehChartTotal: $("vehChartTotal"),
  vehChartYear: $("vehChartYear"),
  vehWaterfall: $("vehWaterfall"),
  vehMonthBars: $("vehMonthBars"),
  vehChartEmpty: $("vehChartEmpty"),

  // 健康 (hea / hw 体重 / hb 血压 / hp 经期)
  healthApp: $("healthApp"),
  heaSubWeightBtn: $("heaSubWeightBtn"),
  heaSubBpBtn: $("heaSubBpBtn"),
  heaSubPeriodBtn: $("heaSubPeriodBtn"),
  hwSub: $("hwSub"),
  hbSub: $("hbSub"),
  hpSub: $("hpSub"),
  // 体重 hw*
  hwTabAddBtn: $("hwTabAddBtn"),
  hwTabListBtn: $("hwTabListBtn"),
  hwTabChartBtn: $("hwTabChartBtn"),
  hwTabAdd: $("hwTabAdd"),
  hwTabList: $("hwTabList"),
  hwTabChart: $("hwTabChart"),
  hwForm: $("hwForm"),
  hwEditId: $("hwEditId"),
  hwPerson: $("hwPerson"),
  hwPersonCustom: $("hwPersonCustom"),
  hwDate: $("hwDate"),
  hwWeight: $("hwWeight"),
  hwHeight: $("hwHeight"),
  hwNote: $("hwNote"),
  hwBmiHint: $("hwBmiHint"),
  hwAddBtn: $("hwAddBtn"),
  hwCancelBtn: $("hwCancelBtn"),
  hwFormTitle: $("hwFormTitle"),
  hwBody: $("hwBody"),
  hwRecordCount: $("hwRecordCount"),
  hwEmptyHint: $("hwEmptyHint"),
  hwFilterDate: $("hwFilterDate"),
  hwSearchInput: $("hwSearchInput"),
  hwClearFilterBtn: $("hwClearFilterBtn"),
  hwShowAllBtn: $("hwShowAllBtn"),
  hwChartPerson: $("hwChartPerson"),
  hwChartSvg: $("hwChartSvg"),
  hwChartLegend: $("hwChartLegend"),
  hwChartEmpty: $("hwChartEmpty"),
  hwTabCurveBtn: $("hwTabCurveBtn"),
  hwTabCurve: $("hwTabCurve"),
  hwcAwSvg: $("hwcAwSvg"),
  hwcAwLegend: $("hwcAwLegend"),
  hwcAwEmpty: $("hwcAwEmpty"),
  hwcAhSvg: $("hwcAhSvg"),
  hwcAhLegend: $("hwcAhLegend"),
  hwcAhEmpty: $("hwcAhEmpty"),
  hwcHwSvg: $("hwcHwSvg"),
  hwcHwLegend: $("hwcHwLegend"),
  hwcHwEmpty: $("hwcHwEmpty"),
  // 血压 hb*
  hbTabAddBtn: $("hbTabAddBtn"),
  hbTabListBtn: $("hbTabListBtn"),
  hbTabChartBtn: $("hbTabChartBtn"),
  hbTabAdd: $("hbTabAdd"),
  hbTabList: $("hbTabList"),
  hbTabChart: $("hbTabChart"),
  hbForm: $("hbForm"),
  hbEditId: $("hbEditId"),
  hbPerson: $("hbPerson"),
  hbPersonCustom: $("hbPersonCustom"),
  hbDate: $("hbDate"),
  hbSystolic: $("hbSystolic"),
  hbDiastolic: $("hbDiastolic"),
  hbPulse: $("hbPulse"),
  hbNote: $("hbNote"),
  hbAddBtn: $("hbAddBtn"),
  hbCancelBtn: $("hbCancelBtn"),
  hbFormTitle: $("hbFormTitle"),
  hbBody: $("hbBody"),
  hbRecordCount: $("hbRecordCount"),
  hbEmptyHint: $("hbEmptyHint"),
  hbFilterDate: $("hbFilterDate"),
  hbSearchInput: $("hbSearchInput"),
  hbClearFilterBtn: $("hbClearFilterBtn"),
  hbShowAllBtn: $("hbShowAllBtn"),
  hbChartPerson: $("hbChartPerson"),
  hbChartSvg: $("hbChartSvg"),
  hbChartLegend: $("hbChartLegend"),
  hbChartEmpty: $("hbChartEmpty"),
  // 经期 hp*
  hpTabAddBtn: $("hpTabAddBtn"), hpTabListBtn: $("hpTabListBtn"),
  hpTabChartBtn: $("hpTabChartBtn"), hpTabImportBtn: $("hpTabImportBtn"),
  hpTabAdd: $("hpTabAdd"), hpTabList: $("hpTabList"), hpTabChart: $("hpTabChart"), hpTabImport: $("hpTabImport"),
  hpForm: $("hpForm"), hpEditId: $("hpEditId"), hpDate: $("hpDate"), hpNote: $("hpNote"),
  hpExcludePrevious: $("hpExcludePrevious"), hpAddBtn: $("hpAddBtn"), hpCancelBtn: $("hpCancelBtn"),
  hpFormTitle: $("hpFormTitle"), hpBody: $("hpBody"), hpRecordCount: $("hpRecordCount"),
  hpEmptyHint: $("hpEmptyHint"), hpSearchInput: $("hpSearchInput"), hpClearFilterBtn: $("hpClearFilterBtn"),
  hpStats: $("hpStats"), hpChartSvg: $("hpChartSvg"), hpChartLegend: $("hpChartLegend"), hpChartEmpty: $("hpChartEmpty"),
  hpRange: $("hpRange"), hpCustomRange: $("hpCustomRange"), hpRangeStart: $("hpRangeStart"),
  hpRangeEnd: $("hpRangeEnd"), hpYAxis: $("hpYAxis"), hpChartTooltip: $("hpChartTooltip"),
  hpFullscreenBtn: $("hpFullscreenBtn"),
  hpImportText: $("hpImportText"), hpImportOverwrite: $("hpImportOverwrite"),
  hpImportPreviewBtn: $("hpImportPreviewBtn"), hpImportSaveBtn: $("hpImportSaveBtn"),
  hpImportSummary: $("hpImportSummary"), hpImportPreview: $("hpImportPreview"), hpImportBody: $("hpImportBody"),
  // 生活博客 (blog*)
  blogApp: $("blogApp"),
  blogTabListBtn: $("blogTabListBtn"),
  blogTabViewBtn: $("blogTabViewBtn"),
  blogTabEditBtn: $("blogTabEditBtn"),
  blogClearFilterBtn: $("blogClearFilterBtn"),
  blogListPager: $("blogListPager"), blogListFirst: $("blogListFirst"), blogListPrev: $("blogListPrev"), blogListNext: $("blogListNext"), blogListLast: $("blogListLast"), blogListPageInfo: $("blogListPageInfo"), blogListPageInput: $("blogListPageInput"), blogListGo: $("blogListGo"),
  blogLightbox: $("blogLightbox"),
  blogLightboxImg: $("blogLightboxImg"),
  blogTabList: $("blogTabList"),
  blogTabView: $("blogTabView"),
  blogTabEdit: $("blogTabEdit"),
  blogSearch: $("blogSearch"),
  blogTagFilterBar: $("blogTagFilterBar"), blogTagFilterValue: $("blogTagFilterValue"), blogTagFilterClear: $("blogTagFilterClear"),
  blogCount: $("blogCount"),
  blogList: $("blogList"),
  blogEmpty: $("blogEmpty"),
  blogBackBtn: $("blogBackBtn"),
  blogShareBtn: $("blogShareBtn"),
  blogEditThisBtn: $("blogEditThisBtn"),
  blogDeleteThisBtn: $("blogDeleteThisBtn"),
  blogPublishToggleBtn: $("blogPublishToggleBtn"),
  blogPublishField: $("blogPublishField"),
  blogPublishInput: $("blogPublishInput"),
  blogPublishHint: $("blogPublishHint"),
  blogViewTitle: $("blogViewTitle"),
  blogViewDate: $("blogViewDate"),
  blogViewTags: $("blogViewTags"),
  blogViewTravel: $("blogViewTravel"),
  blogTopBtn: $("blogTopBtn"),
  blogFloatingActions: $("blogFloatingActions"), blogCommentBtn: $("blogCommentBtn"),
  blogSummarySources: $("blogSummarySources"),
  summaryModelInput: $("summaryModelInput"),
  summaryModelSaveBtn: $("summaryModelSaveBtn"),
  summaryModelHint: $("summaryModelHint"),
  summaryExcludeSubjects: $("summaryExcludeSubjects"),
  summaryExcludeSenders: $("summaryExcludeSenders"),
  summaryFilterSaveBtn: $("summaryFilterSaveBtn"),
  summaryFilterHint: $("summaryFilterHint"),
  blogViewBody: $("blogViewBody"),
  blogComments: $("blogComments"), blogCommentCount: $("blogCommentCount"), blogCommentList: $("blogCommentList"), blogCommentEmpty: $("blogCommentEmpty"),
  blogCommentLabel: $("blogCommentLabel"), blogEditCommentId: $("blogEditCommentId"), blogCommentInput: $("blogCommentInput"), blogCommentSubmitBtn: $("blogCommentSubmitBtn"), blogCommentCancelBtn: $("blogCommentCancelBtn"),
  blogCommentImageInput: $("blogCommentImageInput"), blogCommentPickImageBtn: $("blogCommentPickImageBtn"), blogCommentImageHint: $("blogCommentImageHint"),
  blogCommentAudioInput: $("blogCommentAudioInput"), blogCommentPickAudioBtn: $("blogCommentPickAudioBtn"), blogCommentAudioHint: $("blogCommentAudioHint"),
  blogCommentVideoInput: $("blogCommentVideoInput"), blogCommentPickVideoBtn: $("blogCommentPickVideoBtn"), blogCommentVideoHint: $("blogCommentVideoHint"),
  blogEditFormTitle: $("blogEditFormTitle"),
  blogEditId: $("blogEditId"),
  blogTitleInput: $("blogTitleInput"),
  blogDateInput: $("blogDateInput"),
  blogTagSelect: $("blogTagSelect"), blogTagNewInput: $("blogTagNewInput"), blogTagAddBtn: $("blogTagAddBtn"), blogTagOptions: $("blogTagOptions"),
  blogBodyInput: $("blogBodyInput"),
  blogMdToolbar: $("blogMdToolbar"),
  blogImageInput: $("blogImageInput"),
  blogImageHint: $("blogImageHint"),
  blogAudioInput: $("blogAudioInput"), blogAudioHint: $("blogAudioHint"), blogPickAudioBtn: $("blogPickAudioBtn"),
  blogVideoInput: $("blogVideoInput"), blogVideoHint: $("blogVideoHint"), blogPickVideoBtn: $("blogPickVideoBtn"),
  blogPickExistingBtn: $("blogPickExistingBtn"),
  blogImgPicker: $("blogImgPicker"),
  blogImgPickerGrid: $("blogImgPickerGrid"),
  blogImgPickerCount: $("blogImgPickerCount"),
  blogImgPickerClose: $("blogImgPickerClose"),
  blogImgPickerPager: $("blogImgPickerPager"),
  blogImgPickerPrev: $("blogImgPickerPrev"),
  blogImgPickerNext: $("blogImgPickerNext"),
  blogImgPickerPageInfo: $("blogImgPickerPageInfo"),
blogSaveBtn: $("blogSaveBtn"),
  blogCancelBtn: $("blogCancelBtn"),
  // 贴吧 (forum*)
  blogTabForumBtn: $("blogTabForumBtn"),
  blogTabForum: $("blogTabForum"),
  forumTopicList: $("forumTopicList"),
  forumTopicEdit: $("forumTopicEdit"),
  forumTopicView: $("forumTopicView"),
  forumEditTitle: $("forumEditTitle"),
  forumEditTopicId: $("forumEditTopicId"),
  forumNewTopicBtn: $("forumNewTopicBtn"),
  forumSearch: $("forumSearch"),
  forumClearFilterBtn: $("forumClearFilterBtn"),
  forumCount: $("forumCount"),
  forumListPager: $("forumListPager"), forumListFirst: $("forumListFirst"), forumListPrev: $("forumListPrev"), forumListNext: $("forumListNext"), forumListLast: $("forumListLast"), forumListPageInfo: $("forumListPageInfo"), forumListPageInput: $("forumListPageInput"), forumListGo: $("forumListGo"),
  forumList: $("forumList"),
  forumEmpty: $("forumEmpty"),
  forumTitleInput: $("forumTitleInput"),
  forumBodyInput: $("forumBodyInput"),
  forumSaveBtn: $("forumSaveBtn"),
  forumCancelBtn: $("forumCancelBtn"),
  forumBackBtn: $("forumBackBtn"),
  forumShareBtn: $("forumShareBtn"),
  forumEditBtn: $("forumEditBtn"),
  forumDeleteBtn: $("forumDeleteBtn"),
  forumViewTitle: $("forumViewTitle"),
  forumViewMeta: $("forumViewMeta"),
  forumPosts: $("forumPosts"),
  forumPostPager: $("forumPostPager"), forumPostFirst: $("forumPostFirst"), forumPostPrev: $("forumPostPrev"), forumPostNext: $("forumPostNext"), forumPostLast: $("forumPostLast"), forumPostPageInfo: $("forumPostPageInfo"), forumPostPageInput: $("forumPostPageInput"), forumPostGo: $("forumPostGo"),
  forumReplyBox: $("forumReplyBox"),
  forumReplyInput: $("forumReplyInput"),
  forumReplyLabel: $("forumReplyLabel"),
  forumEditPostId: $("forumEditPostId"),
  forumReplyBtn: $("forumReplyBtn"),
  forumReplyCancelBtn: $("forumReplyCancelBtn"),
  forumTopicImageInput: $("forumTopicImageInput"), forumTopicPickBtn: $("forumTopicPickBtn"), forumTopicImageHint: $("forumTopicImageHint"),
  forumReplyImageInput: $("forumReplyImageInput"), forumReplyPickBtn: $("forumReplyPickBtn"), forumReplyImageHint: $("forumReplyImageHint"),
  forumTopicAudioInput: $("forumTopicAudioInput"), forumTopicAudioPickBtn: $("forumTopicAudioPickBtn"), forumTopicAudioHint: $("forumTopicAudioHint"),
  forumReplyAudioInput: $("forumReplyAudioInput"), forumReplyAudioPickBtn: $("forumReplyAudioPickBtn"), forumReplyAudioHint: $("forumReplyAudioHint"),
  forumTopicVideoInput: $("forumTopicVideoInput"), forumTopicVideoPickBtn: $("forumTopicVideoPickBtn"), forumTopicVideoHint: $("forumTopicVideoHint"),
  forumReplyVideoInput: $("forumReplyVideoInput"), forumReplyVideoPickBtn: $("forumReplyVideoPickBtn"), forumReplyVideoHint: $("forumReplyVideoHint"),
  audioPicker: $("audioPicker"), audioPickerCount: $("audioPickerCount"), audioPickerList: $("audioPickerList"), audioPickerClose: $("audioPickerClose"),
  videoPicker: $("videoPicker"), videoPickerCount: $("videoPickerCount"), videoPickerList: $("videoPickerList"), videoPickerClose: $("videoPickerClose"),
  forumImgPicker: $("forumImgPicker"), forumImgPickerCount: $("forumImgPickerCount"), forumImgPickerGrid: $("forumImgPickerGrid"), forumImgPickerClose: $("forumImgPickerClose"), forumImgPickerPager: $("forumImgPickerPager"), forumImgPickerPrev: $("forumImgPickerPrev"), forumImgPickerNext: $("forumImgPickerNext"), forumImgPickerPageInfo: $("forumImgPickerPageInfo"),
  // 旅行地图 (travel*)
  travelApp: $("travelApp"),
  travelTabMapBtn: $("travelTabMapBtn"),
  travelTabListBtn: $("travelTabListBtn"),
  travelTabWishBtn: $("travelTabWishBtn"),
  travelTabMap: $("travelTabMap"),
  travelTabList: $("travelTabList"),
  travelTabWish: $("travelTabWish"),
  travelTabWishEdit: $("travelTabWishEdit"),
  travelTabEdit: $("travelTabEdit"),
  travelPersonFilter: $("travelPersonFilter"),
  travelMapCount: $("travelMapCount"),
  travelMap: $("travelMap"),
  travelMapEmpty: $("travelMapEmpty"),
  travelRefreshBtn: $("travelRefreshBtn"),
  travelPlaceSearch: $("travelPlaceSearch"), travelPlaceSearchBtn: $("travelPlaceSearchBtn"),
  travelPlaceClearBtn: $("travelPlaceClearBtn"), travelPlaceStatus: $("travelPlaceStatus"),
  travelPlaceResults: $("travelPlaceResults"),
  travelCoordPanel: $("travelCoordPanel"),
  travelCoordPlaceRow: $("travelCoordPlaceRow"), travelCoordPlace: $("travelCoordPlace"),
  travelCoordLng: $("travelCoordLng"),
  travelCoordLat: $("travelCoordLat"),
  travelCopyLngBtn: $("travelCopyLngBtn"),
  travelCopyLatBtn: $("travelCopyLatBtn"),
  travelCoordFillBtn: $("travelCoordFillBtn"),
  travelNewBtn: $("travelNewBtn"),
  travelSearch: $("travelSearch"),
  travelListCount: $("travelListCount"),
  travelTableBody: $("travelTableBody"),
  travelListEmpty: $("travelListEmpty"),
  travelWishNewBtn: $("travelWishNewBtn"),
  travelWishSearch: $("travelWishSearch"),
  travelWishStatusFilter: $("travelWishStatusFilter"),
  travelWishCount: $("travelWishCount"),
  travelWishList: $("travelWishList"),
  travelWishEmpty: $("travelWishEmpty"),
  travelWishEditTitle: $("travelWishEditTitle"),
  travelWishEditId: $("travelWishEditId"),
  travelWishTitleInput: $("travelWishTitleInput"),
  travelWishPriorityInput: $("travelWishPriorityInput"),
  travelWishStatusInput: $("travelWishStatusInput"),
  travelWishTargetInput: $("travelWishTargetInput"),
  travelWishNoteInput: $("travelWishNoteInput"),
  travelWishPeopleBox: $("travelWishPeopleBox"),
  travelWishPeopleExtra: $("travelWishPeopleExtra"),
  travelWishSaveBtn: $("travelWishSaveBtn"),
  travelWishCancelBtn: $("travelWishCancelBtn"),
  travelEditTitle: $("travelEditTitle"),
  travelEditId: $("travelEditId"),
  travelTitleInput: $("travelTitleInput"),
  travelDateInput: $("travelDateInput"),
  travelEndDateInput: $("travelEndDateInput"),
  travelSpendField: $("travelSpendField"),
  travelSpendTotal: $("travelSpendTotal"),
  travelSpendToggle: $("travelSpendToggle"),
  travelSpendArrow: $("travelSpendArrow"),
  travelSpendDetail: $("travelSpendDetail"),
  travelBlogSelect: $("travelBlogSelect"),
  travelBlogOpenBtn: $("travelBlogOpenBtn"),
  travelLngInput: $("travelLngInput"),
  travelLatInput: $("travelLatInput"),
  travelRemarkInput: $("travelRemarkInput"),
  travelPrepInput: $("travelPrepInput"),
  travelPeopleBox: $("travelPeopleBox"),
  travelPeopleExtra: $("travelPeopleExtra"),
  travelPeopleAddBtn: $("travelPeopleAddBtn"),
  travelPeopleList: $("travelPeopleList"),
  travelSaveBtn: $("travelSaveBtn"),
  travelCancelBtn: $("travelCancelBtn"),
  travelDetailModal: $("travelDetailModal"),
  travelDetailBackdrop: $("travelDetailBackdrop"),
  travelDetailTitle: $("travelDetailTitle"),
  travelDetailMeta: $("travelDetailMeta"),
  travelDetailInfo: $("travelDetailInfo"),
  travelDetailRemark: $("travelDetailRemark"),
  travelDetailPrep: $("travelDetailPrep"),
  travelDetailSpend: $("travelDetailSpend"),
  travelDetailSpendToggle: $("travelDetailSpendToggle"),
  travelDetailSpendTotal: $("travelDetailSpendTotal"),
  travelDetailSpendArrow: $("travelDetailSpendArrow"),
  travelDetailSpendDetail: $("travelDetailSpendDetail"),
  travelDetailEditBtn: $("travelDetailEditBtn"),
  travelDetailCloseBtn: $("travelDetailCloseBtn"),
};

/* --------------------------- Helpers ------------------------------------- */
function show(el) { el.classList.remove("hidden"); }
function hide(el) { el.classList.add("hidden"); }
function todayStr() {
  const d = new Date();
  return d.getFullYear() + "-" +
    String(d.getMonth() + 1).padStart(2, "0") + "-" +
    String(d.getDate()).padStart(2, "0");
}
function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}
// Group digits by 4 (万分位): 1234567 -> "123,4567".
function groupBy4(text) {
  const s = String(text);
  const neg = s.startsWith("-");
  const body = neg ? s.slice(1) : s;
  const parts = body.split(".");
  parts[0] = parts[0].replace(/\B(?=(\d{4})+(?!\d))/g, ",");
  return (neg ? "-" : "") + parts.join(".");
}
function fmtAmount(n) {
  const v = Number(n) || 0;
  return groupBy4(v.toFixed(2));
}
let statusTimer = null;
function setStatus(msg, kind, autoHideMs) {
  if (statusTimer) { clearTimeout(statusTimer); statusTimer = null; }
  els.statusMsg.textContent = msg || "";
  els.statusMsg.className = "status" + (kind ? " " + kind : "");
  if (els.savebar) els.savebar.classList.toggle("hidden", !msg);
  // Mirror to the login-view status line (visible before sign-in).
  if (els.bootStatus) {
    els.bootStatus.textContent = msg || "";
    els.bootStatus.className = "status" + (kind ? " " + kind : "");
  }
  if (autoHideMs) {
    statusTimer = setTimeout(() => {
      els.statusMsg.textContent = "";
      els.statusMsg.className = "status";
      if (els.savebar) els.savebar.classList.add("hidden");
      if (els.bootStatus) { els.bootStatus.textContent = ""; els.bootStatus.className = "status"; }
      statusTimer = null;
    }, autoHideMs);
  }
}
function setDirty(v) {
  dirty = v;
}

function syncStickyNavOffsets() {
  const topbar = document.querySelector(".topbar");
  const modebar = document.querySelector(".mode-bar");
  const incomeTabs = document.querySelector("#incomeApp > .tabs");
  const spendingTabs = document.querySelector("#spendingApp > .tabs");
  const stockTabs = document.querySelector("#stockApp > .tabs");
  const travelTabs = document.querySelector("#travelApp > .tabs");
  if (topbar) document.documentElement.style.setProperty("--topbar-height", topbar.offsetHeight + "px");
  if (modebar) document.documentElement.style.setProperty("--modebar-height", modebar.offsetHeight + "px");
  if (incomeTabs && incomeTabs.offsetHeight) {
    document.documentElement.style.setProperty("--income-tabs-height", incomeTabs.offsetHeight + "px");
  }
  if (spendingTabs && spendingTabs.offsetHeight) {
    document.documentElement.style.setProperty("--spending-tabs-height", spendingTabs.offsetHeight + "px");
  }
  if (stockTabs && stockTabs.offsetHeight) {
    document.documentElement.style.setProperty("--stock-tabs-height", stockTabs.offsetHeight + "px");
  }
  if (travelTabs && travelTabs.offsetHeight) {
    document.documentElement.style.setProperty("--travel-tabs-height", travelTabs.offsetHeight + "px");
  }
  // Secondary modules: record each module's tab bar height for its list offset.
  const healthSub = document.querySelector("#healthApp > .sub-switch");
  if (healthSub && healthSub.offsetHeight) {
    document.documentElement.style.setProperty("--hea-sub-height", healthSub.offsetHeight + "px");
  }
  [
    ["#investApp > .tabs", "--inv-tabs-height"],
    ["#borrowApp > .tabs", "--brw-tabs-height"],
    ["#cardsApp > .tabs", "--svc-tabs-height"],
    ["#celineApp > .tabs", "--cel-tabs-height"],
    ["#remindersApp > .tabs", "--rem-tabs-height"],
    ["#medicalApp > .tabs", "--med-tabs-height"],
    ["#vehicleApp > .tabs", "--veh-tabs-height"],
    ["#hwSub > .tabs", "--hw-tabs-height"],
    ["#hbSub > .tabs", "--hb-tabs-height"],
    ["#hpSub > .tabs", "--hp-tabs-height"],
  ].forEach(([sel, prop]) => {
    const el = document.querySelector(sel);
    if (el && el.offsetHeight) document.documentElement.style.setProperty(prop, el.offsetHeight + "px");
  });
}

const DEEP_LINK_KEY = "familyTrackerDeepLink";
const AUTH_REDIRECT_STATE_KEY = "familyTrackerAuthRedirectState";
const AUTH_REDIRECT_STATE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
let activeTrackerFormId = "";
const TRACKER_FORM_MODES = Object.freeze({
  recordForm: "spending", incForm: "income", stkForm: "stock", medForm: "medical",
  celForm: "celine", brwForm: "borrow", invForm: "invest", remForm: "reminders",
  svcForm: "cards", vehForm: "vehicle", hwForm: "health", hbForm: "health", hpForm: "health", infoForm: "info",
});
function readDeepLink() {
  const params = new URLSearchParams(window.location.search);
  const view = params.get("view"), id = params.get("id");
  if ((view === "blog" || view === "forum") && id) {
    const link = { view, id };
    try { sessionStorage.setItem(DEEP_LINK_KEY, JSON.stringify(link)); } catch {}
    return link;
  }
  try {
    const saved = JSON.parse(sessionStorage.getItem(DEEP_LINK_KEY) || "null");
    return saved && (saved.view === "blog" || saved.view === "forum") && saved.id ? saved : null;
  } catch { return null; }
}
function clearDeepLink() {
  try { sessionStorage.removeItem(DEEP_LINK_KEY); } catch {}
  const url = new URL(window.location.href);
  url.searchParams.delete("view"); url.searchParams.delete("id");
  history.replaceState(null, "", url.pathname + url.search + url.hash);
}
function deepLinkUrl(view, id) {
  const url = new URL(window.location.origin + window.location.pathname);
  url.searchParams.set("view", view); url.searchParams.set("id", id);
  return url.toString();
}

function trackerFormConfig(formId) {
  const configs = {
    recordForm: { switchToForm: () => switchTab("add") },
    incForm: { editId: "incEditId", startEdit: incStartEdit, switchToForm: () => incSwitchTab("add"), afterRestore: incRecalc },
    stkForm: { editId: "stkEditId", startEdit: stkStartEdit, switchToForm: () => stkSwitchTab("add"), afterRestore: () => { stkUpdateFxVisibility(); stkRecalc(); } },
    medForm: { editId: "medEditId", startEdit: medStartEdit, switchToForm: () => medSwitchTab("add"), afterRestore: medPersonOnChange },
    celForm: { editId: "celEditId", startEdit: celStartEdit, switchToForm: () => celSwitchTab("add") },
    brwForm: { editId: "brwEditId", startEdit: brwStartEdit, switchToForm: () => brwSwitchTab("add"), afterRestore: brwPersonOnChange },
    invForm: { editId: "invEditId", startEdit: invStartEdit, switchToForm: () => invSwitchTab("add") },
    remForm: { editId: "remEditId", startEdit: remEdit, switchToForm: () => remSwitchTab("add"), afterRestore: remSyncForm },
    svcForm: { editId: "svcEditId", startEdit: svcStartEdit, switchToForm: () => svcSwitchTab("add"), afterRestore: svcCardOnChange },
    vehForm: { editId: "vehEditId", startEdit: vehStartEdit, switchToForm: () => vehSwitchTab("add"), afterRestore: () => { vehVehicleOnChange(); vehCategoryOnChange(); } },
    hwForm: { editId: "hwEditId", startEdit: hwStartEdit, switchToForm: () => { heaSwitchSub("weight"); hwSwitchTab("add"); }, afterRestore: hwPersonOnChange },
    hbForm: { editId: "hbEditId", startEdit: hbStartEdit, switchToForm: () => { heaSwitchSub("bp"); hbSwitchTab("add"); }, afterRestore: hbPersonOnChange },
    hpForm: { editId: "hpEditId", startEdit: hpStartEdit, switchToForm: () => { heaSwitchSub("period"); hpSwitchTab("add"); } },
    infoForm: {
      editId: "infoEditId",
      startEdit: (id) => infoOpenForm(informationLinks.find((item) => item.id === id)),
      switchToForm: () => { els.infoEditModal.classList.remove("hidden"); document.body.classList.add("info-modal-open"); },
    },
  };
  return configs[formId] || null;
}

function serializeTrackerForm(formId) {
  const form = $(formId);
  if (!form || !TRACKER_FORM_MODES[formId]) return null;
  const values = {};
  form.querySelectorAll("input[id], select[id], textarea[id]").forEach((control) => {
    if (["button", "submit", "reset", "file", "password"].includes(control.type) || control.readOnly) return;
    values[control.id] = (control.type === "checkbox" || control.type === "radio")
      ? { checked: control.checked }
      : { value: control.value };
  });
  return { formId, values };
}

function trackActiveTrackerForm(event) {
  const form = event.target && event.target.closest && event.target.closest("form");
  if (!form || TRACKER_FORM_MODES[form.id] !== mode) return;
  activeTrackerFormId = form.id;
  setDirty(true);
}

function saveAuthRedirectState() {
  const state = {
    version: 1,
    accountId: account && account.homeAccountId || "",
    mode,
    savedAt: Date.now(),
  };
  if (activeTrackerFormId && TRACKER_FORM_MODES[activeTrackerFormId] === mode) {
    state.draft = serializeTrackerForm(activeTrackerFormId);
  }
  try { sessionStorage.setItem(AUTH_REDIRECT_STATE_KEY, JSON.stringify(state)); } catch {}
}

function readAuthRedirectState() {
  try {
    const state = JSON.parse(sessionStorage.getItem(AUTH_REDIRECT_STATE_KEY) || "null");
    const accountId = account && account.homeAccountId || "";
    if (!state || state.version !== 1 || state.accountId !== accountId ||
        !Number.isFinite(state.savedAt) || Date.now() - state.savedAt > AUTH_REDIRECT_STATE_MAX_AGE_MS) {
      sessionStorage.removeItem(AUTH_REDIRECT_STATE_KEY);
      return null;
    }
    return state;
  } catch {
    try { sessionStorage.removeItem(AUTH_REDIRECT_STATE_KEY); } catch {}
    return null;
  }
}

function clearAuthRedirectState() {
  try { sessionStorage.removeItem(AUTH_REDIRECT_STATE_KEY); } catch {}
  activeTrackerFormId = "";
  setDirty(false);
}

function restoreTrackerRedirectDraft(draft) {
  if (!draft || TRACKER_FORM_MODES[draft.formId] !== mode || !draft.values) return false;
  const config = trackerFormConfig(draft.formId);
  const form = $(draft.formId);
  if (!config || !form) return false;
  const editValue = config.editId && draft.values[config.editId] && draft.values[config.editId].value;
  if (editValue && config.startEdit) config.startEdit(editValue);
  if (draft.formId === "recordForm") {
    setCategoryValues(
      draft.values.iCat && draft.values.iCat.value || "",
      draft.values.iiCat && draft.values.iiCat.value || "",
      draft.values.iiiCat && draft.values.iiiCat.value || ""
    );
  }
  for (const [id, saved] of Object.entries(draft.values)) {
    if (draft.formId === "recordForm" && ["iCat", "iiCat", "iiiCat"].includes(id)) continue;
    const control = $(id);
    if (!control || !form.contains(control)) continue;
    if (Object.prototype.hasOwnProperty.call(saved, "checked")) control.checked = !!saved.checked;
    else control.value = saved.value == null ? "" : saved.value;
  }
  if (draft.formId === "recordForm") {
    const editing = !!els.editId.value;
    els.formTitle.textContent = editing ? "编辑记录" : "添加记录";
    els.addBtn.textContent = editing ? "保存修改" : "添加到列表";
    els.cancelEditBtn.classList.toggle("hidden", !editing);
    els.deleteEditBtn.classList.toggle("hidden", !editing);
    formTouched = true;
    updateMedCatLock();
    autoGrowNote();
  }
  config.afterRestore?.();
  config.switchToForm();
  activeTrackerFormId = draft.formId;
  setDirty(true);
  return true;
}
async function sharePrivateLink(view, id, title) {
  const url = deepLinkUrl(view, id);
  if (navigator.share) {
    try { await navigator.share({ title, url }); return; }
    catch (e) { if (e && e.name === "AbortError") return; }
  }
  try { await navigator.clipboard.writeText(url); setStatus("链接已复制。", "ok", 1800); }
  catch { prompt("复制此链接：", url); }
}

/* --------------------------- Auth ---------------------------------------- */
function showLoginScreen() {
  hide(els.startupView);
  hide(els.appView);
  show(els.loginView);
  show(els.loginBtn);
  hide(els.logoutBtn);
}

function showStartupError(message) {
  hide(els.loginView);
  hide(els.loginBtn);
  hide(els.appView);
  hide(els.logoutBtn);
  show(els.startupView);
  els.startupView.setAttribute("aria-busy", "false");
  els.startupMessage.textContent = message;
  show(els.startupRetryBtn);
  setStatus(message, "error");
}

function isInteractionRequiredError(error) {
  if (!error) return false;
  if (typeof msal !== "undefined" && msal.InteractionRequiredAuthError &&
      error instanceof msal.InteractionRequiredAuthError) return true;
  const code = String(error.errorCode || error.code || "").toLowerCase();
  const subError = String(error.subError || "").toLowerCase();
  return [code, subError].some((value) => [
    "interaction_required", "login_required", "consent_required",
    "no_account_error", "invalid_grant",
  ].includes(value));
}

async function getToken(accountOverride) {
  const req = { scopes: SCOPES, account: accountOverride || account };
  try {
    const res = await msalApp.acquireTokenSilent(req);
    return res.accessToken;
  } catch (e) {
    if (!isInteractionRequiredError(e)) {
      try {
        const res = await msalApp.acquireTokenSilent({ ...req, forceRefresh: true });
        return res.accessToken;
      } catch (retryError) {
        if (!isInteractionRequiredError(retryError)) throw retryError;
        e = retryError;
      }
    }
    // Preserve the active form before the unavoidable full-page navigation.
    saveAuthRedirectState();
    setStatus("正在跳转到登录页面…", "info");
    await msalApp.acquireTokenRedirect(req);
    return new Promise(() => {});
  }
}

async function login() {
  // Full-page redirect login — never blocked by popup blockers. The response
  // is handled by handleRedirectPromise() during boot when the page returns.
  readDeepLink(); // preserve a shared article/topic target across the redirect
  await msalApp.loginRedirect({ scopes: SCOPES });
}

function logout() {
  msalApp.logoutPopup({ account }).catch(() => {});
  account = null;
  records = [];
  currentRecords = [];
  archiveRecords = [];
  etagHot = null;
  etagCold = null;
  setDirty(false);
  spendingLoaded = false;
  archiveLoaded = false;
  spendingTodayJumpPending = true;   // next sign-in jumps to today again
  spendingTodayJumped = false;
  // Reset income module state too.
  incomeLoaded = false;
  incomeRecords = [];
  incEtag = null;
  incDriveBase = null;
  incEtagMeta = null;
  incChartStockReady = false;
  chatLoaded = false;
  chatLoadedUsername = "";
  chatConvs = [];
  chatCurId = null;
  chatMessages = [];
  chatIndexEtag = null;
  chatCurEtag = null;
  chatThinkingEtag = null;
  chatThinkingRevision++;
  chatAccountGeneration++;
  if (mode === "income") setMode("spending");
  try { sessionStorage.removeItem(TAB_SCROLL_KEY); } catch {}
  showLoginScreen();
  els.userName.textContent = "";
  els.commentReminderWrap.classList.add("hidden");
  els.commentReminderPanel.classList.add("hidden");
}

async function onSignedIn() {
  await resolveUserRole();
  els.userName.textContent = account.name || account.username || "";
  hide(els.startupView);
  hide(els.loginView);
  show(els.appView);
  hide(els.loginBtn);
  show(els.logoutBtn);
  setStatus("正在载入数据…");
  chatRestoreLocalThinking();
  // Lazily load whichever mode is active (defaults to 支出). Each mode's data
  // is fetched once and cached; switching modes never reloads.
  const deepLink = readDeepLink();
  const redirectState = readAuthRedirectState();
  const podcastView = !deepLink && new URLSearchParams(window.location.search).get("view") === "podcasts";
  const restoredMode = redirectState && typeof redirectState.mode === "string" ? redirectState.mode : mode;
  await setMode(deepLink ? "blog" : (podcastView ? "podcast" : restoredMode), {
    skipLoad: !!deepLink, preserveDeepLink: !!deepLink,
  });
  if (!deepLink && redirectState) {
    if (!restoreTrackerRedirectDraft(redirectState.draft)) clearAuthRedirectState();
  }
  if (podcastView) {
    const url = new URL(window.location.href);
    url.searchParams.delete("view");
    history.replaceState(null, "", url.pathname + url.search + url.hash);
  }
  // Reminders are independent from the visible mode. Load them silently in the
  // background so opening 支出 never waits for or shows blog loading status.
  if (!deepLink) blogLoadCommentRemindersSilently();
  feishuMailLoadSilently();
  if (deepLink) await openDeepLink(deepLink);
}

async function openDeepLink(link) {
  showDeepLinkSkeleton(link);
  try {
    const token = await getToken();
    if (link.view === "blog") {
      await blogResolveFolder(token);
      await loadBlogDeepLink(token, link.id);
    } else {
      await forumResolveFolder(token);
      await loadForumDeepLink(token, link.id);
    }
    // The essential article/topic body is ready. Images and comments may keep
    // loading in their own areas, but they must not leave the global banner up.
    setStatus("");
  } catch (e) {
    const message = e.message || String(e);
    if (link.view === "blog") els.blogViewBody.innerHTML = '<p class="ai-error">' + escapeHtml(message) + "</p>";
    else els.forumPosts.innerHTML = '<p class="ai-error">' + escapeHtml(message) + "</p>";
    setStatus(message, "warn", 5000);
  }
}

function showDeepLinkSkeleton(link) {
  window.scrollTo({ top: 0, behavior: "auto" });
  if (link.view === "blog") {
    blogViewId = link.id;
    blogSwitchTab("view");
    history.replaceState(null, "", deepLinkUrl("blog", link.id));
    const isSummary = link.id.startsWith("summary::");
    const name = isSummary ? link.id.slice("summary::".length) : "";
    const match = name.match(/(\d{4}-\d{2}-\d{2})/);
    els.blogViewTitle.textContent = isSummary ? "定期总结 · " + (match ? match[1] : "") : "正在载入文章…";
    els.blogViewDate.textContent = "";
    els.blogViewTags.innerHTML = "";
    els.blogEditThisBtn.classList.toggle("hidden", isSummary);
    els.blogDeleteThisBtn.classList.toggle("hidden", isSummary);
    els.blogSummarySources.classList.toggle("hidden", !isSummary);
    els.blogSummarySources.open = false;
    els.blogViewBody.innerHTML = '<p class="muted">正在载入正文…</p>';
    if (els.blogViewTravel) { els.blogViewTravel.classList.add("hidden"); els.blogViewTravel.innerHTML = ""; }
    els.blogCommentList.innerHTML = '<p class="muted">正在载入评论…</p>';
    els.blogCommentCount.textContent = "";
    els.blogCommentEmpty.classList.add("hidden");
  } else {
    blogSwitchTab("forum");
    forumCurTopicId = link.id;
    forumSwitchTab("view");
    history.replaceState(null, "", deepLinkUrl("forum", link.id));
    els.forumViewTitle.textContent = "正在载入主题…";
    els.forumViewMeta.textContent = "";
    els.forumEditBtn.classList.add("hidden");
    els.forumDeleteBtn.classList.add("hidden");
    els.forumPosts.innerHTML = '<p class="muted">正在载入正文…</p>';
    els.forumPostPager.classList.add("hidden");
    forumResetReplyEditor();
  }
}

async function blogLoadDeepLinkTarget(token, id) {
  let post = null;
  if (id.startsWith("summary::")) {
    const name = id.slice("summary::".length);
    const match = name.match(/(\d{4}-\d{2}-\d{2})/);
    const date = match ? match[1] : "";
    post = {
      id, title: "定期总结 · " + date, date,
      excerpt: "自动生成的双周回顾", isSummary: true,
      summaryPath: "summaries/" + name,
    };
    if (!blogSummaries.some((p) => p.id === id)) blogSummaries.push(post);
  } else {
    const idx = await blogReadIndex(token);
    post = idx.posts.find((p) => p.id === id) || null;
    if (!post) throw new Error("文章不存在或已删除。");
    blogIndexEtag = idx.etag;
    blogPosts = idx.posts.slice().sort(blogCmp);
  }
  return post;
}

async function loadBlogDeepLink(token, id) {
  const targetPromise = blogLoadDeepLinkTarget(token, id);
  const commentPromise = blogReadComments(token, id);
  const bodyPath = id.startsWith("summary::")
    ? "summaries/" + id.slice("summary::".length)
    : "posts/" + id + ".md";
  const bodyPromise = blogReadText(token, bodyPath);
  const post = await targetPromise;
  blogViewId = id;
  els.blogViewTitle.textContent = post.title || "(无标题)";
  blogRenderViewMeta(post, 0);
  blogRenderTagChips(els.blogViewTags, post.tags, true);
  els.blogEditThisBtn.classList.toggle("hidden", !!post.isSummary);
  els.blogDeleteThisBtn.classList.toggle("hidden", !!post.isSummary);
  els.blogSummarySources.classList.toggle("hidden", !post.isSummary);
  const md = await bodyPromise;
  if (md == null) throw new Error("文章不存在或已删除。");
  els.blogViewBody.innerHTML = blogRenderMarkdown(md);
  blogResolveImages(token, els.blogViewBody).catch((e) => console.warn("article media:", e));
  blogRenderTravelLinks(id);
  commentPromise.then(async (data) => {
    blogCommentsData = data.comments; blogCommentsEtag = data.etag;
    blogRenderViewMeta(post, blogCommentsData.length);
    blogResetCommentEditor();
    await blogRenderComments(token);
  }).catch((e) => {
    els.blogCommentList.innerHTML = '<p class="muted">评论载入失败：' + escapeHtml(e.message || String(e)) + "</p>";
  });
  loadSummarySettings(token).catch((e) => console.warn("summary settings:", e));
}

async function loadForumDeepLink(token, id) {
  const requestId = ++forumOpenRequestId;
  let [idx, data] = await Promise.all([forumReadIndex(token), forumReadTopic(token, id)]);
  if (requestId !== forumOpenRequestId) return;
  let topic = forumFindDeepLinkTopic(idx.topics, data.topic, id);
  if (!topic || !data.topic || data.notFound) {
    [idx, data] = await Promise.all([forumReadIndex(token), forumReadTopic(token, id)]);
    if (requestId !== forumOpenRequestId) return;
    topic = forumFindDeepLinkTopic(idx.topics, data.topic, id);
  }
  forumTopics = idx.topics.slice().sort(forumCmp);
  forumIndexEtag = idx.etag;
  if (data.notFound) throw new Error("贴吧主题不存在或已删除。");
  if (!topic) {
    throw new Error("主题文件缺少主题信息，请稍后下拉刷新重试。");
  }
  if (!forumTopics.some((t) => t.id === id)) forumTopics.push(topic);
  forumLoaded = true;
  forumCurTopicId = id;
  forumPostPage = 0;
  forumCurPosts = data.posts;
  forumCurEtag = data.etag;
  els.forumViewTitle.textContent = topic.title || "(无标题)";
  els.forumViewMeta.textContent = (topic.author || "匿名") + " 发起 · " + formatBeijingTime(topic.created) + " · " + (topic.postCount || data.posts.length || 0) + " 楼";
  els.forumEditBtn.classList.toggle("hidden", forumIsProtectedTopic(topic) || !forumIsAuthor(topic.author));
  els.forumDeleteBtn.classList.toggle("hidden", forumCannotDeleteTopic(topic) || !forumIsAuthor(topic.author));
  await forumRenderPosts(token);
}

function forumFindDeepLinkTopic(topics, fileTopic, id) {
  return topics.find((t) => t.id === id) || (fileTopic && fileTopic.id === id ? fileTopic : null);
}

async function forumReturnToList() {
  forumOpenRequestId++;
  if (!forumLoaded) {
    setStatus("正在载入主题列表…");
    try { await forumLoad(); }
    catch (e) {
      forumSwitchTab("view");
      setStatus("主题列表载入失败：" + (e.message || e), "error", 6000);
      return;
    }
  }
  clearDeepLink();
  forumSwitchTab("list");
  forumRenderList();
  blogRestorePosition("forum");
}

/* --------------------------- Graph I/O ----------------------------------- */
// OneDrive JSON file bodies include a UTF-8 BOM so its iOS preview detects
// Chinese text correctly. Fetch response.json() ignores the BOM when reading.
// Resolved folder addressing, set once by resolveFolder().
let driveBase = null;      // Graph URL prefix for the folder holding our files
let folderMode = null;     // "share" | "own"

// Encode a sharing URL into a Graph share id (u!base64url).
function encodeShareUrl(u) {
  const b64 = btoa(unescape(encodeURIComponent(u)));
  return "u!" + b64.replace(/=+$/, "").replace(/\//g, "_").replace(/\+/g, "-");
}

// Hot/cold cutoff = the 1st of the month, with a grace window: during days
// 1..CUTOFF_GRACE_DAY-1 we fall back to the PREVIOUS month's 1st so last
// month's tail stays visible by default; from the 7th on we use the current
// month's 1st. Returns "YYYY-MM-01".
const CUTOFF_GRACE_DAY = 7;
function monthCutoff() {
  const d = new Date();
  let y = d.getFullYear();
  let m = d.getMonth();            // 0-based current month
  if (d.getDate() < CUTOFF_GRACE_DAY) {  // grace window -> previous month
    m -= 1;
    if (m < 0) { m = 11; y -= 1; }
  }
  return y + "-" + String(m + 1).padStart(2, "0") + "-01";
}
function isHotDate(date, cutoff) { return (date || "") >= cutoff; }

// Resolve the shared folder (or own-folder base) once.
async function resolveFolder(token) {
  if (driveBase) return;
  if (FOLDER_SHARE_URL) {
    const sid = encodeShareUrl(FOLDER_SHARE_URL);
    const res = await fetch(
      `${GRAPH}/shares/${sid}/driveItem?$select=id,parentReference`,
      { headers: { Authorization: "Bearer " + token } }
    );
    if (!res.ok) {
      throw new Error("无法访问共享文件夹：" + res.status + " " + (await res.text()));
    }
    const item = await res.json();
    const driveId = item.parentReference && item.parentReference.driveId;
    driveBase = `${GRAPH}/drives/${driveId}/items/${item.id}`;
    folderMode = "share";
  } else {
    const p = FOLDER_PATH.replace(/^\/+/, "");
    driveBase = `${GRAPH}/me/drive/root:/${encodeURI(p)}`;
    folderMode = "own";
  }
}

// Build content + metadata URLs for a child file (by name) in the folder.
function fileUrls(name) {
  if (folderMode === "share") {
    // /drives/{d}/items/{folderId}:/name:/content
    return {
      content: `${driveBase}:/${name}:/content`,
      meta: `${driveBase}:/${name}?$select=id,eTag`,
    };
  }
  // own mode: driveBase already opens the path (root:/Apps/SpendingTracker)
  return {
    content: `${driveBase}/${name}:/content`,
    meta: `${driveBase}/${name}?$select=id,eTag`,
  };
}

// Read the eTag of a named file. Returns null if missing/unreadable.
async function readETag(token, name) {
  const { meta } = fileUrls(name);
  const res = await fetch(meta, { headers: { Authorization: "Bearer " + token } });
  if (!res.ok) return null;
  const item = await res.json();
  return item.eTag || null;
}

// Read a named JSON records file. Returns { list, etag, exists }.
async function readFile(token, name) {
  const { content } = fileUrls(name);
  const res = await fetch(content, { headers: { Authorization: "Bearer " + token } });
  if (res.status === 404) return { list: [], etag: null, exists: false };
  if (!res.ok) {
    throw new Error("载入失败(" + name + ")：" + res.status + " " + (await res.text()));
  }
  let list = [];
  try {
    const d = await res.json();
    list = Array.isArray(d.records) ? d.records : [];
  } catch { list = []; }
  // Prefer the ETag from the download response header (saves a round-trip);
  // fall back to a metadata request only if CORS doesn't expose it.
  const etag = res.headers.get("ETag") || (await readETag(token, name));
  return { list, etag, exists: true };
}

// Write a records list to a named file with optimistic concurrency.
//   getList()          -> the array to serialize (re-read each attempt)
//   etag               -> If-Match value (null = create / no guard)
//   applyOnConflict(f) -> on 412, re-apply our change onto fresh server list `f`
// Returns the new eTag.
async function writeFile(token, name, getList, etag, applyOnConflict) {
  const { content } = fileUrls(name);
  for (let attempt = 0; attempt < 4; attempt++) {
    const headers = {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json; charset=utf-8",
    };
    if (etag) headers["If-Match"] = etag;
    const list = getList();
    const body = "\uFEFF" + JSON.stringify({ records: list });
    const res = await fetch(content, { method: "PUT", headers, body });
    if (res.ok) {
      const item = await res.json();
      const newEtag = item.eTag || (await readETag(token, name));
      // Keep the archive cache fresh so the next session hits it (no download).
      if (name === COLD_FILE) idbSet(COLD_FILE, newEtag, list);
      return newEtag;
    }
    if (res.status === 412 && applyOnConflict) {
      setStatus("有人同时更新了数据，正在合并…", "warn");
      const fresh = await readFile(token, name);
      applyOnConflict(fresh.list);
      etag = fresh.etag;
      render();
      continue;
    }
    throw new Error("保存失败(" + name + ")：" + res.status + " " + (await res.text()));
  }
  throw new Error("保存冲突，重试多次仍失败(" + name + ")。");
}

// Rebuild the combined render view from the two buckets.
function syncRecords() {
  records = archiveRecords.concat(currentRecords);
}

/* ----------------------- Custom categories I/O --------------------------- */
// Read an arbitrary JSON file by name. Returns { data, etag, exists }.
async function readJson(token, name) {
  const { content } = fileUrls(name);
  const res = await fetch(content, { headers: { Authorization: "Bearer " + token } });
  if (res.status === 404) return { data: null, etag: null, exists: false };
  if (!res.ok) throw new Error("载入失败(" + name + ")：" + res.status);
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  const etag = res.headers.get("ETag") || (await readETag(token, name));
  return { data, etag, exists: true };
}

// Merge a category delta tree (src) into a target tree, in place.
function deepMergeCats(target, src) {
  for (const i in src) {
    if (!target[i]) target[i] = {};
    for (const ii in src[i]) {
      if (!Array.isArray(target[i][ii])) target[i][ii] = [];
      for (const iii of src[i][ii]) {
        if (!target[i][ii].includes(iii)) target[i][ii].push(iii);
      }
    }
  }
}

// Merge the loaded customCats delta into the live CATEGORIES tree.
function applyCustomCats() {
  deepMergeCats(CATEGORIES, customCats);
}

// Ensure a hidden structure has all three level maps.
function normalizeHidden(h) {
  h = (h && typeof h === "object") ? h : {};
  return {
    l1: Array.isArray(h.l1) ? h.l1 : [],
    l2: (h.l2 && typeof h.l2 === "object") ? h.l2 : {},
    l3: (h.l3 && typeof h.l3 === "object") ? h.l3 : {},
  };
}

// Union another hidden structure into ours (for conflict merges).
function mergeHidden(target, src) {
  src = normalizeHidden(src);
  for (const i of src.l1) if (!target.l1.includes(i)) target.l1.push(i);
  for (const i in src.l2) {
    target.l2[i] = target.l2[i] || [];
    for (const ii of src.l2[i]) if (!target.l2[i].includes(ii)) target.l2[i].push(ii);
  }
  for (const i in src.l3) {
    target.l3[i] = target.l3[i] || {};
    for (const ii in src.l3[i]) {
      target.l3[i][ii] = target.l3[i][ii] || [];
      for (const iii of src.l3[i][ii])
        if (!target.l3[i][ii].includes(iii)) target.l3[i][ii].push(iii);
    }
  }
}

// Interpret the stored file: {custom, hidden, secretExpiry} or legacy bare tree.
function parseCatsFile(data) {
  const d = (data && typeof data === "object") ? data : {};
  if ("custom" in d || "hidden" in d || "secretExpiry" in d) {
    customCats = (d.custom && typeof d.custom === "object") ? d.custom : {};
    hiddenCats = normalizeHidden(d.hidden);
    legacySecretExpiry = (d.secretExpiry && typeof d.secretExpiry === "object") ? d.secretExpiry : null;
  } else {
    customCats = d;                     // legacy: whole file was the add-tree
    hiddenCats = normalizeHidden(null);
    legacySecretExpiry = null;
  }
}

async function loadCustomCats(token) {
  const r = await readJson(token, CATS_FILE);
  parseCatsFile(r.data);
  etagCats = r.etag;
  applyCustomCats();
  fillCatFilters();
}

// Persist custom + hidden categories with optimistic concurrency.
async function saveCustomCats() {
  const token = await getToken();
  const { content } = fileUrls(CATS_FILE);
  for (let attempt = 0; attempt < 3; attempt++) {
    const headers = {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json; charset=utf-8",
    };
    if (etagCats) headers["If-Match"] = etagCats;
    const body = "\uFEFF" + JSON.stringify({ custom: customCats, hidden: hiddenCats, secretExpiry: legacySecretExpiry });
    const res = await fetch(content, { method: "PUT", headers, body });
    if (res.ok) {
      const item = await res.json();
      etagCats = item.eTag || (await readETag(token, CATS_FILE));
      return true;
    }
    if (res.status === 412) {
      const fresh = await readJson(token, CATS_FILE);
      const d = (fresh.data && typeof fresh.data === "object") ? fresh.data : {};
      const structured = "custom" in d || "hidden" in d || "secretExpiry" in d;
      const otherCustom = structured ? (d.custom || {}) : d;
      const otherHidden = structured ? d.hidden : null;
      const otherSecret = structured && d.secretExpiry && typeof d.secretExpiry === "object" ? d.secretExpiry : null;
      deepMergeCats(customCats, otherCustom);
      mergeHidden(hiddenCats, otherHidden);
      if (otherSecret && (!legacySecretExpiry ||
          String(otherSecret.modified || "") > String(legacySecretExpiry.modified || ""))) {
        legacySecretExpiry = otherSecret;
      }
      applyCustomCats();
      etagCats = fresh.etag;
      continue;
    }
    throw new Error("保存分类失败：" + res.status);
  }
  throw new Error("保存分类冲突，重试多次仍失败。");
}

async function loadRecords() {
  setStatus("正在从 OneDrive 载入…");
  const token = await getToken();
  await resolveFolder(token);
  await loadCustomCats(token);
  // The category tree just merged custom/hidden entries, so all three dropdowns
  // must be rebuilt. Records load asynchronously and the user may already have
  // picked a category (or typed) while waiting; never wipe their in-progress
  // input. Only a completely untouched NEW form falls back to fresh defaults.
  if (els.editId.value) {
    // Editing: keep the record's own triple, even if a part was later hidden.
    setCategoryValues(els.iCat.value, els.iiCat.value, els.iiiCat.value);
  } else if (!formTouched && !els.amount.value && !els.note.value.trim()) {
    resetForm();
  } else {
    const cur = { i: els.iCat.value, ii: els.iiCat.value, iii: els.iiiCat.value };
    const oldAutoNote = computeNoteDefault(cur.i, cur.ii, cur.iii);
    const adj = sanitizeCategoryTriple(cur.i, cur.ii, cur.iii);
    setCategoryValues(adj.i, adj.ii, adj.iii);
    // A category picked before load may have been hidden meanwhile. Recompute
    // the smart note only when it is still the untouched auto default.
    if (adj.changed && (els.note.value === "" || els.note.value === oldAutoNote)) {
      els.note.value = computeNoteDefault(adj.i, adj.ii, adj.iii);
      autoGrowNote();
    }
  }
  updateAddBtnLoadingState();   // show "载入中…" / disable submit until loaded
  const cutoff = monthCutoff();

  // TRAFFIC-SAVING: by default only download the small hot file (current month).
  // The (potentially large) archive is fetched lazily via ensureArchive().
  const hot = await readFile(token, HOT_FILE);

  if (hot.exists) {
    currentRecords = hot.list;
    etagHot = hot.etag;
    archiveRecords = [];
    etagCold = null;
    archiveLoaded = false;         // defer archive + any rollover until needed
    finishLoad();
    // New-month cleanup: if the hot file still holds last month's records,
    // load the archive once to run the deferred rollover (moves them to cold).
    if (currentRecords.some((r) => !isHotDate(r.date, cutoff))) {
      await ensureArchive();
    }
    return;
  }

  // Hot file missing — fall back to the full path (needs the archive/legacy).
  const cold = await readFile(token, COLD_FILE);
  if (!cold.exists) {
    // No split layout yet. Migrate a legacy single records.json if present.
    const legacy = await readFile(token, LEGACY_FILE);
    if (legacy.exists && legacy.list.length) {
      setStatus("正在拆分历史数据…", "warn");
      archiveRecords = legacy.list.filter((r) => !isHotDate(r.date, cutoff));
      currentRecords = legacy.list.filter((r) => isHotDate(r.date, cutoff));
      etagCold = await writeFile(token, COLD_FILE, () => archiveRecords, null, null);
      etagHot = await writeFile(token, HOT_FILE, () => currentRecords, null, null);
      archiveLoaded = true;        // archive already in memory after migration
      finishLoad();
      return;
    }
    // Nothing at all yet — start empty; files are created on first save.
    archiveRecords = [];
    currentRecords = [];
    etagCold = null;
    etagHot = null;
    archiveLoaded = true;
    setStatus("未找到数据文件，将在首次保存时创建。", "warn");
    finishLoad();
    return;
  }

  // Hot missing but archive exists: load the archive (it holds everything).
  archiveRecords = cold.list;
  etagCold = cold.etag;
  currentRecords = [];
  etagHot = null;
  archiveLoaded = true;
  finishLoad();
}

// Fetch the cold (archive) file on demand and run the deferred month-rollover.
// No-op if the archive is already loaded. Returns true on success.
async function ensureArchive() {
  if (archiveLoaded) return true;
  setStatus("正在载入历史数据…");
  const token = await getToken();
  await resolveFolder(token);

  // Fast path: if our IndexedDB cache matches the server's current eTag, use it
  // and skip the (~1MB) content download entirely.
  let cold;
  const liveEtag = await readETag(token, COLD_FILE);
  const cached = liveEtag ? await idbGet(COLD_FILE) : null;
  if (cached && cached.etag === liveEtag && Array.isArray(cached.records)) {
    cold = { list: cached.records, etag: liveEtag, exists: true };
  } else {
    cold = await readFile(token, COLD_FILE);
    if (cold.exists && cold.etag) idbSet(COLD_FILE, cold.etag, cold.list);
  }

  // Keep any records added since load that already live in archiveRecords.
  const pending = archiveRecords.slice();
  const have = new Set(cold.list.map((r) => r.id));
  archiveRecords = cold.list.concat(pending.filter((r) => !have.has(r.id)));
  etagCold = cold.etag;
  archiveLoaded = true;

  // Deferred auto-rollover: hot records older than this month move to cold.
  const cutoff = monthCutoff();
  const stale = currentRecords.filter((r) => !isHotDate(r.date, cutoff));
  if (stale.length) {
    setStatus("正在整理上月数据…", "warn");
    const ids = new Set(archiveRecords.map((r) => r.id));
    archiveRecords = archiveRecords.concat(stale.filter((r) => !ids.has(r.id)));
    currentRecords = currentRecords.filter((r) => isHotDate(r.date, cutoff));
    etagCold = await writeFile(
      token, COLD_FILE, () => archiveRecords, etagCold,
      (fresh) => {
        const s = new Set(fresh.map((r) => r.id));
        archiveRecords = fresh.concat(stale.filter((r) => !s.has(r.id)));
      }
    );
    etagHot = await writeFile(
      token, HOT_FILE, () => currentRecords, etagHot,
      (fresh) => { currentRecords = fresh.filter((r) => isHotDate(r.date, cutoff)); }
    );
  }

  syncRecords();
  setStatus("已载入全部 " + records.length + " 条记录。", "ok", 4000);
  render();
  return true;
}

function finishLoad() {
  syncRecords();
  spendingLoaded = true;
  updateAddBtnLoadingState();   // re-enable submit now that data is loaded
  setStatus("已载入 " + records.length + " 条记录。", "ok", 2000);
  render();
  // First open: land on today's first row (see scrollSpendingToTodayOnce).
  if (mode === "spending" && currentSpendingTab() === "list" && spendingTodayJumpPending) {
    scrollSpendingToTodayOnce();
  }
  renderHiddenList();
  setDirty(false);
}

// Re-apply this user's pending op onto a freshly-fetched copy of ONE bucket,
// keyed by record id. `bucket` is "hot" or "cold"; `cutoff` decides membership.
function applyOpToBucket(fresh, op, bucket, cutoff) {
  const list = fresh.slice();
  const removeId = (id) => {
    const i = list.findIndex((r) => r.id === id);
    if (i >= 0) list.splice(i, 1);
  };
  const upsert = (rec) => {
    const i = list.findIndex((r) => r.id === rec.id);
    if (i >= 0) list[i] = rec; else list.push(rec);
  };
  if (op.type === "delete") { removeId(op.id); return list; }
  const target = isHotDate(op.rec.date, cutoff) ? "hot" : "cold";
  if (op.type === "add") {
    if (bucket === target) upsert(op.rec);
    return list;
  }
  // edit: record belongs to `target` now; drop it from any other bucket.
  if (bucket === target) upsert(op.rec); else removeId(op.rec.id);
  return list;
}

// Persist a single add/edit/delete. Writes ONLY the affected bucket file(s),
// each with optimistic-concurrency merge-retry. The common case (adding a
// current-month record) rewrites only the small hot file.
async function persist(op) {
  setStatus("正在保存到 OneDrive…");
  try {
    const token = await getToken();
    const cutoff = monthCutoff();

    const buckets = new Set();
    if (op.type === "add") {
      buckets.add(isHotDate(op.rec.date, cutoff) ? "hot" : "cold");
    } else if (op.type === "delete") {
      buckets.add(op.wasHot ? "hot" : "cold");
    } else { // edit — may move between buckets
      buckets.add(op.wasHot ? "hot" : "cold");
      buckets.add(isHotDate(op.rec.date, cutoff) ? "hot" : "cold");
    }

    // Writing the cold file requires the full archive in memory first, or we
    // would overwrite history with just this record. Loads it if not yet done.
    if (buckets.has("cold")) await ensureArchive();

    for (const b of buckets) {
      if (b === "hot") {
        // Safeguard: if we have no eTag for the hot file, this session never
        // successfully read it. Writing currentRecords now (possibly empty)
        // with no If-Match would blow away the server's month data. Re-read
        // first and merge our op onto the real server list before writing.
        if (etagHot === null) {
          const cur = await readFile(token, HOT_FILE);
          if (cur.exists) {
            currentRecords = applyOpToBucket(cur.list, op, "hot", cutoff);
            etagHot = cur.etag;
            syncRecords();
          }
        }
        etagHot = await writeFile(
          token, HOT_FILE, () => currentRecords, etagHot,
          (fresh) => { currentRecords = applyOpToBucket(fresh, op, "hot", cutoff); syncRecords(); }
        );
      } else {
        etagCold = await writeFile(
          token, COLD_FILE, () => archiveRecords, etagCold,
          (fresh) => { archiveRecords = applyOpToBucket(fresh, op, "cold", cutoff); syncRecords(); }
        );
      }
    }

    syncRecords();
    setStatus("已保存 " + records.length + " 条记录。", "ok");
    setDirty(false);
    return true;
  } catch (e) {
    setStatus("保存出错：" + (e.message || e), "error");
    return false;
  }
}

/* --------------------- Cascading category dropdowns ---------------------- */
function fillSelect(sel, options, placeholder) {
  sel.innerHTML = "";
  const ph = document.createElement("option");
  ph.value = "";
  ph.textContent = placeholder;
  ph.disabled = true;
  ph.selected = true;
  sel.appendChild(ph);
  for (const opt of options) {
    const o = document.createElement("option");
    o.value = opt;
    o.textContent = opt;
    sel.appendChild(o);
  }
}

/* ----------------------- Category visibility ----------------------------- */
function isHiddenL1(i) { return hiddenCats.l1.includes(i); }
function isHiddenL2(i, ii) { return (hiddenCats.l2[i] || []).includes(ii); }
function isHiddenL3(i, ii, iii) {
  return ((hiddenCats.l3[i] || {})[ii] || []).includes(iii);
}
// Visible option lists (hidden entries removed).
function visL1() { return Object.keys(CATEGORIES).filter((i) => !isHiddenL1(i)); }
function visL2(i) {
  return CATEGORIES[i] ? Object.keys(CATEGORIES[i]).filter((ii) => !isHiddenL2(i, ii)) : [];
}
function visL3(i, ii) {
  return (CATEGORIES[i] && CATEGORIES[i][ii])
    ? CATEGORIES[i][ii].filter((iii) => !isHiddenL3(i, ii, iii)) : [];
}
// Like fillSelect, but guarantees `keep` is present (so editing a record whose
// category was later hidden still shows its own value).
function fillSelectKeep(sel, options, placeholder, keep) {
  const opts = options.slice();
  if (keep && !opts.includes(keep)) opts.push(keep);
  fillSelect(sel, opts, placeholder);
}

// Adjust a chosen triple after the hidden-category list finishes loading. A
// category the user picked before load may since be hidden; hidden categories
// must not be used for NEW records. Keep each still-visible level, and only
// replace a hidden level (and its descendants) with the first visible option.
function sanitizeCategoryTriple(i, ii, iii) {
  const l1 = visL1();
  if (!i || !l1.includes(i)) {
    const ni = l1[0] || "";
    const nii = visL2(ni)[0] || "";
    const niii = visL3(ni, nii)[0] || "";
    return { i: ni, ii: nii, iii: niii, changed: true };
  }
  let changed = false;
  let nii = ii;
  let niii = iii;
  const l2 = visL2(i);
  if (!nii || !l2.includes(nii)) {
    nii = l2[0] || "";
    niii = "";
    changed = true;
  }
  const l3 = visL3(i, nii);
  if (!niii || !l3.includes(niii)) {
    niii = l3[0] || "";
    changed = true;
  }
  return { i, ii: nii, iii: niii, changed };
}

function initCategoryDropdowns() {
  fillSelect(els.iCat, visL1(), "请选择一级分类");
  fillSelect(els.iiCat, [], "请选择二级分类");
  fillSelect(els.iiiCat, [], "请选择三级分类");

  els.iCat.addEventListener("change", () => {
    const l2 = visL2(els.iCat.value);
    fillSelect(els.iiCat, l2, "请选择二级分类");
    els.iiCat.value = l2[0] || "";           // default to first 二级
    const l3 = els.iiCat.value ? visL3(els.iCat.value, els.iiCat.value) : [];
    fillSelect(els.iiiCat, l3, "请选择三级分类");
    els.iiiCat.value = l3[0] || "";           // default to first 三级
    applyNoteDefault();
  });

  els.iiCat.addEventListener("change", () => {
    const l3 = visL3(els.iCat.value, els.iiCat.value);
    fillSelect(els.iiiCat, l3, "请选择三级分类");
    els.iiiCat.value = l3[0] || "";           // default to first 三级
    applyNoteDefault();
  });

  els.iiiCat.addEventListener("change", applyNoteDefault);

  // Block manual creation of 日常生活/看病/看病 — those come from 看病.
  els.iCat.addEventListener("change", updateMedCatLock);
  els.iiCat.addEventListener("change", updateMedCatLock);
  els.iiiCat.addEventListener("change", updateMedCatLock);
}

// Disable "添加到列表" when a NEW record targets 日常生活/看病/看病
// (those are auto-recorded via the 看病 feature). Editing is unaffected.
function updateMedCatLock() {
  const locked =
    !els.editId.value &&
    els.iCat.value === "日常生活" &&
    els.iiCat.value === "看病" &&
    els.iiiCat.value === "看病";
  els.addBtn.disabled = locked || !spendingLoaded;
  els.medCatHint.classList.toggle("hidden", !locked);
}

// Reflect the "data not loaded yet" state on the add button so a user can still
// type early (per the pristine-guard) but can't submit before load finishes.
// The label is left unchanged to avoid a flicker; only the disabled (greyed)
// state signals loading.
function updateAddBtnLoadingState() {
  els.addBtn.title = spendingLoaded ? "" : "数据载入中…";
  updateMedCatLock(); // disabled state accounts for !spendingLoaded
}

// Set the three dropdowns to specific values (used when editing).
function setCategoryValues(i, ii, iii) {
  fillSelectKeep(els.iCat, visL1(), "请选择一级分类", i);
  els.iCat.value = i || "";
  fillSelectKeep(els.iiCat, visL2(i), "请选择二级分类", ii);
  els.iiCat.value = ii || "";
  fillSelectKeep(els.iiiCat, visL3(i, ii), "请选择三级分类", iii);
  els.iiiCat.value = iii || "";
}

// Refill the level-1 dropdown from CATEGORIES, preserving the current choice.
function rebuildLevel1() {
  const keep = els.iCat.value;
  fillSelect(els.iCat, visL1(), "请选择一级分类");
  if (keep && CATEGORIES[keep] && !isHiddenL1(keep)) els.iCat.value = keep;
}

// Add a new category at the given level (1/2/3) under the current selection,
// persist it to OneDrive, and select it.
async function addCategory(level) {
  const i = els.iCat.value;
  const ii = els.iiCat.value;
  if (level >= 2 && !i) { setStatus("请先选择一级分类。", "warn"); return; }
  if (level === 3 && !ii) { setStatus("请先选择二级分类。", "warn"); return; }

  const prompts = { 1: "新增一级分类名称：", 2: "新增二级分类名称：", 3: "新增三级分类名称：" };
  const name = (prompt(prompts[level]) || "").trim();
  if (!name) return;

  if (level === 1) {
    if (!CATEGORIES[name]) CATEGORIES[name] = {};
    if (!customCats[name]) customCats[name] = {};
    rebuildLevel1();
    els.iCat.value = name;
    els.iCat.dispatchEvent(new Event("change"));
  } else if (level === 2) {
    if (!CATEGORIES[i][name]) CATEGORIES[i][name] = [];
    customCats[i] = customCats[i] || {};
    if (!customCats[i][name]) customCats[i][name] = [];
    fillSelect(els.iiCat, visL2(i), "请选择二级分类");
    els.iiCat.value = name;
    els.iiCat.dispatchEvent(new Event("change"));
  } else {
    if (!CATEGORIES[i][ii].includes(name)) CATEGORIES[i][ii].push(name);
    customCats[i] = customCats[i] || {};
    customCats[i][ii] = customCats[i][ii] || [];
    if (!customCats[i][ii].includes(name)) customCats[i][ii].push(name);
    fillSelect(els.iiiCat, visL3(i, ii), "请选择三级分类");
    els.iiiCat.value = name;
    applyNoteDefault();
  }

  try {
    setStatus("正在保存分类…");
    await saveCustomCats();
    setStatus("已新增分类：" + name, "ok");
  } catch (e) {
    setStatus("分类保存失败：" + (e.message || e), "error");
  }
  fillCatFilters();
}

// Hide the currently-selected category at the given level (1/2/3). Hidden
// categories disappear from dropdowns but existing records still display them.
async function hideCategory(level) {
  const i = els.iCat.value;
  const ii = els.iiCat.value;
  const iii = els.iiiCat.value;
  if (level === 1 && !i) { setStatus("请先选择要隐藏的一级分类。", "warn"); return; }
  if (level === 2 && !ii) { setStatus("请先选择要隐藏的二级分类。", "warn"); return; }
  if (level === 3 && !iii) { setStatus("请先选择要隐藏的三级分类。", "warn"); return; }

  const label = level === 1 ? i : level === 2 ? `${i} / ${ii}` : `${i} / ${ii} / ${iii}`;
  if (!confirm(`隐藏分类「${label}」？\n它将从下拉菜单中移除（已有记录仍会显示），可在“管理隐藏分类”中恢复。`))
    return;

  if (level === 1) {
    if (!hiddenCats.l1.includes(i)) hiddenCats.l1.push(i);
  } else if (level === 2) {
    hiddenCats.l2[i] = hiddenCats.l2[i] || [];
    if (!hiddenCats.l2[i].includes(ii)) hiddenCats.l2[i].push(ii);
  } else {
    hiddenCats.l3[i] = hiddenCats.l3[i] || {};
    hiddenCats.l3[i][ii] = hiddenCats.l3[i][ii] || [];
    if (!hiddenCats.l3[i][ii].includes(iii)) hiddenCats.l3[i][ii].push(iii);
  }

  try {
    setStatus("正在保存分类…");
    await saveCustomCats();
    resetForm();          // picks fresh visible defaults
    renderHiddenList();
    setStatus("已隐藏分类：" + label, "ok");
  } catch (e) {
    setStatus("分类保存失败：" + (e.message || e), "error");
  }
  fillCatFilters();
}

// Restore (un-hide) a category previously hidden. keys depend on level.
async function restoreCategory(level, i, ii, iii) {
  if (level === 1) {
    hiddenCats.l1 = hiddenCats.l1.filter((x) => x !== i);
  } else if (level === 2) {
    hiddenCats.l2[i] = (hiddenCats.l2[i] || []).filter((x) => x !== ii);
    if (!hiddenCats.l2[i].length) delete hiddenCats.l2[i];
  } else {
    if (hiddenCats.l3[i] && hiddenCats.l3[i][ii]) {
      hiddenCats.l3[i][ii] = hiddenCats.l3[i][ii].filter((x) => x !== iii);
      if (!hiddenCats.l3[i][ii].length) delete hiddenCats.l3[i][ii];
      if (!Object.keys(hiddenCats.l3[i]).length) delete hiddenCats.l3[i];
    }
  }
  try {
    setStatus("正在保存分类…");
    await saveCustomCats();
    rebuildLevel1();
    renderHiddenList();
    setStatus("已恢复分类。", "ok");
  } catch (e) {
    setStatus("分类保存失败：" + (e.message || e), "error");
  }
  fillCatFilters();
}

// Render the "管理隐藏分类" panel listing every hidden entry with a 恢复 button.
function renderHiddenList() {
  if (!els.hiddenList) return;
  const rows = [];
  for (const i of hiddenCats.l1) rows.push({ level: 1, i, label: i });
  for (const i in hiddenCats.l2)
    for (const ii of hiddenCats.l2[i]) rows.push({ level: 2, i, ii, label: `${i} / ${ii}` });
  for (const i in hiddenCats.l3)
    for (const ii in hiddenCats.l3[i])
      for (const iii of hiddenCats.l3[i][ii])
        rows.push({ level: 3, i, ii, iii, label: `${i} / ${ii} / ${iii}` });

  els.hiddenList.innerHTML = "";
  if (!rows.length) {
    els.hiddenList.innerHTML = '<p class="muted">暂无隐藏的分类。</p>';
    return;
  }
  for (const r of rows) {
    const row = document.createElement("div");
    row.className = "hidden-row";
    const span = document.createElement("span");
    span.textContent = r.label;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn btn-mini";
    btn.textContent = "恢复";
    btn.onclick = () => restoreCategory(r.level, r.i, r.ii, r.iii);
    row.appendChild(span);
    row.appendChild(btn);
    els.hiddenList.appendChild(row);
  }
}

/* --------------------------- Form ---------------------------------------- */
const CATEGORIES = window.CATEGORIES || {};

function defaultCategoryTriple() {
  // Time-based smart default (local time): 8:00–10:00 -> 早饭, otherwise 买菜.
  const now = new Date();
  const mins = now.getHours() * 60 + now.getMinutes();
  const morning = mins >= 8 * 60 && mins < 10 * 60;
  const want = { i: "日常生活", ii: "餐饮", iii: morning ? "早饭" : "买菜" };
  if (visL1().includes(want.i) &&
      visL2(want.i).includes(want.ii) &&
      visL3(want.i, want.ii).includes(want.iii)) {
    return want;
  }
  const i = visL1()[0] || "";
  const ii = visL2(i)[0] || "";
  const iii = visL3(i, ii)[0] || "";
  return { i, ii, iii };
}

// Signed-in user's email (Power Apps User().Email equivalent), lower-cased.
function userEmail() {
  const e = (account && (account.username || "")) || "";
  return e.toLowerCase();
}

// Role resolution without storing plaintext addresses. Each value is the
// SHA-256 (hex) of a lower-cased account address. Keep this list in sync when
// account aliases change.
const ROLE_EMAIL_HASHES = {
  owner: [
    "6bd18a1825288a14d4b239a32135d919bb1158cf58460f2daf51fe20a1d1b791",
    "b11d70d146cb32cdc2d83d053b5befeebce568086a9f354d203e48198f30a40a",
    "0f0d761cc77fbf0e3806878f76957257bfecd85be9e88cd29ec0c03d6dda46f4",
  ],
  celine: [
    "839440957fc89df2cfb73d9d320da416a60bdc447cff0b06e055f0896062554d",
    "036b5dd2ec1e598c993df9a7929271875f844296ed18da9b3c434061ceb42800",
  ],
};
let userRole = null;

async function hashEmail(email) {
  const bytes = new TextEncoder().encode(String(email || "").trim().toLowerCase());
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function resolveUserRole() {
  userRole = null;
  const email = userEmail();
  if (!email) return;
  try {
    const hash = await hashEmail(email);
    if (ROLE_EMAIL_HASHES.owner.includes(hash)) userRole = "owner";
    else if (ROLE_EMAIL_HASHES.celine.includes(hash)) userRole = "celine";
  } catch (e) {
    console.warn("resolveUserRole:", e);
  }
}

/* Smart default for the 备注 field on NEW records — ported from the Power Apps
 * Default formula. Recomputed whenever the categories change (add mode only). */
function computeNoteDefault(i, ii, iii) {
  const now = new Date();
  const mins = now.getHours() * 60 + now.getMinutes(); // minutes since midnight
  const t = (h, m) => h * 60 + m;
  const isOwner = userRole === "owner";
  const isCeline = userRole === "celine";

  if (mins >= t(7, 40) && mins <= t(9, 30) &&
      i === "南昌外派" && ii === "餐饮" && iii === "在外面吃")
    return "小朱早饭";
  if (mins >= t(6, 40) && mins <= t(9, 50) &&
      i === "日常生活" && ii === "餐饮" && iii === "早饭")
    return "小朱早饭";
  if (i === "南昌外派" && ii === "外派租房" && iii === "房租")
    return "江西国际汽车广场B栋房租900";
  if (i === "日常生活" && ii === "居家生活" && iii === "水电气")
    return "江宁淳化万科金域东方水费 电费 燃气费；马鞍山绿地3期3307水费 电费 燃气费";
  if (i === "日常生活" && ii === "居家住房" && iii === "物业费")
    return "马鞍山绿地3期3307物业费 20 年 月 - 20 年 月";
  if (i === "日常生活" && ii === "居家住房" && iii === "房租")
    return "江宁淳化万科金域东方房租";
  if (i === "南昌外派" && ii === "行车交通" && iii === "打车租车" && isOwner)
    return "小朱打车";
  if (i === "日常生活" && ii === "行车交通" && iii === "打车租车" && isCeline)
    return "小饶打车上班 下班";
  if (i === "南昌外派" && ii === "外派租房" && iii === "水电气")
    return "江西国际汽车广场B栋房水费 电费 ";
  return "";
}

// Grow the 备注 textarea to fit its content (no inner scrollbar).
function autoGrowNote() {
  if (!els.note) return;
  els.note.style.height = "auto";
  els.note.style.height = els.note.scrollHeight + "px";
}

// Apply the smart default to the 备注 input — only when adding a new record.
function applyNoteDefault() {
  if (els.editId.value) return; // editing: keep the record's own note
  els.note.value = computeNoteDefault(els.iCat.value, els.iiCat.value, els.iiiCat.value);
  autoGrowNote();
}

function resetForm() {
  els.form.reset();
  els.editId.value = "";
  els.date.value = todayStr();
  // Pre-select the first category at each level so you don't reselect every time.
  const d = defaultCategoryTriple();
  setCategoryValues(d.i, d.ii, d.iii);
  applyNoteDefault();
  els.formTitle.textContent = "添加记录";
  els.addBtn.textContent = "添加到列表";
  hide(els.cancelEditBtn);
  hide(els.deleteEditBtn);
  updateMedCatLock();
  formTouched = false;
}

async function onSubmitForm(e) {
  e.preventDefault();
  // Guard: never save before OneDrive data has finished loading. Otherwise the
  // in-memory buckets are still empty and persist() would overwrite the hot
  // file (this month) with just this one record. See loadRecords/persist.
  if (!spendingLoaded) {
    setStatus("数据尚未载入完成，请稍候再保存。", "warn");
    return;
  }
  const isEdit = !!els.editId.value;
  const rec = {
    id: els.editId.value || uuid(),
    i_cat: els.iCat.value,
    ii_cat: els.iiCat.value,
    iii_cat: els.iiiCat.value,
    amount: parseFloat(els.amount.value),
    date: els.date.value,
    note: els.note.value.trim(),
    createdBy: (account && (account.name || account.username)) || "",
    modified: new Date().toISOString(),
  };
  if (!rec.i_cat || !rec.ii_cat || !rec.iii_cat) {
    setStatus("请完整选择三级分类。", "warn");
    return;
  }
  if (!isEdit && (isHiddenL1(rec.i_cat) || isHiddenL2(rec.i_cat, rec.ii_cat) ||
      isHiddenL3(rec.i_cat, rec.ii_cat, rec.iii_cat))) {
    setStatus("所选分类已被隐藏，请重新选择。", "warn");
    return;
  }
  if (!isEdit && rec.i_cat === "日常生活" && rec.ii_cat === "看病" && rec.iii_cat === "看病") {
    setStatus("该分类由「看病」功能记录，请通过「看病」提交。", "warn");
    return;
  }

  // Snapshot both buckets for rollback if the save fails.
  const snapHot = currentRecords.slice();
  const snapCold = archiveRecords.slice();
  const cutoff = monthCutoff();

  let wasHot;
  if (isEdit) {
    // Remove the existing record from whichever bucket holds it.
    let idx = currentRecords.findIndex((r) => r.id === rec.id);
    if (idx >= 0) {
      wasHot = true;
      rec.createdBy = currentRecords[idx].createdBy || rec.createdBy; // preserve
      currentRecords.splice(idx, 1);
    } else {
      idx = archiveRecords.findIndex((r) => r.id === rec.id);
      if (idx >= 0) {
        wasHot = false;
        rec.createdBy = archiveRecords[idx].createdBy || rec.createdBy;
        archiveRecords.splice(idx, 1);
      } else {
        wasHot = isHotDate(rec.date, cutoff);
      }
    }
  }
  // Insert into the bucket the record now belongs to (by its date).
  (isHotDate(rec.date, cutoff) ? currentRecords : archiveRecords).push(rec);
  syncRecords();

  els.addBtn.disabled = true;
  render();
  const op = isEdit ? { type: "edit", rec, wasHot } : { type: "add", rec };
  const ok = await persist(op);
  els.addBtn.disabled = false;

  if (ok) {
    clearAuthRedirectState();
    resetForm();
    setStatus(isEdit ? "已保存修改。" : "已添加并保存。", "ok", 3000);
  } else {
    // Roll back the in-memory change so the table matches OneDrive.
    currentRecords = snapHot;
    archiveRecords = snapCold;
    syncRecords();
    render();
    // status already shows the save error
  }
}

function startEdit(id) {
  const r = records.find((x) => x.id === id);
  if (!r) return;
  els.editId.value = r.id;
  setCategoryValues(r.i_cat, r.ii_cat, r.iii_cat);
  els.amount.value = r.amount;
  els.date.value = r.date;
  els.note.value = r.note || "";
  els.formTitle.textContent = "编辑记录";
   els.addBtn.textContent = "保存修改";
   show(els.cancelEditBtn);
   show(els.deleteEditBtn);
   updateMedCatLock();
   switchTab("add");
  autoGrowNote();   // measure after the panel is visible
  window.scrollTo({ top: 0, behavior: "smooth" });
}

async function deleteRecord(id) {
  if (!spendingLoaded) {
    setStatus("数据尚未载入完成，请稍候再操作。", "warn");
    return false;
  }
  const r = records.find((x) => x.id === id);
  if (!r) return false;
  if (!confirm(`确定删除这条记录吗？\n${r.date} ${r.i_cat}/${r.ii_cat}/${r.iii_cat} ${fmtAmount(r.amount)}`))
    return false;
  const snapHot = currentRecords.slice();
  const snapCold = archiveRecords.slice();
  const wasHot = currentRecords.some((x) => x.id === id);
  if (wasHot) currentRecords = currentRecords.filter((x) => x.id !== id);
  else archiveRecords = archiveRecords.filter((x) => x.id !== id);
  syncRecords();
  render();
  const ok = await persist({ type: "delete", id, wasHot });
  if (!ok) {
    currentRecords = snapHot; // rollback
    archiveRecords = snapCold;
    syncRecords();
    render();
  }
  return ok;
}

/* --------------------------- Render table -------------------------------- */
const PAGE_LIMIT = 50;   // default rows shown when no date filter
let showAll = false;     // toggle to show all rows (no date filter)
let dateFilterOn = false; // whether the date filter is active
let catL1Val = "";        // selected 一级 filter ("" = 全部)
let catL2Val = "";        // selected 二级 filter
let catL3Val = "";        // selected 三级 filter
let searchText = "";      // text search (分类 + 备注)
let searchTimer = null;   // debounce timer for the search box
let spendingFilterActiveCount = 0; // active spending filters, shown on the toggle

// List filter panel (spending + income): collapsed to one row on phone portrait
// by default so the sticky controls do not eat the screen; desktop stays
// expanded. A manual toggle is remembered per browser tab, per list.
function listFilterDefaultOpen() {
  try {
    return !(window.matchMedia && window.matchMedia("(max-width: 640px) and (orientation: portrait)").matches);
  } catch { return true; }
}
function listFilterIsOpen(key) {
  try {
    const v = sessionStorage.getItem(key);
    if (v === "1") return true;
    if (v === "0") return false;
  } catch {}
  return listFilterDefaultOpen();
}
function listFilterLabel(open, activeCount) {
  if (open) return "收起筛选";
  return activeCount > 0 ? `筛选 (${activeCount})` : "筛选";
}
function listFilterApply(panel, btn, open, activeCount) {
  if (!panel || !btn) return;
  panel.classList.toggle("hidden", !open);
  btn.setAttribute("aria-expanded", open ? "true" : "false");
  btn.textContent = listFilterLabel(open, activeCount);
}
function listFilterSet(key, panel, btn, open, activeCount) {
  try { sessionStorage.setItem(key, open ? "1" : "0"); } catch {}
  listFilterApply(panel, btn, open, activeCount);
}

// Generic collapsible list-filter controller used by the secondary modules
// (理财/借还款/储值卡/Celine/生活提醒/看病/车辆保养/健康体重与血压). Each list
// gets its own remembered open state and active-filter count.
const listFilterRegistry = {};
function listFilterRegister(name, key, panelId, toggleId) {
  listFilterRegistry[name] = {
    key,
    panelId,
    toggleId,
    activeCount: 0,
    isOpen() { return listFilterIsOpen(key); },
    apply(open) {
      const panel = document.getElementById(panelId);
      const btn = document.getElementById(toggleId);
      listFilterApply(panel, btn, open, this.activeCount);
    },
    set(open) {
      const panel = document.getElementById(panelId);
      const btn = document.getElementById(toggleId);
      listFilterSet(key, panel, btn, open, this.activeCount);
    },
    sync() { this.apply(this.isOpen()); },
    init() {
      this.apply(this.isOpen());
      const btn = document.getElementById(toggleId);
      if (btn) btn.onclick = () => this.set(!this.isOpen());
    },
  };
  return listFilterRegistry[name];
}
function listFilterFor(name, activeCount) {
  const c = listFilterRegistry[name];
  if (!c) return;
  c.activeCount = activeCount;
  c.sync();
}
function listFilterInit(name) {
  const c = listFilterRegistry[name];
  if (c) c.init();
}

// Register the secondary list filter panels (called once at boot).
listFilterRegister("inv", "familyTrackerInvestFilterOpen", "invFilterPanel", "invFilterToggle");
listFilterRegister("brw", "familyTrackerBorrowFilterOpen", "brwFilterPanel", "brwFilterToggle");
listFilterRegister("svc", "familyTrackerCardsFilterOpen", "svcFilterPanel", "svcFilterToggle");
listFilterRegister("cel", "familyTrackerCelineFilterOpen", "celFilterPanel", "celFilterToggle");
listFilterRegister("rem", "familyTrackerRemindersFilterOpen", "remFilterPanel", "remFilterToggle");
listFilterRegister("med", "familyTrackerMedicalFilterOpen", "medFilterPanel", "medFilterToggle");
listFilterRegister("veh", "familyTrackerVehicleFilterOpen", "vehFilterPanel", "vehFilterToggle");
listFilterRegister("hw", "familyTrackerHealthWeightFilterOpen", "hwFilterPanel", "hwFilterToggle");
listFilterRegister("hb", "familyTrackerHealthBpFilterOpen", "hbFilterPanel", "hbFilterToggle");

const SPENDING_FILTER_OPEN_KEY = "familyTrackerSpendingFilterOpen";
function spendingFilterIsOpen() { return listFilterIsOpen(SPENDING_FILTER_OPEN_KEY); }
function spendingFilterApply(open) {
  listFilterApply(els.spendingFilterPanel, els.spendingFilterToggle, open, spendingFilterActiveCount);
}
function spendingFilterSet(open) {
  listFilterSet(SPENDING_FILTER_OPEN_KEY, els.spendingFilterPanel, els.spendingFilterToggle, open, spendingFilterActiveCount);
}
function initSpendingFilter() {
  spendingFilterApply(spendingFilterIsOpen());
}

// Fill a filter <select> with an "全部" (value="") option plus the given list,
// keeping `keep` selected if still present.
function fillFilterSelect(sel, options, keep) {
  sel.innerHTML = "";
  const all = document.createElement("option");
  all.value = "";
  all.textContent = "全部";
  sel.appendChild(all);
  for (const opt of options) {
    const o = document.createElement("option");
    o.value = opt;
    o.textContent = opt;
    sel.appendChild(o);
  }
  sel.value = options.includes(keep) ? keep : "";
}

// Rebuild the three category filter dropdowns from the current selection.
function fillCatFilters() {
  fillFilterSelect(els.catFilterL1, visL1(), catL1Val);
  catL1Val = els.catFilterL1.value;
  fillFilterSelect(els.catFilterL2, catL1Val ? visL2(catL1Val) : [], catL2Val);
  catL2Val = els.catFilterL2.value;
  fillFilterSelect(
    els.catFilterL3,
    catL1Val && catL2Val ? visL3(catL1Val, catL2Val) : [],
    catL3Val
  );
  catL3Val = els.catFilterL3.value;
}

function render() {
  const monthFilter = dateFilterOn && els.filterDate ? els.filterDate.value.slice(0, 7) : "";
  const anyFilter = dateFilterOn || catL1Val || searchText;
  const search = searchText.toLowerCase();
  const sorted = [...records].sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? 1 : -1;
    // Same day: newest-added (latest 修改时间) on top.
    return (b.modified || "") < (a.modified || "") ? -1
         : (b.modified || "") > (a.modified || "") ? 1 : 0;
  });

  // Apply filters (AND-combined). When any filter is active, show all matches;
  // otherwise limit to the latest PAGE_LIMIT (unless showAll).
  let view;
  let limited = false;
  if (anyFilter) {
    view = sorted.filter((r) => {
      if (monthFilter && (r.date || "").slice(0, 7) !== monthFilter) return false;
      if (catL1Val && r.i_cat !== catL1Val) return false;
      if (catL2Val && r.ii_cat !== catL2Val) return false;
      if (catL3Val && r.iii_cat !== catL3Val) return false;
      if (search) {
        const hay = `${r.i_cat || ""}|${r.ii_cat || ""}|${r.iii_cat || ""}|${r.note || ""}`.toLowerCase();
        if (!hay.includes(search)) return false;
      }
      return true;
    });
  } else if (showAll) {
    view = sorted;
  } else {
    view = sorted.slice(0, PAGE_LIMIT);
    limited = sorted.length > PAGE_LIMIT;
  }

  els.recordsBody.innerHTML = "";
  let prevDate = null;
  let dateBand = 0;   // alternates 0/1 each time the date changes
  for (const r of view) {
    if (r.date !== prevDate) { if (prevDate !== null) dateBand ^= 1; prevDate = r.date; }
    const tr = document.createElement("tr");
    tr.className = dateBand ? "date-band-b" : "date-band-a";
    tr.dataset.date = r.date || "";
    tr.innerHTML = `
      <td>${escapeHtml(fmtDateShort(r.date))}</td>
      <td>${escapeHtml(r.i_cat)}</td>
      <td>${escapeHtml(r.ii_cat)}</td>
      <td>${escapeHtml(r.iii_cat)}</td>
      <td class="num">${fmtAmount(r.amount)}</td>
      <td>${escapeHtml(r.note || "")}</td>
      <td class="actions"></td>`;
    const actions = tr.querySelector(".actions");
    const editB = document.createElement("button");
    editB.className = "btn btn-mini";
    editB.textContent = "编辑";
    editB.onclick = () => startEdit(r.id);
    actions.appendChild(editB);
    els.recordsBody.appendChild(tr);
  }

  // Count / status text
  const total = records.length;
  const daySum = view.reduce((s, r) => s + (Number(r.amount) || 0), 0);
  if (anyFilter) {
    els.recordCount.textContent = `${view.length} 条，合计 ${fmtAmount(daySum)}`;
  } else if (!archiveLoaded) {
    els.recordCount.textContent = `本月 ${total} 条`;
  } else if (showAll) {
    els.recordCount.textContent = `显示全部 ${total} 条`;
  } else {
    els.recordCount.textContent = limited
      ? `显示最近 ${view.length} 条（共 ${total} 条）`
      : `共 ${total} 条`;
  }

  // Button visibility
  els.clearFilterBtn.classList.toggle("hidden", !anyFilter);
  // Always offer 显示全部 while the archive is unloaded (that's what triggers
  // the history download); otherwise only when the recent view is truncated.
  els.showAllBtn.classList.toggle(
    "hidden", !!anyFilter || (archiveLoaded && !limited && !showAll)
  );
  els.showAllBtn.textContent =
    (archiveLoaded && showAll) ? "显示50条" : "显示全部";

  // Reflect active filter count on the sticky filter toggle.
  spendingFilterActiveCount =
    (dateFilterOn ? 1 : 0) + (catL1Val ? 1 : 0) + (searchText ? 1 : 0);
  spendingFilterApply(spendingFilterIsOpen());

  els.emptyHint.classList.toggle("hidden", view.length !== 0);
}

// Smooth-scroll the records table to the given YYYY-MM-DD: exact day if present,
// else the nearest earlier day in view, else the top. Aligns the target just
// below the sticky tabs + filter controls.
function scrollToDay(day) {
  if (!day) return;
  const rows = els.recordsBody.querySelectorAll("tr[data-date]");
  let target = null;
  for (const tr of rows) {
    const d = tr.dataset.date;
    if (d === day) { target = tr; break; }
    if (d <= day) { target = tr; break; } // rows are newest-first, so first <= day is nearest earlier
  }
  if (!target) target = rows[rows.length - 1] || null;
  if (!target) return;
  // Offset = height of everything stuck to the top (tabs + list controls).
  const tabs = document.querySelector("#spendingApp .tabs");
  const controls = document.querySelector("#tabList .list-controls");
  const offset = (tabs ? tabs.offsetHeight : 0) + (controls ? controls.offsetHeight : 0) + 6;
  const y = target.getBoundingClientRect().top + window.scrollY - offset;
  window.scrollTo({ top: Math.max(0, y), behavior: "smooth" });
}

/* First open of the page: jump to today's first spending row, leaving a little
   of the row above visible under the sticky header so it is clear there are
   more rows above. Runs only once per page load; later tab/mode switches use
   the normal scroll memory. */
let spendingTodayJumpPending = true;
let spendingTodayJumped = false;
const SPENDING_TODAY_PEEK_PX = 30;
// Rows are newest-first: today's first row, else the first row of the nearest
// earlier day, else null (empty list).
function spendingTodayTargetRow() {
  if (!els.recordsBody) return null;
  const rows = els.recordsBody.querySelectorAll("tr[data-date]");
  const today = todayStr();
  let fallback = null;
  for (const tr of rows) {
    const d = tr.dataset.date || "";
    if (d === today) return tr;
    if (!fallback && d && d < today) fallback = tr;
  }
  return fallback;
}
function spendingStickyTopHeight() {
  const topbar = document.querySelector(".topbar");
  const modebar = document.querySelector(".mode-bar");
  const tabs = document.querySelector("#spendingApp > .tabs");
  const controls = document.querySelector("#tabList .list-controls");
  return (topbar ? topbar.offsetHeight : 0) + (modebar ? modebar.offsetHeight : 0) +
    (tabs ? tabs.offsetHeight : 0) + (controls ? controls.offsetHeight : 0);
}
// Consumes the pending flag. Returns true when the list has rows to jump to.
function scrollSpendingToTodayOnce() {
  spendingTodayJumpPending = false;
  spendingTodayJumped = true;
  const row = spendingTodayTargetRow();
  if (!row) {
    tabScrollRestorePosition(0);
    return false;
  }
  // Only leave the peek room when there actually is a row above to reveal.
  const peek = row.previousElementSibling ? SPENDING_TODAY_PEEK_PX : 0;
  const y = row.getBoundingClientRect().top + tabScrollPosition() -
    spendingStickyTopHeight() - peek;
  tabScrollRestorePosition(Math.max(0, y));
  return true;
}

// Format a YYYY-MM-DD date as YY/MM/DD (e.g. 2026-07-28 -> 26/07/28).
function fmtDateShort(d) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(d || "");
  return m ? `${m[1].slice(2)}/${m[2]}/${m[3]}` : (d || "");
}

function escapeHtml(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/* --------------------------- Analytics chart ---------------------------- */
// Power BI-ish palette. 人情往来 gets the magenta accent like the reference.
const CHART_BLUE = "#118DFF";
const CHART_MAGENTA = "#E23DA8";
const PIE_COLORS = [
  "#118DFF", "#12239E", "#E23DA8", "#6B007B", "#E66C37",
  "#F2C80F", "#3599B8", "#26890D", "#D64550", "#8AD4EB",
  "#9B57D3", "#FE9666", "#A66999", "#4A588A",
];
const ACCENT_L1 = { "人情往来": CHART_MAGENTA };

let chartAgg = null;     // cached { year, total, l1: [{name,val,l2:[{name,val,l3:[...]}]}] }
let chartYearVal = null; // selected year for the spending chart

// Distinct years present in the records (descending).
function spendYears() {
  const s = new Set();
  for (const r of records) if (r.date && r.date.length >= 4) s.add(r.date.slice(0, 4));
  return [...s].sort().reverse();
}

// Aggregate the selected year's records by level-1, level-2 and level-3.
// Shape: { year, total, l1: [{ name, val, l2: [{ name, val, l3: [{ name, val }] }] }] }
function yearAgg() {
  const year = chartYearVal || String(new Date().getFullYear());
  const l1map = new Map();
  let total = 0;
  for (const r of records) {
    if (!r.date || r.date.slice(0, 4) !== year) continue;
    const amt = Number(r.amount) || 0;
    total += amt;
    let e = l1map.get(r.i_cat);
    if (!e) { e = { name: r.i_cat, val: 0, l2: new Map() }; l1map.set(r.i_cat, e); }
    e.val += amt;
    let e2 = e.l2.get(r.ii_cat);
    if (!e2) { e2 = { name: r.ii_cat, val: 0, l3: new Map() }; e.l2.set(r.ii_cat, e2); }
    e2.val += amt;
    const k3 = r.iii_cat || "";
    e2.l3.set(k3, (e2.l3.get(k3) || 0) + amt);
  }
  const sortSlices = (m) => [...m.entries()]
    .map(([name, val]) => ({ name, val }))
    .sort((a, b) => b.val - a.val);
  const l1 = [...l1map.values()].map((e) => ({
    name: e.name,
    val: e.val,
    l2: [...e.l2.values()].map((e2) => ({
      name: e2.name,
      val: e2.val,
      l3: sortSlices(e2.l3),
    })).sort((a, b) => b.val - a.val),
  })).sort((a, b) => b.val - a.val);
  return { year, total, l1 };
}

let selectedL1 = null;    // selected level-1 category name
let drillL2 = null;       // expanded level-2 category name (null = collapsed)

function chartSelectedEntry() {
  if (!chartAgg || !chartAgg.l1.length) return null;
  const found = chartAgg.l1.find((e) => e.name === selectedL1);
  if (found) return found;
  selectedL1 = chartAgg.l1[0].name;
  drillL2 = null;
  return chartAgg.l1[0];
}

function renderChart() {
  // Populate the year selector (defaults to the current year if present).
  const years = spendYears();
  const cur = String(new Date().getFullYear());
  if (!chartYearVal || !years.includes(chartYearVal)) {
    chartYearVal = years.includes(cur) ? cur : (years[0] || cur);
  }
  els.chartYear.innerHTML = "";
  for (const y of years) {
    const o = document.createElement("option");
    o.value = y; o.textContent = y + " 年"; if (y === chartYearVal) o.selected = true;
    els.chartYear.appendChild(o);
  }

  chartAgg = yearAgg();
  els.chartYearTitle.textContent = chartAgg.year + " 年度家庭支出";
  els.chartTotal.textContent = fmtAmount(chartAgg.total);

  const has = chartAgg.l1.length > 0;
  els.chartEmpty.classList.toggle("hidden", has);
  if (!has) {
    selectedL1 = null; drillL2 = null;
    els.barChart.innerHTML = "";
    els.pieChart.style.background = "";
    els.pieLegend.innerHTML = "";
    els.pieTitle.textContent = "分类明细";
    renderChartDrillDetails();
    return;
  }
  chartSelectedEntry();
  buildBars();
  buildPie();
}

// Static HTML/CSS column chart of level-1 totals. Every column can be clicked
// (no top-3 limit); the selected one drives the pie and the drill-down table.
function buildBars() {
  const data = chartAgg.l1;
  const max = Math.max(...data.map((d) => d.val), 1);
  els.barChart.innerHTML = "";
  data.forEach((d) => {
    const active = d.name === selectedL1;
    const col = document.createElement("div");
    col.className = "bar-col" + (active ? " active" : "");
    col.dataset.l1 = d.name;
    col.setAttribute("role", "button");
    col.setAttribute("tabindex", "0");
    col.setAttribute("aria-pressed", active ? "true" : "false");
    const color = ACCENT_L1[d.name] || CHART_BLUE;
    col.innerHTML =
      `<div class="bar-val">${fmtInt(d.val)}</div>` +
      `<div class="bar-track"><div class="bar-fill" style="height:${(d.val / max) * 100}%;background:${color}"></div></div>` +
      `<div class="bar-name">${escapeHtml(d.name)}</div>`;
    const select = () => {
      if (selectedL1 === d.name) return;
      selectedL1 = d.name;
      drillL2 = null;
      highlightBars();
      buildPie();
    };
    col.onclick = select;
    col.onkeydown = (ev) => {
      if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); select(); }
    };
    els.barChart.appendChild(col);
  });
}

function highlightBars() {
  const cols = els.barChart.querySelectorAll(".bar-col");
  cols.forEach((c) => {
    const on = c.dataset && c.dataset.l1 === selectedL1;
    c.classList.toggle("active", on);
    c.setAttribute("aria-pressed", on ? "true" : "false");
  });
}

// Static pie via CSS conic-gradient + DOM legend, for the selected level-1
// category. Legend rows are clickable: clicking a level-2 row expands/collapses
// its level-3 totals in the detail table below.
function buildPie() {
  const entry = chartSelectedEntry();
  els.pieTitle.textContent = entry ? (entry.name + " 明细") : "分类明细";
  if (!entry) {
    els.pieChart.style.background = "";
    els.pieLegend.innerHTML = "";
    renderChartDrillDetails();
    return;
  }
  const slices = entry.l2;
  const sum = slices.reduce((s, x) => s + x.val, 0) || 1;

  const stops = [];
  let acc = 0;
  slices.forEach((s, k) => {
    const col = PIE_COLORS[k % PIE_COLORS.length];
    const from = (acc / sum) * 100;
    acc += s.val;
    const to = (acc / sum) * 100;
    stops.push(`${col} ${from}% ${to}%`);
  });
  els.pieChart.style.background = `conic-gradient(${stops.join(",")})`;

  els.pieLegend.innerHTML = "";
  slices.forEach((s, k) => {
    const col = PIE_COLORS[k % PIE_COLORS.length];
    const pct = ((s.val / sum) * 100).toFixed(0);
    const expanded = drillL2 === s.name;
    const row = document.createElement("button");
    row.type = "button";
    row.className = "legend-row inc-group-row" + (expanded ? " active" : "");
    row.dataset.l2 = s.name;
    row.setAttribute("aria-expanded", expanded ? "true" : "false");
    row.title = expanded ? "点击收起三级分类" : "点击查看三级分类";
    row.innerHTML =
      `<span class="legend-dot" style="background:${col}"></span>` +
      `<span class="legend-name">${escapeHtml(s.name)}</span>` +
      `<span class="legend-val">${fmtInt(s.val)} (${pct}%)</span>`;
    row.onclick = () => {
      drillL2 = drillL2 === s.name ? null : s.name;
      buildPie();
    };
    els.pieLegend.appendChild(row);
  });
  if (sum) {
    const totalRow = document.createElement("div");
    totalRow.className = "legend-row inc-group-total";
    totalRow.innerHTML =
      `<span class="legend-dot inc-group-total-dot"></span>` +
      `<span class="legend-name">合计</span>` +
      `<span class="legend-val">${fmtInt(entry.val)}</span>`;
    els.pieLegend.appendChild(totalRow);
  }
  renderChartDrillDetails();
}

// Drill-down table under the charts: every level-2 category of the selected
// level-1 category with its total; clicking a level-2 row expands its level-3
// category totals.
function renderChartDrillDetails() {
  const box = els.chartDrillDetails;
  if (!box) return;
  box.innerHTML = "";
  const entry = chartSelectedEntry();
  if (!entry || !entry.l2.length) { box.classList.add("hidden"); return; }
  box.classList.remove("hidden");

  const head = document.createElement("div");
  head.className = "inc-group-details-head";
  head.innerHTML =
    `<h3>${escapeHtml(entry.name)} · 二级分类</h3>` +
    `<span class="muted">合计 ${fmtAmount(entry.val)}</span>`;
  box.appendChild(head);

  const wrap = document.createElement("div");
  wrap.className = "table-wrap";
  const table = document.createElement("table");
  table.className = "stk-pnl-details-table inc-group-details-table";
  const thead = document.createElement("thead");
  thead.innerHTML = `<tr><th>二级分类</th><th class="num">总金额</th><th class="num">占本类比例</th></tr>`;
  table.appendChild(thead);
  const tbody = document.createElement("tbody");

  entry.l2.forEach((s2) => {
    const expanded = drillL2 === s2.name;
    const pct = entry.val ? ((s2.val / entry.val) * 100).toFixed(1) : "—";
    const tr = document.createElement("tr");
    tr.className = "sp-drill-row" + (expanded ? " active" : "");
    tr.dataset.l2 = s2.name;
    tr.setAttribute("role", "button");
    tr.setAttribute("tabindex", "0");
    tr.setAttribute("aria-expanded", expanded ? "true" : "false");
    tr.title = expanded ? "点击收起三级分类" : "点击查看三级分类";
    tr.innerHTML =
      `<td><span class="sp-drill-caret">${expanded ? "▾" : "▸"}</span>${escapeHtml(s2.name)}</td>` +
      `<td class="num">${fmtAmount(s2.val)}</td>` +
      `<td class="num">${pct === "—" ? pct : pct + "%"}</td>`;
    const toggle = () => {
      drillL2 = drillL2 === s2.name ? null : s2.name;
      buildPie();
    };
    tr.onclick = toggle;
    tr.onkeydown = (ev) => {
      if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); toggle(); }
    };
    tbody.appendChild(tr);

    if (expanded) {
      s2.l3.forEach((s3) => {
        const pct3 = s2.val ? ((s3.val / s2.val) * 100).toFixed(1) : "—";
        const tr3 = document.createElement("tr");
        tr3.className = "sp-drill-l3-row";
        tr3.innerHTML =
          `<td class="sp-drill-l3-name">${escapeHtml(s3.name || "（未分类）")}</td>` +
          `<td class="num">${fmtAmount(s3.val)}</td>` +
          `<td class="num">${pct3 === "—" ? pct3 : pct3 + "%"}</td>`;
        tbody.appendChild(tr3);
      });
    }
  });

  const totalTr = document.createElement("tr");
  totalTr.className = "inc-group-detail-total";
  totalTr.innerHTML =
    `<td>合计</td>` +
    `<td class="num">${fmtAmount(entry.val)}</td>` +
    `<td class="num">${entry.val ? "100.0%" : "—"}</td>`;
  tbody.appendChild(totalTr);
  table.appendChild(tbody);
  wrap.appendChild(table);
  box.appendChild(wrap);
}

function fmtInt(n) { return groupBy4(Math.round(Number(n) || 0)); }

/* --------------------------- Tabs ---------------------------------------- */
/* Per-module, per-tab scroll memory. All tabs share the single window scroll
   container, so without this switching tabs keeps the previous tab's offset.
   Stored in sessionStorage so it survives reloads within the same tab. */
const TAB_SCROLL_KEY = "familyTrackerTabScroll";
let tabScrollRestoreToken = 0;
let tabScrollAnchorRoot = null;
let tabScrollAnchorValue = "";
function tabScrollLoad() {
  try { return JSON.parse(sessionStorage.getItem(TAB_SCROLL_KEY) || "{}") || {}; } catch { return {}; }
}
function tabScrollRoot() {
  return document.scrollingElement || document.documentElement;
}
function tabScrollPosition() {
  const root = tabScrollRoot();
  return Math.max(0, Math.round(window.scrollY || window.pageYOffset || root.scrollTop || 0));
}
function tabScrollSave(key) {
  try {
    const state = tabScrollLoad();
    state[key] = tabScrollPosition();
    sessionStorage.setItem(TAB_SCROLL_KEY, JSON.stringify(state));
  } catch {}
}
function saveCurrentTabScroll() {
  const key = currentModuleTabKey(mode);
  if (key && SCROLL_MEMORY_TABS.has(key.split(":")[1])) tabScrollSave(key);
}
function tabScrollRestorePosition(pos) {
  const token = ++tabScrollRestoreToken;
  const root = tabScrollRoot();
  if (!tabScrollAnchorRoot && root && root.style) {
    tabScrollAnchorRoot = root;
    tabScrollAnchorValue = root.style.overflowAnchor || "";
    root.style.overflowAnchor = "none";
  }
  const apply = () => {
    if (token !== tabScrollRestoreToken) return;
    const viewport = window.innerHeight || document.documentElement.clientHeight || 0;
    const max = Math.max(0, (root.scrollHeight || 0) - viewport);
    const top = Math.min(Math.max(0, Number(pos) || 0), max);
    root.scrollTop = top;
    window.scrollTo({ top, behavior: "auto" });
  };
  const finish = () => {
    if (token !== tabScrollRestoreToken) return;
    apply();
    if (tabScrollAnchorRoot && tabScrollAnchorRoot.style) {
      tabScrollAnchorRoot.style.overflowAnchor = tabScrollAnchorValue;
    }
    tabScrollAnchorRoot = null;
    tabScrollAnchorValue = "";
  };
  // Apply immediately, then twice after layout. Async renderers call this
  // again when they finish; the token prevents an old tab from moving a new one.
  apply();
  requestAnimationFrame(() => {
    apply();
    requestAnimationFrame(finish);
  });
}
function tabScrollRestore(key) {
  const state = tabScrollLoad();
  const pos = Object.prototype.hasOwnProperty.call(state, key) ? state[key] : 0;
  tabScrollRestorePosition(pos);
}
function currentSpendingTab() {
  const tabs = { add: els.tabAdd, list: els.tabList, chart: els.tabChart, settings: els.tabSettings };
  for (const k in tabs) if (tabs[k] && !tabs[k].classList.contains("hidden")) return k;
  return "list";
}
// The add/edit form always starts at the top; only these tabs remember scroll.
const SCROLL_MEMORY_TABS = new Set(["list", "chart", "settings"]);
function switchTab(name) {
  const prev = currentSpendingTab();
  if (mode === "spending" && prev !== name && SCROLL_MEMORY_TABS.has(prev)) {
    tabScrollSave("spending:" + prev);
  }
  const tabs = {
    add: { panel: els.tabAdd, btn: els.tabAddBtn },
    list: { panel: els.tabList, btn: els.tabListBtn },
    chart: { panel: els.tabChart, btn: els.tabChartBtn },
    settings: { panel: els.tabSettings, btn: els.tabSettingsBtn },
  };
  for (const k in tabs) {
    const active = k === name;
    if (tabs[k].panel) tabs[k].panel.classList.toggle("hidden", !active);
    if (tabs[k].btn) tabs[k].btn.classList.toggle("active", active);
  }
  if (name === "chart") {
    ensureArchive().then(() => {
      renderChart();
      if (mode === "spending" && currentSpendingTab() === "chart") {
        tabScrollRestore("spending:chart");
      }
    });
  }
  if (name === "settings") {
    renderHiddenList();
    renderFeishuIgnoreList();
    getToken().then(loadFeishuMailSettings).catch((e) => console.warn("feishu mail settings:", e));
  }
  if (mode === "spending") {
    if (name === "list" && spendingTodayJumpPending && spendingLoaded &&
        scrollSpendingToTodayOnce()) {
      // first open: jump to today's first row instead of restoring the top
    }
    else if (SCROLL_MEMORY_TABS.has(name)) tabScrollRestore("spending:" + name);
    else if (prev !== name) tabScrollRestorePosition(0);
  }
}

/* --------------------------- Wire up ------------------------------------- */
function wireEvents() {
  els.loginBtn.onclick = login;
  els.loginBtn2.onclick = login;
  els.logoutBtn.onclick = logout;
  els.form.addEventListener("submit", onSubmitForm);
  // Any user edit (category/amount/note/date) marks the form dirty so the
  // async data load won't reset it out from under them.
  const markFormTouched = () => { formTouched = true; setDirty(true); };
  els.form.addEventListener("input", markFormTouched);
  els.form.addEventListener("change", markFormTouched);
  els.appView.addEventListener("input", trackActiveTrackerForm);
  els.appView.addEventListener("change", trackActiveTrackerForm);
  els.appView.addEventListener("click", (event) => {
    if (["cancelEditBtn", "incCancelBtn", "stkCancelBtn", "medCancelBtn", "celCancelBtn",
      "brwCancelBtn", "invCancelBtn", "remCancelBtn", "svcCancelBtn", "vehCancelBtn",
      "hwCancelBtn", "hbCancelBtn", "hpCancelBtn"].includes(event.target && event.target.id)) clearAuthRedirectState();
  });
  els.note.addEventListener("input", autoGrowNote);
  els.cancelEditBtn.onclick = () => { clearAuthRedirectState(); resetForm(); };
  els.deleteEditBtn.onclick = async () => {
    const id = els.editId.value;
    if (!id) return;
    if (await deleteRecord(id)) { clearAuthRedirectState(); resetForm(); switchTab("list"); }
  };

  els.tabAddBtn.onclick = () => switchTab("add");
  els.tabListBtn.onclick = () => switchTab("list");
  if (els.spendingFilterToggle && els.spendingFilterPanel) {
    initSpendingFilter();
    els.spendingFilterToggle.onclick = () => {
      spendingFilterSet(els.spendingFilterPanel.classList.contains("hidden"));
    };
  }
  if (els.tabChartBtn) els.tabChartBtn.onclick = () => switchTab("chart");
  if (els.tabSettingsBtn) els.tabSettingsBtn.onclick = () => switchTab("settings");
  wireFeishuMailSettings();
  if (els.chartYear) els.chartYear.onchange = () => { chartYearVal = els.chartYear.value; renderChart(); };

  els.addICat.onclick = () => addCategory(1);
  els.addIICat.onclick = () => addCategory(2);
  els.addIIICat.onclick = () => addCategory(3);

  if (els.hideICat) els.hideICat.onclick = () => hideCategory(1);
  if (els.hideIICat) els.hideIICat.onclick = () => hideCategory(2);
  if (els.hideIIICat) els.hideIIICat.onclick = () => hideCategory(3);

  els.filterDate.addEventListener("change", async () => {
    dateFilterOn = true; showAll = false;
    await ensureArchive();
    render();
    els.filterDate.blur();               // release focus so the closing picker doesn't yank the page to the top input
    const day = els.filterDate.value;
    requestAnimationFrame(() =>
      requestAnimationFrame(() => scrollToDay(day)) // run after the picker's focus-scroll settles
    );
  });
  els.searchInput.addEventListener("input", () => {
    // Debounce: wait for a typing pause before loading the archive / re-rendering.
    clearTimeout(searchTimer);
    searchTimer = setTimeout(async () => {
      searchText = els.searchInput.value.trim();
      if (searchText) { showAll = false; await ensureArchive(); }
      render();
    }, 300);
  });
  els.catFilterL1.addEventListener("change", async () => {
    catL1Val = els.catFilterL1.value; catL2Val = ""; catL3Val = "";
    fillCatFilters();
    if (catL1Val) { showAll = false; await ensureArchive(); }
    render();
  });
  els.catFilterL2.addEventListener("change", async () => {
    catL2Val = els.catFilterL2.value; catL3Val = "";
    fillCatFilters();
    await ensureArchive();
    render();
  });
  els.catFilterL3.addEventListener("change", async () => {
    catL3Val = els.catFilterL3.value;
    await ensureArchive();
    render();
  });
  els.clearFilterBtn.onclick = () => {
    clearTimeout(searchTimer);
    dateFilterOn = false;
    els.filterDate.value = todayStr();
    searchText = ""; els.searchInput.value = "";
    catL1Val = ""; catL2Val = ""; catL3Val = "";
    fillCatFilters();
    render();
  };
  els.showAllBtn.onclick = async () => {
    if (!archiveLoaded) { await ensureArchive(); showAll = true; }
    else { showAll = !showAll; }
    render();
  };
}

/* ========================================================================= *
 *                           INCOME  MODULE                                  *
 * ========================================================================= */
let mode = "spending";          // "spending" | "income"
let incomeRecords = [];
let incEtag = null;
let incomeLoaded = false;
let incDriveBase = null;
let incMeta = { cats: { custom: [], hidden: [] }, payees: { custom: [], hidden: [] } };
let incEtagMeta = null;
let incShowAll = false;
let incFilterOn = false;
// Multi-select filter state (OR within each, AND across the three).
let incSelYears = new Set();
let incSelCats = new Set();
let incSelPayees = new Set();
let incFilterActiveCount = 0; // active income filters, shown on the toggle
const INCOME_FILTER_OPEN_KEY = "familyTrackerIncomeFilterOpen";
function incFilterIsOpen() { return listFilterIsOpen(INCOME_FILTER_OPEN_KEY); }
function incFilterApply(open) {
  listFilterApply(els.incFilterPanel, els.incFilterToggle, open, incFilterActiveCount);
}
function incFilterSet(open) {
  listFilterSet(INCOME_FILTER_OPEN_KEY, els.incFilterPanel, els.incFilterToggle, open, incFilterActiveCount);
}
function initIncomeFilter() {
  incFilterApply(incFilterIsOpen());
}
let incTab = "add";
let incChartYearVal = null;

// The nine money fields, in form order (used for reset / gather).
const INC_MONEY = [
  "incBase", "incOvertime", "incBonus", "incOther",
  "incSocial", "incFund", "incTax", "incGross", "incNet",
];

function incNormMeta(d) {
  d = (d && typeof d === "object") ? d : {};
  const arr = (x) => (Array.isArray(x) ? x.slice() : []);
  const cats = (d.cats && typeof d.cats === "object") ? d.cats : {};
  const pay = (d.payees && typeof d.payees === "object") ? d.payees : {};
  return {
    cats: { custom: arr(cats.custom), hidden: arr(cats.hidden) },
    payees: { custom: arr(pay.custom), hidden: arr(pay.hidden) },
  };
}
function incMergeMeta(target, src) {
  src = incNormMeta(src);
  const uni = (t, s) => { for (const x of s) if (!t.includes(x)) t.push(x); };
  uni(target.cats.custom, src.cats.custom);
  uni(target.cats.hidden, src.cats.hidden);
  uni(target.payees.custom, src.payees.custom);
  uni(target.payees.hidden, src.payees.hidden);
}

// Visible option lists (base + custom, minus hidden).
function incVisTitles() {
  const all = INCOME_BASE_TITLES.concat(incMeta.cats.custom.filter((x) => !INCOME_BASE_TITLES.includes(x)));
  return all.filter((x) => !incMeta.cats.hidden.includes(x));
}
function incVisPayees() {
  const all = INCOME_BASE_PAYEES.concat(incMeta.payees.custom.filter((x) => !INCOME_BASE_PAYEES.includes(x)));
  return all.filter((x) => !incMeta.payees.hidden.includes(x));
}

// Build one custom checkbox-dropdown into `container`. `selected` is a live Set
// mutated on toggle; `onChange` re-renders the table. Selection persists across
// rebuilds (the Set is owned by the caller). Panels are mutually exclusive and
// close on outside-click (handled by a single document listener installed once).
function buildMultiDropdown(container, values, selected, placeholder, noun, onChange) {
  container.innerHTML = "";
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "ms-toggle";
  const panel = document.createElement("div");
  panel.className = "ms-panel hidden";

  const refreshLabel = () => {
    const n = selected.size;
    if (n === 0) toggle.textContent = placeholder;
    else if (n === 1) toggle.textContent = [...selected][0];
    else toggle.textContent = `${noun}(${n})`;
  };
  refreshLabel();

  for (const v of values) {
    const lab = document.createElement("label");
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = selected.has(v);
    cb.addEventListener("change", () => {
      if (cb.checked) selected.add(v); else selected.delete(v);
      refreshLabel();
      onChange();
    });
    const span = document.createElement("span");
    span.textContent = v;
    lab.appendChild(cb); lab.appendChild(span);
    panel.appendChild(lab);
  }

  toggle.addEventListener("click", (e) => {
    e.stopPropagation();
    const willOpen = panel.classList.contains("hidden");
    // Close any other open panel first.
    document.querySelectorAll(".ms-panel").forEach((p) => p.classList.add("hidden"));
    panel.classList.toggle("hidden", !willOpen);
  });

  container.appendChild(toggle);
  container.appendChild(panel);
}

// Install the one-time outside-click handler that closes any open ms-panel.
let incMsOutsideBound = false;
function incBindMsOutsideClose() {
  if (incMsOutsideBound) return;
  incMsOutsideBound = true;
  document.addEventListener("click", (e) => {
    if (!e.target.closest || !e.target.closest(".ms-dd")) {
      document.querySelectorAll(".ms-panel").forEach((p) => p.classList.add("hidden"));
    }
  });
}

// (Re)build the 年 / 分类 / 收款人 multi-select filter dropdowns on the income
// list. Option lists = visible options ∪ values actually present in records
// (year uses incYears()). Prune selections whose value no longer exists.
function incFillFilterSelects() {
  if (!els.incFilterCat || !els.incFilterPayee || !els.incFilterYear) return;
  incBindMsOutsideClose();
  const rows = incListRows();
  const union = (visible, field) => {
    const set = new Set(visible);
    for (const r of rows) { const v = r[field]; if (v) set.add(v); }
    return [...set].sort((a, b) => String(a).localeCompare(String(b), "zh"));
  };
  // Years: include stock-record years even before stock data is loaded, so a
  // year filter is never pruned away while waiting for the list to refresh.
  const years = incYears(rows.concat(incChartStockReady ? [] : stkRealizedRowsSafe()));
  const cats = union(incVisTitles(), "title");
  const payees = union(incVisPayees(), "payee");
  const prune = (sel, valid) => { for (const v of [...sel]) if (!valid.includes(v)) sel.delete(v); };
  prune(incSelYears, years);
  prune(incSelCats, cats);
  prune(incSelPayees, payees);
  buildMultiDropdown(els.incFilterYear, years, incSelYears, "全部年份", "年份", incRenderTable);
  buildMultiDropdown(els.incFilterCat, cats, incSelCats, "全部分类", "分类", incRenderTable);
  buildMultiDropdown(els.incFilterPayee, payees, incSelPayees, "全部收款人", "收款人", incRenderTable);
}

/* ------------------------- Income Graph I/O ------------------------------ */
async function incResolveFolder(token) {
  if (incDriveBase) return;
  const sid = encodeShareUrl(INCOME_FOLDER_SHARE_URL);
  const res = await fetch(
    `${GRAPH}/shares/${sid}/driveItem?$select=id,parentReference`,
    { headers: { Authorization: "Bearer " + token } }
  );
  if (!res.ok) throw new Error("无法访问收入文件夹：" + res.status + " " + (await res.text()));
  const item = await res.json();
  const driveId = item.parentReference && item.parentReference.driveId;
  incDriveBase = `${GRAPH}/drives/${driveId}/items/${item.id}`;
}
function incFileUrls(name) {
  return {
    content: `${incDriveBase}:/${name}:/content`,
    meta: `${incDriveBase}:/${name}?$select=id,eTag`,
  };
}
async function incReadETag(token, name) {
  const { meta } = incFileUrls(name);
  const res = await fetch(meta, { headers: { Authorization: "Bearer " + token } });
  if (!res.ok) return null;
  const item = await res.json();
  return item.eTag || null;
}
async function incReadJson(token, name) {
  const { content } = incFileUrls(name);
  const res = await fetch(content, { headers: { Authorization: "Bearer " + token } });
  if (res.status === 404) return { data: null, etag: null, exists: false };
  if (!res.ok) throw new Error("载入失败(" + name + ")：" + res.status);
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  const etag = res.headers.get("ETag") || (await incReadETag(token, name));
  return { data, etag, exists: true };
}
// PUT with optimistic concurrency (If-Match + 412 merge-retry).
async function incWriteJson(token, name, getData, etag, applyOnConflict) {
  const { content } = incFileUrls(name);
  for (let attempt = 0; attempt < 4; attempt++) {
    const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
    if (etag) headers["If-Match"] = etag;
    const data = getData();
    const body = "\uFEFF" + JSON.stringify(data);
    const res = await fetch(content, { method: "PUT", headers, body });
    if (res.ok) {
      const item = await res.json();
      const newEtag = item.eTag || (await incReadETag(token, name));
      // Keep the income records cache fresh so the next session hits it.
      if (name === INCOME_RECORDS_FILE) {
        idbSet(INCOME_RECORDS_FILE, newEtag, (data && data.records) || []);
      }
      return newEtag;
    }
    if (res.status === 412 && applyOnConflict) {
      setStatus("有人同时更新了收入数据，正在合并…", "warn");
      const fresh = await incReadJson(token, name);
      applyOnConflict(fresh.data);
      etag = fresh.etag;
      incRender();
      continue;
    }
    throw new Error("保存失败(" + name + ")：" + res.status + " " + (await res.text()));
  }
  throw new Error("保存冲突，重试多次仍失败(" + name + ")。");
}

/* --------------------------- Income load --------------------------------- */
async function incLoad() {
  if (incomeLoaded) return;
  setStatus("正在载入收入数据…");
  const token = await getToken();
  await incResolveFolder(token);
  const m = await incReadJson(token, INCOME_META_FILE);
  incMeta = incNormMeta(m.data);
  incEtagMeta = m.etag;

  // Records: use the IndexedDB cache when the server eTag is unchanged (skips
  // the records download entirely); otherwise download and refresh the cache.
  const liveEtag = await incReadETag(token, INCOME_RECORDS_FILE);
  const cached = liveEtag ? await idbGet(INCOME_RECORDS_FILE) : null;
  if (cached && cached.etag === liveEtag && Array.isArray(cached.records)) {
    incomeRecords = cached.records;
    incEtag = liveEtag;
  } else {
    const r = await incReadJson(token, INCOME_RECORDS_FILE);
    incomeRecords = (r.data && Array.isArray(r.data.records)) ? r.data.records : [];
    incEtag = r.etag;
    if (r.exists && r.etag) idbSet(INCOME_RECORDS_FILE, r.etag, incomeRecords);
  }
  incomeLoaded = true;
  incInitForm();
  incRender();
  incRenderHidden();
  setStatus("已载入 " + incomeRecords.length + " 条收入记录。", "ok", 2000);
}

async function incSaveMeta() {
  const token = await getToken();
  incEtagMeta = await incWriteJson(
    token, INCOME_META_FILE, () => incMeta, incEtagMeta,
    (fresh) => { incMergeMeta(incMeta, fresh); }
  );
}

// Apply one add/edit/delete op to a records list (by id).
function incApplyOp(list, op) {
  const out = list.slice();
  const idx = (id) => out.findIndex((r) => r.id === id);
  if (op.type === "delete") {
    const i = idx(op.id); if (i >= 0) out.splice(i, 1);
    return out;
  }
  const i = idx(op.rec.id);
  if (i >= 0) out[i] = op.rec; else out.push(op.rec);
  return out;
}

async function incPersist(op) {
  setStatus("正在保存收入…");
  const token = await getToken();
  incEtag = await incWriteJson(
    token, INCOME_RECORDS_FILE, () => ({ records: incomeRecords }), incEtag,
    (fresh) => {
      const list = (fresh && Array.isArray(fresh.records)) ? fresh.records : [];
      incomeRecords = incApplyOp(list, op);
    }
  );
  setStatus("已保存。", "ok", 3000);
}

/* --------------------------- Income form --------------------------------- */
function incFillSelect(sel, options, placeholder, keep) {
  const opts = options.slice();
  if (keep && !opts.includes(keep)) opts.push(keep);
  sel.innerHTML = "";
  const ph = document.createElement("option");
  ph.value = ""; ph.textContent = placeholder; ph.disabled = true; ph.selected = true;
  sel.appendChild(ph);
  for (const o of opts) {
    const op = document.createElement("option");
    op.value = o; op.textContent = o; sel.appendChild(op);
  }
}
function incRebuildSelects(keepTitle, keepPayee) {
  incFillSelect(els.incTitle, incVisTitles(), "请选择收入分类", keepTitle);
  if (keepTitle) els.incTitle.value = keepTitle;
  incFillSelect(els.incPayee, incVisPayees(), "请选择收款人", keepPayee);
  if (keepPayee) els.incPayee.value = keepPayee;
}
function incNum(el) { const v = parseFloat(el.value); return isNaN(v) ? 0 : v; }

// Auto-compute 税前总收入 and 实际收入 from the components.
function incRecalc() {
  const gross = incNum(els.incBase) + incNum(els.incOvertime) + incNum(els.incBonus) + incNum(els.incOther);
  els.incGross.value = gross ? round2(gross) : "";
  const net = gross - incNum(els.incSocial) - incNum(els.incFund) - incNum(els.incTax);
  els.incNet.value = net ? round2(net) : "";
}
function round2(n) { return Math.round((Number(n) || 0) * 100) / 100; }
function round1(n) { return Math.round((Number(n) || 0) * 10) / 10; }

function incInitForm() {
  incRebuildSelects();
  incResetForm();
}
function incResetForm() {
  els.incForm.reset();
  els.incEditId.value = "";
  els.incDate.value = todayStr();
  incRebuildSelects();
  els.incFormTitle.textContent = "添加收入";
  els.incAddBtn.textContent = "添加并保存";
  hide(els.incCancelBtn);
}

async function incOnSubmit(e) {
  e.preventDefault();
  if (!incomeLoaded) { setStatus("数据尚未载入完成，请稍候再保存。", "warn"); return; }
  const isEdit = !!els.incEditId.value;
  const rec = {
    id: els.incEditId.value || uuid(),
    title: els.incTitle.value,
    payee: els.incPayee.value,
    date: els.incDate.value,
    baseSalary: incNum(els.incBase),
    overtime: incNum(els.incOvertime),
    bonus: incNum(els.incBonus),
    otherIncome: incNum(els.incOther),
    grossTotal: incNum(els.incGross),
    socialSecurity: incNum(els.incSocial),
    housingFund: incNum(els.incFund),
    incomeTax: incNum(els.incTax),
    netAmount: incNum(els.incNet),
    note: els.incNote.value.trim(),
    createdBy: (account && (account.name || account.username)) || "",
    modified: new Date().toISOString(),
  };
  if (!rec.title) { setStatus("请选择收入分类。", "warn"); return; }
  if (!rec.payee) { setStatus("请选择收款人。", "warn"); return; }
  if (!rec.date) { setStatus("请选择日期。", "warn"); return; }

  const snap = incomeRecords.slice();
  if (isEdit) {
    const i = incomeRecords.findIndex((r) => r.id === rec.id);
    if (i >= 0) { rec.createdBy = incomeRecords[i].createdBy || rec.createdBy; incomeRecords[i] = rec; }
    else incomeRecords.push(rec);
  } else {
    incomeRecords.push(rec);
  }
  els.incAddBtn.disabled = true;
  incRender();
  try {
    await incPersist(isEdit ? { type: "edit", rec } : { type: "add", rec });
    if (!isEdit) await maybeAddCelineSubsidy(rec);
    clearAuthRedirectState();
    incResetForm();
    const csvOk = await incWriteExportSafe();
    setStatus((isEdit ? "已保存修改。" : "已添加并保存。") +
      (csvOk ? "已同步 income-records.csv。" : ""), "ok", 3000);
  } catch (err) {
    incomeRecords = snap; incRender();
    setStatus("保存出错：" + (err.message || err), "error");
  } finally {
    els.incAddBtn.disabled = false;
  }
}

function incStartEdit(id) {
  const r = incomeRecords.find((x) => x.id === id);
  if (!r) return;
  if (stkIsGeneratedIncome(r)) {
    setStatus("该收入由股票已实现收益自动同步，只能在股票交易中修改。", "warn", 5000);
    return;
  }
  els.incEditId.value = r.id;
  incRebuildSelects(r.title, r.payee);
  els.incDate.value = r.date;
  els.incBase.value = r.baseSalary || "";
  els.incOvertime.value = r.overtime || "";
  els.incBonus.value = r.bonus || "";
  els.incOther.value = r.otherIncome || "";
  els.incSocial.value = r.socialSecurity || "";
  els.incFund.value = r.housingFund || "";
  els.incTax.value = r.incomeTax || "";
  els.incGross.value = r.grossTotal || "";
  els.incNet.value = r.netAmount || "";
  els.incNote.value = r.note || "";
  els.incFormTitle.textContent = "编辑收入";
  els.incAddBtn.textContent = "保存修改";
  show(els.incCancelBtn);
  incSwitchTab("add");
  window.scrollTo({ top: 0, behavior: "smooth" });
}

/* -------- Excel-friendly CSV mirror of income-records.json --------------- */
// Every income save/delete (and Stock income reconciliation) rewrites
// income-records.csv so the data can be opened directly in Excel. It's a
// derived file regenerated from the list rows (live stock realized income
// included), overwritten without If-Match — only this page writes it.
function incCsvCell(v) {
  const s = (v === null || v === undefined) ? "" : String(v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function incBuildCsv() {
  const headers = [
    "日期", "分类", "收款人", "基本工资", "加班费", "奖金", "其他收入",
    "税前总收入", "社保", "公积金", "个税", "实际收入", "备注", "记录人", "修改时间",
  ];
  const rows = incListRows(true).slice().sort((a, b) =>
    String(a.date || "").localeCompare(String(b.date || "")) ||
    String(a.title || "").localeCompare(String(b.title || ""), "zh") ||
    String(a.payee || "").localeCompare(String(b.payee || ""), "zh"));
  const lines = [headers.map(incCsvCell).join(",")];
  for (const r of rows) {
    lines.push([
      r.date, r.title, r.payee, r.baseSalary, r.overtime, r.bonus, r.otherIncome,
      r.grossTotal, r.socialSecurity, r.housingFund, r.incomeTax, r.netAmount,
      r.note, r.createdBy, r.modified,
    ].map(incCsvCell).join(","));
  }
  // Leading BOM so Excel reads the UTF-8 Chinese correctly.
  return "\uFEFF" + lines.join("\r\n") + "\r\n";
}
async function incWriteExport(token) {
  const { content } = incFileUrls(INCOME_CSV_FILE);
  const res = await fetch(content, {
    method: "PUT",
    headers: { Authorization: "Bearer " + token, "Content-Type": "text/csv" },
    body: incBuildCsv(),
  });
  if (!res.ok) throw new Error("导出 CSV 失败：" + res.status + " " + (await res.text()));
}
// Best-effort CSV refresh after a save/delete: never fails the data save.
async function incWriteExportSafe() {
  try {
    const token = await getToken();
    await incWriteExport(token);
    return true;
  } catch (e) {
    setStatus("数据已保存，但 income-records.csv 同步失败：" + (e.message || e), "warn", 6000);
    return false;
  }
}

async function incDelete(id) {
  if (!incomeLoaded) { setStatus("数据尚未载入完成，请稍候再操作。", "warn"); return; }
  const r = incomeRecords.find((x) => x.id === id);
  if (!r) return;
  if (stkIsGeneratedIncome(r)) {
    setStatus("该收入由股票已实现收益自动同步，只能在股票交易中删除或调整。", "warn", 5000);
    return;
  }
  if (!confirm(`确定删除这条收入记录吗？\n${r.date} ${r.title} ${r.payee} ${fmtAmount(r.netAmount)}`)) return;
  const snap = incomeRecords.slice();
  incomeRecords = incomeRecords.filter((x) => x.id !== id);
  incRender();
  try {
    await incPersist({ type: "delete", id });
    const csvOk = await incWriteExportSafe();
    setStatus("已删除。" + (csvOk ? "已同步 income-records.csv。" : ""), "ok", 3000);
  } catch (err) {
    incomeRecords = snap; incRender();
    setStatus("删除失败：" + (err.message || err), "error");
  }
}

/* ------------------------- Income add/hide meta -------------------------- */
async function incAddTitle() {
  const name = (prompt("新增收入分类名称：") || "").trim();
  if (!name) return;
  if (!incMeta.cats.custom.includes(name) && !INCOME_BASE_TITLES.includes(name))
    incMeta.cats.custom.push(name);
  incMeta.cats.hidden = incMeta.cats.hidden.filter((x) => x !== name);
  incRebuildSelects(name, els.incPayee.value);
  try { setStatus("正在保存…"); await incSaveMeta(); setStatus("已新增分类：" + name, "ok", 3000); }
  catch (e) { setStatus("保存失败：" + (e.message || e), "error"); }
}
async function incAddPayee() {
  const name = (prompt("新增收款人名称：") || "").trim();
  if (!name) return;
  if (!incMeta.payees.custom.includes(name) && !INCOME_BASE_PAYEES.includes(name))
    incMeta.payees.custom.push(name);
  incMeta.payees.hidden = incMeta.payees.hidden.filter((x) => x !== name);
  incRebuildSelects(els.incTitle.value, name);
  try { setStatus("正在保存…"); await incSaveMeta(); setStatus("已新增收款人：" + name, "ok", 3000); }
  catch (e) { setStatus("保存失败：" + (e.message || e), "error"); }
}
async function incHideTitle() {
  const v = els.incTitle.value;
  if (!v) { setStatus("请先选择要隐藏的收入分类。", "warn"); return; }
  if (!confirm(`隐藏收入分类「${v}」？（已有记录仍会显示，可在设置中恢复）`)) return;
  if (!incMeta.cats.hidden.includes(v)) incMeta.cats.hidden.push(v);
  incRebuildSelects(); incResetForm(); incRenderHidden();
  try { setStatus("正在保存…"); await incSaveMeta(); setStatus("已隐藏：" + v, "ok", 3000); }
  catch (e) { setStatus("保存失败：" + (e.message || e), "error"); }
}
async function incHidePayee() {
  const v = els.incPayee.value;
  if (!v) { setStatus("请先选择要隐藏的收款人。", "warn"); return; }
  if (!confirm(`隐藏收款人「${v}」？（已有记录仍会显示，可在设置中恢复）`)) return;
  if (!incMeta.payees.hidden.includes(v)) incMeta.payees.hidden.push(v);
  incRebuildSelects(); incResetForm(); incRenderHidden();
  try { setStatus("正在保存…"); await incSaveMeta(); setStatus("已隐藏：" + v, "ok", 3000); }
  catch (e) { setStatus("保存失败：" + (e.message || e), "error"); }
}
async function incRestore(kind, name) {
  if (kind === "cat") incMeta.cats.hidden = incMeta.cats.hidden.filter((x) => x !== name);
  else incMeta.payees.hidden = incMeta.payees.hidden.filter((x) => x !== name);
  incRebuildSelects(); incRenderHidden();
  try { setStatus("正在保存…"); await incSaveMeta(); setStatus("已恢复：" + name, "ok", 3000); }
  catch (e) { setStatus("保存失败：" + (e.message || e), "error"); }
}
function incRenderHidden() {
  const build = (container, list, kind) => {
    if (!container) return;
    container.innerHTML = "";
    if (!list.length) { container.innerHTML = '<p class="muted">暂无隐藏项。</p>'; return; }
    for (const name of list) {
      const row = document.createElement("div");
      row.className = "hidden-row";
      const span = document.createElement("span"); span.textContent = name;
      const btn = document.createElement("button");
      btn.type = "button"; btn.className = "btn btn-mini"; btn.textContent = "恢复";
      btn.onclick = () => incRestore(kind, name);
      row.appendChild(span); row.appendChild(btn); container.appendChild(row);
    }
  };
  build(els.incHiddenCats, incMeta.cats.hidden, "cat");
  build(els.incHiddenPayees, incMeta.payees.hidden, "payee");
}

/* --------------------------- Income table -------------------------------- */
// Full render: (re)build the filter dropdowns, then the table. Called on data
// load / tab switch / clear. Checkbox toggles call incRenderTable() directly so
// the open panel isn't torn down mid-interaction.
function incRender() {
  incFillFilterSelects();
  incRenderTable();
  if (incTab === "chart") incRenderChart();
}

// Rows for the income list/table: same basis as incChartRows() so the list
// totals always match the chart. Stored/generated stock income is replaced by
// the live realized rows from the stock module (historical cycles, each v2
// sale, and dividends), including unmapped accounts.
function stkRealizedRowsSafe() {
  try { return stkRealizedRows(stockRecords); } catch (e) { return []; }
}

function incListRows(includeStock) {
  const usesStock = includeStock === undefined
    ? incChartStockReady
    : includeStock;
  let stockRows = [];
  if (usesStock) {
    stockRows = stkRealizedRowsSafe().map((row) => {
      const date = row.date || row.endDate || "";
      const pnl = round2(row.pnl);
      const isDiv = row.kind === "dividend";
      const kindText = isDiv ? "股息" : `卖出 ${fmtInt(row.shares)} 股`;
      const payee = stkIncomePayee(row.account) || String(row.account || "");
      const id = isDiv || row.kind === "sale"
        ? STK_REALIZED_ID_PREFIX + row.transactionId
        : STK_INCOME_ID_PREFIX + row.closingTransactionId;
      return {
        id, title: "股票投资收入", payee, date,
        baseSalary: 0, overtime: 0, bonus: 0, otherIncome: pnl,
        grossTotal: pnl, socialSecurity: 0, housingFund: 0,
        incomeTax: 0, netAmount: pnl,
        note: `${row.code || ""} / ${row.account || ""}；${kindText}已实现收益`,
        createdBy: "股票模块自动同步", modified: row.modified || "",
        generated: true,
        source: isDiv || row.kind === "sale"
          ? { module: "stock", type: STK_REALIZED_SOURCE_TYPE, version: 2 }
          : { module: "stock", type: STK_INCOME_SOURCE_TYPE, version: 1 },
        };
      });
  }
  return incomeRecords.filter((r) => r.title !== "股票投资收入" && !stkIsGeneratedIncome(r))
    .concat(stockRows);
}

function incRenderTable() {
  const monthFilter = incFilterOn && els.incFilterDate ? els.incFilterDate.value.slice(0, 7) : "";
  const attrFilter = !!(incSelYears.size || incSelCats.size || incSelPayees.size);
  const sorted = [...incListRows()].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  let view, limited = false;
  if (monthFilter) view = sorted.filter((r) => (r.date || "").slice(0, 7) === monthFilter);
  else if (incShowAll || attrFilter) view = sorted;
  else { view = sorted.slice(0, PAGE_LIMIT); limited = sorted.length > PAGE_LIMIT; }
  if (incSelYears.size) view = view.filter((r) => incSelYears.has((r.date || "").slice(0, 4)));
  if (incSelCats.size) view = view.filter((r) => incSelCats.has(r.title));
  if (incSelPayees.size) view = view.filter((r) => incSelPayees.has(r.payee));

  els.incBody.innerHTML = "";
  let prevDate = null;
  let dateBand = 0;   // alternates 0/1 each time the date changes
  for (const r of view) {
    if (r.date !== prevDate) { if (prevDate !== null) dateBand ^= 1; prevDate = r.date; }
    const tr = document.createElement("tr");
    tr.className = dateBand ? "date-band-b" : "date-band-a";
    tr.dataset.date = r.date || "";
    tr.innerHTML = `
      <td>${escapeHtml(r.date)}</td>
      <td>${escapeHtml(r.title)}</td>
      <td>${escapeHtml(r.payee)}</td>
      <td class="num">${fmtAmount(r.grossTotal)}</td>
      <td class="num">${fmtAmount(r.socialSecurity)}</td>
      <td class="num">${fmtAmount(r.housingFund)}</td>
      <td class="num">${fmtAmount(r.incomeTax)}</td>
      <td class="num strong">${fmtAmount(r.netAmount)}</td>
      <td>${escapeHtml(r.note || "")}</td>
      <td class="actions"></td>`;
    const actions = tr.querySelector(".actions");
    if (stkIsGeneratedIncome(r)) {
      actions.innerHTML = '<span class="inc-generated-label">自动同步·只读</span>';
    } else {
      const editB = document.createElement("button");
      editB.className = "btn btn-mini"; editB.textContent = "编辑";
      editB.onclick = () => incStartEdit(r.id);
      const delB = document.createElement("button");
      delB.className = "btn btn-mini btn-danger"; delB.textContent = "删除";
      delB.onclick = () => incDelete(r.id);
      actions.appendChild(editB); actions.appendChild(delB);
    }
    els.incBody.appendChild(tr);
  }

  const total = sorted.length;
  const sum = view.reduce((s, r) => s + (Number(r.netAmount) || 0), 0);
  if (monthFilter || attrFilter) els.incRecordCount.textContent = `${view.length} 条，税后合计 ${fmtAmount(sum)}`;
  else if (incShowAll) els.incRecordCount.textContent = `显示全部 ${total} 条`;
  else els.incRecordCount.textContent = limited ? `显示最近 ${view.length} 条（共 ${total} 条）` : `共 ${total} 条`;

  els.incClearFilterBtn.classList.toggle("hidden", !(monthFilter || attrFilter));
  els.incShowAllBtn.classList.toggle("hidden", !!monthFilter || attrFilter || (!limited && !incShowAll));
  els.incShowAllBtn.textContent = incShowAll ? "显示50条" : "显示全部";

  // Reflect active filter count on the sticky filter toggle.
  incFilterActiveCount =
    (monthFilter ? 1 : 0) + incSelYears.size + incSelCats.size + incSelPayees.size;
  incFilterApply(incFilterIsOpen());

  els.incEmptyHint.classList.toggle("hidden", view.length !== 0);
}

// Smooth-scroll the income table to the given YYYY-MM-DD (exact day, else nearest
// earlier day, else top), aligned below the sticky tabs + filter controls.
function incScrollToDay(day) {
  if (!day) return;
  const rows = els.incBody.querySelectorAll("tr[data-date]");
  let target = null;
  for (const tr of rows) {
    const d = tr.dataset.date;
    if (d === day) { target = tr; break; }
    if (d <= day) { target = tr; break; } // rows newest-first: first <= day is nearest earlier
  }
  if (!target) target = rows[rows.length - 1] || null;
  if (!target) return;
  const tabs = document.querySelector("#incomeApp .tabs");
  const controls = document.querySelector("#incTabList .list-controls");
  const offset = (tabs ? tabs.offsetHeight : 0) + (controls ? controls.offsetHeight : 0) + 6;
  const y = target.getBoundingClientRect().top + window.scrollY - offset;
  window.scrollTo({ top: Math.max(0, y), behavior: "smooth" });
}

/* --------------------------- Income charts ------------------------------- */
const INC_CAT_COLORS = [
  "#118DFF", "#26890D", "#E23DA8", "#F2C80F", "#E66C37",
  "#6B007B", "#3599B8", "#D64550", "#12239E", "#8AD4EB",
  "#9B57D3", "#FE9666", "#A66999", "#4A588A", "#5AC8FA", "#00B294",
];
function incCatColor(name, index) { return INC_CAT_COLORS[index % INC_CAT_COLORS.length]; }

// The chart replaces stored stock income with the same realized rows as the
// stock page, including historical trades and accounts without a sync mapping.
let incChartStockReady = false;

function incChartRows() {
  return incListRows(true).map((r) => ({
    title: r.title, date: r.date, netAmount: r.netAmount,
    grossTotal: r.grossTotal, socialSecurity: r.socialSecurity,
    housingFund: r.housingFund, incomeTax: r.incomeTax,
  }));
}

// Load stock transactions for the income list and chart, then refresh both so
// they share the same realized-income basis. Failures leave the previous state.
async function incLoadStockForIncome() {
  try {
    const token = await getToken();
    await stkReadLatestRecords(token);
    if (incomeLoaded) incRender();
    return true;
  } catch (e) {
    setStatus("股票已实现收益载入失败：" + (e.message || e), "warn", 6000);
    return false;
  }
}

async function incLoadChart() {
  try {
    await incLoad();
    const ok = await incLoadStockForIncome();
    if (!ok) incChartStockReady = false;
    incRenderChart();
  } catch (e) {
    incChartStockReady = false;
    incRenderChart();
    setStatus("收入图表载入失败：" + (e.message || e), "error");
  }
}

function incYears(rows = incomeRecords) {
  const s = new Set();
  for (const r of rows) if (r.date && r.date.length >= 4) s.add(r.date.slice(0, 4));
  return [...s].sort().reverse();
}

function incRenderChart() {
  if (!incChartStockReady) {
    els.incChartTitle.textContent = "收入图表待载入股票收益";
    els.incChartTotal.textContent = "—";
    els.incChartTotal.classList.toggle("neg", false);
    for (const key of ["incChartTotal", "incChartGrossTotal", "incChartHousingFund",
      "incChartSocialSecurity", "incChartIncomeTax"]) {
      if (!els[key]) continue;
      els[key].textContent = "—";
      els[key].classList.toggle("neg", false);
    }
    els.incChartEmpty.classList.add("hidden");
    els.incWaterfall.innerHTML = "";
    els.incMonthBars.innerHTML = "";
    els.incCatLegend.innerHTML = "";
    incHideMonthDetails();
    if (els.incGroupPie) {
      els.incGroupPie.style.background = "";
      els.incGroupLegend.innerHTML = "";
      els.incGroupDetails.innerHTML = "";
      els.incGroupDetails.classList.add("hidden");
      els.incGroupNegNote.classList.add("hidden");
    }
    return;
  }
  const chartRows = incChartRows();
  // Populate the year selector (once per render).
  const years = incYears(chartRows);
  const cur = String(new Date().getFullYear());
  if (!incChartYearVal || !years.includes(incChartYearVal)) incChartYearVal = years.includes(cur) ? cur : (years[0] || cur);
  els.incChartYear.innerHTML = "";
  for (const y of years) {
    const o = document.createElement("option");
    o.value = y; o.textContent = y + " 年"; if (y === incChartYearVal) o.selected = true;
    els.incChartYear.appendChild(o);
  }

  const year = incChartYearVal;
  if (year !== incGroupYear) {
    const hadPriorteYear = incGroupYear !== null;
    incGroupYear = year; incGroupSelected = null;
    if (hadPriorteYear) incMonthSelected = null;
  }
  const rows = chartRows.filter((r) => r.date && r.date.slice(0, 4) === year);
  const monthTotals = new Array(12).fill(0);
  const catTotals = new Map();       // name -> total (for legend ordering)
  const monthCat = Array.from({ length: 12 }, () => new Map()); // per-month cat map
  for (const r of rows) {
    const mi = parseInt(r.date.slice(5, 7), 10) - 1;
    if (!Number.isInteger(mi) || mi < 0 || mi > 11) continue;
    const v = Number(r.netAmount) || 0;
    monthTotals[mi] = round2(monthTotals[mi] + v);
    catTotals.set(r.title, round2((catTotals.get(r.title) || 0) + v));
    monthCat[mi].set(r.title, round2((monthCat[mi].get(r.title) || 0) + v));
  }
  const grand = round2(monthTotals.reduce((a, b) => a + b, 0));
  // 税前口径：人工录入取税前总收入；股票投资收入没有税前概念，只取税后已实现盈亏。
  const grossGrand = round2(rows.reduce((s, r) =>
    s + (r.title === "股票投资收入" ? (Number(r.netAmount) || 0) : (Number(r.grossTotal) || 0)), 0));
  const housingGrand = round2(rows.reduce((s, r) => s + (Number(r.housingFund) || 0), 0));
  const socialGrand = round2(rows.reduce((s, r) => s + (Number(r.socialSecurity) || 0), 0));
  const taxGrand = round2(rows.reduce((s, r) => s + (Number(r.incomeTax) || 0), 0));
  els.incChartTitle.textContent = year + " 年度家庭收入";
  // All header totals are shown as whole numbers (rounded, 万分位 grouped).
  const setTotal = (key, value) => {
    if (!els[key]) return;
    els[key].textContent = fmtInt(value);
    els[key].classList.toggle("neg", value < 0);
  };
  setTotal("incChartTotal", grand);
  setTotal("incChartGrossTotal", grossGrand);
  setTotal("incChartHousingFund", housingGrand);
  setTotal("incChartSocialSecurity", socialGrand);
  setTotal("incChartIncomeTax", taxGrand);

  const has = rows.length > 0;
  els.incChartEmpty.classList.toggle("hidden", has);
  if (!has) { els.incWaterfall.innerHTML = ""; els.incMonthBars.innerHTML = ""; els.incCatLegend.innerHTML = ""; incHideMonthDetails(); incBuildGroupPie(catTotals); return; }

  // Stable color map ordered by descending total.
  const catOrder = [...catTotals.entries()].sort((a, b) => b[1] - a[1]).map((e) => e[0]);
  const colorOf = new Map();
  catOrder.forEach((name, i) => colorOf.set(name, incCatColor(name, i)));

  stkBuildWaterfall(els.incWaterfall,
    monthTotals.map((val, i) => ({ name: MONTH_LABELS[i], val })),
    { labelSuffix: "" });
  incBuildMonthBars(monthTotals, monthCat, colorOf, year);
  incBuildCatLegend(catOrder, catTotals, colorOf);
  if (incMonthSelected !== null && monthCat[incMonthSelected]) {
    incBuildMonthDetails(monthCat, colorOf, monthTotals, incMonthSelected, year);
    incSyncMonthHint();
  } else {
    incHideMonthDetails();
  }
  incBuildGroupPie(catTotals);
}

/* Income category groups for the bottom pie chart. Titles not listed here
   form their own single-member group. */
const INC_GROUP_PIE_COLORS = [
  "#118DFF", "#E66C37", "#26890D", "#9B57D3", "#F2C80F",
  "#3599B8", "#E23DA8", "#6B007B", "#D64550", "#8AD4EB",
  "#FE9666", "#12239E", "#A66999", "#4A588A",
];
const INC_GROUP_MAP = (() => {
  const map = new Map();
  const add = (group, titles) => titles.forEach((t) => map.set(t, group));
  add("工作收入", ["工资收入", "年终奖(含13薪)", "南昌外派补贴", "Ford储蓄计划", "项目奖金收入", "出差补贴"]);
  add("投资理财", ["股票投资收入", "理财收益"]);
  add("其他", ["看病报销", "闲鱼卖出"]);
  return map;
})();
function incGroupOf(title) { return INC_GROUP_MAP.get(title) || title; }

let incGroupYear = null;       // year the current group selection belongs to
let incGroupSelected = null;   // selected group name (null = default largest)
let incMonthSelected = null;   // selected month (0..11) in the stacked chart, null = none

// Aggregate income-category totals into groups:
// [{ name, val, slices: [{ name, val }] }] sorted by val descending.
function incGroupTotals(catTotals) {
  const groups = new Map();
  for (const [title, val] of catTotals) {
    const g = incGroupOf(title);
    let e = groups.get(g);
    if (!e) { e = { name: g, val: 0, slices: new Map() }; groups.set(g, e); }
    e.val = round2(e.val + val);
    e.slices.set(title, round2((e.slices.get(title) || 0) + val));
  }
  return [...groups.values()].map((e) => ({
    name: e.name,
    val: e.val,
    slices: [...e.slices.entries()].map(([name, val]) => ({ name, val })).sort((a, b) => b.val - a.val),
  })).sort((a, b) => b.val - a.val);
}

// Render the grouped pie plus its clickable legend and the detail list.
// Only positive group totals become pie slices; negative ones are listed in
// the legend (marked negative) and explained in the note below the pie.
function incBuildGroupPie(catTotals) {
  if (!els.incGroupPie || !els.incGroupLegend || !els.incGroupDetails) return;
  const groups = incGroupTotals(catTotals || new Map());
  const positives = groups.filter((g) => g.val > 0);
  const negatives = groups.filter((g) => g.val < 0);
  const sum = positives.reduce((s, g) => s + g.val, 0);
  if (!incGroupSelected || !groups.some((g) => g.name === incGroupSelected)) {
    incGroupSelected = groups.length ? groups[0].name : null;
  }
  const colorOf = new Map();
  positives.forEach((g, k) => colorOf.set(g.name, INC_GROUP_PIE_COLORS[k % INC_GROUP_PIE_COLORS.length]));

  // Pie slices (positive groups only).
  const stops = [];
  let acc = 0;
  positives.forEach((g) => {
    const from = (acc / sum) * 100;
    acc += g.val;
    const to = (acc / sum) * 100;
    stops.push(`${colorOf.get(g.name)} ${from}% ${to}%`);
  });
  els.incGroupPie.style.background = stops.length ? `conic-gradient(${stops.join(",")})` : "";
  els.incGroupPie.onclick = (ev) => {
    if (!positives.length) return;
    const rect = els.incGroupPie.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const x = ev.clientX - rect.left - rect.width / 2;
    const y = ev.clientY - rect.top - rect.height / 2;
    if (Math.hypot(x, y) > rect.width / 2) return;
    // Angle clockwise from 12 o'clock, matching conic-gradient's start.
    let deg = Math.atan2(x, -y) * 180 / Math.PI;
    if (deg < 0) deg += 360;
    const pct = (deg / 360) * sum;
    let run = 0;
    for (const g of positives) {
      run += g.val;
      if (pct < run) { incGroupSelected = g.name; incBuildGroupDetails(groups); incSyncGroupSelection(); break; }
    }
  };

  // Legend rows (all groups, including negative ones).
  els.incGroupLegend.innerHTML = "";
  for (const g of groups) {
    const isNeg = g.val < 0;
    const col = colorOf.get(g.name) || "#9ca3af";
    const pct = !isNeg && sum ? ((g.val / sum) * 100).toFixed(0) : null;
    const row = document.createElement("button");
    row.type = "button";
    row.className = "legend-row inc-group-row";
    if (isNeg) row.classList.add("neg");
    row.dataset.group = g.name;
    row.setAttribute("aria-expanded", g.name === incGroupSelected ? "true" : "false");
    row.innerHTML =
      `<span class="legend-dot" style="background:${col}"></span>` +
      `<span class="legend-name">${escapeHtml(g.name)}</span>` +
      `<span class="legend-val">${fmtAmount(g.val)}${pct !== null ? " (" + pct + "%)" : "（负值）"}</span>`;
    row.onclick = () => {
      incGroupSelected = incGroupSelected === g.name ? null : g.name;
      incBuildGroupDetails(groups);
      incSyncGroupSelection();
    };
    els.incGroupLegend.appendChild(row);
  }
  if (groups.length) {
    const totalVal = round2(groups.reduce((s, g) => s + g.val, 0));
    const totalRow = document.createElement("div");
    totalRow.className = "legend-row inc-group-total";
    totalRow.innerHTML =
      `<span class="legend-dot inc-group-total-dot"></span>` +
      `<span class="legend-name">总计</span>` +
      `<span class="legend-val">${fmtAmount(totalVal)}</span>`;
    els.incGroupLegend.appendChild(totalRow);
  }

  // Negative note below the pie.
  if (els.incGroupNegNote) {
    if (negatives.length) {
      els.incGroupNegNote.textContent = "负值说明：" +
        negatives.map((g) => `${g.name} ${fmtAmount(g.val)}`).join("、") +
        "；负值不参与饼图占比。";
      els.incGroupNegNote.classList.remove("hidden");
    } else {
      els.incGroupNegNote.textContent = "";
      els.incGroupNegNote.classList.add("hidden");
    }
  }

  incBuildGroupDetails(groups);
}

function incSyncGroupSelection() {
  if (!els.incGroupLegend) return;
  els.incGroupLegend.querySelectorAll(".inc-group-row").forEach((row) => {
    const on = row.dataset.group === incGroupSelected;
    row.classList.toggle("active", on);
    row.setAttribute("aria-expanded", on ? "true" : "false");
  });
}

function incBuildGroupDetails(groups) {
  const box = els.incGroupDetails;
  if (!box) return;
  incSyncGroupSelection();
  box.innerHTML = "";
  const g = groups.find((x) => x.name === incGroupSelected);
  if (!g) { box.classList.add("hidden"); return; }
  box.classList.remove("hidden");
  const head = document.createElement("div");
  head.className = "inc-group-details-head";
  head.innerHTML =
    `<h3>${escapeHtml(g.name)} · 小类明细</h3>` +
    `<span class="muted">合计 ${fmtAmount(g.val)}</span>`;
  box.appendChild(head);
  const wrap = document.createElement("div");
  wrap.className = "table-wrap";
  const table = document.createElement("table");
  table.className = "stk-pnl-details-table inc-group-details-table";
  const thead = document.createElement("thead");
  const hr = document.createElement("tr");
  ["小类别", "总金额", "占本类比例"].forEach((label, i) => {
    const th = document.createElement("th");
    if (i > 0) th.className = "num";
    th.textContent = label;
    hr.appendChild(th);
  });
  thead.appendChild(hr);
  table.appendChild(thead);
  const tbody = document.createElement("tbody");
  for (const s of g.slices) {
    const pct = g.val ? ((s.val / g.val) * 100).toFixed(1) : "—";
    const tr = document.createElement("tr");
    tr.innerHTML =
      `<td>${escapeHtml(s.name)}</td>` +
      `<td class="num${s.val < 0 ? " inc-group-neg" : ""}">${fmtAmount(s.val)}</td>` +
      `<td class="num">${pct === "—" ? pct : pct + "%"}</td>`;
    tbody.appendChild(tr);
  }
  const totalTr = document.createElement("tr");
  totalTr.className = "inc-group-detail-total";
  totalTr.innerHTML =
    `<td>总计</td>` +
    `<td class="num">${fmtAmount(g.val)}</td>` +
    `<td class="num">${g.val ? "100.0%" : "—"}</td>`;
  tbody.appendChild(totalTr);
  table.appendChild(tbody);
  wrap.appendChild(table);
  box.appendChild(wrap);
}

const MONTH_LABELS = ["1月", "2月", "3月", "4月", "5月", "6月", "7月", "8月", "9月", "10月", "11月", "12月"];

// Chart 1: cumulative waterfall — each month floats on the running total,
// ending with a full-height 合计 bar. Dashed connectors link each bar's top
// to the next month's base.
function incBuildWaterfall(monthTotals, grand) {
  const max = grand || 1;
  els.incWaterfall.innerHTML = "";
  let run = 0;
  for (let m = 0; m < 12; m++) {
    const v = monthTotals[m];
    const basePct = (run / max) * 100;
    const fillPct = (v / max) * 100;
    const topPct = basePct + fillPct;
    const col = document.createElement("div");
    col.className = "wf-col";
    // Connector: sits at this month's base height, linking from the previous top.
    const connector = (m > 0 && v)
      ? `<div class="wf-connector" style="bottom:${basePct}%"></div>` : "";
    col.innerHTML =
      `<div class="wf-track">` +
        connector +
        (v ? `<div class="wf-fill" style="bottom:${basePct}%;height:${fillPct}%"></div>` : "") +
        (v ? `<div class="wf-val" style="bottom:${topPct}%">${fmtInt(v)}</div>` : "") +
      `</div>` +
      `<div class="wf-name">${MONTH_LABELS[m]}</div>`;
    run += v;
    els.incWaterfall.appendChild(col);
  }
  // Grand total bar (full height).
  const tot = document.createElement("div");
  tot.className = "wf-col wf-total";
  tot.innerHTML =
    `<div class="wf-track">` +
      `<div class="wf-fill total" style="bottom:0;height:100%"></div>` +
      `<div class="wf-val" style="bottom:100%">${fmtInt(grand)}</div>` +
    `</div>` +
    `<div class="wf-name">合计</div>`;
  els.incWaterfall.appendChild(tot);
}

function incSyncMonthHint() {
  if (!els.incMonthHint) return;
  const detailsShown = els.incMonthDetails && !els.incMonthDetails.classList.contains("hidden");
  els.incMonthHint.classList.toggle("hidden", !!detailsShown);
}

function incHideMonthDetails() {
  if (!els.incMonthDetails) return;
  els.incMonthDetails.innerHTML = "";
  els.incMonthDetails.classList.add("hidden");
  incSyncMonthHint();
}

// Detail list below the stacked chart for the clicked month: category totals only.
function incBuildMonthDetails(monthCat, colorOf, monthTotals, monthIndex, year) {
  if (!els.incMonthDetails) return;
  const month = monthCat[monthIndex];
  if (!month || !month.size) { incHideMonthDetails(); return; }
  const total = round2(monthTotals[monthIndex] || 0);
  els.incMonthDetails.innerHTML = "";
  const head = document.createElement("div");
  head.className = "inc-month-details-head";
  head.innerHTML =
    `<h3>${escapeHtml(year)}年${monthIndex + 1}月 收入分类</h3>` +
    `<span class="muted">合计 ${fmtAmount(total)}</span>`;
  els.incMonthDetails.appendChild(head);
  const wrap = document.createElement("div");
  wrap.className = "inc-month-details-table-wrap";
  const table = document.createElement("table");
  table.className = "inc-month-details-table";
  const thead = document.createElement("thead");
  thead.innerHTML = `<tr><th>分类</th><th class="num">金额</th></tr>`;
  const tbody = document.createElement("tbody");
  const rows = [...month.entries()].sort((a, b) => b[1] - a[1]);
  for (const [name, val] of rows) {
    const tr = document.createElement("tr");
    tr.innerHTML =
      `<td><span class="legend-dot" style="background:${colorOf.get(name) || "#118DFF"}"></span>${escapeHtml(name)}</td>` +
      `<td class="num${val < 0 ? " inc-month-neg" : ""}">${fmtAmount(val)}</td>`;
    tbody.appendChild(tr);
  }
  const totalTr = document.createElement("tr");
  totalTr.className = "inc-month-detail-total";
  totalTr.innerHTML = `<td>合计</td><td class="num">${fmtAmount(total)}</td>`;
  tbody.appendChild(totalTr);
  table.appendChild(thead);
  table.appendChild(tbody);
  wrap.appendChild(table);
  els.incMonthDetails.appendChild(wrap);
  els.incMonthDetails.classList.remove("hidden");
  incSyncMonthHint();
}

function incToggleMonth(monthIndex) {
  incMonthSelected = incMonthSelected === monthIndex ? null : monthIndex;
  for (const col of els.incMonthBars.children) {
    if (!col.dataset || col.dataset.month === undefined) continue;
    const on = Number(col.dataset.month) === incMonthSelected;
    col.classList.toggle("mb-active", on);
    col.setAttribute("aria-expanded", on ? "true" : "false");
  }
  if (incMonthSelected === null || !els.incMonthDetails) { incHideMonthDetails(); return; }
  const month = incMonthBarsLast ? incMonthBarsLast.monthCat[incMonthSelected] : null;
  if (!month || !month.size) { incHideMonthDetails(); return; }
  incBuildMonthDetails(incMonthBarsLast.monthCat, incMonthBarsLast.colorOf,
    incMonthBarsLast.monthTotals, incMonthSelected, incMonthBarsLast.year);
  incSyncMonthHint();
}

let incMonthBarsLast = null;   // last rendered month-bar inputs, for click details

// Chart 2: per-month stacked bar, colored by income category.
// Positive-only years sit on the bottom axis. Years with any negative category
// keep the zero axis near the bottom (15%), with negatives in the small band
// below it, so positive bars always fill the chart instead of floating up.
// The 合计 column shares the same baseline.
function incBuildMonthBars(monthTotals, monthCat, colorOf, year) {
  if (year === undefined) year = incChartYearVal;
  let maxPos = 1, maxNeg = 0;
  for (const m of monthCat) {
    let pos = 0, neg = 0;
    for (const v of m.values()) {
      if (v >= 0) pos += v;
      else neg += -v;
    }
    maxPos = Math.max(maxPos, pos);
    maxNeg = Math.max(maxNeg, neg);
  }
  incMonthBarsLast = { monthTotals, monthCat, colorOf, year };
  // Positive bars always use almost the full height (baseline near the bottom).
  // When a year has negative categories they get a small band below the zero
  // axis (at most 15% of the track), so one big loss never lifts the bars into
  // mid-air. No negatives at all -> zero axis at the very bottom.
  const hasNeg = maxNeg > 0;
  const zeroPct = hasNeg ? 15 : 0;
  const posScale = hasNeg ? 85 : 100;
  const negScale = hasNeg ? 15 : 0;
  const TRACK_PX = 190; // approx track pixel height for label-fit estimation
  els.incMonthBars.innerHTML = "";
  for (let m = 0; m < 12; m++) {
    const total = monthTotals[m];
    const col = document.createElement("div");
    col.className = "mb-col mb-month";
    col.dataset.month = String(m);
    col.setAttribute("role", "button");
    col.setAttribute("tabindex", "0");
    col.setAttribute("aria-expanded", String(incMonthSelected === m));
    if (incMonthSelected === m) col.classList.add("mb-active");
    const segs = [...monthCat[m].entries()].sort((a, b) => b[1] - a[1]);
    let inner = "";
    let posCum = 0, negCum = 0;
    for (const [name, val] of segs.filter((x) => x[1] >= 0)) {
      const h = (val / maxPos) * posScale;
      const bottom = zeroPct + (posCum / maxPos) * posScale;
      const px = (val / maxPos) * (TRACK_PX / 2);
      const label = px >= 16 ? `<span class="mb-seg-label">${fmtInt(val)}</span>` : "";
      inner += `<div class="mb-seg" style="position:absolute;left:0;bottom:${bottom}%;height:${h}%;background:${colorOf.get(name) || "#118DFF"}" title="${escapeHtml(name)}：${fmtInt(val)}">${label}</div>`;
      posCum += val;
    }
    for (const [name, val] of segs.filter((x) => x[1] < 0)) {
      const mag = -val;
      const h = (mag / maxNeg) * negScale;
      const bottom = zeroPct - ((negCum + mag) / maxNeg) * negScale;
      const px = (mag / maxNeg) * (TRACK_PX / 2) * (negScale / posScale);
      const label = px >= 16 ? `<span class="mb-seg-label">${fmtInt(val)}</span>` : "";
      inner += `<div class="mb-seg" style="position:absolute;left:0;bottom:${bottom}%;height:${h}%;background:${colorOf.get(name) || "#D64550"}" title="${escapeHtml(name)}：${fmtInt(val)}">${label}</div>`;
      negCum += mag;
    }
    const zeroLine = hasNeg ? `<div class="stk-zero" style="bottom:${zeroPct}%"></div>` : "";
    col.innerHTML =
      `<div class="mb-val">${total ? fmtInt(total) : ""}</div>` +
      `<div class="mb-track">${zeroLine}${inner}</div>` +
      `<div class="mb-name">${MONTH_LABELS[m]}</div>`;
    col.onclick = () => incToggleMonth(m);
    col.onkeydown = (ev) => {
      if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); incToggleMonth(m); }
    };
    els.incMonthBars.appendChild(col);
  }
  // Grand total column, matching the yearly total shown at the top.
  // Shares the monthly baseline (bottom when positive-only, 15% otherwise).
  const grand = round2(monthTotals.reduce((a, b) => a + b, 0));
  const tot = document.createElement("div");
  tot.className = "mb-col mb-total";
  const totZero = hasNeg ? `<div class="stk-zero" style="bottom:${zeroPct}%"></div>` : "";
  const fill = hasNeg
    ? (grand >= 0
      ? `<div class="mb-total-fill" style="top:auto;bottom:${zeroPct}%;height:${(grand / maxPos) * posScale}%"></div>`
      : `<div class="mb-total-fill neg" style="top:auto;bottom:${zeroPct - (Math.abs(grand) / maxNeg) * negScale}%;height:${(Math.abs(grand) / maxNeg) * negScale}%"></div>`)
    : `<div class="mb-total-fill" style="top:auto;bottom:${zeroPct}%;height:100%"></div>`;
  tot.innerHTML =
    `<div class="mb-val mb-total-val"></div>` +
    `<div class="mb-track">${totZero}${fill}</div>` +
    `<div class="mb-name">合计</div>`;
  els.incMonthBars.appendChild(tot);
}

function incBuildCatLegend(catOrder, catTotals, colorOf) {
  els.incCatLegend.innerHTML = "";
  for (const name of catOrder) {
    const row = document.createElement("div");
    row.className = "legend-row";
    row.innerHTML =
      `<span class="legend-dot" style="background:${colorOf.get(name)}"></span>` +
      `<span class="legend-name">${escapeHtml(name)}</span>` +
      `<span class="legend-val">${fmtAmount(catTotals.get(name))}</span>`;
    els.incCatLegend.appendChild(row);
  }
}

/* --------------------------- Income tabs --------------------------------- */
function currentIncTab() {
  const tabs = { add: els.incTabAdd, list: els.incTabList, chart: els.incTabChart, settings: els.incTabSettings };
  for (const k in tabs) if (tabs[k] && !tabs[k].classList.contains("hidden")) return k;
  return incTab || "list";
}
function incSwitchTab(name) {
  const prev = currentIncTab();
  if (mode === "income" && prev !== name && SCROLL_MEMORY_TABS.has(prev)) {
    tabScrollSave("income:" + prev);
  }
  incTab = name;
  const tabs = {
    add: { panel: els.incTabAdd, btn: els.incTabAddBtn },
    list: { panel: els.incTabList, btn: els.incTabListBtn },
    chart: { panel: els.incTabChart, btn: els.incTabChartBtn },
    settings: { panel: els.incTabSettings, btn: els.incTabSettingsBtn },
  };
  for (const k in tabs) {
    const active = k === name;
    if (tabs[k].panel) tabs[k].panel.classList.toggle("hidden", !active);
    if (tabs[k].btn) tabs[k].btn.classList.toggle("active", active);
  }
  if (name === "chart") {
    incRenderChart();
    const pending = incLoadChart();
    pending.finally(() => { if (incTab === "chart" && mode === "income") tabScrollRestore("income:chart"); });
  }
  if (name === "chart" || name === "list") syncStickyNavOffsets();
  if (name === "settings") incRenderHidden();
  if (mode === "income") {
    if (SCROLL_MEMORY_TABS.has(name)) tabScrollRestore("income:" + name);
    else if (prev !== name) tabScrollRestorePosition(0);
  }
}

/* ------------------- 股票基本面 (StockBatchTracker) ---------------------- */
/* Read-only viewer for the quarterly fundamentals batch. Reads
   /me/drive/root:/Apps/StockBatchTracker/output/*.json (written by
   finance_batch_personal.py) via Graph, using the signed-in account's own
   OneDrive (same account that owns the folder). */
 const SBT_FOLDER_PATH = "/Apps/StockBatchTracker";
 // SHARED-FOLDER MODE: paste the OneDrive share link of the owner's
 // /Apps/StockBatchTracker folder here so OTHER accounts (e.g. Celine) can
 // read the batch fundamentals. Leave "" to fall back to the signed-in user's
 // own OneDrive (owner mode). Write actions (edit list / delete / trigger) stay
 // owner-only and are hidden for non-owners regardless of this URL.
 const SBT_FOLDER_SHARE_URL = "https://1drv.ms/f/c/7f804b34b24d36bb/IgDnmqAG8melSIHDcgh7oDNMAfcU0DzrmSjQJ61eX5dFJp8";
 const SBT_TRIGGER_URL = CHAT_API_URL + "/trigger-stock";  // Worker endpoint -> GitHub dispatch
 const SBT_DETAIL_MAIL_URL = CHAT_API_URL + "/send-stock-detail-email";
 let sbtLoaded = false;         // one-time load guard
 let sbtSummary = [];           // parsed _summary.json (list of records)
 let sbtStocks = {};            // code -> parsed output/{code}.json (in-memory cache)
 let sbtFiles = {};             // code -> { name, lastModified } from output listing
 let sbtCodes = [];             // raw codes from stock_list.csv (settings editor)
 let sbtNames = {};             // numeric-code -> Chinese name, parsed from _summary.json
 let sbtDriveBase = "";         // resolved /drives/{id}/items/{id} base (shared mode)
 let sbtOwnRootBase = "";       // resolved /me/drive/root:/... base (owner mode)
 let sbtChipRanking = null;     // cached parsed output/_chip_ranking.json
 let sbtChipRankingVersion = 0;
 const SBT_DEFAULT_RANK_SORT = "default";
 let sbtRankSort = { col: SBT_DEFAULT_RANK_SORT, dir: 1 };
 let sbtHeldCodes = new Set();
 let sbtHoldingsLoaded = false;
 let sbtHoldingsMustFetch = false;
 let sbtHoldingsVersion = 0;
 let sbtChipExpandCode = "";    // stock_cn of the currently expanded/highlighted row ("" = none)
 const SBT_VALUATION_SETTINGS_FILE = "valuation-settings.json";
 let sbtValuationSettings = { version: 2, defaults: {}, stocks: {} };
 let sbtValuationEtag = null;
 let sbtValuationSettingsError = "";
 let sbtOpportunityBaseline = null;
 let sbtOpportunitySaving = false;
 
 // True only for the folder owner — gates all write actions (add/delete/trigger).
  function sbtCanEdit() {
    return userRole === "owner";
  }
 
 // Resolve the folder base once. In shared mode we address children with the
 // drive-item form `${base}:/child`; in owner mode with `${base}/child` (base
 // already ends in `root:/Apps/StockBatchTracker`). sbtChildUrl() hides the
 // difference so every caller uses one relative-path form.
 async function sbtResolveFolder(token) {
   if (sbtDriveBase || sbtOwnRootBase) return;
   if (!SBT_FOLDER_SHARE_URL) {
     const p = SBT_FOLDER_PATH.replace(/^\/+/, "");
     sbtOwnRootBase = `${GRAPH}/me/drive/root:/${encodeURI(p)}`;
     return;
   }
   const sid = encodeShareUrl(SBT_FOLDER_SHARE_URL);
   const res = await fetch(
     `${GRAPH}/shares/${sid}/driveItem?$select=id,parentReference`,
     { headers: { Authorization: "Bearer " + token } }
   );
   if (!res.ok) throw new Error("无法访问股票基本面文件夹：" + res.status + " " + (await res.text()));
   const item = await res.json();
   const driveId = item.parentReference && item.parentReference.driveId;
   sbtDriveBase = `${GRAPH}/drives/${driveId}/items/${item.id}`;
 }
 
 // Build a Graph URL for a child path (e.g. "output/_summary.json") + optional
 // action suffix (e.g. ":/content", ":/children?...", or "" for the item).
 function sbtChildUrl(rel, suffix) {
   suffix = suffix || "";
   const r = rel.replace(/^\/+/, "");
   if (sbtDriveBase) return `${sbtDriveBase}:/${r}${suffix}`;
   // owner mode: base ends in `root:/folder`; child join needs a leading `/`.
   return `${sbtOwnRootBase}/${r}${suffix}`;
 }
 
 // List *.json under the output/ subfolder.
 async function sbtListOutputs(token) {
   await sbtResolveFolder(token);
   const url = sbtChildUrl("output", ":/children?$select=name,lastModifiedDateTime&$top=200");
  const res = await fetch(url, { headers: { Authorization: "Bearer " + token } });
  if (res.status === 404) return [];
  if (!res.ok) throw new Error("无法列出 output 文件夹：" + res.status + " " + (await res.text()));
  const j = await res.json();
  return (j.value || []).filter((f) => /\.json$/i.test(f.name || ""));
}

// Read + parse one JSON file (path relative to the StockBatchTracker folder).
 async function sbtReadJson(token, relPath) {
   await sbtResolveFolder(token);
   const url = sbtChildUrl(relPath, ":/content");
  const res = await fetch(url, { headers: { Authorization: "Bearer " + token } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error("读取失败 " + relPath + "：" + res.status);
  try { return await res.json(); } catch { return null; }
}

async function sbtReadValuationSettings(token) {
  await sbtResolveFolder(token);
  const res = await fetch(sbtChildUrl(SBT_VALUATION_SETTINGS_FILE, ":/content"), {
    cache: "no-store", headers: { Authorization: "Bearer " + token },
  });
  if (res.status === 404) return { data: { version: 2, defaults: {}, stocks: {} }, etag: null };
  if (!res.ok) throw new Error("读取估值参数失败：" + res.status);
   let data = null; try { data = await res.json(); }
   catch { throw new Error("估值参数文件不是有效 JSON。"); }
  data = data && typeof data === "object" ? data : {};
   if (!data.defaults || typeof data.defaults !== "object" || Array.isArray(data.defaults) ||
       !data.stocks || typeof data.stocks !== "object" || Array.isArray(data.stocks)) {
     throw new Error("估值参数文件结构无效。");
   }
  data.version = 2;
  let etag = res.headers.get("ETag");
  if (!etag) {
    const meta = await fetch(sbtChildUrl(SBT_VALUATION_SETTINGS_FILE, "?$select=eTag"), {
      cache: "no-store", headers: { Authorization: "Bearer " + token },
    });
    if (meta.ok) { const item = await meta.json(); etag = item.eTag || null; }
  }
  if (!etag) throw new Error("无法读取估值参数文件版本，请稍后重试。");
  return { data, etag };
}

async function sbtLoadValuationSettings(token) {
  try {
    const result = await sbtReadValuationSettings(token);
    sbtValuationSettings = result.data; sbtValuationEtag = result.etag; sbtValuationSettingsError = "";
  } catch (e) {
    sbtValuationSettings = { version: 2, defaults: {}, stocks: {} };
    sbtValuationEtag = null;
    sbtValuationSettingsError = e.message || String(e);
    console.warn("valuation settings:", e);
  }
}

async function sbtMutateStockSettings(code, mutate) {
  const token = await getToken();
  for (let attempt = 0; attempt < 4; attempt++) {
    const next = JSON.parse(JSON.stringify(sbtValuationSettings));
    next.version = 2; next.defaults = next.defaults || {}; next.stocks = next.stocks || {};
    const current = next.stocks[code] && typeof next.stocks[code] === "object"
      ? Object.assign({}, next.stocks[code]) : {};
    const updated = mutate(current);
    if (updated && Object.keys(updated).length) next.stocks[code] = updated;
    else delete next.stocks[code];
    const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json; charset=utf-8" };
    if (sbtValuationEtag) headers["If-Match"] = sbtValuationEtag;
    else headers["If-None-Match"] = "*";
    const res = await fetch(sbtChildUrl(SBT_VALUATION_SETTINGS_FILE, ":/content"), {
      method: "PUT", headers, body: "\uFEFF" + JSON.stringify(next),
    });
    if (res.ok) {
      const item = await res.json(); sbtValuationSettings = next; sbtValuationEtag = item.eTag || null; return;
    }
    if (res.status === 409 || res.status === 412) {
      const fresh = await sbtReadValuationSettings(token);
      sbtValuationSettings = fresh.data; sbtValuationEtag = fresh.etag; continue;
    }
    throw new Error("保存股票设置失败：" + res.status);
  }
  throw new Error("股票设置发生并发冲突，请重试。");
}

 async function sbtLoad(force) {
   sbtApplyPerms();
   if (sbtLoaded && !force) { return; }
  setStatus("正在载入股票基本面数据…", "info");
  const token = await getToken();
  await sbtLoadValuationSettings(token);
  const configuredCodes = new Set((await sbtReadStockList(token)).map(sbtCodeToCn).filter(Boolean));

   // Summary (optional; the per-stock files are the source of truth).
   sbtSummary = (await sbtReadJson(token, "output/_summary.json")) || [];
   sbtBuildNames();

  // List per-stock output files, but DON'T download them all — we lazy-load
  // each stock's JSON only when it's selected, and cache it locally.
  const files = await sbtListOutputs(token);
  sbtFiles = {};
  for (const f of files) {
    if (/^_/.test(f.name)) continue;             // skip _summary.json etc.
    const cn = f.name.replace(/\.json$/i, "");
    if (!configuredCodes.has(cn)) continue;
    sbtFiles[cn] = { name: f.name, lastModified: f.lastModifiedDateTime || "" };
  }
   if (force) sbtStocks = {};                      // drop in-memory cache on manual refresh
   if (force) {
     sbtChipRanking = null;                         // re-read the ranking file on refresh
     sbtChipRankingVersion++;
     sbtHoldingsLoaded = false;
     sbtHoldingsMustFetch = true;                   // do not reuse stockRecords after an external edit
     sbtHoldingsVersion++;
   }

  sbtLoaded = true;
  sbtPopulateSelect();                            // lazy-loads the selected stock only
  // If the 筹码排行 tab is currently visible, refresh it.
  if (els.sbtTabChip && !els.sbtTabChip.classList.contains("hidden")) {
    await sbtRenderChipRank();
  }
  const n = Object.keys(sbtFiles).length;
  if (els.sbtRecordCount) els.sbtRecordCount.textContent = n ? `${n} 只股票` : "";
  setStatus(n ? `已载入 ${n} 只股票（按需加载明细）。` : "未找到 output/*.json。", n ? "success" : "error", 4000);
}

// Lazy-load one stock's JSON, using a localStorage cache keyed by the file's
// lastModified (so a re-run of the batch auto-invalidates the stale copy).
async function sbtLoadStock(code) {
  if (sbtStocks[code]) return sbtStocks[code];
  const meta = sbtFiles[code];
  if (!meta) return null;
  const cacheKey = "sbt:" + meta.name;
  try {
    const raw = localStorage.getItem(cacheKey);
    if (raw) {
      const obj = JSON.parse(raw);
      if (obj && obj.lm === meta.lastModified && obj.data) {
        sbtStocks[code] = obj.data;
        return obj.data;
      }
    }
  } catch { /* ignore cache read errors */ }
  setStatus(`正在载入 ${code} 明细…`, "info");
  const token = await getToken();
  const data = await sbtReadJson(token, "output/" + meta.name);
  if (data) {
    sbtStocks[code] = data;
    try {
      localStorage.setItem(cacheKey, JSON.stringify({ lm: meta.lastModified, data }));
    } catch { /* quota/full — cache is best-effort */ }
    setStatus(`${code} 明细已载入。`, "success", 2000);
  }
  return data;
}

 // Parse the Chinese names out of _summary.json. Each row's "Stock Number"
 // looks like "{seq}--{stock}-{中文名}", e.g. "1--600519.ss-贵州茅台" or
 // "34--01548.HK-金斯瑞". We key by the leading numeric code (before the dot) so
 // it matches the dropdown's file code regardless of .ss/.SH suffix casing.
 function sbtBuildNames() {
   sbtNames = {};
   for (const r of (Array.isArray(sbtSummary) ? sbtSummary : [])) {
     const sn = String((r && r["Stock Number"]) || "");
     const rest = sn.split("--").slice(1).join("--");   // drop the "{seq}--" prefix
     if (!rest) continue;
     const dash = rest.indexOf("-");
     if (dash < 0) continue;
     const stock = rest.slice(0, dash);
     const name = rest.slice(dash + 1).trim();
     const numeric = stock.split(".")[0].trim();
     if (numeric && name) sbtNames[numeric] = name;
   }
 }

 // Chinese name for a dropdown code: prefer the summary map (available upfront
 // for all stocks), fall back to a loaded stock's own stock_name.
 function sbtNameFor(code) {
   const numeric = String(code).split(".")[0].trim();
   return sbtNames[numeric] || (sbtStocks[code] && sbtStocks[code].stock_name) || "";
 }

 function sbtPopulateSelect() {
   const codes = Object.keys(sbtFiles).sort();
   const prev = els.sbtSelect.value;
   els.sbtSelect.innerHTML = "";
   for (const code of codes) {
     const opt = document.createElement("option");
     const nm = sbtNameFor(code);
     opt.value = code;
     opt.textContent = nm ? `${code} ${nm}` : code;
     els.sbtSelect.appendChild(opt);
   }
  if (codes.length) {
    els.sbtSelect.value = codes.includes(prev) ? prev : codes[0];
    sbtRenderDetail(els.sbtSelect.value).catch((e) =>
      setStatus("载入明细失败：" + (e.message || e), "error"));
  } else {
    els.sbtDetailCard.classList.add("hidden");
  }
}

// Load the pre-aggregated ranking file (output/_chip_ranking.json). Cached in
// memory; re-read on demand. Returns [] if absent.
async function sbtLoadChipRanking() {
  if (sbtChipRanking) return sbtChipRanking;
  const version = sbtChipRankingVersion;
  const token = await getToken();
  const rows = (await sbtReadJson(token, "output/_chip_ranking.json")) || [];
  if (version === sbtChipRankingVersion) sbtChipRanking = rows;
  return version === sbtChipRankingVersion ? rows : sbtLoadChipRanking();
}

// Build a numeric-code -> {profit, liab, div} bool map from _summary.json,
// so the 3 汇总 flags can be joined onto each ranking row.
function sbtSummaryFlags() {
  const map = {};
  const truthy = (v) => (String(v) === "True" || v === true);
  for (const r of (Array.isArray(sbtSummary) ? sbtSummary : [])) {
    const sn = String((r && r["Stock Number"]) || "");
    const rest = sn.split("--").slice(1).join("--");     // drop "{seq}--"
    const stock = rest.split("-")[0] || "";              // e.g. 600519.ss / 01548.HK
    const numeric = stock.split(".")[0].trim();
    if (!numeric) continue;
    map[numeric] = {
      b_profit: truthy(r["利润表现好"]),
      b_liab: truthy(r["流动负债不高"]),
      b_div: truthy(r["分红多"]),
    };
  }
  return map;
}

// Collapse the inline chip chart (move the reusable block back to its hidden
// home). keepHighlight=true leaves the clicked row highlighted.
function sbtChipCollapse(keepHighlight) {
  const expandTr = els.sbtChipRankBody && els.sbtChipRankBody.querySelector("tr.sbt-chip-expand");
  if (els.sbtChipCard && els.sbtChipHidden && els.sbtChipCard.parentElement !== els.sbtChipHidden) {
    els.sbtChipHidden.appendChild(els.sbtChipCard);
  }
  if (els.sbtChipHidden) els.sbtChipHidden.classList.add("hidden");
  if (els.sbtChipActions) els.sbtChipActions.classList.add("hidden");
  if (expandTr) expandTr.remove();
  if (!keepHighlight) {
    sbtChipExpandCode = "";
    if (els.sbtChipRankBody) els.sbtChipRankBody.querySelectorAll("tr.sbt-rank-active")
      .forEach((tr) => tr.classList.remove("sbt-rank-active"));
  }
}

// Expand the chip chart for `code` directly below its ranking row `tr`.
function sbtChipExpandRow(tr, code) {
  // Toggle off only when this exact row is genuinely expanded. A highlighted
  // row may remain after blank-area collapse, so the code alone is insufficient.
  const openRow = els.sbtChipRankBody &&
    els.sbtChipRankBody.querySelector("tr.sbt-chip-expand");
  if (sbtChipExpandCode === code && openRow) {
    sbtChipCollapse(false);
    return;
  }
  sbtChipCollapse(false);
  sbtChipExpandCode = code;
  tr.classList.add("sbt-rank-active");
  const ncols = tr.children.length;
  const exTr = document.createElement("tr");
  exTr.className = "sbt-chip-expand";
  const td = document.createElement("td");
  td.colSpan = ncols;
  exTr.appendChild(td);
  tr.after(exTr);
  els.sbtChipHidden.classList.remove("hidden");
  td.appendChild(els.sbtChipCard);           // move the reusable block here
  // Clear the previous stock's chart/metrics immediately so it doesn't flash
  // while the new stock's data loads (sbtRenderChip is async).
  if (els.sbtChipSvg) els.sbtChipSvg.innerHTML = "";
  if (els.sbtChipMeta) els.sbtChipMeta.textContent = "";
  if (els.sbtChipMetrics) els.sbtChipMetrics.innerHTML = "";
  if (els.sbtChipTitle) els.sbtChipTitle.textContent = "载入中…";
  if (els.sbtChipEmpty) els.sbtChipEmpty.classList.add("hidden");
  sbtRenderChip(code).catch((e) =>
    setStatus("载入筹码分布失败：" + (e.message || e), "error"));
}

// Sort the ranking list per sbtRankSort. Nulls always sink to the bottom for
// numeric columns; bool columns put True first on asc.
function sbtSortRanking(list) {
  const { col, dir } = sbtRankSort;
  const arr = list.slice();
  if (col === SBT_DEFAULT_RANK_SORT) {
    arr.sort(StockRanking.defaultCompare);
  } else if (col === "stock") {
    arr.sort((a, b) => {
      const ak = `${a.stock_cn || ""} ${a.stock_name || ""}`;
      const bk = `${b.stock_cn || ""} ${b.stock_name || ""}`;
      return dir * ak.localeCompare(bk, "zh");
    });
  } else if (col === "potential_opportunity") {
    arr.sort((a, b) => {
      const av = a[col] == null ? null : (a[col] ? 1 : 0);
      const bv = b[col] == null ? null : (b[col] ? 1 : 0);
      if (av == null && bv == null) return String(a.stock_cn || "").localeCompare(String(b.stock_cn || ""));
      if (av == null) return 1;
      if (bv == null) return -1;
      const result = dir === 1 ? bv - av : av - bv;
      return result || String(a.stock_cn || "").localeCompare(String(b.stock_cn || ""));
    });
  } else if (col === "b_profit" || col === "b_liab" || col === "b_div") {
    arr.sort((a, b) => {
      const av = a[col] ? 1 : 0, bv = b[col] ? 1 : 0;
      return dir * (bv - av);   // dir=1 (asc) => True first
    });
  } else {
    arr.sort((a, b) => {
      const av = (a && a[col] != null) ? a[col] : null;
      const bv = (b && b[col] != null) ? b[col] : null;
      if (av == null && bv == null) return 0;
      if (av == null) return 1;    // nulls last regardless of dir
      if (bv == null) return -1;
      return dir * (av - bv);
    });
  }
  return arr;
}

// Render the merged 筹码排行 table (ranking + summary flags), with sortable
// headers and inline chip-chart expansion on row click.
async function sbtRenderChipRank() {
  await sbtLoadHoldings();
  const rows = await sbtLoadChipRanking();
  const flags = sbtSummaryFlags();
  let list = (Array.isArray(rows) ? rows : [])
    // Only show stocks whose output/{code}.json still exists (deleted stocks
    // stay in the aggregate file until the next full batch, but must not show).
    .filter((r) => r && r.stock_cn && Object.prototype.hasOwnProperty.call(sbtFiles, r.stock_cn))
    .map((r) => {
      const numeric = String(r.stock_cn || "").split(".")[0].trim();
      const f = flags[numeric] || {};
      const manual = (sbtValuationSettings.stocks || {})[r.stock_cn] || {};
      return Object.assign({}, r, {
        b_profit: !!f.b_profit, b_liab: !!f.b_liab, b_div: !!f.b_div,
        is_held: sbtHeldCodes.has(StockRanking.canonicalCode(r.stock_cn)),
        potential_opportunity: manual.potential_opportunity == null ? null : !!manual.potential_opportunity,
        target_price: manual.target_price == null ? null : Number(manual.target_price),
        opportunity_reason: manual.opportunity_reason || "",
      });
    });
  sbtChipCollapse(false);           // reset any open chart before re-render
  list = sbtSortRanking(list);

  const has = list.length > 0;
  if (els.sbtChipRankEmpty) els.sbtChipRankEmpty.classList.toggle("hidden", has);
  if (els.sbtChipRankMeta) els.sbtChipRankMeta.textContent = has ? `共 ${list.length} 只` : "";
  if (els.sbtResetSortBtn) els.sbtResetSortBtn.disabled = sbtRankSort.col === SBT_DEFAULT_RANK_SORT;
  if (els.sbtChipRankPriceTh) {
    let repDate = "";
    for (const r of list) { if (r && r.as_of && String(r.as_of) > repDate) repDate = String(r.as_of); }
    els.sbtChipRankPriceTh.textContent = repDate ? `${repDate}当前股价` : "当前股价";
  }
  // header sort arrows
  if (els.sbtChipRankTable) {
    els.sbtChipRankTable.querySelectorAll("th.sbt-sortable").forEach((th) => {
      const c = th.getAttribute("data-sort");
      const base = th.getAttribute("data-label") || th.textContent.replace(/[▲▼]\s*$/, "").trim();
      th.setAttribute("data-label", base);
      th.textContent = base + (c === sbtRankSort.col ? (sbtRankSort.dir === 1 ? " ▲" : " ▼") : "");
    });
    // dynamic 收盘价 header keeps its date; re-apply arrow if it's the sort col
    if (els.sbtChipRankPriceTh) {
      const c = "latest_close";
      let repDate = "";
      for (const r of list) { if (r && r.as_of && String(r.as_of) > repDate) repDate = String(r.as_of); }
      const base = (repDate ? `${repDate}当前股价` : "当前股价");
      els.sbtChipRankPriceTh.setAttribute("data-label", base);
      els.sbtChipRankPriceTh.textContent = base + (c === sbtRankSort.col ? (sbtRankSort.dir === 1 ? " ▲" : " ▼") : "");
    }
  }
  if (!els.sbtChipRankBody) return;
  els.sbtChipRankBody.innerHTML = "";
  const pct = (v) => (v == null ? "—" : (v * 100).toFixed(1) + "%");
  const num = (v) => (v == null ? "—" : Number(v).toFixed(2));
  const rng = (lo, hi) => (lo == null || hi == null) ? "—" : `${lo} ~ ${hi}`;
  const yn = (v) => v ? "✔" : "✘";
  const opportunity = (v) => v === true ? "是" : v === false ? "否" : "—";
  for (const r of list) {
    const code = r.stock_cn || "";
    const nm = r.stock_name || sbtNameFor(code) || "";
    const tr = document.createElement("tr");
    tr.className = "sbt-rank-row" + (code === sbtChipExpandCode ? " sbt-rank-active" : "");
    tr.dataset.stockCode = code;
    tr.innerHTML =
      `<td>${escapeHtml((r.is_held ? "*" : "") + (nm ? `${code} ${nm}` : code))}</td>` +
      `<td class="sbt-c strong">${opportunity(r.potential_opportunity)}</td>` +
      `<td class="num">${escapeHtml(String(num(r.target_price)))}</td>` +
      `<td class="num">${escapeHtml(String(num(r.latest_close)))}</td>` +
      `<td class="sbt-opportunity-reason-cell" title="${escapeHtml(r.opportunity_reason || "")}">${escapeHtml(r.opportunity_reason || "—")}</td>` +
      `<td class="num strong">${pct(r.profit_ratio)}</td>` +
      `<td class="num">${escapeHtml(String(num(r.avg_cost)))}</td>` +
      `<td class="num">${escapeHtml(rng(r.cost_90_low, r.cost_90_high))}</td>` +
      `<td class="sbt-c">${yn(r.b_profit)}</td>` +
      `<td class="sbt-c">${yn(r.b_liab)}</td>` +
      `<td class="sbt-c">${yn(r.b_div)}</td>` +
      `<td class="num">${escapeHtml(String(num(r.asset_value_per_share)))}</td>` +
      `<td class="num">${escapeHtml(String(num(r.epv_per_share)))}</td>` +
      `<td class="num">${escapeHtml(String(num(r.epv_minus_asset_value)))}</td>` +
      `<td class="num">${escapeHtml(String(num(r.latest_close)))}</td>` +
      `<td class="num strong">${pct(r.epv_margin_of_safety)}</td>`;
    tr.onclick = () => sbtChipExpandRow(tr, code);
    els.sbtChipRankBody.appendChild(tr);
  }
}

async function sbtLoadHoldings() {
  if (sbtHoldingsLoaded) return;
  const version = sbtHoldingsVersion;
  let records = stockLoaded && !sbtHoldingsMustFetch ? stockRecords : null;
  try {
    if (!records) {
      const token = await getToken();
      await stkResolveFolder(token);
      const liveEtag = await stkReadETag(token, STOCK_RECORDS_FILE);
      const cached = liveEtag ? await idbGet(STOCK_RECORDS_FILE) : null;
      if (cached && cached.etag === liveEtag && Array.isArray(cached.records)) {
        records = cached.records;
      } else {
        const result = await stkReadJson(token, STOCK_RECORDS_FILE);
        records = result.data && Array.isArray(result.data.records) ? result.data.records : [];
        if (result.exists && result.etag) idbSet(STOCK_RECORDS_FILE, result.etag, records);
      }
    }
  } catch (error) {
    console.warn("holding markers unavailable:", error);
    throw error;
  }
  if (version !== sbtHoldingsVersion) return sbtLoadHoldings();
  sbtHeldCodes = StockRanking.heldCodes(records || []);
  sbtHoldingsLoaded = true;
  sbtHoldingsMustFetch = false;
}

// Render the 筹码分布 (chip distribution) tab: a horizontal histogram of chip
// weight by price level, plus summary metrics (获利比例 / 平均成本 / 90-70 成本区间
// / 集中度). Data comes from d.chip_distribution written by the batch.
async function sbtRenderChip(code) {
  if (!els.sbtChipCard) return;
  if (!code) { els.sbtChipCard.classList.add("hidden"); return; }
  const d = await sbtLoadStock(code);
  if (!d) { els.sbtChipCard.classList.add("hidden"); return; }
  els.sbtChipCard.classList.remove("hidden");
  els.sbtChipTitle.innerHTML = "";
  const stockLink = document.createElement("button");
  stockLink.type = "button";
  stockLink.className = "sbt-chip-title-link";
  stockLink.textContent = d.stock_cn || code;
  stockLink.title = "查看该股票详情";
  stockLink.onclick = async (e) => {
    e.stopPropagation();
    if (els.sbtSelect && Array.from(els.sbtSelect.options).some((o) => o.value === code)) {
      els.sbtSelect.value = code;
    }
    sbtSwitchTab("detail");
    try {
      await sbtRenderDetail(code);
      window.scrollTo({ top: 0, behavior: "smooth" });
    } catch (err) {
      setStatus("载入详情失败：" + (err.message || err), "error");
    }
  };
  els.sbtChipTitle.appendChild(stockLink);
  if (els.sbtChipActions) {
    els.sbtChipActions.dataset.stockCode = code;
    els.sbtChipActions.classList.toggle("hidden", !sbtCanEdit());
  }

  const cyq = d.chip_distribution;
  const hasData = cyq && Array.isArray(cyq.prices) && Array.isArray(cyq.weights)
    && cyq.prices.length === cyq.weights.length && cyq.prices.length > 1;
  els.sbtChipEmpty.classList.toggle("hidden", !!hasData);
  if (!hasData) {
    els.sbtChipSvg.innerHTML = "";
    els.sbtChipMeta.textContent = "";
    els.sbtChipMetrics.innerHTML = "";
    return;
  }

  els.sbtChipMeta.textContent = (cyq.as_of ? "数据日期: " + cyq.as_of : "")
    + (cyq.latest_close != null ? "　收盘价: " + cyq.latest_close : "");

  const pct = (v) => (v == null ? "—" : (v * 100).toFixed(1) + "%");
  const num = (v) => (v == null ? "—" : v);
  const metric = (label, val) =>
    `<div class="sbt-chip-metric"><span class="sbt-chip-mlabel">${label}</span>` +
    `<span class="sbt-chip-mval">${val}</span></div>`;
  els.sbtChipMetrics.innerHTML =
    metric("获利比例", pct(cyq.profit_ratio)) +
    metric("平均成本", num(cyq.avg_cost)) +
    metric("90%成本区间", `${num(cyq.cost_90_low)} ~ ${num(cyq.cost_90_high)}`) +
    '<div class="sbt-chip-break"></div>' +
    metric("90%集中度", pct(cyq.concentration_90)) +
    metric("70%成本区间", `${num(cyq.cost_70_low)} ~ ${num(cyq.cost_70_high)}`) +
    metric("70%集中度", pct(cyq.concentration_70));

  // --- horizontal histogram SVG (Y = price high->low, X = chip weight) ---
  const prices = cyq.prices, weights = cyq.weights;
  const W = 460, H = 360, padL = 46, padR = 14, padT = 10, padB = 22;
  const pMin = Math.min(...prices), pMax = Math.max(...prices);
  const wMax = Math.max(...weights, 1e-9);
  const plotH = H - padT - padB, plotW = W - padL - padR;
  const yOf = (p) => padT + (pMax - p) / (pMax - pMin || 1) * plotH; // high at top
  const xOf = (w) => padL + (w / wMax) * plotW;
  const band = plotH / prices.length;
  const barH = Math.max(1, band * 0.9);

  els.sbtChipSvg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  let svg = "";
  // bars
  for (let i = 0; i < prices.length; i++) {
    if (weights[i] <= 0) continue;
    const y = yOf(prices[i]) - barH / 2;
    const w = xOf(weights[i]) - padL;
    const profit = cyq.latest_close != null && prices[i] <= cyq.latest_close;
    svg += `<rect class="sbt-chip-bar ${profit ? "sbt-chip-profit" : "sbt-chip-loss"}" ` +
      `x="${padL}" y="${y.toFixed(1)}" width="${Math.max(0, w).toFixed(1)}" height="${barH.toFixed(1)}"></rect>`;
  }
  // Y axis price labels (~6 ticks)
  const ticks = 6;
  for (let t = 0; t <= ticks; t++) {
    const p = pMin + (pMax - pMin) * t / ticks;
    const y = yOf(p);
    svg += `<text class="lc-ylabel" x="${padL - 6}" y="${(y + 3).toFixed(1)}" text-anchor="end">${p.toFixed(2)}</text>`;
    svg += `<line class="lc-grid" x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}"></line>`;
  }
  // current price line
  if (cyq.latest_close != null && cyq.latest_close >= pMin && cyq.latest_close <= pMax) {
    const y = yOf(cyq.latest_close);
    svg += `<line class="sbt-chip-cur" x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}"></line>`;
    svg += `<text class="sbt-chip-curlbl" x="${W - padR}" y="${(y - 3).toFixed(1)}" text-anchor="end">现价 ${cyq.latest_close}</text>`;
  }
  // avg cost line
  if (cyq.avg_cost != null && cyq.avg_cost >= pMin && cyq.avg_cost <= pMax) {
    const y = yOf(cyq.avg_cost);
    svg += `<line class="sbt-chip-avg" x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}"></line>`;
    svg += `<text class="sbt-chip-avglbl" x="${W - padR}" y="${(y + 12).toFixed(1)}" text-anchor="end">均价 ${cyq.avg_cost}</text>`;
  }
  els.sbtChipSvg.innerHTML = svg;
}


 // Strip the tax parenthetical from a dividend-plan string, e.g.
 // "10派3.00元(含税,扣税后2.70元)" -> "10派3.00元". Handles full/half-width
 // parens and multiple occurrences.
 function sbtStripTax(s) {
   return String(s).replace(/[（(]\s*含税[^）)]*[）)]/g, "").replace(/元/g, "").trim();
 }

 // Show only the date part (YYYY-MM-DD) of a dividend date value. Handles
 // "2024-03-15 00:00:00" strings and epoch-millisecond timestamps.
 function sbtDateOnly(v) {
   if (v === null || v === undefined || v === "") return "";
   const s = String(v).trim();
   const m = s.match(/^\d{4}-\d{2}-\d{2}/);
   if (m) return m[0];
   if (/^\d+$/.test(s)) {
     const d = new Date(Number(s));
     if (!isNaN(d.getTime())) return d.toISOString().slice(0, 10);
   }
   return s.slice(0, 10);
 }

 function sbtValuationAssumptions(code) {
   return Object.assign({}, ValueInvesting.defaults,
     sbtValuationSettings.defaults || {},
     (sbtValuationSettings.stocks || {})[code] || {});
 }

 function sbtValuationInputAssumptions() {
   const pct = (element, min, max) => {
     const value = Number(element.value);
     if (element.value.trim() === "" || !isFinite(value) || value < min || value > max) {
       throw new Error(`估值参数必须在 ${min}% 到 ${max}% 之间。`);
     }
     return value / 100;
   };
   return {
     receivables: pct(els.sbtValReceivables, 0, 150), inventory: pct(els.sbtValInventory, 0, 150),
     fixed_assets: pct(els.sbtValFixed, 0, 150), other_assets: pct(els.sbtValOther, 0, 150),
     capitalization_rate: pct(els.sbtValCapRate, 1, 50), fallback_tax_rate: pct(els.sbtValTax, 0, 60),
   };
 }

 function sbtSetValuationInputs(settings) {
   els.sbtValReceivables.value = (settings.receivables * 100).toFixed(0);
   els.sbtValInventory.value = (settings.inventory * 100).toFixed(0);
   els.sbtValFixed.value = (settings.fixed_assets * 100).toFixed(0);
   els.sbtValOther.value = (settings.other_assets * 100).toFixed(0);
   els.sbtValCapRate.value = (settings.capitalization_rate * 100).toFixed(1);
   els.sbtValTax.value = (settings.fallback_tax_rate * 100).toFixed(0);
 }

 function sbtValMoney(value, currency) {
   if (value == null || !isFinite(value)) return "—";
   const cur = String(currency || "CNY").toUpperCase();
   const symbol = cur === "CNY" ? "¥" : cur === "USD" ? "US$" : cur === "HKD" ? "HK$" : cur + " ";
   const v = Number(value);
   return (v < 0 ? "-" : "") + symbol + groupBy4(Math.abs(v).toFixed(2));
 }

 function sbtRenderValuationCalculation(code, valuation, assumptions) {
   const result = ValueInvesting.calculate(valuation.raw_periods, assumptions, valuation.snapshot);
   const effectiveSnapshot = valuation.snapshot || (valuation.raw_periods && valuation.raw_periods[0]) || {};
   const currency = valuation.currency || (valuation.quote && valuation.quote.currency) || "CNY";
   const rawPrice = valuation.quote && valuation.quote.current_price;
   const price = rawPrice === null || rawPrice === undefined || rawPrice === "" ? null : Number(rawPrice);
   const av = result.asset_value && result.asset_value.per_share;
   const epv = result.epv && result.epv.per_share;
   const metric = (label, value, detail) => `<div class="sbt-val-metric"><span>${label}</span>` +
     `<strong>${value}</strong>${detail ? `<small>${detail}</small>` : ""}</div>`;
   const margin = (value) => price > 0 && value > 0 ? ((1 - price / value) * 100).toFixed(1) + "%" : "—";
   els.sbtValuationSummary.innerHTML =
     metric("每股资产价值 AV", sbtValMoney(av, currency), "安全边际 " + margin(av)) +
     metric("每股盈利能力价值 EPV", sbtValMoney(epv, currency), "安全边际 " + margin(epv)) +
     metric("当前股价", sbtValMoney(price, currency), valuation.quote && valuation.quote.as_of ? sbtDateOnly(valuation.quote.as_of) : "") +
     metric("EPV - AV", sbtValMoney(epv != null && av != null ? epv - av : null, currency),
       epv != null && av != null ? (epv > av ? "可能存在竞争优势" : "资产盈利能力偏弱") : "");
   const missing = result.missing || [];
   const negativeAv = av != null && av < 0
     ? "当前 AV 为负：调整后资产小于总负债与少数股东权益之和；可在明细中核对资产系数。" : "";
   const warning = sbtValuationSettingsError ? "共享参数读取失败，当前显示默认值且禁止保存：" + sbtValuationSettingsError
     : (missing.length ? "数据不完整，暂不能计算全部估值：" + missing.join("、") : negativeAv);
   els.sbtValuationMessage.classList.toggle("hidden", !warning);
   els.sbtValuationMessage.textContent = warning;
   const epvRow = result.epv || {};
   const avRow = result.asset_value || {};
   els.sbtValuationAudit.innerHTML = `<dl>` +
     `<dt>资产快照</dt><dd>${escapeHtml(String(effectiveSnapshot.date || valuation.as_of || "—"))}（${valuation.snapshot_type === "interim" ? "半年报" : "年报"}）</dd>` +
     `<dt>盈利基准年报</dt><dd>${escapeHtml(String(valuation.as_of || "—"))}</dd>` +
     `<dt>正常化 EBIT 率</dt><dd>${epvRow.normalized_ebit_margin == null ? "—" : (epvRow.normalized_ebit_margin * 100).toFixed(2) + "%"}</dd>` +
     `<dt>有效税率</dt><dd>${epvRow.effective_tax_rate == null ? "—" : (epvRow.effective_tax_rate * 100).toFixed(2) + "%"}</dd>` +
     `<dt>正常化经营收益</dt><dd>${sbtValMoney(epvRow.normalized_operating_earnings, currency)}</dd>` +
     `<dt>维持性资本开支</dt><dd>${sbtValMoney(epvRow.maintenance_capex, currency)}（等于正常化折旧摊销）</dd>` +
     `<dt>账面总资产</dt><dd>${sbtValMoney(effectiveSnapshot.total_assets, currency)}</dd>` +
     `<dt>调整后资产</dt><dd>${sbtValMoney(avRow.adjusted_assets, currency)}</dd>` +
     `<dt>总负债</dt><dd>${sbtValMoney(effectiveSnapshot.total_liabilities, currency)}</dd>` +
     `<dt>少数股东权益</dt><dd>${sbtValMoney(effectiveSnapshot.minority_interest, currency)}</dd>` +
     `<dt>股东资产价值 AV</dt><dd>${sbtValMoney(avRow.equity_value, currency)}</dd>` +
     `<dt>资本成本</dt><dd>${(assumptions.capitalization_rate * 100).toFixed(1)}%</dd></dl>`;
   const assetScenarios = [
     ["清算情景", { receivables: .75, inventory: .50, fixed_assets: .35, other_assets: .25 }],
     ["当前 AV 参数", assumptions],
     ["调整净资产情景", { receivables: 1, inventory: 1, fixed_assets: 1, other_assets: 1 }],
   ];
   const rates = [...new Set([.08, assumptions.capitalization_rate, .10, .12])].sort((a, b) => a - b);
   els.sbtValSensitivity.innerHTML = `<thead><tr><th>情景</th><th>每股价值</th><th>安全边际</th></tr></thead><tbody>` +
     assetScenarios.map(([label, scenario]) => {
       const row = ValueInvesting.calculate(valuation.raw_periods, Object.assign({}, assumptions, scenario), valuation.snapshot);
       const value = row.asset_value && row.asset_value.per_share;
       return `<tr class="${label === "当前 AV 参数" ? "sbt-val-base" : ""}"><td>${label}</td><td>${sbtValMoney(value, currency)}</td><td>${margin(value)}</td></tr>`;
     }).join("") + rates.map((rate) => {
       const row = ValueInvesting.calculate(valuation.raw_periods, Object.assign({}, assumptions, { capitalization_rate: rate }), valuation.snapshot);
       const value = row.epv && row.epv.per_share;
       return `<tr class="${Math.abs(rate - assumptions.capitalization_rate) < .0001 ? "sbt-val-base" : ""}"><td>EPV ${(rate * 100).toFixed(1)}%</td><td>${sbtValMoney(value, currency)}</td><td>${margin(value)}</td></tr>`;
     }).join("") + `</tbody>`;
   const quoteDate = valuation.quote && valuation.quote.as_of ? sbtDateOnly(valuation.quote.as_of) : "—";
   const snapshotDate = (valuation.snapshot && valuation.snapshot.date) || valuation.as_of || "—";
   els.sbtValuationMeta.textContent = `资产截至 ${snapshotDate}（${valuation.snapshot_type === "interim" ? "半年报" : "年报"}） · 股价截至 ${quoteDate} · 盈利使用 ${valuation.periods_used || 0} 年年报`;
 }

 function sbtRenderValuation(code, data) {
   const valuation = data && data.valuation;
   els.sbtValuationCard.classList.toggle("hidden", !valuation);
   if (!valuation) return;
   if (valuation.applicable === false) {
     els.sbtValuationSummary.innerHTML = ""; els.sbtValSensitivity.innerHTML = "";
     els.sbtValuationMessage.classList.remove("hidden");
     els.sbtValuationMessage.textContent = valuation.reason || "当前模型不适用于该公司。";
     els.sbtValuationDetails.classList.add("hidden"); return;
   }
   els.sbtValuationDetails.classList.remove("hidden");
   const assumptions = sbtValuationAssumptions(code);
   sbtSetValuationInputs(assumptions);
   [els.sbtValReceivables, els.sbtValInventory, els.sbtValFixed, els.sbtValOther,
     els.sbtValCapRate, els.sbtValTax].forEach((input) => { input.disabled = !sbtCanEdit(); });
   els.sbtValSaveBtn.disabled = !sbtCanEdit() || !!sbtValuationSettingsError;
   els.sbtValResetBtn.disabled = !sbtCanEdit() || !!sbtValuationSettingsError;
   sbtRenderValuationCalculation(code, valuation, assumptions);
 }

  async function sbtSaveValuationAssumptions(reset) {
   const code = els.sbtSelect.value, data = sbtStocks[code];
   if (!code || !data || !data.valuation || !sbtCanEdit()) return;
    const valuationKeys = ["receivables", "inventory", "fixed_assets", "other_assets",
      "capitalization_rate", "fallback_tax_rate"];
    const value = reset ? null : sbtValuationInputAssumptions();
    await sbtMutateStockSettings(code, (current) => {
      valuationKeys.forEach((key) => delete current[key]);
      if (value) Object.assign(current, value);
      current.updated_at = new Date().toISOString(); current.updated_by = userEmail();
      return current;
    });
   if (els.sbtSelect.value === code) sbtRenderValuation(code, data);
    setStatus(reset ? "已恢复默认估值参数。" : "估值参数已保存。", "success", 2500);
  }

  function sbtOpportunityFor(code) {
    return Object.assign({}, (sbtValuationSettings.stocks || {})[code] || {});
  }

  function sbtOpportunityFormValue() {
    return StockRanking.opportunityForm(
      els.sbtOpportunitySelect.value,
      els.sbtOpportunityTarget.value,
      els.sbtOpportunityReason.value);
  }

  function sbtUpdateOpportunitySaveState() {
    const value = sbtOpportunityFormValue();
    const inputValid = els.sbtOpportunityTarget.validity.valid;
    const enabled = sbtCanEdit() && !sbtValuationSettingsError && !sbtOpportunitySaving &&
      value.valid && inputValid && value.reason.length <= 500 &&
      !StockRanking.sameOpportunity(value, sbtOpportunityBaseline);
    [els.sbtOpportunitySelect, els.sbtOpportunityTarget, els.sbtOpportunityReason]
      .forEach((element) => { element.disabled = !sbtCanEdit() || sbtOpportunitySaving; });
    els.sbtOpportunitySaveBtn.disabled = !enabled;
    els.sbtOpportunitySaveBtn.title = !sbtCanEdit() ? "仅管理员可保存"
      : sbtValuationSettingsError ? "股票设置载入失败"
      : value.status === "true" && value.target == null ? "潜在机会为是时必须填写目标价格"
      : !value.valid || !inputValid ? "目标价格必须是非负数字或留空"
      : value.reason.length > 500 ? "原因不能超过 500 字"
      : StockRanking.sameOpportunity(value, sbtOpportunityBaseline) ? "没有需要保存的修改"
      : sbtOpportunitySaving ? "正在保存…" : "";
  }

  function sbtAutoGrowOpportunityReason() {
    const textarea = els.sbtOpportunityReason;
    if (!textarea) return;
    textarea.style.height = "auto";
    textarea.style.height = Math.max(72, textarea.scrollHeight) + "px";
  }

  function sbtRenderOpportunity(code, data) {
    const value = sbtOpportunityFor(code);
    const currency = data && data.valuation && (data.valuation.currency ||
      (data.valuation.quote && data.valuation.quote.currency));
    els.sbtOpportunitySelect.value = value.potential_opportunity === true ? "true"
      : value.potential_opportunity === false ? "false" : "";
    els.sbtOpportunityTarget.value = value.target_price == null ? "" : value.target_price;
    els.sbtOpportunityCurrency.textContent = currency || (code.endsWith(".HK") ? "HKD" : "CNY");
    els.sbtOpportunityReason.value = value.opportunity_reason || "";
    sbtOpportunityBaseline = sbtOpportunityFormValue();
    sbtAutoGrowOpportunityReason();
    els.sbtOpportunityUpdated.textContent = value.opportunity_updated_at
      ? "更新于 " + sbtDateOnly(value.opportunity_updated_at) : "";
    sbtUpdateOpportunitySaveState();
  }

  async function sbtSaveOpportunity() {
    const code = els.sbtSelect.value;
    if (!code || !sbtCanEdit()) return;
    const status = els.sbtOpportunitySelect.value;
    const targetText = els.sbtOpportunityTarget.value.trim();
    const target = targetText === "" ? null : Number(targetText);
    const reason = els.sbtOpportunityReason.value.trim();
    if (status === "true" && target == null) {
      setStatus("潜在机会为是时必须填写目标价格。", "warn", 3000); return;
    }
    if (!els.sbtOpportunityTarget.validity.valid ||
        (target != null && (!isFinite(target) || target < 0))) {
      setStatus("目标价格必须是非负数字或留空。", "warn", 3000); return;
    }
    if (reason.length > 500) {
      setStatus("原因不能超过 500 字。", "warn", 3000); return;
    }
    const patch = {
      potential_opportunity: status === "true" ? true : status === "false" ? false : null,
      target_price: target,
      opportunity_reason: reason,
      opportunity_updated_at: new Date().toISOString(),
      opportunity_updated_by: userEmail(),
    };
    sbtOpportunitySaving = true;
    sbtUpdateOpportunitySaveState();
    try {
      await sbtMutateStockSettings(code, (current) => Object.assign(current, patch));
      if (els.sbtSelect.value === code) sbtRenderOpportunity(code, sbtStocks[code]);
      await sbtRenderChipRank().catch((error) =>
        console.warn("opportunity saved; ranking refresh failed:", error));
      setStatus("投资判断已保存。", "success", 2500);
    } finally {
      sbtOpportunitySaving = false;
      sbtUpdateOpportunitySaveState();
    }
  }

 async function sbtRenderDetail(code) {
   if (!code) { els.sbtDetailCard.classList.add("hidden"); return; }
   const d = await sbtLoadStock(code);
   if (els.sbtSelect.value !== code) return;
  if (!d) { els.sbtDetailCard.classList.add("hidden"); return; }
  els.sbtDetailCard.classList.remove("hidden");
  els.sbtDetailTitle.textContent = `${d.stock_cn || code} ${d.stock_name || ""}`;
   els.sbtGenerated.textContent = d.generated ? "生成时间: " + d.generated : "";
   sbtRenderValuation(code, d);
   sbtRenderOpportunity(code, d);

  // Now that the name is known, enrich the dropdown option label.
  if (d.stock_name) {
    const opt = Array.from(els.sbtSelect.options).find((o) => o.value === code);
    if (opt && !/\s/.test(opt.textContent.trim())) opt.textContent = `${code} ${d.stock_name}`;
  }

  // Price source error: Tencent quote fetch failed on the last run, so
  // price-related metrics were NOT refreshed (they show the previous values).
  const priceErrBanner = d.price_source_error
    ? `<div class="sbt-gap-banner">⚠️ 股价数据获取失败（腾讯行情源暂时不可用），本次未更新股价相关指标，显示为上次数据。</div>`
    : "";

  // Price-range data gaps: years whose 后一年股价范围 is genuinely missing
  // because the auto-fetched daily history doesn't cover that window.
  const gaps = Array.isArray(d.price_range_gaps) ? d.price_range_gaps : [];
  const gapBanner = gaps.length
    ? `<div class="sbt-gap-banner">⚠️ 以下年份的「后一年股价范围」缺失（行情源未覆盖该时段）：` +
      `${gaps.map((g) => escapeHtml(String(g))).join("、")}。</div>`
    : "";

  // Checks.
  const checks = d.checks || {};
  const order = ["profit", "liabilities", "dividends"];
  els.sbtChecks.innerHTML = priceErrBanner + gapBanner + order.filter((k) => checks[k]).map((k) => {
    const c = checks[k];
    const cls = c.pass ? "sbt-pass" : "sbt-fail";
    return `<div class="sbt-check ${cls}">${escapeHtml(c.text || "")}</div>`;
  }).join("");

  // Last N days high/low.
  const l7 = d.last_7_days_high_low;
  els.sbtLast7.textContent = (l7 !== null && l7 !== undefined && l7 !== "")
    ? "近期高/低: " + (typeof l7 === "object" ? JSON.stringify(l7) : l7) : "";

  // Combined fundamentals table (pandas orient='split': columns/index/data).
  const cb = d.combined;
  const cbHead = els.sbtCombinedTable.querySelector("thead");
  const cbBody = els.sbtCombinedTable.querySelector("tbody");
   if (cb && cb.columns && cb.index && cb.data) {
     // Hide fully-empty columns: a report-period column with no value in ANY
     // row (e.g. an HK quarter the issuer never disclosed) is dropped entirely.
     const isEmptyCell = (v) =>
       v === null || v === undefined || String(v).trim() === "";
      const visibleCols = cb.columns
        .map((_, j) => j)
        .filter((j) => cb.index.some((_, i) =>
          !isEmptyCell((cb.data[i] || [])[j])));
      // Quarterly/interim report columns (Q1/H1/Q3) get a distinct background;
      // annual 12-31 columns retain the normal table background.
      const isQuarterCol = (j) => /-(03-31|06-30|09-30)$/.test(String(cb.columns[j]));
      cbHead.innerHTML = "<tr><th>指标</th>" +
        visibleCols.map((j) => `<th class="${isQuarterCol(j) ? "sbt-quarter-col" : ""}">${escapeHtml(String(cb.columns[j]))}</th>`).join("") + "</tr>";
      const visibleRows = cb.index
        .map((label, i) => ({ label, i }))
        .filter((row) => visibleCols.some((j) =>
          !isEmptyCell((cb.data[row.i] || [])[j])));
      cbBody.innerHTML = visibleRows.map(({ label, i }) => {
       // 每股派发股息 carries long plan text like "10派3.00元(含税,扣税后2.70元)";
       // drop the tax parenthetical for display and let the cell wrap (.sbt-plan)
       // so it doesn't force the whole column wide.
       const isPlan = String(label) === "每股派发股息";
       const cls = isPlan ? "sbt-c sbt-plan" : "sbt-c";
       // Emphasise the two decision rows (EPS and the 15x-PE fair price).
       const hl = label === "稀释后 每年/季度每股收益 元"
         || label === "市盈率15对应股价 元";
       return `<tr class="${hl ? "sbt-hl" : ""}"><td class="sbt-rowlabel">${escapeHtml(String(label))}</td>` +
         visibleCols.map((j) => {
           let s = isEmptyCell((cb.data[i] || [])[j]) ? "" : String((cb.data[i] || [])[j]);
           if (isPlan) s = sbtStripTax(s);
            const colCls = isQuarterCol(j) ? " sbt-quarter-col" : "";
            return `<td class="${cls}${colCls}">${escapeHtml(s)}</td>`;
         }).join("") + "</tr>";
     }).join("");
   } else {
    cbHead.innerHTML = "";
    cbBody.innerHTML = "<tr><td class='muted'>无财务指标数据</td></tr>";
  }

  // Dividends.
  const divs = Array.isArray(d.dividends) ? d.dividends : [];
  const dHead = els.sbtDividendTable.querySelector("thead");
  const dBody = els.sbtDividendTable.querySelector("tbody");
  if (divs.length) {
     dHead.innerHTML = "<tr><th>公告日期</th><th>股权登记日</th><th>分红方案</th></tr>";
     dBody.innerHTML = divs.map((r) =>
       `<tr><td>${escapeHtml(sbtDateOnly(r.REPORT_DATE))}</td>` +
       `<td>${escapeHtml(sbtDateOnly(r.EQUITY_RECORD_DATE))}</td>` +
       `<td>${escapeHtml(r.IMPL_PLAN_PROFILE || "")}</td></tr>`
     ).join("");
  } else {
    dHead.innerHTML = "";
    dBody.innerHTML = "<tr><td class='muted'>无分红记录</td></tr>";
  }
}

 function sbtSwitchTab(name) {
   if (name === "settings" && !sbtCanEdit()) name = "detail";
   const tabs = {
    detail: { panel: els.sbtTabDetail, btn: els.sbtTabDetailBtn },
    chip: { panel: els.sbtTabChip, btn: els.sbtTabChipBtn },
    settings: { panel: els.sbtTabSettings, btn: els.sbtTabSettingsBtn },
  };
  for (const k in tabs) {
    const active = k === name;
    if (tabs[k].panel) tabs[k].panel.classList.toggle("hidden", !active);
    if (tabs[k].btn) tabs[k].btn.classList.toggle("active", active);
  }
  if (name === "chip") {
    const activeRow = els.sbtChipRankBody && sbtChipExpandCode
      ? Array.from(els.sbtChipRankBody.querySelectorAll("tr.sbt-rank-row"))
        .find((tr) => tr.dataset.stockCode === sbtChipExpandCode)
      : null;
    if (activeRow) {
      requestAnimationFrame(() => activeRow.scrollIntoView({
        behavior: "smooth", block: "center", inline: "nearest",
      }));
    } else {
      sbtRenderChipRank().catch((e) =>
        setStatus("载入筹码排行失败：" + (e.message || e), "error"));
    }
  }
  if (name === "settings") {
    sbtLoadStockList().catch((e) =>
      setStatus("载入股票清单失败：" + (e.message || e), "error"));
  }
}

function sbtWireEvents() {
  els.sbtSelect.onchange = () => sbtRenderDetail(els.sbtSelect.value).catch((e) =>
    setStatus("载入明细失败：" + (e.message || e), "error"));
  els.sbtReloadBtn.onclick = async () => {
    try { await sbtLoad(true); }
    catch (e) { setStatus("刷新失败：" + (e.message || e), "error"); }
  };
  if (els.sbtDetailMailBtn) els.sbtDetailMailBtn.onclick = () => sbtSendDetailMail();
  els.sbtResetSortBtn.onclick = () => {
    sbtRankSort = { col: SBT_DEFAULT_RANK_SORT, dir: 1 };
    sbtRenderChipRank().catch((e) =>
      setStatus("恢复默认排序失败：" + (e.message || e), "error"));
  };
   els.sbtTabDetailBtn.onclick = () => sbtSwitchTab("detail");
   els.sbtTabSettingsBtn.onclick = () => sbtSwitchTab("settings");
   if (els.sbtTabChipBtn) els.sbtTabChipBtn.onclick = () => sbtSwitchTab("chip");
   // Sortable headers on the ranking table.
   if (els.sbtChipRankTable) {
     els.sbtChipRankTable.querySelectorAll("th.sbt-sortable").forEach((th) => {
       th.onclick = () => {
         const col = th.getAttribute("data-sort");
         if (!col) return;
         if (sbtRankSort.col === col) sbtRankSort.dir *= -1;
         else sbtRankSort = { col, dir: 1 };
         sbtRenderChipRank().catch((e) =>
           setStatus("排序失败：" + (e.message || e), "error"));
       };
     });
   }
   // Click on blank area (outside a ranking row / the expanded chart) collapses
   // the chart but keeps the row highlight.
   document.addEventListener("click", (e) => {
     if (!sbtChipExpandCode) return;
     if (els.sbtTabChip && els.sbtTabChip.classList.contains("hidden")) return;
     // Returning via the 筹码排行 tab must preserve the existing expanded row.
     if (els.sbtTabChipBtn &&
         (e.target === els.sbtTabChipBtn || els.sbtTabChipBtn.contains(e.target))) return;
     if (e.target.closest && e.target.closest(".sbt-rank-row, .sbt-chip-expand")) return;
     sbtChipCollapse(true);   // keep highlight
   });
   els.sbtAddBtn.onclick = sbtAddStock;
   els.sbtChipUpdateBtn.onclick = (e) => { e.stopPropagation(); sbtRunChipAction("update").catch((err) => setStatus(err.message || String(err), "error")); };
   els.sbtChipForceBtn.onclick = (e) => { e.stopPropagation(); sbtRunChipAction("force").catch((err) => setStatus(err.message || String(err), "error")); };
   els.sbtChipDeleteBtn.onclick = (e) => { e.stopPropagation(); sbtRunChipAction("delete").catch((err) => setStatus(err.message || String(err), "error")); };
   [els.sbtValReceivables, els.sbtValInventory, els.sbtValFixed, els.sbtValOther,
     els.sbtValCapRate, els.sbtValTax].forEach((input) => input.addEventListener("input", () => {
       const code = els.sbtSelect.value, data = sbtStocks[code];
     if (data && data.valuation) {
       try { sbtRenderValuationCalculation(code, data.valuation, sbtValuationInputAssumptions()); }
       catch (e) { els.sbtValuationMessage.classList.remove("hidden"); els.sbtValuationMessage.textContent = e.message || String(e); }
     }
     }));
   els.sbtValSaveBtn.onclick = () => sbtSaveValuationAssumptions(false).catch((e) => setStatus(e.message || String(e), "error"));
   els.sbtValResetBtn.onclick = () => sbtSaveValuationAssumptions(true).catch((e) => setStatus(e.message || String(e), "error"));
     els.sbtOpportunitySaveBtn.onclick = () => sbtSaveOpportunity()
       .catch((e) => setStatus(e.message || String(e), "error"));
     [els.sbtOpportunitySelect, els.sbtOpportunityTarget, els.sbtOpportunityReason]
       .forEach((element) => element.addEventListener("input", sbtUpdateOpportunitySaveState));
     els.sbtOpportunityReason.addEventListener("input", sbtAutoGrowOpportunityReason);
    els.sbtOpportunityCard.addEventListener("toggle", () => {
      if (els.sbtOpportunityCard.open) requestAnimationFrame(sbtAutoGrowOpportunityReason);
    });
  }
 
 // Read-only vs. owner: hide the write-oriented 设置 tab for non-owners (add /
 // update-trigger / delete all live there; their /me/drive has no folder anyway).
 // Called from sbtLoad(), i.e. AFTER sign-in — at boot `account` is still null.
  function sbtApplyPerms() {
    if (!els.sbtTabSettingsBtn) return;
    els.sbtTabSettingsBtn.classList.toggle("hidden", !sbtCanEdit());
    if (els.sbtDetailMailBtn) els.sbtDetailMailBtn.classList.toggle("hidden", !sbtCanEdit());
  }

 async function sbtSendDetailMail() {
   const code = els.sbtSelect.value;
   if (!code || !sbtCanEdit()) return;
   const name = sbtNameFor(code) || "";
   const label = name ? `${code} ${name}` : code;
   if (!confirm(`将“${label}”详情发送到固定收件人？`)) return;
   els.sbtDetailMailBtn.disabled = true;
   try {
     const token = await getToken();
     const res = await fetch(SBT_DETAIL_MAIL_URL, {
       method: "POST",
       headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
       body: JSON.stringify({ stock: code }),
     });
     if (!res.ok) {
       let detail = ""; try { detail = (await res.json()).error || ""; } catch {}
       throw new Error(res.status + (detail ? "：" + detail : ""));
     }
     setStatus(`已提交 ${label} 的详情邮件任务。`, "ok", 5000);
   } catch (error) {
     setStatus("邮件任务提交失败：" + (error.message || error), "error", 6000);
   } finally {
     els.sbtDetailMailBtn.disabled = false;
   }
 }

/* ---- settings: read/write stock_list.csv + trigger single-stock action --- */

// Normalize a raw 6-digit code to the {code}.SH/.SZ form used for files.
function sbtCodeToCn(raw) {
  const s = String(raw).trim();
  // Hong Kong: 'H01548' -> '01548.HK' (mirrors normalize_stock in Python).
  if (/^[Hh]\d+$/.test(s)) return s.slice(1).padStart(5, "0") + ".HK";
  const code = s.replace(/\D/g, "").padStart(6, "0");
  if (code.length !== 6) return null;
  return code[0] === "6" ? code + ".SH" : code + ".SZ";
}

// Build the EastMoney kline download URL for a 6-digit code (mirrors
// kline_manifest.build_kline_url). Open in a browser, then Save Page As
// {code}.SH/.SZ.txt into the kline/ folder. push2his is unreachable from the
// cloud, so this download stays manual — but the link needs no Python now.
function sbtKlineUrl(raw) {
  const s = String(raw).trim();
  let mkt, code;
  if (/^[Hh]\d+$/.test(s)) {
    // Hong Kong: 'H01548' -> secid 116.01548 (mirrors get_stock_price_..._HK).
    code = s.slice(1).padStart(5, "0");
    mkt = 116;
  } else {
    code = s.replace(/\D/g, "").padStart(6, "0");
    if (code.length !== 6) return null;
    mkt = code[0] === "6" ? 1 : 0;
  }
  const d = new Date();
  const end = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
  return "https://push2his.eastmoney.com/api/qt/stock/kline/get" +
    `?secid=${mkt}.${code}` +
    "&fields1=f1,f2,f3,f4,f5,f6" +
    "&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61" +
    `&klt=101&fqt=1&end=${end}&lmt=1800&cb=quote_jp4`;
}

// Read stock_list.csv -> array of raw code strings (BOM/header tolerant).
async function sbtReadStockList(token) {
   await sbtResolveFolder(token);
   const url = sbtChildUrl("stock_list.csv", ":/content");
  const res = await fetch(url, { headers: { Authorization: "Bearer " + token } });
  if (res.status === 404) return [];
  if (!res.ok) throw new Error("读取 stock_list.csv 失败：" + res.status);
  let text = await res.text();
  text = text.replace(/^\ufeff/, "");
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const codes = [];
  for (const line of lines) {
    // first CSV column, strip quotes/spaces
    let first = line.split(",")[0].replace(/^"|"$/g, "").trim();
    if (!first) continue;
    if (/^title$/i.test(first)) continue;          // header row
    codes.push(first.replace(/\s/g, ""));
  }
  return codes;
}

async function sbtReadStockListState(token) {
  await sbtResolveFolder(token);
  const url = sbtChildUrl("stock_list.csv", ":/content");
  const res = await fetch(url, { cache: "no-store", headers: { Authorization: "Bearer " + token } });
  if (res.status === 404) return { codes: [], etag: null };
  if (!res.ok) throw new Error("读取 stock_list.csv 失败：" + res.status);
  let text = (await res.text()).replace(/^\ufeff/, "");
  const codes = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    .map((line) => line.split(",")[0].replace(/^"|"$/g, "").trim())
    .filter((value) => value && !/^title$/i.test(value))
    .map((value) => value.replace(/\s/g, ""));
  let etag = res.headers.get("ETag");
  if (!etag) {
    const meta = await fetch(sbtChildUrl("stock_list.csv", "?$select=eTag"), {
      cache: "no-store", headers: { Authorization: "Bearer " + token },
    });
    if (meta.ok) { const item = await meta.json(); etag = item.eTag || null; }
  }
  if (!etag) throw new Error("无法读取股票清单版本，请稍后重试。");
  return { codes, etag };
}

// Write the code array back as CSV (header + one code per line).
async function sbtWriteStockList(token, codes) {
   await sbtResolveFolder(token);
   const url = sbtChildUrl("stock_list.csv", ":/content");
  const body = '"Title","Modified"\n' + codes.map((c) => `${c},`).join("\n") + "\n";
  const res = await fetch(url, {
    method: "PUT",
    headers: { Authorization: "Bearer " + token, "Content-Type": "text/csv" },
    body,
  });
  if (!res.ok) throw new Error("写入 stock_list.csv 失败：" + res.status + " " + (await res.text()));
}

async function sbtMutateStockList(token, mutate) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const state = await sbtReadStockListState(token);
    const next = mutate(state.codes.slice());
    const body = '"Title","Modified"\n' + next.map((code) => `${code},`).join("\n") + "\n";
    const res = await fetch(sbtChildUrl("stock_list.csv", ":/content"), {
      method: "PUT",
      headers: { Authorization: "Bearer " + token, "Content-Type": "text/csv", "If-Match": state.etag },
      body,
    });
    if (res.ok) return next;
    if (res.status === 409 || res.status === 412) continue;
    throw new Error("写入 stock_list.csv 失败：" + res.status + " " + (await res.text()));
  }
  throw new Error("股票清单发生并发冲突，请重试。");
}

// Delete a file under the StockBatchTracker folder (ignore 404).
 async function sbtDeleteFile(token, relPath) {
   await sbtResolveFolder(token);
   const url = sbtChildUrl(relPath, "");
  const res = await fetch(url, {
    method: "DELETE",
    headers: { Authorization: "Bearer " + token },
  });
  if (!res.ok && res.status !== 404) {
    throw new Error("删除 " + relPath + " 失败：" + res.status);
  }
}

async function sbtLoadStockList() {
  const token = await getToken();
  sbtCodes = await sbtReadStockList(token);
  sbtRenderSettings();
}

function sbtRenderSettings() {
  const c = els.sbtCodeList;
  c.innerHTML = "";
  if (!sbtCodes.length) {
    c.innerHTML = '<p class="muted">清单为空。</p>';
    return;
  }
  for (const code of sbtCodes) {
     const cn = sbtCodeToCn(code) || code;
     const nm = sbtNames[String(code).replace(/\D/g, "")]
       || (sbtStocks[cn] && sbtStocks[cn].stock_name) || "";
    const row = document.createElement("div");
    row.className = "sbt-code-row";
    const span = document.createElement("span");
    span.className = "sbt-code-label";
    span.textContent = nm ? `${code}  ${nm}` : code;
    row.appendChild(span);
    if (!Object.prototype.hasOwnProperty.call(sbtFiles, cn)) {
      const firstUpdate = document.createElement("button");
      firstUpdate.type = "button"; firstUpdate.className = "btn btn-mini";
      firstUpdate.textContent = "首次更新";
      firstUpdate.title = "生成该股票的首份详情与筹码数据";
      firstUpdate.onclick = () => sbtUpdateStock(code, false);
      row.appendChild(firstUpdate);
    }
    c.appendChild(row);
  }
}

async function sbtRawCodeFor(canonicalCode) {
  if (!sbtCodes.length) {
    const token = await getToken();
    sbtCodes = await sbtReadStockList(token);
  }
  return sbtCodes.find((code) => sbtCodeToCn(code) === canonicalCode) || canonicalCode;
}

async function sbtRunChipAction(action) {
  const canonicalCode = els.sbtChipActions && els.sbtChipActions.dataset.stockCode;
  if (!canonicalCode || !sbtCanEdit()) return;
  const code = await sbtRawCodeFor(canonicalCode);
  if (action === "delete") await sbtRemoveStock(code);
  else await sbtUpdateStock(code, action === "force");
}

// Copy a target kline filename to the clipboard (mobile-friendly).
async function sbtCopyFilename(name) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(name);
    } else {
      const ta = document.createElement("textarea");
      ta.value = name;
      ta.style.position = "fixed"; ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.focus(); ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    }
    setStatus(`已复制文件名：${name}`, "success", 2000);
  } catch (e) {
    setStatus("复制失败，请长按选择：" + name, "error", 4000);
  }
}

async function sbtAddStock() {
  const raw = (prompt("输入股票代码（A股6位如 600519；港股加 H 前缀如 H02018）：") || "").trim();
  if (!raw) return;
  let code;
  if (/^[Hh]\d+$/.test(raw)) {
    code = "H" + raw.slice(1).padStart(5, "0");         // 港股：H02018
  } else if (/\.HK$/i.test(raw)) {
    code = "H" + raw.replace(/\D/g, "").padStart(5, "0");
  } else {
    code = raw.replace(/\D/g, "").padStart(6, "0");
    if (code.length !== 6) { setStatus("代码格式不对，应为 6 位数字或 H+港股代码。", "error"); return; }
  }
  if (sbtCodes.includes(code)) { setStatus("该股票已在清单中。", "warn"); return; }
  try {
    const token = await getToken();
    const next = await sbtMutateStockList(token, (remote) =>
      remote.some((item) => sbtCodeToCn(item) === sbtCodeToCn(code))
        ? remote : remote.concat([code]));
    sbtCodes = next;
    sbtRenderSettings();
    setStatus(`已加入清单：${code}。点该行「更新」即可触发个股批处理（股价自动获取）。`, "success", 8000);
  } catch (e) {
    setStatus("添加失败：" + (e.message || e), "error");
  }
}

async function sbtUpdateStock(code, force) {
  const name = sbtNameFor(sbtCodeToCn(code) || code);
  const label = name ? `${code} ${name}` : code;
  const detail = force
    ? "将绕过财报与分红缓存，完整重新抓取财报、分红、股价与筹码；耗时较长。"
    : "将更新股价与筹码；财报按 14/28 天探测规则、分红按 21 天缓存规则检查。";
  if (!confirm(`触发${force ? "强制" : "普通"}更新 ${label}？\n\n${detail}`)) return;
  try {
    const token = await getToken();
    const res = await fetch(SBT_TRIGGER_URL, {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({
        stock: code,
        force_reports: !!force,
        force_dividends: !!force,
      }),
    });
    if (!res.ok) {
      let d = ""; try { d = (await res.json()).error || ""; } catch {}
      throw new Error(res.status + (d ? "：" + d : ""));
    }
    setStatus(`已提交 ${code} 的${force ? "强制" : "普通"}更新任务，几分钟后点「刷新」查看。`, "success", 8000);
  } catch (e) {
    setStatus("触发更新失败：" + (e.message || e), "error");
  }
}

async function sbtRemoveStock(code) {
  if (!confirm(`确定删除 ${code}？将从清单移除，并删除其展示数据。`)) return;
  try {
    const token = await getToken();
    const canonical = sbtCodeToCn(code);
    const next = await sbtMutateStockList(token, (remote) =>
      remote.filter((item) => sbtCodeToCn(item) !== canonical));
    sbtCodes = next;
    const cn = sbtCodeToCn(code);
    if (cn) {
      await sbtDeleteFile(token, "output/" + cn + ".json");
      delete sbtStocks[cn];
      delete sbtFiles[cn];
      try { localStorage.removeItem("sbt:" + cn + ".json"); } catch { /* ignore */ }
      // Drop it from the in-memory 筹码排行 too so it disappears immediately.
      if (Array.isArray(sbtChipRanking)) {
        sbtChipRanking = sbtChipRanking.filter((r) => r && r.stock_cn !== cn);
      }
    }
    sbtRenderSettings();
    sbtPopulateSelect();
    sbtRenderChipRank().catch(() => {});
    setStatus(`已删除 ${code}。`, "success", 5000);
  } catch (e) {
    setStatus("删除失败：" + (e.message || e), "error");
  }
}

let podcastDriveBase = "";
let podcastFolderMode = "";
let podcastLoaded = false;
let podcastLoadPromise = null;
let podcastRecords = [];
let podcastEtag = null;
let podcastSearchText = "";
let podcastShowFilter = "";
let podcastYearFilter = "";

function podcastNormalizeAppleUrl(value) {
  let url;
  try { url = new URL(String(value || "").trim()); } catch { return null; }
  if (url.protocol !== "https:" || url.hostname.toLowerCase() !== "podcasts.apple.com") return null;
  if (url.username || url.password) return null;
  const episodeId = String(url.searchParams.get("i") || "").trim();
  if (!/^\d{1,20}$/.test(episodeId)) return null;
  url.hash = "";
  return { url: url.toString(), episodeId };
}

function podcastRepairText(value) {
  const text = String(value || "");
  if (!text || !/[\u0080-\u00ff]/.test(text)) return text;
  try {
    const bytes = Uint8Array.from(text, (char) => char.charCodeAt(0));
    const repaired = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const cjk = (input) => (input.match(/[\u3400-\u9fff]/g) || []).length;
    return cjk(repaired) > cjk(text) ? repaired : text;
  } catch { return text; }
}

function podcastRepairRecord(record) {
  const repaired = { ...record };
  ["title", "showTitle", "description", "review"].forEach((key) => {
    repaired[key] = podcastRepairText(repaired[key]);
  });
  delete repaired.introduction;
  delete repaired.introductionModel;
  return repaired;
}

async function podcastResolveFolder(token) {
  if (podcastDriveBase) return;
  if (PODCAST_FOLDER_SHARE_URL) {
    const sid = encodeShareUrl(PODCAST_FOLDER_SHARE_URL);
    const res = await fetch(
      `${GRAPH}/shares/${sid}/driveItem?$select=id,parentReference`,
      { headers: { Authorization: "Bearer " + token } }
    );
    if (!res.ok) throw new Error("无法访问 Podcast 文件夹：" + res.status + " " + (await res.text()));
    const item = await res.json();
    const driveId = item.parentReference && item.parentReference.driveId;
    podcastDriveBase = `${GRAPH}/drives/${driveId}/items/${item.id}`;
    podcastFolderMode = "share";
  } else {
    podcastDriveBase = `${GRAPH}/me/drive/root:${encodeURI(PODCAST_FOLDER_PATH)}`;
    podcastFolderMode = "own";
  }
}

function podcastFileUrls(name) {
  if (podcastFolderMode === "share") {
    return {
      content: `${podcastDriveBase}:/${name}:/content`,
      meta: `${podcastDriveBase}:/${name}?$select=id,eTag`,
    };
  }
  return {
    content: `${podcastDriveBase}/${name}:/content`,
    meta: `${podcastDriveBase}/${name}?$select=id,eTag`,
  };
}

async function podcastReadHistory(token) {
  const { content, meta } = podcastFileUrls(PODCAST_HISTORY_FILE);
  const res = await fetch(content, { headers: { Authorization: "Bearer " + token } });
  if (res.status === 404) return { records: [], etag: null };
  if (!res.ok) throw new Error("载入 Podcast 历史失败：" + res.status + " " + (await res.text()));
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  const records = data && Array.isArray(data.records) ? data.records : [];
  let etag = res.headers.get("ETag");
  if (!etag) {
    const metaRes = await fetch(meta, { headers: { Authorization: "Bearer " + token } });
    if (metaRes.ok) etag = (await metaRes.json()).eTag || null;
  }
  return { records, etag };
}

async function podcastLoad(force) {
  if (!force && podcastLoaded) return;
  if (podcastLoadPromise) return podcastLoadPromise;
  podcastLoadPromise = (async () => {
    setStatus("正在载入 Podcast 历史…");
    const token = await getToken();
    await podcastResolveFolder(token);
    const data = await podcastReadHistory(token);
    podcastRecords = data.records.map(podcastRepairRecord);
    podcastEtag = data.etag;
    podcastLoaded = true;
    podcastRender();
    setStatus("已载入 " + podcastRecords.length + " 集 Podcast。", "ok", 2000);
  })();
  try { await podcastLoadPromise; }
  catch (e) { podcastLoaded = false; throw e; }
  finally { podcastLoadPromise = null; }
}

async function podcastWriteHistory(token, records, etag) {
  if (!etag) throw new Error("无法读取 Podcast 文件版本，请刷新后重试。");
  const { content, meta } = podcastFileUrls(PODCAST_HISTORY_FILE);
  const headers = {
    Authorization: "Bearer " + token,
    "Content-Type": "application/json; charset=utf-8",
  };
  headers["If-Match"] = etag;
  const body = "\uFEFF" + JSON.stringify({ version: 1, records });
  const res = await fetch(content, { method: "PUT", headers, body });
  if (res.status === 412) return null;
  if (!res.ok) throw new Error("保存 Podcast 历史失败：" + res.status + " " + (await res.text()));
  const item = await res.json();
  if (item.eTag) return item.eTag;
  const metaRes = await fetch(meta, { headers: { Authorization: "Bearer " + token } });
  return metaRes.ok ? (await metaRes.json()).eTag || null : null;
}

async function podcastDelete(record) {
  const id = String(record.id || "");
  if (!id) return;
  if (!confirm("确定删除这条 Podcast 记录吗？\n" + (record.title || id))) return;
  const snapshot = podcastRecords.slice();
  podcastRecords = podcastRecords.filter((item) => item.id !== id);
  podcastRender();
  try {
    setStatus("正在删除 Podcast 记录…");
    const token = await getToken();
    await podcastResolveFolder(token);
    let records = snapshot;
    let etag = podcastEtag;
    for (let attempt = 0; attempt < 4; attempt++) {
      if (!etag) {
        const fresh = await podcastReadHistory(token);
        records = fresh.records.map(podcastRepairRecord);
        etag = fresh.etag;
      }
      const next = records.filter((item) => item.id !== id);
      if (next.length === records.length) {
        podcastRecords = records;
        podcastEtag = etag;
        podcastRender();
        setStatus("该 Podcast 记录已被删除。", "ok", 2500);
        return;
      }
      const nextEtag = await podcastWriteHistory(token, next, etag);
      if (nextEtag) {
        podcastRecords = next;
        podcastEtag = nextEtag;
        podcastRender();
        try { await podcastDeleteBlogReview(token, record); }
        catch (error) { console.warn("Podcast blog review cleanup:", error); }
        setStatus("Podcast 记录已删除。", "ok", 2500);
        return;
      }
      const fresh = await podcastReadHistory(token);
      records = fresh.records.map(podcastRepairRecord);
      etag = fresh.etag;
    }
    throw new Error("保存冲突，重试多次仍失败。");
  } catch (error) {
    podcastRecords = snapshot;
    podcastRender();
    setStatus("删除失败：" + (error.message || error), "error");
  }
}

function podcastReviewBlogId(record) {
  return "podcast-" + String(record.episodeId || record.id || "").replace(/[^a-zA-Z0-9_-]/g, "-");
}

function podcastReviewDate(record) {
  const formatted = formatBeijingTime(record.completedAt);
  const match = formatted.match(/^\d{4}-\d{2}-\d{2}/);
  return match ? match[0] : todayStr();
}

function podcastReviewBody(record) {
  const lines = [
    "> 节目：" + (record.showTitle || "未知节目"),
    "> 单集：[" + (record.title || "未知单集") + "](" + (record.episodeUrl || "https://podcasts.apple.com/") + ")",
    "> 听完时间：" + formatBeijingTime(record.completedAt),
    "",
    "---",
    "",
    record.review || "",
  ];
  return lines.join("\n");
}

async function podcastWriteBlogIndex(token, posts, etag) {
  const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
  if (etag) headers["If-Match"] = etag; else headers["If-None-Match"] = "*";
  return fetch(blogContentUrl(BLOG_INDEX_FILE), {
    method: "PUT", headers, body: "\uFEFF" + JSON.stringify({ posts }),
  });
}

async function podcastSyncReviewToBlog(token, record) {
  await blogResolveFolder(token);
  const id = podcastReviewBlogId(record);
  const body = podcastReviewBody(record);
  await blogWriteText(token, "posts/" + id + ".md", body);
  const now = new Date().toISOString();
  for (let attempt = 0; attempt < 4; attempt++) {
    const fresh = await blogReadIndex(token);
    const old = fresh.posts.find((post) => post.id === id);
    const entry = {
      id,
      title: "[播客评价] " + (record.title || "未知单集"),
      date: podcastReviewDate(record),
      tags: ["播客", "播客评价"],
      created: (old && old.created) || record.reviewCreatedAt || now,
      modified: now,
      excerpt: blogMakeExcerpt(record.review || ""),
      searchText: [record.showTitle, record.title, record.review].filter(Boolean).join(" ").slice(0, 2000),
      images: 0,
      podcastEpisodeId: record.episodeId || "",
    };
    const posts = fresh.posts.filter((post) => post.id !== id).concat(entry).sort(blogCmp);
    const res = await podcastWriteBlogIndex(token, posts, fresh.etag);
    if (res.ok) {
      if (blogLoaded) {
        blogPosts = posts;
        blogIndexEtag = (await res.json()).eTag || null;
        blogRenderList();
      }
      return;
    }
    if (res.status !== 409 && res.status !== 412) {
      throw new Error("同步博客索引失败：" + res.status + " " + (await res.text()));
    }
  }
  throw new Error("同步博客索引冲突，重试多次仍失败。");
}

async function podcastDeleteBlogReview(token, record) {
  const id = podcastReviewBlogId(record);
  await blogResolveFolder(token);
  for (let attempt = 0; attempt < 4; attempt++) {
    const fresh = await blogReadIndex(token);
    const posts = fresh.posts.filter((post) => post.id !== id);
    if (posts.length === fresh.posts.length) return;
    const res = await podcastWriteBlogIndex(token, posts, fresh.etag);
    if (res.ok) {
      await blogDeleteFile(token, "posts/" + id + ".md");
      if (blogLoaded) { blogPosts = posts; blogIndexEtag = (await res.json()).eTag || null; blogRenderList(); }
      return;
    }
    if (res.status !== 409 && res.status !== 412) throw new Error("删除博客评价失败：" + res.status);
  }
}

async function podcastSaveReview(record, text) {
  const review = String(text || "").trim();
  if (!review) throw new Error("请填写评价内容。");
  const token = await getToken();
  await podcastResolveFolder(token);
  let saved = null;
  let persisted = false;
  for (let attempt = 0; attempt < 4; attempt++) {
    const fresh = await podcastReadHistory(token);
    const records = fresh.records.map(podcastRepairRecord);
    const index = records.findIndex((item) => item.id === record.id);
    if (index < 0) throw new Error("Podcast 记录已不存在，请刷新后重试。");
    const old = records[index];
    saved = {
      ...old,
      review,
      reviewCreatedAt: old.reviewCreatedAt || new Date().toISOString(),
      reviewUpdatedAt: new Date().toISOString(),
      reviewBlogId: podcastReviewBlogId(old),
    };
    records[index] = saved;
    const nextEtag = await podcastWriteHistory(token, records, fresh.etag);
    if (nextEtag) {
      podcastRecords = records;
      podcastEtag = nextEtag;
      podcastRender();
      persisted = true;
      break;
    }
  }
  if (!saved || !persisted) throw new Error("保存评价冲突，重试多次仍失败。");
  try { await podcastSyncReviewToBlog(token, saved); }
  catch (error) { throw new Error("评价已保存，但同步博客失败：" + (error.message || error)); }
}

function podcastCreateMdToolbar(textarea) {
  const toolbar = document.createElement("div");
  toolbar.className = "blog-md-toolbar podcast-md-toolbar";
  const buttons = [
    ["bold", "B"], ["italic", "I"], ["underline", "U"], ["h2", "H2"],
    ["quote", "“”"], ["ul", "• 列表"], ["ol", "1. 列表"],
    ["link", "链接"], ["code", "</>"], ["hr", "—"],
  ];
  buttons.forEach(([action, label]) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "md-btn";
    button.dataset.md = action;
    button.textContent = label;
    button.onclick = () => blogMdAction(action, textarea);
    toolbar.appendChild(button);
  });
  return toolbar;
}

function podcastYearOf(value) {
  const formatted = formatBeijingTime(value);
  return /^\d{4}/.test(formatted) ? formatted.slice(0, 4) : "";
}

function podcastFillSelect(select, values, selected, allLabel) {
  select.innerHTML = "";
  const all = document.createElement("option");
  all.value = "";
  all.textContent = allLabel;
  select.appendChild(all);
  values.forEach((value) => {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = value;
    select.appendChild(option);
  });
  select.value = values.includes(selected) ? selected : "";
  return select.value;
}

function podcastRender() {
  const q = podcastSearchText.trim().toLowerCase();
  const shows = [...new Set(podcastRecords.map((r) => String(r.showTitle || "").trim()).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, "zh-CN"));
  const years = [...new Set(podcastRecords.map((r) => podcastYearOf(r.completedAt)).filter(Boolean))]
    .sort((a, b) => b.localeCompare(a));
  podcastShowFilter = podcastFillSelect(els.podcastShowFilter, shows, podcastShowFilter, "全部节目");
  podcastYearFilter = podcastFillSelect(els.podcastYearFilter, years, podcastYearFilter, "全部年份");
  const list = podcastRecords.slice()
    .sort((a, b) => String(b.completedAt || "").localeCompare(String(a.completedAt || "")))
    .filter((record) => {
      if (podcastShowFilter && String(record.showTitle || "") !== podcastShowFilter) return false;
      if (podcastYearFilter && podcastYearOf(record.completedAt) !== podcastYearFilter) return false;
      if (!q) return true;
      return [record.title, record.showTitle, record.description, record.review]
        .map((value) => String(value || "").toLowerCase())
        .join(" ")
        .includes(q);
    });
  els.podcastCount.textContent = "共 " + list.length + " 集";
  els.podcastEmpty.classList.toggle("hidden", list.length > 0);
  els.podcastClearFilterBtn.classList.toggle(
    "hidden", !q && !podcastShowFilter && !podcastYearFilter);
  els.podcastList.innerHTML = "";
  list.forEach((record) => {
    const item = document.createElement("article");
    item.className = "podcast-item";
    const side = document.createElement("div");
    side.className = "podcast-side";
    const art = document.createElement("div");
    art.className = "podcast-art";
    if (record.artworkUrl) {
      const img = document.createElement("img");
      img.src = record.artworkUrl;
      img.alt = "";
      img.loading = "lazy";
      art.appendChild(img);
    } else {
      art.textContent = "P";
    }
    side.appendChild(art);
    if (Number(record.durationSeconds) > 0) {
      const duration = document.createElement("div");
      duration.className = "podcast-duration";
      duration.textContent = Math.max(1, Math.round(Number(record.durationSeconds) / 60)) + " min";
      side.appendChild(duration);
    }
    const main = document.createElement("div");
    main.className = "podcast-main";
    const title = document.createElement("h3");
    title.className = "podcast-title";
    title.textContent = record.title || "未知单集";
    const meta = document.createElement("p");
    meta.className = "podcast-meta";
    meta.textContent = [record.showTitle, record.completedAt ? "听完于 " + formatBeijingTime(record.completedAt) : ""]
      .filter(Boolean).join(" · ");
    const preview = document.createElement("p");
    preview.className = "podcast-preview";
    preview.textContent = record.description || "暂无简介";
    const actions = document.createElement("div");
    actions.className = "podcast-actions";
    const link = document.createElement("a");
    link.className = "btn btn-mini btn-ghost";
    link.href = record.episodeUrl || "#";
    link.target = "_blank";
    link.rel = "noopener";
    link.textContent = "去播客App";
    if (!record.episodeUrl) link.classList.add("hidden");
    actions.appendChild(link);
    const reviewBtn = document.createElement("button");
    reviewBtn.type = "button";
    reviewBtn.className = "btn btn-mini btn-primary podcast-review-btn";
    reviewBtn.textContent = record.review ? "编辑评价" : "写评价";
    side.appendChild(reviewBtn);
    let details = null;
    if (record.description) {
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "btn btn-mini btn-ghost";
      toggle.textContent = "展开";
      details = document.createElement("div");
      details.className = "podcast-details hidden";
      const h = document.createElement("h4");
      h.textContent = "Apple 单集简介";
      const p = document.createElement("p");
      p.className = "podcast-original";
      p.textContent = record.description;
      details.appendChild(h);
      details.appendChild(p);
      toggle.onclick = () => {
        const expanded = !details.classList.toggle("hidden");
        toggle.textContent = expanded ? "收起" : "展开";
        preview.classList.toggle("hidden", expanded);
      };
      actions.appendChild(toggle);
    }
    const deleteBtn = document.createElement("button");
    deleteBtn.type = "button";
    deleteBtn.className = "btn btn-mini btn-danger";
    deleteBtn.textContent = "删除";
    deleteBtn.onclick = () => podcastDelete(record);
    actions.appendChild(deleteBtn);
    const reviewBox = document.createElement("div");
    reviewBox.className = "podcast-review-box hidden";
    const textarea = document.createElement("textarea");
    textarea.rows = 12;
    textarea.placeholder = "写下你听完后的想法…";
    textarea.value = record.review || "";
    const mdToolbar = podcastCreateMdToolbar(textarea);
    const reviewActions = document.createElement("div");
    reviewActions.className = "podcast-review-actions";
    const saveReviewBtn = document.createElement("button");
    saveReviewBtn.type = "button"; saveReviewBtn.className = "btn btn-primary"; saveReviewBtn.textContent = "保存并同步到博客";
    const cancelReviewBtn = document.createElement("button");
    cancelReviewBtn.type = "button"; cancelReviewBtn.className = "btn btn-ghost"; cancelReviewBtn.textContent = "取消";
    reviewActions.appendChild(saveReviewBtn); reviewActions.appendChild(cancelReviewBtn);
    reviewBox.appendChild(mdToolbar); reviewBox.appendChild(textarea); reviewBox.appendChild(reviewActions);
    reviewBtn.onclick = () => {
      reviewBox.classList.toggle("hidden");
      if (!reviewBox.classList.contains("hidden")) textarea.focus();
    };
    cancelReviewBtn.onclick = () => reviewBox.classList.add("hidden");
    saveReviewBtn.onclick = async () => {
      saveReviewBtn.disabled = true;
      try {
        setStatus("正在保存评价并同步到博客…");
        await podcastSaveReview(record, textarea.value);
        setStatus("评价已保存并同步到博客。", "ok", 3000);
      } catch (error) {
        setStatus("评价保存失败：" + (error.message || error), "error");
      } finally { saveReviewBtn.disabled = false; }
    };
    let savedReview = null;
    let reviewBody = null;
    let reviewToggle = null;
    if (record.review) {
      savedReview = document.createElement("div");
      savedReview.className = "podcast-review-preview";
      const reviewHeading = document.createElement("div");
      reviewHeading.className = "podcast-review-heading";
      reviewHeading.textContent = "我的评价";
      reviewBody = document.createElement("div");
      reviewBody.className = "blog-body podcast-review-body is-collapsed";
      reviewBody.innerHTML = blogRenderMarkdown(record.review);
      reviewToggle = document.createElement("button");
      reviewToggle.type = "button";
      reviewToggle.className = "btn btn-mini btn-ghost podcast-review-toggle hidden";
      reviewToggle.textContent = "展开评价";
      reviewToggle.setAttribute("aria-expanded", "false");
      reviewToggle.onclick = () => {
        const collapsed = reviewBody.classList.toggle("is-collapsed");
        reviewToggle.textContent = collapsed ? "展开评价" : "收起评价";
        reviewToggle.setAttribute("aria-expanded", String(!collapsed));
      };
      savedReview.appendChild(reviewHeading);
      savedReview.appendChild(reviewBody);
      savedReview.appendChild(reviewToggle);
    }
    main.appendChild(title);
    main.appendChild(meta);
    main.appendChild(preview);
    main.appendChild(actions);
    if (details) main.appendChild(details);
    item.appendChild(side);
    item.appendChild(main);
    if (savedReview) item.appendChild(savedReview);
    item.appendChild(reviewBox);
    els.podcastList.appendChild(item);
    if (reviewBody && reviewToggle && reviewBody.scrollHeight > reviewBody.clientHeight + 1) {
      reviewToggle.classList.remove("hidden");
    }
  });
}

function podcastSetTab(name) {
  const isList = name === "list";
  const isAdd = name === "add";
  const isSettings = name === "settings";
  els.podcastTabListBtn.classList.toggle("active", isList);
  els.podcastTabAddBtn.classList.toggle("active", isAdd);
  els.podcastTabSettingsBtn.classList.toggle("active", isSettings);
  els.podcastTabList.classList.toggle("hidden", !isList);
  els.podcastTabAdd.classList.toggle("hidden", !isAdd);
  els.podcastTabSettings.classList.toggle("hidden", !isSettings);
}

function podcastResetForm() {
  els.podcastUrlInput.value = "";
  els.podcastSubmitHint.textContent = "";
  els.podcastSubmitBtn.disabled = false;
}

async function podcastSubmit(event) {
  event.preventDefault();
  const normalized = podcastNormalizeAppleUrl(els.podcastUrlInput.value);
  if (!normalized) {
    els.podcastSubmitHint.textContent = "请输入包含数字 i 单集编号的 https://podcasts.apple.com 链接。";
    return;
  }
  const existing = podcastRecords.find((record) => String(record.episodeId || "") === normalized.episodeId);
  if (existing) {
    els.podcastSubmitHint.textContent = "Already recorded：" + (existing.title || normalized.episodeId);
    return;
  }
  els.podcastSubmitBtn.disabled = true;
  els.podcastSubmitHint.textContent = "正在提交…";
  try {
    const token = await getToken();
    const res = await fetch(`${CHAT_API_URL}/podcast`, {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({
        episode_url: normalized.url,
        episode_id: normalized.episodeId,
        completed_at: new Date().toISOString(),
        source: "website",
      }),
    });
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    if (!res.ok) {
      throw new Error((data && data.error) || ("HTTP " + res.status));
    }
    if (data && data.duplicate) {
      els.podcastSubmitHint.textContent = "Already recorded（刚刚已提交过）。";
    } else {
      els.podcastSubmitHint.textContent = "已提交，后台通常 1 分钟内完成。稍后点「刷新」即可看到。";
      els.podcastUrlInput.value = "";
      setTimeout(() => { podcastLoad(true).catch(() => {}); }, 20000);
    }
  } catch (e) {
    els.podcastSubmitHint.textContent = "提交失败：" + (e.message || e);
  } finally {
    els.podcastSubmitBtn.disabled = false;
  }
}

function podcastWireEvents() {
  els.podcastTabListBtn.onclick = () => podcastSetTab("list");
  els.podcastTabAddBtn.onclick = () => podcastSetTab("add");
  els.podcastTabSettingsBtn.onclick = () => podcastSetTab("settings");
  els.podcastSearch.addEventListener("input", () => {
    podcastSearchText = els.podcastSearch.value;
    podcastRender();
  });
  els.podcastShowFilter.addEventListener("change", () => {
    podcastShowFilter = els.podcastShowFilter.value;
    podcastRender();
  });
  els.podcastYearFilter.addEventListener("change", () => {
    podcastYearFilter = els.podcastYearFilter.value;
    podcastRender();
  });
  els.podcastClearFilterBtn.onclick = () => {
    podcastSearchText = "";
    podcastShowFilter = "";
    podcastYearFilter = "";
    els.podcastSearch.value = "";
    podcastRender();
  };
  els.podcastRefreshBtn.onclick = () => {
    podcastLoad(true).catch((e) => setStatus("Podcast 刷新失败：" + (e.message || e), "error"));
  };
  els.podcastForm.addEventListener("submit", podcastSubmit);
  els.podcastCancelBtn.onclick = podcastResetForm;
}

function renderMoreHub() {
  if (!els.moreGroups || els.moreGroups.childElementCount) return;
  for (const group of MORE_GROUPS) {
    const section = document.createElement("section");
    section.className = "more-group";
    const title = document.createElement("h3");
    title.textContent = group.title;
    section.appendChild(title);
    const grid = document.createElement("div");
    grid.className = "more-card-grid";
    for (const item of group.items) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "more-card";
      button.dataset.mode = item.mode;
      const name = document.createElement("span");
      name.className = "more-card-title";
      name.textContent = item.label;
      const description = document.createElement("span");
      description.className = "more-card-description";
      description.textContent = item.description;
      button.append(name, description);
      button.onclick = () => {
        window.scrollTo(0, 0);
        setMode(item.mode);
      };
      grid.appendChild(button);
    }
    section.appendChild(grid);
    els.moreGroups.appendChild(section);
  }
}

/* --------------------------- Shared information -------------------------- */
let informationLinks = [];
let infoEtag = null;
let infoLoaded = false;
let infoSearchText = "";
let infoResolvedUrl = "";
let infoResolveTimer = null;
let infoResolveGeneration = 0;
let infoManaging = false;
let infoModalReturnFocus = null;

function infoCanEdit() {
  return userRole === "owner";
}

function infoNormalizeUrl(value) {
  let url;
  try { url = new URL(String(value || "").trim()); }
  catch { throw new Error("请输入有效的 OneDrive 分享链接。"); }
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error("分享链接必须是安全的 HTTPS 地址。");
  }
  return url.toString();
}

function infoFolderPathFromItem(item) {
  const source = item && item.remoteItem || item;
  if (!source || (!source.folder && !(item && item.folder))) {
    throw new Error("该链接不是 OneDrive 文件夹分享链接。");
  }
  const name = String(source.name || item.name || "").trim();
  if (!name) throw new Error("无法识别文件夹名称。");
  const rawParent = String(source.parentReference && source.parentReference.path ||
    item.parentReference && item.parentReference.path || "");
  const rootIndex = rawParent.indexOf("root:");
  const parent = (rootIndex >= 0 ? rawParent.slice(rootIndex + 5) : rawParent)
    .replace(/^\/+|\/+$/g, "");
  return (parent ? parent + "/" : "") + name.replace(/^\/+|\/+$/g, "") + "/";
}

async function infoResolveShareUrl(value) {
  const url = infoNormalizeUrl(value);
  const token = await getToken();
  const sid = encodeShareUrl(url);
  const response = await fetch(
    `${GRAPH}/shares/${sid}/driveItem?$select=id,name,parentReference,folder,remoteItem`,
    { headers: { Authorization: "Bearer " + token, Prefer: "redeemSharingLinkIfNecessary" } }
  );
  if (!response.ok) {
    throw new Error("无法读取分享文件夹：" + response.status + " " + (await response.text()));
  }
  const item = await response.json();
  return { url, folderPath: infoFolderPathFromItem(item) };
}

function infoNormalizeOrder(list) {
  return (Array.isArray(list) ? list.slice() : [])
    .sort((a, b) => (Number(a.order) || Number.MAX_SAFE_INTEGER) - (Number(b.order) || Number.MAX_SAFE_INTEGER) ||
      String(a.name || "").localeCompare(String(b.name || ""), "zh-CN"))
    .map((item, index) => ({ ...item, order: index + 1 }));
}

function infoApplyOp(list, op) {
  const out = infoNormalizeOrder(list);
  const id = op.id || op.rec.id;
  const index = out.findIndex((item) => item.id === id);
  if (op.type === "delete") {
    if (index >= 0) out.splice(index, 1);
    return out.map((item, position) => ({ ...item, order: position + 1 }));
  }
  if (index >= 0) out.splice(index, 1);
  const target = Math.max(1, Math.min(out.length + 1, Math.floor(Number(op.rec.order)) || out.length + 1));
  out.splice(target - 1, 0, { ...op.rec, order: target });
  return out.map((item, position) => ({ ...item, order: position + 1 }));
}

async function infoLoad(force) {
  if (infoLoaded && !force) return;
  setStatus("正在载入共享信息…");
  const token = await getToken();
  await xtResolveFolder(token);
  const result = await xtReadJson(token, INFORMATION_LINKS_FILE);
  informationLinks = infoNormalizeOrder((result.data && Array.isArray(result.data.links)) ? result.data.links : []);
  infoEtag = result.etag;
  infoLoaded = true;
  infoRender();
  setStatus("已载入 " + informationLinks.length + " 条共享信息。", "ok", 2000);
}

async function infoPersist(op) {
  if (!infoCanEdit()) throw new Error("仅管理员可维护共享信息。");
  setStatus("正在保存共享信息…");
  const token = await getToken();
  infoEtag = await xtWriteJson(
    token, INFORMATION_LINKS_FILE, () => ({ version: 1, links: informationLinks }), infoEtag,
    (fresh) => {
      const links = (fresh && Array.isArray(fresh.links)) ? fresh.links : [];
      informationLinks = infoApplyOp(links, op);
    },
    () => infoRender()
  );
  setStatus("共享信息已保存。", "ok", 2500);
}

function infoResetForm() {
  els.infoForm.reset();
  els.infoEditId.value = "";
  els.infoFolderPath.value = "";
  els.infoResolveStatus.textContent = "";
  infoResolvedUrl = "";
  infoFillPositions(informationLinks.length + 1);
  els.infoFormTitle.textContent = "添加";
  els.infoSaveBtn.textContent = "保存";
  els.infoDeleteBtn.classList.add("hidden");
  els.infoEditModal.classList.add("hidden");
  document.body.classList.remove("info-modal-open");
  if (infoModalReturnFocus && infoModalReturnFocus.isConnected) infoModalReturnFocus.focus();
  infoModalReturnFocus = null;
}

function infoFillPositions(selected) {
  const editing = !!els.infoEditId.value;
  const count = informationLinks.length + (editing ? 0 : 1);
  const target = Math.max(1, Math.min(count || 1, Math.floor(Number(selected)) || count || 1));
  els.infoOrder.innerHTML = "";
  for (let position = 1; position <= Math.max(1, count); position++) {
    const option = document.createElement("option");
    option.value = String(position);
    option.textContent = position === count ? `第 ${position} 位（最后）` : `第 ${position} 位`;
    option.selected = position === target;
    els.infoOrder.appendChild(option);
  }
}

function infoOpenForm(item) {
  if (!infoCanEdit()) return;
  infoModalReturnFocus = document.activeElement;
  const record = item || null;
  els.infoEditId.value = record ? record.id : "";
  els.infoName.value = record ? record.name : "";
  els.infoUrl.value = record ? record.url : "";
  els.infoFolderPath.value = record ? (record.folderPath || record.displayText || "") : "";
  infoResolvedUrl = record ? record.url : "";
  els.infoResolveStatus.textContent = record ? "已识别" : "粘贴链接后自动识别";
  infoFillPositions(record ? record.order : informationLinks.length + 1);
  els.infoFormTitle.textContent = record ? "编辑信息" : "添加";
  els.infoSaveBtn.textContent = record ? "保存修改" : "保存";
  els.infoDeleteBtn.classList.toggle("hidden", !record);
  els.infoEditModal.classList.remove("hidden");
  document.body.classList.add("info-modal-open");
  requestAnimationFrame(() => els.infoName.focus());
}

async function infoResolveCurrentUrl(showError) {
  const generation = ++infoResolveGeneration;
  const raw = els.infoUrl.value.trim();
  if (!raw) {
    infoResolvedUrl = "";
    els.infoFolderPath.value = "";
    els.infoResolveStatus.textContent = "";
    return null;
  }
  els.infoResolveStatus.textContent = "正在识别文件夹…";
  els.infoSaveBtn.disabled = true;
  try {
    const resolved = await infoResolveShareUrl(raw);
    if (generation !== infoResolveGeneration) return null;
    infoResolvedUrl = resolved.url;
    els.infoUrl.value = resolved.url;
    els.infoFolderPath.value = resolved.folderPath;
    els.infoResolveStatus.textContent = "已识别";
    return resolved;
  } catch (error) {
    if (generation !== infoResolveGeneration) return null;
    infoResolvedUrl = "";
    els.infoFolderPath.value = "";
    els.infoResolveStatus.textContent = error.message || String(error);
    if (showError) setStatus(error.message || String(error), "warn");
    return null;
  } finally {
    if (generation === infoResolveGeneration) els.infoSaveBtn.disabled = false;
  }
}

function infoRender() {
  if (!els.infoList) return;
  const canEdit = infoCanEdit();
  els.infoHeaderActions.classList.toggle("hidden", !canEdit);
  if (!canEdit) {
    infoManaging = false;
    els.infoEditModal.classList.add("hidden");
    document.body.classList.remove("info-modal-open");
  }
  els.infoManageBtn.textContent = infoManaging ? "完成" : "管理";
  els.infoManageBtn.classList.toggle("btn-primary", infoManaging);
  els.infoManageBtn.classList.toggle("btn-ghost", !infoManaging);
  els.infoManageHint.classList.toggle("hidden", !infoManaging);
  const table = els.infoList.closest("table");
  if (table) table.classList.toggle("info-managing", infoManaging);
  const query = infoSearchText.trim().toLowerCase();
  const links = informationLinks
    .filter((item) => !query || [item.name, item.folderPath || item.displayText].some((value) => String(value || "").toLowerCase().includes(query)))
    .sort((a, b) => Number(a.order) - Number(b.order));
  els.infoList.innerHTML = "";
  for (const item of links) {
    const row = document.createElement("tr");
    row.className = "info-item";
    const name = document.createElement("td");
    name.className = "info-item-name";
    name.textContent = item.name || "未命名";
    const pathCell = document.createElement("td");
    const link = document.createElement("a");
    link.className = "info-item-link";
    link.textContent = item.folderPath || item.displayText || item.url || "打开链接";
    try { link.href = infoNormalizeUrl(item.url); }
    catch { link.removeAttribute("href"); link.title = "链接无效，请联系管理员修改"; }
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    if (infoManaging) link.onclick = (event) => event.preventDefault();
    pathCell.appendChild(link);
    row.append(name, pathCell);
    if (infoManaging) {
      row.tabIndex = 0;
      row.setAttribute("role", "button");
      row.setAttribute("aria-label", `编辑 ${item.name || "信息"}`);
      row.onclick = () => infoOpenForm(item);
      row.onkeydown = (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          infoOpenForm(item);
        }
      };
    }
    els.infoList.appendChild(row);
  }
  els.infoCount.textContent = query ? `显示 ${links.length} / ${informationLinks.length} 条` : `${informationLinks.length} 条`;
  els.infoEmpty.classList.toggle("hidden", links.length !== 0);
}

async function infoOnSubmit(event) {
  event.preventDefault();
  if (!infoCanEdit()) { setStatus("仅管理员可维护共享信息。", "warn"); return; }
  if (!infoLoaded) { setStatus("共享信息尚未载入完成。", "warn"); return; }
  let url;
  try { url = infoNormalizeUrl(els.infoUrl.value); }
  catch (error) { setStatus(error.message, "warn"); return; }
  if (url !== infoResolvedUrl || !els.infoFolderPath.value.trim()) {
    const resolved = await infoResolveCurrentUrl(true);
    if (!resolved) return;
    url = resolved.url;
  }
  const existing = informationLinks.find((item) => item.id === els.infoEditId.value);
  const rec = {
    id: els.infoEditId.value || uuid(),
    name: els.infoName.value.trim(),
    folderPath: els.infoFolderPath.value.trim(),
    url,
    order: Number(els.infoOrder.value) || informationLinks.length + 1,
    createdBy: existing && existing.createdBy || (account && (account.name || account.username)) || "",
    createdAt: existing && existing.createdAt || new Date().toISOString(),
    modified: new Date().toISOString(),
  };
  if (!rec.name || !rec.folderPath) { setStatus("请填写名称并等待文件夹识别完成。", "warn"); return; }
  const op = { type: "put", rec };
  const snapshot = informationLinks.slice();
  informationLinks = infoApplyOp(informationLinks, op);
  infoRender();
  els.infoSaveBtn.disabled = true;
  try {
    await infoPersist(op);
    clearAuthRedirectState();
    infoResetForm();
  } catch (error) {
    informationLinks = snapshot;
    infoRender();
    setStatus("保存失败：" + (error.message || error), "error");
  } finally {
    els.infoSaveBtn.disabled = false;
  }
}

async function infoDelete(id) {
  if (!infoCanEdit()) { setStatus("仅管理员可维护共享信息。", "warn"); return; }
  const item = informationLinks.find((entry) => entry.id === id);
  if (!item || !confirm(`确定删除“${item.name || "这条信息"}”吗？`)) return;
  const op = { type: "delete", id };
  const snapshot = informationLinks.slice();
  informationLinks = infoApplyOp(informationLinks, op);
  infoRender();
  try { await infoPersist(op); infoResetForm(); }
  catch (error) {
    informationLinks = snapshot;
    infoRender();
    setStatus("删除失败：" + (error.message || error), "error");
  }
}

function infoWireEvents() {
  els.infoAddBtn.onclick = () => infoOpenForm(null);
  els.infoManageBtn.onclick = () => { infoManaging = !infoManaging; infoRender(); };
  els.infoCancelBtn.onclick = () => { clearAuthRedirectState(); infoResetForm(); };
  els.infoDeleteBtn.onclick = () => {
    const id = els.infoEditId.value;
    if (id) infoDelete(id);
  };
  els.infoEditModal.addEventListener("click", (event) => {
    if (event.target && event.target.dataset.infoClose === "true") infoResetForm();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !els.infoEditModal.classList.contains("hidden")) infoResetForm();
  });
  els.infoForm.addEventListener("submit", infoOnSubmit);
  els.infoSearch.addEventListener("input", () => { infoSearchText = els.infoSearch.value; infoRender(); });
  els.infoUrl.addEventListener("input", () => {
    infoResolvedUrl = "";
    els.infoFolderPath.value = "";
    els.infoResolveStatus.textContent = "等待识别…";
    clearTimeout(infoResolveTimer);
    infoResolveTimer = setTimeout(() => infoResolveCurrentUrl(false), 600);
  });
  els.infoUrl.addEventListener("change", () => { clearTimeout(infoResolveTimer); infoResolveCurrentUrl(true); });
  infoResetForm();
}

/* --------------------------- Mode switch --------------------------------- */
function currentModuleTabKey(name) {
  if (name === "spending") return "spending:" + currentSpendingTab();
  if (name === "income") return "income:" + currentIncTab();
  return null;
}
async function setMode(next, options) {
  options = options || {};
  ensureModuleUI(next);
  if (!options.preserveDeepLink && next !== "blog") clearDeepLink();
  const prevMode = mode;
  const todayJumpPendingBefore = spendingTodayJumpPending;
  if (next !== mode) {
    const prevKey = currentModuleTabKey(mode);
    if (prevKey && SCROLL_MEMORY_TABS.has(prevKey.split(":")[1])) tabScrollSave(prevKey);
  }
  mode = next;
  const isInc = next === "income";
  const isStk = next === "stock";
  const isMed = next === "medical";
  const isSpend = next === "spending";
  const isCel = next === "celine";
  const isMore = next === "more";
  els.modeSpendingBtn.classList.toggle("active", isSpend);
  els.modeIncomeBtn.classList.toggle("active", isInc);
  els.modeChatBtn.classList.toggle("active", next === "ai");
  els.modeBlogBtn.classList.toggle("active", next === "blog");
  els.modeInfoBtn.classList.toggle("active", next === "info");
  if (els.modeStocksBtn) els.modeStocksBtn.classList.toggle("active", next === "stocks");
  els.modeMoreBtn.classList.toggle("active", isMore || MORE_MODE_NAMES.has(next));
  els.moreApp.classList.toggle("hidden", !isMore);
  els.spendingApp.classList.toggle("hidden", !isSpend);
  els.incomeApp.classList.toggle("hidden", !isInc);
  els.stockApp.classList.toggle("hidden", !isStk);
   els.stocksApp.classList.toggle("hidden", next !== "stocks");
   document.querySelector("main")?.classList.toggle("sbt-wide", next === "stocks");
   els.medicalApp.classList.toggle("hidden", !isMed);
  els.celineApp.classList.toggle("hidden", !isCel);
  els.borrowApp.classList.toggle("hidden", next !== "borrow");
  els.investApp.classList.toggle("hidden", next !== "invest");
  els.cardsApp.classList.toggle("hidden", next !== "cards");
  els.vehicleApp.classList.toggle("hidden", next !== "vehicle");
  els.healthApp.classList.toggle("hidden", next !== "health");
  els.blogApp.classList.toggle("hidden", next !== "blog");
  els.infoApp.classList.toggle("hidden", next !== "info");
  els.podcastApp.classList.toggle("hidden", next !== "podcast");
  els.aiApp.classList.toggle("hidden", next !== "ai");
  els.deepSeekApp.classList.toggle("hidden", next !== "deepseek");
  els.travelApp.classList.toggle("hidden", next !== "travel");
  els.remindersApp.classList.toggle("hidden", next !== "reminders");
  syncStickyNavOffsets();
  requestAnimationFrame(blogUpdateTopButton);
  // Do not leave the newly shown module at the previous module's shared
  // window offset while its data is loading. Restore immediately after the
  // visibility switch, then correct once more after async rendering below.
  if (prevMode !== next) {
    const nextKey = currentModuleTabKey(next);
    if (nextKey && SCROLL_MEMORY_TABS.has(nextKey.split(":")[1])) {
      if (isSpend && nextKey === "spending:list" && spendingTodayJumpPending) {
        // First open: jump to today's first row once the data is rendered;
        // until then wait at the top and keep the pending flag for finishLoad.
        if (!spendingLoaded || !scrollSpendingToTodayOnce()) tabScrollRestorePosition(0);
      } else {
        tabScrollRestore(nextKey);
      }
    } else {
      tabScrollRestorePosition(0);
    }
  }
  if (!account) return;
  window.StartupTiming?.mark("当前模块数据请求开始");
  if (isInc) {
    // Load income once; clicking 收入 never triggers a 支出 (re)load.
    try {
      await incLoad();
      if (incTab === "chart") await incLoadChart();
      else await incLoadStockForIncome();
    }
    catch (e) { setStatus("收入数据载入失败：" + (e.message || e), "error"); }
  } else if (isStk) {
    try { await stkLoad(); }
    catch (e) { setStatus("股票数据载入失败：" + (e.message || e), "error"); }
  } else if (next === "stocks") {
    try { await sbtLoad(); }
    catch (e) { setStatus("选股数据载入失败：" + (e.message || e), "error"); }
  } else if (isMed) {
    try { await medLoad(); }
    catch (e) { setStatus("看病数据载入失败：" + (e.message || e), "error"); }
  } else if (isCel) {
    try { await celLoad(); }
    catch (e) { setStatus("Celine 存钱罐数据载入失败：" + (e.message || e), "error"); }
  } else if (next === "borrow") {
    try { await brwLoad(); brwSwitchTab("chart"); }
    catch (e) { setStatus("借还款数据载入失败：" + (e.message || e), "error"); }
  } else if (next === "invest") {
    try { await invLoad(); }
    catch (e) { setStatus("理财数据载入失败：" + (e.message || e), "error"); }
  } else if (next === "cards") {
    try { await svcLoad(); }
    catch (e) { setStatus("储值卡数据载入失败：" + (e.message || e), "error"); }
  } else if (next === "vehicle") {
    try { await vehLoad(); }
    catch (e) { setStatus("车辆保养数据载入失败：" + (e.message || e), "error"); }
  } else if (next === "health") {
    try { await heaLoad(); }
    catch (e) { setStatus("健康数据载入失败：" + (e.message || e), "error"); }
  } else if (next === "blog" && !options.skipLoad) {
    try { await blogLoad(); }
    catch (e) { setStatus("博客数据载入失败：" + (e.message || e), "error"); }
  } else if (next === "info") {
    try { await infoLoad(); }
    catch (e) { setStatus("共享信息载入失败：" + (e.message || e), "error"); }
  } else if (next === "podcast") {
    try { await podcastLoad(); }
    catch (e) { setStatus("Podcast 数据载入失败：" + (e.message || e), "error"); }
} else if (next === "ai") {
    chatRestoreLocalThinking();
    try { await chatLoad(); }
    catch (e) { setStatus("聊天载入失败：" + (e.message || e), "error"); }
  } else if (next === "deepseek") {
    deepSeekLoadFrame();
  } else if (next === "travel") {
    try { await travelLoad(); travelSwitchTab("map"); }
    catch (e) { setStatus("旅行数据载入失败：" + (e.message || e), "error"); }
  } else if (next === "reminders") {
    try { await remLoad(); }
    catch (e) { setStatus("提醒数据载入失败：" + (e.message || e), "error"); }
  } else if (isSpend && !spendingLoaded) {
    // Load spending only if it hasn't been fetched yet this session.
    try { await loadRecords(); }
    catch (e) { setStatus("支出数据载入失败：" + (e.message || e), "error"); }
  }
  window.StartupTiming?.mark("当前模块数据请求结束");
  // Restore this module's remembered scroll after its data load resolves.
  if (mode === next && prevMode !== next) {
    const nextKey = currentModuleTabKey(next);
    if (nextKey && SCROLL_MEMORY_TABS.has(nextKey.split(":")[1])) {
      // finishLoad already jumped to today's first row on first open; keep it.
      if (isSpend && nextKey === "spending:list" && todayJumpPendingBefore && !spendingTodayJumpPending) {
        // jumped
      } else {
        tabScrollRestore(nextKey);
      }
    } else {
      // Modules without tab memory (or an add/edit form) start at the top.
      tabScrollRestorePosition(0);
    }
  }
}

window.addEventListener("pagehide", saveCurrentTabScroll);
window.addEventListener("beforeunload", saveCurrentTabScroll);

function incWireEvents() {
  els.modeSpendingBtn.onclick = () => setMode("spending");
  els.modeIncomeBtn.onclick = () => setMode("income");
  if (els.modeStocksBtn) els.modeStocksBtn.onclick = () => setMode("stocks");
  els.modeChatBtn.onclick = () => setMode("ai");
  els.modeBlogBtn.onclick = () => setMode("blog");
  els.modeInfoBtn.onclick = () => setMode("info");

  renderMoreHub();
  els.modeMoreBtn.onclick = () => {
    window.scrollTo(0, 0);
    setMode("more");
  };


  els.incTabAddBtn.onclick = () => incSwitchTab("add");
  els.incTabListBtn.onclick = () => incSwitchTab("list");
  if (els.incFilterToggle && els.incFilterPanel) {
    initIncomeFilter();
    els.incFilterToggle.onclick = () => {
      incFilterSet(els.incFilterPanel.classList.contains("hidden"));
    };
  }
  els.incTabChartBtn.onclick = () => incSwitchTab("chart");
  els.incTabSettingsBtn.onclick = () => incSwitchTab("settings");

  els.incForm.addEventListener("submit", incOnSubmit);
  els.incCancelBtn.onclick = incResetForm;
  els.incAddTitle.onclick = incAddTitle;
  els.incAddPayee.onclick = incAddPayee;
  els.incHideTitle.onclick = incHideTitle;
  els.incHidePayee.onclick = incHidePayee;

  // Auto-recalc 税前/实际 as components change (add mode & edit alike).
  ["incBase", "incOvertime", "incBonus", "incOther", "incSocial", "incFund", "incTax"]
    .forEach((k) => els[k].addEventListener("input", incRecalc));

  els.incFilterDate.addEventListener("change", () => {
    incFilterOn = true; incShowAll = false;
    incRender();
    els.incFilterDate.blur();
    const day = els.incFilterDate.value;
    requestAnimationFrame(() => requestAnimationFrame(() => incScrollToDay(day)));
  });
  els.incClearFilterBtn.onclick = () => {
    incFilterOn = false; els.incFilterDate.value = todayStr();
    incSelYears.clear(); incSelCats.clear(); incSelPayees.clear();
    incRender();
  };
  els.incShowAllBtn.onclick = () => { incShowAll = !incShowAll; incRender(); };
  els.incChartYear.onchange = () => { incChartYearVal = els.incChartYear.value; incRenderChart(); };
}

/* ========================================================================= *
 *                            STOCK  MODULE                                  *
 * ========================================================================= */
let stockRecords = [];
let stkEtag = null;
let stockLoaded = false;
let stkDriveBase = null;
let stkMeta = { codes: { custom: [], hidden: [], deleted: [] }, accounts: { custom: [], hidden: [], deleted: [] }, fees: stkCloneFees(STK_FEE_DEFAULTS) };
let stkEtagMeta = null;
let stkShowAll = false;
let stkFilterOn = false;
let stkTab = "list";
let stkSearchText = "";
let stkCodeFilter = "";
let stkAccountFilter = "";
let stkChartYearVal = null;
let stkPnlDetailYear = null;
let stkSearchTimer = null;
let stkFilterActiveCount = 0; // active stock filters, shown on the toggle
const STOCK_FILTER_OPEN_KEY = "familyTrackerStockFilterOpen";
function stkFilterIsOpen() { return listFilterIsOpen(STOCK_FILTER_OPEN_KEY); }
function stkFilterApply(open) {
  listFilterApply(els.stkFilterPanel, els.stkFilterToggle, open, stkFilterActiveCount);
}
function stkFilterSet(open) {
  listFilterSet(STOCK_FILTER_OPEN_KEY, els.stkFilterPanel, els.stkFilterToggle, open, stkFilterActiveCount);
}
function initStockFilter() {
  stkFilterApply(stkFilterIsOpen());
}

function stkNormMeta(d) {
  d = (d && typeof d === "object") ? d : {};
  const arr = (x) => (Array.isArray(x) ? x.slice() : []);
  const codes = (d.codes && typeof d.codes === "object") ? d.codes : {};
  const accts = (d.accounts && typeof d.accounts === "object") ? d.accounts : {};
  return {
    codes: { custom: arr(codes.custom), hidden: arr(codes.hidden), deleted: arr(codes.deleted) },
    accounts: { custom: arr(accts.custom), hidden: arr(accts.hidden), deleted: arr(accts.deleted) },
    fees: stkNormFees(d.fees),
  };
}
// Fill missing/invalid fee fields with defaults; keep numbers only.
function stkNormFees(f) {
  f = (f && typeof f === "object") ? f : {};
  const grp = (g, def) => {
    g = (g && typeof g === "object") ? g : {};
    const num = (v, d) => (typeof v === "number" && isFinite(v) ? v : d);
    return {
      comm: num(g.comm, def.comm),
      commMin: num(g.commMin, def.commMin),
      stamp: num(g.stamp, def.stamp),
      transfer: num(g.transfer, def.transfer),
    };
  };
  return { a: grp(f.a, STK_FEE_DEFAULTS.a), h: grp(f.h, STK_FEE_DEFAULTS.h) };
}
function stkCloneFees(f) {
  return { a: Object.assign({}, f.a), h: Object.assign({}, f.h) };
}

/* ------------------------ Stock virtual sub-accounts ---------------------- *
 * Virtual sub-accounts are a logical split of money inside a real account
 * (e.g. 父母养老 under 88主账户). They never change the real account's trades,
 * holdings cost, realized P&L, family income payee or forum posts.
 *   Ledger: balance = sum(in) - sum(out) + sum(adjust)
 *   Tagged trades (record.subAccountId): extra view of holdings cost / realized P&L.
 * Stored in stock-subaccounts.json:
 *   { accounts: [{id,name,parentAccount,note,createdAt}],
 *     entries:  [{id,subAccountId,date,type:"in"|"out"|"adjust",amount,note,...}] }
 */
let stkSubData = { accounts: [], entries: [] };
let stkSubEtag = null;
let stkSubLoaded = false;

function stkNormSubAccounts(d) {
  d = (d && typeof d === "object") ? d : {};
  const accounts = (Array.isArray(d.accounts) ? d.accounts : []).filter((a) => a && a.id)
    .map((a) => ({
      id: String(a.id),
      name: String(a.name || "").trim() || "未命名子账户",
      parentAccount: String(a.parentAccount || ""),
      note: String(a.note || ""),
      createdAt: a.createdAt || "",
    }));
  const ids = new Set(accounts.map((a) => a.id));
  const entries = (Array.isArray(d.entries) ? d.entries : []).filter((e) => e && e.id && ids.has(String(e.subAccountId)))
    .map((e) => ({
      id: String(e.id),
      subAccountId: String(e.subAccountId),
      date: String(e.date || ""),
      type: (e.type === "out" || e.type === "adjust") ? e.type : "in",
      amount: round2(Number(e.amount) || 0),
      note: String(e.note || ""),
      createdBy: String(e.createdBy || ""),
      createdAt: e.createdAt || "",
      modified: e.modified || "",
    }));
  return { accounts, entries };
}

function stkSubAccountById(id) {
  return stkSubData.accounts.find((a) => a.id === id) || null;
}

// Ledger summary for one sub-account: in / out / adjust / balance.
function stkSubLedger(subAccountId) {
  let inSum = 0, outSum = 0, adjustSum = 0;
  for (const e of stkSubData.entries) {
    if (e.subAccountId !== subAccountId) continue;
    if (e.type === "in") inSum += e.amount;
    else if (e.type === "out") outSum += e.amount;
    else adjustSum += e.amount;
  }
  return {
    in: round2(inSum), out: round2(outSum), adjust: round2(adjustSum),
    balance: round2(inSum - outSum + adjustSum),
  };
}

// Tagged-trade summary: holdings cost (same moving-average model) and realized P&L.
function stkSubTradeStats(subAccountId) {
  const rows = stockRecords.filter((r) => r && r.subAccountId === subAccountId);
  let cost = 0;
  if (rows.length && typeof StockRealization !== "undefined" && StockRealization.deriveHoldings) {
    const holdings = StockRealization.deriveHoldings(rows);
    cost = holdings.reduce((sum, row) => sum + (Number(row.costBasis) || 0), 0);
  }
  let pnl = 0;
  if (rows.length) {
    try { pnl = round2(stkRealizedRows(rows).reduce((sum, row) => sum + (Number(row.pnl) || 0), 0)); }
    catch (e) { pnl = 0; }
  }
  // Consistency hints: same (code, account) records that carry a different tag
  // (including no tag) make the tagged-only cost/P&L incomplete; a sell/dividend
  // with zero realized P&L often means the matching buys were not tagged.
  const keys = new Set(rows.map((r) => String(r.code || "") + "\u0000" + String(r.account || "")));
  let untagged = 0;
  for (const r of stockRecords) {
    if (!r || r.subAccountId === subAccountId) continue;
    if (keys.has(String(r.code || "") + "\u0000" + String(r.account || ""))) untagged++;
  }
  let sells = 0;
  for (const r of rows) if ((Number(r.shares) || 0) >= 0) sells++;
  return { trades: rows.length, cost: round2(cost), pnl, untagged, sells };
}

// Spendable amount for a sub-account: ledger balance minus the holdings cost
// already occupied by its tagged trades. Buying with this sub-account checks
// that the buy cost does not exceed this available amount.
// `excludeRecordId` removes one record from the cost (used when editing a buy,
// so the record being edited is not counted twice).
function stkSubAvailable(subAccountId, excludeRecordId) {
  const ledger = stkSubLedger(subAccountId);
  const rows = stockRecords.filter((r) => r && r.subAccountId === subAccountId && (!excludeRecordId || r.id !== excludeRecordId));
  let cost = 0;
  if (rows.length && typeof StockRealization !== "undefined" && StockRealization.deriveHoldings) {
    cost = StockRealization.deriveHoldings(rows).reduce((sum, row) => sum + (Number(row.costBasis) || 0), 0);
  }
  cost = round2(cost);
  return { balance: ledger.balance, cost, available: round2(ledger.balance - cost) };
}

// Check a new/edit buy against a sub-account's available amount.
// Returns null when OK, or { sub, available, need, short, balance, cost } when short.
function stkSubBuyShortfall(records, rec, isEdit) {
  if (!rec || !rec.subAccountId) return null;
  const shares = Number(rec.shares) || 0;
  if (shares >= 0) return null; // sells / dividends are not checked
  const sub = stkSubAccountById(rec.subAccountId);
  if (!sub) return null;
  const need = round2(Math.abs(Number(rec.total) || 0));
  const ledger = stkSubLedger(rec.subAccountId);
  const list = records.filter((r) => r && r.subAccountId === rec.subAccountId && (!isEdit || r.id !== rec.id));
  let cost = 0;
  if (list.length && typeof StockRealization !== "undefined" && StockRealization.deriveHoldings) {
    cost = StockRealization.deriveHoldings(list).reduce((sum, row) => sum + (Number(row.costBasis) || 0), 0);
  }
  cost = round2(cost);
  const available = round2(ledger.balance - cost);
  if (need > available + 0.005) {
    return { sub, available, need, short: round2(need - available), balance: ledger.balance, cost };
  }
  return null;
}

function stkSubRenderSelect(keepId, keepAccount) {
  const sel = els.stkSubAccount;
  if (!sel) return;
  const account = keepAccount !== undefined ? keepAccount : (els.stkAccount ? els.stkAccount.value : "");
  const options = stkSubData.accounts.filter((a) => !account || a.parentAccount === account);
  sel.innerHTML = "";
  const ph = document.createElement("option");
  ph.value = ""; ph.textContent = options.length ? "不划分（仅计入真实账户）" : "不划分";
  sel.appendChild(ph);
  for (const a of options) {
    const o = document.createElement("option");
    o.value = a.id; o.textContent = a.name;
    sel.appendChild(o);
  }
  sel.value = (keepId && options.some((a) => a.id === keepId)) ? keepId : "";
  if (els.stkSubField) els.stkSubField.classList.toggle("hidden", options.length === 0);
}

function stkSubRebuildSelect(keepId) {
  stkSubRenderSelect(keepId, els.stkAccount ? els.stkAccount.value : "");
}

function stkSubAccountLabel(id) {
  const a = stkSubAccountById(id);
  return a ? a.name : "";
}

async function stkSaveSubAccounts() {
  const token = await getToken();
  stkSubEtag = await stkWriteJson(
    token, STOCK_SUBACCOUNTS_FILE, () => stkSubData, stkSubEtag,
    (fresh) => {
      // Merge: union accounts by id and entries by id (last write wins per id).
      const local = stkSubData;
      const remote = stkNormSubAccounts(fresh);
      const accMap = new Map(remote.accounts.map((a) => [a.id, a]));
      for (const a of local.accounts) accMap.set(a.id, a);
      const entryMap = new Map(remote.entries.map((e) => [e.id, e]));
      for (const e of local.entries) entryMap.set(e.id, e);
      stkSubData = stkNormSubAccounts({ accounts: [...accMap.values()], entries: [...entryMap.values()] });
    }
  );
  stkSubLoaded = true;
}

function stkSubFillParentSelect(selected) {
  const sel = els.stkSubFormParent;
  if (!sel) return;
  const parents = stkVisAccounts();
  sel.innerHTML = "";
  const ph = document.createElement("option");
  ph.value = ""; ph.textContent = "请选择主账户"; ph.disabled = true;
  sel.appendChild(ph);
  for (const p of parents) {
    const o = document.createElement("option");
    o.value = p; o.textContent = p;
    sel.appendChild(o);
  }
  sel.value = (selected && parents.includes(selected)) ? selected : (parents[0] || "");
}

function stkSubOpenForm(id) {
  const form = els.stkSubForm;
  if (!form) return;
  const a = id ? stkSubAccountById(id) : null;
  if (id && !a) return;
  if (!stkVisAccounts().length) { setStatus("请先创建交易账户。", "warn"); return; }
  els.stkSubFormId.value = a ? a.id : "";
  els.stkSubFormName.value = a ? a.name : "";
  stkSubFillParentSelect(a ? a.parentAccount : "");
  els.stkSubFormNote.value = a ? (a.note || "") : "";
  els.stkSubFormSave.textContent = a ? "保存修改" : "保存子账户";
  form.classList.remove("hidden");
  if (els.stkSubFormName) els.stkSubFormName.focus();
}

function stkSubCloseForm() {
  if (!els.stkSubForm) return;
  els.stkSubForm.classList.add("hidden");
  els.stkSubFormId.value = "";
}

async function stkSubSaveForm(e) {
  if (e && e.preventDefault) e.preventDefault();
  const id = els.stkSubFormId.value;
  const name = (els.stkSubFormName.value || "").trim();
  const parent = (els.stkSubFormParent.value || "").trim();
  const note = (els.stkSubFormNote.value || "").trim();
  if (!name) { setStatus("请填写子账户名称。", "warn"); return; }
  if (stkSubData.accounts.some((x) => x.id !== id && x.name === name)) { setStatus("子账户名称已存在：" + name, "warn"); return; }
  const parents = stkVisAccounts();
  if (!parent || !parents.includes(parent)) { setStatus("请选择有效的主账户。", "warn"); return; }
  const now = new Date().toISOString();
  const snap = JSON.parse(JSON.stringify(stkSubData));
  const existing = id ? stkSubAccountById(id) : null;
  let rec;
  if (existing) {
    existing.name = name; existing.parentAccount = parent; existing.note = note;
    existing.modified = now;
    rec = existing;
  } else {
    rec = { id: uuid(), name, parentAccount: parent, note, createdAt: now, modified: now };
    stkSubData.accounts.push(rec);
  }
  if (els.stkSubFormSave) els.stkSubFormSave.disabled = true;
  try {
    setStatus("正在保存子账户…");
    await stkSaveSubAccounts();
    stkSubCloseForm();
    stkSubRebuildSelect();
    stkRender();
    setStatus((existing ? "已保存子账户：" : "已新增子账户：") + name + "（主账户 " + parent + "）", "ok", 3000);
  } catch (err) {
    stkSubData = snap;
    stkRender();
    setStatus("保存失败：" + (err.message || err), "error");
  } finally {
    if (els.stkSubFormSave) els.stkSubFormSave.disabled = false;
  }
}

async function stkSubAddAccount() {
  stkSubOpenForm(null);
}

async function stkSubEditAccount(id) {
  stkSubOpenForm(id);
}

async function stkSubDeleteAccount(id) {
  const a = stkSubAccountById(id);
  if (!a) return;
  const entryCount = stkSubData.entries.filter((e) => e.subAccountId === id).length;
  const tagCount = stockRecords.filter((r) => r && r.subAccountId === id).length;
  if (!confirm(`删除虚拟子账户「${a.name}」？\n仅删除逻辑划分（${entryCount} 条流水，${tagCount} 条交易标签会清除），不会删除交易记录、主账户数据或家庭收入。`)) return;
  const snap = JSON.parse(JSON.stringify(stkSubData));
  stkSubData.accounts = stkSubData.accounts.filter((x) => x.id !== id);
  stkSubData.entries = stkSubData.entries.filter((e) => e.subAccountId !== id);
  // Clear tags on records (best-effort through the normal record persist path).
  const tagged = stockRecords.filter((r) => r && r.subAccountId === id);
  for (const r of tagged) delete r.subAccountId;
  try {
    await stkSaveSubAccounts();
    if (tagged.length) {
      for (const r of tagged) await stkPersist({ type: "edit", rec: r });
    }
    stkSubRebuildSelect();
    stkRender();
    setStatus("已删除子账户：" + a.name, "ok", 3000);
  } catch (e) { stkSubData = snap; stkRender(); setStatus("删除失败：" + (e.message || e), "error"); }
}

async function stkSubAddEntry(id, presetType) {
  const a = stkSubAccountById(id);
  if (!a) return;
  let type = presetType;
  if (!type) {
    const input = (prompt("类型：in=转入，out=转出，adjust=调整", "in") || "").trim();
    if (!input) return;
    type = input;
  }
  if (!["in", "out", "adjust"].includes(type)) { setStatus("类型无效（应为 in/out/adjust）。", "warn"); return; }
  const amountRaw = prompt(type === "adjust" ? "调整金额（正数增加余额，负数减少余额）：" : (type === "in" ? "转入金额：" : "转出金额："), "");
  if (amountRaw === null) return;
  const amount = Number(String(amountRaw).replace(/[,，\s]/g, ""));
  if (!isFinite(amount) || amount === 0) { setStatus("金额无效。", "warn"); return; }
  if (type !== "adjust" && amount < 0) { setStatus("转入/转出金额应为正数，减少余额请用转出。", "warn"); return; }
  const date = todayStr();
  const note = (prompt("备注（可空）：", type === "in" ? "从" + a.parentAccount + "划入" : "") || "").trim();
  const now = new Date().toISOString();
  const rec = {
    id: uuid(), subAccountId: id, date, type,
    amount: round2(type === "out" ? Math.abs(amount) : amount),
    note, createdBy: (account && (account.name || account.username)) || "",
    createdAt: now, modified: now,
  };
  const snap = JSON.parse(JSON.stringify(stkSubData));
  stkSubData.entries.push(rec);
  try {
    await stkSaveSubAccounts();
    stkRender();
    const label = type === "in" ? "转入" : type === "out" ? "转出" : "调整";
    setStatus("已记录：" + a.name + " " + label + " " + fmtAmount(Math.abs(amount)), "ok", 4000);
  } catch (e) { stkSubData = snap; stkRender(); setStatus("保存失败：" + (e.message || e), "error"); }
}

async function stkSubDeleteEntry(id) {
  const e = stkSubData.entries.find((x) => x.id === id);
  if (!e) return;
  const label = e.type === "in" ? "转入" : e.type === "out" ? "转出" : "调整";
  if (!confirm(`删除这条流水？\n${e.date} ${label} ${fmtAmount(e.amount)}`)) return;
  const snap = JSON.parse(JSON.stringify(stkSubData));
  stkSubData.entries = stkSubData.entries.filter((x) => x.id !== id);
  try {
    await stkSaveSubAccounts();
    stkRender();
    setStatus("已删除流水。", "ok", 3000);
  } catch (err) { stkSubData = snap; stkRender(); setStatus("删除失败：" + (err.message || err), "error"); }
}

// Tag every transaction of one (code, account) group with a sub-account.
// Only changes the logical stats view; real account records/income are untouched.
async function stkSubMarkGroup(code, account) {
  const subs = stkSubData.accounts.filter((a) => a.parentAccount === account);
  if (!subs.length) {
    setStatus("该账户下还没有虚拟子账户，请先新增子账户。", "warn");
    return;
  }
  const names = subs.map((a, i) => `${i + 1}. ${a.name}`).join(" / ");
  const ans = (prompt(`把「${code} / ${account}」的全部交易标记为哪个虚拟子账户？\n${names}`, "1") || "").trim();
  if (!ans) return;
  let sub = subs.find((a) => a.name === ans);
  if (!sub && /^\d+$/.test(ans)) sub = subs[Number(ans) - 1];
  if (!sub) { setStatus("未找到子账户：" + ans, "warn"); return; }
  const count = stockRecords.filter((r) => r && r.code === code && r.account === account).length;
  if (!count) return;
  if (!confirm(`将「${code} / ${account}」的全部 ${count} 笔交易标记为「${sub.name}」？\n只改变逻辑统计视角，不影响真实账户的交易、持仓和收益归属。`)) return;
  const snap = stockRecords.slice();
  const now = new Date().toISOString();
  const apply = (list) => list.map((r) => (r && r.code === code && r.account === account)
    ? Object.assign({}, r, { subAccountId: sub.id, modified: now }) : r);
  stockRecords = apply(stockRecords);
  stkRender();
  try {
    setStatus("正在保存标签…");
    const token = await getToken();
    stkEtag = await stkWriteJson(token, STOCK_RECORDS_FILE, () => ({ records: stockRecords }), stkEtag,
      (fresh) => {
        const list = (fresh && Array.isArray(fresh.records)) ? fresh.records : [];
        stockRecords = apply(list);
      });
    try { await stkWriteExport(token); }
    catch (e) { setStatus("标签已保存，但 Excel(CSV) 同步失败：" + (e.message || e), "warn", 6000); }
    stkRender();
    setStatus(`已把「${code} / ${account}」的 ${count} 笔交易标记为「${sub.name}」。`, "ok", 4000);
  } catch (e) { stockRecords = snap; stkRender(); setStatus("标记失败：" + (e.message || e), "error"); }
}

// Render the virtual sub-account cards + ledger table on the settings tab.
function stkRenderSubAccounts() {
  const list = els.stkSubAccountsList;
  if (!list) return;
  list.innerHTML = "";
  const accounts = stkSubData.accounts.slice()
    .sort((a, b) => String(a.parentAccount).localeCompare(String(b.parentAccount), "zh") ||
      String(a.name).localeCompare(String(b.name), "zh"));
  if (els.stkSubAccountsEmpty) els.stkSubAccountsEmpty.classList.toggle("hidden", accounts.length > 0);
  for (const a of accounts) {
    const led = stkSubLedger(a.id);
    const stats = stkSubTradeStats(a.id);
    const statsWithAvail = stkSubAvailable(a.id);
    stats.available = statsWithAvail.available;
    const card = document.createElement("div");
    card.className = "stk-sub-card";
    card.dataset.subId = a.id;
    const head = document.createElement("div");
    head.className = "stk-sub-card-head";
    head.innerHTML =
      `<div class="stk-sub-title"><strong>${escapeHtml(a.name)}</strong>` +
      `<span class="stk-sub-parent">${escapeHtml(a.parentAccount || "未指定账户")}</span></div>` +
      `<div class="stk-sub-actions">` +
        `<button type="button" class="btn btn-mini btn-ghost" data-act="edit">编辑</button>` +
        `<button type="button" class="btn btn-mini btn-ghost" data-act="delete">删除</button>` +
      `</div>`;
    card.appendChild(head);
    if (a.note) {
      const note = document.createElement("p");
      note.className = "muted mini stk-sub-note";
      note.textContent = a.note;
      card.appendChild(note);
    }
    const nums = document.createElement("div");
    nums.className = "stk-sub-nums";
    nums.innerHTML =
      `<div class="stk-sub-num"><span class="stk-sub-num-label">账面余额</span>` +
        `<strong class="stk-sub-num-val${led.balance < 0 ? " neg" : ""}">${fmtAmount(led.balance)}</strong></div>` +
      `<div class="stk-sub-num"><span class="stk-sub-num-label">关联持仓成本</span>` +
        `<strong class="stk-sub-num-val">${fmtAmount(stats.cost)}</strong></div>` +
      `<div class="stk-sub-num"><span class="stk-sub-num-label">关联已实现盈亏</span>` +
        `<strong class="stk-sub-num-val${stats.pnl < 0 ? " neg" : ""}">${fmtAmount(stats.pnl)}</strong></div>` +
      `<div class="stk-sub-num"><span class="stk-sub-num-label">可用金额（余额 − 持仓成本）</span>` +
        `<strong class="stk-sub-num-val${stats.available < 0 ? " neg" : ""}">${fmtAmount(stats.available)}</strong></div>` +
      `<div class="stk-sub-num"><span class="stk-sub-num-label">累计转入 / 转出</span>` +
        `<strong class="stk-sub-num-val stk-sub-num-small">${fmtAmount(led.in)} / ${fmtAmount(led.out)}</strong></div>`;
    card.appendChild(nums);
    const hints = [];
    if (stats.untagged > 0) {
      hints.push(`同股票同账户还有 ${stats.untagged} 笔未标记交易；同一只股票的买卖应一起标记，否则关联持仓成本和已实现盈亏可能不完整。`);
    } else if (stats.pnl === 0 && stats.sells > 0) {
      hints.push("该子账户有卖出/股息记录但已实现盈亏为 0，请核对是否缺少对应的买入记录或标签。");
    }
    if (hints.length) {
      const hint = document.createElement("p");
      hint.className = "stk-sub-hint";
      hint.textContent = hints.join(" ");
      card.appendChild(hint);
    }
    const btns = document.createElement("div");
    btns.className = "stk-sub-btns";
    btns.innerHTML =
      `<button type="button" class="btn btn-mini btn-primary" data-act="in">转入</button>` +
      `<button type="button" class="btn btn-mini" data-act="out">转出</button>` +
      `<button type="button" class="btn btn-mini" data-act="adjust">调整</button>`;
    card.appendChild(btns);
    card.querySelectorAll("button[data-act]").forEach((b) => {
      b.onclick = () => {
        const act = b.dataset.act;
        if (act === "edit") stkSubEditAccount(a.id);
        else if (act === "delete") stkSubDeleteAccount(a.id);
        else stkSubAddEntry(a.id, act);
      };
    });
    const entries = stkSubData.entries.filter((e) => e.subAccountId === a.id)
      .slice().sort((x, y) => String(y.date).localeCompare(String(x.date)) || String(y.createdAt).localeCompare(String(x.createdAt)));
    const wrap = document.createElement("div");
    wrap.className = "table-wrap stk-sub-ledger-wrap";
    if (!entries.length) {
      wrap.innerHTML = '<p class="muted mini stk-sub-ledger-empty">暂无流水；点击「转入 / 转出 / 调整」记录资金变动。</p>';
    } else {
      const table = document.createElement("table");
      table.className = "stk-sub-ledger-table";
      table.innerHTML = `<thead><tr><th>日期</th><th>类型</th><th class="num">金额</th><th>备注</th><th>操作</th></tr></thead>`;
      const tbody = document.createElement("tbody");
      for (const e of entries) {
        const tr = document.createElement("tr");
        const kind = e.type === "in" ? "转入" : e.type === "out" ? "转出" : "调整";
        const signed = e.type === "out" ? -Math.abs(e.amount) : e.amount;
        const cls = e.type === "in" ? "stk-sub-in" : e.type === "out" ? "stk-sub-out" : "stk-sub-adjust";
        tr.innerHTML =
          `<td>${escapeHtml(e.date)}</td><td><span class="${cls}">${kind}</span></td>` +
          `<td class="num ${signed < 0 ? "neg" : ""}">${signed > 0 ? "+" : ""}${fmtAmount(signed)}</td>` +
          `<td>${escapeHtml(e.note || "")}</td>` +
          `<td><button type="button" class="btn btn-mini btn-ghost" data-act="del-entry">删除</button></td>`;
        tr.querySelector('button[data-act="del-entry"]').onclick = () => stkSubDeleteEntry(e.id);
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
      wrap.appendChild(table);
    }
    card.appendChild(wrap);
    list.appendChild(card);
  }
}

async function stkLoadSubAccounts() {
  if (stkSubLoaded) return;
  const token = await getToken();
  await stkResolveFolder(token);
  const r = await stkReadJson(token, STOCK_SUBACCOUNTS_FILE);
  stkSubData = stkNormSubAccounts(r.data);
  stkSubEtag = r.etag;
  stkSubLoaded = true;
}

const STK_INCOME_SOURCE_TYPE = "closed-cycle";
const STK_INCOME_ID_PREFIX = "generated:stock-close:v1:";
const STK_REALIZED_SOURCE_TYPE = "realized-transaction";
const STK_REALIZED_ID_PREFIX = "generated:stock-realized:v2:";
const STK_FORUM_TOPIC_TITLE = "股票投资收益记录";
const STK_FORUM_TOPIC_ID = "generated-stock-investment-income";
const STK_FORUM_POST_PREFIX = "generated:stock-close:v1:";
const STK_REALIZED_FORUM_POST_PREFIX = "generated:stock-realized:v2:";
const STK_FORUM_INTRO_POST_ID = "generated:stock-topic:intro:v1";
const STK_FORUM_INTRO_CONTENT = "本主题由股票模块自动维护。历史收益沿用清仓口径；新交易按每笔卖出和股息统计已实现收益。年度收益与股票图表一致，按卖出日期（股息按到账日期）归属年度；记录按该日期从新到旧排列，同日按交易顺序排列。每条记录的累计收益为截至该笔交易的收益。系统会自动新增、更新或删除对应记录，数据没有变化时不会重复写入。";
const CLOUD_GROWTH_TOPIC_ID = "2026-08-21-01";

function stkIncomePayee(accountName) {
  const s = String(accountName || "").trim();
  if (/^8/.test(s)) return "Nathan Zhu";
  if (/^15/.test(s) && /教|教育/.test(s)) return "Cloud Zhu";
  return "";
}

function stkSortTrades(records) {
  return records.map((r, i) => ({ r, i })).sort((a, b) => {
    const byDate = String(a.r.date || "").localeCompare(String(b.r.date || ""));
    if (byDate) return byDate;
    const ao = Number(a.r.tradeOrder), bo = Number(b.r.tradeOrder);
    if (isFinite(ao) && isFinite(bo) && ao !== bo) return ao - bo;
    return a.i - b.i;
  }).map((x) => x.r);
}

function stkDeriveClosedCycles(records) {
  const groups = new Map();
  for (const r of records) {
    const key = (r.code || "") + "\u0000" + (r.account || "");
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  const cycles = [];
  const unmatchedDividends = [];
  for (const [key, unsorted] of groups) {
    const trades = stkSortTrades(unsorted);
    const split = key.indexOf("\u0000");
    const code = key.slice(0, split), accountName = key.slice(split + 1);
    const completed = [];
    let net = 0, sum = 0, startDate = "", txIds = [], hasV2Sale = false;
    let buyShares = 0, buyAmount = 0, buyCost = 0;
    for (const r of trades) {
      const sh = Number(r.shares) || 0;
      const total = stkRecordTotal(r);
      hasV2Sale = hasV2Sale || (sh > 0 && Number(r.realizationVersion) >= 2);
      if (sh === 0) {
        if (Number(r.realizationVersion) >= 2) continue;
        if (Math.abs(net) >= 0.5) {
          sum += total; txIds.push(r.id);
        } else if (completed.length) {
          const last = completed[completed.length - 1];
          last.pnl = round2(last.pnl + total);
          last.transactionIds.push(r.id);
          if (!last.eligible) unmatchedDividends.push(r);
          if (String(r.modified || r.createdAt || "") > String(last.modified || "")) {
            last.modified = r.modified || r.createdAt || last.modified;
          }
        } else {
          unmatchedDividends.push(r);
        }
        continue;
      }
      if (!startDate) startDate = String(r.date || "");
      net += sh;
      sum += total;
      txIds.push(r.id);
      if (sh < 0) {
        buyShares += -sh;
        buyAmount += Math.abs(Number(r.amount) || 0);
        buyCost += -total;
      }
      if (Math.abs(net) < 0.5) {
        const cycle = {
          code, account: accountName, startDate,
          endDate: String(r.date || ""), closingTransactionId: r.id,
          realizationOrder: Number(r.tradeOrder) || 0,
          transactionIds: txIds.slice(), pnl: round2(sum),
          buyShares, buyAmount: round2(buyAmount), buyCost: round2(buyCost),
          averageBuyPrice: buyShares ? round2(buyAmount / buyShares) : 0,
          eligible: r.incomeSyncEligible === true,
          modified: r.modified || r.createdAt || "",
        };
        completed.push(cycle); if (!hasV2Sale) cycles.push(cycle);
        net = 0; sum = 0; startDate = ""; txIds = [];
        hasV2Sale = false;
        buyShares = 0; buyAmount = 0; buyCost = 0;
      }
    }
  }
  return { cycles, unmatchedDividends };
}

function stkDeriveRealizedEvents(records) {
  return StockRealization.derive(records);
}

function stkRealizedForRecord(records, rec) {
  if (!rec || !rec.id) return null;
  const shares = Number(rec.shares) || 0;
  if (shares < 0) return null;
  const event = stkDeriveRealizedEvents(records || [])
    .find((row) => row.transactionId === rec.id);
  if (event) {
    return {
      kind: event.kind, pnl: event.pnl,
      proceeds: event.proceeds, costBasis: event.costBasis,
    };
  }
  const cycle = stkDeriveClosedCycles(records || []).cycles
    .find((row) => row.closingTransactionId === rec.id);
  if (cycle) return { kind: "legacy", pnl: cycle.pnl };
  return null;
}

function stkRealizedRows(records) {
  return stkDeriveClosedCycles(records).cycles.map((cycle) =>
    Object.assign({ kind: "legacy", date: cycle.endDate }, cycle))
    .concat(stkDeriveRealizedEvents(records))
    .sort((a, b) => stkRealizedSortKey(a).localeCompare(stkRealizedSortKey(b)));
}

function stkRecordTotal(record) {
  return Number(record && record.shares) === 0
    ? StockRealization.cashEventTotal(record)
    : (Number(record && record.total) || 0);
}

function stkForumAccountLabel(accountName) {
  return /^15/.test(String(accountName || "")) && /教|教育/.test(String(accountName || ""))
    ? "教育账户" : "主账户";
}

function stkForumMoney(value) {
  return groupBy4(Math.round(Number(value) || 0)) + "元";
}

function stkForumCompactMoney(value) {
  const n = Number(value) || 0;
  return Math.abs(n) >= 10000 ? (n / 10000).toFixed(2) + "w元" : stkForumMoney(n);
}

function stkForumDate(value) {
  return String(value || "").replace(/-/g, "/");
}

function stkRealizedSortKey(row) {
  const date = String(row.date || row.endDate || "");
  const order = String(Math.max(0, Number(row.realizationOrder) || 0)).padStart(16, "0");
  return date + "\u0000" + order + "\u0000" + String(row.transactionId || row.closingTransactionId || "");
}

function stkRealizedYear(row) {
  return String(row.date || row.endDate || "").slice(0, 4);
}

function stkRealizedTotals(target, allRows) {
  const completed = allRows.filter((row) => stkRealizedSortKey(row) <= stkRealizedSortKey(target));
  const year = stkRealizedYear(target);
  const yearRows = completed.filter((row) => stkRealizedYear(row) === year);
  const sumFor = (rows, educational) => round2(rows.filter((row) =>
    stkForumAccountLabel(row.account) === (educational ? "教育账户" : "主账户"))
    .reduce((sum, row) => sum + Number(row.pnl || 0), 0));
  return {
    year, yearEdu: sumFor(yearRows, true), yearMain: sumFor(yearRows, false),
    totalEdu: sumFor(completed, true), totalMain: sumFor(completed, false),
  };
}

function stkForumPostContent(cycle, allRows) {
  const totals = stkRealizedTotals(cycle, allRows);
  const { year, yearEdu, yearMain, totalEdu, totalMain } = totals;
  const codeName = String(cycle.code || "").replace(/^H?\d+/, "") || cycle.code;
  const accountLabel = stkForumAccountLabel(cycle.account);
  return `本轮投资${codeName}（${accountLabel}），收益${stkForumMoney(cycle.pnl)}，` +
    `成本${stkForumCompactMoney(cycle.buyCost)}；${stkForumDate(cycle.startDate)}买入，` +
    `${stkForumDate(cycle.endDate)}全部卖出；平均买入价格${Number(cycle.averageBuyPrice || 0).toFixed(2)}元。\n\n` +
    `${stkForumDate(cycle.endDate)}，${year}年度收益 ${stkForumMoney(yearEdu + yearMain)}` +
    `（教育账户${stkForumCompactMoney(yearEdu)}，主账户${stkForumCompactMoney(yearMain)}）；` +
    `截至该日，总收益 ${stkForumCompactMoney(totalEdu + totalMain)}` +
    `（教育账户${stkForumCompactMoney(totalEdu)}，主账户${stkForumCompactMoney(totalMain)}）。`;
}

function stkFindOversell(records, onlyCode, onlyAccount) {
  const groups = new Map();
  for (const r of records) {
    const key = (r.code || "") + "\u0000" + (r.account || "");
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  for (const [key, rows] of groups) {
    const [groupCode, groupAccount] = key.split("\u0000");
    if (onlyCode && (groupCode !== onlyCode || groupAccount !== onlyAccount)) continue;
    let net = 0;
    for (const r of stkSortTrades(rows)) {
      const sh = Number(r.shares) || 0;
      if (sh === 0) continue;
      if (sh > 0 && net + sh > 0.5) {
        return { code: groupCode, account: groupAccount, date: r.date,
          available: Math.max(0, -net), selling: sh };
      }
      net += sh;
      if (Math.abs(net) < 0.5) net = 0;
    }
  }
  return null;
}

function stkIsGeneratedIncome(r) {
  return !!(r && r.generated === true && r.source &&
    r.source.module === "stock" &&
    (r.source.type === STK_INCOME_SOURCE_TYPE || r.source.type === STK_REALIZED_SOURCE_TYPE));
}

function stkBuildGeneratedIncome(cycle) {
  const payee = stkIncomePayee(cycle.account);
  if (!payee || !cycle.eligible) return null;
  const pnl = round2(cycle.pnl);
  return {
    id: STK_INCOME_ID_PREFIX + cycle.closingTransactionId,
    title: "股票投资收入", payee,
    date: cycle.endDate,
    baseSalary: 0, overtime: 0, bonus: 0, otherIncome: pnl,
    grossTotal: pnl, socialSecurity: 0, housingFund: 0,
    incomeTax: 0, netAmount: pnl,
    note: `${cycle.code} / ${cycle.account}；周期 ${cycle.startDate} 至 ${cycle.endDate}`,
    createdBy: "股票模块自动同步", modified: cycle.modified,
    generated: true,
    source: {
      module: "stock", type: STK_INCOME_SOURCE_TYPE, version: 1,
      sourceKey: cycle.code + "\u0000" + cycle.account,
      closingTransactionId: cycle.closingTransactionId,
      transactionIds: cycle.transactionIds.slice(),
    },
  };
}
function stkBuildRealizedIncome(event) {
  const payee = stkIncomePayee(event.account);
  if (!payee || !event.eligible) return null;
  const pnl = round2(event.pnl);
  const kind = event.kind === "dividend" ? "股息" : `卖出 ${fmtInt(event.shares)} 股`;
  return {
    id: STK_REALIZED_ID_PREFIX + event.transactionId,
    title: "股票投资收入", payee, date: event.date,
    baseSalary: 0, overtime: 0, bonus: 0, otherIncome: pnl,
    grossTotal: pnl, socialSecurity: 0, housingFund: 0,
    incomeTax: 0, netAmount: pnl,
    note: `${event.code} / ${event.account}；${kind}已实现收益`,
    createdBy: "股票模块自动同步", modified: event.modified,
    generated: true,
    source: {
      module: "stock", type: STK_REALIZED_SOURCE_TYPE, version: 2,
      sourceKey: event.code + "\u0000" + event.account,
      transactionId: event.transactionId, kind: event.kind,
    },
  };
}
function stkMergeMeta(target, src) {
  src = stkNormMeta(src);
  const uni = (t, s) => { for (const x of s) if (!t.includes(x)) t.push(x); };
  uni(target.codes.custom, src.codes.custom);
  uni(target.codes.hidden, src.codes.hidden);
  uni(target.codes.deleted, src.codes.deleted);
  uni(target.accounts.custom, src.accounts.custom);
  uni(target.accounts.hidden, src.accounts.hidden);
  uni(target.accounts.deleted, src.accounts.deleted);
  // Fees: keep local (they represent the current, just-edited rates).
  if (!target.fees) target.fees = stkNormFees(src.fees);
}
function stkVisCodes() {
  const all = STOCK_BASE_CODES.concat(stkMeta.codes.custom.filter((x) => !STOCK_BASE_CODES.includes(x)));
  return all.filter((x) => !stkMeta.codes.hidden.includes(x) && !stkMeta.codes.deleted.includes(x));
}
function stkVisAccounts() {
  const all = STOCK_BASE_ACCOUNTS.concat(stkMeta.accounts.custom.filter((x) => !STOCK_BASE_ACCOUNTS.includes(x)));
  return all.filter((x) => !stkMeta.accounts.hidden.includes(x) && !stkMeta.accounts.deleted.includes(x));
}

/* ------------------------ Stock derived formulas ------------------------- *
 * H-share detection: code[0] === "H". All fee formulas match the migration
 * script (tools/migrate_stock.py) and were verified against the source CSV.
 * Intermediate values are kept unrounded; 总金额 sums the unrounded parts.  */
function stkComputeDerived(code, price, shares, fx) {
  const isH = !!code && code[0] === "H";
  const isFund = !isH && stkIsFundCode(code);
  const rate = isH ? (fx || 1) : 1;
  const amt = isH ? price * shares * rate : price * shares;

  const fees = (stkMeta && stkMeta.fees) ? stkMeta.fees : STK_FEE_DEFAULTS;
  const fee = isH ? fees.h : fees.a;

  // Commission: magnitude = max(最低佣金, |金额|×费率), always a cost (negative).
  const comm = -Math.max(fee.commMin, Math.abs(amt) * fee.comm);

  // Funds (51xxxx / 15xxxx ETFs) only pay commission: no stamp tax, no transfer fee.
  let stamp;
  if (isFund) stamp = 0;
  else if (isH) stamp = shares <= 0 ? amt * fee.stamp : -amt * fee.stamp;
  else stamp = shares <= 0 ? 0 : -amt * fee.stamp;

  let transfer;
  if (isFund || isH) transfer = 0;
  else transfer = shares <= 0 ? amt * fee.transfer : -amt * fee.transfer;

  const total = amt + comm + stamp + transfer;
  return {
    amount: round2(amt),
    commission: round2(comm),
    stampTax: round2(stamp),
    transferFee: round2(transfer),
    total: round2(total),
  };
}

/* ------------------------- Stock Graph I/O ------------------------------- */
async function stkResolveFolder(token) {
  if (stkDriveBase) return;
  const sid = encodeShareUrl(STOCK_FOLDER_SHARE_URL);
  const res = await fetch(
    `${GRAPH}/shares/${sid}/driveItem?$select=id,parentReference`,
    { headers: { Authorization: "Bearer " + token } }
  );
  if (!res.ok) throw new Error("无法访问股票文件夹：" + res.status + " " + (await res.text()));
  const item = await res.json();
  const driveId = item.parentReference && item.parentReference.driveId;
  stkDriveBase = `${GRAPH}/drives/${driveId}/items/${item.id}`;
}
function stkFileUrls(name) {
  return {
    content: `${stkDriveBase}:/${name}:/content`,
    meta: `${stkDriveBase}:/${name}?$select=id,eTag`,
  };
}
async function stkReadETag(token, name) {
  const { meta } = stkFileUrls(name);
  const res = await fetch(meta, { headers: { Authorization: "Bearer " + token } });
  if (!res.ok) return null;
  const item = await res.json();
  return item.eTag || null;
}
async function stkReadJson(token, name) {
  const { content } = stkFileUrls(name);
  const res = await fetch(content, { headers: { Authorization: "Bearer " + token } });
  if (res.status === 404) return { data: null, etag: null, exists: false };
  if (!res.ok) throw new Error("载入失败(" + name + ")：" + res.status);
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  const etag = res.headers.get("ETag") || (await stkReadETag(token, name));
  return { data, etag, exists: true };
}
async function stkWriteJson(token, name, getData, etag, applyOnConflict) {
  const { content } = stkFileUrls(name);
  for (let attempt = 0; attempt < 4; attempt++) {
    const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
    if (etag) headers["If-Match"] = etag;
    const data = getData();
    const body = "\uFEFF" + JSON.stringify(data);
    const res = await fetch(content, { method: "PUT", headers, body });
    if (res.ok) {
      const item = await res.json();
      const newEtag = item.eTag || (await stkReadETag(token, name));
      if (name === STOCK_RECORDS_FILE) {
        const records = (data && data.records) || [];
        idbSet(STOCK_RECORDS_FILE, newEtag, records);
        sbtHoldingsVersion++;
        sbtHeldCodes = StockRanking.heldCodes(records);
        sbtHoldingsLoaded = true;
        sbtHoldingsMustFetch = false;
      }
      return newEtag;
    }
    if (res.status === 412 && applyOnConflict) {
      setStatus("有人同时更新了股票数据，正在合并…", "warn");
      const fresh = await stkReadJson(token, name);
      applyOnConflict(fresh.data);
      etag = fresh.etag;
      stkRender();
      continue;
    }
    throw new Error("保存失败(" + name + ")：" + res.status + " " + (await res.text()));
  }
  throw new Error("保存冲突，重试多次仍失败(" + name + ")。");
}

/* ---------------------------- Stock load --------------------------------- */
async function stkReadLatestRecords(token) {
  await stkResolveFolder(token);
  const liveEtag = await stkReadETag(token, STOCK_RECORDS_FILE);
  const cached = liveEtag ? await idbGet(STOCK_RECORDS_FILE) : null;
  if (cached && cached.etag === liveEtag && Array.isArray(cached.records)) {
    stockRecords = cached.records;
    stkEtag = liveEtag;
  } else {
    const r = await stkReadJson(token, STOCK_RECORDS_FILE);
    stockRecords = (r.data && Array.isArray(r.data.records)) ? r.data.records : [];
    stkEtag = r.etag;
    if (r.exists && r.etag) idbSet(STOCK_RECORDS_FILE, r.etag, stockRecords);
  }
  incChartStockReady = true;
  // Refresh the income list too: its stock rows are derived from stockRecords.
  if (incomeLoaded) {
    if (incTab === "chart") incRender();
    else incRenderTable();
  }
  if (stockLoaded && stkTab === "chart") stkRenderChart();
  if (stockLoaded && stkTab === "holdings") stkRenderHoldings();
  if (stockLoaded && stkTab === "settings") stkRenderSubAccounts();
}

async function stkLoad() {
  if (stockLoaded) return;
  setStatus("正在载入股票数据…");
  const token = await getToken();
  await stkResolveFolder(token);
  const m = await stkReadJson(token, STOCK_META_FILE);
  stkMeta = stkNormMeta(m.data);
  stkEtagMeta = m.etag;
  await stkReadLatestRecords(token);
  stockLoaded = true;
  try { await stkLoadSubAccounts(); }
  catch (e) { setStatus("股票已载入，虚拟子账户载入失败：" + (e.message || e), "warn", 6000); }
  stkInitForm();
  stkFillFilters();
  stkRender();
  stkRenderHidden();
  setStatus("已载入 " + stockRecords.length + " 条交易记录。", "ok", 2000);
  try {
    const sync = await stkReconcileIncome();
    if (sync.unmappedCycles) {
      setStatus("股票已载入；存在未配置家庭成员的账户，已实现收益同步待处理。", "warn", 7000);
    } else if (sync.unmatchedDividends) {
      setStatus("股票已载入；有红利未匹配到上线后的自动清仓周期。", "warn", 7000);
    }
  } catch (e) {
    setStatus("股票已载入，家庭收入同步待重试：" + (e.message || e), "warn", 7000);
  }
  try {
    await stkReconcileForum();
  } catch (e) {
    setStatus("股票已载入，投资收益贴吧同步待重试：" + (e.message || e), "warn", 7000);
  }
}

async function stkNotifyTrade(rec, action, sync, syncError, realized) {
  try {
    const token = await getToken();
    const res = await fetch(CHAT_API_URL + "/notify-stock-trade", {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({
        action,
        trade: {
          code: rec.code, account: rec.account, date: rec.date, shares: rec.shares,
          price: rec.price, fx: rec.fx, amount: rec.amount, commission: rec.commission,
          stampTax: rec.stampTax, transferFee: rec.transferFee, total: rec.total,
        },
        realized: realized || null,
        income: sync || null,
        syncError: syncError || "",
        operator: (account && (account.name || account.username)) || "",
      }),
    });
    if (!res.ok) {
      let detail = "";
      try { detail = (await res.json()).error || ""; } catch { detail = ""; }
      throw new Error(detail || ("HTTP " + res.status));
    }
  } catch (e) {
    console.warn("stock trade notify:", e);
  }
}


async function stkSaveMeta() {
  const token = await getToken();
  stkEtagMeta = await stkWriteJson(
    token, STOCK_META_FILE, () => stkMeta, stkEtagMeta,
    (fresh) => { stkMergeMeta(stkMeta, fresh); }
  );
}

function stkApplyOp(list, op) {
  const out = list.slice();
  const idx = (id) => out.findIndex((r) => r.id === id);
  if (op.type === "delete") {
    const i = idx(op.id); if (i >= 0) out.splice(i, 1);
    return out;
  }
  const i = idx(op.rec.id);
  if (i >= 0) out[i] = op.rec; else out.push(op.rec);
  return out;
}

async function stkPersist(op) {
  setStatus("正在保存交易…");
  const token = await getToken();
  stkEtag = await stkWriteJson(
    token, STOCK_RECORDS_FILE, () => ({ records: stockRecords }), stkEtag,
    (fresh) => {
      const list = (fresh && Array.isArray(fresh.records)) ? fresh.records : [];
      const merged = stkApplyOp(list, op);
      const oversell = stkFindOversell(merged);
      if (oversell) {
        throw new Error(`合并最新交易后会超卖：${oversell.code} / ${oversell.account}`);
      }
      stockRecords = merged;
    }
  );
  setStatus("已保存。", "ok", 3000);
  // Best-effort: refresh the Excel-friendly CSV mirror. Never let an export
  // failure surface as a save failure — the JSON above is the source of truth.
  try {
    await stkWriteExport(token);
  } catch (e) {
    setStatus("交易已保存，但 Excel(CSV) 同步失败：" + (e.message || e), "warn", 6000);
  }
}

async function stkReconcileIncome() {
  const token = await getToken();
  await incResolveFolder(token);
  const derived = stkDeriveClosedCycles(stockRecords);
  const desired = derived.cycles
    .map(stkBuildGeneratedIncome).concat(stkDeriveRealizedEvents(stockRecords)
      .map(stkBuildRealizedIncome)).filter(Boolean);
  const unmappedCycles = derived.cycles.concat(stkDeriveRealizedEvents(stockRecords))
    .filter((row) => row.eligible && !stkIncomePayee(row.account)).length;
  const unmatchedDividends = derived.unmatchedDividends.length;
  let current = await incReadJson(token, INCOME_RECORDS_FILE);
  for (let attempt = 0; attempt < 4; attempt++) {
    const all = (current.data && Array.isArray(current.data.records))
      ? current.data.records : [];
    const manual = all.filter((r) => !stkIsGeneratedIncome(r));
    const existingGenerated = all.filter(stkIsGeneratedIncome)
      .slice().sort((a, b) => String(a.id).localeCompare(String(b.id)));
    const desiredSorted = desired.slice()
      .sort((a, b) => String(a.id).localeCompare(String(b.id)));
    if (JSON.stringify(existingGenerated) === JSON.stringify(desiredSorted)) {
      return {
        generatedCount: desired.length,
        unmappedCycles,
        unmatchedDividends,
      };
    }
    const merged = manual.concat(desired);
    const { content } = incFileUrls(INCOME_RECORDS_FILE);
    const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json; charset=utf-8" };
    if (current.etag) headers["If-Match"] = current.etag;
    const res = await fetch(content, {
      method: "PUT", headers, body: "\uFEFF" + JSON.stringify({ records: merged }),
    });
    if (res.ok) {
      const item = await res.json();
      const newEtag = item.eTag || (await incReadETag(token, INCOME_RECORDS_FILE));
      await idbSet(INCOME_RECORDS_FILE, newEtag, merged);
      if (incomeLoaded) {
        incomeRecords = merged;
        incEtag = newEtag;
        incRender();
      }
      // Keep the Excel-friendly income CSV in sync with stock-derived rows.
      await incWriteExportSafe();
      return {
        generatedCount: desired.length,
        unmappedCycles,
        unmatchedDividends,
      };
    }
    if (res.status === 412) {
      current = await incReadJson(token, INCOME_RECORDS_FILE);
      continue;
    }
    throw new Error("家庭收入同步失败：" + res.status + " " + (await res.text()));
  }
  throw new Error("家庭收入同步冲突，重试多次仍失败。");
}

function stkForumPostCreated(cycle) {
  const d = String(cycle.endDate || "");
  return /^\d{4}-\d{2}-\d{2}$/.test(d)
    ? new Date(d + "T00:00:00+08:00").toISOString()
    : (cycle.modified || new Date().toISOString());
}

function stkRealizedForumPostContent(event, allRows) {
  const { year, yearEdu, yearMain, totalEdu, totalMain } = stkRealizedTotals(event, allRows);
  const codeName = String(event.code || "").replace(/^H?\d+/, "") || event.code;
  const accountLabel = stkForumAccountLabel(event.account);
  const detail = event.kind === "dividend"
    ? `收到股息${stkForumMoney(event.proceeds)}`
    : `卖出${fmtInt(event.shares)}股，净到账${stkForumMoney(event.proceeds)}，` +
      `平均成本${Number(event.averageCost || 0).toFixed(2)}元，成本${stkForumMoney(event.costBasis)}，` +
      `剩余持仓${fmtInt(event.remainingShares)}股`;
  return `${stkForumDate(event.date)}，${codeName}（${accountLabel}）${detail}；` +
    `本笔收益${stkForumMoney(event.pnl)}。\n\n` +
    `${year}年度已实现收益 ${stkForumMoney(yearEdu + yearMain)}` +
    `（教育账户${stkForumCompactMoney(yearEdu)}，主账户${stkForumCompactMoney(yearMain)}）；` +
    `截至该日，总收益 ${stkForumCompactMoney(totalEdu + totalMain)}` +
    `（教育账户${stkForumCompactMoney(totalEdu)}，主账户${stkForumCompactMoney(totalMain)}）。`;
}

async function stkReconcileForum() {
  const token = await getToken();
  await forumResolveFolder(token);
  const allRealized = stkRealizedRows(stockRecords);
  const cycles = allRealized.filter((row) => row.kind === "legacy");
  const events = allRealized.filter((row) => row.kind !== "legacy");
  const desired = [{
    id: STK_FORUM_INTRO_POST_ID,
    author: "股票模块自动同步",
    content: STK_FORUM_INTRO_CONTENT,
    created: "2000-01-01T00:00:00.000Z",
    generated: true, protected: true,
    source: { module: "stock", type: "topic-intro", version: 1 },
  }].concat(cycles.map((cycle) => ({
    id: STK_FORUM_POST_PREFIX + cycle.closingTransactionId,
    author: "股票模块自动同步",
    content: stkForumPostContent(Object.assign({ kind: "legacy", date: cycle.endDate }, cycle), allRealized),
    created: stkForumPostCreated(cycle),
    generated: true,
    source: {
      module: "stock", type: STK_INCOME_SOURCE_TYPE, version: 1,
      date: cycle.endDate, realizationOrder: cycle.realizationOrder,
      closingTransactionId: cycle.closingTransactionId,
      transactionIds: cycle.transactionIds.slice(),
    },
  }))).concat(events.map((event) => ({
    id: STK_REALIZED_FORUM_POST_PREFIX + event.transactionId,
    author: "股票模块自动同步",
    content: stkRealizedForumPostContent(event, allRealized),
    created: stkForumPostCreated({ endDate: event.date, modified: event.modified }),
    generated: true,
    source: {
      module: "stock", type: STK_REALIZED_SOURCE_TYPE, version: 2,
      date: event.date, realizationOrder: event.realizationOrder,
      transactionId: event.transactionId, kind: event.kind,
    },
  })));

  const topicId = STK_FORUM_TOPIC_ID;
  let topic = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    const idx = await forumReadIndex(token);
    topic = idx.topics.find((t) => t.id === topicId) || null;
    const created = topic ? topic.created : new Date().toISOString();
    const topicData = await forumReadTopic(token, topicId);
    const manual = topicData.posts.filter((p) => !(p.generated === true && p.source && p.source.module === "stock"));
    const existingGenerated = topicData.posts.filter((p) => p.generated === true && p.source && p.source.module === "stock")
      .slice().sort((a, b) => String(a.id).localeCompare(String(b.id)));
    const desiredSorted = desired.slice().sort((a, b) => String(a.id).localeCompare(String(b.id)));
    const posts = manual.concat(desired).sort((a, b) => String(a.created || "").localeCompare(String(b.created || "")));
    const lastUpdated = posts.reduce((max, p) => String(p.created || "") > max ? String(p.created || "") : max, created);
    const nextTopic = {
      id: topicId, title: STK_FORUM_TOPIC_TITLE,
      author: (topic && topic.author) || "股票模块自动同步",
      created, postCount: posts.length, lastUpdated,
      generated: true, pinned: true, protected: true,
    };
    if (topic && JSON.stringify(existingGenerated) === JSON.stringify(desiredSorted) &&
        ["id", "title", "author", "created", "postCount", "lastUpdated", "generated", "pinned", "protected"]
          .every((key) => topic[key] === nextTopic[key])) {
      return { postCount: desired.length, topicId };
    }
    const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
    if (topicData.etag) headers["If-Match"] = topicData.etag;
    const writeTopic = await fetch(forumContentUrl("forum/" + topicId + ".json"), {
      method: "PUT", headers, body: "\uFEFF" + JSON.stringify({ topic: nextTopic, posts }),
    });
    if (writeTopic.status === 412) continue;
    if (!writeTopic.ok) throw new Error("同步股票收益主题失败：" + writeTopic.status + " " + (await writeTopic.text()));
    const writeTopicItem = await writeTopic.json();

    const freshIdx = await forumReadIndex(token);
    const topics = freshIdx.topics.filter((t) => t.id !== topicId);
    topics.push(nextTopic);
    topics.sort(forumCmp);
    const idxHeaders = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
    if (freshIdx.etag) idxHeaders["If-Match"] = freshIdx.etag;
    const writeIndex = await fetch(forumContentUrl(FORUM_INDEX_FILE), {
      method: "PUT", headers: idxHeaders, body: "\uFEFF" + JSON.stringify({ topics }),
    });
    if (writeIndex.status === 412) continue;
    if (!writeIndex.ok) throw new Error("同步股票收益索引失败：" + writeIndex.status + " " + (await writeIndex.text()));

    if (forumLoaded) {
      forumTopics = topics;
      forumIndexEtag = (await writeIndex.json()).eTag || null;
      forumRenderList();
      if (forumCurTopicId === topicId && !els.forumTopicView.classList.contains("hidden")) {
        forumCurPosts = posts;
        forumCurEtag = writeTopicItem.eTag || null;
        await forumRenderPosts(token);
      }
    }
    return { postCount: desired.length, topicId };
  }
  throw new Error("同步股票收益主题冲突，重试多次仍失败。");
}

/* ---------------------------- Stock form --------------------------------- */
function stkFillSelect(sel, options, placeholder, keep) {
  const opts = options.slice();
  if (keep && !opts.includes(keep)) opts.push(keep);
  sel.innerHTML = "";
  const ph = document.createElement("option");
  ph.value = ""; ph.textContent = placeholder; ph.disabled = true; ph.selected = true;
  sel.appendChild(ph);
  for (const o of opts) {
    const op = document.createElement("option");
    op.value = o; op.textContent = o; sel.appendChild(op);
  }
}
function stkRebuildSelects(keepCode, keepAccount, keepSubAccount) {
  stkFillSelect(els.stkCode, stkVisCodes(), "请选择股票代码", keepCode);
  if (keepCode) els.stkCode.value = keepCode;
  stkFillSelect(els.stkAccount, stkVisAccounts(), "请选择交易账户", keepAccount);
  if (keepAccount) els.stkAccount.value = keepAccount;
  if (typeof stkSubRebuildSelect === "function") stkSubRebuildSelect(keepSubAccount);
}
function stkNum(el) { const v = parseFloat(el.value); return isNaN(v) ? 0 : v; }

// Toggle the 汇率 field visibility based on whether the selected code is H-share.
function stkUpdateFxVisibility() {
  const code = els.stkCode.value || "";
  const isH = code[0] === "H";
  if (els.stkFxField) els.stkFxField.style.display = isH ? "" : "none";
}

// Dividend/bonus mode: shares field is non-empty AND exactly 0. Such a record
// represents a cash event (股息/红利/现金调整) with manually-entered amounts.
function stkIsDividend() {
  const raw = els.stkShares.value.trim();
  return raw !== "" && stkNum(els.stkShares) === 0;
}

// Toggle cash-event inputs between read-only and editable. Total is always
// calculated from amount minus absolute fees.
// (manual, dividend mode), and update the section title/note accordingly.
const STK_DERIVED_FIELDS = ["stkAmount", "stkCommission", "stkStamp", "stkTransfer"];
function stkSetDerivedEditable(editable) {
  for (const k of STK_DERIVED_FIELDS) {
    const el = els[k];
    el.readOnly = !editable;
    if (editable) el.removeAttribute("tabindex"); else el.setAttribute("tabindex", "-1");
    el.classList.toggle("editable", editable);
  }
  els.stkTotal.readOnly = true;
  els.stkTotal.setAttribute("tabindex", "-1");
  els.stkTotal.classList.remove("editable");
  if (editable) {
    els.stkDerivedTitle.textContent = "手动填写（股息/红利）";
    els.stkDerivedNote.textContent = "填写成交金额和费用，总金额（实际到账）自动计算。";
  } else {
    els.stkDerivedTitle.textContent = "自动计算（只读）";
    els.stkDerivedNote.textContent = "成交金额/佣金/印花税/过户费/总金额 按交易规则自动算出（基金仅收佣金），无需填写。";
  }
}

// Live-preview the derived (read-only) fields from the current inputs.
function stkRecalc() {
  if (stkIsDividend()) {
    stkSetDerivedEditable(true);
    els.stkTotal.value = StockRealization.cashEventTotal({
      amount: stkNum(els.stkAmount), commission: stkNum(els.stkCommission),
      stampTax: stkNum(els.stkStamp), transferFee: stkNum(els.stkTransfer), total: 0,
    });
    return;
  }
  stkSetDerivedEditable(false);
  const code = els.stkCode.value || "";
  const price = stkNum(els.stkPrice);
  const shares = stkNum(els.stkShares);
  const fx = stkNum(els.stkFx);
  if (!code || !price || !shares) {
    els.stkAmount.value = ""; els.stkCommission.value = "";
    els.stkStamp.value = ""; els.stkTransfer.value = ""; els.stkTotal.value = "";
    return;
  }
  const d = stkComputeDerived(code, price, shares, fx);
  els.stkAmount.value = d.amount;
  els.stkCommission.value = d.commission;
  els.stkStamp.value = d.stampTax;
  els.stkTransfer.value = d.transferFee;
  els.stkTotal.value = d.total;
}

function stkInitForm() {
  stkRebuildSelects();
  stkResetForm();
}
function stkResetForm() {
  els.stkForm.reset();
  els.stkEditId.value = "";
  els.stkShares.value = "-1";   // default: buy 1 share (买入为负)
  els.stkDate.value = todayStr();
  stkRebuildSelects();
  stkUpdateFxVisibility();
  stkRecalc();
  els.stkFormTitle.textContent = "添加交易";
  els.stkAddBtn.textContent = "添加并保存";
  hide(els.stkCancelBtn);
}

async function stkOnSubmit(e) {
  e.preventDefault();
  if (!stockLoaded) { setStatus("数据尚未载入完成，请稍候再保存。", "warn"); return; }
  const isEdit = !!els.stkEditId.value;
  const code = els.stkCode.value;
  const price = stkNum(els.stkPrice);
  const sharesRaw = els.stkShares.value.trim();
  const shares = stkNum(els.stkShares);
  const isDividend = sharesRaw !== "" && shares === 0;
  const isH = !!code && code[0] === "H";
  const fx = isH ? stkNum(els.stkFx) : 0;
  if (!code) { setStatus("请选择股票代码。", "warn"); return; }
  if (!els.stkAccount.value) { setStatus("请选择交易账户。", "warn"); return; }
  if (sharesRaw === "") { setStatus("请填写交易股数（买入负、卖出正；股息填 0）。", "warn"); return; }
  if (!isDividend && !price) { setStatus("请填写交易价格。", "warn"); return; }
  if (isH && !isDividend && !fx) { setStatus("H 股请填写汇率。", "warn"); return; }
  if (!els.stkDate.value) { setStatus("请选择交易时间。", "warn"); return; }

  // Dividend mode: take the manually-entered amounts as-is; otherwise compute.
  const d = isDividend
    ? {
        amount: round2(stkNum(els.stkAmount)),
        commission: round2(stkNum(els.stkCommission)),
        stampTax: round2(stkNum(els.stkStamp)),
        transferFee: round2(stkNum(els.stkTransfer)),
        total: StockRealization.cashEventTotal({
          amount: stkNum(els.stkAmount), commission: stkNum(els.stkCommission),
          stampTax: stkNum(els.stkStamp), transferFee: stkNum(els.stkTransfer), total: 0,
        }),
      }
    : stkComputeDerived(code, price, shares, fx);
  const oldRec = isEdit ? stockRecords.find((r) => r.id === els.stkEditId.value) : null;
  const nowIso = new Date().toISOString();
  const rec = {
    id: els.stkEditId.value || uuid(),
    code: code,
    account: els.stkAccount.value,
    subAccountId: (els.stkSubAccount && els.stkSubAccount.value) || "",
    price: price,
    shares: shares,
    fx: isH ? fx : 0,
    date: els.stkDate.value,
    amount: d.amount,
    commission: d.commission,
    stampTax: d.stampTax,
    transferFee: d.transferFee,
    total: d.total,
    createdBy: (account && (account.name || account.username)) || "",
    createdAt: (oldRec && oldRec.createdAt) || nowIso,
    tradeOrder: oldRec ? oldRec.tradeOrder : Date.now(),
    incomeSyncEligible: oldRec ? oldRec.incomeSyncEligible === true : true,
    realizationVersion: oldRec ? oldRec.realizationVersion : 2,
    modified: nowIso,
  };

  const snap = stockRecords.slice();
  if (isEdit) {
    const i = stockRecords.findIndex((r) => r.id === rec.id);
    if (i >= 0) { rec.createdBy = stockRecords[i].createdBy || rec.createdBy; stockRecords[i] = rec; }
    else stockRecords.push(rec);
  } else {
    stockRecords.push(rec);
  }
  let oversell = stkFindOversell(stockRecords, code, els.stkAccount.value);
  if (!oversell && oldRec && (oldRec.code !== code || oldRec.account !== els.stkAccount.value)) {
    oversell = stkFindOversell(stockRecords, oldRec.code, oldRec.account);
  }
  if (oversell) {
    stockRecords = snap;
    setStatus(`卖出股数超过当前持仓，不能保存：${oversell.code} / ${oversell.account}，可卖 ${fmtInt(oversell.available)}，本次卖出 ${fmtInt(oversell.selling)}。`, "warn", 8000);
    return;
  }
  // Buying with a virtual sub-account must not exceed its available amount
  // (ledger balance minus holdings cost already occupied by tagged trades).
  const subShort = stkSubBuyShortfall(stockRecords, rec, isEdit);
  if (subShort) {
    stockRecords = snap;
    stkRender();
    setStatus(`虚拟子账户「${subShort.sub.name}」可用 ${fmtAmount(subShort.available)}（账面余额 ${fmtAmount(subShort.balance)} − 持仓成本 ${fmtAmount(subShort.cost)}），本次买入 ${fmtAmount(subShort.need)}，还差 ${fmtAmount(subShort.short)}；请先转入或调整余额。`, "warn", 9000);
    return;
  }
  // Warn when a stock/account group mixes sub-account tags with untagged trades:
  // tagged-only stats would then be incomplete (e.g. buys untagged, sell tagged).
  const checkGroups = [[code, els.stkAccount.value]];
  if (oldRec && (oldRec.code !== code || oldRec.account !== els.stkAccount.value)) {
    checkGroups.push([oldRec.code, oldRec.account]);
  }
  for (const [gCode, gAccount] of checkGroups) {
    const group = stockRecords.filter((r) => r && r.code === gCode && r.account === gAccount);
    const tags = new Set(group.map((r) => r.subAccountId || ""));
    if (tags.size <= 1) continue;
    const tagged = group.filter((r) => r.subAccountId).length;
    const ok = confirm(
      `同股票同账户「${gCode} / ${gAccount}」的 ${group.length} 笔交易中，` +
      `${tagged} 笔已标记子账户、${group.length - tagged} 笔未标记。\n` +
      "同一只股票的买入和卖出一致标记后，子账户的关联持仓成本和已实现盈亏才准确。\n仍要保存吗？");
    if (!ok) { stockRecords = snap; stkRender(); return; }
  }
  const isNewRealization = !isEdit && rec.realizationVersion === 2 && shares >= 0;
  els.stkAddBtn.disabled = true;
  stkFillFilters();
  stkRender();
  try {
    await stkPersist(isEdit ? { type: "edit", rec } : { type: "add", rec });
    clearAuthRedirectState();
    stkResetForm();
    let sync = null;
    let syncError = "";
    try {
      sync = await stkReconcileIncome();
      if (sync.unmappedCycles) {
        setStatus("股票已保存；存在未配置家庭成员的账户，已实现收益同步待处理。", "warn", 8000);
      } else if (sync.unmatchedDividends) {
        setStatus("股票已保存；红利未匹配到上线后的自动清仓周期，请手工调整家庭收入。", "warn", 8000);
      } else {
        setStatus(isNewRealization
          ? "已添加并保存；本笔已实现收益已自动添加到家庭收入。"
          : (isEdit ? "已保存修改；家庭收入已同步。" : "已添加并保存。"), "ok", 5000);
      }
    } catch (syncErr) {
      syncError = syncErr.message || String(syncErr);
      setStatus("股票已保存，家庭收入同步待重试：" + syncError, "warn", 8000);
    }
    const realized = stkRealizedForRecord(stockRecords, rec);
    stkNotifyTrade(rec, isEdit ? "edit" : "add", sync, syncError, realized);
    try {
      await stkReconcileForum();
    } catch (forumErr) {
      setStatus("股票已保存，投资收益贴吧同步待重试：" + (forumErr.message || forumErr), "warn", 8000);
    }
  } catch (err) {
    stockRecords = snap; stkRender();
    setStatus("保存出错：" + (err.message || err), "error");
  } finally {
    els.stkAddBtn.disabled = false;
  }
}

function stkStartEdit(id) {
  const r = stockRecords.find((x) => x.id === id);
  if (!r) return;
  els.stkEditId.value = r.id;
  stkRebuildSelects(r.code, r.account, r.subAccountId || "");
  els.stkPrice.value = r.price;
  els.stkShares.value = r.shares;
  els.stkFx.value = r.fx || "";
  els.stkDate.value = r.date;
  // Pre-fill derived fields from the record; stkRecalc recomputes for normal
  // trades (overwriting) but keeps these values for dividend (shares==0) rows.
  els.stkAmount.value = r.amount;
  els.stkCommission.value = r.commission;
  els.stkStamp.value = r.stampTax;
  els.stkTransfer.value = r.transferFee;
  els.stkTotal.value = stkRecordTotal(r);
  stkUpdateFxVisibility();
  stkRecalc();
  els.stkFormTitle.textContent = "编辑交易";
  els.stkAddBtn.textContent = "保存修改";
  show(els.stkCancelBtn);
  stkSwitchTab("add");
  window.scrollTo({ top: 0, behavior: "smooth" });
}

async function stkDelete(id) {
  if (!stockLoaded) { setStatus("数据尚未载入完成，请稍候再操作。", "warn"); return; }
  const r = stockRecords.find((x) => x.id === id);
  if (!r) return;
  if (!confirm(`确定删除这条交易记录吗？\n${r.date} ${r.code} ${r.account} ${fmtAmount(stkRecordTotal(r))}`)) return;
  const snap = stockRecords.slice();
  const realized = stkRealizedForRecord(snap, r);
  stockRecords = stockRecords.filter((x) => x.id !== id);
  const oversell = stkFindOversell(stockRecords, r.code, r.account);
  if (oversell) {
    stockRecords = snap;
    setStatus(`删除后会导致卖出股数超过持仓，不能删除：${oversell.code} / ${oversell.account}，可卖 ${fmtInt(oversell.available)}，已有卖出 ${fmtInt(oversell.selling)}。`, "warn", 8000);
    return;
  }
  stkRender();
  try {
    await stkPersist({ type: "delete", id });
    let sync = null;
    let syncError = "";
    try {
      sync = await stkReconcileIncome();
      setStatus("交易已删除，家庭收入已同步。", "ok", 4000);
    } catch (syncErr) {
      syncError = syncErr.message || String(syncErr);
      setStatus("交易已删除，家庭收入同步待重试：" + syncError, "warn", 8000);
    }
    stkNotifyTrade(r, "delete", sync, syncError, realized);
    try {
      await stkReconcileForum();
    } catch (forumErr) {
      setStatus("交易已删除，投资收益贴吧同步待重试：" + (forumErr.message || forumErr), "warn", 8000);
    }
  } catch (err) {
    stockRecords = snap; stkRender();
    setStatus("删除失败：" + (err.message || err), "error");
  }
}

/* ------------------------- Stock add/hide meta --------------------------- */
async function stkAddCodeFn() {
  const name = (prompt("新增股票代码（含名称，如 000001平安银行；H 股以 H 开头）：") || "").trim();
  if (!name) return;
  if (!stkMeta.codes.custom.includes(name) && !STOCK_BASE_CODES.includes(name))
    stkMeta.codes.custom.push(name);
  stkMeta.codes.hidden = stkMeta.codes.hidden.filter((x) => x !== name);
  stkMeta.codes.deleted = stkMeta.codes.deleted.filter((x) => x !== name);
  stkRebuildSelects(name, els.stkAccount.value);
  stkUpdateFxVisibility(); stkRecalc();
  try { setStatus("正在保存…"); await stkSaveMeta(); setStatus("已新增股票：" + name, "ok", 3000); }
  catch (e) { setStatus("保存失败：" + (e.message || e), "error"); }
}
async function stkAddAccountFn() {
  const name = (prompt("新增交易账户名称：") || "").trim();
  if (!name) return;
  if (!stkMeta.accounts.custom.includes(name) && !STOCK_BASE_ACCOUNTS.includes(name))
    stkMeta.accounts.custom.push(name);
  stkMeta.accounts.hidden = stkMeta.accounts.hidden.filter((x) => x !== name);
  stkMeta.accounts.deleted = stkMeta.accounts.deleted.filter((x) => x !== name);
  stkRebuildSelects(els.stkCode.value, name);
  try { setStatus("正在保存…"); await stkSaveMeta(); setStatus("已新增账户：" + name, "ok", 3000); }
  catch (e) { setStatus("保存失败：" + (e.message || e), "error"); }
}
async function stkHideCodeFn() {
  const v = els.stkCode.value;
  if (!v) { setStatus("请先选择要隐藏的股票代码。", "warn"); return; }
  if (!confirm(`隐藏股票「${v}」？（已有记录仍会显示，可在设置中恢复）`)) return;
  if (!stkMeta.codes.hidden.includes(v)) stkMeta.codes.hidden.push(v);
  stkRebuildSelects(); stkResetForm(); stkRenderHidden();
  try { setStatus("正在保存…"); await stkSaveMeta(); setStatus("已隐藏：" + v, "ok", 3000); }
  catch (e) { setStatus("保存失败：" + (e.message || e), "error"); }
}
async function stkHideAccountFn() {
  const v = els.stkAccount.value;
  if (!v) { setStatus("请先选择要隐藏的交易账户。", "warn"); return; }
  if (!confirm(`隐藏账户「${v}」？（已有记录仍会显示，可在设置中恢复）`)) return;
  if (!stkMeta.accounts.hidden.includes(v)) stkMeta.accounts.hidden.push(v);
  stkRebuildSelects(); stkResetForm(); stkRenderHidden();
  try { setStatus("正在保存…"); await stkSaveMeta(); setStatus("已隐藏：" + v, "ok", 3000); }
  catch (e) { setStatus("保存失败：" + (e.message || e), "error"); }
}
async function stkRestore(kind, name) {
  if (kind === "code") stkMeta.codes.hidden = stkMeta.codes.hidden.filter((x) => x !== name);
  else stkMeta.accounts.hidden = stkMeta.accounts.hidden.filter((x) => x !== name);
  stkRebuildSelects(); stkRenderHidden();
  try { setStatus("正在保存…"); await stkSaveMeta(); setStatus("已恢复：" + name, "ok", 3000); }
  catch (e) { setStatus("保存失败：" + (e.message || e), "error"); }
}
// Permanently delete a hidden item. Custom entries are removed from the custom
// list; built-in entries are tombstoned in a `deleted` list so they stay out of
// the dropdowns. Either way the row disappears from the manage-hidden panel.
// Existing transactions are untouched. Re-adding via "+" clears the tombstone.
async function stkDeleteHidden(kind, name) {
  const label = kind === "code" ? "股票" : "账户";
  if (!confirm(`删除${label}「${name}」？\n将从下拉菜单和隐藏列表中移除（已有交易记录不受影响）。\n之后如需恢复，可再次用“+”重新添加。`)) return;
  if (kind === "code") {
    stkMeta.codes.hidden = stkMeta.codes.hidden.filter((x) => x !== name);
    stkMeta.codes.custom = stkMeta.codes.custom.filter((x) => x !== name);
    if (!stkMeta.codes.deleted.includes(name)) stkMeta.codes.deleted.push(name);
  } else {
    stkMeta.accounts.hidden = stkMeta.accounts.hidden.filter((x) => x !== name);
    stkMeta.accounts.custom = stkMeta.accounts.custom.filter((x) => x !== name);
    if (!stkMeta.accounts.deleted.includes(name)) stkMeta.accounts.deleted.push(name);
  }
  stkRebuildSelects(); stkRenderHidden();
  try { setStatus("正在保存…"); await stkSaveMeta(); setStatus("已删除：" + name, "ok", 3000); }
  catch (e) { setStatus("保存失败：" + (e.message || e), "error"); }
}
function stkRenderHidden() {
  const build = (container, list, kind) => {
    if (!container) return;
    container.innerHTML = "";
    const deleted = kind === "code" ? stkMeta.codes.deleted : stkMeta.accounts.deleted;
    const rows = list.filter((name) => !deleted.includes(name));
    if (!rows.length) { container.innerHTML = '<p class="muted">暂无隐藏项。</p>'; return; }
    for (const name of rows) {
      const row = document.createElement("div");
      row.className = "hidden-row";
      const span = document.createElement("span"); span.textContent = name;
      const actions = document.createElement("div");
      actions.className = "hidden-row-actions";
      const btn = document.createElement("button");
      btn.type = "button"; btn.className = "btn btn-mini"; btn.textContent = "恢复";
      btn.onclick = () => stkRestore(kind, name);
      actions.appendChild(btn);
      const del = document.createElement("button");
      del.type = "button"; del.className = "btn btn-mini btn-danger"; del.textContent = "删除";
      del.onclick = () => stkDeleteHidden(kind, name);
      actions.appendChild(del);
      row.appendChild(span); row.appendChild(actions); container.appendChild(row);
    }
  };
  build(els.stkHiddenCodes, stkMeta.codes.hidden, "code");
  build(els.stkHiddenAccounts, stkMeta.accounts.hidden, "account");
}

/* ------------------------- Stock fee settings ---------------------------- */
// Fill the fee inputs from stkMeta.fees (decimals as stored).
function stkRenderFees() {
  const f = (stkMeta && stkMeta.fees) ? stkMeta.fees : STK_FEE_DEFAULTS;
  const set = (el, v) => { if (el) el.value = (v != null ? v : ""); };
  set(els.feeAComm, f.a.comm);      set(els.feeACommMin, f.a.commMin);
  set(els.feeAStamp, f.a.stamp);    set(els.feeATransfer, f.a.transfer);
  set(els.feeHComm, f.h.comm);      set(els.feeHCommMin, f.h.commMin);
  set(els.feeHStamp, f.h.stamp);    set(els.feeHTransfer, f.h.transfer);
}

// Read a fee input; fall back to the given default when blank/invalid.
function stkReadFee(el, def) {
  const v = parseFloat(el && el.value);
  return (isFinite(v) && v >= 0) ? v : def;
}

async function stkSaveFees() {
  const d = STK_FEE_DEFAULTS;
  stkMeta.fees = {
    a: {
      comm: stkReadFee(els.feeAComm, d.a.comm),
      commMin: stkReadFee(els.feeACommMin, d.a.commMin),
      stamp: stkReadFee(els.feeAStamp, d.a.stamp),
      transfer: stkReadFee(els.feeATransfer, d.a.transfer),
    },
    h: {
      comm: stkReadFee(els.feeHComm, d.h.comm),
      commMin: stkReadFee(els.feeHCommMin, d.h.commMin),
      stamp: stkReadFee(els.feeHStamp, d.h.stamp),
      transfer: stkReadFee(els.feeHTransfer, d.h.transfer),
    },
  };
  stkRenderFees();   // reflect normalized values back
  stkRecalc();       // update the add-form's auto-computed fees immediately
  try {
    setStatus("正在保存费率…");
    await stkSaveMeta();
    setStatus("已保存费率设置。", "ok", 3000);
  } catch (e) {
    setStatus("保存费率失败：" + (e.message || e), "error");
  }
}

async function stkResetFees() {
  stkMeta.fees = stkCloneFees(STK_FEE_DEFAULTS);
  stkRenderFees();
  stkRecalc();
  try {
    setStatus("正在恢复默认费率…");
    await stkSaveMeta();
    setStatus("已恢复默认费率。", "ok", 3000);
  } catch (e) {
    setStatus("保存费率失败：" + (e.message || e), "error");
  }
}

/* ---------------------------- Stock filters ------------------------------ */
// Populate the 代码 / 账户 filter dropdowns from records + meta.
function stkFillFilters() {
  const codes = new Set(stkVisCodes());
  const accounts = new Set(stkVisAccounts());
  for (const r of stockRecords) { if (r.code) codes.add(r.code); if (r.account) accounts.add(r.account); }
  const fill = (sel, values, placeholder, keep) => {
    if (!sel) return;
    sel.innerHTML = "";
    const ph = document.createElement("option");
    ph.value = ""; ph.textContent = placeholder; sel.appendChild(ph);
    for (const v of [...values].sort()) {
      const o = document.createElement("option");
      o.value = v; o.textContent = v; if (v === keep) o.selected = true;
      sel.appendChild(o);
    }
    sel.value = keep || "";
  };
  fill(els.stkFilterCode, codes, "全部股票", stkCodeFilter);
  fill(els.stkFilterAccount, accounts, "全部账户", stkAccountFilter);
}

/* ---------------------------- Stock table -------------------------------- */
function stkRender() {
  if (incomeLoaded && incTab === "chart") incRenderChart();
  // Stock edits/deletes also change derived stock rows in the income list;
  // refresh it unless the user is mid-edit on the income form.
  else if (incomeLoaded && mode === "income" && incTab === "list" &&
      !els.incEditId.value) incRenderTable();
  if (stkTab === "chart") stkRenderChart();
  if (stkTab === "holdings") stkRenderHoldings();
  if (stkTab === "settings") stkRenderSubAccounts();
  const monthFilter = stkFilterOn && els.stkFilterDate ? els.stkFilterDate.value.slice(0, 7) : "";
  const sorted = [...stockRecords].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  const q = stkSearchText.trim().toLowerCase();
  let view = sorted;
  if (stkCodeFilter) view = view.filter((r) => r.code === stkCodeFilter);
  if (stkAccountFilter) view = view.filter((r) => r.account === stkAccountFilter);
  if (q) view = view.filter((r) =>
    (r.code || "").toLowerCase().includes(q) || (r.account || "").toLowerCase().includes(q));

  const anyFilter = !!(monthFilter || stkCodeFilter || stkAccountFilter || q);
  let limited = false;
  if (monthFilter) view = view.filter((r) => (r.date || "").slice(0, 7) === monthFilter);
  if (!anyFilter && !stkShowAll) { limited = view.length > PAGE_LIMIT; view = view.slice(0, PAGE_LIMIT); }

  els.stkBody.innerHTML = "";
  let prevDate = null, dateBand = 0;
  for (const r of view) {
    if (r.date !== prevDate) { if (prevDate !== null) dateBand ^= 1; prevDate = r.date; }
    const tr = document.createElement("tr");
    tr.className = dateBand ? "date-band-b" : "date-band-a";
    tr.dataset.date = r.date || "";
    const sharesCls = (Number(r.shares) || 0) < 0 ? "num neg" : "num";
    tr.innerHTML = `
      <td>${escapeHtml(r.date)}</td>
      <td>${escapeHtml(r.code)}</td>
      <td>${escapeHtml(r.account)}</td>
      <td class="num">${fmtAmount(r.price)}</td>
      <td class="${sharesCls}">${fmtInt(r.shares)}</td>
      <td class="num strong">${fmtAmount(stkRecordTotal(r))}</td>
      <td class="num">${fmtAmount(r.amount)}</td>
      <td class="num">${fmtAmount(r.commission)}</td>
      <td class="num">${fmtAmount(r.stampTax)}</td>
      <td class="num">${fmtAmount(r.transferFee)}</td>
      <td class="actions"></td>`;
    const actions = tr.querySelector(".actions");
    const editB = document.createElement("button");
    editB.className = "btn btn-mini"; editB.textContent = "编辑";
    editB.onclick = () => stkStartEdit(r.id);
    const delB = document.createElement("button");
    delB.className = "btn btn-mini btn-danger"; delB.textContent = "删除";
    delB.onclick = () => stkDelete(r.id);
    actions.appendChild(editB); actions.appendChild(delB);
    els.stkBody.appendChild(tr);
  }

  const total = stockRecords.length;
  const sum = view.reduce((s, r) => s + stkRecordTotal(r), 0);
  if (anyFilter) els.stkRecordCount.textContent = `${view.length} 条，总金额合计 ${fmtAmount(sum)}`;
  else if (stkShowAll) els.stkRecordCount.textContent = `显示全部 ${total} 条`;
  else els.stkRecordCount.textContent = limited ? `显示最近 ${view.length} 条（共 ${total} 条）` : `共 ${total} 条`;

  els.stkClearFilterBtn.classList.toggle("hidden", !anyFilter);
  els.stkShowAllBtn.classList.toggle("hidden", anyFilter || (!limited && !stkShowAll));
  els.stkShowAllBtn.textContent = stkShowAll ? "显示50条" : "显示全部";

  // Reflect active filter count on the sticky filter toggle.
  stkFilterActiveCount =
    (monthFilter ? 1 : 0) + (stkCodeFilter ? 1 : 0) + (stkAccountFilter ? 1 : 0) + (q ? 1 : 0);
  stkFilterApply(stkFilterIsOpen());

  els.stkEmptyHint.classList.toggle("hidden", view.length !== 0);
}

function stkScrollToDay(day) {
  if (!day) return;
  const rows = els.stkBody.querySelectorAll("tr[data-date]");
  let target = null;
  for (const tr of rows) {
    const d = tr.dataset.date;
    if (d === day) { target = tr; break; }
    if (d <= day) { target = tr; break; }
  }
  if (!target) target = rows[rows.length - 1] || null;
  if (!target) return;
  const tabs = document.querySelector("#stockApp .tabs");
  const controls = document.querySelector("#stkTabList .list-controls");
  const offset = (tabs ? tabs.offsetHeight : 0) + (controls ? controls.offsetHeight : 0) + 6;
  const y = target.getBoundingClientRect().top + window.scrollY - offset;
  window.scrollTo({ top: Math.max(0, y), behavior: "smooth" });
}

/* ---------------------------- Stock charts ------------------------------- */
const STK_BAR_COLORS = [
  "#118DFF", "#26890D", "#E23DA8", "#F2C80F", "#E66C37",
  "#6B007B", "#3599B8", "#D64550", "#12239E", "#8AD4EB",
];
// Holdings use disjoint palettes so a stock and a fund never share a color.
const STK_HOLDING_STOCK_COLORS = [
  "#0B5CAD", "#118DFF", "#42A5F5", "#8AD4EB", "#146C43", "#26890D", "#5FA83A", "#3599B8",
];
const STK_FUND_COLORS = ["#C62828", "#E53935", "#F4511E", "#FB8C00", "#F2A900", "#AD1457", "#D81B60", "#8E24AA"];

// Distinct years across all trades, ASCENDING (chronological x-axis).
function stkYearsAsc() {
  const s = new Set();
  for (const r of stockRecords) if (r.date && r.date.length >= 4) s.add(r.date.slice(0, 4));
  return [...s].sort();
}

// Realized P&L per (realization-year, account), combining legacy closed cycles
// with v2 per-sale and dividend events. Returns byYearAcct: year -> (account -> pnl),
// the sorted account list, and yearTotals: year -> net pnl.
function stkRealizedByYearAccount() {
  const byYearAcct = new Map();
  const accounts = new Set();
  const rows = stkRealizedRows(stockRecords);
  for (const row of rows) {
    const year = stkRealizedYear(row);
    const acct = row.account || "(未知)";
    if (!year) continue;
    if (!byYearAcct.has(year)) byYearAcct.set(year, new Map());
    const am = byYearAcct.get(year);
    am.set(acct, round2((am.get(acct) || 0) + Number(row.pnl || 0)));
    accounts.add(acct);
  }
  const yearTotals = new Map();
  for (const [year, am] of byYearAcct) {
    let t = 0; for (const v of am.values()) t += v;
    yearTotals.set(year, round2(t));
  }
  return { byYearAcct, accounts: [...accounts].sort(), yearTotals };
}

// Peak simultaneous holding cost across all stocks/accounts. Closing releases
// principal so subsequent reinvestment does not accumulate turnover as capital.
function stkPeakCapitalReturnsByYear(records = stockRecords) {
  const byYear = new Map();
  const positions = new Map();
  let occupied = 0, currentYear = 0;
  const ensureYear = (year) => {
    if (!byYear.has(year)) byYear.set(year, {
      principal: round2(occupied), pnl: 0,
      valid: [...positions.values()].every((p) => p.valid), rate: null,
    });
    return byYear.get(year);
  };
  for (const record of stkSortTrades(records)) {
    const year = Number(String(record.date || "").slice(0, 4));
    if (!Number.isInteger(year) || year < 1000 || year > 9999) continue;
    if (currentYear) for (let y = currentYear + 1; y <= year; y++) ensureYear(String(y));
    currentYear = year;
    const summary = ensureYear(String(year));
    const key = String(record.code || "") + "\u0000" + String(record.account || "");
    if (!positions.has(key)) positions.set(key, { shares: 0, cost: 0, valid: true });
    const position = positions.get(key);
    const shares = Number(record.shares) || 0;
    const oldCost = position.cost;
    if (shares < 0) {
      const cost = -Number(record.total);
      if (!Number.isFinite(cost) || cost <= 0) position.valid = false;
      else position.cost += cost;
      position.shares += -shares;
    } else if (shares > 0) {
      if (shares > position.shares + 0.5 || !position.valid) summary.valid = false;
      const fraction = position.shares > 0 ? Math.min(1, shares / position.shares) : 1;
      position.cost *= 1 - fraction;
      position.shares = Math.max(0, position.shares - shares);
      if (position.shares < 0.5) {
        position.shares = 0; position.cost = 0; position.valid = true;
      }
    }
    occupied = Math.max(0, occupied + position.cost - oldCost);
    summary.principal = Math.max(summary.principal, round2(occupied));
    if (!position.valid) summary.valid = false;
  }
  for (const row of stkRealizedRows(records)) {
    const year = stkRealizedYear(row);
    if (!year) continue;
    const summary = ensureYear(year);
    summary.pnl = round2(summary.pnl + Number(row.pnl || 0));
  }
  for (const summary of byYear.values()) {
    if (summary.valid && summary.principal > 0) summary.rate = summary.pnl / summary.principal;
  }
  return byYear;
}

function stkPeakCapitalReturnLabel(summary) {
  const hasRate = summary && Number.isFinite(summary.rate);
  const text = hasRate ? (summary.rate * 100).toFixed(2) + "%" : "—";
  const detail = summary
    ? `年度已实现盈亏 ${fmtAmount(summary.pnl)} 元（含股息）；年度最大同时占用成本本金 ${fmtAmount(summary.principal)} 元`
    : "该年度无持仓成本数据";
  return {
    text, negative: hasRate && summary.rate < 0,
    title: `年度最大占用本金收益率：${text}。${detail}。收益率 = 年度已实现盈亏 ÷ 年度最大同时占用成本本金；所有股票、所有账户合并计算，跨年持仓承接成本，清仓释放本金，含手续费，不做年化，不含未实现盈亏。` +
      (summary && !summary.valid ? "存在缺失成本或异常持仓，无法计算年度收益率。" : ""),
  };
}

// Total fees (佣金+印花税+过户费, shown as positive cost) per year across ALL trades.
function stkFeesByYear() {
  const m = new Map();
  for (const r of stockRecords) {
    const y = (r.date || "").slice(0, 4);
    if (!y) continue;
    const fee = (Number(r.commission) || 0) + (Number(r.stampTax) || 0) + (Number(r.transferFee) || 0);
    m.set(y, round2((m.get(y) || 0) - fee)); // fees stored negative -> flip to positive cost
  }
  return m;
}

// Cumulative waterfall. `steps` = [{name, val, parts?}] chronological; a 合计 bar
// is appended. When a step has `parts` (array of {account, val}) and opts.colorOf
// is given, the year bar is split by account with positive contributions stacked
// UPWARD from the running base and negative ones stacked DOWNWARD (net = val).
// Otherwise a single fill is drawn (green/red by sign). Total bar is blue.
// A specific highlightYear dims the other year bars.
function stkBuildWaterfall(container, steps, opts) {
  opts = opts || {};
  const hl = opts.highlightYear;
  const labelSuffix = opts.labelSuffix === undefined ? " 年" : opts.labelSuffix;
  const posColor = opts.posColor || "#26890D";
  const negColor = opts.negColor || "#D64550";
  const colorOf = opts.colorOf || null;
  container.innerHTML = "";
  const anyData = steps.some((s) => s.val || (s.parts && s.parts.some((p) => p.val)));
  if (!steps.length || (!anyData && !opts.onSelect)) {
    container.innerHTML = '<p class="muted">暂无数据。</p>';
    return;
  }
  let run = 0;
  const rows = [];
  for (const s of steps) {
    const prev = run;
    const val = round2(s.val || 0);
    run = round2(prev + val);
    let pos = 0, neg = 0;
    if (s.parts) { for (const p of s.parts) { if (p.val > 0) pos += p.val; else neg += p.val; } }
    else { if (val > 0) pos = val; else neg = val; }
    const hi = prev + pos, lo = prev + neg;
    rows.push({
      name: s.name, val, prev, run, parts: s.parts || null, returnLabel: s.returnLabel || null,
      low: Math.min(prev, run, lo), high: Math.max(prev, run, hi),
    });
  }
  const grand = run;
  let minD = 0, maxD = 0;
  for (const r of rows) { minD = Math.min(minD, r.low); maxD = Math.max(maxD, r.high); }
  minD = Math.min(minD, grand); maxD = Math.max(maxD, grand);
  const range = (maxD - minD) || 1;
  const pct = (v) => ((v - minD) / range) * 100;
  const zeroPct = pct(0);
  const showZero = minD < -0.005;

  rows.forEach((r, i) => {
    const dim = (hl && hl !== "ALL" && r.name !== hl) ? " dim" : "";
    const connector = i > 0
      ? `<div class="wf-connector" style="bottom:${pct(r.prev)}%"></div>` : "";
    let fills = "";
    if (r.parts && colorOf) {
      // positive parts stacked upward from prev
      let cum = r.prev;
      for (const p of r.parts.filter((p) => p.val > 0).sort((a, b) => b.val - a.val)) {
        const b = pct(cum), h = pct(cum + p.val) - pct(cum);
        fills += `<div class="wf-fill" style="bottom:${b}%;height:${h}%;background:${colorOf.get(p.account) || posColor}" title="${escapeHtml(p.account)}：${fmtAmount(p.val)}"></div>`;
        cum += p.val;
      }
      // negative parts stacked downward from prev
      cum = r.prev;
      for (const p of r.parts.filter((p) => p.val < 0).sort((a, b) => a.val - b.val)) {
        const b = pct(cum + p.val), h = pct(cum) - pct(cum + p.val);
        fills += `<div class="wf-fill" style="bottom:${b}%;height:${h}%;background:${colorOf.get(p.account) || negColor}" title="${escapeHtml(p.account)}：${fmtAmount(p.val)}"></div>`;
        cum += p.val;
      }
    } else if (r.val) {
      const color = r.val < 0 ? negColor : posColor;
      const b = pct(Math.min(r.prev, r.run));
      const h = pct(Math.max(r.prev, r.run)) - b;
      fills += `<div class="wf-fill" style="bottom:${b}%;height:${h}%;background:${color}"></div>`;
    }
    const col = document.createElement("div");
    col.className = "wf-col" + dim;
    if (opts.onSelect) {
      col.dataset.year = r.name;
      col.classList.add("wf-interactive");
      col.classList.toggle("wf-selected", opts.selectedYear === r.name);
      col.tabIndex = 0;
      col.setAttribute("role", "button");
      col.setAttribute("aria-label", `${r.name}年已实现盈亏 ${fmtAmount(r.val)}元` +
        (r.returnLabel ? `，${r.returnLabel.title}` : "") + "，查看交易明细");
      col.setAttribute("aria-controls", "stkPnlDetails");
      col.setAttribute("aria-expanded", String(opts.selectedYear === r.name));
      col.onclick = () => opts.onSelect(r.name);
      col.onkeydown = (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          opts.onSelect(r.name);
        }
      };
    }
    col.innerHTML =
      `<div class="wf-track">` +
        connector +
        (showZero ? `<div class="stk-zero" style="bottom:${zeroPct}%"></div>` : "") +
        fills +
        (r.val || r.returnLabel ? `<div class="wf-val" style="bottom:${pct(r.high)}%">` +
          (r.returnLabel ? `<span class="wf-return${r.returnLabel.negative ? " neg" : ""}" title="${escapeHtml(r.returnLabel.title)}">${escapeHtml(r.returnLabel.text)}</span>` : "") +
          `${fmtInt(r.val)}</div>` : "") +
      `</div>` +
      `<div class="wf-name">${r.name}${labelSuffix}</div>`;
    container.appendChild(col);
  });

  // Grand total bar.
  const tLow = Math.min(0, grand), tHigh = Math.max(0, grand);
  const tot = document.createElement("div");
  tot.className = "wf-col wf-total";
  tot.innerHTML =
    `<div class="wf-track">` +
      (showZero ? `<div class="stk-zero" style="bottom:${zeroPct}%"></div>` : "") +
      `<div class="wf-fill total" style="bottom:${pct(tLow)}%;height:${pct(tHigh) - pct(tLow)}%"></div>` +
      `<div class="wf-val" style="bottom:${pct(tHigh)}%">${fmtInt(grand)}</div>` +
    `</div>` +
    `<div class="wf-name">合计</div>`;
  container.appendChild(tot);
}

function stkPnlDetailRows(year) {
  return stkRealizedRows(stockRecords).filter((row) => stkRealizedYear(row) === year).reverse();
}

function stkSelectPnlYear(year) {
  stkPnlDetailYear = year;
  stkRenderPnlDetails();
  for (const col of els.stkPnlBars.querySelectorAll(".wf-interactive")) {
    const selected = col.dataset.year === year;
    col.classList.toggle("wf-selected", selected);
    col.classList.toggle("dim", !!year && !selected);
    col.setAttribute("aria-expanded", String(selected));
  }
}

function stkRenderPnlDetails() {
  if (!els.stkPnlDetails) return;
  els.stkPnlDetails.classList.toggle("hidden", !stkPnlDetailYear);
  els.stkPnlDetailsBody.innerHTML = "";
  if (!stkPnlDetailYear) return;
  const rows = stkPnlDetailRows(stkPnlDetailYear);
  const total = round2(rows.reduce((sum, row) => sum + Number(row.pnl || 0), 0));
  els.stkPnlDetailsTitle.textContent = `${stkPnlDetailYear} 年收益交易明细`;
  els.stkPnlDetailsSummary.textContent = `共 ${rows.length} 条，收益合计 ${fmtAmount(total)} 元（每次清仓、每笔卖出及股息分别列出）`;
  if (!rows.length) {
    els.stkPnlDetailsBody.innerHTML = '<tr><td colspan="5" class="muted">该年度暂无已实现收益交易。</td></tr>';
    return;
  }
  for (const row of rows) {
    const tr = document.createElement("tr");
    tr.dataset.transactionId = row.transactionId || row.closingTransactionId || "";
    const kind = row.kind === "legacy" ? "清仓收益" : row.kind === "dividend" ? "股息" : `卖出 ${fmtInt(row.shares)} 股`;
    tr.innerHTML = `<td>${escapeHtml(row.date || row.endDate || "")}</td>` +
      `<td>${escapeHtml(row.account || "(未知)")}</td><td>${escapeHtml(row.code || "(未知)")}</td>` +
      `<td>${escapeHtml(kind)}</td><td class="num ${row.pnl < 0 ? "stk-pnl-loss" : "stk-pnl-gain"}">${fmtAmount(row.pnl)}</td>`;
    els.stkPnlDetailsBody.appendChild(tr);
  }
}

function stkRenderChart() {
  // Year selector: 全部年度 + each year (ascending). Selection highlights that
  // year across both charts and drives the 金额 total.
  const yearsAsc = stkYearsAsc();
  if (stkPnlDetailYear && !yearsAsc.includes(stkPnlDetailYear)) stkPnlDetailYear = null;
  stkRenderPnlDetails();
  const cur = String(new Date().getFullYear());
  if (!stkChartYearVal) stkChartYearVal = "ALL";
  if (stkChartYearVal !== "ALL" && !yearsAsc.includes(stkChartYearVal)) {
    stkChartYearVal = yearsAsc.includes(cur) ? cur : "ALL";
  }
  els.stkChartYear.innerHTML = "";
  const allOpt = document.createElement("option");
  allOpt.value = "ALL"; allOpt.textContent = "全部年度";
  if (stkChartYearVal === "ALL") allOpt.selected = true;
  els.stkChartYear.appendChild(allOpt);
  for (const y of [...yearsAsc].reverse()) {
    const o = document.createElement("option");
    o.value = y; o.textContent = y + " 年"; if (y === stkChartYearVal) o.selected = true;
    els.stkChartYear.appendChild(o);
  }

  const hasData = stockRecords.length > 0;
  els.stkChartEmpty.classList.toggle("hidden", hasData);
  if (!hasData) {
    els.stkPnlBars.innerHTML = ""; els.stkFeeBars.innerHTML = "";
    els.stkPnlLegend.innerHTML = "";
    els.stkAcctBreakdown.innerHTML = "";
    els.stkChartTotal.textContent = "0.00";
    els.stkChartTotalLabel.textContent = "已实现盈亏合计";
    return;
  }

  const yr = stkChartYearVal;
  const { byYearAcct, accounts, yearTotals } = stkRealizedByYearAccount();

  // Stable account color map.
  const colorOf = new Map();
  accounts.forEach((a, i) => colorOf.set(a, STK_BAR_COLORS[i % STK_BAR_COLORS.length]));

  // Header total: selected year's realized P&L (or grand total when 全部年度).
  let headTotal = 0;
  if (yr === "ALL") { for (const v of yearTotals.values()) headTotal += v; }
  else headTotal = yearTotals.get(yr) || 0;
  els.stkChartTotal.textContent = fmtAmount(round2(headTotal));
  els.stkChartTotal.classList.toggle("neg", headTotal < 0);
  els.stkChartTotalLabel.textContent = (yr === "ALL" ? "全部年度" : yr + " 年") + "已实现盈亏";

  // Per-account realized P&L for the selected year (grand total when 全部年度),
  // driven by the same year selector. Lists ALL accounts (0.00 when none).
  const acctPnl = new Map(accounts.map((a) => [a, 0]));
  if (yr === "ALL") {
    for (const [, am] of byYearAcct) for (const [a, v] of am) acctPnl.set(a, round2((acctPnl.get(a) || 0) + v));
  } else {
    for (const [a, v] of (byYearAcct.get(yr) || new Map())) acctPnl.set(a, round2(v));
  }
  els.stkAcctBreakdown.innerHTML = "";
  for (const a of accounts) {
    const v = round2(acctPnl.get(a) || 0);
    const item = document.createElement("div");
    item.className = "stk-acct-item";
    item.innerHTML =
      `<span class="legend-dot" style="background:${colorOf.get(a)}"></span>` +
      `<span class="stk-acct-name">${escapeHtml(a)}</span>` +
      `<span class="stk-acct-val${v < 0 ? " neg" : ""}">${fmtAmount(v)}</span>`;
    els.stkAcctBreakdown.appendChild(item);
  }

  // Chart 1: realized P&L waterfall, each year bar split by account.
  const capitalReturns = stkPeakCapitalReturnsByYear();
  const pnlSteps = yearsAsc.map((y) => {
    const am = byYearAcct.get(y) || new Map();
    const parts = accounts.map((a) => ({ account: a, val: round2(am.get(a) || 0) })).filter((p) => p.val);
    const val = round2(parts.reduce((s, p) => s + p.val, 0));
    return { name: y, val, parts, returnLabel: stkPeakCapitalReturnLabel(capitalReturns.get(y)) };
  });
  stkBuildWaterfall(els.stkPnlBars, pnlSteps, {
    highlightYear: stkPnlDetailYear || yr, selectedYear: stkPnlDetailYear,
    onSelect: stkSelectPnlYear, colorOf, posColor: "#26890D", negColor: "#D64550",
  });

  // P&L account legend.
  els.stkPnlLegend.innerHTML = "";
  for (const a of accounts) {
    const row = document.createElement("div");
    row.className = "legend-row";
    row.innerHTML =
      `<span class="legend-dot" style="background:${colorOf.get(a)}"></span>` +
      `<span class="legend-name">${escapeHtml(a)}</span>`;
    els.stkPnlLegend.appendChild(row);
  }

  // Chart 2: fees waterfall by year (positive costs, single color).
  const feeMap = stkFeesByYear();
  const feeSteps = yearsAsc.map((y) => ({ name: y, val: round2(feeMap.get(y) || 0) }));
  stkBuildWaterfall(els.stkFeeBars, feeSteps, { highlightYear: yr, posColor: "#E66C37", negColor: "#D64550" });
}

/* --------------------------- Stock holdings ------------------------------ */
// 51xxxx = Shanghai exchange-traded fund, 15xxxx = Shenzhen ETF. Only the
// security code field is inspected so account numbers can never leak in.
function stkIsFundCode(code) {
  const text = String(code || "").toUpperCase();
  return /(?:^|\D)51\d{4}(?:\D|$)/.test(text) || /(?:^|\D)15\d{4}(?:\D|$)/.test(text);
}

function stkHoldingKind(code) {
  return stkIsFundCode(code) ? "fund" : "stock";
}

// Average cost per share (fees included): costBasis / shares, up to 4 decimals,
// trailing zeros trimmed but never fewer than 2 decimals (20.0500 -> 20.05,
// 3.45678 -> 3.4568, 50 -> 50.00).
function stkFmtAvgCost(n) {
  const v = Number(n);
  if (!isFinite(v)) return "—";
  let s = v.toFixed(4);
  while (s.endsWith("0") && !/\.\d\d$/.test(s)) s = s.slice(0, -1);
  return s.includes(".") ? s : s + ".00";
}

// Sub-account label for a holdings row: the tagged sub-account if every open
// position of this (code, account) carries the same tag, otherwise a joined list
// or "" when untagged.
function stkHoldingSubAccountLabel(row) {
  const tags = new Set(stockRecords
    .filter((r) => r && r.code === row.code && r.account === row.account && r.subAccountId)
    .map((r) => r.subAccountId));
  if (!tags.size) return "";
  return [...tags].map((id) => stkSubAccountLabel(id)).filter(Boolean).join("、");
}

function stkHoldingsRows() {
  if (typeof StockRealization === "undefined" || !StockRealization.deriveHoldings) return [];
  return StockRealization.deriveHoldings(stockRecords).sort((a, b) =>
    (b.costBasis - a.costBasis) ||
    String(a.code).localeCompare(String(b.code)) ||
    String(a.account).localeCompare(String(b.account)));
}

// Stocks before funds, then by cost. Used inside every account for both the
// pie legend/slices and the holdings table.
function stkHoldingSort(a, b) {
  const rank = (row) => (stkHoldingKind(row.code) === "fund" ? 1 : 0);
  return (rank(a) - rank(b)) ||
    (b.costBasis - a.costBasis) ||
    String(a.code).localeCompare(String(b.code));
}

function stkRenderHoldings() {
  if (!els.stkHoldingsBody || !els.stkHoldingsPies) return;
  const rows = stkHoldingsRows();
  const total = round2(rows.reduce((sum, row) => sum + row.costBasis, 0));
  els.stkHoldingsTotal.textContent = fmtAmount(total);
  els.stkHoldingsTotal.classList.toggle("neg", total < 0);
  els.stkHoldingsTotalLabel.textContent = rows.length
    ? `持仓成本合计（${rows.length} 个股票/账户组合）`
    : "持仓成本合计";
  els.stkHoldingsPies.innerHTML = "";
  els.stkHoldingsBody.innerHTML = "";
  els.stkHoldingsEmpty.classList.toggle("hidden", rows.length > 0);
  if (!rows.length) return;

  // One pie per account. Accounts with records but no open positions still
  // appear with a zero total, so the page always mirrors the user's accounts.
  const accounts = [...new Set(stockRecords.map((r) => String(r.account || ""))
    .concat(rows.map((r) => r.account)))].sort((a, b) => a.localeCompare(b, "zh"));
  const codes = [...new Set(rows.map((row) => row.code))].sort();
  const kindOf = new Map(codes.map((code) => [code, stkHoldingKind(code)]));
  const colorOf = new Map();
  let stockColor = 0, fundColor = 0;
  for (const code of codes) {
    if (kindOf.get(code) === "fund") {
      colorOf.set(code, STK_FUND_COLORS[fundColor++ % STK_FUND_COLORS.length]);
    } else {
      colorOf.set(code, STK_HOLDING_STOCK_COLORS[stockColor++ % STK_HOLDING_STOCK_COLORS.length]);
    }
  }

  for (const acct of accounts) {
    const acctRows = rows.filter((row) => row.account === acct).sort(stkHoldingSort);
    const acctTotal = round2(acctRows.reduce((sum, row) => sum + row.costBasis, 0));
    const stockTotal = round2(acctRows.reduce((sum, row) =>
      sum + (stkHoldingKind(row.code) === "stock" ? row.costBasis : 0), 0));
    const fundTotal = round2(acctTotal - stockTotal);
    const acctLabel = acct || "(未指定账户)";

    const card = document.createElement("section");
    card.className = "stk-account-pie-card";
    const title = document.createElement("div");
    title.className = "stk-account-pie-title";
    title.textContent = acctLabel;
    title.title = acctLabel;
    card.appendChild(title);

    const pie = document.createElement("div");
    pie.className = "pie stk-account-pie";
    pie.setAttribute("role", "img");
    pie.setAttribute("aria-label", `${acctLabel} 持仓成本占比饼图`);
    const sum = acctRows.reduce((s, row) => s + Math.max(0, row.costBasis), 0);
    if (sum > 0) {
      const stops = [];
      const fundMask = [];
      let acc = 0;
      for (const row of acctRows) {
        const col = colorOf.get(row.code) || STK_HOLDING_STOCK_COLORS[0];
        const from = (acc / sum) * 100;
        acc += Math.max(0, row.costBasis);
        const to = (acc / sum) * 100;
        stops.push(`${col} ${from}% ${to}%`);
        fundMask.push(`${stkHoldingKind(row.code) === "fund" ? "#000" : "transparent"} ${from}% ${to}%`);
      }
      pie.style.background = `conic-gradient(${stops.join(",")})`;
      if (fundMask.some((stop) => stop.startsWith("#000"))) {
        // Diagonal hatch over fund slices only, so funds never read as stocks
        // even when two solid colors look similar.
        const pattern = document.createElement("span");
        pattern.className = "stk-fund-pattern";
        const mask = `conic-gradient(${fundMask.join(",")})`;
        pattern.style.maskImage = mask;
        pattern.style.webkitMaskImage = mask;
        pie.appendChild(pattern);
      }
    }
    const pieWrap = document.createElement("div");
    pieWrap.className = "stk-account-pie-wrap";
    pieWrap.appendChild(pie);
    card.appendChild(pieWrap);

    const totalBox = document.createElement("div");
    totalBox.className = "stk-account-total";
    totalBox.title = "按当前持仓成本计算";
    totalBox.innerHTML =
      `<div class="stk-account-total-row">` +
        `<span class="stk-account-total-label">股票总成本</span>` +
        `<strong class="stk-account-total-val${stockTotal < 0 ? " neg" : ""}">${fmtAmount(stockTotal)}</strong>` +
      `</div>` +
      `<div class="stk-account-total-row">` +
        `<span class="stk-account-total-label">基金总成本</span>` +
        `<strong class="stk-account-total-val${fundTotal < 0 ? " neg" : ""}">${fmtAmount(fundTotal)}</strong>` +
      `</div>` +
      `<div class="stk-account-total-row stk-account-total-row-sum">` +
        `<span class="stk-account-total-label">持仓总成本</span>` +
        `<strong class="stk-account-total-val${acctTotal < 0 ? " neg" : ""}">${fmtAmount(acctTotal)}</strong>` +
      `</div>`;
    card.appendChild(totalBox);
    const subs = stkSubData.accounts.filter((a) => a.parentAccount === acct);
    if (subs.length) {
      const subBox = document.createElement("div");
      subBox.className = "stk-account-subs";
      subBox.innerHTML = subs.map((a) => {
        const led = stkSubLedger(a.id);
        return `<div class="stk-account-sub-row"><span class="stk-account-total-label">其中 ${escapeHtml(a.name)}</span>` +
          `<strong class="stk-account-total-val stk-account-sub-val">台账 ${fmtAmount(led.balance)}</strong></div>`;
      }).join("");
      card.appendChild(subBox);
    }

    const legend = document.createElement("div");
    legend.className = "pie-legend stk-account-legend";
    if (!acctRows.length) {
      const empty = document.createElement("p");
      empty.className = "muted mini stk-account-empty";
      empty.textContent = "暂无持仓";
      legend.appendChild(empty);
    } else {
      for (const row of acctRows) {
        const col = colorOf.get(row.code) ||
          (stkHoldingKind(row.code) === "fund" ? STK_FUND_COLORS[0] : STK_HOLDING_STOCK_COLORS[0]);
        const kind = stkHoldingKind(row.code);
        const item = document.createElement("div");
        item.className = "legend-row stk-holding-legend-row";
        item.innerHTML =
          `<span class="legend-dot" style="background:${col}"></span>` +
          `<span class="stk-holding-legend-main">` +
            `<span class="stk-holding-legend-title">` +
              `<span class="legend-name">${escapeHtml(row.code)}</span>` +
              `<span class="stk-kind-badge ${kind === "fund" ? "stk-kind-fund" : "stk-kind-stock"}">${kind === "fund" ? "基金" : "股票"}</span>` +
            `</span>` +
            `<span class="stk-holding-legend-sub">${fmtInt(row.shares)} 股 · 总成本 ${fmtAmount(row.costBasis)}</span>` +
          `</span>`;
        legend.appendChild(item);
      }
    }
    card.appendChild(legend);
    els.stkHoldingsPies.appendChild(card);
  }

  const sum = total || 1;
  for (const acct of accounts) {
    const acctRows = rows.filter((row) => row.account === acct).sort(stkHoldingSort);
    for (const row of acctRows) {
      const pct = (Math.max(0, row.costBasis) / sum) * 100;
      const kind = stkHoldingKind(row.code);
      const tr = document.createElement("tr");
      tr.innerHTML =
        `<td><span class="stk-kind-badge ${kind === "fund" ? "stk-kind-fund" : "stk-kind-stock"}">${kind === "fund" ? "基金" : "股票"}</span></td>` +
        `<td>${escapeHtml(row.code)}</td>` +
        `<td>${escapeHtml(row.account)}</td>` +
        `<td>${escapeHtml(stkHoldingSubAccountLabel(row))}</td>` +
        `<td class="num">${fmtInt(row.shares)}</td>` +
        `<td class="num">${stkFmtAvgCost(row.costBasis / (Number(row.shares) || 1))}</td>` +
        `<td class="num strong">${fmtAmount(row.costBasis)}</td>` +
        `<td class="num">${pct.toFixed(1)}%</td>`;
      els.stkHoldingsBody.appendChild(tr);
    }
  }
}

/* ---------------------------- Stock tabs --------------------------------- */
function stkSwitchTab(name) {
  stkTab = name;
  const tabs = {
    add: { panel: els.stkTabAdd, btn: els.stkTabAddBtn },
    list: { panel: els.stkTabList, btn: els.stkTabListBtn },
    chart: { panel: els.stkTabChart, btn: els.stkTabChartBtn },
    holdings: { panel: els.stkTabHoldings, btn: els.stkTabHoldingsBtn },
    settings: { panel: els.stkTabSettings, btn: els.stkTabSettingsBtn },
  };
  for (const k in tabs) {
    const active = k === name;
    if (tabs[k].panel) tabs[k].panel.classList.toggle("hidden", !active);
    if (tabs[k].btn) tabs[k].btn.classList.toggle("active", active);
  }
  if (name === "chart") stkRenderChart();
  if (name === "holdings") stkRenderHoldings();
  if (name === "settings") { stkRenderHidden(); stkRenderFees(); stkRenderSubAccounts(); }
}

function stkWireEvents() {
  els.stkTabAddBtn.onclick = () => stkSwitchTab("add");
  els.stkTabListBtn.onclick = () => stkSwitchTab("list");
  if (els.stkFilterToggle && els.stkFilterPanel) {
    initStockFilter();
    els.stkFilterToggle.onclick = () => {
      stkFilterSet(els.stkFilterPanel.classList.contains("hidden"));
    };
  }
  els.stkTabChartBtn.onclick = () => stkSwitchTab("chart");
  els.stkTabHoldingsBtn.onclick = () => stkSwitchTab("holdings");
  els.stkTabSettingsBtn.onclick = () => stkSwitchTab("settings");

  els.stkForm.addEventListener("submit", stkOnSubmit);
  els.stkCancelBtn.onclick = stkResetForm;
  els.stkAddCode.onclick = stkAddCodeFn;
  els.stkAddAccount.onclick = stkAddAccountFn;
  if (els.stkAccount) els.stkAccount.addEventListener("change", () => {
    if (typeof stkSubRebuildSelect === "function") stkSubRebuildSelect();
  });
  if (els.stkSubAddBtn) els.stkSubAddBtn.onclick = stkSubAddAccount;
  if (els.stkSubForm) els.stkSubForm.addEventListener("submit", stkSubSaveForm);
  if (els.stkSubFormCancel) els.stkSubFormCancel.onclick = stkSubCloseForm;
  els.stkHideCode.onclick = stkHideCodeFn;
  els.stkHideAccount.onclick = stkHideAccountFn;
  els.feeSaveBtn.onclick = stkSaveFees;
  els.feeResetBtn.onclick = stkResetFees;

  els.stkCode.addEventListener("change", () => { stkUpdateFxVisibility(); stkRecalc(); });
  ["stkPrice", "stkShares", "stkFx", "stkAmount", "stkCommission", "stkStamp", "stkTransfer"]
    .forEach((k) => els[k].addEventListener("input", stkRecalc));

  els.stkSearchInput.addEventListener("input", () => {
    clearTimeout(stkSearchTimer);
    stkSearchTimer = setTimeout(() => { stkSearchText = els.stkSearchInput.value; stkRender(); }, 300);
  });
  els.stkFilterCode.addEventListener("change", () => { stkCodeFilter = els.stkFilterCode.value; stkRender(); });
  els.stkFilterAccount.addEventListener("change", () => { stkAccountFilter = els.stkFilterAccount.value; stkRender(); });

  els.stkFilterDate.addEventListener("change", () => {
    stkFilterOn = true; stkShowAll = false;
    stkRender();
    els.stkFilterDate.blur();
    const day = els.stkFilterDate.value;
    requestAnimationFrame(() => requestAnimationFrame(() => stkScrollToDay(day)));
  });
  els.stkClearFilterBtn.onclick = () => {
    clearTimeout(stkSearchTimer);
    stkFilterOn = false; els.stkFilterDate.value = todayStr();
    stkSearchText = ""; els.stkSearchInput.value = "";
    stkCodeFilter = ""; stkAccountFilter = "";
    stkFillFilters();
    stkRender();
  };
  els.stkShowAllBtn.onclick = () => { stkShowAll = !stkShowAll; stkRender(); };
  els.stkChartYear.onchange = () => { stkChartYearVal = els.stkChartYear.value; stkPnlDetailYear = null; stkRenderChart(); };
  if (els.stkPnlDetailsClose) els.stkPnlDetailsClose.onclick = () => { stkPnlDetailYear = null; stkRenderChart(); };
}

/* ========================================================================= *
 *                       REMINDERS MODULE (rem*)                              *
 *   Life reminders with countdown, solar/lunar recurrence, and per-item      *
 *   email / WeCom delivery. Data: reminders.json in the extra folder.        *
 * ========================================================================= */
const REM_CATEGORIES = {
  birthday: "生日",
  anniversary: "纪念日",
  document: "证件到期",
  insurance: "保险",
  vehicle: "车辆",
  bill: "账单",
  subscription: "订阅续费",
  medical: "医疗",
  trip: "旅行",
  exam: "考试",
  other: "其他",
};
const REM_DEFAULT_CATEGORIES = Object.values(REM_CATEGORIES);
const REM_PROTECTED_CATEGORY = "其他";

let reminderRecords = [];
let remEtag = null;
let remindersLoaded = false;
let remShowDone = false;
let remSearchText = "";
let remPreferredEmails = {};
let remSettingsEtag = null;
let remSettingsLoaded = false;
let accountEmails = [];
let accountEmailsLoaded = false;
let accountEmailsLoading = false;
let remCategoryList = REM_DEFAULT_CATEGORIES.slice();
let remHiddenCategories = [];
let remCatEtag = null;
let remCatLoaded = false;

function remUserKey() {
  return (account && (account.homeAccountId || account.localAccountId)) || userEmail();
}

function remAddEmailChip(email) {
  if (!els.remEmail) return;
  const current = remParseEmails(els.remEmail.value);
  const target = String(email || "").trim();
  if (!target) return;
  if (!current.some((item) => item.toLowerCase() === target.toLowerCase())) {
    current.push(target);
    els.remEmail.value = current.join(", ");
  }
  els.remEmail.focus();
}

function remFillEmailOptions() {
  if (els.remEmailOptions) {
    els.remEmailOptions.innerHTML = "";
    accountEmails.forEach((email) => {
      const option = document.createElement("option");
      option.value = email;
      els.remEmailOptions.appendChild(option);
    });
  }
  if (!els.remEmailSuggest) return;
  els.remEmailSuggest.innerHTML = "";
  if (!accountEmails.length) {
    els.remEmailSuggest.classList.add("hidden");
    return;
  }
  els.remEmailSuggest.classList.remove("hidden");
  accountEmails.forEach((email) => {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "rem-email-chip";
    chip.textContent = email;
    chip.addEventListener("click", () => remAddEmailChip(email));
    els.remEmailSuggest.appendChild(chip);
  });
}

async function loadAccountEmails() {
  if (accountEmailsLoaded || accountEmailsLoading) return accountEmails;
  accountEmailsLoading = true;
  try {
    const token = await getToken();
    const res = await fetch(
      `${GRAPH}/me?$select=mail,userPrincipalName,otherMails`,
      { headers: { Authorization: "Bearer " + token } }
    );
    if (res.ok) {
      const me = await res.json();
      const all = [me.mail, me.userPrincipalName].concat(me.otherMails || []);
      accountEmails = Array.from(new Set(
        all.filter(Boolean).map((value) => String(value).trim().toLowerCase())
      ));
      accountEmailsLoaded = true;
    } else {
      console.warn("loadAccountEmails: status " + res.status);
    }
  } catch (e) {
    console.warn("loadAccountEmails:", e);
  } finally {
    accountEmailsLoading = false;
  }
  remFillEmailOptions();
  return accountEmails;
}

async function remLoadSettings(token) {
  if (remSettingsLoaded) return;
  const res = await xtReadJson(token, REMINDER_SETTINGS_FILE);
  const prefs = res.data && res.data.preferredEmails;
  remPreferredEmails = prefs && typeof prefs === "object" ? prefs : {};
  remSettingsEtag = res.etag;
  remSettingsLoaded = true;
}

async function remSavePreferredEmail(email) {
  const key = remUserKey();
  const value = String(email || "").trim();
  if (!key || !value || remPreferredEmails[key] === value) return;
  const previous = remPreferredEmails[key];
  try {
    const token = await getToken();
    await remLoadSettings(token);
    remPreferredEmails[key] = value;
    remSettingsEtag = await xtWriteJson(
      token,
      REMINDER_SETTINGS_FILE,
      () => ({ preferredEmails: remPreferredEmails }),
      remSettingsEtag,
      (fresh) => {
        const prefs = fresh && fresh.preferredEmails;
        remPreferredEmails = prefs && typeof prefs === "object" ? prefs : {};
        remPreferredEmails[key] = value;
      }
    );
  } catch (e) {
    console.warn("remSavePreferredEmail:", e);
    if (previous === undefined) delete remPreferredEmails[key];
    else remPreferredEmails[key] = previous;
  }
}

function remCategoryLabel(value) {
  const raw = String(value == null ? "" : value);
  return REM_CATEGORIES[raw] || raw || REM_CATEGORIES.other;
}

// Rebuild the category <select> from remCategoryList minus hidden entries.
// extraLabels lets editing keep a record's current label even if it was later
// hidden (soft-deleted), so editing never silently changes it.
function remFillCategorySelect(extraLabels = []) {
  if (!els.remCategory) return;
  const hidden = new Set(remHiddenCategories);
  const labels = remCategoryList.filter((label) => !hidden.has(label));
  for (const extra of extraLabels) {
    const label = String(extra || "");
    if (label && !labels.includes(label)) labels.push(label);
  }
  if (!labels.includes(REM_PROTECTED_CATEGORY)) labels.push(REM_PROTECTED_CATEGORY);
  const prev = els.remCategory.value;
  els.remCategory.innerHTML = "";
  for (const label of labels) {
    const opt = document.createElement("option");
    opt.value = label;
    opt.textContent = label;
    els.remCategory.appendChild(opt);
  }
  els.remCategory.value = labels.includes(prev) ? prev : (labels.includes(REM_PROTECTED_CATEGORY) ? REM_PROTECTED_CATEGORY : labels[0]);
}

async function remLoadCategories(token) {
  if (remCatLoaded) return;
  try {
    const res = await xtReadJson(token, REMINDER_CATEGORIES_FILE);
    const data = res.data && typeof res.data === "object" ? res.data : null;
    if (data && Array.isArray(data.categories)) {
      remCategoryList = data.categories.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim());
      remHiddenCategories = Array.isArray(data.hidden) ? data.hidden.filter((x) => typeof x === "string") : [];
      remCatEtag = res.etag;
    }
  } catch (e) {
    console.warn("remLoadCategories:", e);
  }
  remCatLoaded = true;
  remFillCategorySelect();
  remRenderHiddenCategories();
}

async function remSaveCategories(token) {
  remCatEtag = await xtWriteJson(
    token,
    REMINDER_CATEGORIES_FILE,
    () => ({ categories: remCategoryList, hidden: remHiddenCategories }),
    remCatEtag,
    (fresh) => {
      const data = fresh && typeof fresh === "object" ? fresh : {};
      if (Array.isArray(data.categories)) remCategoryList = data.categories.slice();
      if (Array.isArray(data.hidden)) remHiddenCategories = data.hidden.slice();
    },
    () => { remFillCategorySelect(); remRenderHiddenCategories(); }
  );
}

async function remAddCategory() {
  const name = String(prompt("新增分类名称：") || "").trim();
  if (!name) return;
  if (remCategoryList.includes(name)) { setStatus("分类已存在：" + name, "warn"); return; }
  remCategoryList.push(name);
  try {
    const token = await getToken();
    setStatus("正在保存分类…");
    await remSaveCategories(token);
    remFillCategorySelect();
    els.remCategory.value = name;
    remRenderHiddenCategories();
    setStatus("已新增分类：" + name, "ok");
  } catch (e) {
    remCategoryList = remCategoryList.filter((x) => x !== name);
    setStatus("分类保存失败：" + (e.message || e), "error");
  }
}

async function remHideCategory() {
  const label = els.remCategory.value;
  if (!label) { setStatus("请先选择要隐藏的分类。", "warn"); return; }
  if (label === REM_PROTECTED_CATEGORY) { setStatus("「" + REM_PROTECTED_CATEGORY + "」不能隐藏。", "warn"); return; }
  if (!confirm(`隐藏分类「${label}」？\n它将从下拉菜单中移除（已有记录仍会显示），可在「设置 → 管理隐藏分类」中恢复。`)) return;
  if (!remHiddenCategories.includes(label)) remHiddenCategories.push(label);
  try {
    const token = await getToken();
    setStatus("正在保存分类…");
    await remSaveCategories(token);
    remFillCategorySelect();
    remRenderHiddenCategories();
    setStatus("已隐藏分类：" + label, "ok");
  } catch (e) {
    remHiddenCategories = remHiddenCategories.filter((x) => x !== label);
    setStatus("分类保存失败：" + (e.message || e), "error");
  }
}

async function remRestoreCategory(label) {
  remHiddenCategories = remHiddenCategories.filter((x) => x !== label);
  try {
    const token = await getToken();
    setStatus("正在保存分类…");
    await remSaveCategories(token);
    remFillCategorySelect();
    remRenderHiddenCategories();
    setStatus("已恢复分类：" + label, "ok");
  } catch (e) {
    remHiddenCategories.push(label);
    setStatus("分类保存失败：" + (e.message || e), "error");
  }
}

function remRenderHiddenCategories() {
  if (!els.remCategoryHiddenList) return;
  els.remCategoryHiddenList.innerHTML = "";
  if (!remHiddenCategories.length) {
    els.remCategoryHiddenList.innerHTML = '<p class="muted">暂无隐藏的分类。</p>';
    return;
  }
  for (const label of remHiddenCategories.slice()) {
    const row = document.createElement("div");
    row.className = "hidden-row";
    const span = document.createElement("span");
    span.textContent = label;
    const actions = document.createElement("div");
    actions.className = "hidden-row-actions";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn btn-mini";
    btn.textContent = "恢复";
    btn.onclick = () => remRestoreCategory(label);
    actions.appendChild(btn);
    row.appendChild(span);
    row.appendChild(actions);
    els.remCategoryHiddenList.appendChild(row);
  }
}

function remApplyOp(list, op) {
  const out = list.slice();
  const idx = (id) => out.findIndex((r) => r.id === id);
  if (op.type === "delete") {
    const i = idx(op.id); if (i >= 0) out.splice(i, 1);
    return out;
  }
  const i = idx(op.rec.id);
  if (i >= 0) out[i] = op.rec; else out.push(op.rec);
  return out;
}

async function remLoad() {
  if (remindersLoaded) {
    remRenderImportantDates();
    return;
  }
  setStatus("正在载入提醒…");
  const token = await getToken();
  await xtResolveFolder(token);
  const r = await xtReadJson(token, REMINDERS_FILE);
  reminderRecords = (r.data && Array.isArray(r.data.records)) ? r.data.records : [];
  remEtag = r.etag;
  await remLoadSettings(token);
  await remLoadCategories(token);
  remindersLoaded = true;
  if (els.remEmail && els.remEditId && !els.remEditId.value && !els.remEmail.value) {
    els.remEmail.value = remPreferredEmails[remUserKey()] || "";
  }
  remRender();
  loadAccountEmails().catch(() => {});
  setStatus("已载入 " + reminderRecords.length + " 条提醒。", "ok", 2000);
}

async function remPersist(op) {
  setStatus("正在保存提醒…");
  const token = await getToken();
  remEtag = await xtWriteJson(
    token, REMINDERS_FILE, () => ({ records: reminderRecords }), remEtag,
    (fresh) => {
      const list = (fresh && Array.isArray(fresh.records)) ? fresh.records : [];
      reminderRecords = remApplyOp(list, op);
    },
    () => remRender()
  );
  setStatus("已保存。", "ok", 3000);
}

function remSwitchTab(name) {
  const tabs = {
    list: { panel: els.remTabList, btn: els.remTabListBtn },
    add: { panel: els.remTabAdd, btn: els.remTabAddBtn },
    settings: { panel: els.remTabSettings, btn: els.remTabSettingsBtn },
  };
  for (const k in tabs) {
    const active = k === name;
    if (tabs[k].panel) tabs[k].panel.classList.toggle("hidden", !active);
    if (tabs[k].btn) tabs[k].btn.classList.toggle("active", active);
  }
  if (name === "settings") remRenderHiddenCategories();
}

function remTodayLunar() {
  return ReminderDates.solarToLunar(...(() => {
    const p = ReminderDates.parseYmd(ReminderDates.todayYmd());
    return [p.y, p.m, p.d];
  })());
}

function remFillLunarSelects() {
  if (!els.remLunarMonth || !els.remLunarDay) return;
  if (!els.remLunarMonth.options.length) {
    for (let m = 1; m <= 12; m++) {
      const o = document.createElement("option");
      o.value = String(m);
      o.textContent = `${m} 月`;
      els.remLunarMonth.appendChild(o);
    }
    for (let d = 1; d <= 30; d++) {
      const o = document.createElement("option");
      o.value = String(d);
      o.textContent = `${d} 日`;
      els.remLunarDay.appendChild(o);
    }
  }
}

function remParseEmails(value) {
  const out = [];
  String(value || "").split(/[\s,，;；]+/).forEach((part) => {
    const email = part.trim();
    if (email && !out.includes(email)) out.push(email);
  });
  return out;
}

function remValidEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || "").trim());
}

function remAdvanceDaysFromForm() {
  const values = [];
  [30, 7, 3, 1, 0].forEach((n) => {
    const el = els[`remAdvance${n}`];
    if (el && el.checked) values.push(n);
  });
  values.sort((a, b) => b - a);
  return values.length ? values : [7, 1, 0];
}

function remSetAdvanceDays(value) {
  const days = ReminderDates.parseAdvanceDays(value);
  [30, 7, 3, 1, 0].forEach((n) => {
    const el = els[`remAdvance${n}`];
    if (el) el.checked = days.includes(n);
  });
}

function remDraftFromForm() {
  const calendar = els.remCalendar.value === "lunar" ? "lunar" : "solar";
  const repeat = els.remRepeat.value;
  return {
    calendar,
    date: els.remDate.value,
    lunarMonth: Number(els.remLunarMonth.value) || 1,
    lunarDay: Number(els.remLunarDay.value) || 1,
    lunarLeap: !!(els.remLunarLeap && els.remLunarLeap.checked),
    repeat: calendar === "lunar" && !["once", "yearly"].includes(repeat) ? "yearly" : repeat,
    repeatN: Number(els.remRepeatN.value) || 1,
    expireDate: els.remExpireEnable && els.remExpireEnable.checked && els.remExpireDate
      ? els.remExpireDate.value
      : "",
  };
}

function remSyncForm() {
  const isLunar = els.remCalendar.value === "lunar";
  els.remForm.classList.toggle("rem-lunar-active", isLunar);
  if (els.remSolarFields) els.remSolarFields.classList.toggle("hidden", isLunar);
  if (els.remLunarFields) els.remLunarFields.classList.toggle("hidden", !isLunar);
  if (els.remRepeat) {
    for (const opt of els.remRepeat.options) {
      if (["monthly", "weekly", "everyNDays", "everyNMonths"].includes(opt.value)) {
        opt.disabled = isLunar;
      }
    }
    if (isLunar && !["once", "yearly"].includes(els.remRepeat.value)) {
      els.remRepeat.value = "yearly";
    }
  }
  const repeat = els.remRepeat.value;
  if (els.remRepeatNWrap) {
    els.remRepeatNWrap.classList.toggle("hidden", !["everyNDays", "everyNMonths"].includes(repeat));
  }
  if (els.remDoneWrap) {
    els.remDoneWrap.classList.toggle("hidden", !els.remEditId.value);
  }
  if (els.remExpireDate) {
    const expireOn = !!(els.remExpireEnable && els.remExpireEnable.checked);
    els.remExpireDate.classList.toggle("hidden", !expireOn);
  }
  if (!els.remNextPreview) return;
  const draft = remDraftFromForm();
  const next = ReminderDates.nextOccurrence(draft);
  if (!next) {
    els.remNextPreview.textContent = "下次提醒：请填写有效日期";
    els.remNextPreview.className = "rem-next-preview muted";
    return;
  }
  if (next.expired) {
    els.remNextPreview.textContent = "下次提醒：已超过到期日，不再提醒";
    els.remNextPreview.className = "rem-next-preview rem-due-none";
    return;
  }
  els.remNextPreview.textContent = `下次提醒：${next.date} · ${ReminderDates.formatCountdown(next.daysUntil)}（${next.label}）`;
  els.remNextPreview.className = "rem-next-preview " + remCountdownClass(next.daysUntil);
}

function remCountdownClass(days) {
  if (!Number.isFinite(days)) return "rem-due-none";
  if (days < 0) return "rem-due-overdue";
  if (days <= 3) return "rem-due-soon";
  return "rem-due-ok";
}

function remResetForm() {
  if (!els.remForm) return;
  remFillLunarSelects();
  els.remForm.reset();
  els.remEditId.value = "";
  els.remDate.value = ReminderDates.todayYmd();
  const lunar = remTodayLunar();
  if (lunar) {
    els.remLunarMonth.value = String(lunar.month);
    els.remLunarDay.value = String(lunar.day);
    els.remLunarLeap.checked = false;
  }
  els.remCalendar.value = "solar";
  els.remRepeat.value = "once";
  els.remRepeatN.value = "1";
  remFillCategorySelect();
  els.remCategory.value = REM_PROTECTED_CATEGORY;
  els.remEmail.value = remPreferredEmails[remUserKey()] || "";
  if (els.remEmailRemember) els.remEmailRemember.checked = true;
  els.remWecom.checked = true;
  els.remDone.checked = false;
  els.remExpireEnable.checked = false;
  els.remExpireDate.value = "";
  els.remFormTitle.textContent = "添加提醒";
  els.remAddBtn.textContent = "保存提醒";
  hide(els.remCancelBtn);
  hide(els.remDeleteBtn);
  remSetAdvanceDays([7, 1, 0]);
  remSyncForm();
}

function remEdit(id) {
  const rec = reminderRecords.find((r) => r.id === id);
  if (!rec) return;
  remFillLunarSelects();
  els.remEditId.value = rec.id;
  els.remTitle.value = rec.title || "";
  const catLabel = remCategoryLabel(rec.category);
  remFillCategorySelect([catLabel]);
  els.remCategory.value = catLabel;
  els.remCalendar.value = rec.calendar === "lunar" ? "lunar" : "solar";
  els.remDate.value = rec.date || ReminderDates.todayYmd();
  if (rec.calendar === "lunar") {
    els.remLunarMonth.value = String(rec.lunarMonth || 1);
    els.remLunarDay.value = String(rec.lunarDay || 1);
    els.remLunarLeap.checked = !!rec.lunarLeap;
  }
  els.remRepeat.value = rec.repeat || "once";
  els.remRepeatN.value = String(rec.repeatN || 1);
  els.remEmail.value = (rec.emailTo || []).join(", ");
  els.remWecom.checked = !!rec.wecom;
  els.remNote.value = rec.note || "";
  els.remDone.checked = !!rec.done;
  els.remExpireEnable.checked = !!rec.expireDate;
  els.remExpireDate.value = rec.expireDate || "";
  remSetAdvanceDays(rec.advanceDays);
  els.remFormTitle.textContent = "编辑提醒";
  els.remAddBtn.textContent = "保存修改";
  show(els.remCancelBtn);
  show(els.remDeleteBtn);
  remSyncForm();
  remSwitchTab("add");
  els.remTitle.focus();
}

async function remOnSubmit(e) {
  if (e) e.preventDefault();
  if (!remindersLoaded) { setStatus("提醒数据尚未载入完成，请稍候再保存。", "warn"); return; }
  const title = els.remTitle.value.trim();
  if (!title) { setStatus("请填写提醒标题。", "warn"); return; }
  const calendar = els.remCalendar.value === "lunar" ? "lunar" : "solar";
  let repeat = els.remRepeat.value;
  if (calendar === "lunar" && !["once", "yearly"].includes(repeat)) repeat = "yearly";
  if (calendar === "solar" && !els.remDate.value) { setStatus("请选择日期。", "warn"); return; }
  if (calendar === "lunar" && (!els.remLunarMonth.value || !els.remLunarDay.value)) {
    setStatus("请选择农历月日。", "warn"); return;
  }
  const emailTo = remParseEmails(els.remEmail.value);
  const badEmail = emailTo.find((x) => !remValidEmail(x));
  if (badEmail) { setStatus("邮箱格式不正确：" + badEmail, "warn"); return; }
  const wecom = !!els.remWecom.checked;
  if (!emailTo.length && !wecom) {
    setStatus("请至少填写一个邮件收件人，或勾选企业微信。", "warn"); return;
  }
  const expireOn = !!els.remExpireEnable.checked;
  const expireDate = expireOn ? els.remExpireDate.value : "";
  if (expireOn && !expireDate) {
    setStatus("请选择到期日，或取消“设置到期日”。", "warn"); return;
  }
  const isNewReminder = !els.remEditId.value;
  if (isNewReminder && els.remCategory.value === REM_PROTECTED_CATEGORY) {
    const goChange = confirm("当前分类为「其他」，是否要修改分类？\n\n点击「确定」返回修改分类；点击「取消」仍以「其他」保存。");
    if (goChange) { els.remCategory.focus(); return; }
  }
  const repeatN = Math.max(1, Math.floor(Number(els.remRepeatN.value) || 1));
  const existing = reminderRecords.find((r) => r.id === els.remEditId.value);
  const rec = {
    id: els.remEditId.value || uuid(),
    title,
    category: els.remCategory.value || REM_PROTECTED_CATEGORY,
    calendar,
    date: calendar === "solar" ? els.remDate.value : "",
    lunarMonth: calendar === "lunar" ? Math.min(12, Math.max(1, Number(els.remLunarMonth.value))) : null,
    lunarDay: calendar === "lunar" ? Math.min(30, Math.max(1, Number(els.remLunarDay.value))) : null,
    lunarLeap: calendar === "lunar" ? !!els.remLunarLeap.checked : false,
    lunarYear: calendar === "lunar" && repeat === "once"
      ? (existing && existing.lunarYear) || (() => {
        const lunar = remTodayLunar();
        return lunar ? lunar.year : null;
      })()
      : null,
    repeat,
    repeatN: ["everyNDays", "everyNMonths"].includes(repeat) ? repeatN : null,
    advanceDays: remAdvanceDaysFromForm(),
    expireDate,
    emailTo,
    wecom,
    note: els.remNote.value.trim(),
    done: !!els.remDone.checked,
    createdBy: (existing && existing.createdBy) || (account && (account.name || account.username)) || "",
    modified: new Date().toISOString(),
  };
  const op = { type: "put", rec };
  const snap = reminderRecords.slice();
  reminderRecords = remApplyOp(reminderRecords, op);
  remRender();
  try {
    await remPersist(op);
    if (els.remEmailRemember && els.remEmailRemember.checked && emailTo.length) {
      remSavePreferredEmail(emailTo[0]).catch(() => {});
    }
    clearAuthRedirectState();
    remResetForm();
    remSwitchTab("list");
  } catch (err) {
    reminderRecords = snap;
    remRender();
    setStatus("保存失败：" + (err.message || err), "error");
  }
}

function remNotifyText(rec) {
  const parts = [];
  if (rec.emailTo && rec.emailTo.length) parts.push(`邮件 ${rec.emailTo.length}`);
  if (rec.wecom) parts.push("企业微信");
  return parts.length ? parts.join(" / ") : "—";
}

function remAdvanceText(rec) {
  const days = ReminderDates.parseAdvanceDays(rec.advanceDays);
  return days.map((n) => (n === 0 ? "当天" : `提前${n}天`)).join("、");
}

function remRender() {
  if (!els.remBody) return;
  const today = ReminderDates.todayYmd();
  const query = remSearchText.trim().toLowerCase();
  const rows = reminderRecords.map((rec) => ({
    rec,
    next: ReminderDates.nextOccurrence(rec, today),
  })).filter(({ rec, next }) => {
    if (!remShowDone && rec.done) return false;
    if (!query) return true;
    const hay = [rec.title, rec.note, remCategoryLabel(rec.category), next && next.date]
      .join(" ").toLowerCase();
    return hay.includes(query);
  });
  rows.sort((a, b) => {
    if (!!a.rec.done !== !!b.rec.done) return a.rec.done ? 1 : -1;
    const av = a.next ? a.next.daysUntil : 999999;
    const bv = b.next ? b.next.daysUntil : 999999;
    if (av !== bv) return av - bv;
    return String(a.rec.title || "").localeCompare(String(b.rec.title || ""), "zh");
  });

  if (els.remRecordCount) {
    const active = reminderRecords.filter((r) => !r.done).length;
    els.remRecordCount.textContent = `${active} 项待提醒 / 共 ${reminderRecords.length} 项`;
  }
  if (els.remEmptyHint) els.remEmptyHint.classList.toggle("hidden", rows.length !== 0);
  // Reflect active filter count on the sticky filter toggle.
  listFilterFor("rem", (query ? 1 : 0) + (remShowDone ? 1 : 0));
  els.remBody.innerHTML = "";
  for (const { rec, next } of rows) {
    const tr = document.createElement("tr");
    if (rec.done) tr.className = "rem-row-done";
    const countdown = rec.done
      ? '<span class="rem-due rem-due-done">不再提醒</span>'
      : (next
        ? (next.expired
          ? '<span class="rem-due rem-due-none">已到期</span>'
          : `<span class="rem-due ${remCountdownClass(next.daysUntil)}">${escapeHtml(ReminderDates.formatCountdown(next.daysUntil))}</span>`)
        : '<span class="rem-due rem-due-none">日期无效</span>');
    const nextDate = next
      ? `${escapeHtml(next.date)}${next.expired ? '<div class="rem-sub">超过到期日</div>' : (next.calendar === "lunar" ? `<div class="rem-sub">${escapeHtml(next.label)}</div>` : "")}`
      : "—";
    const titleHtml = `${escapeHtml(rec.title || "")}${rec.note ? `<div class="rem-sub">${escapeHtml(rec.note)}</div>` : ""}`;
    tr.innerHTML = `
      <td>${countdown}</td>
      <td>${titleHtml}</td>
      <td>${nextDate}</td>
      <td>${escapeHtml(remCategoryLabel(rec.category))}</td>
      <td>${escapeHtml(remAdvanceText(rec))}</td>
      <td>${escapeHtml(remNotifyText(rec))}</td>
      <td>
        <div class="rem-actions">
          <button type="button" class="btn btn-mini" data-rem-action="edit" data-rem-id="${escapeHtml(rec.id)}">编辑</button>
        </div>
      </td>`;
    els.remBody.appendChild(tr);
  }
}

function remRenderImportantDates() {
  if (!els.remImportantDates) return;
  const dates = ReminderDates.importantDates();
  els.remImportantDates.innerHTML = "";
  for (const item of dates) {
    const row = document.createElement("article");
    row.className = `rem-important-item rem-important-${item.kind}`;
    row.innerHTML = `
      <div class="rem-important-date">${escapeHtml(item.date)}</div>
      <div class="rem-important-name">${escapeHtml(item.name)}</div>
      <div class="rem-important-countdown">${escapeHtml(ReminderDates.formatWeeksDays(item.daysUntil))}</div>`;
    els.remImportantDates.appendChild(row);
  }
}

function remWireEvents() {
  remFillLunarSelects();
  remRenderImportantDates();
  els.remTabListBtn.onclick = () => { remRenderImportantDates(); remSwitchTab("list"); };
  els.remTabAddBtn.onclick = () => { remResetForm(); remSwitchTab("add"); };
  els.remTabSettingsBtn.onclick = () => remSwitchTab("settings");
  listFilterInit("rem");
  els.remForm.addEventListener("submit", remOnSubmit);
  els.remCancelBtn.onclick = () => { remResetForm(); remSwitchTab("list"); };
  els.remAddCategoryBtn.onclick = remAddCategory;
  els.remHideCategoryBtn.onclick = remHideCategory;
  els.remDeleteBtn.onclick = async () => {
    const id = els.remEditId.value;
    if (!id) return;
    const rec = reminderRecords.find((r) => r.id === id);
    if (!confirm("确定删除这条提醒？\n" + ((rec && rec.title) || ""))) return;
    const op = { type: "delete", id };
    const snap = reminderRecords.slice();
    reminderRecords = remApplyOp(reminderRecords, op);
    remRender();
    try {
      await remPersist(op);
      remResetForm();
      remSwitchTab("list");
    } catch (err) {
      reminderRecords = snap;
      remRender();
      setStatus("删除失败：" + (err.message || err), "error");
    }
  };
  els.remCalendar.onchange = remSyncForm;
  els.remRepeat.onchange = remSyncForm;
  [els.remDate, els.remLunarMonth, els.remLunarDay, els.remLunarLeap, els.remRepeatN, els.remExpireDate, els.remExpireEnable]
    .filter(Boolean)
    .forEach((el) => el.addEventListener("change", remSyncForm));
  if (els.remShowDone) els.remShowDone.onchange = () => { remShowDone = !!els.remShowDone.checked; remRender(); };
  if (els.remSearchInput) els.remSearchInput.addEventListener("input", () => { remSearchText = els.remSearchInput.value || ""; remRender(); });
  if (els.remEmail) {
    const ensureEmails = () => { if (!accountEmailsLoaded) loadAccountEmails().catch(() => {}); };
    els.remEmail.addEventListener("focus", ensureEmails);
    els.remEmail.addEventListener("touchend", ensureEmails, { passive: true });
  }
  if (els.remBody) {
    els.remBody.addEventListener("click", (ev) => {
      const btn = ev.target.closest("[data-rem-action]");
      if (!btn) return;
      const id = btn.getAttribute("data-rem-id");
      const action = btn.getAttribute("data-rem-action");
      if (action === "edit") remEdit(id);
    });
  }
}

/* --------------------------- Boot ---------------------------------------- */
const initializedModuleUI = new Set(["spending"]);
function ensureModuleUI(next) {
  if (initializedModuleUI.has(next)) return;
  switch (next) {
    case "income": incInitForm(); els.incFilterDate.value = todayStr(); break;
    case "stock": stkWireEvents(); stkInitForm(); stkFillFilters(); els.stkFilterDate.value = todayStr(); break;
    case "stocks": sbtWireEvents(); break;
    case "medical": medWireEvents(); medResetForm(); els.medFilterDate.value = todayStr(); break;
    case "celine": celWireEvents(); celResetForm(); els.celFilterDate.value = todayStr(); break;
    case "borrow": brwWireEvents(); brwResetForm(); if (els.brwFilterDate) els.brwFilterDate.value = todayStr(); break;
    case "invest": invWireEvents(); invResetForm(); els.invFilterDate.value = todayStr(); break;
    case "cards": svcWireEvents(); svcResetForm(); els.svcFilterDate.value = todayStr(); break;
    case "vehicle": vehWireEvents(); vehResetForm(); els.vehFilterDate.value = todayStr(); break;
    case "health": heaWireEvents(); hwResetForm(); hbResetForm(); hpResetForm(); els.hwFilterDate.value = todayStr(); els.hbFilterDate.value = todayStr(); break;
    case "blog": blogWireEvents(); blogResetForm(); forumWireEvents(); break;
    case "info": infoWireEvents(); break;
    case "podcast": podcastWireEvents(); podcastResetForm(); podcastSetTab("list"); break;
    case "travel": travelWireEvents(); break;
    case "reminders": remWireEvents(); remResetForm(); break;
    case "ai": chatWireEvents(); break;
    case "deepseek": deepSeekWireBridge(); break;
  }
  initializedModuleUI.add(next);
}
(async function boot() {
  window.StartupTiming?.mark("应用脚本执行");
  if (window.StartupTiming && !(await window.StartupTiming.stylesReady)) return;
  if (window.PageRefresh) window.PageRefresh.init({ hasUnsavedChanges: () => dirty });
  // A reload retries the whole startup without duplicating module event handlers.
  els.startupRetryBtn.onclick = () => window.location.reload();
  // Always wire up UI first so the page is usable and errors are visible.
  initCategoryDropdowns();
  resetForm();
  wireEvents();
  syncStickyNavOffsets();
  window.addEventListener("resize", syncStickyNavOffsets);
  els.filterDate.value = todayStr(); // show today's date instead of a blank box
  fillCatFilters();                  // populate 分类 filter dropdowns

  // incWireEvents also owns the global mode navigation.
  incWireEvents();
  // Comment reminders are global, even before the blog module is opened.
  els.commentReminderBtn.onclick = (e) => { e.stopPropagation(); els.commentReminderPanel.classList.toggle("hidden"); };
  document.addEventListener("click", (e) => { if (!els.commentReminderWrap.contains(e.target)) els.commentReminderPanel.classList.add("hidden"); });


  // Surface any uncaught errors to the status bar instead of failing silently.
  window.addEventListener("error", (e) => {
    setStatus("脚本错误：" + (e.message || e.error || e), "error");
  });
  window.addEventListener("unhandledrejection", (e) => {
    setStatus("操作失败：" + ((e.reason && e.reason.message) || e.reason || e), "error");
  });

  if (!CLIENT_ID || CLIENT_ID.startsWith("PASTE-")) {
    showStartupError("尚未配置 CLIENT_ID，请编辑 app.js。");
    return;
  }

  // Confirm the MSAL library actually loaded (local vendor file).
  if (typeof msal === "undefined" || !msal.PublicClientApplication) {
    showStartupError("登录组件未加载（msal-browser.min.js 缺失或被拦截）。");
    return;
  }

  try {
    window.StartupTiming?.mark("登录恢复开始");
    msalApp = new msal.PublicClientApplication(msalConfig);
    // MSAL v3 requires initialize() before any other call.
    if (typeof msalApp.initialize === "function") {
      await msalApp.initialize();
    }
  } catch (e) {
    showStartupError("登录初始化失败：" + (e.message || e));
    return;
  }

  // Handle redirect response (login or token) then restore existing session.
  let redirectResult = null;
  try {
    redirectResult = await msalApp.handleRedirectPromise();
  } catch (e) {
    showStartupError("登录状态恢复失败：" + (e.message || e));
    return;
  }
  if (redirectResult && redirectResult.account) {
    account = redirectResult.account;
    msalApp.setActiveAccount(account);
  } else {
    const accounts = msalApp.getAllAccounts();
    if (accounts.length > 0) {
      account = accounts[0];
      msalApp.setActiveAccount(account);
    }
  }
  window.StartupTiming?.mark("登录恢复完成");
  if (account) {
    try {
      // A cached account can outlive MSAL's 24-hour SPA refresh token. Validate
      // it before exposing forms so reauthentication happens before data entry.
      await getToken(account);
      await onSignedIn();
    } catch (e) {
      showStartupError("载入失败，请重试：" + (e.message || e));
    }
  } else {
    showLoginScreen();
  }
})().catch((e) => {
  showStartupError("启动失败，请重试：" + (e.message || e));
});

/* ========================================================================= *
 *                            MEDICAL  MODULE                                *
 *   看病 tracker. Records: {id,title,date,personal,insurance,total,note,     *
 *   createdBy,modified}. Title is free-text with a <datalist> autocomplete   *
 *   built from existing records. Stored in medical-records.json (same        *
 *   shared OneDrive folder). No meta file / no hidden-category management.    *
 * ========================================================================= */
let medicalRecords = [];
let medEtag = null;
let medicalLoaded = false;
let medDriveBase = null;
let medShowAll = false;
let medFilterOn = false;
let medTab = "list";
let medSearchText = "";
let medChartYearVal = null;

/* ------------------------- Medical Graph I/O ----------------------------- */
async function medResolveFolder(token) {
  if (medDriveBase) return;
  const sid = encodeShareUrl(MEDICAL_FOLDER_SHARE_URL);
  const res = await fetch(
    `${GRAPH}/shares/${sid}/driveItem?$select=id,parentReference`,
    { headers: { Authorization: "Bearer " + token } }
  );
  if (!res.ok) throw new Error("无法访问看病文件夹：" + res.status + " " + (await res.text()));
  const item = await res.json();
  const driveId = item.parentReference && item.parentReference.driveId;
  medDriveBase = `${GRAPH}/drives/${driveId}/items/${item.id}`;
}
function medFileUrls(name) {
  return {
    content: `${medDriveBase}:/${name}:/content`,
    meta: `${medDriveBase}:/${name}?$select=id,eTag`,
  };
}
async function medReadETag(token, name) {
  const { meta } = medFileUrls(name);
  const res = await fetch(meta, { headers: { Authorization: "Bearer " + token } });
  if (!res.ok) return null;
  const item = await res.json();
  return item.eTag || null;
}
async function medReadJson(token, name) {
  const { content } = medFileUrls(name);
  const res = await fetch(content, { headers: { Authorization: "Bearer " + token } });
  if (res.status === 404) return { data: null, etag: null, exists: false };
  if (!res.ok) throw new Error("载入失败(" + name + ")：" + res.status);
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  const etag = res.headers.get("ETag") || (await medReadETag(token, name));
  return { data, etag, exists: true };
}
async function medWriteJson(token, name, getData, etag, applyOnConflict) {
  const { content } = medFileUrls(name);
  for (let attempt = 0; attempt < 4; attempt++) {
    const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
    if (etag) headers["If-Match"] = etag;
    const data = getData();
    const body = "\uFEFF" + JSON.stringify(data);
    const res = await fetch(content, { method: "PUT", headers, body });
    if (res.ok) {
      const item = await res.json();
      return item.eTag || (await medReadETag(token, name));
    }
    if (res.status === 412 && applyOnConflict) {
      setStatus("有人同时更新了看病数据，正在合并…", "warn");
      const fresh = await medReadJson(token, name);
      applyOnConflict(fresh.data);
      etag = fresh.etag;
      medRender();
      continue;
    }
    throw new Error("保存失败(" + name + ")：" + res.status + " " + (await res.text()));
  }
  throw new Error("保存冲突，重试多次仍失败(" + name + ")。");
}

/* --------------------------- Medical load -------------------------------- */
async function medLoad() {
  if (medicalLoaded) return;
  setStatus("正在载入看病数据…");
  const token = await getToken();
  await medResolveFolder(token);
  const r = await medReadJson(token, MEDICAL_RECORDS_FILE);
  medicalRecords = (r.data && Array.isArray(r.data.records)) ? r.data.records : [];
  medEtag = r.etag;
  medicalLoaded = true;
  medRebuildDatalist();
  medRender();
  setStatus("已载入 " + medicalRecords.length + " 条看病记录。", "ok", 2000);
}

function medApplyOp(list, op) {
  const out = list.slice();
  const idx = (id) => out.findIndex((r) => r.id === id);
  if (op.type === "delete") {
    const i = idx(op.id); if (i >= 0) out.splice(i, 1);
    return out;
  }
  const i = idx(op.rec.id);
  if (i >= 0) out[i] = op.rec; else out.push(op.rec);
  return out;
}

async function medPersist(op) {
  setStatus("正在保存看病记录…");
  const token = await getToken();
  medEtag = await medWriteJson(
    token, MEDICAL_RECORDS_FILE, () => ({ records: medicalRecords }), medEtag,
    (fresh) => {
      const list = (fresh && Array.isArray(fresh.records)) ? fresh.records : [];
      medicalRecords = medApplyOp(list, op);
    }
  );
  setStatus("已保存。", "ok", 3000);
}

/* --------------------------- Medical form -------------------------------- */
function medNum(el) { const v = parseFloat(el.value); return isNaN(v) ? 0 : v; }

// 总计 = 个人支付 + 医保统筹支付 (read-only).
function medRecalc() {
  const t = medNum(els.medPersonal) + medNum(els.medInsurance);
  els.medTotal.value = t ? round2(t) : "";
}

// Distinct existing titles -> datalist autocomplete options.
function medRebuildDatalist() {
  const seen = new Set();
  const titles = [];
  for (const r of medicalRecords) {
    const t = (r.title || "").trim();
    if (t && !seen.has(t)) { seen.add(t); titles.push(t); }
  }
  titles.sort((a, b) => a.localeCompare(b, "zh"));
  els.medTitleList.innerHTML = "";
  for (const t of titles) {
    const o = document.createElement("option");
    o.value = t;
    els.medTitleList.appendChild(o);
  }
  // Distinct 看病人 -> rebuild the <select> (preserving current selection).
  medRebuildPersonOptions();
}

const MED_PERSON_CUSTOM = "__custom__";

// Rebuild the 看病人 dropdown: placeholder + distinct names + 自定义…
// Pass a value to force-select it (e.g. when editing).
function medRebuildPersonOptions(selected) {
  const cur = selected != null ? selected : els.medPerson.value;
  const pseen = new Set();
  const persons = [];
  for (const r of medicalRecords) {
    const p = (r.person || "").trim();
    if (p && !pseen.has(p)) { pseen.add(p); persons.push(p); }
  }
  persons.sort((a, b) => a.localeCompare(b, "zh"));

  els.medPerson.innerHTML = "";
  const ph = document.createElement("option");
  ph.value = ""; ph.textContent = "请选择看病人"; ph.disabled = true;
  els.medPerson.appendChild(ph);
  for (const p of persons) {
    const o = document.createElement("option");
    o.value = p; o.textContent = p;
    els.medPerson.appendChild(o);
  }
  const custom = document.createElement("option");
  custom.value = MED_PERSON_CUSTOM; custom.textContent = "＋ 自定义…";
  els.medPerson.appendChild(custom);

  // Restore selection when possible.
  if (cur && persons.includes(cur)) els.medPerson.value = cur;
  else if (cur === MED_PERSON_CUSTOM) els.medPerson.value = MED_PERSON_CUSTOM;
  else els.medPerson.value = "";
  medPersonOnChange();
}

// Effective 看病人 value (custom text when 自定义… is picked).
function medPersonValue() {
  return els.medPerson.value === MED_PERSON_CUSTOM
    ? els.medPersonCustom.value.trim()
    : els.medPerson.value.trim();
}

// Toggle the custom-name text box based on the dropdown selection.
function medPersonOnChange() {
  const on = els.medPerson.value === MED_PERSON_CUSTOM;
  els.medPersonCustom.classList.toggle("hidden", !on);
  if (on) els.medPersonCustom.focus();
  else els.medPersonCustom.value = "";
}

function medResetForm() {
  els.medForm.reset();
  els.medEditId.value = "";
  els.medPerson.value = "";
  els.medPersonCustom.value = "";
  els.medPersonCustom.classList.add("hidden");
  els.medDate.value = todayStr();
  els.medFormTitle.textContent = "添加看病记录";
  els.medAddBtn.textContent = "添加并保存";
  hide(els.medCancelBtn);
}

async function medOnSubmit(e) {
  e.preventDefault();
  if (!medicalLoaded) { setStatus("数据尚未载入完成，请稍候再保存。", "warn"); return; }
  const isEdit = !!els.medEditId.value;
  const personal = round2(medNum(els.medPersonal));
  const insurance = round2(medNum(els.medInsurance));
  const rec = {
     id: els.medEditId.value || uuid(),
      person: medPersonValue(),
     title: els.medTitle.value.trim(),
     date: els.medDate.value,
     personal: personal,
     insurance: insurance,
     total: round2(personal + insurance),
     note: els.medNote.value.trim(),
     createdBy: (account && (account.name || account.username)) || "",
     modified: new Date().toISOString(),
   };
   if (!rec.person) { setStatus("请填写看病人。", "warn"); return; }
   if (!rec.title) { setStatus("请填写事项。", "warn"); return; }
  if (!rec.date) { setStatus("请选择日期。", "warn"); return; }

  const snap = medicalRecords.slice();
  if (isEdit) {
    const i = medicalRecords.findIndex((r) => r.id === rec.id);
    if (i >= 0) { rec.createdBy = medicalRecords[i].createdBy || rec.createdBy; medicalRecords[i] = rec; }
    else medicalRecords.push(rec);
  } else {
    medicalRecords.push(rec);
  }
  els.medAddBtn.disabled = true;
  medRebuildDatalist();
  medRender();
  try {
    await medPersist(isEdit ? { type: "edit", rec } : { type: "add", rec });
    const synced = await medSyncSpending(rec, isEdit ? "edit" : "add");
    clearAuthRedirectState();
    medResetForm();
    if (synced) setStatus(isEdit ? "已保存修改。" : "已添加并保存。", "ok", 3000);
    else setStatus("看病已保存，但同步支出记录失败，请检查支出数据。", "warn", 6000);
  } catch (err) {
    medicalRecords = snap; medRebuildDatalist(); medRender();
    setStatus("保存出错：" + (err.message || err), "error");
  } finally {
    els.medAddBtn.disabled = false;
  }
}

function medStartEdit(id) {
  const r = medicalRecords.find((x) => x.id === id);
  if (!r) return;
   els.medEditId.value = r.id;
   medRebuildPersonOptions(r.person || "");
   els.medTitle.value = r.title || "";
  els.medDate.value = r.date;
  els.medPersonal.value = r.personal || "";
  els.medInsurance.value = r.insurance || "";
  els.medTotal.value = r.total || "";
  els.medNote.value = r.note || "";
  els.medFormTitle.textContent = "编辑看病记录";
  els.medAddBtn.textContent = "保存修改";
  show(els.medCancelBtn);
  medSwitchTab("add");
  window.scrollTo({ top: 0, behavior: "smooth" });
}

async function medDelete(id) {
  if (!medicalLoaded) { setStatus("数据尚未载入完成，请稍候再操作。", "warn"); return; }
  const r = medicalRecords.find((x) => x.id === id);
  if (!r) return;
  if (!confirm(`确定删除这条看病记录吗？\n${r.date} ${r.title} ${fmtAmount(r.total)}`)) return;
  const snap = medicalRecords.slice();
  medicalRecords = medicalRecords.filter((x) => x.id !== id);
  medRebuildDatalist();
  medRender();
  try {
    await medPersist({ type: "delete", id });
    await medSyncSpending(r, "delete");
  } catch (err) {
    medicalRecords = snap; medRebuildDatalist(); medRender();
    setStatus("删除失败：" + (err.message || err), "error");
  }
}

/* ------------- Medical -> Spending linkage (日常生活/看病/看病) ------------- */
// Each medical record mirrors ONE spending record: note = 看病人：事项,
// amount = 个人支付. Kept in sync on add/edit/delete. personal<=0 => no spend.
const MED_SPEND_CAT = { i: "日常生活", ii: "看病", iii: "看病" };
const medSpendId = (medId) => "med-" + medId;
const medSpendNote = (r) =>
  ((r.person || "").trim() ? (r.person || "").trim() + "：" : "") + (r.title || "").trim();

// Locate the linked spending record across both buckets.
function findSpendRecord(id) {
  let i = currentRecords.findIndex((x) => x.id === id);
  if (i >= 0) return { rec: currentRecords[i], hot: true };
  i = archiveRecords.findIndex((x) => x.id === id);
  if (i >= 0) return { rec: archiveRecords[i], hot: false };
  return null;
}

// Upsert / delete the spending record mirroring a medical record.
// Returns true on success (or no-op), false if the OneDrive save failed.
async function medSyncSpending(medRec, mode) {
  const id = medSpendId(medRec.id);
  const personal = Number(medRec.personal) || 0;
  const found = findSpendRecord(id);
  const cutoff = monthCutoff();

  const snapHot = currentRecords.slice();
  const snapCold = archiveRecords.slice();

  const rollback = () => { currentRecords = snapHot; archiveRecords = snapCold; syncRecords(); render(); };

  // Delete branch: explicit delete, or an edit that dropped 个人支付 to 0.
  if (mode === "delete" || personal <= 0) {
    if (!found) return true;
    if (found.hot) currentRecords = currentRecords.filter((x) => x.id !== id);
    else archiveRecords = archiveRecords.filter((x) => x.id !== id);
    syncRecords(); render();
    const ok = await persist({ type: "delete", id, wasHot: found.hot });
    if (!ok) rollback();
    return ok;
  }

  // Upsert branch (add / edit with 个人支付 > 0).
  const spendRec = {
    id: id,
    i_cat: MED_SPEND_CAT.i,
    ii_cat: MED_SPEND_CAT.ii,
    iii_cat: MED_SPEND_CAT.iii,
    amount: round2(personal),
    date: medRec.date,
    note: medSpendNote(medRec),
    createdBy: (found && found.rec.createdBy) || medRec.createdBy ||
               (account && (account.name || account.username)) || "",
    modified: new Date().toISOString(),
  };

  let op;
  if (found) {
    if (found.hot) currentRecords = currentRecords.filter((x) => x.id !== id);
    else archiveRecords = archiveRecords.filter((x) => x.id !== id);
    op = { type: "edit", rec: spendRec, wasHot: found.hot };
  } else {
    op = { type: "add", rec: spendRec };
  }
  (isHotDate(spendRec.date, cutoff) ? currentRecords : archiveRecords).push(spendRec);
  syncRecords(); render();
  const ok = await persist(op);
  if (!ok) rollback();
  return ok;
}

/* --------------------------- Medical table ------------------------------- */
function medRender() {
  const monthFilter = medFilterOn && els.medFilterDate ? els.medFilterDate.value.slice(0, 7) : "";
  const q = medSearchText.trim().toLowerCase();
  let sorted = [...medicalRecords].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  if (q) {
    sorted = sorted.filter((r) =>
      (r.person || "").toLowerCase().includes(q) ||
      (r.title || "").toLowerCase().includes(q) || (r.note || "").toLowerCase().includes(q));
  }
  let view, limited = false;
  if (monthFilter) view = sorted.filter((r) => (r.date || "").slice(0, 7) === monthFilter);
  else if (medShowAll || q) view = sorted;
  else { view = sorted.slice(0, PAGE_LIMIT); limited = sorted.length > PAGE_LIMIT; }

  els.medBody.innerHTML = "";
  let prevDate = null, dateBand = 0;
  for (const r of view) {
    if (r.date !== prevDate) { if (prevDate !== null) dateBand ^= 1; prevDate = r.date; }
    const tr = document.createElement("tr");
    tr.className = dateBand ? "date-band-b" : "date-band-a";
    tr.dataset.date = r.date || "";
    tr.innerHTML = `
      <td>${escapeHtml(r.date)}</td>
      <td>${escapeHtml(r.person || "")}</td>
      <td>${escapeHtml(r.title)}</td>
      <td class="num">${fmtAmount(r.personal)}</td>
      <td class="num">${fmtAmount(r.insurance)}</td>
      <td class="num strong">${fmtAmount(r.total)}</td>
      <td>${escapeHtml(r.note || "")}</td>
      <td class="actions"></td>`;
    const actions = tr.querySelector(".actions");
    const editB = document.createElement("button");
    editB.className = "btn btn-mini"; editB.textContent = "编辑";
    editB.onclick = () => medStartEdit(r.id);
    const delB = document.createElement("button");
    delB.className = "btn btn-mini btn-danger"; delB.textContent = "删除";
    delB.onclick = () => medDelete(r.id);
    actions.appendChild(editB); actions.appendChild(delB);
    els.medBody.appendChild(tr);
  }

  const total = medicalRecords.length;
  const sum = view.reduce((s, r) => s + (Number(r.total) || 0), 0);
  const anyFilter = !!monthFilter || !!q;
  if (anyFilter) els.medRecordCount.textContent = `${view.length} 条，总计合计 ${fmtAmount(sum)}`;
  else if (medShowAll) els.medRecordCount.textContent = `显示全部 ${total} 条`;
  else els.medRecordCount.textContent = limited ? `显示最近 ${view.length} 条（共 ${total} 条）` : `共 ${total} 条`;

  els.medClearFilterBtn.classList.toggle("hidden", !anyFilter);
  els.medShowAllBtn.classList.toggle("hidden", anyFilter || (!limited && !medShowAll));
  els.medShowAllBtn.textContent = medShowAll ? "显示50条" : "显示全部";
  // Reflect active filter count on the sticky filter toggle.
  listFilterFor("med", (monthFilter ? 1 : 0) + (q ? 1 : 0));
  els.medEmptyHint.classList.toggle("hidden", view.length !== 0);
}

/* --------------------------- Medical charts ------------------------------ */
// Fixed two-series stacked chart: 个人支付 / 医保统筹.
const MED_SERIES = [
  { key: "personal", name: "个人支付", color: "#E66C37" },
  { key: "insurance", name: "医保统筹", color: "#118DFF" },
];
// Palette for per-person bars (cycled by descending total).
const MED_PERSON_COLORS = [
  "#118DFF", "#E66C37", "#12B76A", "#9B51E0", "#F2994A",
  "#EB5757", "#2D9CDB", "#6FCF97", "#BB6BD9", "#F2C94C",
];
function medYears() {
  const s = new Set();
  for (const r of medicalRecords) if (r.date && r.date.length >= 4) s.add(r.date.slice(0, 4));
  return [...s].sort().reverse();
}

function medRenderChart() {
  const years = medYears();
  const cur = String(new Date().getFullYear());
  if (!medChartYearVal) medChartYearVal = years.includes(cur) ? cur : (years[0] || cur);
  els.medChartYear.innerHTML = "";
  for (const y of years) {
    const o = document.createElement("option");
    o.value = y; o.textContent = y + " 年"; if (y === medChartYearVal) o.selected = true;
    els.medChartYear.appendChild(o);
  }

  const year = medChartYearVal;
  const rows = medicalRecords.filter((r) => r.date && r.date.slice(0, 4) === year);
  const monthTotals = new Array(12).fill(0);
  const seriesTotals = { personal: 0, insurance: 0 };
  const monthSeries = Array.from({ length: 12 }, () => ({ personal: 0, insurance: 0 }));
  const personTotals = new Map();
  for (const r of rows) {
    const mi = parseInt(r.date.slice(5, 7), 10) - 1;
    if (mi < 0 || mi > 11) continue;
    const p = Number(r.personal) || 0;
    const ins = Number(r.insurance) || 0;
    monthTotals[mi] += p + ins;
    seriesTotals.personal += p;
    seriesTotals.insurance += ins;
    monthSeries[mi].personal += p;
    monthSeries[mi].insurance += ins;
    const who = (r.person || "").trim() || "未填写";
    personTotals.set(who, (personTotals.get(who) || 0) + p + ins);
  }
  const grand = monthTotals.reduce((a, b) => a + b, 0);
  els.medChartTitle.textContent = year + " 年度看病支出";
  els.medChartTotal.textContent = fmtAmount(grand);

  const has = grand > 0;
  els.medChartEmpty.classList.toggle("hidden", has);
  if (!has) {
    els.medWaterfall.innerHTML = ""; els.medMonthBars.innerHTML = "";
    els.medCatLegend.innerHTML = ""; els.medPersonBars.innerHTML = ""; els.medPersonLegend.innerHTML = "";
    return;
  }

  medBuildWaterfall(monthTotals, grand);
  medBuildMonthBars(monthTotals, monthSeries);
  medBuildLegend(seriesTotals);
  medBuildPersonBars(personTotals, grand);
}

function medBuildWaterfall(monthTotals, grand) {
  const max = grand || 1;
  els.medWaterfall.innerHTML = "";
  let run = 0;
  for (let m = 0; m < 12; m++) {
    const v = monthTotals[m];
    const basePct = (run / max) * 100;
    const fillPct = (v / max) * 100;
    const topPct = basePct + fillPct;
    const col = document.createElement("div");
    col.className = "wf-col";
    const connector = (m > 0 && v)
      ? `<div class="wf-connector" style="bottom:${basePct}%"></div>` : "";
    col.innerHTML =
      `<div class="wf-track">` +
        connector +
        (v ? `<div class="wf-fill" style="bottom:${basePct}%;height:${fillPct}%"></div>` : "") +
        (v ? `<div class="wf-val" style="bottom:${topPct}%">${fmtInt(v)}</div>` : "") +
      `</div>` +
      `<div class="wf-name">${MONTH_LABELS[m]}</div>`;
    run += v;
    els.medWaterfall.appendChild(col);
  }
  const tot = document.createElement("div");
  tot.className = "wf-col wf-total";
  tot.innerHTML =
    `<div class="wf-track">` +
      `<div class="wf-fill total" style="bottom:0;height:100%"></div>` +
      `<div class="wf-val" style="bottom:100%">${fmtInt(grand)}</div>` +
    `</div>` +
    `<div class="wf-name">合计</div>`;
  els.medWaterfall.appendChild(tot);
}

function medBuildMonthBars(monthTotals, monthSeries) {
  const max = Math.max(...monthTotals, 1);
  const TRACK_PX = 190;
  els.medMonthBars.innerHTML = "";
  for (let m = 0; m < 12; m++) {
    const total = monthTotals[m];
    const col = document.createElement("div");
    col.className = "mb-col";
    let inner = "";
    for (const s of MED_SERIES) {
      const val = monthSeries[m][s.key];
      if (!val) continue;
      const h = (val / max) * 100;
      const px = (val / max) * TRACK_PX;
      const label = px >= 16 ? `<span class="mb-seg-label">${fmtInt(val)}</span>` : "";
      inner += `<div class="mb-seg" style="height:${h}%;background:${s.color}" title="${escapeHtml(s.name)}：${fmtInt(val)}">${label}</div>`;
    }
    col.innerHTML =
      `<div class="mb-val">${total ? fmtInt(total) : ""}</div>` +
      `<div class="mb-track">${inner}</div>` +
      `<div class="mb-name">${MONTH_LABELS[m]}</div>`;
    els.medMonthBars.appendChild(col);
  }
}

function medBuildLegend(seriesTotals) {
  els.medCatLegend.innerHTML = "";
  for (const s of MED_SERIES) {
    const row = document.createElement("div");
    row.className = "legend-row";
    row.innerHTML =
      `<span class="legend-dot" style="background:${s.color}"></span>` +
      `<span class="legend-name">${escapeHtml(s.name)}</span>` +
      `<span class="legend-val">${fmtInt(seriesTotals[s.key])}</span>`;
    els.medCatLegend.appendChild(row);
  }
}

function medBuildPersonBars(personTotals, grand) {
  const list = [...personTotals.entries()].sort((a, b) => b[1] - a[1]);
  const max = list.length ? list[0][1] : 1;
  els.medPersonBars.innerHTML = "";
  els.medPersonLegend.innerHTML = "";
  list.forEach(([name, val], i) => {
    const color = MED_PERSON_COLORS[i % MED_PERSON_COLORS.length];
    const pct = grand > 0 ? (val / grand) * 100 : 0;
    const w = max > 0 ? (val / max) * 100 : 0;
    const row = document.createElement("div");
    row.className = "pb-row";
    row.innerHTML =
      `<div class="pb-name" title="${escapeHtml(name)}">${escapeHtml(name)}</div>` +
      `<div class="pb-track"><div class="pb-fill" style="width:${w}%;background:${color}"></div></div>` +
      `<div class="pb-val">${fmtInt(val)}<span class="pb-pct">${pct.toFixed(1)}%</span></div>`;
    els.medPersonBars.appendChild(row);
    const lg = document.createElement("div");
    lg.className = "legend-row";
    lg.innerHTML =
      `<span class="legend-dot" style="background:${color}"></span>` +
      `<span class="legend-name">${escapeHtml(name)}</span>` +
      `<span class="legend-val">${fmtInt(val)}</span>`;
    els.medPersonLegend.appendChild(lg);
  });
}

/* --------------------------- Medical tabs -------------------------------- */
function medSwitchTab(name) {
  medTab = name;
  const tabs = {
    add: { panel: els.medTabAdd, btn: els.medTabAddBtn },
    list: { panel: els.medTabList, btn: els.medTabListBtn },
    chart: { panel: els.medTabChart, btn: els.medTabChartBtn },
  };
  for (const k in tabs) {
    const active = k === name;
    if (tabs[k].panel) tabs[k].panel.classList.toggle("hidden", !active);
    if (tabs[k].btn) tabs[k].btn.classList.toggle("active", active);
  }
  if (name === "chart") medRenderChart();
}

function medWireEvents() {
  els.medTabAddBtn.onclick = () => medSwitchTab("add");
  els.medTabListBtn.onclick = () => medSwitchTab("list");
  els.medTabChartBtn.onclick = () => medSwitchTab("chart");
  listFilterInit("med");

  els.medForm.addEventListener("submit", medOnSubmit);
  els.medCancelBtn.onclick = medResetForm;

   ["medPersonal", "medInsurance"].forEach((k) => els[k].addEventListener("input", medRecalc));
   els.medPerson.addEventListener("change", medPersonOnChange);

  els.medFilterDate.addEventListener("change", () => {
    medFilterOn = true; medShowAll = false;
    medRender();
    els.medFilterDate.blur();
  });
  els.medSearchInput.addEventListener("input", () => { medSearchText = els.medSearchInput.value; medRender(); });
  els.medClearFilterBtn.onclick = () => {
    medFilterOn = false; medSearchText = ""; els.medSearchInput.value = "";
    els.medFilterDate.value = todayStr(); medRender();
  };
  els.medShowAllBtn.onclick = () => { medShowAll = !medShowAll; medRender(); };
  els.medChartYear.onchange = () => { medChartYearVal = els.medChartYear.value; medRenderChart(); };
}

/* ========================================================================= *
 *        FEISHU MAIL -> WECOM: ignore-sender settings (OneDrive + KV)       *
 *   Editable copy: feishu-mail-settings.json in the shared extra folder.    *
 *   Private Worker mirror: KV (FEISHU_MAIL_KV) via api.cnmas.top.           *
 * ========================================================================= */
let feishuMailIgnore = [];
let feishuMailSettingsEtag = null;
let feishuMailSettingsLoaded = false;
let feishuMailSettingsSaving = false;

function feishuMailNormalizeRule(value) {
  const rule = String(value || "").trim().toLowerCase();
  if (!rule || rule.length > 254) return "";
  if (rule.startsWith("@")) {
    return /^@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/.test(rule) ? rule : "";
  }
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rule) ? rule : "";
}
function feishuMailNormalizeList(list) {
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    const rule = feishuMailNormalizeRule(item);
    if (rule && !out.includes(rule)) out.push(rule);
  }
  return out;
}
function feishuMailSetIgnoreStatus(text, kind) {
  if (!els.feishuIgnoreStatus) return;
  els.feishuIgnoreStatus.textContent = text || "";
  els.feishuIgnoreStatus.classList.toggle("error", kind === "error");
  els.feishuIgnoreStatus.classList.toggle("ok", kind === "ok");
}
function renderFeishuIgnoreList() {
  if (!els.feishuIgnoreList) return;
  els.feishuIgnoreList.innerHTML = "";
  if (!feishuMailIgnore.length) {
    els.feishuIgnoreList.innerHTML = '<p class="muted">暂无忽略的发件人。</p>';
    return;
  }
  for (const rule of feishuMailIgnore) {
    const row = document.createElement("div");
    row.className = "hidden-row";
    const span = document.createElement("span");
    span.textContent = rule;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn btn-mini";
    btn.textContent = "删除";
    btn.disabled = feishuMailSettingsSaving;
    btn.onclick = () => removeFeishuMailIgnore(rule);
    row.appendChild(span);
    row.appendChild(btn);
    els.feishuIgnoreList.appendChild(row);
  }
}
async function feishuMailSyncWorker(token, list) {
  const res = await fetch(CHAT_API_URL + "/feishu-mail-settings", {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ ignore_senders: list }),
  });
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  if (!res.ok || !data || !data.ok) {
    throw new Error((data && (data.error || data.message)) || ("同步失败：" + res.status));
  }
  return feishuMailNormalizeList(data.ignore_senders);
}
async function loadFeishuMailSettings(token) {
  if (feishuMailSettingsLoaded) return;
  try {
    await xtResolveFolder(token);
    const r = await xtReadJson(token, FEISHU_MAIL_SETTINGS_FILE);
    feishuMailSettingsEtag = r.etag;
    if (r.data && Array.isArray(r.data.ignore_senders)) {
      feishuMailIgnore = feishuMailNormalizeList(r.data.ignore_senders);
      feishuMailSettingsLoaded = true;
    } else {
      // First run: seed from the Worker's KV mirror so existing ignores carry
      // over, then write the seeded copy into OneDrive.
      feishuMailIgnore = [];
      try {
        const res = await fetch(CHAT_API_URL + "/feishu-mail-settings", {
          headers: { Authorization: "Bearer " + token },
          cache: "no-store",
        });
        const data = res.ok ? await res.json() : null;
        feishuMailIgnore = feishuMailNormalizeList(data && data.ignore_senders);
      } catch (e) { console.warn("feishu mail settings seed:", e); }
      feishuMailSettingsLoaded = true;
      if (feishuMailIgnore.length) {
        try {
          feishuMailSettingsEtag = await xtWriteJson(
            token, FEISHU_MAIL_SETTINGS_FILE,
            () => ({ version: 1, ignore_senders: feishuMailIgnore, updatedAt: new Date().toISOString() }),
            feishuMailSettingsEtag);
        } catch (e) { console.warn("feishu mail settings seed write:", e); }
      }
    }
    renderFeishuIgnoreList();
    feishuMailSetIgnoreStatus("");
  } catch (e) {
    console.warn("feishu mail settings:", e);
    renderFeishuIgnoreList();
    feishuMailSetIgnoreStatus("忽略列表载入失败：" + (e.message || e), "error");
  }
}
function feishuMailLoadSilently() {
  getToken().then(loadFeishuMailSettings).catch((e) => console.warn("feishu mail settings:", e));
}
async function saveFeishuMailIgnoreList(nextList) {
  if (feishuMailSettingsSaving) return;
  feishuMailSettingsSaving = true;
  renderFeishuIgnoreList();
  feishuMailSetIgnoreStatus("正在保存…");
  const token = await getToken();
  try {
    await xtResolveFolder(token);
    const list = feishuMailNormalizeList(nextList);
    feishuMailSettingsEtag = await xtWriteJson(
      token, FEISHU_MAIL_SETTINGS_FILE,
      () => ({ version: 1, ignore_senders: list, updatedAt: new Date().toISOString() }),
      feishuMailSettingsEtag,
      (fresh) => {
        if (fresh && Array.isArray(fresh.ignore_senders)) {
          feishuMailIgnore = feishuMailNormalizeList(fresh.ignore_senders);
        }
      });
    feishuMailIgnore = list;
    renderFeishuIgnoreList();
    try {
      feishuMailIgnore = await feishuMailSyncWorker(token, list);
      renderFeishuIgnoreList();
      feishuMailSetIgnoreStatus("已保存并同步到通知服务。", "ok");
    } catch (syncErr) {
      feishuMailSetIgnoreStatus(
        "已保存到 OneDrive，但通知服务同步失败：" + (syncErr.message || syncErr), "error");
    }
  } catch (e) {
    feishuMailSetIgnoreStatus("保存失败：" + (e.message || e), "error");
  } finally {
    feishuMailSettingsSaving = false;
    renderFeishuIgnoreList();
  }
}
async function addFeishuMailIgnore() {
  if (!els.feishuIgnoreInput) return;
  const rule = feishuMailNormalizeRule(els.feishuIgnoreInput.value);
  if (!rule) {
    feishuMailSetIgnoreStatus("请输入正确的邮箱（如 a@b.com）或域名（如 @example.com）。", "error");
    return;
  }
  if (feishuMailIgnore.includes(rule)) {
    feishuMailSetIgnoreStatus("该发件人已在忽略列表中。", "error");
    return;
  }
  els.feishuIgnoreInput.value = "";
  await saveFeishuMailIgnoreList(feishuMailIgnore.concat(rule));
}
async function removeFeishuMailIgnore(rule) {
  await saveFeishuMailIgnoreList(feishuMailIgnore.filter((item) => item !== rule));
}
function wireFeishuMailSettings() {
  if (!els.feishuIgnoreAddBtn) return;
  els.feishuIgnoreAddBtn.onclick = addFeishuMailIgnore;
  els.feishuIgnoreInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); addFeishuMailIgnore(); }
  });
}

/* ========================================================================= *
 *              GENERIC EXTRA-FOLDER GRAPH I/O (xt*)                          *
 *   Reusable Graph read/write helpers keyed by filename, backed by the      *
 *   single shared "extra modules" folder. Reused by all new modules.        *
 * ========================================================================= */
let xtDriveBase = "";

async function xtResolveFolder(token) {
  if (xtDriveBase) return;
  const sid = encodeShareUrl(EXTRA_FOLDER_SHARE_URL);
  const res = await fetch(
    `${GRAPH}/shares/${sid}/driveItem?$select=id,parentReference`,
    { headers: { Authorization: "Bearer " + token } }
  );
  if (!res.ok) throw new Error("无法访问数据文件夹：" + res.status + " " + (await res.text()));
  const item = await res.json();
  const driveId = item.parentReference && item.parentReference.driveId;
  xtDriveBase = `${GRAPH}/drives/${driveId}/items/${item.id}`;
}
function xtFileUrls(name) {
  return {
    content: `${xtDriveBase}:/${name}:/content`,
    meta: `${xtDriveBase}:/${name}?$select=id,eTag`,
  };
}
async function xtReadETag(token, name) {
  const { meta } = xtFileUrls(name);
  const res = await fetch(meta, { headers: { Authorization: "Bearer " + token } });
  if (!res.ok) return null;
  const item = await res.json();
  return item.eTag || null;
}
async function xtReadJson(token, name) {
  const { content } = xtFileUrls(name);
  const res = await fetch(content, { headers: { Authorization: "Bearer " + token } });
  if (res.status === 404) return { data: null, etag: null, exists: false };
  if (!res.ok) throw new Error("载入失败(" + name + ")：" + res.status);
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  const etag = res.headers.get("ETag") || (await xtReadETag(token, name));
  return { data, etag, exists: true };
}
async function xtWriteJson(token, name, getData, etag, applyOnConflict, onMerge) {
  const { content } = xtFileUrls(name);
  for (let attempt = 0; attempt < 4; attempt++) {
    const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
    if (etag) headers["If-Match"] = etag;
    const body = "\uFEFF" + JSON.stringify(getData());
    const res = await fetch(content, { method: "PUT", headers, body });
    if (res.ok) {
      const item = await res.json();
      return item.eTag || (await xtReadETag(token, name));
    }
    if (res.status === 412 && applyOnConflict) {
      setStatus("有人同时更新了数据，正在合并…", "warn");
      const fresh = await xtReadJson(token, name);
      applyOnConflict(fresh.data);
      etag = fresh.etag;
      if (onMerge) onMerge();
      continue;
    }
    throw new Error("保存失败(" + name + ")：" + res.status + " " + (await res.text()));
  }
  throw new Error("保存冲突，重试多次仍失败(" + name + ")。");
}

/* -------- Excel-friendly CSV mirror of stock-records.json --------------- */
// Every save (add/edit/delete) also rewrites stock-records.csv so the data can
// be opened directly in Excel. It's a derived file: always fully regenerated
// from stockRecords and overwritten (no If-Match — only this writer touches it).
function stkCsvCell(v) {
  const s = (v === null || v === undefined) ? "" : String(v);
  // Quote fields containing comma, quote, CR or LF; escape embedded quotes.
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function stkBuildCsv() {
  const headers = [
    "日期", "代码名称", "账户", "虚拟子账户", "价格", "股数", "汇率",
    "成交金额", "佣金", "印花税", "过户费", "总金额", "收益规则版本", "记录人", "修改时间",
  ];
  const rows = stockRecords.slice().sort((a, b) =>
    String(a.date || "").localeCompare(String(b.date || "")));
  const lines = [headers.map(stkCsvCell).join(",")];
  for (const r of rows) {
    lines.push([
      r.date, r.code, r.account, stkSubAccountLabel(r.subAccountId), r.price, r.shares, r.fx,
      r.amount, r.commission, r.stampTax, r.transferFee, stkRecordTotal(r),
      r.realizationVersion || 1, r.createdBy, r.modified,
    ].map(stkCsvCell).join(","));
  }
  // Leading BOM so Excel reads the UTF-8 Chinese correctly.
  return "\uFEFF" + lines.join("\r\n") + "\r\n";
}
async function stkWriteExport(token) {
  const { content } = stkFileUrls(STOCK_CSV_FILE);
  const res = await fetch(content, {
    method: "PUT",
    headers: { Authorization: "Bearer " + token, "Content-Type": "text/csv" },
    body: stkBuildCsv(),
  });
  if (!res.ok) {
    throw new Error("导出 CSV 失败：" + res.status + " " + (await res.text()));
  }
}

/* ========================================================================= *
 *                       CELINE 收入 MODULE (cel*)                            *
 *   Simple signed CRUD+chart. Record: {id,date,amount,note,createdBy,       *
 *   modified}. amount>0 = 收入, amount<0 = 支出. celine-income.json.         *
 * ========================================================================= */
let celineRecords = [];
let celEtag = null;
let celineLoaded = false;
let celShowAll = false;
let celFilterOn = false;
let celTab = "list";
let celSearchText = "";
let celChartYearVal = null;

async function celLoad() {
  if (celineLoaded) return;
  setStatus("正在载入 Celine 存钱罐数据…");
  const token = await getToken();
  await xtResolveFolder(token);
  const r = await xtReadJson(token, CELINE_INCOME_FILE);
  celineRecords = (r.data && Array.isArray(r.data.records)) ? r.data.records : [];
  celEtag = r.etag;
  celineLoaded = true;
  celRender();
  setStatus("已载入 " + celineRecords.length + " 条记录。", "ok", 2000);
}

function celApplyOp(list, op) {
  const out = list.slice();
  const idx = (id) => out.findIndex((r) => r.id === id);
  if (op.type === "delete") {
    const i = idx(op.id); if (i >= 0) out.splice(i, 1);
    return out;
  }
  const i = idx(op.rec.id);
  if (i >= 0) out[i] = op.rec; else out.push(op.rec);
  return out;
}

async function celPersist(op) {
  setStatus("正在保存记录…");
  const token = await getToken();
  celEtag = await xtWriteJson(
    token, CELINE_INCOME_FILE, () => ({ records: celineRecords }), celEtag,
    (fresh) => {
      const list = (fresh && Array.isArray(fresh.records)) ? fresh.records : [];
      celineRecords = celApplyOp(list, op);
    },
    () => celRender()
  );
  setStatus("已保存。", "ok", 3000);
}

/* --------------------------- Celine form --------------------------------- */
function celResetForm() {
  els.celForm.reset();
  els.celEditId.value = "";
  els.celType.value = "income";
  els.celDate.value = todayStr();
  els.celFormTitle.textContent = "添加记录";
  els.celAddBtn.textContent = "添加并保存";
  hide(els.celCancelBtn);
}

async function celOnSubmit(e) {
  e.preventDefault();
  if (!celineLoaded) { setStatus("数据尚未载入完成，请稍候再保存。", "warn"); return; }
  const isEdit = !!els.celEditId.value;
  const mag = Math.abs(parseFloat(els.celAmount.value));
  if (isNaN(mag) || mag === 0) { setStatus("请输入金额。", "warn"); return; }
  const signed = els.celType.value === "spend" ? -mag : mag;
  const rec = {
    id: els.celEditId.value || uuid(),
    date: els.celDate.value,
    amount: round2(signed),
    note: els.celNote.value.trim(),
    createdBy: (account && (account.name || account.username)) || "",
    modified: new Date().toISOString(),
  };
  if (!rec.date) { setStatus("请选择日期。", "warn"); return; }

  const snap = celineRecords.slice();
  if (isEdit) {
    const i = celineRecords.findIndex((r) => r.id === rec.id);
    if (i >= 0) { rec.createdBy = celineRecords[i].createdBy || rec.createdBy; celineRecords[i] = rec; }
    else celineRecords.push(rec);
  } else {
    celineRecords.push(rec);
  }
  els.celAddBtn.disabled = true;
  celRender();
  try {
    await celPersist(isEdit ? { type: "edit", rec } : { type: "add", rec });
    clearAuthRedirectState();
    celResetForm();
    setStatus(isEdit ? "已保存修改。" : "已添加并保存。", "ok", 3000);
  } catch (err) {
    celineRecords = snap; celRender();
    setStatus("保存出错：" + (err.message || err), "error");
  } finally {
    els.celAddBtn.disabled = false;
  }
}

// Auto-deposit half of a 南京人才安居 subsidy's 实际收入 into the piggy bank.
// One-time on income add (not linked to later edits/deletes). Loads Celine data
// first so the write carries the real eTag + full record set (a null-eTag PUT
// would overwrite existing records).
async function maybeAddCelineSubsidy(incRec) {
  if (!incRec || incRec.title !== NANJING_SUBSIDY_TITLE) return;
  const half = round2((Number(incRec.netAmount) || 0) / 2);
  if (half <= 0) return;
  try {
    if (!celineLoaded) await celLoad();
    const ym = (incRec.date || todayStr()).slice(0, 7);
    const rec = {
      id: uuid(),
      date: incRec.date || todayStr(),
      amount: half,
      note: `南京人才安居补贴 一半 (${ym})`,
      createdBy: (account && (account.name || account.username)) || "",
      modified: new Date().toISOString(),
    };
    celineRecords.push(rec);
    celRender();
    await celPersist({ type: "add", rec });
    setStatus(`已将 ${fmtAmount(half)} 存入 Celine 存钱罐。`, "ok", 4000);
  } catch (err) {
    setStatus("存钱罐自动记账失败：" + (err.message || err), "warn");
  }
}

function celStartEdit(id) {
  const r = celineRecords.find((x) => x.id === id);
  if (!r) return;
  const amt = Number(r.amount) || 0;
  els.celEditId.value = r.id;
  els.celDate.value = r.date;
  els.celType.value = amt < 0 ? "spend" : "income";
  els.celAmount.value = Math.abs(amt);
  els.celNote.value = r.note || "";
  els.celFormTitle.textContent = "编辑记录";
  els.celAddBtn.textContent = "保存修改";
  show(els.celCancelBtn);
  celSwitchTab("add");
  window.scrollTo({ top: 0, behavior: "smooth" });
}

async function celDelete(id) {
  if (!celineLoaded) { setStatus("数据尚未载入完成，请稍候再操作。", "warn"); return; }
  const r = celineRecords.find((x) => x.id === id);
  if (!r) return;
  if (!confirm(`确定删除这条记录吗？\n${r.date} ${fmtAmount(r.amount)}`)) return;
  const snap = celineRecords.slice();
  celineRecords = celineRecords.filter((x) => x.id !== id);
  celRender();
  try {
    await celPersist({ type: "delete", id });
  } catch (err) {
    celineRecords = snap; celRender();
    setStatus("删除失败：" + (err.message || err), "error");
  }
}

/* --------------------------- Celine table -------------------------------- */
function celRender() {
  const monthFilter = celFilterOn && els.celFilterDate ? els.celFilterDate.value.slice(0, 7) : "";
  const q = celSearchText.trim().toLowerCase();
  let sorted = [...celineRecords].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  if (q) sorted = sorted.filter((r) => (r.note || "").toLowerCase().includes(q));
  let view, limited = false;
  if (monthFilter) view = sorted.filter((r) => (r.date || "").slice(0, 7) === monthFilter);
  else if (celShowAll || q) view = sorted;
  else { view = sorted.slice(0, PAGE_LIMIT); limited = sorted.length > PAGE_LIMIT; }

  els.celBody.innerHTML = "";
  let prevDate = null, dateBand = 0;
  for (const r of view) {
    if (r.date !== prevDate) { if (prevDate !== null) dateBand ^= 1; prevDate = r.date; }
    const amt = Number(r.amount) || 0;
    const tr = document.createElement("tr");
    tr.className = (dateBand ? "date-band-b" : "date-band-a") +
      (stkIsGeneratedIncome(r) ? " inc-generated" : "");
    tr.dataset.date = r.date || "";
    tr.innerHTML = `
      <td>${escapeHtml(r.date)}</td>
      <td class="num strong${amt < 0 ? " neg" : " pos"}">${fmtAmount(amt)}</td>
      <td>${escapeHtml(r.note || "")}</td>
      <td class="actions"></td>`;
    const actions = tr.querySelector(".actions");
    const editB = document.createElement("button");
    editB.className = "btn btn-mini"; editB.textContent = "编辑";
    editB.onclick = () => celStartEdit(r.id);
    const delB = document.createElement("button");
    delB.className = "btn btn-mini btn-danger"; delB.textContent = "删除";
    delB.onclick = () => celDelete(r.id);
    actions.appendChild(editB); actions.appendChild(delB);
    els.celBody.appendChild(tr);
  }

  const total = celineRecords.length;
  const sum = view.reduce((s, r) => s + (Number(r.amount) || 0), 0);
  const anyFilter = !!monthFilter || !!q;
  if (anyFilter) els.celRecordCount.textContent = `${view.length} 条，净额 ${fmtAmount(sum)}`;
  else if (celShowAll) els.celRecordCount.textContent = `显示全部 ${total} 条`;
  else els.celRecordCount.textContent = limited ? `显示最近 ${view.length} 条（共 ${total} 条）` : `共 ${total} 条`;

  els.celClearFilterBtn.classList.toggle("hidden", !anyFilter);
  els.celShowAllBtn.classList.toggle("hidden", anyFilter || (!limited && !celShowAll));
  els.celShowAllBtn.textContent = celShowAll ? "显示50条" : "显示全部";
  // Reflect active filter count on the sticky filter toggle.
  listFilterFor("cel", (monthFilter ? 1 : 0) + (q ? 1 : 0));
  els.celEmptyHint.classList.toggle("hidden", view.length !== 0);
}

/* --------------------------- Celine charts ------------------------------- */
const CEL_SERIES = [
  { key: "income", name: "收入", color: "#12B76A" },
  { key: "spend", name: "支出", color: "#D64550" },
];
function celYears() {
  const s = new Set();
  for (const r of celineRecords) if (r.date && r.date.length >= 4) s.add(r.date.slice(0, 4));
  return [...s].sort().reverse();
}

function celRenderChart() {
  const years = celYears();
  if (!celChartYearVal) celChartYearVal = "all";
  els.celChartYear.innerHTML = "";
  const optAll = document.createElement("option");
  optAll.value = "all"; optAll.textContent = "全部年度";
  if (celChartYearVal === "all") optAll.selected = true;
  els.celChartYear.appendChild(optAll);
  for (const y of years) {
    const o = document.createElement("option");
    o.value = y; o.textContent = y + " 年"; if (y === celChartYearVal) o.selected = true;
    els.celChartYear.appendChild(o);
  }

  const year = celChartYearVal;
  // Build ordered buckets. Single year => 12 months (1..12). "all" => one
  // bucket per (year, month) across the full span of the data, so different
  // years' months are shown side by side (NOT summed into 12 months).
  let buckets; // [{label, net, income, spend}]
  const index = new Map(); // key -> bucket
  if (year === "all") {
    const keys = new Set();
    for (const r of celineRecords) if (r.date && r.date.length >= 7) keys.add(r.date.slice(0, 7));
    const ordered = [...keys].sort();
    if (ordered.length) {
      // Fill the continuous span so the cumulative waterfall stays contiguous.
      const [y0, m0] = ordered[0].split("-").map(Number);
      const [y1, m1] = ordered[ordered.length - 1].split("-").map(Number);
      buckets = [];
      let yy = y0, mm = m0;
      while (yy < y1 || (yy === y1 && mm <= m1)) {
        const key = `${yy}-${String(mm).padStart(2, "0")}`;
        const b = { label: `${String(yy).slice(2)}/${mm}`, net: 0, income: 0, spend: 0 };
        index.set(key, b); buckets.push(b);
        mm++; if (mm > 12) { mm = 1; yy++; }
      }
    } else {
      buckets = [];
    }
  } else {
    buckets = [];
    for (let m = 1; m <= 12; m++) {
      const b = { label: MONTH_LABELS[m - 1], net: 0, income: 0, spend: 0 };
      index.set(`${year}-${String(m).padStart(2, "0")}`, b);
      buckets.push(b);
    }
  }

  const seriesTotals = { income: 0, spend: 0 };
  for (const r of celineRecords) {
    if (!r.date || r.date.length < 7) continue;
    if (year !== "all" && r.date.slice(0, 4) !== year) continue;
    const b = index.get(r.date.slice(0, 7));
    if (!b) continue;
    const a = Number(r.amount) || 0;
    b.net += a;
    if (a >= 0) { b.income += a; seriesTotals.income += a; }
    else { b.spend += -a; seriesTotals.spend += -a; }
  }
  const grand = buckets.reduce((s, b) => s + b.net, 0);
  els.celChartTitle.textContent = (year === "all" ? "全部年度" : year + " 年度") + "收支";
  els.celChartTotal.textContent = fmtAmount(grand);
  els.celChartTotal.classList.toggle("neg", grand < 0);

  const has = seriesTotals.income + seriesTotals.spend > 0;
  els.celChartEmpty.classList.toggle("hidden", has);
  if (!has) {
    els.celWaterfall.innerHTML = ""; els.celMonthBars.innerHTML = ""; els.celCatLegend.innerHTML = "";
    return;
  }

  celBuildWaterfall(buckets, grand);
  celBuildMonthBars(buckets);
  celBuildLegend(seriesTotals);
}

// Signed cumulative-net waterfall over arbitrary buckets (handles negatives).
function celBuildWaterfall(buckets, grand) {
  const runs = [];
  let run = 0;
  for (const b of buckets) { run += b.net; runs.push(run); }
  const lo = Math.min(0, grand, ...runs);
  const hi = Math.max(0, grand, ...runs);
  const range = (hi - lo) || 1;
  const y = (v) => ((v - lo) / range) * 100; // % from bottom for value v
  els.celWaterfall.innerHTML = "";
  let prev = 0;
  buckets.forEach((b, i) => {
    const v = b.net;
    const cur = runs[i];
    const lowY = y(Math.min(prev, cur));
    const highY = y(Math.max(prev, cur));
    const col = document.createElement("div");
    col.className = "wf-col";
    const cls = v < 0 ? "wf-fill neg" : "wf-fill";
    col.innerHTML =
      `<div class="wf-track">` +
        `<div class="wf-zero" style="bottom:${y(0)}%"></div>` +
        (v ? `<div class="${cls}" style="bottom:${lowY}%;height:${highY - lowY}%"></div>` : "") +
        (v ? `<div class="wf-val" style="bottom:${highY}%">${fmtInt(v)}</div>` : "") +
      `</div>` +
      `<div class="wf-name">${b.label}</div>`;
    prev = cur;
    els.celWaterfall.appendChild(col);
  });
  const tot = document.createElement("div");
  tot.className = "wf-col wf-total";
  const tlo = y(Math.min(0, grand)), thi = y(Math.max(0, grand));
  tot.innerHTML =
    `<div class="wf-track">` +
      `<div class="wf-zero" style="bottom:${y(0)}%"></div>` +
      `<div class="wf-fill total${grand < 0 ? " neg" : ""}" style="bottom:${tlo}%;height:${thi - tlo}%"></div>` +
      `<div class="wf-val" style="bottom:${thi}%">${fmtInt(grand)}</div>` +
    `</div>` +
    `<div class="wf-name">合计</div>`;
  els.celWaterfall.appendChild(tot);
}

function celBuildMonthBars(buckets) {
  let max = 1;
  for (const b of buckets) max = Math.max(max, b.income, b.spend);
  const TRACK_PX = 190;
  els.celMonthBars.innerHTML = "";
  for (const b of buckets) {
    const col = document.createElement("div");
    col.className = "mb-col";
    let inner = "";
    for (const s of CEL_SERIES) {
      const val = b[s.key];
      if (!val) continue;
      const h = (val / max) * 100;
      const px = (val / max) * TRACK_PX;
      const label = px >= 16 ? `<span class="mb-seg-label">${fmtInt(val)}</span>` : "";
      inner += `<div class="mb-seg" style="height:${h}%;background:${s.color}" title="${escapeHtml(s.name)}：${fmtInt(val)}">${label}</div>`;
    }
    const net = b.income - b.spend;
    col.innerHTML =
      `<div class="mb-val">${net ? fmtInt(net) : ""}</div>` +
      `<div class="mb-track">${inner}</div>` +
      `<div class="mb-name">${b.label}</div>`;
    els.celMonthBars.appendChild(col);
  }
}

function celBuildLegend(seriesTotals) {
  els.celCatLegend.innerHTML = "";
  for (const s of CEL_SERIES) {
    const row = document.createElement("div");
    row.className = "legend-row";
    row.innerHTML =
      `<span class="legend-dot" style="background:${s.color}"></span>` +
      `<span class="legend-name">${escapeHtml(s.name)}</span>` +
      `<span class="legend-val">${fmtInt(seriesTotals[s.key])}</span>`;
    els.celCatLegend.appendChild(row);
  }
}

/* --------------------------- Celine tabs --------------------------------- */
function celSwitchTab(name) {
  celTab = name;
  const tabs = {
    add: { panel: els.celTabAdd, btn: els.celTabAddBtn },
    list: { panel: els.celTabList, btn: els.celTabListBtn },
    chart: { panel: els.celTabChart, btn: els.celTabChartBtn },
  };
  for (const k in tabs) {
    const active = k === name;
    if (tabs[k].panel) tabs[k].panel.classList.toggle("hidden", !active);
    if (tabs[k].btn) tabs[k].btn.classList.toggle("active", active);
  }
  if (name === "chart") celRenderChart();
}

function celWireEvents() {
  els.celTabAddBtn.onclick = () => celSwitchTab("add");
  els.celTabListBtn.onclick = () => celSwitchTab("list");
  els.celTabChartBtn.onclick = () => celSwitchTab("chart");
  listFilterInit("cel");

  els.celForm.addEventListener("submit", celOnSubmit);
  els.celCancelBtn.onclick = celResetForm;

  els.celFilterDate.addEventListener("change", () => {
    celFilterOn = true; celShowAll = false;
    celRender();
    els.celFilterDate.blur();
  });
  els.celSearchInput.addEventListener("input", () => { celSearchText = els.celSearchInput.value; celRender(); });
  els.celClearFilterBtn.onclick = () => {
    celFilterOn = false; celSearchText = ""; els.celSearchInput.value = "";
    els.celFilterDate.value = todayStr(); celRender();
  };
  els.celShowAllBtn.onclick = () => { celShowAll = !celShowAll; celRender(); };
  els.celChartYear.onchange = () => { celChartYearVal = els.celChartYear.value; celRenderChart(); };
}

/* ========================================================================= *
 *                       借还款 MODULE (brw*)                                 *
 *   Per-person loans/repayments. Record: {id,person,date,amount,note,       *
 *   createdBy,modified}. amount<0 = 借出, amount>0 = 还款. Net per person:   *
 *   <0 => 对方欠你, >0 => 你欠对方. borrow-repay.json.                        *
 * ========================================================================= */
let borrowRecords = [];
let brwPeople = { custom: [], hidden: [] };
let brwEtag = null;
let borrowLoaded = false;
let brwShowAll = false;
let brwFilterOn = false;
let brwTab = "chart";
let brwSearchText = "";

const BRW_PERSON_CUSTOM = "__custom__";
const BRW_PERSON_COLORS = [
  "#118DFF", "#E66C37", "#12B76A", "#9B51E0", "#F2994A",
  "#EB5757", "#2D9CDB", "#6FCF97", "#BB6BD9", "#F2C94C",
];

function brwNormalizeDocument(data) {
  if (typeof BorrowPeople !== "undefined") return BorrowPeople.normalize(data);
  const value = data && typeof data === "object" ? data : {};
  const people = value.people && typeof value.people === "object" ? value.people : {};
  const clean = (items) => Array.from(new Set((Array.isArray(items) ? items : [])
    .filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim())));
  return { records: Array.isArray(value.records) ? value.records.slice() : [],
    people: { custom: clean(people.custom), hidden: clean(people.hidden) } };
}

async function brwLoad() {
  if (borrowLoaded) return;
  setStatus("正在载入借还款数据…");
  const token = await getToken();
  await xtResolveFolder(token);
  const r = await xtReadJson(token, BORROW_REPAY_FILE);
  const doc = brwNormalizeDocument(r.data);
  borrowRecords = doc.records;
  brwPeople = doc.people;
  brwEtag = r.etag;
  borrowLoaded = true;
  brwRebuildPersonOptions();
  brwRender();
  setStatus("已载入 " + borrowRecords.length + " 条借还款记录。", "ok", 2000);
}

function brwDocument() {
  return brwNormalizeDocument({ records: borrowRecords, people: brwPeople });
}
function brwApplyOp(doc, op) {
  if (typeof BorrowPeople !== "undefined") return BorrowPeople.apply(doc, op);
  let value = brwNormalizeDocument(doc);
  if (op.type === "batch") return (op.operations || []).reduce(brwApplyOp, value);
  if (op.type === "delete") value.records = value.records.filter((record) => record.id !== op.id);
  else if (op.type === "add" || op.type === "edit") {
    const index = value.records.findIndex((record) => record.id === op.rec.id);
    if (index >= 0) value.records[index] = op.rec; else value.records.push(op.rec);
  } else if (op.type === "hide-person") {
    if (!value.people.hidden.includes(op.name)) value.people.hidden.push(op.name);
  } else if (op.type === "restore-person" || op.type === "add-custom-person") {
    value.people.hidden = value.people.hidden.filter((name) => name !== op.name);
    if (!value.people.custom.includes(op.name)) value.people.custom.push(op.name);
  }
  return brwNormalizeDocument(value);
}
function brwUseDocument(doc) {
  const normalized = brwNormalizeDocument(doc);
  borrowRecords = normalized.records;
  brwPeople = normalized.people;
}

async function brwPersist(op) {
  setStatus("正在保存借还款记录…");
  const token = await getToken();
  brwEtag = await xtWriteJson(
    token, BORROW_REPAY_FILE, () => brwDocument(), brwEtag,
    (fresh) => {
      brwUseDocument(brwApplyOp(fresh, op));
    },
    () => { brwRebuildPersonOptions(); brwRender(); }
  );
  setStatus("已保存。", "ok", 3000);
}

/* ------------------------- 借还款 person dropdown ------------------------- */
function brwRebuildPersonOptions(selected) {
  if (!els.brwPerson) return;
  const cur = selected != null ? selected : els.brwPerson.value;
  const keep = els.brwEditId.value ? cur : "";
  const documentValue = brwDocument();
  const persons = typeof BorrowPeople !== "undefined"
    ? BorrowPeople.visible(documentValue, keep)
    : Array.from(new Set(documentValue.records.map((record) => String(record.person || "").trim())
      .concat(documentValue.people.custom).filter(Boolean)))
      .filter((name) => !documentValue.people.hidden.includes(name) || name === keep)
      .sort((a, b) => a.localeCompare(b, "zh"));

  els.brwPerson.innerHTML = "";
  const ph = document.createElement("option");
  ph.value = ""; ph.textContent = "请选择对方"; ph.disabled = true;
  els.brwPerson.appendChild(ph);
  for (const p of persons) {
    const o = document.createElement("option");
    o.value = p; o.textContent = p;
    els.brwPerson.appendChild(o);
  }
  const custom = document.createElement("option");
  custom.value = BRW_PERSON_CUSTOM; custom.textContent = "＋ 自定义…";
  els.brwPerson.appendChild(custom);

  if (cur && persons.includes(cur)) els.brwPerson.value = cur;
  else if (cur === BRW_PERSON_CUSTOM) els.brwPerson.value = BRW_PERSON_CUSTOM;
  else els.brwPerson.value = "";
  brwPersonOnChange();
}

function brwUpdateRemovePersonState() {
  if (!els.brwRemovePersonBtn) return;
  const value = els.brwPerson.value;
  els.brwRemovePersonBtn.disabled = !borrowLoaded || !!els.brwEditId.value ||
    !value || value === BRW_PERSON_CUSTOM;
}

function brwPersonValue() {
  return els.brwPerson.value === BRW_PERSON_CUSTOM
    ? els.brwPersonCustom.value.trim()
    : els.brwPerson.value.trim();
}

function brwPersonOnChange() {
  const on = els.brwPerson.value === BRW_PERSON_CUSTOM;
  els.brwPersonCustom.classList.toggle("hidden", !on);
  if (on) els.brwPersonCustom.focus();
  else els.brwPersonCustom.value = "";
  brwUpdateRemovePersonState();
}

/* --------------------------- 借还款 form --------------------------------- */
function brwResetForm() {
  els.brwForm.reset();
  els.brwEditId.value = "";
  brwRebuildPersonOptions("");
  els.brwPersonCustom.value = "";
  els.brwPersonCustom.classList.add("hidden");
  els.brwType.value = "lend";
  els.brwDate.value = todayStr();
  els.brwFormTitle.textContent = "添加借还款记录";
  els.brwAddBtn.textContent = "添加并保存";
  hide(els.brwCancelBtn);
  brwUpdateRemovePersonState();
}

async function brwOnSubmit(e) {
  e.preventDefault();
  if (!borrowLoaded) { setStatus("数据尚未载入完成，请稍候再保存。", "warn"); return; }
  const isEdit = !!els.brwEditId.value;
  const mag = Math.abs(parseFloat(els.brwAmount.value));
  if (isNaN(mag) || mag === 0) { setStatus("请输入金额。", "warn"); return; }
  const signed = els.brwType.value === "lend" ? -mag : mag;
  const rec = {
    id: els.brwEditId.value || uuid(),
    person: brwPersonValue(),
    date: els.brwDate.value,
    amount: round2(signed),
    note: els.brwNote.value.trim(),
    createdBy: (account && (account.name || account.username)) || "",
    modified: new Date().toISOString(),
  };
  if (!rec.person) { setStatus("请填写对方。", "warn"); return; }
  if (!rec.date) { setStatus("请选择日期。", "warn"); return; }

  const snap = brwDocument();
  const wasCustom = els.brwPerson.value === BRW_PERSON_CUSTOM;
  const wasHidden = brwPeople.hidden.includes(rec.person);
  const operations = [];
  if (!isEdit && wasCustom) {
    operations.push({ type: wasHidden ? "restore-person" : "add-custom-person", name: rec.person });
    brwUseDocument(brwApplyOp(brwDocument(), operations[0]));
  }
  if (isEdit) {
    const i = borrowRecords.findIndex((r) => r.id === rec.id);
    if (i >= 0) { rec.createdBy = borrowRecords[i].createdBy || rec.createdBy; borrowRecords[i] = rec; }
    else borrowRecords.push(rec);
  } else {
    borrowRecords.push(rec);
  }
  els.brwAddBtn.disabled = true;
  brwRebuildPersonOptions();
  brwRender();
  try {
    const recordOp = isEdit ? { type: "edit", rec } : { type: "add", rec };
    await brwPersist({ type: "batch", operations: operations.concat([recordOp]) });
    clearAuthRedirectState();
    brwResetForm();
    setStatus(isEdit ? "已保存修改。" : "已添加并保存。", "ok", 3000);
  } catch (err) {
    brwUseDocument(snap); brwRebuildPersonOptions(); brwRender();
    setStatus("保存出错：" + (err.message || err), "error");
  } finally {
    els.brwAddBtn.disabled = false;
  }
}

function brwStartEdit(id) {
  const r = borrowRecords.find((x) => x.id === id);
  if (!r) return;
  const amt = Number(r.amount) || 0;
  els.brwEditId.value = r.id;
  brwRebuildPersonOptions(r.person || "");
  els.brwDate.value = r.date;
  els.brwType.value = amt < 0 ? "lend" : "repay";
  els.brwAmount.value = Math.abs(amt);
  els.brwNote.value = r.note || "";
  els.brwFormTitle.textContent = "编辑借还款记录";
  els.brwAddBtn.textContent = "保存修改";
  show(els.brwCancelBtn);
  brwUpdateRemovePersonState();
  brwSwitchTab("add");
  window.scrollTo({ top: 0, behavior: "smooth" });
}

async function brwDelete(id) {
  if (!borrowLoaded) { setStatus("数据尚未载入完成，请稍候再操作。", "warn"); return; }
  const r = borrowRecords.find((x) => x.id === id);
  if (!r) return;
  if (!confirm(`确定删除这条借还款记录吗？\n${r.date} ${r.person} ${fmtAmount(r.amount)}`)) return;
  const snap = borrowRecords.slice();
  borrowRecords = borrowRecords.filter((x) => x.id !== id);
  brwRebuildPersonOptions();
  brwRender();
  try {
    await brwPersist({ type: "delete", id });
  } catch (err) {
    borrowRecords = snap; brwRebuildPersonOptions(); brwRender();
    setStatus("删除失败：" + (err.message || err), "error");
  }
}

async function brwRemovePerson() {
  if (!borrowLoaded) { setStatus("数据尚未载入完成，请稍候再操作。", "warn"); return; }
  if (els.brwEditId.value) { setStatus("编辑记录时不能移除对方，请先保存或取消编辑。", "warn"); return; }
  const name = els.brwPerson.value;
  if (!name || name === BRW_PERSON_CUSTOM) { setStatus("请先选择要移除的对方。", "warn"); return; }
  if (!confirm(`从新增记录的对方列表中移除「${name}」？\n已有借还款记录、搜索和图表不会删除。`)) return;
  const snap = brwDocument();
  const selection = name;
  brwUseDocument(brwApplyOp(snap, { type: "hide-person", name }));
  brwRebuildPersonOptions("");
  try {
    await brwPersist({ type: "hide-person", name });
    setStatus(`已从新增记录列表移除：${name}`, "ok", 3000);
  } catch (error) {
    brwUseDocument(snap);
    brwRebuildPersonOptions(selection);
    setStatus("移除对方失败：" + (error.message || error), "error");
  }
}

/* --------------------------- 借还款 table -------------------------------- */
function brwRender() {
  const monthFilter = brwFilterOn && els.brwFilterDate ? els.brwFilterDate.value.slice(0, 7) : "";
  const q = brwSearchText.trim().toLowerCase();
  let sorted = [...borrowRecords].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  if (q) {
    sorted = sorted.filter((r) =>
      (r.person || "").toLowerCase().includes(q) || (r.note || "").toLowerCase().includes(q));
  }
  let view, limited = false;
  if (monthFilter) view = sorted.filter((r) => (r.date || "").slice(0, 7) === monthFilter);
  else if (brwShowAll || q) view = sorted;
  else { view = sorted.slice(0, PAGE_LIMIT); limited = sorted.length > PAGE_LIMIT; }

  els.brwBody.innerHTML = "";
  let prevDate = null, dateBand = 0;
  for (const r of view) {
    if (r.date !== prevDate) { if (prevDate !== null) dateBand ^= 1; prevDate = r.date; }
    const amt = Number(r.amount) || 0;
    const tr = document.createElement("tr");
    tr.className = dateBand ? "date-band-b" : "date-band-a";
    tr.dataset.date = r.date || "";
    tr.innerHTML = `
      <td>${escapeHtml(r.date)}</td>
      <td>${escapeHtml(r.person || "")}</td>
      <td class="num strong${amt < 0 ? " neg" : " pos"}">${fmtAmount(amt)}</td>
      <td>${escapeHtml(r.note || "")}</td>
      <td class="actions"></td>`;
    const actions = tr.querySelector(".actions");
    const editB = document.createElement("button");
    editB.className = "btn btn-mini"; editB.textContent = "编辑";
    editB.onclick = () => brwStartEdit(r.id);
    const delB = document.createElement("button");
    delB.className = "btn btn-mini btn-danger"; delB.textContent = "删除";
    delB.onclick = () => brwDelete(r.id);
    actions.appendChild(editB); actions.appendChild(delB);
    els.brwBody.appendChild(tr);
  }

  const total = borrowRecords.length;
  const sum = view.reduce((s, r) => s + (Number(r.amount) || 0), 0);
  const anyFilter = !!monthFilter || !!q;
  if (anyFilter) els.brwRecordCount.textContent = `${view.length} 条，净额 ${fmtAmount(sum)}`;
  else if (brwShowAll) els.brwRecordCount.textContent = `显示全部 ${total} 条`;
  else els.brwRecordCount.textContent = limited ? `显示最近 ${view.length} 条（共 ${total} 条）` : `共 ${total} 条`;

  els.brwClearFilterBtn.classList.toggle("hidden", !anyFilter);
  els.brwShowAllBtn.classList.toggle("hidden", anyFilter || (!limited && !brwShowAll));
  els.brwShowAllBtn.textContent = brwShowAll ? "显示50条" : "显示全部";
  // Reflect active filter count on the sticky filter toggle.
  listFilterFor("brw", (monthFilter ? 1 : 0) + (q ? 1 : 0));
  els.brwEmptyHint.classList.toggle("hidden", view.length !== 0);
}

/* --------------------------- 借还款 chart -------------------------------- */
// Per-person net balance. net<0 => 对方欠你 (receivable); net>0 => 你欠对方.
function brwRenderChart() {
  const netByPerson = new Map();
  for (const r of borrowRecords) {
    const who = (r.person || "").trim() || "未填写";
    netByPerson.set(who, (netByPerson.get(who) || 0) + (Number(r.amount) || 0));
  }
  // Drop settled (net === 0) people; sort by outstanding magnitude desc.
  const list = [...netByPerson.entries()]
    .filter(([, v]) => round2(v) !== 0)
    .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]));
  const grand = [...netByPerson.values()].reduce((a, b) => a + b, 0);

  els.brwChartTotal.textContent = fmtAmount(grand);
  els.brwChartTotal.classList.toggle("neg", grand < 0);

  const has = list.length > 0;
  els.brwChartEmpty.classList.toggle("hidden", has);
  els.brwChartEmpty.textContent = borrowRecords.length ? "已全部结清。" : "暂无借还款数据。";
  if (!has) {
    els.brwPersonBars.innerHTML = ""; els.brwPersonLegend.innerHTML = "";
    return;
  }

  const max = Math.abs(list[0][1]) || 1;
  els.brwPersonBars.innerHTML = "";
  els.brwPersonLegend.innerHTML = "";
  list.forEach(([name, net], i) => {
    const owedToYou = net < 0;           // 对方欠你
    const color = owedToYou ? "#12B76A" : "#D64550";
    const w = (Math.abs(net) / max) * 100;
    const tag = owedToYou ? "对方欠你" : "你欠对方";
    const row = document.createElement("div");
    row.className = "pb-row";
    row.innerHTML =
      `<div class="pb-name" title="${escapeHtml(name)}">${escapeHtml(name)}</div>` +
      `<div class="pb-track"><div class="pb-fill" style="width:${w}%;background:${color}"></div></div>` +
      `<div class="pb-val">${fmtInt(Math.abs(net))}<span class="pb-pct">${tag}</span></div>`;
    els.brwPersonBars.appendChild(row);
    const lg = document.createElement("div");
    lg.className = "legend-row";
    lg.innerHTML =
      `<span class="legend-dot" style="background:${color}"></span>` +
      `<span class="legend-name">${escapeHtml(name)}（${tag}）</span>` +
      `<span class="legend-val">${fmtInt(Math.abs(net))}</span>`;
    els.brwPersonLegend.appendChild(lg);
  });
}

/* --------------------------- 借还款 tabs --------------------------------- */
function brwSwitchTab(name) {
  brwTab = name;
  const tabs = {
    add: { panel: els.brwTabAdd, btn: els.brwTabAddBtn },
    list: { panel: els.brwTabList, btn: els.brwTabListBtn },
    chart: { panel: els.brwTabChart, btn: els.brwTabChartBtn },
  };
  for (const k in tabs) {
    const active = k === name;
    if (tabs[k].panel) tabs[k].panel.classList.toggle("hidden", !active);
    if (tabs[k].btn) tabs[k].btn.classList.toggle("active", active);
  }
  if (name === "chart") brwRenderChart();
}

function brwWireEvents() {
  els.brwTabAddBtn.onclick = () => brwSwitchTab("add");
  els.brwTabListBtn.onclick = () => brwSwitchTab("list");
  els.brwTabChartBtn.onclick = () => brwSwitchTab("chart");
  listFilterInit("brw");

  els.brwForm.addEventListener("submit", brwOnSubmit);
  els.brwCancelBtn.onclick = brwResetForm;
  els.brwPerson.addEventListener("change", brwPersonOnChange);
  if (els.brwRemovePersonBtn) els.brwRemovePersonBtn.onclick = () => brwRemovePerson();

  els.brwFilterDate.addEventListener("change", () => {
    brwFilterOn = true; brwShowAll = false;
    brwRender();
    els.brwFilterDate.blur();
  });
  els.brwSearchInput.addEventListener("input", () => { brwSearchText = els.brwSearchInput.value; brwRender(); });
  els.brwClearFilterBtn.onclick = () => {
    brwFilterOn = false; brwSearchText = ""; els.brwSearchInput.value = "";
    els.brwFilterDate.value = todayStr(); brwRender();
  };
  els.brwShowAllBtn.onclick = () => { brwShowAll = !brwShowAll; brwRender(); };
}

/* ========================================================================= *
 *                          理财 MODULE (inv*)                                *
 *   Wealth-management product ledger. Record: {id,name,date,amount,rate,    *
 *   term,earn,note,createdBy,modified}. amount=本金, earn=到期收益.          *
 *   Chart: 到期收益走势 (by 购买时间). invest.json.                          *
 * ========================================================================= */
let investRecords = [];
let invEtag = null;
let investLoaded = false;
let invShowAll = false;
let invFilterOn = false;
let invTab = "list";
let invSearchText = "";
let invChartYearVal = null;

async function invLoad() {
  if (investLoaded) return;
  setStatus("正在载入理财数据…");
  const token = await getToken();
  await xtResolveFolder(token);
  const r = await xtReadJson(token, INVEST_FILE);
  investRecords = (r.data && Array.isArray(r.data.records)) ? r.data.records : [];
  invEtag = r.etag;
  investLoaded = true;
  invRebuildDatalist();
  invRender();
  setStatus("已载入 " + investRecords.length + " 条理财记录。", "ok", 2000);
}

function invApplyOp(list, op) {
  const out = list.slice();
  const idx = (id) => out.findIndex((r) => r.id === id);
  if (op.type === "delete") {
    const i = idx(op.id); if (i >= 0) out.splice(i, 1);
    return out;
  }
  const i = idx(op.rec.id);
  if (i >= 0) out[i] = op.rec; else out.push(op.rec);
  return out;
}

async function invPersist(op) {
  setStatus("正在保存理财记录…");
  const token = await getToken();
  invEtag = await xtWriteJson(
    token, INVEST_FILE, () => ({ records: investRecords }), invEtag,
    (fresh) => {
      const list = (fresh && Array.isArray(fresh.records)) ? fresh.records : [];
      investRecords = invApplyOp(list, op);
    },
    () => invRender()
  );
  setStatus("已保存。", "ok", 3000);
}

/* --------------------------- 理财 form ----------------------------------- */
function invNum(el) { const v = parseFloat(el.value); return isNaN(v) ? 0 : v; }
function invOptNum(el) { const v = parseFloat(el.value); return (el.value.trim() === "" || isNaN(v)) ? null : v; }

function invRebuildDatalist() {
  const seen = new Set();
  const names = [];
  for (const r of investRecords) {
    const n = (r.name || "").trim();
    if (n && !seen.has(n)) { seen.add(n); names.push(n); }
  }
  names.sort((a, b) => a.localeCompare(b, "zh"));
  els.invNameList.innerHTML = "";
  for (const n of names) {
    const o = document.createElement("option");
    o.value = n;
    els.invNameList.appendChild(o);
  }
}

function invResetForm() {
  els.invForm.reset();
  els.invEditId.value = "";
  els.invDate.value = todayStr();
  els.invFormTitle.textContent = "添加理财记录";
  els.invAddBtn.textContent = "添加并保存";
  hide(els.invCancelBtn);
}

async function invOnSubmit(e) {
  e.preventDefault();
  if (!investLoaded) { setStatus("数据尚未载入完成，请稍候再保存。", "warn"); return; }
  const isEdit = !!els.invEditId.value;
  const term = invOptNum(els.invTerm);
  const rec = {
    id: els.invEditId.value || uuid(),
    name: els.invName.value.trim(),
    date: els.invDate.value,
    amount: round2(invNum(els.invAmount)),
    rate: invOptNum(els.invRate),
    term: term == null ? null : Math.round(term),
    earn: round2(invNum(els.invEarn)),
    note: els.invNote.value.trim(),
    createdBy: (account && (account.name || account.username)) || "",
    modified: new Date().toISOString(),
  };
  if (!rec.name) { setStatus("请填写产品名称。", "warn"); return; }
  if (!rec.date) { setStatus("请选择日期。", "warn"); return; }

  const snap = investRecords.slice();
  if (isEdit) {
    const i = investRecords.findIndex((r) => r.id === rec.id);
    if (i >= 0) { rec.createdBy = investRecords[i].createdBy || rec.createdBy; investRecords[i] = rec; }
    else investRecords.push(rec);
  } else {
    investRecords.push(rec);
  }
  els.invAddBtn.disabled = true;
  invRebuildDatalist();
  invRender();
  try {
    await invPersist(isEdit ? { type: "edit", rec } : { type: "add", rec });
    clearAuthRedirectState();
    invResetForm();
    setStatus(isEdit ? "已保存修改。" : "已添加并保存。", "ok", 3000);
  } catch (err) {
    investRecords = snap; invRebuildDatalist(); invRender();
    setStatus("保存出错：" + (err.message || err), "error");
  } finally {
    els.invAddBtn.disabled = false;
  }
}

function invStartEdit(id) {
  const r = investRecords.find((x) => x.id === id);
  if (!r) return;
  els.invEditId.value = r.id;
  els.invName.value = r.name || "";
  els.invDate.value = r.date;
  els.invAmount.value = r.amount || "";
  els.invRate.value = (r.rate == null ? "" : r.rate);
  els.invTerm.value = (r.term == null ? "" : r.term);
  els.invEarn.value = (r.earn || r.earn === 0) ? r.earn : "";
  els.invNote.value = r.note || "";
  els.invFormTitle.textContent = "编辑理财记录";
  els.invAddBtn.textContent = "保存修改";
  show(els.invCancelBtn);
  invSwitchTab("add");
  window.scrollTo({ top: 0, behavior: "smooth" });
}

async function invDelete(id) {
  if (!investLoaded) { setStatus("数据尚未载入完成，请稍候再操作。", "warn"); return; }
  const r = investRecords.find((x) => x.id === id);
  if (!r) return;
  if (!confirm(`确定删除这条理财记录吗？\n${r.date} ${r.name} ${fmtAmount(r.amount)}`)) return;
  const snap = investRecords.slice();
  investRecords = investRecords.filter((x) => x.id !== id);
  invRebuildDatalist();
  invRender();
  try {
    await invPersist({ type: "delete", id });
  } catch (err) {
    investRecords = snap; invRebuildDatalist(); invRender();
    setStatus("删除失败：" + (err.message || err), "error");
  }
}

/* --------------------------- 理财 table ---------------------------------- */
function invRender() {
  const monthFilter = invFilterOn && els.invFilterDate ? els.invFilterDate.value.slice(0, 7) : "";
  const q = invSearchText.trim().toLowerCase();
  let sorted = [...investRecords].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  if (q) {
    sorted = sorted.filter((r) =>
      (r.name || "").toLowerCase().includes(q) || (r.note || "").toLowerCase().includes(q));
  }
  let view, limited = false;
  if (monthFilter) view = sorted.filter((r) => (r.date || "").slice(0, 7) === monthFilter);
  else if (invShowAll || q) view = sorted;
  else { view = sorted.slice(0, PAGE_LIMIT); limited = sorted.length > PAGE_LIMIT; }

  els.invBody.innerHTML = "";
  let prevDate = null, dateBand = 0;
  for (const r of view) {
    if (r.date !== prevDate) { if (prevDate !== null) dateBand ^= 1; prevDate = r.date; }
    const tr = document.createElement("tr");
    tr.className = dateBand ? "date-band-b" : "date-band-a";
    tr.dataset.date = r.date || "";
    const rate = (r.rate == null || r.rate === "") ? "" : r.rate + "%";
    const term = (r.term == null || r.term === "") ? "" : r.term + "天";
    tr.innerHTML = `
      <td>${escapeHtml(r.date)}</td>
      <td>${escapeHtml(r.name || "")}</td>
      <td class="num">${fmtAmount(r.amount)}</td>
      <td class="num">${escapeHtml(rate)}</td>
      <td class="num">${escapeHtml(term)}</td>
      <td class="num strong pos">${fmtAmount(r.earn)}</td>
      <td>${escapeHtml(r.note || "")}</td>
      <td class="actions"></td>`;
    const actions = tr.querySelector(".actions");
    const editB = document.createElement("button");
    editB.className = "btn btn-mini"; editB.textContent = "编辑";
    editB.onclick = () => invStartEdit(r.id);
    const delB = document.createElement("button");
    delB.className = "btn btn-mini btn-danger"; delB.textContent = "删除";
    delB.onclick = () => invDelete(r.id);
    actions.appendChild(editB); actions.appendChild(delB);
    els.invBody.appendChild(tr);
  }

  const total = investRecords.length;
  const amtSum = view.reduce((s, r) => s + (Number(r.amount) || 0), 0);
  const earnSum = view.reduce((s, r) => s + (Number(r.earn) || 0), 0);
  const anyFilter = !!monthFilter || !!q;
  if (anyFilter) els.invRecordCount.textContent = `${view.length} 条，金额 ${fmtAmount(amtSum)}，收益 ${fmtAmount(earnSum)}`;
  else if (invShowAll) els.invRecordCount.textContent = `显示全部 ${total} 条`;
  else els.invRecordCount.textContent = limited ? `显示最近 ${view.length} 条（共 ${total} 条）` : `共 ${total} 条`;

  els.invClearFilterBtn.classList.toggle("hidden", !anyFilter);
  els.invShowAllBtn.classList.toggle("hidden", anyFilter || (!limited && !invShowAll));
  els.invShowAllBtn.textContent = invShowAll ? "显示50条" : "显示全部";
  // Reflect active filter count on the sticky filter toggle.
  listFilterFor("inv", (monthFilter ? 1 : 0) + (q ? 1 : 0));
  els.invEmptyHint.classList.toggle("hidden", view.length !== 0);
}

/* --------------------------- 理财 chart ---------------------------------- */
function invYears() {
  const s = new Set();
  for (const r of investRecords) if (r.date && r.date.length >= 4) s.add(r.date.slice(0, 4));
  return [...s].sort().reverse();
}

function invRenderChart() {
  const years = invYears();
  if (!invChartYearVal) invChartYearVal = "all";
  els.invChartYear.innerHTML = "";
  const optAll = document.createElement("option");
  optAll.value = "all"; optAll.textContent = "全部年度";
  if (invChartYearVal === "all") optAll.selected = true;
  els.invChartYear.appendChild(optAll);
  for (const y of years) {
    const o = document.createElement("option");
    o.value = y; o.textContent = y + " 年"; if (y === invChartYearVal) o.selected = true;
    els.invChartYear.appendChild(o);
  }

  const year = invChartYearVal;
  let buckets = []; // {label, earn}
  const index = new Map();
  if (year === "all") {
    const keys = new Set();
    for (const r of investRecords) if (r.date && r.date.length >= 7) keys.add(r.date.slice(0, 7));
    const ordered = [...keys].sort();
    if (ordered.length) {
      const [y0, m0] = ordered[0].split("-").map(Number);
      const [y1, m1] = ordered[ordered.length - 1].split("-").map(Number);
      let yy = y0, mm = m0;
      while (yy < y1 || (yy === y1 && mm <= m1)) {
        const key = `${yy}-${String(mm).padStart(2, "0")}`;
        const b = { label: `${String(yy).slice(2)}/${mm}`, earn: 0 };
        index.set(key, b); buckets.push(b);
        mm++; if (mm > 12) { mm = 1; yy++; }
      }
    }
  } else {
    for (let m = 1; m <= 12; m++) {
      const b = { label: MONTH_LABELS[m - 1], earn: 0 };
      index.set(`${year}-${String(m).padStart(2, "0")}`, b);
      buckets.push(b);
    }
  }

  for (const r of investRecords) {
    if (!r.date || r.date.length < 7) continue;
    if (year !== "all" && r.date.slice(0, 4) !== year) continue;
    const b = index.get(r.date.slice(0, 7));
    if (b) b.earn += Number(r.earn) || 0;
  }
  const grand = buckets.reduce((s, b) => s + b.earn, 0);
  els.invChartTitle.textContent = (year === "all" ? "全部年度" : year + " 年度") + "到期收益";
  els.invChartTotal.textContent = fmtAmount(grand);

  const has = grand > 0;
  els.invChartEmpty.classList.toggle("hidden", has);
  if (!has) {
    els.invWaterfall.innerHTML = ""; els.invMonthBars.innerHTML = "";
    return;
  }

  invBuildWaterfall(buckets, grand);
  invBuildMonthBars(buckets);
}

function invBuildWaterfall(buckets, grand) {
  const max = grand || 1;
  els.invWaterfall.innerHTML = "";
  let run = 0;
  buckets.forEach((b, i) => {
    const v = b.earn;
    const basePct = (run / max) * 100;
    const fillPct = (v / max) * 100;
    const topPct = basePct + fillPct;
    const col = document.createElement("div");
    col.className = "wf-col";
    const connector = (i > 0 && v)
      ? `<div class="wf-connector" style="bottom:${basePct}%"></div>` : "";
    col.innerHTML =
      `<div class="wf-track">` +
        connector +
        (v ? `<div class="wf-fill" style="bottom:${basePct}%;height:${fillPct}%"></div>` : "") +
        (v ? `<div class="wf-val" style="bottom:${topPct}%">${fmtInt(v)}</div>` : "") +
      `</div>` +
      `<div class="wf-name">${b.label}</div>`;
    run += v;
    els.invWaterfall.appendChild(col);
  });
  const tot = document.createElement("div");
  tot.className = "wf-col wf-total";
  tot.innerHTML =
    `<div class="wf-track">` +
      `<div class="wf-fill total" style="bottom:0;height:100%"></div>` +
      `<div class="wf-val" style="bottom:100%">${fmtInt(grand)}</div>` +
    `</div>` +
    `<div class="wf-name">合计</div>`;
  els.invWaterfall.appendChild(tot);
}

function invBuildMonthBars(buckets) {
  let max = 1;
  for (const b of buckets) max = Math.max(max, b.earn);
  els.invMonthBars.innerHTML = "";
  for (const b of buckets) {
    const v = b.earn;
    const col = document.createElement("div");
    col.className = "mb-col";
    const h = (v / max) * 100;
    const inner = v ? `<div class="mb-seg" style="height:${h}%;background:#12B76A" title="${fmtInt(v)}"></div>` : "";
    col.innerHTML =
      `<div class="mb-val">${v ? fmtInt(v) : ""}</div>` +
      `<div class="mb-track">${inner}</div>` +
      `<div class="mb-name">${b.label}</div>`;
    els.invMonthBars.appendChild(col);
  }
}

/* --------------------------- 理财 tabs ----------------------------------- */
function invSwitchTab(name) {
  invTab = name;
  const tabs = {
    add: { panel: els.invTabAdd, btn: els.invTabAddBtn },
    list: { panel: els.invTabList, btn: els.invTabListBtn },
    chart: { panel: els.invTabChart, btn: els.invTabChartBtn },
  };
  for (const k in tabs) {
    const active = k === name;
    if (tabs[k].panel) tabs[k].panel.classList.toggle("hidden", !active);
    if (tabs[k].btn) tabs[k].btn.classList.toggle("active", active);
  }
  if (name === "chart") invRenderChart();
}

function invWireEvents() {
  els.invTabAddBtn.onclick = () => invSwitchTab("add");
  els.invTabListBtn.onclick = () => invSwitchTab("list");
  els.invTabChartBtn.onclick = () => invSwitchTab("chart");
  listFilterInit("inv");

  els.invForm.addEventListener("submit", invOnSubmit);
  els.invCancelBtn.onclick = invResetForm;

  els.invFilterDate.addEventListener("change", () => {
    invFilterOn = true; invShowAll = false;
    invRender();
    els.invFilterDate.blur();
  });
  els.invSearchInput.addEventListener("input", () => { invSearchText = els.invSearchInput.value; invRender(); });
  els.invClearFilterBtn.onclick = () => {
    invFilterOn = false; invSearchText = ""; els.invSearchInput.value = "";
    els.invFilterDate.value = todayStr(); invRender();
  };
  els.invShowAllBtn.onclick = () => { invShowAll = !invShowAll; invRender(); };
  els.invChartYear.onchange = () => { invChartYearVal = els.invChartYear.value; invRenderChart(); };
}

/* ========================================================================= *
 *                          储值卡 MODULE (svc*)                              *
 *   Stored-value cards ledger. Transaction record:                          *
 *   {id,card,account,date,amount(signed 充值+/使用-),expiry,note,            *
 *    createdBy,modified}. A card's balance = sum of its amounts.             *
 *   Chart tab = per-card balance summary. stored-value-cards.json.          *
 * ========================================================================= */
let storedCards = [];
let svcEtag = null;
let storedLoaded = false;
let svcShowAll = false;
let svcFilterOn = false;
let svcTab = "list";
let svcSearchText = "";
const SVC_CARD_CUSTOM = "__custom__";

async function svcLoad() {
  if (storedLoaded) return;
  setStatus("正在载入储值卡数据…");
  const token = await getToken();
  await xtResolveFolder(token);
  const r = await xtReadJson(token, STORED_CARD_FILE);
  storedCards = (r.data && Array.isArray(r.data.records)) ? r.data.records : [];
  svcEtag = r.etag;
  storedLoaded = true;
  svcRebuildCardOptions();
  svcRender();
  setStatus("已载入 " + storedCards.length + " 条储值卡记录。", "ok", 2000);
}

function svcApplyOp(list, op) {
  const out = list.slice();
  const idx = (id) => out.findIndex((r) => r.id === id);
  if (op.type === "delete") {
    const i = idx(op.id); if (i >= 0) out.splice(i, 1);
    return out;
  }
  const i = idx(op.rec.id);
  if (i >= 0) out[i] = op.rec; else out.push(op.rec);
  return out;
}

async function svcPersist(op) {
  setStatus("正在保存储值卡记录…");
  const token = await getToken();
  svcEtag = await xtWriteJson(
    token, STORED_CARD_FILE, () => ({ records: storedCards }), svcEtag,
    (fresh) => {
      const list = (fresh && Array.isArray(fresh.records)) ? fresh.records : [];
      storedCards = svcApplyOp(list, op);
    },
    () => svcRender()
  );
  setStatus("已保存。", "ok", 3000);
}

/* --------------------------- 储值卡 card dropdown ------------------------- */
function svcRebuildCardOptions(selected) {
  const cur = selected != null ? selected : els.svcCard.value;
  const seen = new Set();
  const cards = [];
  for (const r of storedCards) {
    const c = (r.card || "").trim();
    if (c && !seen.has(c)) { seen.add(c); cards.push(c); }
  }
  cards.sort((a, b) => a.localeCompare(b, "zh"));

  els.svcCard.innerHTML = "";
  const ph = document.createElement("option");
  ph.value = ""; ph.textContent = "请选择卡片"; ph.disabled = true;
  els.svcCard.appendChild(ph);
  for (const c of cards) {
    const o = document.createElement("option");
    o.value = c; o.textContent = c;
    els.svcCard.appendChild(o);
  }
  const custom = document.createElement("option");
  custom.value = SVC_CARD_CUSTOM; custom.textContent = "＋ 自定义…";
  els.svcCard.appendChild(custom);

  if (cur && cards.includes(cur)) els.svcCard.value = cur;
  else if (cur === SVC_CARD_CUSTOM) els.svcCard.value = SVC_CARD_CUSTOM;
  else els.svcCard.value = "";
  svcCardOnChange();
}

function svcCardValue() {
  return els.svcCard.value === SVC_CARD_CUSTOM
    ? els.svcCardCustom.value.trim()
    : els.svcCard.value.trim();
}

function svcCardOnChange() {
  const on = els.svcCard.value === SVC_CARD_CUSTOM;
  els.svcCardCustom.classList.toggle("hidden", !on);
  if (on) els.svcCardCustom.focus();
  else els.svcCardCustom.value = "";
}

/* --------------------------- 储值卡 form --------------------------------- */
function svcResetForm() {
  els.svcForm.reset();
  els.svcEditId.value = "";
  els.svcCard.value = "";
  els.svcCardCustom.value = "";
  els.svcCardCustom.classList.add("hidden");
  els.svcType.value = "topup";
  els.svcDate.value = todayStr();
  els.svcFormTitle.textContent = "添加储值卡记录";
  els.svcAddBtn.textContent = "添加并保存";
  hide(els.svcCancelBtn);
}

async function svcOnSubmit(e) {
  e.preventDefault();
  if (!storedLoaded) { setStatus("数据尚未载入完成，请稍候再保存。", "warn"); return; }
  const isEdit = !!els.svcEditId.value;
  const mag = Math.abs(parseFloat(els.svcAmount.value));
  if (isNaN(mag)) { setStatus("请输入金额变动。", "warn"); return; }
  const signed = els.svcType.value === "use" ? -mag : mag;
  const rec = {
    id: els.svcEditId.value || uuid(),
    card: svcCardValue(),
    account: els.svcAccount.value.trim(),
    date: els.svcDate.value,
    amount: round2(signed),
    expiry: els.svcExpiry.value.trim(),
    note: els.svcNote.value.trim(),
    createdBy: (account && (account.name || account.username)) || "",
    modified: new Date().toISOString(),
  };
  if (!rec.card) { setStatus("请填写卡名。", "warn"); return; }

  const snap = storedCards.slice();
  if (isEdit) {
    const i = storedCards.findIndex((r) => r.id === rec.id);
    if (i >= 0) { rec.createdBy = storedCards[i].createdBy || rec.createdBy; storedCards[i] = rec; }
    else storedCards.push(rec);
  } else {
    storedCards.push(rec);
  }
  els.svcAddBtn.disabled = true;
  svcRebuildCardOptions();
  svcRender();
  try {
    await svcPersist(isEdit ? { type: "edit", rec } : { type: "add", rec });
    clearAuthRedirectState();
    svcResetForm();
    setStatus(isEdit ? "已保存修改。" : "已添加并保存。", "ok", 3000);
  } catch (err) {
    storedCards = snap; svcRebuildCardOptions(); svcRender();
    setStatus("保存出错：" + (err.message || err), "error");
  } finally {
    els.svcAddBtn.disabled = false;
  }
}

function svcStartEdit(id) {
  const r = storedCards.find((x) => x.id === id);
  if (!r) return;
  const amt = Number(r.amount) || 0;
  els.svcEditId.value = r.id;
  svcRebuildCardOptions(r.card || "");
  els.svcType.value = amt < 0 ? "use" : "topup";
  els.svcAmount.value = Math.abs(amt);
  els.svcDate.value = r.date || "";
  els.svcAccount.value = r.account || "";
  els.svcExpiry.value = r.expiry || "";
  els.svcNote.value = r.note || "";
  els.svcFormTitle.textContent = "编辑储值卡记录";
  els.svcAddBtn.textContent = "保存修改";
  show(els.svcCancelBtn);
  svcSwitchTab("add");
  window.scrollTo({ top: 0, behavior: "smooth" });
}

async function svcDelete(id) {
  if (!storedLoaded) { setStatus("数据尚未载入完成，请稍候再操作。", "warn"); return; }
  const r = storedCards.find((x) => x.id === id);
  if (!r) return;
  if (!confirm(`确定删除这条储值卡记录吗？\n${r.date || ""} ${r.card} ${fmtAmount(r.amount)}`)) return;
  const snap = storedCards.slice();
  storedCards = storedCards.filter((x) => x.id !== id);
  svcRebuildCardOptions();
  svcRender();
  try {
    await svcPersist({ type: "delete", id });
  } catch (err) {
    storedCards = snap; svcRebuildCardOptions(); svcRender();
    setStatus("删除失败：" + (err.message || err), "error");
  }
}

/* --------------------------- 储值卡 table -------------------------------- */
function svcRender() {
  const monthFilter = svcFilterOn && els.svcFilterDate ? els.svcFilterDate.value.slice(0, 7) : "";
  const q = svcSearchText.trim().toLowerCase();
  let sorted = [...storedCards].sort((a, b) => ((a.date || "") < (b.date || "") ? 1 : (a.date || "") > (b.date || "") ? -1 : 0));
  if (q) {
    sorted = sorted.filter((r) =>
      (r.card || "").toLowerCase().includes(q) ||
      (r.account || "").toLowerCase().includes(q) ||
      (r.note || "").toLowerCase().includes(q));
  }
  let view, limited = false;
  if (monthFilter) view = sorted.filter((r) => (r.date || "").slice(0, 7) === monthFilter);
  else if (svcShowAll || q) view = sorted;
  else { view = sorted.slice(0, PAGE_LIMIT); limited = sorted.length > PAGE_LIMIT; }

  els.svcBody.innerHTML = "";
  let prevDate = null, dateBand = 0;
  for (const r of view) {
    const dk = r.date || "";
    if (dk !== prevDate) { if (prevDate !== null) dateBand ^= 1; prevDate = dk; }
    const amt = Number(r.amount) || 0;
    const tr = document.createElement("tr");
    tr.className = dateBand ? "date-band-b" : "date-band-a";
    tr.dataset.date = dk;
    tr.innerHTML = `
      <td>${escapeHtml(r.date || "")}</td>
      <td>${escapeHtml(r.card || "")}</td>
      <td class="num strong ${amt < 0 ? "neg" : "pos"}">${fmtAmount(amt)}</td>
      <td>${escapeHtml(r.account || "")}</td>
      <td>${escapeHtml(r.expiry || "")}</td>
      <td>${escapeHtml(r.note || "")}</td>
      <td class="actions"></td>`;
    const actions = tr.querySelector(".actions");
    const editB = document.createElement("button");
    editB.className = "btn btn-mini"; editB.textContent = "编辑";
    editB.onclick = () => svcStartEdit(r.id);
    const delB = document.createElement("button");
    delB.className = "btn btn-mini btn-danger"; delB.textContent = "删除";
    delB.onclick = () => svcDelete(r.id);
    actions.appendChild(editB); actions.appendChild(delB);
    els.svcBody.appendChild(tr);
  }

  const total = storedCards.length;
  const amtSum = view.reduce((s, r) => s + (Number(r.amount) || 0), 0);
  const anyFilter = !!monthFilter || !!q;
  if (anyFilter) els.svcRecordCount.textContent = `${view.length} 条，合计 ${fmtAmount(amtSum)}`;
  else if (svcShowAll) els.svcRecordCount.textContent = `显示全部 ${total} 条`;
  else els.svcRecordCount.textContent = limited ? `显示最近 ${view.length} 条（共 ${total} 条）` : `共 ${total} 条`;

  els.svcClearFilterBtn.classList.toggle("hidden", !anyFilter);
  els.svcShowAllBtn.classList.toggle("hidden", anyFilter || (!limited && !svcShowAll));
  els.svcShowAllBtn.textContent = svcShowAll ? "显示50条" : "显示全部";
  // Reflect active filter count on the sticky filter toggle.
  listFilterFor("svc", (monthFilter ? 1 : 0) + (q ? 1 : 0));
  els.svcEmptyHint.classList.toggle("hidden", view.length !== 0);
}

/* --------------------------- 储值卡 balances ----------------------------- */
function svcRenderChart() {
  // Aggregate per card: balance = Σamount; account/expiry = most-recent non-empty.
  const map = new Map(); // card -> {balance, account, expiry, akey, ekey}
  for (const r of storedCards) {
    const card = (r.card || "").trim();
    if (!card) continue;
    let e = map.get(card);
    if (!e) { e = { balance: 0, account: "", expiry: "", akey: "", ekey: "" }; map.set(card, e); }
    e.balance += Number(r.amount) || 0;
    const rk = (r.date || "") + "|" + (r.modified || "");
    if ((r.account || "").trim() && rk >= e.akey) { e.account = r.account.trim(); e.akey = rk; }
    if ((r.expiry || "").trim() && rk >= e.ekey) { e.expiry = r.expiry.trim(); e.ekey = rk; }
  }
  const list = [...map.entries()].sort((a, b) => b[1].balance - a[1].balance);
  const grand = list.reduce((s, [, v]) => s + v.balance, 0);
  els.svcChartTotal.textContent = fmtAmount(grand);

  const has = list.length > 0;
  els.svcChartEmpty.classList.toggle("hidden", has);
  els.svcSummaryBody.innerHTML = "";
  if (!has) return;

  for (const [card, v] of list) {
    const bal = round2(v.balance);
    const tr = document.createElement("tr");
    tr.innerHTML =
      `<td>${escapeHtml(card)}</td>` +
      `<td>${escapeHtml(v.account)}</td>` +
      `<td class="num strong ${bal < 0 ? "neg" : "pos"}">${fmtAmount(bal)}</td>` +
      `<td>${escapeHtml(v.expiry)}</td>`;
    els.svcSummaryBody.appendChild(tr);
  }
}

/* --------------------------- 储值卡 tabs --------------------------------- */
function svcSwitchTab(name) {
  svcTab = name;
  const tabs = {
    add: { panel: els.svcTabAdd, btn: els.svcTabAddBtn },
    list: { panel: els.svcTabList, btn: els.svcTabListBtn },
    chart: { panel: els.svcTabChart, btn: els.svcTabChartBtn },
  };
  for (const k in tabs) {
    const active = k === name;
    if (tabs[k].panel) tabs[k].panel.classList.toggle("hidden", !active);
    if (tabs[k].btn) tabs[k].btn.classList.toggle("active", active);
  }
  if (name === "chart") svcRenderChart();
}

function svcWireEvents() {
  els.svcTabAddBtn.onclick = () => svcSwitchTab("add");
  els.svcTabListBtn.onclick = () => svcSwitchTab("list");
  els.svcTabChartBtn.onclick = () => svcSwitchTab("chart");
  listFilterInit("svc");

  els.svcForm.addEventListener("submit", svcOnSubmit);
  els.svcCancelBtn.onclick = svcResetForm;
  els.svcCard.addEventListener("change", svcCardOnChange);

  els.svcFilterDate.addEventListener("change", () => {
    svcFilterOn = true; svcShowAll = false;
    svcRender();
    els.svcFilterDate.blur();
  });
  els.svcSearchInput.addEventListener("input", () => { svcSearchText = els.svcSearchInput.value; svcRender(); });
  els.svcClearFilterBtn.onclick = () => {
    svcFilterOn = false; svcSearchText = ""; els.svcSearchInput.value = "";
    els.svcFilterDate.value = todayStr(); svcRender();
  };
  els.svcShowAllBtn.onclick = () => { svcShowAll = !svcShowAll; svcRender(); };
}

/* ========================================================================= *
 *                          车辆保养 MODULE (veh*)                            *
 *   Vehicle maintenance ledger. Record:                                     *
 *   {id,vehicle,date,cost,category,odometer(int|null),note,                 *
 *    createdBy,modified}. Chart: 保养费用走势 (by 日期).                     *
 *   vehicle-maintenance.json.                                               *
 * ========================================================================= */
let vehicleRecords = [];
let vehEtag = null;
let vehicleLoaded = false;
let vehShowAll = false;
let vehFilterOn = false;
let vehTab = "list";
let vehSearchText = "";
let vehChartYearVal = null;
const VEH_VEHICLE_CUSTOM = "__custom__";
const VEH_CATEGORY_CUSTOM = "__custom__";

async function vehLoad() {
  if (vehicleLoaded) return;
  setStatus("正在载入车辆保养数据…");
  const token = await getToken();
  await xtResolveFolder(token);
  const r = await xtReadJson(token, VEHICLE_FILE);
  vehicleRecords = (r.data && Array.isArray(r.data.records)) ? r.data.records : [];
  vehEtag = r.etag;
  vehicleLoaded = true;
  vehRebuildVehicleOptions();
  vehRebuildCategoryOptions();
  vehRender();
  setStatus("已载入 " + vehicleRecords.length + " 条保养记录。", "ok", 2000);
}

function vehApplyOp(list, op) {
  const out = list.slice();
  const idx = (id) => out.findIndex((r) => r.id === id);
  if (op.type === "delete") {
    const i = idx(op.id); if (i >= 0) out.splice(i, 1);
    return out;
  }
  const i = idx(op.rec.id);
  if (i >= 0) out[i] = op.rec; else out.push(op.rec);
  return out;
}

async function vehPersist(op) {
  setStatus("正在保存保养记录…");
  const token = await getToken();
  vehEtag = await xtWriteJson(
    token, VEHICLE_FILE, () => ({ records: vehicleRecords }), vehEtag,
    (fresh) => {
      const list = (fresh && Array.isArray(fresh.records)) ? fresh.records : [];
      vehicleRecords = vehApplyOp(list, op);
    },
    () => vehRender()
  );
  setStatus("已保存。", "ok", 3000);
}

/* --------------------------- 车辆保养 dropdowns -------------------------- */
function vehRebuildVehicleOptions(selected) {
  const cur = selected != null ? selected : els.vehVehicle.value;
  const seen = new Set();
  const items = [];
  for (const r of vehicleRecords) {
    const v = (r.vehicle || "").trim();
    if (v && !seen.has(v)) { seen.add(v); items.push(v); }
  }
  items.sort((a, b) => a.localeCompare(b, "zh"));

  els.vehVehicle.innerHTML = "";
  const ph = document.createElement("option");
  ph.value = ""; ph.textContent = "请选择车辆"; ph.disabled = true;
  els.vehVehicle.appendChild(ph);
  for (const v of items) {
    const o = document.createElement("option");
    o.value = v; o.textContent = v;
    els.vehVehicle.appendChild(o);
  }
  const custom = document.createElement("option");
  custom.value = VEH_VEHICLE_CUSTOM; custom.textContent = "＋ 自定义…";
  els.vehVehicle.appendChild(custom);

  if (cur && items.includes(cur)) els.vehVehicle.value = cur;
  else if (cur === VEH_VEHICLE_CUSTOM) els.vehVehicle.value = VEH_VEHICLE_CUSTOM;
  else els.vehVehicle.value = "";
  vehVehicleOnChange();
}

function vehVehicleValue() {
  return els.vehVehicle.value === VEH_VEHICLE_CUSTOM
    ? els.vehVehicleCustom.value.trim()
    : els.vehVehicle.value.trim();
}

function vehVehicleOnChange() {
  const on = els.vehVehicle.value === VEH_VEHICLE_CUSTOM;
  els.vehVehicleCustom.classList.toggle("hidden", !on);
  if (on) els.vehVehicleCustom.focus();
  else els.vehVehicleCustom.value = "";
}

function vehRebuildCategoryOptions(selected) {
  const cur = selected != null ? selected : els.vehCategory.value;
  const seen = new Set();
  const items = [];
  for (const r of vehicleRecords) {
    const c = (r.category || "").trim();
    if (c && !seen.has(c)) { seen.add(c); items.push(c); }
  }
  items.sort((a, b) => a.localeCompare(b, "zh"));

  els.vehCategory.innerHTML = "";
  const ph = document.createElement("option");
  ph.value = ""; ph.textContent = "请选择类型"; ph.disabled = true;
  els.vehCategory.appendChild(ph);
  for (const c of items) {
    const o = document.createElement("option");
    o.value = c; o.textContent = c;
    els.vehCategory.appendChild(o);
  }
  const custom = document.createElement("option");
  custom.value = VEH_CATEGORY_CUSTOM; custom.textContent = "＋ 自定义…";
  els.vehCategory.appendChild(custom);

  if (cur && items.includes(cur)) els.vehCategory.value = cur;
  else if (cur === VEH_CATEGORY_CUSTOM) els.vehCategory.value = VEH_CATEGORY_CUSTOM;
  else els.vehCategory.value = "";
  vehCategoryOnChange();
}

function vehCategoryValue() {
  return els.vehCategory.value === VEH_CATEGORY_CUSTOM
    ? els.vehCategoryCustom.value.trim()
    : els.vehCategory.value.trim();
}

function vehCategoryOnChange() {
  const on = els.vehCategory.value === VEH_CATEGORY_CUSTOM;
  els.vehCategoryCustom.classList.toggle("hidden", !on);
  if (on) els.vehCategoryCustom.focus();
  else els.vehCategoryCustom.value = "";
}

/* --------------------------- 车辆保养 form ------------------------------- */
function vehNum(el) { const v = parseFloat(el.value); return isNaN(v) ? 0 : v; }
function vehOptInt(el) {
  const v = parseFloat(el.value);
  return (el.value.trim() === "" || isNaN(v)) ? null : Math.round(v);
}

function vehResetForm() {
  els.vehForm.reset();
  els.vehEditId.value = "";
  els.vehVehicle.value = "";
  els.vehVehicleCustom.value = "";
  els.vehVehicleCustom.classList.add("hidden");
  els.vehCategory.value = "";
  els.vehCategoryCustom.value = "";
  els.vehCategoryCustom.classList.add("hidden");
  els.vehDate.value = todayStr();
  els.vehFormTitle.textContent = "添加保养记录";
  els.vehAddBtn.textContent = "添加并保存";
  hide(els.vehCancelBtn);
}

async function vehOnSubmit(e) {
  e.preventDefault();
  if (!vehicleLoaded) { setStatus("数据尚未载入完成，请稍候再保存。", "warn"); return; }
  const isEdit = !!els.vehEditId.value;
  const rec = {
    id: els.vehEditId.value || uuid(),
    vehicle: vehVehicleValue(),
    date: els.vehDate.value,
    cost: round2(vehNum(els.vehCost)),
    category: vehCategoryValue(),
    odometer: vehOptInt(els.vehOdometer),
    note: els.vehNote.value.trim(),
    createdBy: (account && (account.name || account.username)) || "",
    modified: new Date().toISOString(),
  };
  if (!rec.vehicle) { setStatus("请填写车辆。", "warn"); return; }
  if (!rec.category) { setStatus("请填写保养类型。", "warn"); return; }
  if (!rec.date) { setStatus("请选择日期。", "warn"); return; }

  const snap = vehicleRecords.slice();
  if (isEdit) {
    const i = vehicleRecords.findIndex((r) => r.id === rec.id);
    if (i >= 0) { rec.createdBy = vehicleRecords[i].createdBy || rec.createdBy; vehicleRecords[i] = rec; }
    else vehicleRecords.push(rec);
  } else {
    vehicleRecords.push(rec);
  }
  els.vehAddBtn.disabled = true;
  vehRebuildVehicleOptions();
  vehRebuildCategoryOptions();
  vehRender();
  try {
    await vehPersist(isEdit ? { type: "edit", rec } : { type: "add", rec });
    clearAuthRedirectState();
    vehResetForm();
    setStatus(isEdit ? "已保存修改。" : "已添加并保存。", "ok", 3000);
  } catch (err) {
    vehicleRecords = snap; vehRebuildVehicleOptions(); vehRebuildCategoryOptions(); vehRender();
    setStatus("保存出错：" + (err.message || err), "error");
  } finally {
    els.vehAddBtn.disabled = false;
  }
}

function vehStartEdit(id) {
  const r = vehicleRecords.find((x) => x.id === id);
  if (!r) return;
  els.vehEditId.value = r.id;
  vehRebuildVehicleOptions(r.vehicle || "");
  vehRebuildCategoryOptions(r.category || "");
  els.vehDate.value = r.date;
  els.vehCost.value = r.cost || "";
  els.vehOdometer.value = (r.odometer == null ? "" : r.odometer);
  els.vehNote.value = r.note || "";
  els.vehFormTitle.textContent = "编辑保养记录";
  els.vehAddBtn.textContent = "保存修改";
  show(els.vehCancelBtn);
  vehSwitchTab("add");
  window.scrollTo({ top: 0, behavior: "smooth" });
}

async function vehDelete(id) {
  if (!vehicleLoaded) { setStatus("数据尚未载入完成，请稍候再操作。", "warn"); return; }
  const r = vehicleRecords.find((x) => x.id === id);
  if (!r) return;
  if (!confirm(`确定删除这条保养记录吗？\n${r.date} ${r.vehicle} ${fmtAmount(r.cost)}`)) return;
  const snap = vehicleRecords.slice();
  vehicleRecords = vehicleRecords.filter((x) => x.id !== id);
  vehRebuildVehicleOptions();
  vehRebuildCategoryOptions();
  vehRender();
  try {
    await vehPersist({ type: "delete", id });
  } catch (err) {
    vehicleRecords = snap; vehRebuildVehicleOptions(); vehRebuildCategoryOptions(); vehRender();
    setStatus("删除失败：" + (err.message || err), "error");
  }
}

/* --------------------------- 车辆保养 table ------------------------------ */
function vehRender() {
  const monthFilter = vehFilterOn && els.vehFilterDate ? els.vehFilterDate.value.slice(0, 7) : "";
  const q = vehSearchText.trim().toLowerCase();
  let sorted = [...vehicleRecords].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  if (q) {
    sorted = sorted.filter((r) =>
      (r.vehicle || "").toLowerCase().includes(q) ||
      (r.category || "").toLowerCase().includes(q) ||
      (r.note || "").toLowerCase().includes(q));
  }
  let view, limited = false;
  if (monthFilter) view = sorted.filter((r) => (r.date || "").slice(0, 7) === monthFilter);
  else if (vehShowAll || q) view = sorted;
  else { view = sorted.slice(0, PAGE_LIMIT); limited = sorted.length > PAGE_LIMIT; }

  els.vehBody.innerHTML = "";
  let prevDate = null, dateBand = 0;
  for (const r of view) {
    if (r.date !== prevDate) { if (prevDate !== null) dateBand ^= 1; prevDate = r.date; }
    const tr = document.createElement("tr");
    tr.className = dateBand ? "date-band-b" : "date-band-a";
    tr.dataset.date = r.date || "";
    const odo = (r.odometer == null || r.odometer === "") ? "" : fmtInt(r.odometer);
    tr.innerHTML = `
      <td>${escapeHtml(r.date)}</td>
      <td>${escapeHtml(r.vehicle || "")}</td>
      <td>${escapeHtml(r.category || "")}</td>
      <td class="num">${fmtAmount(r.cost)}</td>
      <td class="num">${escapeHtml(odo)}</td>
      <td>${escapeHtml(r.note || "")}</td>
      <td class="actions"></td>`;
    const actions = tr.querySelector(".actions");
    const editB = document.createElement("button");
    editB.className = "btn btn-mini"; editB.textContent = "编辑";
    editB.onclick = () => vehStartEdit(r.id);
    const delB = document.createElement("button");
    delB.className = "btn btn-mini btn-danger"; delB.textContent = "删除";
    delB.onclick = () => vehDelete(r.id);
    actions.appendChild(editB); actions.appendChild(delB);
    els.vehBody.appendChild(tr);
  }

  const total = vehicleRecords.length;
  const costSum = view.reduce((s, r) => s + (Number(r.cost) || 0), 0);
  const anyFilter = !!monthFilter || !!q;
  if (anyFilter) els.vehRecordCount.textContent = `${view.length} 条，费用 ${fmtAmount(costSum)}`;
  else if (vehShowAll) els.vehRecordCount.textContent = `显示全部 ${total} 条`;
  else els.vehRecordCount.textContent = limited ? `显示最近 ${view.length} 条（共 ${total} 条）` : `共 ${total} 条`;

  els.vehClearFilterBtn.classList.toggle("hidden", !anyFilter);
  els.vehShowAllBtn.classList.toggle("hidden", anyFilter || (!limited && !vehShowAll));
  els.vehShowAllBtn.textContent = vehShowAll ? "显示50条" : "显示全部";
  // Reflect active filter count on the sticky filter toggle.
  listFilterFor("veh", (monthFilter ? 1 : 0) + (q ? 1 : 0));
  els.vehEmptyHint.classList.toggle("hidden", view.length !== 0);
}

/* --------------------------- 车辆保养 chart ------------------------------ */
function vehYears() {
  const s = new Set();
  for (const r of vehicleRecords) if (r.date && r.date.length >= 4) s.add(r.date.slice(0, 4));
  return [...s].sort().reverse();
}

function vehRenderChart() {
  const years = vehYears();
  if (!vehChartYearVal) vehChartYearVal = "all";
  els.vehChartYear.innerHTML = "";
  const optAll = document.createElement("option");
  optAll.value = "all"; optAll.textContent = "全部年度";
  if (vehChartYearVal === "all") optAll.selected = true;
  els.vehChartYear.appendChild(optAll);
  for (const y of years) {
    const o = document.createElement("option");
    o.value = y; o.textContent = y + " 年"; if (y === vehChartYearVal) o.selected = true;
    els.vehChartYear.appendChild(o);
  }

  const year = vehChartYearVal;
  let buckets = []; // {label, cost}
  const index = new Map();
  if (year === "all") {
    const keys = new Set();
    for (const r of vehicleRecords) if (r.date && r.date.length >= 7) keys.add(r.date.slice(0, 7));
    const ordered = [...keys].sort();
    if (ordered.length) {
      const [y0, m0] = ordered[0].split("-").map(Number);
      const [y1, m1] = ordered[ordered.length - 1].split("-").map(Number);
      let yy = y0, mm = m0;
      while (yy < y1 || (yy === y1 && mm <= m1)) {
        const key = `${yy}-${String(mm).padStart(2, "0")}`;
        const b = { label: `${String(yy).slice(2)}/${mm}`, cost: 0 };
        index.set(key, b); buckets.push(b);
        mm++; if (mm > 12) { mm = 1; yy++; }
      }
    }
  } else {
    for (let m = 1; m <= 12; m++) {
      const b = { label: MONTH_LABELS[m - 1], cost: 0 };
      index.set(`${year}-${String(m).padStart(2, "0")}`, b);
      buckets.push(b);
    }
  }

  for (const r of vehicleRecords) {
    if (!r.date || r.date.length < 7) continue;
    if (year !== "all" && r.date.slice(0, 4) !== year) continue;
    const b = index.get(r.date.slice(0, 7));
    if (b) b.cost += Number(r.cost) || 0;
  }
  const grand = buckets.reduce((s, b) => s + b.cost, 0);
  els.vehChartTitle.textContent = (year === "all" ? "全部年度" : year + " 年度") + "保养费用";
  els.vehChartTotal.textContent = fmtAmount(grand);

  // Only show months that actually have maintenance spending.
  buckets = buckets.filter((b) => b.cost !== 0);

  const has = grand > 0;
  els.vehChartEmpty.classList.toggle("hidden", has);
  if (!has) {
    els.vehWaterfall.innerHTML = ""; els.vehMonthBars.innerHTML = "";
    return;
  }

  vehBuildWaterfall(buckets, grand);
  vehBuildMonthBars(buckets);
}

function vehBuildWaterfall(buckets, grand) {
  const max = grand || 1;
  els.vehWaterfall.innerHTML = "";
  let run = 0;
  buckets.forEach((b, i) => {
    const v = b.cost;
    const basePct = (run / max) * 100;
    const fillPct = (v / max) * 100;
    const topPct = basePct + fillPct;
    const col = document.createElement("div");
    col.className = "wf-col";
    const connector = (i > 0 && v)
      ? `<div class="wf-connector" style="bottom:${basePct}%"></div>` : "";
    col.innerHTML =
      `<div class="wf-track">` +
        connector +
        (v ? `<div class="wf-fill" style="bottom:${basePct}%;height:${fillPct}%"></div>` : "") +
        (v ? `<div class="wf-val" style="bottom:${topPct}%">${fmtInt(v)}</div>` : "") +
      `</div>` +
      `<div class="wf-name">${b.label}</div>`;
    run += v;
    els.vehWaterfall.appendChild(col);
  });
  const tot = document.createElement("div");
  tot.className = "wf-col wf-total";
  tot.innerHTML =
    `<div class="wf-track">` +
      `<div class="wf-fill total" style="bottom:0;height:100%"></div>` +
      `<div class="wf-val" style="bottom:100%">${fmtInt(grand)}</div>` +
    `</div>` +
    `<div class="wf-name">合计</div>`;
  els.vehWaterfall.appendChild(tot);
}

function vehBuildMonthBars(buckets) {
  let max = 1;
  for (const b of buckets) max = Math.max(max, b.cost);
  els.vehMonthBars.innerHTML = "";
  for (const b of buckets) {
    const v = b.cost;
    const col = document.createElement("div");
    col.className = "mb-col";
    const h = (v / max) * 100;
    const inner = v ? `<div class="mb-seg" style="height:${h}%;background:#118DFF" title="${fmtInt(v)}"></div>` : "";
    col.innerHTML =
      `<div class="mb-val">${v ? fmtInt(v) : ""}</div>` +
      `<div class="mb-track">${inner}</div>` +
      `<div class="mb-name">${b.label}</div>`;
    els.vehMonthBars.appendChild(col);
  }
}

/* --------------------------- 车辆保养 tabs ------------------------------- */
function vehSwitchTab(name) {
  vehTab = name;
  const tabs = {
    add: { panel: els.vehTabAdd, btn: els.vehTabAddBtn },
    list: { panel: els.vehTabList, btn: els.vehTabListBtn },
    chart: { panel: els.vehTabChart, btn: els.vehTabChartBtn },
  };
  for (const k in tabs) {
    const active = k === name;
    if (tabs[k].panel) tabs[k].panel.classList.toggle("hidden", !active);
    if (tabs[k].btn) tabs[k].btn.classList.toggle("active", active);
  }
  if (name === "chart") vehRenderChart();
}

function vehWireEvents() {
  els.vehTabAddBtn.onclick = () => vehSwitchTab("add");
  els.vehTabListBtn.onclick = () => vehSwitchTab("list");
  els.vehTabChartBtn.onclick = () => vehSwitchTab("chart");
  listFilterInit("veh");

  els.vehForm.addEventListener("submit", vehOnSubmit);
  els.vehCancelBtn.onclick = vehResetForm;
  els.vehVehicle.addEventListener("change", vehVehicleOnChange);
  els.vehCategory.addEventListener("change", vehCategoryOnChange);

  els.vehFilterDate.addEventListener("change", () => {
    vehFilterOn = true; vehShowAll = false;
    vehRender();
    els.vehFilterDate.blur();
  });
  els.vehSearchInput.addEventListener("input", () => { vehSearchText = els.vehSearchInput.value; vehRender(); });
  els.vehClearFilterBtn.onclick = () => {
    vehFilterOn = false; vehSearchText = ""; els.vehSearchInput.value = "";
    els.vehFilterDate.value = todayStr(); vehRender();
  };
  els.vehShowAllBtn.onclick = () => { vehShowAll = !vehShowAll; vehRender(); };
  els.vehChartYear.onchange = () => { vehChartYearVal = els.vehChartYear.value; vehRenderChart(); };
}

/* ========================================================================= *
 *                    健康 MODULE (hw 体重 / hb 血压 / hp 经期)               *
 *   Three datasets under one mode with a 体重/血压/经期 sub-switch.           *
 *   Weight record: {id,person,date,weight,height(int|null),bmi(num|null),   *
 *                   note,createdBy,modified}  -> health-weight.json          *
 *   BP record: {id,person,date,systolic,diastolic,pulse(int|null),note,     *
 *               createdBy,modified}           -> health-bp.json              *
 *   Period record: {id,date,note,excludePreviousInterval,createdBy,modified} *
 *                                              -> health-period.json          *
 *   Charts: per-person time-series line charts (shared SVG helper).         *
 * ========================================================================= */
let weightRecords = [];
let bpRecords = [];
let periodRecords = [];
let hwEtag = null;
let hbEtag = null;
let hpEtag = null;
let healthLoaded = false;
let heaSub = "weight";
// 体重 state
let hwShowAll = false, hwFilterOn = false, hwTab = "list", hwSearchText = "", hwChartPersonVal = null;
// 血压 state
let hbShowAll = false, hbFilterOn = false, hbTab = "list", hbSearchText = "", hbChartPersonVal = null;
// 经期 state
let hpTab = "list", hpSearchText = "", hpImportParsed = null;
let hpRangeValue = "3y";
const HP_RANGE_STORAGE_KEY = "health-period-chart-range";
const HW_PERSON_CUSTOM = "__custom__";
const HB_PERSON_CUSTOM = "__custom__";

async function heaLoad() {
  if (healthLoaded) return;
  setStatus("正在载入健康数据…");
  const token = await getToken();
  await xtResolveFolder(token);
  const rw = await xtReadJson(token, HEALTH_WEIGHT_FILE);
  weightRecords = (rw.data && Array.isArray(rw.data.records)) ? rw.data.records : [];
  hwEtag = rw.etag;
  const rb = await xtReadJson(token, HEALTH_BP_FILE);
  bpRecords = (rb.data && Array.isArray(rb.data.records)) ? rb.data.records : [];
  hbEtag = rb.etag;
  const rp = await xtReadJson(token, HEALTH_PERIOD_FILE);
  periodRecords = (rp.data && Array.isArray(rp.data.records)) ? rp.data.records : [];
  hpEtag = rp.etag;
  healthLoaded = true;
  hwRebuildPersonOptions(); hwRender();
  hbRebuildPersonOptions(); hbRender();
  hpRender();
  setStatus("已载入 体重 " + weightRecords.length + " 条、血压 " + bpRecords.length +
    " 条、经期 " + periodRecords.length + " 条。", "ok", 2500);
}

/* --------------------------- 健康 sub-switch ----------------------------- */
function heaSwitchSub(name) {
  heaSub = name;
  const isW = name === "weight";
  const isB = name === "bp";
  const isP = name === "period";
  els.heaSubWeightBtn.classList.toggle("active", isW);
  els.heaSubBpBtn.classList.toggle("active", isB);
  els.heaSubPeriodBtn.classList.toggle("active", isP);
  els.hwSub.classList.toggle("hidden", !isW);
  els.hbSub.classList.toggle("hidden", !isB);
  els.hpSub.classList.toggle("hidden", !isP);
  syncStickyNavOffsets();
}

/* --------------------------- shared op helper ---------------------------- */
function healthApplyOp(list, op) {
  const out = list.slice();
  const idx = (id) => out.findIndex((r) => r.id === id);
  if (op.type === "batch") {
    for (const rec of op.records || []) {
      const i = out.findIndex((r) => r.date === rec.date);
      if (i < 0) out.push(rec);
      else if (op.overwrite && (rec.note || rec.excludePreviousInterval)) {
        out[i] = Object.assign({}, out[i], {
          note: rec.note || out[i].note || "",
          excludePreviousInterval: !!(rec.excludePreviousInterval || out[i].excludePreviousInterval),
          modified: rec.modified,
        });
      }
    }
    return out;
  }
  if (op.type === "delete") {
    const i = idx(op.id); if (i >= 0) out.splice(i, 1);
    return out;
  }
  const i = idx(op.rec.id);
  if (i >= 0) out[i] = op.rec; else out.push(op.rec);
  return out;
}

/* --------------------------- shared line chart --------------------------- */
// series: [{ name, color, points:[{t:ms, v:number}] }]. fmtV formats a value.
function heaRenderLine(svgEl, legendEl, emptyEl, series, fmtV) {
  const clean = series
    .map((s) => ({
      name: s.name, color: s.color,
      points: s.points
        .filter((p) => p.v != null && !isNaN(p.v) && p.t)
        .sort((a, b) => a.t - b.t),
    }))
    .filter((s) => s.points.length);
  const any = clean.length > 0;
  emptyEl.classList.toggle("hidden", any);
  legendEl.innerHTML = "";
  if (!any) { svgEl.innerHTML = ""; return; }

  const W = 760, H = 320, padL = 46, padR = 14, padT = 14, padB = 38;
  svgEl.setAttribute("viewBox", `0 0 ${W} ${H}`);
  let allT = [], allV = [];
  for (const s of clean) for (const p of s.points) { allT.push(p.t); allV.push(p.v); }
  let tMin = Math.min(...allT), tMax = Math.max(...allT);
  let vMin = Math.min(...allV), vMax = Math.max(...allV);
  if (tMin === tMax) { tMin -= 86400000; tMax += 86400000; }
  let vPad = (vMax - vMin) * 0.12 || Math.max(1, Math.abs(vMax) * 0.1);
  vMin -= vPad; vMax += vPad;
  const xOf = (t) => padL + (t - tMin) / (tMax - tMin) * (W - padL - padR);
  const yOf = (v) => H - padB - (v - vMin) / (vMax - vMin) * (H - padT - padB);
  const fmtDate = (t) => {
    const d = new Date(t);
    return `${String(d.getFullYear()).slice(2)}/${d.getMonth() + 1}/${d.getDate()}`;
  };

  let svg = "";
  // horizontal gridlines + y labels
  for (let i = 0; i <= 4; i++) {
    const v = vMin + (i / 4) * (vMax - vMin);
    const y = yOf(v);
    svg += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" class="lc-grid"/>`;
    svg += `<text x="${padL - 6}" y="${(y + 3).toFixed(1)}" class="lc-ylabel">${fmtV(v)}</text>`;
  }
  // x date labels
  for (let i = 0; i <= 4; i++) {
    const t = tMin + (i / 4) * (tMax - tMin);
    const x = xOf(t);
    svg += `<text x="${x.toFixed(1)}" y="${H - padB + 16}" class="lc-xlabel">${fmtDate(t)}</text>`;
  }
  // series polylines + dots
  for (const s of clean) {
    const pts = s.points.map((p) => `${xOf(p.t).toFixed(1)},${yOf(p.v).toFixed(1)}`).join(" ");
    svg += `<polyline class="lc-line" points="${pts}" style="stroke:${s.color}"/>`;
    for (const p of s.points) {
      svg += `<circle cx="${xOf(p.t).toFixed(1)}" cy="${yOf(p.v).toFixed(1)}" r="2.6" style="fill:${s.color}"/>`;
    }
  }
  svgEl.innerHTML = svg;

  for (const s of clean) {
    const last = s.points[s.points.length - 1];
    legendEl.insertAdjacentHTML("beforeend",
      `<span class="ll-item"><span class="ll-dot" style="background:${s.color}"></span>` +
      `${escapeHtml(s.name)} <b>${fmtV(last.v)}</b></span>`);
  }
}

function heaPersons(records) {
  const seen = new Set(), out = [];
  for (const r of records) {
    const p = (r.person || "").trim();
    if (p && !seen.has(p)) { seen.add(p); out.push(p); }
  }
  return out.sort((a, b) => a.localeCompare(b, "zh"));
}

// Person with the most records (default chart selection).
function heaTopPerson(records) {
  const cnt = new Map();
  for (const r of records) {
    const p = (r.person || "").trim();
    if (p) cnt.set(p, (cnt.get(p) || 0) + 1);
  }
  let best = "", bestN = -1;
  for (const [p, n] of cnt) if (n > bestN) { best = p; bestN = n; }
  return best;
}

function dateMs(s) {
  if (!s || s.length < 10) return null;
  const [y, m, d] = s.split("-").map(Number);
  if (!y || !m || !d) return null;
  return new Date(y, m - 1, d).getTime();
}

/* ======================= 体重 (hw*) ====================================== */
async function hwPersist(op) {
  setStatus("正在保存体重记录…");
  const token = await getToken();
  hwEtag = await xtWriteJson(
    token, HEALTH_WEIGHT_FILE, () => ({ records: weightRecords }), hwEtag,
    (fresh) => {
      const list = (fresh && Array.isArray(fresh.records)) ? fresh.records : [];
      weightRecords = healthApplyOp(list, op);
    },
    () => hwRender()
  );
  setStatus("已保存。", "ok", 3000);
}

function hwRebuildPersonOptions(selected) {
  const cur = selected != null ? selected : els.hwPerson.value;
  const persons = heaPersons(weightRecords);
  els.hwPerson.innerHTML = "";
  const ph = document.createElement("option");
  ph.value = ""; ph.textContent = "请选择姓名"; ph.disabled = true;
  els.hwPerson.appendChild(ph);
  for (const p of persons) {
    const o = document.createElement("option"); o.value = p; o.textContent = p;
    els.hwPerson.appendChild(o);
  }
  const custom = document.createElement("option");
  custom.value = HW_PERSON_CUSTOM; custom.textContent = "＋ 自定义…";
  els.hwPerson.appendChild(custom);
  if (cur && persons.includes(cur)) els.hwPerson.value = cur;
  else if (cur === HW_PERSON_CUSTOM) els.hwPerson.value = HW_PERSON_CUSTOM;
  else els.hwPerson.value = "";
  hwPersonOnChange();
}

function hwPersonValue() {
  return els.hwPerson.value === HW_PERSON_CUSTOM
    ? els.hwPersonCustom.value.trim() : els.hwPerson.value.trim();
}

function hwPersonOnChange() {
  const on = els.hwPerson.value === HW_PERSON_CUSTOM;
  els.hwPersonCustom.classList.toggle("hidden", !on);
  if (on) els.hwPersonCustom.focus();
  else els.hwPersonCustom.value = "";
}

function hwComputeBmi(weight, height) {
  if (weight == null || !height) return null;
  const m = height / 100;
  if (m <= 0) return null;
  return round1(weight / (m * m));
}

function hwUpdateBmiHint() {
  const w = parseFloat(els.hwWeight.value);
  const h = parseFloat(els.hwHeight.value);
  const bmi = hwComputeBmi(isNaN(w) ? null : w, isNaN(h) ? null : Math.round(h));
  els.hwBmiHint.textContent = bmi != null ? "自动计算 BMI：" + bmi : "";
}

function hwResetForm() {
  els.hwForm.reset();
  els.hwEditId.value = "";
  els.hwPerson.value = "";
  els.hwPersonCustom.value = "";
  els.hwPersonCustom.classList.add("hidden");
  els.hwDate.value = todayStr();
  els.hwBmiHint.textContent = "";
  els.hwFormTitle.textContent = "添加体重记录";
  els.hwAddBtn.textContent = "添加并保存";
  hide(els.hwCancelBtn);
}

async function hwOnSubmit(e) {
  e.preventDefault();
  if (!healthLoaded) { setStatus("数据尚未载入完成，请稍候再保存。", "warn"); return; }
  const isEdit = !!els.hwEditId.value;
  const w = parseFloat(els.hwWeight.value);
  if (isNaN(w)) { setStatus("请输入体重。", "warn"); return; }
  const hv = parseFloat(els.hwHeight.value);
  const height = (els.hwHeight.value.trim() === "" || isNaN(hv)) ? null : Math.round(hv);
  const weight = round1(w);
  const rec = {
    id: els.hwEditId.value || uuid(),
    person: hwPersonValue(),
    date: els.hwDate.value,
    weight: weight,
    height: height,
    bmi: hwComputeBmi(weight, height),
    note: els.hwNote.value.trim(),
    createdBy: (account && (account.name || account.username)) || "",
    modified: new Date().toISOString(),
  };
  if (!rec.person) { setStatus("请填写姓名。", "warn"); return; }
  if (!rec.date) { setStatus("请选择日期。", "warn"); return; }

  const snap = weightRecords.slice();
  if (isEdit) {
    const i = weightRecords.findIndex((r) => r.id === rec.id);
    if (i >= 0) { rec.createdBy = weightRecords[i].createdBy || rec.createdBy; weightRecords[i] = rec; }
    else weightRecords.push(rec);
  } else {
    weightRecords.push(rec);
  }
  els.hwAddBtn.disabled = true;
  hwRebuildPersonOptions();
  hwRender();
  try {
    await hwPersist(isEdit ? { type: "edit", rec } : { type: "add", rec });
    clearAuthRedirectState();
    hwResetForm();
    setStatus(isEdit ? "已保存修改。" : "已添加并保存。", "ok", 3000);
  } catch (err) {
    weightRecords = snap; hwRebuildPersonOptions(); hwRender();
    setStatus("保存出错：" + (err.message || err), "error");
  } finally {
    els.hwAddBtn.disabled = false;
  }
}

function hwStartEdit(id) {
  const r = weightRecords.find((x) => x.id === id);
  if (!r) return;
  els.hwEditId.value = r.id;
  hwRebuildPersonOptions(r.person || "");
  els.hwDate.value = r.date;
  els.hwWeight.value = (r.weight == null ? "" : r.weight);
  els.hwHeight.value = (r.height == null ? "" : r.height);
  els.hwNote.value = r.note || "";
  hwUpdateBmiHint();
  els.hwFormTitle.textContent = "编辑体重记录";
  els.hwAddBtn.textContent = "保存修改";
  show(els.hwCancelBtn);
  hwSwitchTab("add");
  window.scrollTo({ top: 0, behavior: "smooth" });
}

async function hwDelete(id) {
  if (!healthLoaded) { setStatus("数据尚未载入完成，请稍候再操作。", "warn"); return; }
  const r = weightRecords.find((x) => x.id === id);
  if (!r) return;
  if (!confirm(`确定删除这条体重记录吗？\n${r.date} ${r.person} ${r.weight}kg`)) return;
  const snap = weightRecords.slice();
  weightRecords = weightRecords.filter((x) => x.id !== id);
  hwRebuildPersonOptions();
  hwRender();
  try {
    await hwPersist({ type: "delete", id });
  } catch (err) {
    weightRecords = snap; hwRebuildPersonOptions(); hwRender();
    setStatus("删除失败：" + (err.message || err), "error");
  }
}

function hwRender() {
  hwUpdateCurveTabVisibility();
  const monthFilter = hwFilterOn && els.hwFilterDate ? els.hwFilterDate.value.slice(0, 7) : "";
  const q = hwSearchText.trim().toLowerCase();
  let sorted = [...weightRecords].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  if (q) {
    sorted = sorted.filter((r) =>
      (r.person || "").toLowerCase().includes(q) || (r.note || "").toLowerCase().includes(q));
  }
  let view, limited = false;
  if (monthFilter) view = sorted.filter((r) => (r.date || "").slice(0, 7) === monthFilter);
  else if (hwShowAll || q) view = sorted;
  else { view = sorted.slice(0, PAGE_LIMIT); limited = sorted.length > PAGE_LIMIT; }

  els.hwBody.innerHTML = "";
  let prevDate = null, dateBand = 0;
  for (const r of view) {
    if (r.date !== prevDate) { if (prevDate !== null) dateBand ^= 1; prevDate = r.date; }
    const tr = document.createElement("tr");
    tr.className = dateBand ? "date-band-b" : "date-band-a";
    tr.dataset.date = r.date || "";
    const wt = (r.weight == null ? "" : r.weight);
    const ht = (r.height == null || r.height === "") ? "" : fmtInt(r.height);
    const bmi = (r.bmi == null || r.bmi === "") ? "" : r.bmi;
    tr.innerHTML = `
      <td>${escapeHtml(r.date)}</td>
      <td>${escapeHtml(r.person || "")}</td>
      <td class="num">${escapeHtml(String(wt))}</td>
      <td class="num">${escapeHtml(ht)}</td>
      <td class="num">${escapeHtml(String(bmi))}</td>
      <td>${escapeHtml(r.note || "")}</td>
      <td class="actions"></td>`;
    const actions = tr.querySelector(".actions");
    const editB = document.createElement("button");
    editB.className = "btn btn-mini"; editB.textContent = "编辑";
    editB.onclick = () => hwStartEdit(r.id);
    const delB = document.createElement("button");
    delB.className = "btn btn-mini btn-danger"; delB.textContent = "删除";
    delB.onclick = () => hwDelete(r.id);
    actions.appendChild(editB); actions.appendChild(delB);
    els.hwBody.appendChild(tr);
  }

  const total = weightRecords.length;
  const anyFilter = !!monthFilter || !!q;
  if (anyFilter) els.hwRecordCount.textContent = `${view.length} 条`;
  else if (hwShowAll) els.hwRecordCount.textContent = `显示全部 ${total} 条`;
  else els.hwRecordCount.textContent = limited ? `显示最近 ${view.length} 条（共 ${total} 条）` : `共 ${total} 条`;

  els.hwClearFilterBtn.classList.toggle("hidden", !anyFilter);
  els.hwShowAllBtn.classList.toggle("hidden", anyFilter || (!limited && !hwShowAll));
  els.hwShowAllBtn.textContent = hwShowAll ? "显示50条" : "显示全部";
  // Reflect active filter count on the sticky filter toggle.
  listFilterFor("hw", (monthFilter ? 1 : 0) + (q ? 1 : 0));
  els.hwEmptyHint.classList.toggle("hidden", view.length !== 0);
}

function hwRenderChart() {
  const persons = heaPersons(weightRecords);
  if (!hwChartPersonVal || !persons.includes(hwChartPersonVal)) hwChartPersonVal = heaTopPerson(weightRecords);
  els.hwChartPerson.innerHTML = "";
  for (const p of persons) {
    const o = document.createElement("option");
    o.value = p; o.textContent = p; if (p === hwChartPersonVal) o.selected = true;
    els.hwChartPerson.appendChild(o);
  }
  const person = hwChartPersonVal;
  const points = weightRecords
    .filter((r) => (r.person || "").trim() === person)
    .map((r) => ({ t: dateMs(r.date), v: (r.weight == null ? null : Number(r.weight)) }));
  heaRenderLine(
    els.hwChartSvg, els.hwChartLegend, els.hwChartEmpty,
    [{ name: (person || "") + " 体重(kg)", color: "#118DFF", points }],
    (v) => (Math.round(v * 10) / 10).toFixed(1)
  );
}

function hwSwitchTab(name) {
  hwTab = name;
  const tabs = {
    add: { panel: els.hwTabAdd, btn: els.hwTabAddBtn },
    list: { panel: els.hwTabList, btn: els.hwTabListBtn },
    chart: { panel: els.hwTabChart, btn: els.hwTabChartBtn },
    curve: { panel: els.hwTabCurve, btn: els.hwTabCurveBtn },
  };
  for (const k in tabs) {
    const active = k === name;
    if (tabs[k].panel) tabs[k].panel.classList.toggle("hidden", !active);
    if (tabs[k].btn) tabs[k].btn.classList.toggle("active", active);
  }
  if (name === "chart") hwRenderChart();
  if (name === "curve") hwRenderCurves();
}

/* 2023 版中国女童生长标准 [x, P3, 中位数, P97]（完整 0–7 岁，横轴自动裁剪） */
const GROWTH_STD = {
  ageWeight: [[0,2.7,3.3,4.1],[1,3.5,4.3,5.3],[2,4.4,5.4,6.6],[3,5.1,6.2,7.6],[4,5.6,6.9,8.4],[5,6,7.4,9.1],[6,6.4,7.8,9.6],[7,6.7,8.1,10],[8,6.9,8.4,10.4],[9,7.2,8.7,10.8],[10,7.4,9,11.1],[11,7.6,9.2,11.4],[12,7.7,9.4,11.6],[13,7.9,9.6,11.9],[14,8.1,9.8,12.2],[15,8.3,10,12.4],[16,8.4,10.3,12.7],[17,8.6,10.5,12.9],[18,8.8,10.7,13.2],[19,9,10.9,13.5],[20,9.1,11.1,13.8],[21,9.3,11.3,14],[22,9.5,11.5,14.3],[23,9.7,11.7,14.6],[24,9.8,11.9,14.8],[27,10.3,12.5,15.5],[30,10.7,13,16.2],[33,11.1,13.6,16.9],[36,11.5,14.1,17.7],[39,12,14.7,18.4],[42,12.4,15.2,19.1],[45,12.8,15.7,19.8],[48,13.1,16.2,20.5],[51,13.5,16.7,21.1],[54,13.9,17.2,21.9],[57,14.3,17.8,22.6],[60,14.7,18.4,23.4],[63,15.1,19,24.3],[66,15.5,19.6,25.1],[69,15.9,20.2,26],[72,16.3,20.7,26.8],[75,16.7,21.3,27.6],[78,17,21.8,28.5],[81,17.4,22.4,29.3]],
  ageHeight: [[0,46.8,50.3,53.8],[1,50.4,54.1,57.8],[2,53.8,57.7,61.6],[3,56.7,60.8,64.8],[4,59.1,63.3,67.4],[5,61,65.3,69.6],[6,62.7,67.1,71.5],[7,64.2,68.7,73.1],[8,65.6,70.1,74.7],[9,66.8,71.5,76.1],[10,68.1,72.8,77.5],[11,69.2,74,78.8],[12,70.4,75.2,80.1],[13,71.4,76.4,81.4],[14,72.5,77.5,82.6],[15,73.5,78.6,83.8],[16,74.6,79.7,84.9],[17,75.5,80.8,86.1],[18,76.5,81.9,87.2],[19,77.5,82.9,88.3],[20,78.4,83.9,89.4],[21,79.3,84.9,90.4],[22,80.2,85.8,91.5],[23,81.1,86.8,92.5],[24,81.2,87,92.8],[27,83.6,89.5,95.5],[30,85.7,91.9,98.1],[33,87.7,94.1,100.5],[36,89.7,96.2,102.7],[39,91.5,98.2,104.9],[42,93.2,100.1,106.9],[45,94.9,101.9,108.9],[48,96.5,103.7,110.9],[51,98.1,105.4,112.8],[54,99.7,107.2,114.7],[57,101.3,109,116.7],[60,103,110.8,118.6],[63,104.6,112.6,120.6],[66,106.1,114.3,122.4],[69,107.6,115.9,124.2],[72,109,117.5,126],[75,110.4,119.1,127.7],[78,111.8,120.6,129.4],[81,113.2,122.1,131]],
  htWeight02: [[45,2,2.3,2.8],[46,2.1,2.5,3],[47,2.3,2.7,3.2],[48,2.5,2.9,3.4],[49,2.6,3.1,3.6],[50,2.8,3.3,3.9],[51,3,3.5,4.2],[52,3.2,3.8,4.5],[53,3.4,4,4.8],[54,3.7,4.3,5.1],[55,3.9,4.6,5.4],[56,4.2,4.9,5.8],[57,4.4,5.1,6.1],[58,4.6,5.4,6.4],[59,4.9,5.7,6.8],[60,5.1,6,7.1],[61,5.3,6.2,7.4],[62,5.6,6.5,7.7],[63,5.8,6.8,8],[64,6,7,8.3],[65,6.2,7.3,8.6],[66,6.5,7.5,8.9],[67,6.7,7.7,9.2],[68,6.9,8,9.4],[69,7.1,8.2,9.7],[70,7.2,8.4,9.9],[71,7.4,8.6,10.2],[72,7.6,8.8,10.4],[73,7.8,9,10.6],[74,8,9.2,10.9],[75,8.1,9.4,11.1],[76,8.3,9.6,11.3],[77,8.5,9.8,11.5],[78,8.6,9.9,11.7],[79,8.8,10.1,11.9],[80,9,10.3,12.2],[81,9.2,10.5,12.4],[82,9.3,10.7,12.6],[83,9.5,10.9,12.8],[84,9.7,11.1,13.1],[85,9.9,11.3,13.3],[86,10.1,11.6,13.6],[87,10.3,11.8,13.8],[88,10.5,12,14.1],[89,10.7,12.2,14.3],[90,10.9,12.4,14.6],[91,11.1,12.7,14.8],[92,11.3,12.9,15.1],[93,11.5,13.1,15.4],[94,11.7,13.4,15.7],[95,11.9,13.6,16],[96,12.1,13.9,16.3],[97,12.4,14.1,16.6],[98,12.6,14.4,16.9],[99,12.8,14.7,17.2],[100,13.1,14.9,17.5]],
  htWeight27: [[75,8.3,9.5,11.2],[76,8.4,9.7,11.4],[77,8.6,9.9,11.7],[78,8.8,10.1,11.9],[79,8.9,10.3,12.1],[80,9.1,10.5,12.3],[81,9.3,10.7,12.5],[82,9.5,10.9,12.8],[83,9.7,11.1,13],[84,9.8,11.3,13.2],[85,10,11.5,13.5],[86,10.2,11.7,13.7],[87,10.4,11.9,14],[88,10.6,12.1,14.2],[89,10.8,12.4,14.5],[90,11,12.6,14.8],[91,11.2,12.8,15],[92,11.4,13.1,15.3],[93,11.6,13.3,15.6],[94,11.8,13.5,15.9],[95,12.1,13.8,16.2],[96,12.3,14.1,16.5],[97,12.5,14.3,16.8],[98,12.8,14.6,17.1],[99,13,14.9,17.4],[100,13.2,15.1,17.8],[101,13.5,15.4,18.1],[102,13.7,15.7,18.4],[103,13.9,16,18.8],[104,14.2,16.3,19.1],[105,14.4,16.5,19.5],[106,14.7,16.8,19.8],[107,14.9,17.1,20.2],[108,15.1,17.4,20.6],[109,15.4,17.8,21],[110,15.7,18.1,21.4],[111,15.9,18.4,21.8],[112,16.2,18.8,22.3],[113,16.5,19.1,22.8],[114,16.7,19.5,23.3],[115,17,19.9,23.8],[116,17.3,20.3,24.4],[117,17.6,20.7,24.9],[118,17.9,21.1,25.5],[119,18.2,21.5,26.1],[120,18.5,22,26.8],[121,18.9,22.4,27.4],[122,19.2,22.9,28.1],[123,19.5,23.4,28.8],[124,19.9,23.8,29.5],[125,20.2,24.3,30.2],[126,20.5,24.8,30.9],[127,20.9,25.3,31.7],[128,21.2,25.8,32.4],[129,21.5,26.3,33.1],[130,21.8,26.8,33.9]],
};
const CLOUD_BIRTH_MS = Date.UTC(2025, 6, 3); // 2025-07-03

// 通用数值 XY 折线图：series=[{name,color,points:[{x,y}],dashed,thin,showDots}]
function heaRenderXY(svgEl, legendEl, emptyEl, series, opts) {
  opts = opts || {};
  const fmtX = opts.fmtX || ((x) => String(Math.round(x)));
  const fmtY = opts.fmtY || ((y) => (Math.round(y * 10) / 10).toFixed(1));
  const clean = series
    .map((s) => ({
      name: s.name, color: s.color, dashed: !!s.dashed, thin: !!s.thin,
      showDots: s.showDots !== false,
      points: (s.points || [])
        .filter((p) => p.x != null && p.y != null && !isNaN(p.x) && !isNaN(p.y))
        .sort((a, b) => a.x - b.x),
    }))
    .filter((s) => s.points.length);
  const dataSeries = clean.filter((s) => !s.thin);
  const any = dataSeries.length > 0;
  if (emptyEl) emptyEl.classList.toggle("hidden", any);
  if (legendEl) legendEl.innerHTML = "";
  if (!any) { svgEl.innerHTML = ""; return; }

  const W = 760, H = 320, padL = 46, padR = 14, padT = 14, padB = 38;
  svgEl.setAttribute("viewBox", `0 0 ${W} ${H}`);
  let xs = [], ys = [];
  for (const s of clean) for (const p of s.points) { xs.push(p.x); ys.push(p.y); }
  let xMin = Math.min(...xs), xMax = Math.max(...xs);
  let yMin = Math.min(...ys), yMax = Math.max(...ys);
  if (xMin === xMax) { xMin -= 1; xMax += 1; }
  const yPad = (yMax - yMin) * 0.12 || Math.max(1, Math.abs(yMax) * 0.1);
  yMin -= yPad; yMax += yPad;
  const xOf = (x) => padL + (x - xMin) / (xMax - xMin) * (W - padL - padR);
  const yOf = (y) => H - padB - (y - yMin) / (yMax - yMin) * (H - padT - padB);

  let svg = "";
  for (let i = 0; i <= 4; i++) {
    const y = yMin + (i / 4) * (yMax - yMin);
    const yy = yOf(y);
    svg += `<line x1="${padL}" y1="${yy.toFixed(1)}" x2="${W - padR}" y2="${yy.toFixed(1)}" class="lc-grid"/>`;
    svg += `<text x="${padL - 6}" y="${(yy + 3).toFixed(1)}" class="lc-ylabel">${fmtY(y)}</text>`;
  }
  for (let i = 0; i <= 4; i++) {
    const x = xMin + (i / 4) * (xMax - xMin);
    const xx = xOf(x);
    svg += `<text x="${xx.toFixed(1)}" y="${H - padB + 16}" class="lc-xlabel">${fmtX(x)}</text>`;
  }
  if (opts.xLabel) {
    svg += `<text x="${((padL + W - padR) / 2).toFixed(1)}" y="${H - 4}" class="lc-xlabel">${escapeHtml(opts.xLabel)}</text>`;
  }
  for (const s of clean) {
    const pts = s.points.map((p) => `${xOf(p.x).toFixed(1)},${yOf(p.y).toFixed(1)}`).join(" ");
    const cls = s.thin ? "lc-line lc-ref" : "lc-line";
    const dash = s.dashed ? ' stroke-dasharray="4 3"' : "";
    const sw = s.thin ? ' stroke-width="1"' : ' stroke-width="2.4"';
    svg += `<polyline class="${cls}" points="${pts}" style="stroke:${s.color}"${dash}${sw}/>`;
    if (s.showDots) {
      for (const p of s.points) {
        svg += `<circle cx="${xOf(p.x).toFixed(1)}" cy="${yOf(p.y).toFixed(1)}" r="2.6" style="fill:${s.color}"/>`;
      }
    }
  }
  svgEl.innerHTML = svg;

  if (legendEl) {
    for (const s of clean) {
      legendEl.insertAdjacentHTML("beforeend",
        `<span class="ll-item"><span class="ll-dot" style="background:${s.color}"></span>` +
        `${escapeHtml(s.name)}</span>`);
    }
  }
}

function hwRefSeries(rows) {
  return [
    { name: "P3", color: "#9aa0a6", thin: true, dashed: true, showDots: false,
      points: rows.map((r) => ({ x: r[0], y: r[1] })) },
    { name: "中位数", color: "#5f6368", thin: true, showDots: false,
      points: rows.map((r) => ({ x: r[0], y: r[2] })) },
    { name: "P97", color: "#9aa0a6", thin: true, dashed: true, showDots: false,
      points: rows.map((r) => ({ x: r[0], y: r[3] })) },
  ];
}

// 只保留 [lo, hi] 窗口内的标准行，并各向外多带一行让参考线延伸到边缘
function hwClipRows(rows, lo, hi) {
  const out = [];
  for (let i = 0; i < rows.length; i++) {
    const x = rows[i][0];
    if (x >= lo && x <= hi) out.push(rows[i]);
    else if (x < lo && i + 1 < rows.length && rows[i + 1][0] >= lo) out.push(rows[i]);
    else if (x > hi && i > 0 && rows[i - 1][0] <= hi) out.push(rows[i]);
  }
  return out;
}

function hwRenderCurves() {
  const recs = weightRecords.filter((r) => (r.person || "").trim() === "Cloud");
  const ageOf = (r) => (dateMs(r.date) - CLOUD_BIRTH_MS) / (30.4375 * 86400000);
  const awPts = recs
    .filter((r) => r.weight != null)
    .map((r) => ({ x: ageOf(r), y: Number(r.weight) }))
    .filter((p) => p.x >= 0);
  const ahPts = recs
    .filter((r) => r.height != null)
    .map((r) => ({ x: ageOf(r), y: Number(r.height) }))
    .filter((p) => p.x >= 0);
  const hwPts = recs
    .filter((r) => r.height != null && r.weight != null)
    .map((r) => ({ x: Number(r.height), y: Number(r.weight) }));

  // 年龄横轴窗口：随云朵成长自动扩展（24→81 月），下限 0
  const ages = awPts.concat(ahPts).map((p) => p.x);
  const maxAge = ages.length ? Math.max(...ages) : 0;
  const ageWin = Math.min(81, Math.max(24, Math.ceil(maxAge) + 3));

  heaRenderXY(els.hwcAwSvg, els.hwcAwLegend, els.hwcAwEmpty,
    hwRefSeries(hwClipRows(GROWTH_STD.ageWeight, 0, ageWin)).concat([
      { name: "云朵 体重(kg)", color: "#118DFF", points: awPts }]),
    { fmtX: (x) => Math.round(x) + "月", fmtY: (y) => y.toFixed(1), xLabel: "月龄" });

  heaRenderXY(els.hwcAhSvg, els.hwcAhLegend, els.hwcAhEmpty,
    hwRefSeries(hwClipRows(GROWTH_STD.ageHeight, 0, ageWin)).concat([
      { name: "云朵 身高(cm)", color: "#118DFF", points: ahPts }]),
    { fmtX: (x) => Math.round(x) + "月", fmtY: (y) => y.toFixed(0), xLabel: "月龄" });

  // 体重–身高：按月龄 24 月切换标准块，再按云朵身高范围裁剪
  const htRows = maxAge < 24 ? GROWTH_STD.htWeight02 : GROWTH_STD.htWeight27;
  const hs = hwPts.map((p) => p.x);
  const htLo = hs.length ? Math.min(...hs) - 3 : -Infinity;
  const htHi = hs.length ? Math.max(...hs) + 3 : Infinity;
  heaRenderXY(els.hwcHwSvg, els.hwcHwLegend, els.hwcHwEmpty,
    hwRefSeries(hwClipRows(htRows, htLo, htHi)).concat([
      { name: "云朵 体重(kg)", color: "#118DFF", points: hwPts }]),
    { fmtX: (x) => Math.round(x) + "cm", fmtY: (y) => y.toFixed(1), xLabel: "身高(cm)" });
}

function hwUpdateCurveTabVisibility() {
  const show = hwChartPersonVal === "Cloud" || heaPersons(weightRecords).includes("Cloud");
  if (els.hwTabCurveBtn) els.hwTabCurveBtn.classList.toggle("hidden", !show);
  if (!show && hwTab === "curve") hwSwitchTab("list");
}


/* ======================= 血压 (hb*) ====================================== */
async function hbPersist(op) {
  setStatus("正在保存血压记录…");
  const token = await getToken();
  hbEtag = await xtWriteJson(
    token, HEALTH_BP_FILE, () => ({ records: bpRecords }), hbEtag,
    (fresh) => {
      const list = (fresh && Array.isArray(fresh.records)) ? fresh.records : [];
      bpRecords = healthApplyOp(list, op);
    },
    () => hbRender()
  );
  setStatus("已保存。", "ok", 3000);
}

function hbRebuildPersonOptions(selected) {
  const cur = selected != null ? selected : els.hbPerson.value;
  const persons = heaPersons(bpRecords);
  els.hbPerson.innerHTML = "";
  const ph = document.createElement("option");
  ph.value = ""; ph.textContent = "请选择姓名"; ph.disabled = true;
  els.hbPerson.appendChild(ph);
  for (const p of persons) {
    const o = document.createElement("option"); o.value = p; o.textContent = p;
    els.hbPerson.appendChild(o);
  }
  const custom = document.createElement("option");
  custom.value = HB_PERSON_CUSTOM; custom.textContent = "＋ 自定义…";
  els.hbPerson.appendChild(custom);
  if (cur && persons.includes(cur)) els.hbPerson.value = cur;
  else if (cur === HB_PERSON_CUSTOM) els.hbPerson.value = HB_PERSON_CUSTOM;
  else els.hbPerson.value = "";
  hbPersonOnChange();
}

function hbPersonValue() {
  return els.hbPerson.value === HB_PERSON_CUSTOM
    ? els.hbPersonCustom.value.trim() : els.hbPerson.value.trim();
}

function hbPersonOnChange() {
  const on = els.hbPerson.value === HB_PERSON_CUSTOM;
  els.hbPersonCustom.classList.toggle("hidden", !on);
  if (on) els.hbPersonCustom.focus();
  else els.hbPersonCustom.value = "";
}

function hbResetForm() {
  els.hbForm.reset();
  els.hbEditId.value = "";
  els.hbPerson.value = "";
  els.hbPersonCustom.value = "";
  els.hbPersonCustom.classList.add("hidden");
  els.hbDate.value = todayStr();
  els.hbFormTitle.textContent = "添加血压记录";
  els.hbAddBtn.textContent = "添加并保存";
  hide(els.hbCancelBtn);
}

function hbOptInt(el) {
  const v = parseFloat(el.value);
  return (el.value.trim() === "" || isNaN(v)) ? null : Math.round(v);
}

async function hbOnSubmit(e) {
  e.preventDefault();
  if (!healthLoaded) { setStatus("数据尚未载入完成，请稍候再保存。", "warn"); return; }
  const isEdit = !!els.hbEditId.value;
  const sys = parseFloat(els.hbSystolic.value);
  const dia = parseFloat(els.hbDiastolic.value);
  if (isNaN(sys) || isNaN(dia)) { setStatus("请输入收缩压和舒张压。", "warn"); return; }
  const rec = {
    id: els.hbEditId.value || uuid(),
    person: hbPersonValue(),
    date: els.hbDate.value,
    systolic: Math.round(sys),
    diastolic: Math.round(dia),
    pulse: hbOptInt(els.hbPulse),
    note: els.hbNote.value.trim(),
    createdBy: (account && (account.name || account.username)) || "",
    modified: new Date().toISOString(),
  };
  if (!rec.person) { setStatus("请填写姓名。", "warn"); return; }
  if (!rec.date) { setStatus("请选择日期。", "warn"); return; }

  const snap = bpRecords.slice();
  if (isEdit) {
    const i = bpRecords.findIndex((r) => r.id === rec.id);
    if (i >= 0) { rec.createdBy = bpRecords[i].createdBy || rec.createdBy; bpRecords[i] = rec; }
    else bpRecords.push(rec);
  } else {
    bpRecords.push(rec);
  }
  els.hbAddBtn.disabled = true;
  hbRebuildPersonOptions();
  hbRender();
  try {
    await hbPersist(isEdit ? { type: "edit", rec } : { type: "add", rec });
    clearAuthRedirectState();
    hbResetForm();
    setStatus(isEdit ? "已保存修改。" : "已添加并保存。", "ok", 3000);
  } catch (err) {
    bpRecords = snap; hbRebuildPersonOptions(); hbRender();
    setStatus("保存出错：" + (err.message || err), "error");
  } finally {
    els.hbAddBtn.disabled = false;
  }
}

function hbStartEdit(id) {
  const r = bpRecords.find((x) => x.id === id);
  if (!r) return;
  els.hbEditId.value = r.id;
  hbRebuildPersonOptions(r.person || "");
  els.hbDate.value = r.date;
  els.hbSystolic.value = (r.systolic == null ? "" : r.systolic);
  els.hbDiastolic.value = (r.diastolic == null ? "" : r.diastolic);
  els.hbPulse.value = (r.pulse == null ? "" : r.pulse);
  els.hbNote.value = r.note || "";
  els.hbFormTitle.textContent = "编辑血压记录";
  els.hbAddBtn.textContent = "保存修改";
  show(els.hbCancelBtn);
  hbSwitchTab("add");
  window.scrollTo({ top: 0, behavior: "smooth" });
}

async function hbDelete(id) {
  if (!healthLoaded) { setStatus("数据尚未载入完成，请稍候再操作。", "warn"); return; }
  const r = bpRecords.find((x) => x.id === id);
  if (!r) return;
  if (!confirm(`确定删除这条血压记录吗？\n${r.date} ${r.person} ${r.systolic}/${r.diastolic}`)) return;
  const snap = bpRecords.slice();
  bpRecords = bpRecords.filter((x) => x.id !== id);
  hbRebuildPersonOptions();
  hbRender();
  try {
    await hbPersist({ type: "delete", id });
  } catch (err) {
    bpRecords = snap; hbRebuildPersonOptions(); hbRender();
    setStatus("删除失败：" + (err.message || err), "error");
  }
}

function hbRender() {
  const monthFilter = hbFilterOn && els.hbFilterDate ? els.hbFilterDate.value.slice(0, 7) : "";
  const q = hbSearchText.trim().toLowerCase();
  let sorted = [...bpRecords].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  if (q) {
    sorted = sorted.filter((r) =>
      (r.person || "").toLowerCase().includes(q) || (r.note || "").toLowerCase().includes(q));
  }
  let view, limited = false;
  if (monthFilter) view = sorted.filter((r) => (r.date || "").slice(0, 7) === monthFilter);
  else if (hbShowAll || q) view = sorted;
  else { view = sorted.slice(0, PAGE_LIMIT); limited = sorted.length > PAGE_LIMIT; }

  els.hbBody.innerHTML = "";
  let prevDate = null, dateBand = 0;
  for (const r of view) {
    if (r.date !== prevDate) { if (prevDate !== null) dateBand ^= 1; prevDate = r.date; }
    const tr = document.createElement("tr");
    tr.className = dateBand ? "date-band-b" : "date-band-a";
    tr.dataset.date = r.date || "";
    const pulse = (r.pulse == null || r.pulse === "") ? "" : fmtInt(r.pulse);
    tr.innerHTML = `
      <td>${escapeHtml(r.date)}</td>
      <td>${escapeHtml(r.person || "")}</td>
      <td class="num">${escapeHtml(String(r.systolic == null ? "" : r.systolic))}</td>
      <td class="num">${escapeHtml(String(r.diastolic == null ? "" : r.diastolic))}</td>
      <td class="num">${escapeHtml(pulse)}</td>
      <td>${escapeHtml(r.note || "")}</td>
      <td class="actions"></td>`;
    const actions = tr.querySelector(".actions");
    const editB = document.createElement("button");
    editB.className = "btn btn-mini"; editB.textContent = "编辑";
    editB.onclick = () => hbStartEdit(r.id);
    const delB = document.createElement("button");
    delB.className = "btn btn-mini btn-danger"; delB.textContent = "删除";
    delB.onclick = () => hbDelete(r.id);
    actions.appendChild(editB); actions.appendChild(delB);
    els.hbBody.appendChild(tr);
  }

  const total = bpRecords.length;
  const anyFilter = !!monthFilter || !!q;
  if (anyFilter) els.hbRecordCount.textContent = `${view.length} 条`;
  else if (hbShowAll) els.hbRecordCount.textContent = `显示全部 ${total} 条`;
  else els.hbRecordCount.textContent = limited ? `显示最近 ${view.length} 条（共 ${total} 条）` : `共 ${total} 条`;

  els.hbClearFilterBtn.classList.toggle("hidden", !anyFilter);
  els.hbShowAllBtn.classList.toggle("hidden", anyFilter || (!limited && !hbShowAll));
  els.hbShowAllBtn.textContent = hbShowAll ? "显示50条" : "显示全部";
  // Reflect active filter count on the sticky filter toggle.
  listFilterFor("hb", (monthFilter ? 1 : 0) + (q ? 1 : 0));
  els.hbEmptyHint.classList.toggle("hidden", view.length !== 0);
}

function hbRenderChart() {
  const persons = heaPersons(bpRecords);
  if (!hbChartPersonVal || !persons.includes(hbChartPersonVal)) hbChartPersonVal = heaTopPerson(bpRecords);
  els.hbChartPerson.innerHTML = "";
  for (const p of persons) {
    const o = document.createElement("option");
    o.value = p; o.textContent = p; if (p === hbChartPersonVal) o.selected = true;
    els.hbChartPerson.appendChild(o);
  }
  const person = hbChartPersonVal;
  const mine = bpRecords.filter((r) => (r.person || "").trim() === person);
  const sysPts = mine.map((r) => ({ t: dateMs(r.date), v: (r.systolic == null ? null : Number(r.systolic)) }));
  const diaPts = mine.map((r) => ({ t: dateMs(r.date), v: (r.diastolic == null ? null : Number(r.diastolic)) }));
  const pulPts = mine.map((r) => ({ t: dateMs(r.date), v: (r.pulse == null ? null : Number(r.pulse)) }));
  heaRenderLine(
    els.hbChartSvg, els.hbChartLegend, els.hbChartEmpty,
    [
      { name: "收缩压", color: "#D64550", points: sysPts },
      { name: "舒张压", color: "#118DFF", points: diaPts },
      { name: "脉搏", color: "#12B76A", points: pulPts },
    ],
    (v) => String(Math.round(v))
  );
}

function hbSwitchTab(name) {
  hbTab = name;
  const tabs = {
    add: { panel: els.hbTabAdd, btn: els.hbTabAddBtn },
    list: { panel: els.hbTabList, btn: els.hbTabListBtn },
    chart: { panel: els.hbTabChart, btn: els.hbTabChartBtn },
  };
  for (const k in tabs) {
    const active = k === name;
    if (tabs[k].panel) tabs[k].panel.classList.toggle("hidden", !active);
    if (tabs[k].btn) tabs[k].btn.classList.toggle("active", active);
  }
  if (name === "chart") hbRenderChart();
}

/* ======================= 经期 (hp*) ====================================== */
async function hpPersist(op) {
  setStatus("正在保存经期记录…");
  const token = await getToken();
  hpEtag = await xtWriteJson(
    token, HEALTH_PERIOD_FILE, () => ({ records: periodRecords }), hpEtag,
    (fresh) => {
      const list = (fresh && Array.isArray(fresh.records)) ? fresh.records : [];
      periodRecords = healthApplyOp(list, op);
    },
    () => hpRender()
  );
  setStatus("已保存。", "ok", 3000);
}

function hpResetForm() {
  if (!els.hpForm) return;
  els.hpForm.reset();
  els.hpEditId.value = "";
  els.hpDate.value = todayStr();
  els.hpFormTitle.textContent = "添加经期记录";
  els.hpAddBtn.textContent = "添加并保存";
  hide(els.hpCancelBtn);
}

async function hpOnSubmit(e) {
  e.preventDefault();
  if (!healthLoaded) { setStatus("数据尚未载入完成，请稍候再保存。", "warn"); return; }
  const isEdit = !!els.hpEditId.value;
  const date = els.hpDate.value;
  if (!date) { setStatus("请选择开始日期。", "warn"); return; }
  const duplicate = periodRecords.find((r) => r.date === date && r.id !== els.hpEditId.value);
  if (duplicate) { setStatus("该日期已经有经期记录。", "warn"); return; }
  const existing = periodRecords.find((r) => r.id === els.hpEditId.value);
  const rec = {
    id: els.hpEditId.value || uuid(),
    date,
    note: els.hpNote.value.trim(),
    excludePreviousInterval: !!els.hpExcludePrevious.checked,
    createdBy: (existing && existing.createdBy) || (account && (account.name || account.username)) || "",
    modified: new Date().toISOString(),
  };
  const op = { type: isEdit ? "edit" : "add", rec };
  const snap = periodRecords.slice();
  periodRecords = healthApplyOp(periodRecords, op);
  hpRender();
  els.hpAddBtn.disabled = true;
  try {
    await hpPersist(op);
    clearAuthRedirectState();
    hpResetForm();
    hpSwitchTab("list");
  } catch (err) {
    periodRecords = snap; hpRender();
    setStatus("保存出错：" + (err.message || err), "error");
  } finally {
    els.hpAddBtn.disabled = false;
  }
}

function hpStartEdit(id) {
  const record = periodRecords.find((r) => r.id === id);
  if (!record) return;
  els.hpEditId.value = record.id;
  els.hpDate.value = record.date || todayStr();
  els.hpNote.value = record.note || "";
  els.hpExcludePrevious.checked = !!record.excludePreviousInterval;
  els.hpFormTitle.textContent = "编辑经期记录";
  els.hpAddBtn.textContent = "保存修改";
  show(els.hpCancelBtn);
  hpSwitchTab("add");
  window.scrollTo({ top: 0, behavior: "smooth" });
}

async function hpDelete(id) {
  const record = periodRecords.find((r) => r.id === id);
  if (!record || !confirm(`确定删除这条经期记录吗？\n${record.date}`)) return;
  const snap = periodRecords.slice();
  periodRecords = periodRecords.filter((r) => r.id !== id);
  hpRender();
  try { await hpPersist({ type: "delete", id }); }
  catch (err) { periodRecords = snap; hpRender(); setStatus("删除失败：" + (err.message || err), "error"); }
}

function hpIntervalMap() {
  const map = new Map();
  PeriodTracker.intervalRows(periodRecords).forEach((row) => map.set(row.record.id, row));
  return map;
}

function hpRender() {
  if (!els.hpBody) return;
  const query = hpSearchText.trim().toLowerCase();
  const intervals = hpIntervalMap();
  let rows = periodRecords.slice().sort((a, b) => String(b.date).localeCompare(String(a.date)));
  if (query) rows = rows.filter((r) =>
    String(r.date || "").toLowerCase().includes(query) || String(r.note || "").toLowerCase().includes(query));
  els.hpBody.innerHTML = "";
  for (const record of rows) {
    const interval = intervals.get(record.id);
    const cycle = record.excludePreviousInterval ? "中断" :
      (interval && interval.days != null ? interval.days + " 天" : "—");
    const tr = document.createElement("tr");
    tr.dataset.date = record.date || "";
    tr.innerHTML = `<td>${escapeHtml(record.date || "")}</td>` +
      `<td class="num">${escapeHtml(cycle)}</td>` +
      `<td>${escapeHtml(record.note || "")}</td><td class="actions"></td>`;
    const actions = tr.querySelector(".actions");
    const edit = document.createElement("button");
    edit.className = "btn btn-mini"; edit.textContent = "编辑"; edit.onclick = () => hpStartEdit(record.id);
    const del = document.createElement("button");
    del.className = "btn btn-mini btn-danger"; del.textContent = "删除"; del.onclick = () => hpDelete(record.id);
    actions.append(edit, del);
    els.hpBody.appendChild(tr);
  }
  els.hpRecordCount.textContent = query ? `${rows.length} 条` : `共 ${periodRecords.length} 条`;
  els.hpClearFilterBtn.classList.toggle("hidden", !query);
  els.hpEmptyHint.classList.toggle("hidden", rows.length !== 0);
  hpRenderStats();
}

function hpStatValue(value) {
  return value == null ? "—" : (Math.round(Number(value) * 10) / 10) + " 天";
}

function hpDateYearsAgo(years) {
  const today = new Date();
  const date = new Date(Date.UTC(today.getFullYear() - years, today.getMonth(), today.getDate()));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
}

function hpSelectedRange() {
  const value = hpRangeValue || "3y";
  if (value === "all") return { start: "", end: "", label: "全部记录" };
  if (value === "custom") {
    const start = els.hpRangeStart.value || "";
    const end = els.hpRangeEnd.value || "";
    return { start, end, label: start || end ? `${start || "最早"} 至 ${end || "最新"}` : "自定义范围" };
  }
  const years = value === "1y" ? 1 : value === "5y" ? 5 : 3;
  return { start: hpDateYearsAgo(years), end: "", label: `近 ${years} 年` };
}

function hpInitRangeControls() {
  try {
    const saved = localStorage.getItem(HP_RANGE_STORAGE_KEY);
    if (["1y", "3y", "5y", "all", "custom"].includes(saved)) hpRangeValue = saved;
  } catch {}
  els.hpRange.value = hpRangeValue;
  els.hpCustomRange.classList.toggle("hidden", hpRangeValue !== "custom");
}

function hpRangeChanged() {
  hpRangeValue = els.hpRange.value || "3y";
  els.hpCustomRange.classList.toggle("hidden", hpRangeValue !== "custom");
  try { localStorage.setItem(HP_RANGE_STORAGE_KEY, hpRangeValue); } catch {}
  hpRenderStats();
  hpResetChartScroll();
}

function hpApplyFullscreen(on) {
  els.hpTabChart.classList.toggle("period-chart-fullscreen", !!on);
  document.body.classList.toggle("period-chart-fullscreen-open", !!on);
  els.hpFullscreenBtn.textContent = on ? "关闭" : "全屏";
  els.hpFullscreenBtn.setAttribute("aria-pressed", on ? "true" : "false");
  requestAnimationFrame(() => hpRenderStats());
}

function hpResetChartScroll() {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const wrap = els.hpChartSvg.closest(".period-scatter-wrap");
    if (wrap) wrap.scrollLeft = 0;
  }));
}

function hpFullscreenElement() {
  return document.fullscreenElement || document.webkitFullscreenElement || null;
}

function hpToggleFullscreen() {
  const panel = els.hpTabChart;
  const opening = !panel.classList.contains("period-chart-fullscreen");
  if (!opening) {
    hpApplyFullscreen(false);
    const exit = document.exitFullscreen || document.webkitExitFullscreen;
    if (hpFullscreenElement() && exit) {
      try { const result = exit.call(document); if (result && result.catch) result.catch(() => {}); } catch {}
    }
    panel.dataset.nativeFullscreen = "0";
    return;
  }
  hpApplyFullscreen(true);
  hpResetChartScroll();
  const request = panel.requestFullscreen || panel.webkitRequestFullscreen;
  if (!request) { panel.dataset.nativeFullscreen = "0"; return; }
  panel.dataset.nativeFullscreen = "1";
  try {
    const result = request.call(panel);
    if (result && result.catch) result.catch(() => { panel.dataset.nativeFullscreen = "0"; });
  } catch { panel.dataset.nativeFullscreen = "0"; }
}

function hpFullscreenChanged() {
  const panel = els.hpTabChart;
  if (hpFullscreenElement() === panel) {
    requestAnimationFrame(() => hpRenderStats());
    return;
  }
  if (panel.dataset.nativeFullscreen === "1") {
    panel.dataset.nativeFullscreen = "0";
    hpApplyFullscreen(false);
  }
}

function hpScatterColor(days, median) {
  const delta = Math.abs(Number(days) - Number(median));
  if (delta <= 3) return "#d9468d";
  if (delta <= 7) return "#8b5cf6";
  return "#f59e0b";
}

function hpShowScatterTooltip(circle, row, x, y, W, H) {
  const tooltip = els.hpChartTooltip;
  const previous = row.previous ? row.previous.date : "—";
  tooltip.textContent = `${row.record.date} · ${row.days} 天\n上一次：${previous}` +
    (row.record.note ? `\n备注：${row.record.note}` : "");
  tooltip.classList.remove("hidden");
  const wrap = circle.closest(".period-scatter-wrap");
  const plotRect = circle.ownerSVGElement.getBoundingClientRect();
  const left = x / W * plotRect.width;
  const top = y / H * plotRect.height;
  tooltip.style.left = Math.max(8, Math.min(plotRect.width - 210, left + 10)) + "px";
  tooltip.style.top = Math.max(8, top - 72) + "px";
}

function hpRenderScatter(rows, stats, range) {
  const svg = els.hpChartSvg;
  const yAxis = els.hpYAxis;
  const valid = rows.filter((row) => row.days != null);
  els.hpChartEmpty.classList.toggle("hidden", valid.length > 0);
  els.hpChartTooltip.classList.add("hidden");
  els.hpChartLegend.innerHTML = "";
  if (!valid.length) { svg.innerHTML = ""; yAxis.innerHTML = ""; return; }
  const fullscreen = els.hpTabChart.classList.contains("period-chart-fullscreen");
  const scrollWrap = svg.closest(".period-scatter-wrap");
  const W = fullscreen ? Math.max(1200, scrollWrap.clientWidth || 0) : 760;
  // Fullscreen landscape can be shorter than 320px on iPhone after browser
  // chrome/safe areas. Fit the actual viewport so bottom x labels stay visible.
  const H = fullscreen ? Math.max(180, scrollWrap.clientHeight || 0) : 400;
  // The plot grid starts exactly at the fixed y-axis boundary in every mode.
  const padL = 0, padR = 18, padT = 22, padB = 42;
  if (fullscreen) {
    svg.style.width = W + "px";
    svg.style.height = H + "px";
    yAxis.style.height = H + "px";
    svg.setAttribute("preserveAspectRatio", "none");
  } else {
    svg.style.width = "";
    svg.style.height = "";
    yAxis.style.height = "";
    svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
  }
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  yAxis.setAttribute("viewBox", `0 0 48 ${H}`);
  const allDates = rows.map((row) => dateMs(row.record.date)).filter(Boolean);
  const rangeStart = dateMs(range && range.start);
  const rangeEnd = dateMs(range && range.end);
  let xMin = rangeStart || Math.min(...allDates);
  let xMax = rangeEnd || (rangeStart ? dateMs(todayStr()) : Math.max(...allDates));
  if (!Number.isFinite(xMin) || !Number.isFinite(xMax)) { svg.innerHTML = ""; yAxis.innerHTML = ""; return; }
  if (xMin === xMax) { xMin -= 30 * 86400000; xMax += 30 * 86400000; }
  const values = valid.map((row) => row.days);
  let yMin = Math.min(...values), yMax = Math.max(...values);
  const yPad = Math.max(2, (yMax - yMin) * 0.15);
  yMin = Math.max(0, yMin - yPad); yMax += yPad;
  if (yMin === yMax) { yMin -= 2; yMax += 2; }
  const yGridStep = yMax - yMin > 60 ? 5 : 2;
  yMin = Math.max(0, Math.floor(yMin / yGridStep) * yGridStep);
  yMax = Math.ceil(yMax / yGridStep) * yGridStep;
  if (yMax <= yMin) yMax = yMin + yGridStep;
  const xOf = (t) => padL + (t - xMin) / (xMax - xMin) * (W - padL - padR);
  const yOf = (v) => H - padB - (v - yMin) / (yMax - yMin) * (H - padT - padB);
  let output = "";
  let yOutput = `<line x1="47" y1="${padT}" x2="47" y2="${H - padB}" class="period-y-axis-line"/>`;
  // Calendar grid: one vertical cell per month, fitted inside the chart width.
  const cursor = new Date(xMin);
  cursor.setDate(1); cursor.setHours(0, 0, 0, 0);
  const months = [];
  let guard = 0;
  while (cursor.getTime() <= xMax && guard++ < 240) {
    const start = cursor.getTime();
    const next = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1).getTime();
    months.push({ start, end: next, year: cursor.getFullYear(), month: cursor.getMonth() + 1 });
    cursor.setMonth(cursor.getMonth() + 1);
  }
  // Keep short ranges monthly. Longer ranges automatically coarsen to
  // quarters/years so neither grid nor labels become unreadably dense.
  const gridStep = months.length <= 60 ? 1 : months.length <= 120 ? 3 : 12;
  for (let index = 0, cell = 0; index < months.length; index += gridStep, cell++) {
    const month = months[index];
    const endMonth = months[Math.min(months.length - 1, index + gridStep - 1)];
    const leftTime = Math.max(xMin, month.start);
    const rightTime = Math.min(xMax, endMonth.end);
    if (rightTime <= leftTime) continue;
    const left = xOf(leftTime), right = xOf(rightTime);
    if (cell % 2 === 0) {
      output += `<rect x="${left.toFixed(1)}" y="${padT}" width="${Math.max(0, right - left).toFixed(1)}" height="${H - padT - padB}" class="period-month-shade"/>`;
    }
    output += `<line x1="${left.toFixed(1)}" y1="${padT}" x2="${left.toFixed(1)}" y2="${H - padB}" class="period-month-line"/>`;
  }
  for (let value = yMin; value <= yMax + 0.001; value += yGridStep) {
    const y = yOf(value);
    output += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" class="lc-grid"/>`;
    yOutput += `<line x1="43" y1="${y.toFixed(1)}" x2="48" y2="${y.toFixed(1)}" class="period-y-tick"/>`;
    yOutput += `<text x="39" y="${(y + 3).toFixed(1)}" class="lc-ylabel">${Math.round(value)}</text>`;
  }
  const labelEvery = gridStep === 1
    ? (months.length <= 18 ? 2 : months.length <= 42 ? 3 : 6)
    : gridStep === 3 ? 12 : (months.length <= 180 ? 24 : 60);
  months.forEach((month, index) => {
    if (index % labelEvery !== 0 || (gridStep > 1 && month.month !== 1)) return;
    const time = Math.max(xMin, month.start);
    const label = month.month === 1 ? String(month.year) : `${month.year}-${String(month.month).padStart(2, "0")}`;
    output += `<text x="${xOf(time).toFixed(1)}" y="${H - 16}" class="lc-xlabel">${label}</text>`;
  });
  if (stats.median != null) {
    const medianY = yOf(stats.median);
    output += `<line x1="${padL}" y1="${medianY.toFixed(1)}" x2="${W - padR}" y2="${medianY.toFixed(1)}" class="period-median-line"/>`;
  }
  rows.filter((row) => row.record.excludePreviousInterval).forEach((row) => {
    const x = xOf(dateMs(row.record.date));
    output += `<line x1="${x.toFixed(1)}" y1="${padT}" x2="${x.toFixed(1)}" y2="${H - padB}" class="period-break-line"/>`;
    output += `<text x="${(x + 4).toFixed(1)}" y="${padT + 10}" class="period-break-label">孕期后恢复</text>`;
  });
  valid.forEach((row, index) => {
    const x = Math.max(5, xOf(dateMs(row.record.date)));
    const y = yOf(row.days);
    const color = hpScatterColor(row.days, stats.median);
    output += `<circle class="period-point" tabindex="0" data-index="${index}" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="5" fill="${color}"/>`;
  });
  const pointLabelMax = months.length > 120 ? 4 : months.length > 60 ? 5 : 6;
  const labelled = new Set(PeriodTracker.representativeIndexes(valid.length, pointLabelMax));
  valid.forEach((row, index) => {
    if (!labelled.has(index)) return;
    const pointX = xOf(dateMs(row.record.date));
    const pointY = yOf(row.days);
    const labelX = Math.max(28, Math.min(W - 32, pointX));
    const labelY = index % 2 === 0
      ? Math.max(padT + 11, pointY - 11)
      : Math.min(H - padB - 7, pointY + 18);
    output += `<text x="${labelX.toFixed(1)}" y="${labelY.toFixed(1)}" class="period-point-date">${escapeHtml(String(row.record.date).slice(0, 7))}</text>`;
  });
  svg.innerHTML = output;
  yAxis.innerHTML = yOutput;
  svg.querySelectorAll(".period-point").forEach((circle) => {
    const row = valid[Number(circle.dataset.index)];
    const show = () => hpShowScatterTooltip(circle, row, Number(circle.getAttribute("cx")),
      Number(circle.getAttribute("cy")), W, H);
    circle.addEventListener("pointerenter", show);
    circle.addEventListener("focus", show);
    circle.addEventListener("click", show);
    circle.addEventListener("pointerleave", () => els.hpChartTooltip.classList.add("hidden"));
    circle.addEventListener("blur", () => els.hpChartTooltip.classList.add("hidden"));
  });
  const medianLegend = stats.median == null ? "" :
    `<span class="ll-item"><span class="period-median-key"></span>中位数 ${escapeHtml(hpStatValue(stats.median))}</span>`;
  els.hpChartLegend.innerHTML = medianLegend +
    '<span class="ll-item"><span class="ll-dot" style="background:#d9468d"></span>接近个人中位数</span>' +
    '<span class="ll-item"><span class="ll-dot" style="background:#8b5cf6"></span>偏离 4–7 天</span>' +
    '<span class="ll-item"><span class="ll-dot" style="background:#f59e0b"></span>偏离超过 7 天</span>';
}

function hpRenderStats() {
  if (!els.hpStats) return;
  const range = hpSelectedRange();
  const rows = PeriodTracker.rowsInRange(periodRecords, range.start, range.end);
  const stats = PeriodTracker.statisticsFromRows(rows);
  const latest = rows.length ? rows[rows.length - 1].record.date : "—";
  const cards = [
    ["最近一次", latest], ["有效周期", stats.count + " 个"], ["平均周期", hpStatValue(stats.average)],
    ["中位数", hpStatValue(stats.median)], ["最短 / 最长", stats.min == null ? "—" : `${stats.min} / ${stats.max} 天`],
  ];
  els.hpStats.innerHTML = cards.map(([label, value]) =>
    `<div class="card period-stat-card"><span class="muted">${label}</span><strong>${value}</strong></div>`).join("");
  hpRenderScatter(rows, stats, range);
}

function hpSwitchTab(name) {
  if (name !== "chart" && els.hpTabChart.classList.contains("period-chart-fullscreen")) {
    hpToggleFullscreen();
  }
  hpTab = name;
  const tabs = {
    list: { panel: els.hpTabList, btn: els.hpTabListBtn },
    add: { panel: els.hpTabAdd, btn: els.hpTabAddBtn },
    chart: { panel: els.hpTabChart, btn: els.hpTabChartBtn },
    import: { panel: els.hpTabImport, btn: els.hpTabImportBtn },
  };
  for (const key in tabs) {
    const active = key === name;
    tabs[key].panel.classList.toggle("hidden", !active);
    tabs[key].btn.classList.toggle("active", active);
  }
  if (name === "chart") { hpRenderStats(); hpResetChartScroll(); }
}

function hpRenderImportPreview() {
  hpImportParsed = PeriodTracker.parseImport(els.hpImportText.value);
  const existing = new Map(periodRecords.map((r) => [r.date, r]));
  const overwrite = !!els.hpImportOverwrite.checked;
  els.hpImportBody.innerHTML = "";
  let actionable = 0;
  for (const item of hpImportParsed.records) {
    const current = existing.get(item.date);
    const canUpdate = overwrite && (item.note || item.excludePreviousInterval);
    const action = !current ? "新增" : (canUpdate ? "更新记录" : "跳过已有");
    if (!current || canUpdate) actionable++;
    const tr = document.createElement("tr");
    tr.innerHTML = `<td>${item.line}</td><td>${escapeHtml(item.date)}</td>` +
      `<td>${escapeHtml(item.note)}</td><td>${item.excludePreviousInterval ? "孕期后恢复 · " : ""}${action}</td>`;
    els.hpImportBody.appendChild(tr);
  }
  for (const item of hpImportParsed.invalid) {
    const tr = document.createElement("tr");
    tr.innerHTML = `<td>${item.line}</td><td>—</td><td>${escapeHtml(item.text)}</td><td>无法识别</td>`;
    els.hpImportBody.appendChild(tr);
  }
  for (const item of hpImportParsed.duplicates) {
    const tr = document.createElement("tr");
    tr.innerHTML = `<td>${item.line}</td><td>${escapeHtml(item.date)}</td><td></td><td>输入内重复</td>`;
    els.hpImportBody.appendChild(tr);
  }
  els.hpImportSummary.textContent = `识别 ${hpImportParsed.records.length} 条；可写入 ${actionable} 条；` +
    `无法识别 ${hpImportParsed.invalid.length} 行；输入内重复 ${hpImportParsed.duplicates.length} 行。`;
  els.hpImportPreview.classList.toggle("hidden", !els.hpImportBody.children.length);
  els.hpImportSaveBtn.disabled = actionable === 0;
}

async function hpSaveImport() {
  if (!hpImportParsed) hpRenderImportPreview();
  const overwrite = !!els.hpImportOverwrite.checked;
  const existing = new Map(periodRecords.map((r) => [r.date, r]));
  const now = new Date().toISOString();
  const records = hpImportParsed.records.map((item) => {
    const current = existing.get(item.date);
    return {
      id: current ? current.id : uuid(), date: item.date, note: item.note,
      excludePreviousInterval: !!item.excludePreviousInterval,
      createdBy: (current && current.createdBy) || (account && (account.name || account.username)) || "",
      modified: now,
    };
  });
  const op = { type: "batch", records, overwrite };
  const snap = periodRecords.slice();
  periodRecords = healthApplyOp(periodRecords, op);
  hpRender();
  els.hpImportSaveBtn.disabled = true;
  try {
    await hpPersist(op);
    els.hpImportText.value = ""; hpImportParsed = null;
    els.hpImportSummary.textContent = "导入完成。";
    els.hpImportPreview.classList.add("hidden");
    hpSwitchTab("list");
  } catch (err) {
    periodRecords = snap; hpRender();
    setStatus("导入失败：" + (err.message || err), "error");
  }
}

/* --------------------------- 健康 wiring --------------------------------- */
function heaWireEvents() {
  els.heaSubWeightBtn.onclick = () => heaSwitchSub("weight");
  els.heaSubBpBtn.onclick = () => heaSwitchSub("bp");
  els.heaSubPeriodBtn.onclick = () => heaSwitchSub("period");

  // 体重
  els.hwTabAddBtn.onclick = () => hwSwitchTab("add");
  els.hwTabListBtn.onclick = () => hwSwitchTab("list");
  els.hwTabChartBtn.onclick = () => hwSwitchTab("chart");
  els.hwTabCurveBtn.onclick = () => hwSwitchTab("curve");
  els.hwForm.addEventListener("submit", hwOnSubmit);
  els.hwCancelBtn.onclick = hwResetForm;
  els.hwPerson.addEventListener("change", hwPersonOnChange);
  els.hwWeight.addEventListener("input", hwUpdateBmiHint);
  els.hwHeight.addEventListener("input", hwUpdateBmiHint);
  els.hwFilterDate.addEventListener("change", () => {
    hwFilterOn = true; hwShowAll = false; hwRender(); els.hwFilterDate.blur();
  });
  els.hwSearchInput.addEventListener("input", () => { hwSearchText = els.hwSearchInput.value; hwRender(); });
  els.hwClearFilterBtn.onclick = () => {
    hwFilterOn = false; hwSearchText = ""; els.hwSearchInput.value = "";
    els.hwFilterDate.value = todayStr(); hwRender();
  };
  els.hwShowAllBtn.onclick = () => { hwShowAll = !hwShowAll; hwRender(); };
  els.hwChartPerson.onchange = () => { hwChartPersonVal = els.hwChartPerson.value; hwRenderChart(); };

  // 血压
  els.hbTabAddBtn.onclick = () => hbSwitchTab("add");
  els.hbTabListBtn.onclick = () => hbSwitchTab("list");
  els.hbTabChartBtn.onclick = () => hbSwitchTab("chart");
  els.hbForm.addEventListener("submit", hbOnSubmit);
  els.hbCancelBtn.onclick = hbResetForm;
  els.hbPerson.addEventListener("change", hbPersonOnChange);
  els.hbFilterDate.addEventListener("change", () => {
    hbFilterOn = true; hbShowAll = false; hbRender(); els.hbFilterDate.blur();
  });
  els.hbSearchInput.addEventListener("input", () => { hbSearchText = els.hbSearchInput.value; hbRender(); });
  els.hbClearFilterBtn.onclick = () => {
    hbFilterOn = false; hbSearchText = ""; els.hbSearchInput.value = "";
    els.hbFilterDate.value = todayStr(); hbRender();
  };
  els.hbShowAllBtn.onclick = () => { hbShowAll = !hbShowAll; hbRender(); };
  els.hbChartPerson.onchange = () => { hbChartPersonVal = els.hbChartPerson.value; hbRenderChart(); };
  // 经期
  els.hpTabAddBtn.onclick = () => hpSwitchTab("add");
  els.hpTabListBtn.onclick = () => hpSwitchTab("list");
  els.hpTabChartBtn.onclick = () => hpSwitchTab("chart");
  els.hpTabImportBtn.onclick = () => hpSwitchTab("import");
  els.hpForm.addEventListener("submit", hpOnSubmit);
  els.hpCancelBtn.onclick = hpResetForm;
  els.hpSearchInput.addEventListener("input", () => { hpSearchText = els.hpSearchInput.value; hpRender(); });
  els.hpClearFilterBtn.onclick = () => { hpSearchText = ""; els.hpSearchInput.value = ""; hpRender(); };
  els.hpImportPreviewBtn.onclick = hpRenderImportPreview;
  els.hpImportOverwrite.onchange = () => { if (hpImportParsed) hpRenderImportPreview(); };
  els.hpImportSaveBtn.onclick = hpSaveImport;
  hpInitRangeControls();
  els.hpRange.onchange = hpRangeChanged;
  els.hpRangeStart.onchange = () => { hpRenderStats(); hpResetChartScroll(); };
  els.hpRangeEnd.onchange = () => { hpRenderStats(); hpResetChartScroll(); };
  els.hpFullscreenBtn.onclick = hpToggleFullscreen;
  document.addEventListener("fullscreenchange", hpFullscreenChanged);
  document.addEventListener("webkitfullscreenchange", hpFullscreenChanged);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && els.hpTabChart.classList.contains("period-chart-fullscreen") && !hpFullscreenElement()) {
      hpApplyFullscreen(false);
    }
  });
  window.addEventListener("resize", () => {
    if (els.hpTabChart.classList.contains("period-chart-fullscreen")) hpRenderStats();
  });
  listFilterInit("hw");
  listFilterInit("hb");
}

/* ========================================================================= *
 *                       生活博客 (blog*)                                     *
 *   Private Markdown journal stored in its own OneDrive folder:             *
 *     blog-index.json  +  posts/<id>.md  +  images/<file>                    *
 * ========================================================================= */
let blogDriveBase = "";
let blogPosts = [];          // index entries [{id,title,date,excerpt,searchText,images}]
let blogIndexEtag = null;
let blogLoaded = false;
let blogLoadPromise = null;
 let blogViewId = null;       // id currently open in 阅读
let blogSearchText = "";
let blogTagFilter = "";
let blogSummaries = [];      // read-only virtual entries from summaries/ folder
const blogImgCache = {};     // "images/x.jpg" -> object URL
let blogCommentsData = [];
let blogCommentsEtag = null;
let blogCommentsFolderReady = false;
let blogCommentSaving = false;
let blogCommentOriginalContent = "";
let blogListReturnState = null;
let blogUnreadComments = [];
let blogReadCommentIds = new Set();
let blogReadReceiptEtag = null;
let blogReminderTitles = new Map();
let blogCommentObserver = null;
const BLOG_POSITION_KEY = "familyTrackerBlogPositions";
function blogLoadPositions() { try { return JSON.parse(sessionStorage.getItem(BLOG_POSITION_KEY) || "{}") || {}; } catch { return {}; } }
function blogSavePositions(state) { try { sessionStorage.setItem(BLOG_POSITION_KEY, JSON.stringify(state)); } catch {} }
function blogCapturePosition(section) {
  const state = blogLoadPositions();
  if (section === "list") state.list = { scrollY: window.scrollY, page: blogListPage, search: blogSearchText, tag: blogTagFilter };
  else if (section === "view" && blogViewId) { state.views = state.views || {}; state.views[blogViewId] = window.scrollY; }
  else if (section === "forum") state.forum = { scrollY: window.scrollY, page: forumListPage, search: forumSearchText, topicId: forumCurTopicId, subview: els.forumTopicView.classList.contains("hidden") ? "list" : "view" };
  blogSavePositions(state);
}
function blogRestorePosition(section) {
  const state = blogLoadPositions();
  let pos = null;
  if (section === "list" && state.list) { blogListPage = state.list.page || 0; blogSearchText = state.list.search || ""; blogTagFilter = state.list.tag || ""; els.blogSearch.value = blogSearchText; blogRenderList(); pos = state.list.scrollY; }
  else if (section === "view" && blogViewId && state.views) pos = state.views[blogViewId];
  else if (section === "forum" && state.forum) { forumListPage = state.forum.page || 0; forumSearchText = state.forum.search || ""; els.forumSearch.value = forumSearchText; forumRenderList(); pos = state.forum.scrollY; }
  if (pos != null) requestAnimationFrame(() => requestAnimationFrame(() => window.scrollTo({ top: pos, behavior: "auto" })));
}
function blogActiveSection() {
  if (!els.blogTabList.classList.contains("hidden")) return "list";
  if (!els.blogTabView.classList.contains("hidden")) return "view";
  if (!els.blogTabForum.classList.contains("hidden")) return "forum";
  return "edit";
}
let summaryModel = SUMMARY_MODEL_DEFAULT;
let summarySettingsEtag = null;
let summarySettingsLoaded = false;
let summaryExcludeSubjects = [];
let summaryExcludeSenders = [];
const BLOG_LIST_PAGE_SIZE = 20;
let blogListPage = 0;

function formatBeijingTime(value) {
  if (!value) return "";
  const d = new Date(value);
  if (isNaN(d.getTime())) return String(value).slice(0, 16);
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false,
  }).format(d).replace(/\//g, "-");
}

// All list entries = editable posts + read-only auto summaries.
function blogAllEntries() { return blogPosts.concat(blogSummaries); }

/* ---- public blog (blog.cnmas.top) publishing state ----------------------- */
function blogIsOwner() { return userRole === "owner"; }
function blogIsPublic(post) { return !!(post && post.publish === true); }
// Published posts are locked for everyone except the owner. Auto-generated
// summaries and podcast-linked posts are always read-only.
function blogCanEditPost(post) {
  if (!post) return false;
  if (post.isSummary || post.podcastEpisodeId) return false;
  if (blogIsPublic(post) && !blogIsOwner()) return false;
  return true;
}
function blogGenerateAbbrlink() {
  const used = new Set(blogPosts.map((p) => String(p.abbrlink || "")));
  for (let i = 0; i < 50; i++) {
    const bytes = new Uint8Array(2);
    crypto.getRandomValues(bytes);
    const s = Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
    if (s && !used.has(s)) return s;
  }
  return Date.now().toString(16).slice(-6);
}
async function blogPublishCall(post, publish) {
  const token = await getToken();
  const res = await fetch(CHAT_API_URL + "/blog-publish", {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ id: post.id, publish: !!publish }),
  });
  if (!res.ok) {
    let msg = "";
    try { msg = (await res.json()).error || ""; } catch {}
    throw new Error(msg || ("HTTP " + res.status));
  }
}
function blogRenderPublishStatus(post) {
  const showOwner = !!post && blogIsOwner() && !post.isSummary && !post.podcastEpisodeId;
  els.blogPublishToggleBtn.classList.toggle("hidden", !showOwner);
  if (showOwner) {
    els.blogPublishToggleBtn.textContent = blogIsPublic(post) ? "撤回公开" : "公开到 blog.cnmas.top";
  }
  if (post && post.id === blogViewId) blogRenderViewMeta(post, blogCommentsData.length);
}
async function blogTogglePublish() {
  const post = blogPosts.find((p) => p.id === blogViewId);
  if (!post || !blogIsOwner() || !blogCanEditPost(post)) return;
  const goingPublic = !blogIsPublic(post);
  const title = post.title || "";
  if (goingPublic) {
    if (!confirm("确定公开《" + title + "》到 blog.cnmas.top 吗？\n文章正文和图片将同步到公开博客，任何人都可以看到。")) return;
  } else if (!confirm("确定从 blog.cnmas.top 撤回《" + title + "》吗？\n公开页面将被删除，私人博客内容不受影响。")) return;
  const old = { publish: post.publish, publishedAt: post.publishedAt, abbrlink: post.abbrlink };
  if (goingPublic && !post.abbrlink) post.abbrlink = blogGenerateAbbrlink();
  post.publish = goingPublic;
  post.publishedAt = goingPublic ? new Date().toISOString() : "";
  els.blogPublishToggleBtn.disabled = true;
  try {
    const token = await getToken();
    await blogWriteIndex(token);
    await blogPublishCall(post, goingPublic);
    setStatus(goingPublic ? "已提交公开，稍后可在 blog.cnmas.top 查看。" : "已提交撤回，公开页面即将下线。", "ok", 4500);
  } catch (e) {
    post.publish = old.publish; post.publishedAt = old.publishedAt;
    if (!old.abbrlink) post.abbrlink = old.abbrlink;
    try { await blogWriteIndex(await getToken()); } catch {}
    setStatus((goingPublic ? "公开失败：" : "撤回失败：") + (e.message || e), "error", 6000);
  } finally {
    els.blogPublishToggleBtn.disabled = false;
    blogRenderPublishStatus(post);
    blogRenderList();
  }
}
function blogNormalizeTags(value) {
  const values = Array.isArray(value) ? value : String(value || "").split(/[,;，；]/);
  return values.map((tag) => String(tag).trim()).filter((tag, i, arr) => tag && arr.indexOf(tag) === i);
}
async function blogLoadTagCandidates(token) {
  const res = await fetch(blogContentUrl(BLOG_TAGS_FILE), { headers: { Authorization: "Bearer " + token } });
  if (res.status === 404) {
    blogTagCandidates = [...new Set(blogPosts.flatMap((p) => blogNormalizeTags(p.tags)))].sort((a, b) => a.localeCompare(b, "zh-CN"));
    blogTagsEtag = null; return;
  }
  if (!res.ok) throw new Error("载入标签失败：" + res.status);
  let data = null; try { data = await res.json(); } catch {}
  blogTagCandidates = blogNormalizeTags(data && data.tags).sort((a, b) => a.localeCompare(b, "zh-CN"));
  blogTagsEtag = res.headers.get("ETag");
}
async function blogSaveTagCandidates() {
  const token = await getToken();
  for (let attempt = 0; attempt < 4; attempt++) {
    const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
    if (blogTagsEtag) headers["If-Match"] = blogTagsEtag;
    const res = await fetch(blogContentUrl(BLOG_TAGS_FILE), { method: "PUT", headers, body: "\uFEFF" + JSON.stringify({ tags: blogTagCandidates }) });
    if (res.ok) { blogTagsEtag = (await res.json()).eTag || null; return; }
    if (res.status === 412) {
      const fresh = await fetch(blogContentUrl(BLOG_TAGS_FILE), { headers: { Authorization: "Bearer " + token } });
      let data = null; try { data = await fresh.json(); } catch {}
      const remote = blogNormalizeTags(data && data.tags);
      blogTagCandidates = [...new Set(remote.concat(blogTagCandidates))].sort((a, b) => a.localeCompare(b, "zh-CN"));
      blogTagsEtag = fresh.headers.get("ETag"); continue;
    }
    throw new Error("保存标签失败：" + res.status);
  }
}
async function blogDeleteTagCandidate(tag) {
  const token = await getToken();
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(blogContentUrl(BLOG_TAGS_FILE), { headers: { Authorization: "Bearer " + token } });
    let remote = [];
    if (res.ok) { let data = null; try { data = await res.json(); } catch {} remote = blogNormalizeTags(data && data.tags); }
    else if (res.status !== 404) throw new Error("载入标签失败：" + res.status);
    const next = remote.filter((x) => x !== tag);
    const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
    const etag = res.headers.get("ETag"); if (etag) headers["If-Match"] = etag;
    const put = await fetch(blogContentUrl(BLOG_TAGS_FILE), { method: "PUT", headers, body: "\uFEFF" + JSON.stringify({ tags: next }) });
    if (put.ok) { blogTagCandidates = next; blogTagsEtag = (await put.json()).eTag || null; blogRenderTagOptions(); return; }
    if (put.status === 409 || put.status === 412) continue;
    throw new Error("删除标签失败：" + put.status);
  }
  throw new Error("删除标签冲突，重试多次仍失败。");
}
function blogRenderTagChips(container, tags, clickable) {
  container.innerHTML = "";
  blogNormalizeTags(tags).forEach((tag) => {
    const chip = document.createElement(clickable ? "button" : "span");
    if (clickable) chip.type = "button";
    chip.className = "blog-tag"; chip.textContent = tag;
    if (clickable) chip.onclick = (e) => { e.stopPropagation(); blogSetTagFilter(tag); };
    container.appendChild(chip);
  });
}
function blogSetTagFilter(tag) {
  blogTagFilter = tag || ""; blogListPage = 0;
  clearDeepLink();
  blogSwitchTab("list"); blogRenderList(); window.scrollTo({ top: 0, behavior: "auto" });
}
function blogRenderTagOptions() {
  // One chip per tag: click the text to toggle it for this post, click "×"
  // to delete the tag from the shared candidate list (blog-tags.json).
  const options = [...new Set(blogTagCandidates.concat([...blogSelectedTags]))]
    .sort((a, b) => a.localeCompare(b, "zh-CN"));
  els.blogTagOptions.innerHTML = "";
  options.forEach((tag) => {
    const selected = blogSelectedTags.has(tag);
    const chip = document.createElement("span");
    chip.className = "blog-tag-chip" + (selected ? " selected" : "");
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "blog-tag-chip-label";
    toggle.textContent = tag;
    toggle.title = selected ? "点击取消选择" : "点击选择";
    toggle.setAttribute("aria-pressed", selected ? "true" : "false");
    toggle.onclick = () => {
      if (selected) blogSelectedTags.delete(tag); else blogSelectedTags.add(tag);
      blogRenderTagOptions();
    };
    chip.appendChild(toggle);
    if (blogTagCandidates.includes(tag)) {
      const del = document.createElement("button");
      del.type = "button";
      del.className = "blog-tag-chip-delete";
      del.textContent = "×";
      del.title = "删除标签";
      del.setAttribute("aria-label", "删除标签 " + tag);
      del.onclick = async (e) => {
        e.stopPropagation();
        try {
          await blogDeleteTagCandidate(tag);
          if (blogSelectedTags.delete(tag)) blogRenderTagOptions();
        } catch (err) { setStatus(err.message || String(err), "error"); }
      };
      chip.appendChild(del);
    }
    els.blogTagOptions.appendChild(chip);
  });
}
async function blogAddTagCandidate() {
  const tag = els.blogTagNewInput.value.trim(); if (!tag) return;
  if (!blogTagCandidates.includes(tag)) blogTagCandidates.push(tag);
  blogTagCandidates.sort((a, b) => a.localeCompare(b, "zh-CN")); blogSelectedTags.add(tag);
  els.blogTagNewInput.value = ""; blogRenderTagOptions();
  try { await blogSaveTagCandidates(); } catch (e) { setStatus(e.message || String(e), "error"); }
}

// ---- folder + file addressing (own driveBase from BLOG_FOLDER_SHARE_URL) --
async function blogResolveFolder(token) {
  if (blogDriveBase) return;
  const sid = encodeShareUrl(BLOG_FOLDER_SHARE_URL);
  const res = await fetch(
    `${GRAPH}/shares/${sid}/driveItem?$select=id,parentReference`,
    { headers: { Authorization: "Bearer " + token } }
  );
  if (!res.ok) throw new Error("无法访问博客文件夹：" + res.status + " " + (await res.text()));
  const item = await res.json();
  const driveId = item.parentReference && item.parentReference.driveId;
  blogDriveBase = `${GRAPH}/drives/${driveId}/items/${item.id}`;
}
function blogEncPath(p) {
  return p.split("/").map(encodeURIComponent).join("/");
}
function blogContentUrl(path) {
  return `${blogDriveBase}:/${blogEncPath(path)}:/content`;
}

// ---- raw text (Markdown) read/write --------------------------------------
async function blogReadText(token, path) {
  const res = await fetch(blogContentUrl(path), { headers: { Authorization: "Bearer " + token } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error("载入失败(" + path + ")：" + res.status);
  return await res.text();
}
async function blogWriteText(token, path, text) {
  const res = await fetch(blogContentUrl(path), {
    method: "PUT",
    headers: { Authorization: "Bearer " + token, "Content-Type": "text/plain; charset=utf-8" },
    body: text,
  });
  if (!res.ok) throw new Error("保存失败(" + path + ")：" + res.status + " " + (await res.text()));
}

function summaryParseList(value) {
  const items = Array.isArray(value) ? value : String(value || "").split(/[\n,，;；]+/);
  return [...new Set(items.map((item) => String(item).trim()).filter(Boolean))];
}

function summaryFiltersFromData(data) {
  return {
    subjects: summaryParseList(Array.isArray(data && data.emailExcludeSubjects) ? data.emailExcludeSubjects : []),
    senders: summaryParseList(Array.isArray(data && data.emailExcludeSenders) ? data.emailExcludeSenders : []),
  };
}

async function loadSummarySettings(token) {
  const res = await fetch(blogContentUrl(SUMMARY_SETTINGS_FILE), { headers: { Authorization: "Bearer " + token } });
  if (res.status === 404) {
    summaryModel = SUMMARY_MODEL_DEFAULT; summaryExcludeSubjects = []; summaryExcludeSenders = [];
    summarySettingsEtag = null; summarySettingsLoaded = true;
  } else if (res.ok) {
    let data = null; try { data = await res.json(); } catch {}
    summaryModel = String(data && data.model || SUMMARY_MODEL_DEFAULT).trim() || SUMMARY_MODEL_DEFAULT;
    const filters = summaryFiltersFromData(data);
    summaryExcludeSubjects = filters.subjects; summaryExcludeSenders = filters.senders;
    summarySettingsEtag = res.headers.get("ETag"); summarySettingsLoaded = true;
  } else {
    summaryModel = SUMMARY_MODEL_DEFAULT; summaryExcludeSubjects = []; summaryExcludeSenders = [];
    summarySettingsLoaded = true;
    throw new Error("载入总结设置失败：" + res.status);
  }
  renderSummaryModelSetting();
  renderSummaryFilterSetting();
}

function renderSummaryModelSetting() {
  if (!els.summaryModelInput) return;
  els.summaryModelInput.value = summaryModel;
  els.summaryModelHint.textContent = "当前模型：" + summaryModel;
  updateSummaryModelSaveState();
}

function renderSummaryFilterSetting() {
  if (els.summaryExcludeSubjects) els.summaryExcludeSubjects.value = summaryExcludeSubjects.join("\n");
  if (els.summaryExcludeSenders) els.summaryExcludeSenders.value = summaryExcludeSenders.join("\n");
  if (els.summaryFilterHint) els.summaryFilterHint.textContent = "以上规则与内置过滤合并生效（内置：主题含“筹码排行”、发件人 12306 等）。";
}

function updateSummaryModelSaveState() {
  if (!els.summaryModelSaveBtn) return;
  const value = els.summaryModelInput.value.trim();
  els.summaryModelSaveBtn.disabled = !summarySettingsLoaded || !value || value === summaryModel;
}

async function saveSummaryModel() {
  const model = els.summaryModelInput.value.trim();
  if (!model) return;
  els.summaryModelSaveBtn.disabled = true;
  try {
    const token = await getToken(); await blogResolveFolder(token);
    let etag = summarySettingsEtag;
    for (let attempt = 0; attempt < 4; attempt++) {
      const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
      if (etag) headers["If-Match"] = etag;
      const res = await fetch(blogContentUrl(SUMMARY_SETTINGS_FILE), {
        method: "PUT", headers,
        body: "\uFEFF" + JSON.stringify({
          model,
          emailExcludeSubjects: summaryExcludeSubjects,
          emailExcludeSenders: summaryExcludeSenders,
          modified: new Date().toISOString(),
        }),
      });
      if (res.ok) {
        const item = await res.json();
        summaryModel = model; summarySettingsEtag = item.eTag || null;
        renderSummaryModelSetting(); setStatus("总结模型已保存。", "ok", 2500); return;
      }
      if (res.status === 412) {
        const fresh = await fetch(blogContentUrl(SUMMARY_SETTINGS_FILE), { headers: { Authorization: "Bearer " + token } });
        etag = fresh.headers.get("ETag"); continue;
      }
      throw new Error("保存总结模型失败：" + res.status + " " + (await res.text()));
    }
    throw new Error("保存总结模型冲突，重试多次仍失败。");
  } catch (e) { setStatus(e.message || String(e), "error", 6000); }
  finally { updateSummaryModelSaveState(); }
}

async function saveSummaryFilters() {
  if (!els.summaryExcludeSubjects || !els.summaryExcludeSenders) return;
  const subjects = summaryParseList(els.summaryExcludeSubjects.value);
  const senders = summaryParseList(els.summaryExcludeSenders.value);
  if (els.summaryFilterSaveBtn) els.summaryFilterSaveBtn.disabled = true;
  try {
    const token = await getToken(); await blogResolveFolder(token);
    let etag = summarySettingsEtag;
    for (let attempt = 0; attempt < 4; attempt++) {
      const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
      if (etag) headers["If-Match"] = etag;
      const res = await fetch(blogContentUrl(SUMMARY_SETTINGS_FILE), {
        method: "PUT", headers,
        body: "\uFEFF" + JSON.stringify({
          model: summaryModel,
          emailExcludeSubjects: subjects,
          emailExcludeSenders: senders,
          modified: new Date().toISOString(),
        }),
      });
      if (res.ok) {
        const item = await res.json();
        summaryExcludeSubjects = subjects; summaryExcludeSenders = senders;
        summarySettingsEtag = item.eTag || null;
        renderSummaryFilterSetting(); setStatus("邮件过滤设置已保存。", "ok", 2500); return;
      }
      if (res.status === 412) {
        const fresh = await fetch(blogContentUrl(SUMMARY_SETTINGS_FILE), { headers: { Authorization: "Bearer " + token } });
        etag = fresh.headers.get("ETag"); continue;
      }
      throw new Error("保存邮件过滤设置失败：" + res.status + " " + (await res.text()));
    }
    throw new Error("保存邮件过滤设置冲突，重试多次仍失败。");
  } catch (e) { setStatus(e.message || String(e), "error", 6000); }
  finally { if (els.summaryFilterSaveBtn) els.summaryFilterSaveBtn.disabled = false; }
}
async function blogDeleteFile(token, path) {
  const res = await fetch(`${blogDriveBase}:/${blogEncPath(path)}`, {
    method: "DELETE", headers: { Authorization: "Bearer " + token },
  });
  if (!res.ok && res.status !== 404) throw new Error("删除失败(" + path + ")：" + res.status);
}

function blogCommentFileName(articleId) {
  return encodeURIComponent(String(articleId || "")).replace(/%/g, "_") + ".json";
}
function blogCommentPath(articleId) { return "comments/" + blogCommentFileName(articleId); }
function blogReceiptFileName() {
  const id = String((account && account.username) || "unknown").toLowerCase();
  return encodeURIComponent(id).replace(/%/g, "_") + ".json";
}
async function blogReadReceipt(token) {
  const path = "comment-read/" + blogReceiptFileName();
  const res = await fetch(blogContentUrl(path), { headers: { Authorization: "Bearer " + token } });
  if (res.status === 404) { blogReadCommentIds = new Set(); blogReadReceiptEtag = null; return; }
  if (!res.ok) throw new Error("载入评论已读状态失败：" + res.status);
  let data = null; try { data = await res.json(); } catch {}
  blogReadCommentIds = new Set(data && Array.isArray(data.seenCommentIds) ? data.seenCommentIds : []);
  blogReadReceiptEtag = res.headers.get("ETag");
}
async function blogSaveReceipt(token, ids) {
  if (!ids.length) return;
  for (let attempt = 0; attempt < 4; attempt++) {
    await ensureBlogReadFolder(token);
    const path = "comment-read/" + blogReceiptFileName();
    const res = await fetch(blogContentUrl(path), { headers: { Authorization: "Bearer " + token } });
    let remote = [];
    if (res.ok) { let data = null; try { data = await res.json(); } catch {} remote = data && data.seenCommentIds || []; }
    else if (res.status !== 404) throw new Error("载入评论已读状态失败：" + res.status);
    const seen = [...new Set(remote.concat(ids))];
    const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
    const etag = res.headers.get("ETag"); if (etag) headers["If-Match"] = etag; else headers["If-None-Match"] = "*";
    const put = await fetch(blogContentUrl(path), { method: "PUT", headers, body: "\uFEFF" + JSON.stringify({ seenCommentIds: seen, modified: new Date().toISOString() }) });
    if (put.ok) { blogReadCommentIds = new Set(seen); blogReadReceiptEtag = (await put.json()).eTag || null; return; }
    if (put.status === 409 || put.status === 412) continue;
    throw new Error("保存评论已读状态失败：" + put.status);
  }
}
let blogReadFolderReady = false;
async function ensureBlogReadFolder(token) {
  if (blogReadFolderReady) return;
  const check = await fetch(`${blogDriveBase}:/comment-read`, { headers: { Authorization: "Bearer " + token } });
  if (check.ok) { blogReadFolderReady = true; return; }
  if (check.status !== 404) throw new Error("检查评论已读目录失败：" + check.status);
  const create = await fetch(`${blogDriveBase}/children`, { method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, body: JSON.stringify({ name: "comment-read", folder: {}, "@microsoft.graph.conflictBehavior": "fail" }) });
  if (!create.ok && create.status !== 409) throw new Error("创建评论已读目录失败：" + create.status);
  blogReadFolderReady = true;
}
async function blogLoadUnreadComments(token) {
  await blogReadReceipt(token);
  const list = await fetch(`${blogDriveBase}:/comments:/children?$select=name,file&$top=200`, { headers: { Authorization: "Bearer " + token } });
  if (list.status === 404) { blogUnreadComments = []; blogRenderCommentReminder(); return; }
  if (!list.ok) throw new Error("载入评论提醒失败：" + list.status);
  const files = (await list.json()).value || [];
  const actor = blogCurrentActor(); const unread = [];
  for (const file of files.filter((f) => f.file && /\.json$/i.test(f.name || ""))) {
    const raw = await fetch(blogContentUrl("comments/" + file.name), { headers: { Authorization: "Bearer " + token } });
    if (!raw.ok) continue;
    const data = await raw.json(); const articleId = data.articleId;
    const post = blogAllEntries().find((p) => p.id === articleId);
    let title = post ? post.title : blogReminderTitles.get(articleId);
    if (!title && String(articleId || "").startsWith("summary::")) {
      const date = String(articleId).split("summary-").pop().split(".md")[0];
      title = "定期总结 · " + date;
    }
    (data.comments || []).forEach((c) => {
      if (c.authorId === actor.id || blogReadCommentIds.has(c.id)) return;
      unread.push({ articleId, commentId: c.id, title: title || articleId, author: c.author || "匿名", created: c.created, excerpt: String(c.content || "").replace(/\s+/g, " ").slice(0, 70) });
    });
  }
  blogUnreadComments = unread.sort((a, b) => String(b.created).localeCompare(String(a.created)));
  blogRenderCommentReminder();
}
async function blogLoadCommentRemindersSilently() {
  els.commentReminderWrap.classList.remove("hidden");
  els.commentReminderBtn.disabled = true;
  els.commentReminderBtn.firstChild.textContent = "评论检查中 ";
  els.commentReminderCount.textContent = "…";
  try {
    const token = await getToken();
    await blogResolveFolder(token);
    const idx = await blogReadIndex(token);
    blogReminderTitles = new Map(idx.posts.map((post) => [post.id, post.title || post.id]));
    await blogLoadUnreadComments(token);
  } catch (e) {
    console.warn("comment reminder load:", e);
    els.commentReminderWrap.classList.add("hidden");
  } finally {
    els.commentReminderBtn.disabled = false;
    els.commentReminderBtn.firstChild.textContent = "评论 ";
  }
}
function blogRenderCommentReminder() {
  const n = blogUnreadComments.length;
  els.commentReminderWrap.classList.toggle("hidden", !account || n === 0);
  els.commentReminderCount.textContent = n;
  els.commentReminderPanel.innerHTML = "";
  blogUnreadComments.forEach((item) => {
    const btn = document.createElement("button"); btn.type = "button"; btn.className = "comment-reminder-item";
    btn.innerHTML = `<div class="comment-reminder-title">${escapeHtml(item.title)}</div><div class="comment-reminder-meta">${escapeHtml(item.author)} · ${escapeHtml(formatBeijingTime(item.created))}<br>${escapeHtml(item.excerpt)}</div>`;
    btn.onclick = async () => { els.commentReminderPanel.classList.add("hidden"); await setMode("blog"); await blogOpen(item.articleId, true); requestAnimationFrame(() => { const el = document.querySelector(`[data-comment-id="${CSS.escape(item.commentId)}"]`); if (el) el.scrollIntoView({ block: "center" }); }); };
    els.commentReminderPanel.appendChild(btn);
  });
}
async function ensureBlogCommentsFolder(token) {
  if (blogCommentsFolderReady) return;
  const check = await fetch(`${blogDriveBase}:/comments`, { headers: { Authorization: "Bearer " + token } });
  if (check.ok) { blogCommentsFolderReady = true; return; }
  if (check.status !== 404) throw new Error("检查评论文件夹失败：" + check.status);
  const create = await fetch(`${blogDriveBase}/children`, {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "comments", folder: {}, "@microsoft.graph.conflictBehavior": "fail" }),
  });
  if (!create.ok && create.status !== 409) throw new Error("创建评论文件夹失败：" + create.status);
  blogCommentsFolderReady = true;
}
function blogCurrentActor() {
  return {
    id: String((account && account.username) || "").trim().toLowerCase(),
    name: String((account && (account.name || account.username)) || "").trim(),
  };
}
function blogOwnComment(comment) {
  const actor = blogCurrentActor();
  return comment && ((comment.authorId && comment.authorId === actor.id) ||
    (!comment.authorId && String(comment.author || "").toLowerCase() === actor.name.toLowerCase()));
}
async function blogReadComments(token, articleId) {
  const res = await fetch(blogContentUrl(blogCommentPath(articleId)), { headers: { Authorization: "Bearer " + token } });
  if (res.status === 404) return { comments: [], etag: null };
  if (!res.ok) throw new Error("载入评论失败：" + res.status);
  let data = null; try { data = await res.json(); } catch {}
  return { comments: data && Array.isArray(data.comments) ? data.comments : [], etag: res.headers.get("ETag") };
}
async function blogMutateComments(token, articleId, mutate) {
  await ensureBlogCommentsFolder(token);
  for (let attempt = 0; attempt < 4; attempt++) {
    const fresh = await blogReadComments(token, articleId);
    const comments = mutate(fresh.comments.slice());
    const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
    if (fresh.etag) headers["If-Match"] = fresh.etag;
    else headers["If-None-Match"] = "*";
    const res = await fetch(blogContentUrl(blogCommentPath(articleId)), {
      method: "PUT", headers, body: "\uFEFF" + JSON.stringify({ articleId, comments }),
    });
    if (res.ok) { blogCommentsData = comments; blogCommentsEtag = (await res.json()).eTag || null; return; }
    if (res.status === 409 || res.status === 412) continue;
    throw new Error("保存评论失败：" + res.status + " " + (await res.text()));
  }
  throw new Error("保存评论冲突，重试多次仍失败。");
}

// ---- index JSON read/write (eTag optimistic concurrency) -----------------
async function blogReadIndex(token) {
  const res = await fetch(blogContentUrl(BLOG_INDEX_FILE), { headers: { Authorization: "Bearer " + token } });
  if (res.status === 404) return { posts: [], etag: null };
  if (!res.ok) throw new Error("载入博客索引失败：" + res.status);
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  const posts = (data && Array.isArray(data.posts)) ? data.posts : [];
  return { posts, etag: res.headers.get("ETag") };
}
async function blogWriteIndex(token) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
    if (blogIndexEtag) headers["If-Match"] = blogIndexEtag;
    const res = await fetch(blogContentUrl(BLOG_INDEX_FILE), {
      method: "PUT", headers, body: "\uFEFF" + JSON.stringify({ posts: blogPosts }),
    });
    if (res.ok) { const it = await res.json(); blogIndexEtag = it.eTag; return; }
    if (res.status === 412) { // someone else changed it — reload & keep our edits by id
      const fresh = await blogReadIndex(token);
      const byId = {}; fresh.posts.forEach((p) => { byId[p.id] = p; });
      blogPosts.forEach((p) => { byId[p.id] = p; });
      blogPosts = Object.values(byId).sort(blogCmp);
      blogIndexEtag = fresh.etag;
      continue;
    }
    throw new Error("保存博客索引失败：" + res.status + " " + (await res.text()));
  }
  throw new Error("保存博客索引冲突，重试多次仍失败。");
}

// ---- list summaries/ folder (read-only auto-generated digests) -----------
async function blogListSummaries(token) {
  try {
    const url = `${blogDriveBase}:/summaries:/children?$select=name,lastModifiedDateTime&$top=200`;
    const res = await fetch(url, { headers: { Authorization: "Bearer " + token } });
    if (!res.ok) return [];          // 404 = folder not created yet
    const j = await res.json();
    const files = (j.value || []).filter((f) => /\.md$/i.test(f.name || ""));
    return files.map((f) => {
      const m = (f.name || "").match(/(\d{4}-\d{2}-\d{2})/);
      const date = m ? m[1] : (f.lastModifiedDateTime || "").slice(0, 10);
      return {
        id: "summary::" + f.name,
        title: "定期总结 · " + date,
        date: date,
        excerpt: "自动生成的双周回顾",
        searchText: "定期总结 summary 回顾 " + date,
        isSummary: true,
        summaryPath: "summaries/" + f.name,
      };
    });
  } catch { return []; }
}

// Creation-time key: post ids are "YYYY-MM-DD-NN" (creation date + sequence),
// so they sort chronologically. Summaries fall back to their date.
function blogCreatedKey(p) {
  const id = p.id || "";
  if (/^\d{4}-\d{2}-\d{2}-\d+$/.test(id)) return id;
  return (p.date || "") + "-99"; // summaries: order by date, after same-day posts
}
function blogCmp(a, b) {
  const ka = blogCreatedKey(a), kb = blogCreatedKey(b);
  if (ka !== kb) return kb < ka ? -1 : 1;   // creation time desc (newest first)
  return (b.id || "") < (a.id || "") ? -1 : 1;
}

// ---- load ----------------------------------------------------------------
async function blogLoad() {
  if (blogLoaded) return;
  if (blogLoadPromise) return blogLoadPromise;
  blogLoadPromise = blogLoadFull();
  try { await blogLoadPromise; }
  finally { blogLoadPromise = null; }
}

async function blogLoadFull() {
  setStatus("正在载入博客…");
  const token = await getToken();
  await blogResolveFolder(token);
  try { await loadSummarySettings(token); }
  catch (e) { renderSummaryModelSetting(); setStatus(e.message || String(e), "warn", 4000); }
  const idx = await blogReadIndex(token);
  blogPosts = idx.posts.slice().sort(blogCmp);
  blogIndexEtag = idx.etag;
  try { await blogLoadTagCandidates(token); } catch (e) {
    blogTagCandidates = [...new Set(blogPosts.flatMap((p) => blogNormalizeTags(p.tags)))];
    setStatus(e.message || String(e), "warn", 3000);
  }
  blogSummaries = await blogListSummaries(token);
  blogLoaded = true;
  blogRenderTagOptions();
  blogRenderList();
  try { await blogLoadUnreadComments(token); } catch (e) { console.warn("comment reminders:", e); }
  setStatus("已载入 " + blogPosts.length + " 篇文章、" + blogSummaries.length + " 篇总结。", "ok", 2000);
}

// ---- list rendering ------------------------------------------------------
function blogRenderList() {
  const q = blogSearchText.trim().toLowerCase();
  const list = blogAllEntries().slice().sort(blogCmp).filter((p) => {
    if (blogTagFilter && !blogNormalizeTags(p.tags).includes(blogTagFilter)) return false;
    if (!q) return true;
    return ((p.title || "") + " " + (p.searchText || p.excerpt || "") + " " + (p.date || "") + " " + blogNormalizeTags(p.tags).join(" "))
      .toLowerCase().includes(q);
  });
  els.blogTagFilterBar.classList.toggle("hidden", !blogTagFilter);
  els.blogTagFilterValue.textContent = blogTagFilter;
  const pages = Math.max(1, Math.ceil(list.length / BLOG_LIST_PAGE_SIZE));
  blogListPage = Math.min(blogListPage, pages - 1);
  const pageRows = list.slice(blogListPage * BLOG_LIST_PAGE_SIZE, (blogListPage + 1) * BLOG_LIST_PAGE_SIZE);
  els.blogCount.textContent = "共 " + list.length + " 篇";
  els.blogListPageInput.value = blogListPage + 1;
  els.blogListPageInput.max = pages;
  els.blogListPageInfo.textContent = "/ " + pages + " 页";
  els.blogListFirst.disabled = blogListPage === 0;
  els.blogListPrev.disabled = blogListPage === 0;
  els.blogListNext.disabled = blogListPage >= pages - 1;
  els.blogListLast.disabled = blogListPage >= pages - 1;
  els.blogListPager.classList.toggle("hidden", pages <= 1);
  els.blogClearFilterBtn.classList.toggle("hidden", !q);
  els.blogList.innerHTML = "";
  els.blogEmpty.classList.toggle("hidden", list.length > 0);
  pageRows.forEach((p) => {
    const item = document.createElement("div");
    item.className = "blog-item" + (p.isSummary ? " blog-item-summary" : "");
    item.dataset.blogId = p.id;
    item.tabIndex = 0;
    const h = document.createElement("div");
    h.className = "blog-item-title";
    if (!p.isSummary && blogIsOwner() && blogIsPublic(p)) {
      const badge = document.createElement("span");
      badge.className = "blog-badge blog-badge-public";
      badge.textContent = "已公开";
      h.appendChild(badge);
      h.appendChild(document.createTextNode(" "));
    }
    h.appendChild(document.createTextNode(p.title || "(无标题)"));
    if (p.isSummary) {
      const badge = document.createElement("span");
      badge.className = "blog-badge";
      badge.textContent = "总结";
      h.appendChild(document.createTextNode(" "));
      h.appendChild(badge);
    }
    const meta = document.createElement("div");
    meta.className = "blog-item-meta";
    meta.textContent = (p.created ? "发表于 " + formatBeijingTime(p.created) : (p.date || "")) +
      (p.images ? "　·　" + p.images + " 图" : "");
    const ex = document.createElement("div");
    ex.className = "blog-item-excerpt";
    ex.textContent = p.excerpt || "";
    item.appendChild(h); item.appendChild(meta);
    const tags = document.createElement("div"); tags.className = "blog-tags";
    blogRenderTagChips(tags, p.tags, true); if (tags.children.length) item.appendChild(tags);
    item.appendChild(ex);
    item.onclick = () => blogOpen(p.id);
    item.onkeydown = (e) => { if (e.key === "Enter") blogOpen(p.id); };
    els.blogList.appendChild(item);
  });
}

// ---- open / view ---------------------------------------------------------
async function blogOpen(id, fromDeepLink) {
  const post = blogAllEntries().find((p) => p.id === id);
  if (!post) return;
  if (!fromDeepLink && !els.blogTabList.classList.contains("hidden")) {
    blogListReturnState = {
      id,
      page: blogListPage,
      search: blogSearchText,
      input: els.blogSearch.value,
      scrollY: window.scrollY,
    };
  }
  blogViewId = id;
  history.replaceState(null, "", deepLinkUrl("blog", id));
  blogSwitchTab("view");
  window.scrollTo({ top: 0, behavior: "auto" });
  const readOnly = !blogCanEditPost(post);
  els.blogEditThisBtn.classList.toggle("hidden", readOnly);
  els.blogDeleteThisBtn.classList.toggle("hidden", readOnly);
  els.blogSummarySources.classList.toggle("hidden", !post.isSummary);
  els.blogSummarySources.open = false;
  els.blogViewTitle.textContent = post.title || "(无标题)";
  blogRenderPublishStatus(post);
  blogRenderViewMeta(post, 0);
  blogRenderTagChips(els.blogViewTags, post.tags, true);
  els.blogViewBody.innerHTML = "<p class='muted'>正在载入…</p>";
  blogRenderTravelLinks(id);
  const token = await getToken();
  await blogResolveFolder(token);
  try {
    const path = post.isSummary ? post.summaryPath : "posts/" + id + ".md";
    const md = await blogReadText(token, path);
    els.blogViewBody.innerHTML = blogRenderMarkdown(md || "");
    await blogResolveImages(token, els.blogViewBody);
  } catch (e) {
    els.blogViewBody.innerHTML = "";
    setStatus("打开文章失败：" + (e.message || e), "error");
    return;
  }
  try {
    await blogLoadComments(token, id);
  } catch (e) {
    blogCommentsData = [];
    els.blogCommentList.innerHTML = '<p class="muted">评论载入失败：' + escapeHtml(e.message || String(e)) + "</p>";
    els.blogCommentCount.textContent = "";
    els.blogCommentEmpty.classList.add("hidden");
    blogResetCommentEditor();
    setStatus("评论载入失败：" + (e.message || e), "warn", 5000);
  }
}

async function blogReturnToList() {
  const state = blogListReturnState;
  if (!blogLoaded) {
    setStatus("正在载入文章列表…");
    try { await blogLoad(); }
    catch (e) {
      blogSwitchTab("view");
      setStatus("文章列表载入失败：" + (e.message || e), "error", 6000);
      return;
    }
  }
  if (state) {
    blogListPage = state.page;
    blogSearchText = state.search;
    els.blogSearch.value = state.input;
  }
  clearDeepLink(); blogSwitchTab("list");
  blogRenderList();
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (!state) return;
    window.scrollTo({ top: state.scrollY, behavior: "auto" });
    requestAnimationFrame(() => {
    const target = Array.from(els.blogList.querySelectorAll(".blog-item"))
      .find((el) => el.dataset.blogId === state.id);
    if (target) {
      const rect = target.getBoundingClientRect();
      if (rect.bottom < 0 || rect.top > window.innerHeight) target.scrollIntoView({ block: "center", behavior: "auto" });
    }
    });
  }));
}

async function blogOpenListTab() {
  const previous = blogActiveSection();
  blogCapturePosition(previous);
  if (!blogLoaded) {
    setStatus("正在载入文章列表…");
    try { await blogLoad(); }
    catch (e) {
      setStatus("文章列表载入失败：" + (e.message || e), "error", 6000);
      return;
    }
  }
  clearDeepLink();
  blogSwitchTab("list");
  blogRestorePosition("list");
}

// Lightweight read of travel.json for the reverse link on a blog article
// (never initializes the map). Reuses already-loaded records when available.
let travelLiteLoading = null;
async function travelLiteLoad() {
  if (travelLoaded) return travelRecords;
  if (travelLiteLoading) return travelLiteLoading;
  travelLiteLoading = (async () => {
    try {
      const token = await getToken();
      await travelResolveFolder(token);
      const data = await travelRead(token);
      return data.records.slice().sort(travelCmp);
    } catch (e) {
      console.warn("travel lite read:", e);
      return [];
    } finally {
      travelLiteLoading = null;
    }
  })();
  return travelLiteLoading;
}
async function blogRenderTravelLinks(articleId) {
  const box = els.blogViewTravel;
  if (!box) return;
  box.classList.add("hidden");
  box.innerHTML = "";
  if (!articleId || String(articleId).startsWith("summary::")) return;
  const list = await travelLiteLoad();
  if (blogViewId !== articleId) return;   // user already opened another article
  const linked = (list || []).filter((r) => r && r.blogId === articleId);
  if (!linked.length) return;
  box.innerHTML = "";
  const title = document.createElement("span");
  title.className = "blog-view-travel-label";
  title.textContent = "关联旅行：";
  box.appendChild(title);
  linked.forEach((r) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "blog-view-travel-link";
    const dateText = r.date ? " · " + r.date : "";
    btn.textContent = "📍 " + (r.title || "(未命名)") + dateText;
    btn.onclick = () => travelOpenFromBlog(r.id);
    box.appendChild(btn);
  });
  box.classList.remove("hidden");
}
async function travelOpenFromBlog(recordId) {
  travelHighlightId = recordId || "";
  try {
    await setMode("travel");
    await travelLoad();
    travelSwitchTab("list");
    travelRenderList();
    travelScrollToHighlight();
  } catch (e) {
    setStatus("打开旅行记录失败：" + (e.message || e), "error");
  }
}
function travelScrollToHighlight() {
  if (!travelHighlightId) return;
  requestAnimationFrame(() => {
    const row = Array.from(els.travelTableBody.querySelectorAll("tr"))
      .find((tr) => tr.dataset.travelId === travelHighlightId);
    if (row) row.scrollIntoView({ block: "center", behavior: "smooth" });
  });
}

async function blogLoadComments(token, articleId) {
  const data = await blogReadComments(token, articleId);
  blogCommentsData = data.comments; blogCommentsEtag = data.etag;
  const post = blogAllEntries().find((p) => p.id === articleId);
  if (post) blogRenderViewMeta(post, blogCommentsData.length);
  blogResetCommentEditor();
  await blogRenderComments(token);
}

function blogRenderViewMeta(post, commentCount) {
  const base = post.created ? "发表于 " + formatBeijingTime(post.created) : (post.date || "");
  const el = els.blogViewDate;
  el.textContent = "";
  el.appendChild(document.createTextNode(base + (commentCount > 0 ? "　·　" + commentCount + " 条评论" : "")));
  const showOwner = blogIsOwner() && !post.isSummary && !post.podcastEpisodeId;
  if (!showOwner) return;
  el.appendChild(document.createTextNode("　·　"));
  if (blogIsPublic(post)) {
    const badge = document.createElement("span");
    badge.className = "blog-badge blog-badge-public";
    badge.textContent = "已公开";
    el.appendChild(badge);
    if (post.abbrlink) {
      el.appendChild(document.createTextNode(" "));
      const link = document.createElement("a");
      link.href = "https://blog.cnmas.top/" + encodeURIComponent(post.abbrlink) + "/";
      link.target = "_blank";
      link.rel = "noopener";
      link.textContent = "blog.cnmas.top/" + post.abbrlink + "/";
      el.appendChild(link);
    }
  } else {
    const badge = document.createElement("span");
    badge.className = "blog-badge blog-badge-private";
    badge.textContent = "未公开";
    el.appendChild(badge);
  }
}

async function blogRenderComments(token) {
  const rows = blogCommentsData.slice().sort((a, b) =>
    String(b.created || "").localeCompare(String(a.created || "")));
  els.blogCommentCount.textContent = "共 " + rows.length + " 条";
  els.blogCommentEmpty.classList.toggle("hidden", rows.length > 0);
  els.blogCommentList.innerHTML = "";
  rows.forEach((comment) => {
    const div = document.createElement("div"); div.className = "forum-post";
    div.dataset.commentId = comment.id;
    const meta = document.createElement("div"); meta.className = "forum-post-meta";
    meta.textContent = (comment.author || "匿名") + " · " + formatBeijingTime(comment.created) +
      (comment.modified ? "（已编辑）" : "");
    const body = document.createElement("div"); body.className = "blog-body forum-post-body";
    body.innerHTML = blogRenderMarkdown(comment.content || "");
    div.appendChild(meta); div.appendChild(body);
    if (blogOwnComment(comment)) {
      const actions = document.createElement("div"); actions.className = "forum-post-actions";
      const edit = document.createElement("button"); edit.type = "button"; edit.className = "btn btn-ghost btn-mini"; edit.textContent = "编辑"; edit.onclick = () => blogStartEditComment(comment.id);
      const del = document.createElement("button"); del.type = "button"; del.className = "btn btn-danger btn-mini"; del.textContent = "删除"; del.onclick = () => blogDeleteComment(comment.id);
      actions.appendChild(edit); actions.appendChild(del); div.appendChild(actions);
    }
    els.blogCommentList.appendChild(div);
  });
  if (token) await blogResolveImages(token, els.blogCommentList);
  if (blogCommentObserver) blogCommentObserver.disconnect();
  blogCommentObserver = new IntersectionObserver((entries) => {
    const ids = entries.filter((entry) => entry.isIntersecting).map((entry) => entry.target.dataset.commentId).filter(Boolean);
    if (!ids.length) return;
    blogSaveReceipt(token, ids).then(() => {
      blogUnreadComments = blogUnreadComments.filter((item) => !ids.includes(item.commentId));
      blogRenderCommentReminder();
    }).catch((e) => console.warn("mark comments read:", e));
  }, { threshold: 0.35 });
  els.blogCommentList.querySelectorAll("[data-comment-id]").forEach((el) => blogCommentObserver.observe(el));
}

function blogResetCommentEditor() {
  els.blogEditCommentId.value = ""; els.blogCommentInput.value = "";
  blogCommentOriginalContent = ""; blogCommentSaving = false;
  els.blogCommentLabel.textContent = "发表评论（Markdown）"; els.blogCommentSubmitBtn.textContent = "发表评论";
  els.blogCommentCancelBtn.classList.add("hidden"); forumAutoGrowEditor(els.blogCommentInput);
  updateBlogCommentSubmitState();
}
function blogStartEditComment(id) {
  const c = blogCommentsData.find((x) => x.id === id);
  if (!c || !blogOwnComment(c)) return;
  els.blogEditCommentId.value = id; els.blogCommentInput.value = c.content || "";
  blogCommentOriginalContent = c.content || ""; blogCommentSaving = false;
  els.blogCommentLabel.textContent = "编辑评论（Markdown）"; els.blogCommentSubmitBtn.textContent = "保存修改";
  els.blogCommentCancelBtn.classList.remove("hidden"); forumAutoGrowEditor(els.blogCommentInput);
  updateBlogCommentSubmitState(); els.blogCommentInput.focus();
}
function updateBlogCommentSubmitState() {
  const content = els.blogCommentInput.value.trim();
  const editId = els.blogEditCommentId.value;
  const unchanged = !!editId && content === blogCommentOriginalContent.trim();
  els.blogCommentSubmitBtn.disabled = blogCommentSaving || pendingVideoUploads.has(els.blogCommentInput) || !content || unchanged;
}
async function blogSaveComment() {
  await waitForPendingVideoUploads(els.blogCommentInput);
  const content = els.blogCommentInput.value.trim(), editId = els.blogEditCommentId.value;
  if (!content || !blogViewId) return;
  const actor = blogCurrentActor(), now = new Date().toISOString();
  const targetId = editId || uuid();
  blogCommentSaving = true; updateBlogCommentSubmitState();
  try {
    const token = await getToken(); await blogResolveFolder(token);
    await blogMutateComments(token, blogViewId, (comments) => {
      if (editId) return comments.map((c) => c.id === editId && blogOwnComment(c) ? Object.assign({}, c, { content, modified: now }) : c);
      comments.push({ id: targetId, authorId: actor.id, author: actor.name, content, created: now }); return comments;
    });
    let videoSubmitFailed = false;
    try {
      await bindAndDispatchVideoJobs(token, content, {
        kind: "blog-comment", path: blogCommentPath(blogViewId), articleId: blogViewId, id: targetId,
      });
    } catch (e) {
      videoSubmitFailed = true;
      console.warn("video job submit:", e);
    }
    blogResetCommentEditor(); await blogRenderComments(token);
    scrollToRenderedItem(`[data-comment-id="${CSS.escape(targetId)}"]`);
    await blogLoadUnreadComments(token);
    setStatus(videoSubmitFailed ? "内容已保存，但视频转码任务提交失败，请稍后重试保存。" : (editId ? "评论已更新。" : "评论已发表。"), videoSubmitFailed ? "warn" : "ok", videoSubmitFailed ? 6000 : 2000);
  } catch (e) {
    blogCommentSaving = false; updateBlogCommentSubmitState();
    setStatus("保存评论失败：" + (e.message || e), "error");
  }
}
async function blogDeleteComment(id) {
  const c = blogCommentsData.find((x) => x.id === id);
  if (!c || !blogOwnComment(c) || !blogConfirmDeleteComment()) return;
  try {
    const token = await getToken(); await blogMutateComments(token, blogViewId, (comments) => comments.filter((x) => x.id !== id || !blogOwnComment(x)));
    await blogRenderComments(token); setStatus("评论已删除。", "ok", 2000);
  } catch (e) { setStatus("删除评论失败：" + (e.message || e), "error"); }
}
function blogConfirmDeleteComment() {
  return confirm("确定删除这条评论吗？");
}

// Fetch the full-resolution image as a blob URL (cached per session).
async function blogFullImageUrl(token, path) {
  if (blogImgCache[path]) return blogImgCache[path];
  const res = await fetch(blogContentUrl(path), { headers: { Authorization: "Bearer " + token } });
  if (!res.ok) throw new Error(String(res.status));
  const url = URL.createObjectURL(await res.blob());
  blogImgCache[path] = url;
  return url;
}
// Resolve <img data-src="images/x"> to a Graph thumbnail (small download);
// clicking the image loads the full-resolution original on demand.
async function blogResolveImages(token, container) {
  const imgs = Array.from(container.querySelectorAll("img[data-src]"));
  for (const img of imgs) {
    const path = img.getAttribute("data-src");
    img.removeAttribute("data-src");
    img.style.cursor = "pointer";
    img.title = "点击查看原图";
    // Click opens a full-screen lightbox with the full-resolution original.
    // Use onclick property (not addEventListener) so iOS Safari fires the tap.
    img.onclick = () => blogOpenLightbox(token, path, img.src);
    try {
      const turl = `${blogDriveBase}:/${blogEncPath(path)}:/thumbnails/0/large`;
      const res = await fetch(turl, { headers: { Authorization: "Bearer " + token } });
      if (!res.ok) throw new Error(String(res.status));
      const j = await res.json();
      if (j && j.url) { img.src = j.url; continue; }
      throw new Error("no-thumb");
    } catch {
      // Fallback: some sources (CDN/system) have no thumbnail — load full blob.
      try {
        img.src = await blogFullImageUrl(token, path);
        img.style.cursor = "pointer";
        img.title = "点击查看原图";
      } catch {
        img.alt = "(图片无法加载: " + path + ")";
      }
    }
  }
  const media = Array.from(container.querySelectorAll("audio[data-src],video[data-src]"));
  await Promise.all(media.map((el) => blogResolveMedia(token, el)));
}

async function blogMediaDownloadUrl(token, path) {
  const res = await fetch(`${blogDriveBase}:/${blogEncPath(path)}`, {
    headers: { Authorization: "Bearer " + token },
  });
  if (!res.ok) throw new Error(String(res.status));
  const data = await res.json();
  return data["@microsoft.graph.downloadUrl"] || "";
}

async function blogResolveMedia(token, media) {
  const path = media.getAttribute("data-src");
  media.removeAttribute("data-src");
  media.preload = "metadata";
  media.dataset.mediaPath = path;
  try {
    const url = await blogMediaDownloadUrl(token, path);
    if (!url) throw new Error("missing downloadUrl");
    media.src = url;
    media.load();
    let refreshed = false;
    media.addEventListener("error", async () => {
      if (refreshed) return;
      refreshed = true;
      try { media.src = await blogMediaDownloadUrl(token, path); media.load(); }
      catch { setStatus((media.tagName === "AUDIO" ? "音频" : "视频") + "加载失败：" + path, "error", 3000); }
    });
  } catch {
    setStatus((media.tagName === "AUDIO" ? "音频" : "视频") + "加载失败：" + path, "error", 3000);
  }
}

// Full-screen lightbox: show thumbnail immediately, then swap in full-res.
async function blogOpenLightbox(token, path, previewSrc) {
  els.blogLightboxImg.src = previewSrc || "";
  els.blogLightbox.classList.remove("hidden");
  try {
    els.blogLightboxImg.src = await blogFullImageUrl(token, path);
  } catch { /* keep preview */ }
}
function blogCloseLightbox() {
  els.blogLightbox.classList.add("hidden");
  els.blogLightboxImg.src = "";
}

// ---- minimal Markdown renderer (ASCII-safe, private content) -------------
function blogEsc(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function blogInline(s) {
  s = s.replace(/@\[video-pending\]\(([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\)/g,
    '<span class="video-pending-card" role="status">视频正在后台转码，完成后刷新即可播放</span>');
  s = s.replace(/@\[video\]\(([^)]+)\)/g,
    (m, u) => '<video controls playsinline preload="metadata" data-src="' + u + '"></video>');
  s = s.replace(/@\[audio\]\(([^)]+)\)/g,
    (m, u) => '<audio controls preload="metadata" data-src="' + u + '"></audio>');
  s = s.replace(/!\[([^\]]*)\]\(([^)]+)\)/g,
    (m, a, u) => '<img alt="' + a + '" data-src="' + u + '" loading="lazy" />');
  s = s.replace(/\[([^\]]+)\]\(([^)]+)\)/g,
    (m, t, u) => '<a href="' + u + '" target="_blank" rel="noopener">' + t + '</a>');
  s = s.replace(/&lt;(https?:\/\/[^\s&]+)&gt;/g,
    (m, u) => '<a href="' + u + '" target="_blank" rel="noopener">' + u + '</a>');
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/\*([^*]+)\*/g, "<em>$1</em>");
  s = s.replace(/`([^`]+)`/g, "<code>$1</code>");
  s = s.replace(/&lt;u&gt;/g, "<u>").replace(/&lt;\/u&gt;/g, "</u>");
  return s;
}
function blogRenderMarkdownSegment(md) {
  const lines = blogEsc(md).split(/\r?\n/);
  const out = [];
  let i = 0;
  const isBlock = (l) => /^(#{1,6}\s|```|&gt;\s?|\s*[-*]\s+|\s*\d+\.\s+|\|)/.test(l);
  while (i < lines.length) {
    let line = lines[i];
    if (/^```/.test(line)) {
      const buf = []; i++;
      while (i < lines.length && !/^```/.test(lines[i])) { buf.push(lines[i]); i++; }
      i++; out.push("<pre><code>" + buf.join("\n") + "</code></pre>"); continue;
    }
    if (line.trim() === "") { i++; continue; }
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) { const n = h[1].length; out.push("<h" + n + ">" + blogInline(h[2]) + "</h" + n + ">"); i++; continue; }
    if (/^(---|\*\*\*|___)\s*$/.test(line)) { out.push("<hr />"); i++; continue; }
    if (/^&gt;\s?/.test(line)) {
      const buf = [];
      while (i < lines.length && /^&gt;\s?/.test(lines[i])) { buf.push(lines[i].replace(/^&gt;\s?/, "")); i++; }
      out.push("<blockquote>" + blogInline(buf.join(" ")) + "</blockquote>"); continue;
    }
    // table: header row with | then a separator row of ---
    if (line.indexOf("|") >= 0 && i + 1 < lines.length &&
        /^\s*\|?[\s:|-]*-[\s:|-]*\|?\s*$/.test(lines[i + 1]) && lines[i + 1].indexOf("-") >= 0) {
      const rows = [];
      const cells = (l) => l.replace(/^\s*\|/, "").replace(/\|\s*$/, "").split("|").map((c) => c.trim());
      const header = cells(line); i += 2;
      while (i < lines.length && lines[i].indexOf("|") >= 0 && lines[i].trim() !== "") { rows.push(cells(lines[i])); i++; }
      let t = "<table><thead><tr>" + header.map((c) => "<th>" + blogInline(c) + "</th>").join("") + "</tr></thead><tbody>";
      rows.forEach((r) => { t += "<tr>" + r.map((c) => "<td>" + blogInline(c) + "</td>").join("") + "</tr>"; });
      t += "</tbody></table>"; out.push(t); continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      const buf = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) { buf.push(lines[i].replace(/^\s*[-*]\s+/, "")); i++; }
      out.push("<ul>" + buf.map((x) => "<li>" + blogInline(x) + "</li>").join("") + "</ul>"); continue;
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      const buf = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) { buf.push(lines[i].replace(/^\s*\d+\.\s+/, "")); i++; }
      out.push("<ol>" + buf.map((x) => "<li>" + blogInline(x) + "</li>").join("") + "</ol>"); continue;
    }
    // paragraph
    const buf = [line]; i++;
    while (i < lines.length && lines[i].trim() !== "" && !isBlock(lines[i])) { buf.push(lines[i]); i++; }
    out.push("<p>" + blogInline(buf.join("<br>")) + "</p>");
  }
  return out.join("\n");
}

// Annual reports use :::fold Title ... ::: blocks. Parse this controlled
// syntax before the normal Markdown renderer so raw HTML remains escaped while
// tables, lists and images inside a fold still render normally.
function blogRenderMarkdown(md) {
  const lines = String(md || "").split(/\r?\n/);
  const out = [];
  let plain = [];
  const flushPlain = () => {
    if (!plain.length) return;
    out.push(blogRenderMarkdownSegment(plain.join("\n")));
    plain = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(/^:::fold\s+(.+?)\s*$/);
    if (!match) { plain.push(lines[i]); continue; }
    const body = [];
    let end = i + 1;
    while (end < lines.length && !/^:::\s*$/.test(lines[end])) { body.push(lines[end]); end++; }
    if (end >= lines.length) { plain.push(lines[i], ...body); break; }
    flushPlain();
    const title = blogInline(blogEsc(match[1].trim()));
    out.push('<details class="blog-fold"><summary>' + title + '</summary><div class="blog-fold-body">' +
      blogRenderMarkdown(body.join("\n")) + '</div></details>');
    i = end;
  }
  flushPlain();
  return out.filter(Boolean).join("\n");
}

// ---- tabs ----------------------------------------------------------------
function blogSwitchTab(tab) {
  els.blogTabListBtn.classList.toggle("active", tab === "list");
  els.blogTabViewBtn.classList.toggle("active", tab === "view");
  els.blogTabEditBtn.classList.toggle("active", tab === "edit");
  els.blogTabForumBtn.classList.toggle("active", tab === "forum");
  els.blogTabList.classList.toggle("hidden", tab !== "list");
  els.blogTabView.classList.toggle("hidden", tab !== "view");
  els.blogTabEdit.classList.toggle("hidden", tab !== "edit");
  els.blogTabForum.classList.toggle("hidden", tab !== "forum");
  els.blogTabViewBtn.classList.toggle("hidden", !blogViewId || tab === "forum");
  if (tab !== "view" && tab !== "list") els.blogFloatingActions.classList.add("hidden");
  requestAnimationFrame(blogUpdateTopButton);
}

function blogUpdateTopButton() {
  if (mode !== "blog" || els.blogApp.classList.contains("hidden")) {
    els.blogFloatingActions.classList.add("hidden");
    els.blogCommentBtn.classList.add("hidden");
    els.blogTopBtn.classList.add("hidden");
    return;
  }
  const reading = !els.blogTabView.classList.contains("hidden");
  const listing = !els.blogTabList.classList.contains("hidden");
  const forumViewing = !els.blogTabForum.classList.contains("hidden") &&
    !els.forumTopicView.classList.contains("hidden");
  if (!reading && !listing && !forumViewing) { els.blogFloatingActions.classList.add("hidden"); return; }
  const anchor = forumViewing ? els.forumViewTitle : reading ? els.blogViewTitle : els.blogList;
  const anchorTop = anchor.getBoundingClientRect().top + window.scrollY;
  const scrolled = window.scrollY >= anchorTop + 500;
  if (forumViewing) {
    const replyRect = els.forumReplyBox.getBoundingClientRect();
    const replyVisible = replyRect.top < window.innerHeight && replyRect.bottom > 0;
    els.blogFloatingActions.classList.remove("hidden");
    els.blogCommentBtn.textContent = "去回复";
    els.blogCommentBtn.classList.toggle("hidden", replyVisible);
    els.blogTopBtn.classList.toggle("hidden", !scrolled);
    return;
  }
  els.blogFloatingActions.classList.toggle("hidden", !scrolled);
  els.blogCommentBtn.textContent = "去评论";
  els.blogCommentBtn.classList.toggle("hidden", !reading);
  els.blogTopBtn.classList.remove("hidden");
}

function blogScrollToTitle() {
  const reading = !els.blogTabView.classList.contains("hidden");
  const forumViewing = !els.blogTabForum.classList.contains("hidden") &&
    !els.forumTopicView.classList.contains("hidden");
  const anchor = forumViewing ? els.forumViewTitle : reading ? els.blogViewTitle : els.blogList;
  const tabs = document.querySelector("#blogApp > .tabs");
  const offset = (tabs ? tabs.offsetHeight : 0) + 8;
  const top = anchor.getBoundingClientRect().top + window.scrollY - offset;
  window.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
}

// ---- edit / new ----------------------------------------------------------
function blogResetForm() {
  els.blogEditId.value = "";
  els.blogTitleInput.value = "";
  els.blogDateInput.value = todayStr();
  blogSelectedTags = new Set(); blogRenderTagOptions();
  els.blogBodyInput.value = "";
  els.blogImageInput.value = "";
  els.blogAudioInput.value = "";
  els.blogVideoInput.value = "";
  els.blogImageHint.textContent = "选择图片后会上传，并在正文光标处插入引用。";
  els.blogAudioHint.textContent = "支持 iPhone 语音备忘录导出的 M4A，以及 MP3、WAV、AAC；单文件不超过 50MB。";
  els.blogVideoHint.textContent = "支持 MP4 / MOV，单文件不超过 350MB；保存后会在后台压缩为 MP4。";
  els.blogImgPicker.classList.add("hidden");
  els.blogEditFormTitle.textContent = "写博文";
  els.blogPublishInput.checked = false;
  els.blogPublishInput.disabled = false;
  els.blogPublishField.classList.toggle("hidden", !blogIsOwner());
}
function blogNew() { blogCapturePosition(blogActiveSection()); clearDeepLink(); blogResetForm(); blogSwitchTab("edit"); window.scrollTo({ top: 0, behavior: "auto" }); }
async function blogEditThis() {
  const post = blogPosts.find((p) => p.id === blogViewId);
  if (!post) return;
  blogResetForm();
  els.blogEditFormTitle.textContent = "编辑文章";
  els.blogEditId.value = post.id;
  els.blogTitleInput.value = post.title || "";
  els.blogDateInput.value = post.date || todayStr();
  blogSelectedTags = new Set(blogNormalizeTags(post.tags)); blogRenderTagOptions();
  els.blogPublishInput.checked = blogIsPublic(post);
  els.blogPublishField.classList.toggle("hidden", !blogIsOwner());
  els.blogPublishInput.disabled = !blogIsOwner();
  blogCapturePosition("view"); blogSwitchTab("edit"); window.scrollTo({ top: 0, behavior: "auto" });
  els.blogBodyInput.value = "载入中…";
  try {
    const token = await getToken();
    await blogResolveFolder(token);
    els.blogBodyInput.value = (await blogReadText(token, "posts/" + post.id + ".md")) || "";
  } catch (e) {
    els.blogBodyInput.value = "";
    setStatus("载入正文失败：" + (e.message || e), "error");
  }
}

// derive next id for a date (YYYY-MM-DD-NN), unique across index
function blogNextId(date) {
  const d = date || todayStr();
  let n = 0;
  blogPosts.forEach((p) => {
    const m = (p.id || "").match(new RegExp("^" + d + "-(\\d+)$"));
    if (m) n = Math.max(n, parseInt(m[1], 10));
  });
  let id;
  do { n++; id = d + "-" + String(n).padStart(2, "0"); }
  while (blogPosts.some((p) => p.id === id));
  return id;
}

function blogMakeExcerpt(md) {
  const s = blogStripVideoPendingMarkers(md).replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[#>*`_|\-]+/g, " ").replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ").trim();
  return s.slice(0, 120);
}

async function blogSave() {
  await waitForPendingVideoUploads(els.blogBodyInput);
  const title = els.blogTitleInput.value.trim();
  const date = els.blogDateInput.value || todayStr();
  const body = els.blogBodyInput.value;
  if (!title) { setStatus("请填写标题。", "warn"); els.blogTitleInput.focus(); return; }
  const editingId = els.blogEditId.value;
  const existing = editingId ? blogPosts.find((p) => p.id === editingId) : null;
  if (existing && blogIsPublic(existing) && !blogIsOwner()) {
    setStatus("这篇文章已公开，只有博主可以编辑。", "warn", 5000);
    return;
  }
  const wantPublish = blogIsOwner() && els.blogPublishInput.checked;
  if (blogIsOwner() && !(existing && blogIsPublic(existing)) && wantPublish) {
    if (!confirm("确定公开《" + title + "》到 blog.cnmas.top 吗？\n文章正文和图片将同步到公开博客，任何人都可以看到。")) {
      els.blogPublishInput.checked = false;
      return;
    }
  }
  if (existing && blogIsPublic(existing) && !wantPublish && blogIsOwner()) {
    if (!confirm("取消勾选将从 blog.cnmas.top 撤回《" + (existing.title || title) + "》。\n公开页面将被删除，私人博客内容不受影响。是否继续？")) {
      els.blogPublishInput.checked = true;
      return;
    }
  }
  els.blogSaveBtn.disabled = true;
  try {
    setStatus("正在保存文章…");
    const token = await getToken();
    await blogResolveFolder(token);
    let id = editingId;
    const isNew = !id;
    if (isNew) id = blogNextId(date);
    await blogWriteText(token, "posts/" + id + ".md", body);
    const imgCount = (body.match(/!\[[^\]]*\]\([^)]*\)/g) || []).length;
    const oldEntry = blogPosts.find((p) => p.id === id);
    const wasPublic = !!(oldEntry && oldEntry.publish === true);
    const nowPublish = blogIsOwner() ? wantPublish : wasPublic;
    const entry = {
      ...(oldEntry || {}),
      id, title, date, tags: [...blogSelectedTags],
      created: (oldEntry && oldEntry.created) || new Date().toISOString(),
      modified: new Date().toISOString(),
      excerpt: blogMakeExcerpt(body),
      searchText: blogMakeExcerpt(body).slice(0, 2000),
      images: imgCount,
      publish: nowPublish,
    };
    if (nowPublish) {
      if (!entry.abbrlink) entry.abbrlink = (oldEntry && oldEntry.abbrlink) || blogGenerateAbbrlink();
      if (!entry.publishedAt || !wasPublic) entry.publishedAt = new Date().toISOString();
    } else if (oldEntry && oldEntry.publishedAt) {
      entry.publishedAt = "";
    }
    const idx = blogPosts.findIndex((p) => p.id === id);
    if (idx >= 0) blogPosts[idx] = entry; else blogPosts.push(entry);
    blogPosts.sort(blogCmp);
    blogRenderTagOptions();
    await blogWriteIndex(token);
    let publishSyncFailed = false;
    const publishChanged = nowPublish !== wasPublic;
    // Owner: publish/unpublish or refresh the public copy when a published post changes.
    if (blogIsOwner() && (publishChanged || nowPublish)) {
      try {
        await blogPublishCall(entry, nowPublish);
      } catch (e) {
        publishSyncFailed = true;
        console.warn("blog publish sync:", e);
      }
      if (publishSyncFailed && publishChanged) {
        entry.publish = wasPublic;
        entry.publishedAt = oldEntry && oldEntry.publishedAt || "";
        if (!wasPublic) entry.abbrlink = oldEntry && oldEntry.abbrlink;
        try { await blogWriteIndex(await getToken()); } catch {}
      }
    }
    let videoSubmitFailed = false;
    try {
      await bindAndDispatchVideoJobs(token, body, { kind: "blog-post", path: "posts/" + id + ".md", id });
    } catch (e) {
      videoSubmitFailed = true;
      console.warn("video job submit:", e);
    }
    if (publishSyncFailed) {
      setStatus(publishChanged ? "保存已取消公开同步：无法提交到 blog.cnmas.top。" : "已保存，但公开博客同步提交失败。", "warn", 6000);
    } else if (videoSubmitFailed) {
      setStatus("内容已保存，但视频转码任务提交失败，请稍后重试保存。", "warn", 6000);
    } else if (blogIsOwner() && nowPublish) {
      setStatus("已保存，并已提交同步到 blog.cnmas.top。", "ok", 4500);
    } else {
      setStatus("已保存。", "ok", 2500);
    }
    blogViewId = id;
    blogRenderList();
    blogOpen(id);
  } catch (e) {
    setStatus("保存失败：" + (e.message || e), "error");
  } finally {
    els.blogSaveBtn.disabled = false;
  }
}

async function blogDeleteThis() {
  const post = blogPosts.find((p) => p.id === blogViewId);
  if (!post) return;
  if (blogIsPublic(post) && !blogIsOwner()) {
    setStatus("这篇文章已公开，只有博主可以删除。", "warn", 5000);
    return;
  }
  const wasPublic = blogIsPublic(post);
  const confirmMsg = wasPublic
    ? "《" + (post.title || "") + "》已公开到 blog.cnmas.top。\n确定删除吗？删除后私人博客和公开页面都会移除。"
    : "确定删除这篇文章吗？\n「" + (post.title || "") + "」";
  if (!confirm(confirmMsg)) return;
  try {
    setStatus("正在删除…");
    const token = await getToken();
    await blogResolveFolder(token);
    blogPosts = blogPosts.filter((p) => p.id !== post.id);
    await blogWriteIndex(token);
    // The index no longer contains the post: notify the Worker right away so
    // the public page starts going offline while local files are deleted.
    let publishSyncFailed = false;
    const publishPromise = (wasPublic && blogIsOwner())
      ? blogPublishCall(post, false).catch((e) => { publishSyncFailed = true; console.warn("blog unpublish:", e); })
      : Promise.resolve();
    const fileResults = await Promise.allSettled([
      blogDeleteFile(token, "posts/" + post.id + ".md"),
      blogDeleteFile(token, blogCommentPath(post.id)),
    ]);
    const fileFailed = fileResults.find((r) => r.status === "rejected");
    if (fileFailed) console.warn("blog delete files:", fileFailed.reason);
    await publishPromise;
    blogViewId = null;
    blogRenderList();
    clearDeepLink();
    blogSwitchTab("list");
    if (publishSyncFailed) setStatus("已删除，但公开博客撤回提交失败，请稍后在公开站手动处理。", "warn", 6000);
    else if (fileFailed) setStatus("已从列表移除并已通知公开站，但部分文件删除失败。", "warn", 6000);
    else if (wasPublic) setStatus("已删除，并已通知公开站撤回（约 1–2 分钟后生效）。", "ok", 4500);
    else setStatus("已删除。", "ok", 2500);
  } catch (e) {
    setStatus("删除失败：" + (e.message || e), "error");
  }
}

// ---- image upload (insert reference at cursor) ---------------------------
function blogSlugExt(name) {
  const m = (name || "").match(/\.([a-zA-Z0-9]+)$/);
  return m ? m[1].toLowerCase() : "png";
}
async function blogOnPickImages(files) {
  if (!files || !files.length) return;
  els.blogImageInput.disabled = true;
  try {
    const token = await getToken();
    await blogResolveFolder(token);
    const refs = [];
    for (const f of files) {
      const ext = blogSlugExt(f.name);
      const name = "img" + Date.now() + Math.floor(Math.random() * 1000) + "." + ext;
      els.blogImageHint.textContent = "正在上传 " + name + " …";
      const buf = await f.arrayBuffer();
      const res = await fetch(blogContentUrl("images/" + name), {
        method: "PUT",
        headers: { Authorization: "Bearer " + token, "Content-Type": f.type || "application/octet-stream" },
        body: buf,
      });
      if (!res.ok) throw new Error("上传失败(" + name + ")：" + res.status);
      refs.push("![](images/" + name + ")");
    }
    blogInsertAtCursor(els.blogBodyInput, "\n\n" + refs.join("\n\n") + "\n\n");
    els.blogImageHint.textContent = "已插入 " + refs.length + " 张图片引用。";
    els.blogImageInput.value = "";
  } catch (e) {
    els.blogImageHint.textContent = "";
    setStatus("图片上传失败：" + (e.message || e), "error");
  } finally {
    els.blogImageInput.disabled = false;
  }
}

async function forumUploadImages(files, target, input, hint) {
  if (!files || !files.length) return;
  input.disabled = true;
  try {
    const token = await getToken();
    await blogResolveFolder(token);
    const refs = [];
    for (const f of files) {
      const name = "img" + Date.now() + Math.floor(Math.random() * 1000) + "." + blogSlugExt(f.name);
      hint.textContent = "正在上传 " + name + " …";
      const res = await fetch(blogContentUrl("images/" + name), {
        method: "PUT", headers: { Authorization: "Bearer " + token, "Content-Type": f.type || "application/octet-stream" },
        body: await f.arrayBuffer(),
      });
      if (!res.ok) throw new Error("上传失败(" + name + ")：" + res.status);
      refs.push("![](images/" + name + ")");
    }
    blogInsertAtCursor(target, "\n\n" + refs.join("\n\n") + "\n\n");
    forumAutoGrowEditor(target);
    hint.textContent = "已插入 " + refs.length + " 张图片。";
    input.value = "";
  } catch (e) {
    setStatus("图片上传失败：" + (e.message || e), "error");
  } finally { input.disabled = false; }
}

const AUDIO_EXT = /\.(m4a|mp3|wav|aac)$/i;
const AUDIO_MAX_BYTES = 50 * 1024 * 1024;
let audioFolderReady = false;
async function ensureAudioFolder(token) {
  if (audioFolderReady) return;
  const check = await fetch(`${blogDriveBase}:/audio`, { headers: { Authorization: "Bearer " + token } });
  if (check.ok) { audioFolderReady = true; return; }
  if (check.status !== 404) throw new Error("检查 audio 文件夹失败：" + check.status);
  const create = await fetch(`${blogDriveBase}/children`, {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "audio", folder: {}, "@microsoft.graph.conflictBehavior": "fail" }),
  });
  if (!create.ok && create.status !== 409) throw new Error("创建 audio 文件夹失败：" + create.status);
  audioFolderReady = true;
}
async function uploadAudioFiles(files, target, input, hint) {
  if (!files || !files.length) return;
  input.disabled = true;
  try {
    const token = await getToken(); await blogResolveFolder(token); await ensureAudioFolder(token);
    const refs = [];
    for (const f of files) {
      if (f.size > AUDIO_MAX_BYTES) throw new Error(f.name + " 超过 50MB");
      const ext = blogSlugExt(f.name);
      if (!AUDIO_EXT.test("." + ext)) throw new Error("不支持的音频格式：" + f.name);
      const name = "audio" + Date.now() + Math.floor(Math.random() * 1000) + "." + ext;
      hint.textContent = "正在上传 " + name + " …";
      const res = await fetch(blogContentUrl("audio/" + name), {
        method: "PUT", headers: { Authorization: "Bearer " + token, "Content-Type": f.type || "application/octet-stream" },
        body: await f.arrayBuffer(),
      });
      if (!res.ok) throw new Error("上传失败(" + name + ")：" + res.status);
      refs.push("@[audio](audio/" + name + ")");
    }
    blogInsertAtCursor(target, "\n\n" + refs.join("\n\n") + "\n\n");
    if (target !== els.blogBodyInput) forumAutoGrowEditor(target);
    hint.textContent = "已插入 " + refs.length + " 段音频。"; input.value = "";
  } catch (e) { setStatus("音频上传失败：" + (e.message || e), "error"); }
  finally { input.disabled = false; }
}

async function openAudioPicker(target) {
  els.audioPicker.classList.remove("hidden");
  els.audioPickerCount.textContent = "正在载入…";
  els.audioPickerList.innerHTML = "";
  try {
    const token = await getToken(); await blogResolveFolder(token);
    const res = await fetch(`${blogDriveBase}:/audio:/children?$select=name,file,size,lastModifiedDateTime&$top=200`, { headers: { Authorization: "Bearer " + token } });
    if (res.status === 404) { els.audioPickerCount.textContent = "audio/ 文件夹暂无音频。"; return; }
    if (!res.ok) throw new Error(String(res.status));
    const items = (await res.json()).value || [];
    const audios = items.filter((it) => it.file && AUDIO_EXT.test(it.name || ""))
      .sort((a, b) => new Date(b.lastModifiedDateTime || 0) - new Date(a.lastModifiedDateTime || 0));
    els.audioPickerCount.textContent = "共 " + audios.length + " 段音频（点击插入）";
    audios.forEach((it) => {
      const btn = document.createElement("button"); btn.type = "button"; btn.className = "audio-picker-item";
      btn.textContent = it.name + (it.size ? "（" + (it.size / 1024 / 1024).toFixed(1) + "MB）" : "");
      btn.onclick = () => { blogInsertAtCursor(target, "\n\n@[audio](audio/" + it.name + ")\n\n"); if (target !== els.blogBodyInput) forumAutoGrowEditor(target); };
      els.audioPickerList.appendChild(btn);
    });
  } catch (e) { setStatus("载入已有音频失败：" + (e.message || e), "error"); }
}

const VIDEO_EXT = /\.(mp4|mov)$/i;
const VIDEO_PICKER_EXT = /\.mp4$/i;
const VIDEO_MAX_BYTES = 350 * 1024 * 1024;
const VIDEO_UPLOAD_CHUNK_BYTES = 5 * 1024 * 1024;
const VIDEO_UPLOAD_MAX_RETRIES = 4;
const VIDEO_PENDING_RE = /@\[video-pending\]\(([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\)/g;
const pendingVideoUploads = new WeakMap();
let videoFolderReady = false;
let videoJobFoldersReady = false;
async function ensureVideoFolder(token) {
  if (videoFolderReady) return;
  const check = await fetch(`${blogDriveBase}:/video`, { headers: { Authorization: "Bearer " + token } });
  if (check.ok) { videoFolderReady = true; return; }
  if (check.status !== 404) throw new Error("检查 video 文件夹失败：" + check.status);
  const create = await fetch(`${blogDriveBase}/children`, { method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, body: JSON.stringify({ name: "video", folder: {}, "@microsoft.graph.conflictBehavior": "fail" }) });
  if (!create.ok && create.status !== 409) throw new Error("创建 video 文件夹失败：" + create.status);
  videoFolderReady = true;
}
async function ensureVideoJobFolders(token) {
  if (videoJobFoldersReady) return;
  await ensureVideoFolder(token);
  for (const spec of [
    { path: "video/source", parent: "video", name: "source" },
    { path: "video-jobs", parent: "", name: "video-jobs" },
  ]) {
    const check = await fetch(`${blogDriveBase}:/${blogEncPath(spec.path)}`, { headers: { Authorization: "Bearer " + token } });
    if (check.ok) continue;
    if (check.status !== 404) throw new Error("检查 " + spec.path + " 文件夹失败：" + check.status);
    const parent = spec.parent ? `${blogDriveBase}:/${blogEncPath(spec.parent)}:` : blogDriveBase;
    const create = await fetch(parent + "/children", {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ name: spec.name, folder: {}, "@microsoft.graph.conflictBehavior": "fail" }),
    });
    if (!create.ok && create.status !== 409) throw new Error("创建 " + spec.path + " 文件夹失败：" + create.status);
  }
  videoJobFoldersReady = true;
}
function blogVideoPendingIds(markdown) {
  return [...new Set(Array.from(String(markdown || "").matchAll(VIDEO_PENDING_RE), (match) => match[1]))];
}
function blogStripVideoPendingMarkers(markdown) {
  return String(markdown || "").replace(VIDEO_PENDING_RE, " ");
}
function blogVideoNextOffset(ranges, fallback) {
  const match = String(Array.isArray(ranges) && ranges[0] || "").match(/^(\d+)-/);
  return match ? Number(match[1]) : fallback;
}
function videoUploadRetryDelay(response, attempt) {
  const value = response && response.headers && response.headers.get("Retry-After");
  if (value) {
    const seconds = Number(value);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
    const date = Date.parse(value);
    if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  }
  return Math.min(8000, 500 * Math.pow(2, attempt));
}
function videoUploadRetryableStatus(status) {
  return status === 429 || status >= 500 && status <= 599;
}
function videoSaveButtonForTarget(target) {
  if (target === els.blogBodyInput) return els.blogSaveBtn;
  if (target === els.blogCommentInput) return els.blogCommentSubmitBtn;
  if (target === els.forumBodyInput) return els.forumSaveBtn;
  if (target === els.forumReplyInput) return els.forumReplyBtn;
  return null;
}
function registerPendingVideoUpload(target, operation) {
  let state = pendingVideoUploads.get(target);
  if (!state) {
    const button = videoSaveButtonForTarget(target);
    state = { count: 0, promise: Promise.resolve(), wasReadOnly: !!target.readOnly, wasButtonDisabled: !!(button && button.disabled) };
    pendingVideoUploads.set(target, state);
  }
  state.count++;
  target.readOnly = true;
  const button = videoSaveButtonForTarget(target);
  if (button) button.disabled = true;
  const promise = Promise.resolve().then(operation);
  state.promise = Promise.allSettled([state.promise, promise]).then(() => undefined);
  const finalize = () => {
    state.count--;
    if (state.count > 0) return;
    target.readOnly = state.wasReadOnly;
    pendingVideoUploads.delete(target);
    if (target === els.blogCommentInput) updateBlogCommentSubmitState();
    else if (button) button.disabled = state.wasButtonDisabled;
  };
  promise.then(finalize, finalize);
  return promise;
}
async function waitForPendingVideoUploads(target) {
  let state = pendingVideoUploads.get(target);
  while (state && state.count > 0) {
    await state.promise;
    state = pendingVideoUploads.get(target);
  }
}
function videoTargetsEqual(left, right) {
  if (left === right) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object" || Array.isArray(left) !== Array.isArray(right)) return false;
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  return leftKeys.length === rightKeys.length &&
    leftKeys.every((key, index) => key === rightKeys[index] && videoTargetsEqual(left[key], right[key]));
}
function videoSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
async function graphUploadSessionOffset(uploadUrl, fallback) {
  const response = await fetch(uploadUrl, { method: "GET" });
  if (!response.ok) throw new Error("查询视频上传会话失败：" + response.status);
  const state = await response.json();
  return blogVideoNextOffset(state.nextExpectedRanges, fallback);
}
async function graphUploadSessionFile(token, path, file, onProgress) {
  const create = await fetch(`${blogDriveBase}:/${blogEncPath(path)}:/createUploadSession`, {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ item: { "@microsoft.graph.conflictBehavior": "replace", name: path.split("/").pop() } }),
  });
  if (!create.ok) throw new Error("创建视频上传会话失败：" + create.status + " " + (await create.text()));
  const session = await create.json();
  if (!session.uploadUrl) throw new Error("视频上传会话缺少 uploadUrl");
  let offset = 0;
  while (offset < file.size) {
    const end = Math.min(offset + VIDEO_UPLOAD_CHUNK_BYTES, file.size);
    let res;
    let resumeOffset = null;
    for (let attempt = 0; attempt <= VIDEO_UPLOAD_MAX_RETRIES; attempt++) {
      try {
        res = await fetch(session.uploadUrl, {
          method: "PUT",
          headers: {
            "Content-Length": String(end - offset),
            "Content-Range": "bytes " + offset + "-" + (end - 1) + "/" + file.size,
          },
          body: file.slice(offset, end),
        });
        if (!videoUploadRetryableStatus(res.status)) break;
      } catch (error) {
        if (attempt === VIDEO_UPLOAD_MAX_RETRIES) throw error;
        res = null;
      }
      if (attempt === VIDEO_UPLOAD_MAX_RETRIES) break;
      await videoSleep(videoUploadRetryDelay(res, attempt));
      try {
        resumeOffset = await graphUploadSessionOffset(session.uploadUrl, offset);
      } catch (error) {
        if (attempt === VIDEO_UPLOAD_MAX_RETRIES - 1) throw error;
        continue;
      }
      if (!Number.isSafeInteger(resumeOffset) || resumeOffset < 0 || resumeOffset > file.size) throw new Error("视频上传会话返回了无效的续传位置");
      if (resumeOffset !== offset) break;
    }
    if (resumeOffset !== null && resumeOffset !== offset) {
      offset = resumeOffset;
      if (offset >= file.size) return null;
      if (onProgress) onProgress(offset, file.size);
      continue;
    }
    if (!res) throw new Error("视频分块上传网络错误");
    if (res.status === 200 || res.status === 201) {
      if (onProgress) onProgress(file.size, file.size);
      return await res.json();
    }
    if (res.status !== 202) throw new Error("视频分块上传失败：" + res.status + " " + (await res.text()));
    const state = await res.json();
    const next = blogVideoNextOffset(state.nextExpectedRanges, end);
    if (!Number.isSafeInteger(next) || next < 0 || next > file.size || next === offset) throw new Error("视频上传会话返回了无效的续传位置");
    offset = next;
    if (onProgress) onProgress(offset, file.size);
  }
  throw new Error("视频上传未返回完成状态");
}
async function createVideoManifest(token, jobId, file, uploadedItem, ext) {
  const now = new Date().toISOString();
  if (!uploadedItem || !uploadedItem.id || !uploadedItem.eTag || Number(uploadedItem.size) !== file.size) {
    throw new Error("视频上传结果缺少文件身份信息");
  }
  const manifest = {
    version: 1, jobId, status: "uploaded",
    source: {
      path: "video/source/" + jobId + "." + ext,
      size: file.size,
      originalName: file.name,
      contentType: file.type || (ext === "mov" ? "video/quicktime" : "video/mp4"),
      id: uploadedItem.id,
      eTag: uploadedItem.eTag,
      cTag: uploadedItem.cTag || null,
    },
    output: { path: "video/" + jobId + ".mp4" },
    createdAt: now, actor: blogCurrentActor(),
  };
  const res = await fetch(blogContentUrl("video-jobs/" + jobId + ".json"), {
    method: "PUT",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "If-None-Match": "*" },
    body: JSON.stringify(manifest),
  });
  if (!res.ok) throw new Error("创建视频转码任务失败：" + res.status + " " + (await res.text()));
}
async function bindVideoManifest(token, jobId, target) {
  const marker = "@[video-pending](" + jobId + ")";
  for (let attempt = 0; attempt < 4; attempt++) {
    const get = await fetch(blogContentUrl("video-jobs/" + jobId + ".json"), {
      cache: "no-store", headers: { Authorization: "Bearer " + token, "Cache-Control": "no-cache" },
    });
    if (!get.ok) throw new Error("读取视频任务失败(" + jobId + ")：" + get.status);
    const manifest = await get.json();
    if (manifest.status === "bound") {
      if (!videoTargetsEqual(manifest.target, target)) throw new Error("视频任务已绑定到其他内容：" + jobId);
      return true;
    }
    if (manifest.status !== "uploaded") return false;
    const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
    const etag = get.headers.get("ETag");
    if (!etag) throw new Error("视频任务缺少 ETag：" + jobId);
    headers["If-Match"] = etag;
    const put = await fetch(blogContentUrl("video-jobs/" + jobId + ".json"), {
      method: "PUT", headers, keepalive: true,
      body: JSON.stringify(Object.assign({}, manifest, {
        status: "bound", target, marker,
        finalRef: "@[video](video/" + jobId + ".mp4)",
        boundAt: new Date().toISOString(), actor: blogCurrentActor(),
      })),
    });
    if (put.ok) return true;
    if (put.status === 409 || put.status === 412) continue;
    throw new Error("绑定视频任务失败(" + jobId + ")：" + put.status + " " + (await put.text()));
  }
  throw new Error("绑定视频任务冲突，重试多次仍失败：" + jobId);
}
async function bindAndDispatchVideoJobs(token, markdown, target) {
  const jobIds = blogVideoPendingIds(markdown);
  for (const jobId of jobIds) {
    const bound = await bindVideoManifest(token, jobId, target);
    if (!bound) continue;
    const res = await fetch(CHAT_API_URL + "/video-transcode", {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      keepalive: true,
      body: JSON.stringify({ schema: 1, job_id: jobId }),
    });
    if (!res.ok) throw new Error("提交视频转码任务失败(" + jobId + ")：" + res.status + " " + (await res.text()));
  }
}
function uploadVideoFiles(files, target, input, hint) {
  if (!files || !files.length) return Promise.resolve();
  const selection = { start: target.selectionStart || 0, end: target.selectionEnd || 0 };
  return registerPendingVideoUpload(target, async () => {
    input.disabled = true;
    let inserted = 0;
    try {
      const token = await getToken(); await blogResolveFolder(token); await ensureVideoJobFolders(token);
      for (const f of files) {
        if (f.size > VIDEO_MAX_BYTES) throw new Error(f.name + " 超过 350MB");
        const ext = blogSlugExt(f.name); if (!VIDEO_EXT.test("." + ext)) throw new Error("不支持的视频格式：" + f.name);
        const jobId = uuid().toLowerCase();
        const path = "video/source/" + jobId + "." + ext;
        hint.textContent = "正在上传：0%";
        const uploadedItem = await graphUploadSessionFile(token, path, f, (sent, total) => {
          hint.textContent = "正在上传：" + Math.floor(sent * 100 / total) + "%";
        });
        await createVideoManifest(token, jobId, f, uploadedItem, ext);
        const ref = "@[video-pending](" + jobId + ")";
        const text = "\n\n" + ref + "\n\n";
        blogInsertAtSelection(target, text, selection);
        selection.start += text.length;
        selection.end = selection.start;
        inserted++;
        if (target !== els.blogBodyInput) forumAutoGrowEditor(target);
      }
      hint.textContent = "已上传并插入 " + inserted + " 段视频；保存后会在后台压缩为 MP4。"; input.value = "";
    } catch (e) {
      if (inserted) hint.textContent = "已插入 " + inserted + " 段视频，后续文件上传失败。";
      setStatus("视频上传失败：" + (e.message || e), "error");
    } finally { input.disabled = false; }
  });
}
async function openVideoPicker(target) {
  els.videoPicker.classList.remove("hidden"); els.videoPickerCount.textContent = "正在载入…"; els.videoPickerList.innerHTML = "";
  try {
    const token = await getToken(); await blogResolveFolder(token);
    const res = await fetch(`${blogDriveBase}:/video:/children?$select=name,file,size,lastModifiedDateTime&$top=200`, { headers: { Authorization: "Bearer " + token } });
    if (res.status === 404) { els.videoPickerCount.textContent = "video/ 文件夹暂无视频。"; return; }
    if (!res.ok) throw new Error(String(res.status));
    const items = ((await res.json()).value || []).filter((it) => it.file && VIDEO_PICKER_EXT.test(it.name || ""));
    els.videoPickerCount.textContent = "共 " + items.length + " 段视频（点击插入）";
    items.forEach((it) => { const btn = document.createElement("button"); btn.type = "button"; btn.className = "audio-picker-item"; btn.textContent = it.name + (it.size ? "（" + (it.size/1024/1024).toFixed(1) + "MB）" : ""); btn.onclick = () => { blogInsertAtCursor(target, "\n\n@[video](video/" + it.name + ")\n\n"); if (target !== els.blogBodyInput) forumAutoGrowEditor(target); }; els.videoPickerList.appendChild(btn); });
  } catch (e) { setStatus("载入已有视频失败：" + (e.message || e), "error"); }
}
function blogInsertAtCursor(ta, text) {
  const s = ta.selectionStart || 0, e = ta.selectionEnd || 0;
  ta.value = ta.value.slice(0, s) + text + ta.value.slice(e);
  const pos = s + text.length;
  ta.selectionStart = ta.selectionEnd = pos;
  ta.focus();
  ta.dispatchEvent(new Event("input", { bubbles: true }));
}
function blogInsertAtSelection(ta, text, selection) {
  const s = Math.max(0, Math.min(ta.value.length, selection.start));
  const e = Math.max(s, Math.min(ta.value.length, selection.end));
  ta.value = ta.value.slice(0, s) + text + ta.value.slice(e);
  ta.selectionStart = ta.selectionEnd = s + text.length;
  ta.focus();
  ta.dispatchEvent(new Event("input", { bubbles: true }));
}

// ---- Markdown toolbar helpers --------------------------------------------
// Wrap the current selection with before/after; if nothing selected, insert a
// placeholder and select it so the user can type over it.
function blogWrapSelection(ta, before, after, placeholder) {
  const s = ta.selectionStart || 0, e = ta.selectionEnd || 0;
  const sel = ta.value.slice(s, e) || (placeholder || "");
  const text = before + sel + after;
  ta.value = ta.value.slice(0, s) + text + ta.value.slice(e);
  ta.selectionStart = s + before.length;
  ta.selectionEnd = s + before.length + sel.length;
  ta.focus();
  ta.dispatchEvent(new Event("input", { bubbles: true }));
}
// Prepend a prefix to every line touched by the selection (or the cursor line).
function blogLinePrefix(ta, prefix) {
  const s = ta.selectionStart || 0, e = ta.selectionEnd || 0;
  const v = ta.value;
  const ls = v.lastIndexOf("\n", s - 1) + 1;            // start of first line
  let le = v.indexOf("\n", e); if (le === -1) le = v.length; // end of last line
  const block = v.slice(ls, le);
  const replaced = block.split("\n").map((l) => prefix + l).join("\n");
  ta.value = v.slice(0, ls) + replaced + v.slice(le);
  ta.selectionStart = ls;
  ta.selectionEnd = ls + replaced.length;
  ta.focus();
  ta.dispatchEvent(new Event("input", { bubbles: true }));
}
function blogMdAction(md, ta) {
  ta = ta || els.blogBodyInput;
  switch (md) {
    case "bold": return blogWrapSelection(ta, "**", "**", "加粗文字");
    case "italic": return blogWrapSelection(ta, "*", "*", "斜体文字");
    case "underline": return blogWrapSelection(ta, "<u>", "</u>", "下划线文字");
    case "code": return blogWrapSelection(ta, "`", "`", "代码");
    case "h2": return blogLinePrefix(ta, "## ");
    case "quote": return blogLinePrefix(ta, "> ");
    case "ul": return blogLinePrefix(ta, "- ");
    case "ol": return blogLinePrefix(ta, "1. ");
    case "hr": return blogInsertAtCursor(ta, "\n\n---\n\n");
    case "link": {
      const s = ta.selectionStart || 0, e = ta.selectionEnd || 0;
      const sel = ta.value.slice(s, e) || "链接文字";
      const text = "[" + sel + "](url)";
      ta.value = ta.value.slice(0, s) + text + ta.value.slice(e);
      // Select the "url" placeholder so it's easy to replace.
      const urlStart = s + text.length - 4;
      ta.selectionStart = urlStart;
      ta.selectionEnd = urlStart + 3;
      ta.focus();
      ta.dispatchEvent(new Event("input", { bubbles: true }));
      return;
    }
  }
}

// ---- pick from images already in the images/ folder ----------------------
const BLOG_IMG_EXT = /\.(png|jpe?g|gif|webp|bmp|heic|heif|tiff?)$/i;
const BLOG_PICKER_PAGE_SIZE = 24;
let blogPickerItems = [];
let blogPickerPage = 0;
const blogPickerPicked = {}; // name -> true (survives paging)

async function blogTogglePicker() {
  if (!els.blogImgPicker.classList.contains("hidden")) {
    els.blogImgPicker.classList.add("hidden");
    return;
  }
  els.blogImgPicker.classList.remove("hidden");
  els.blogImgPickerGrid.innerHTML = "";
  els.blogImgPickerCount.textContent = "正在载入…";
  els.blogImgPickerPager.classList.add("hidden");
  try {
    const token = await getToken();
    await blogResolveFolder(token);
    let url = `${blogDriveBase}:/images:/children?$select=name,file,lastModifiedDateTime&$expand=thumbnails($select=medium,small)&$top=200`;
    const items = [];
    while (url) {
      const res = await fetch(url, { headers: { Authorization: "Bearer " + token } });
      if (!res.ok) throw new Error(String(res.status));
      const data = await res.json();
      (data.value || []).forEach((it) => {
        if (it.file && BLOG_IMG_EXT.test(it.name || "")) items.push(it);
      });
      url = data["@odata.nextLink"] || null;
    }
    items.sort((a, b) => new Date(b.lastModifiedDateTime || 0) - new Date(a.lastModifiedDateTime || 0)); // newest updated first
    blogPickerItems = items;
    blogPickerPage = 0;
    if (!items.length) {
      els.blogImgPickerCount.textContent = "images/ 文件夹暂无图片。";
      els.blogImgPickerPager.classList.add("hidden");
      return;
    }
    blogRenderPickerPage();
  } catch (e) {
    els.blogImgPickerCount.textContent = "";
    setStatus("载入已有图片失败：" + (e.message || e), "error");
  }
}

function blogRenderPickerPage() {
  const total = blogPickerItems.length;
  const pages = Math.max(1, Math.ceil(total / BLOG_PICKER_PAGE_SIZE));
  if (blogPickerPage > pages - 1) blogPickerPage = pages - 1;
  if (blogPickerPage < 0) blogPickerPage = 0;
  const start = blogPickerPage * BLOG_PICKER_PAGE_SIZE;
  const slice = blogPickerItems.slice(start, start + BLOG_PICKER_PAGE_SIZE);
  els.blogImgPickerCount.textContent = "共 " + total + " 张（点击插入，可连续多选）";
  els.blogImgPickerGrid.innerHTML = "";
  slice.forEach((it) => {
    const cell = document.createElement("button");
    cell.type = "button";
    cell.className = "blog-img-cell" + (blogPickerPicked[it.name] ? " picked" : "");
    cell.title = it.name;
    const im = document.createElement("img");
    const th = it.thumbnails && it.thumbnails[0];
    const src = th && ((th.medium && th.medium.url) || (th.small && th.small.url));
    if (src) im.src = src;
    im.alt = it.name;
    im.loading = "lazy";
    cell.appendChild(im);
    cell.onclick = () => {
      blogInsertAtCursor(els.blogBodyInput, "\n\n![](images/" + it.name + ")\n\n");
      els.blogImageHint.textContent = "已插入 images/" + it.name + "。";
      blogPickerPicked[it.name] = true;
      cell.classList.add("picked");
    };
    els.blogImgPickerGrid.appendChild(cell);
  });
  els.blogImgPickerPageInfo.textContent = "第 " + (blogPickerPage + 1) + " / 共 " + pages + " 页";
  els.blogImgPickerPrev.disabled = blogPickerPage <= 0;
  els.blogImgPickerNext.disabled = blogPickerPage >= pages - 1;
  els.blogImgPickerPager.classList.toggle("hidden", pages <= 1);
  els.blogImgPickerGrid.scrollTop = 0;
}

// ---- wiring --------------------------------------------------------------
function blogWireEvents() {
  els.summaryModelInput.addEventListener("input", updateSummaryModelSaveState);
  els.summaryModelSaveBtn.onclick = () => saveSummaryModel();
  if (els.summaryFilterSaveBtn) els.summaryFilterSaveBtn.onclick = () => saveSummaryFilters();
  els.blogTabListBtn.onclick = () => blogOpenListTab();
  els.blogTabViewBtn.onclick = () => { if (blogViewId) { blogCapturePosition(blogActiveSection()); blogSwitchTab("view"); blogRestorePosition("view"); } };
  els.blogTabEditBtn.onclick = () => blogNew();
  els.blogTagAddBtn.onclick = () => blogAddTagCandidate();
  els.blogTagNewInput.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); blogAddTagCandidate(); } });
  els.blogTopBtn.onclick = () => blogScrollToTitle();
  els.blogCommentBtn.onclick = () => {
    const forumViewing = !els.blogTabForum.classList.contains("hidden") &&
      !els.forumTopicView.classList.contains("hidden");
    const target = forumViewing ? els.forumReplyBox : els.blogComments;
    target.scrollIntoView({ block: "start", behavior: "smooth" });
    if (forumViewing) setTimeout(() => els.forumReplyInput.focus({ preventScroll: true }), 350);
  };
  window.addEventListener("scroll", blogUpdateTopButton, { passive: true });
  window.addEventListener("pageshow", () => requestAnimationFrame(blogUpdateTopButton));
  window.addEventListener("focus", () => requestAnimationFrame(blogUpdateTopButton));
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) requestAnimationFrame(blogUpdateTopButton);
  });
  els.blogSearch.addEventListener("input", () => { blogListPage = 0; blogSearchText = els.blogSearch.value; blogRenderList(); });
  els.blogClearFilterBtn.onclick = () => { blogListPage = 0; els.blogSearch.value = ""; blogSearchText = ""; blogRenderList(); };
  const goBlogPage = () => {
    const pages = Math.max(1, Math.ceil(blogAllEntries().filter((p) => {
      const q = blogSearchText.trim().toLowerCase();
      if (blogTagFilter && !blogNormalizeTags(p.tags).includes(blogTagFilter)) return false;
      return !q || ((p.title || "") + " " + (p.searchText || p.excerpt || "") + " " + (p.date || "") + " " + blogNormalizeTags(p.tags).join(" ")).toLowerCase().includes(q);
    }).length / BLOG_LIST_PAGE_SIZE));
    const wanted = Math.floor(Number(els.blogListPageInput.value));
    if (!isFinite(wanted)) return;
    blogListPage = Math.max(0, Math.min(pages - 1, wanted - 1)); blogRenderList();
  };
  els.blogListFirst.onclick = () => { blogListPage = 0; blogRenderList(); };
  els.blogListPrev.onclick = () => { blogListPage--; blogRenderList(); };
  els.blogListNext.onclick = () => { blogListPage++; blogRenderList(); };
  els.blogListLast.onclick = () => { blogListPage = Number(els.blogListPageInput.max || 1) - 1; blogRenderList(); };
  els.blogListGo.onclick = goBlogPage;
  els.blogListPageInput.addEventListener("keydown", (e) => { if (e.key === "Enter") goBlogPage(); });
  els.blogTagFilterClear.onclick = () => blogSetTagFilter("");
  els.blogPickExistingBtn.onclick = () => blogTogglePicker();
  els.blogAudioInput.onchange = () => uploadAudioFiles(els.blogAudioInput.files, els.blogBodyInput, els.blogAudioInput, els.blogAudioHint);
  els.blogPickAudioBtn.onclick = () => openAudioPicker(els.blogBodyInput);
  els.blogVideoInput.onchange = () => uploadVideoFiles(els.blogVideoInput.files, els.blogBodyInput, els.blogVideoInput, els.blogVideoHint);
  els.blogPickVideoBtn.onclick = () => openVideoPicker(els.blogBodyInput);
  els.blogMdToolbar.addEventListener("click", (e) => {
    const btn = e.target.closest(".md-btn");
    if (btn && btn.dataset.md) blogMdAction(btn.dataset.md, els.blogBodyInput);
  });
  els.blogImgPickerClose.onclick = () => els.blogImgPicker.classList.add("hidden");
  els.blogImgPickerPrev.onclick = () => { blogPickerPage--; blogRenderPickerPage(); };
  els.blogImgPickerNext.onclick = () => { blogPickerPage++; blogRenderPickerPage(); };
  els.blogLightbox.onclick = () => blogCloseLightbox();
  els.blogCommentInput.addEventListener("input", () => {
    forumAutoGrowEditor(els.blogCommentInput);
    updateBlogCommentSubmitState();
  });
  document.querySelector(".comment-md-toolbar").addEventListener("click", (e) => {
    const btn = e.target.closest(".md-btn");
    if (btn && btn.dataset.md) { blogMdAction(btn.dataset.md, els.blogCommentInput); forumAutoGrowEditor(els.blogCommentInput); }
  });
  els.blogCommentSubmitBtn.onclick = () => blogSaveComment();
  els.blogCommentCancelBtn.onclick = () => blogResetCommentEditor();
  els.blogCommentImageInput.onchange = () => forumUploadImages(els.blogCommentImageInput.files, els.blogCommentInput, els.blogCommentImageInput, els.blogCommentImageHint);
  els.blogCommentAudioInput.onchange = () => uploadAudioFiles(els.blogCommentAudioInput.files, els.blogCommentInput, els.blogCommentAudioInput, els.blogCommentAudioHint);
  els.blogCommentVideoInput.onchange = () => uploadVideoFiles(els.blogCommentVideoInput.files, els.blogCommentInput, els.blogCommentVideoInput, els.blogCommentVideoHint);
  els.blogCommentPickImageBtn.onclick = () => forumOpenImagePicker(els.blogCommentInput);
  els.blogCommentPickAudioBtn.onclick = () => openAudioPicker(els.blogCommentInput);
  els.blogCommentPickVideoBtn.onclick = () => openVideoPicker(els.blogCommentInput);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !els.blogLightbox.classList.contains("hidden")) blogCloseLightbox();
  });
  els.blogBackBtn.onclick = () => { blogCapturePosition("view"); blogReturnToList(); };
  els.blogShareBtn.onclick = () => {
    const post = blogAllEntries().find((p) => p.id === blogViewId);
    if (post) sharePrivateLink("blog", post.id, post.title || "博客文章");
  };
  els.blogEditThisBtn.onclick = () => blogEditThis();
  els.blogDeleteThisBtn.onclick = () => blogDeleteThis();
  els.blogPublishToggleBtn.onclick = () => blogTogglePublish();
  els.blogSaveBtn.onclick = () => blogSave();
  els.blogCancelBtn.onclick = () => { blogViewId ? blogSwitchTab("view") : blogSwitchTab("list"); };
els.blogImageInput.addEventListener("change", () => blogOnPickImages(els.blogImageInput.files));
}

/* ========================================================================= *
 *                        贴吧 (forum*)  —  主题 + 回帖                        *
 *   Topics live in the SAME OneDrive folder as the blog (family members       *
 *   already have edit access). Structure:  forum-index.json  +                *
 *   forum/<topicId>.json  ({ topic, posts:[{id,author,content,created}] }).   *
 *   Posts are Markdown, rendered with the blog renderer + image resolver.     *
 * ========================================================================= */
let forumDriveBase = "";
let forumTopics = [];          // index entries [{id,title,author,created,postCount,lastUpdated}]
let forumIndexEtag = null;
let forumLoaded = false;
let forumLoadPromise = null;
let forumCurTopicId = null;    // id of the open topic
let forumCurPosts = [];        // posts of the open topic
let forumCurEtag = null;       // eTag of forum/<id>.json (optimistic concurrency)
let forumOpenRequestId = 0;    // stale reads must not replace a newer topic
let forumSearchText = "";      // topic-title search filter
const FORUM_LIST_PAGE_SIZE = 20;
let forumListPage = 0;
const FORUM_POST_PAGE_SIZE = 20;
let forumPostPage = 0;
let forumPickerTarget = null;
let forumPickerItems = [];
let forumPickerPage = 0;

function forumCurrentAuthor() {
  return String((account && (account.name || account.username)) || "").trim();
}
function forumIsAuthor(value) {
  return !!value && String(value).trim().toLowerCase() === forumCurrentAuthor().toLowerCase();
}
function forumIsProtectedTopic(topic) {
  return !!topic && (topic.id === STK_FORUM_TOPIC_ID || topic.protected === true);
}
function forumCannotDeleteTopic(topic) { return forumIsProtectedTopic(topic) || !!(topic && (topic.id === CLOUD_GROWTH_TOPIC_ID || topic.noDelete)); }
function forumCannotDeleteReplies(topic) { return !!topic && (topic.id === CLOUD_GROWTH_TOPIC_ID || topic.repliesDeletable === false); }
function forumIsProtectedPost(post) {
  return !!post && (post.generated === true || post.protected === true);
}

// ---- folder addressing (reuses the blog folder via blogDriveBase) ---------
async function forumResolveFolder(token) {
  await blogResolveFolder(token);   // same folder as the blog
  forumDriveBase = blogDriveBase;
}
function forumEncPath(p) { return p.split("/").map(encodeURIComponent).join("/"); }
function forumContentUrl(path) { return `${forumDriveBase}:/${forumEncPath(path)}:/content`; }

// ---- index JSON read/write (eTag optimistic concurrency) -----------------
async function forumReadIndex(token) {
  const res = await fetch(forumContentUrl(FORUM_INDEX_FILE), {
    cache: "no-store",
    headers: { Authorization: "Bearer " + token, "Cache-Control": "no-cache" },
  });
  if (res.status === 404) return { topics: [], etag: null };
  if (!res.ok) throw new Error("载入贴吧索引失败：" + res.status);
  let data = null;
  try { data = await res.json(); }
  catch { throw new Error("贴吧索引内容无法解析，请下拉刷新重试。"); }
  const topics = (data && Array.isArray(data.topics)) ? data.topics : [];
  return { topics, etag: res.headers.get("ETag") };
}
async function forumWriteIndex(token) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
    if (forumIndexEtag) headers["If-Match"] = forumIndexEtag;
    const res = await fetch(forumContentUrl(FORUM_INDEX_FILE), {
      method: "PUT", headers, body: "\uFEFF" + JSON.stringify({ topics: forumTopics }),
    });
    if (res.ok) { const it = await res.json(); forumIndexEtag = it.eTag; return; }
    if (res.status === 412) { // someone else changed it — reload & keep our edits by id
      const fresh = await forumReadIndex(token);
      const byId = {}; fresh.topics.forEach((t) => { byId[t.id] = t; });
      forumTopics.forEach((t) => { byId[t.id] = t; });
      forumTopics = Object.values(byId).sort(forumCmp);
      forumIndexEtag = fresh.etag;
      continue;
    }
    throw new Error("保存贴吧索引失败：" + res.status + " " + (await res.text()));
  }
  throw new Error("保存贴吧索引冲突，重试多次仍失败。");
}

// ---- single topic read/write (posts merged by id on conflict) ------------
async function forumReadTopic(token, id) {
  const res = await fetch(forumContentUrl("forum/" + id + ".json"), {
    cache: "no-store",
    headers: { Authorization: "Bearer " + token, "Cache-Control": "no-cache" },
  });
  if (res.status === 404) return await forumReadTopicByFileId(token, id);
  if (!res.ok) throw new Error("载入主题失败：" + res.status);
  const data = await forumParseTopicResponse(res);
  const posts = (data && Array.isArray(data.posts)) ? data.posts : [];
  return { topic: data && data.topic || null, posts, etag: res.headers.get("ETag"), notFound: false };
}

async function forumReadTopicByFileId(token, id) {
  const list = await fetch(`${forumDriveBase}:/forum:/children?$top=200`, {
    cache: "no-store",
    headers: { Authorization: "Bearer " + token, "Cache-Control": "no-cache" },
  });
  if (!list.ok) throw new Error("核对主题文件失败：" + list.status);
  let items = null;
  try { items = await list.json(); }
  catch { throw new Error("主题目录内容无法解析，请下拉刷新重试。"); }
  const expected = id + ".json";
  const item = ((items && items.value) || []).find((entry) => entry.name === expected);
  if (!item) return { topic: null, posts: [], etag: null, notFound: true };
  const driveId = item.parentReference && item.parentReference.driveId;
  if (!driveId || !item.id) throw new Error("主题文件信息不完整，请下拉刷新重试。");
  const res = await fetch(`${GRAPH}/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(item.id)}/content`, {
    cache: "no-store",
    headers: { Authorization: "Bearer " + token, "Cache-Control": "no-cache" },
  });
  if (!res.ok) throw new Error("按文件编号载入主题失败：" + res.status);
  const data = await forumParseTopicResponse(res);
  const posts = (data && Array.isArray(data.posts)) ? data.posts : [];
  return { topic: data && data.topic || null, posts, etag: res.headers.get("ETag") || item.eTag || null, notFound: false };
}

async function forumParseTopicResponse(res) {
  try { return await res.json(); }
  catch { throw new Error("主题内容无法解析，请下拉刷新重试。"); }
}
async function forumWriteTopic(token, topic, posts) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
    if (forumCurEtag) headers["If-Match"] = forumCurEtag;
    const res = await fetch(forumContentUrl("forum/" + topic.id + ".json"), {
      method: "PUT", headers, body: "\uFEFF" + JSON.stringify({ topic, posts }),
    });
    if (res.ok) { const it = await res.json(); forumCurEtag = it.eTag; return; }
    if (res.status === 412) { // concurrent reply — merge posts by id, retry
      // The server copy is newer (e.g. the transcoder just replaced a
      // @[video-pending] marker with @[video]); never overwrite it with our
      // stale copy. Keep remote posts and only append local posts it lacks.
      const fresh = await forumReadTopic(token, topic.id);
      const byId = {};
      posts.forEach((p) => { byId[p.id] = p; });
      fresh.posts.forEach((p) => { byId[p.id] = p; });
      posts = Object.values(byId);
      forumCurEtag = fresh.etag;
      continue;
    }
    throw new Error("保存主题失败：" + res.status + " " + (await res.text()));
  }
  throw new Error("保存主题冲突，重试多次仍失败。");
}

// Append one post to the latest server copy of a topic (never overwrites
// concurrent changes such as a transcoder replacing @[video-pending]).
async function forumAppendPost(token, topic, newPost) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const fresh = await forumReadTopic(token, topic.id);
    const posts = fresh.posts.concat([newPost]);
    const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
    if (fresh.etag) headers["If-Match"] = fresh.etag;
    else headers["If-None-Match"] = "*";
    const res = await fetch(forumContentUrl("forum/" + topic.id + ".json"), {
      method: "PUT", headers, body: "\uFEFF" + JSON.stringify({ topic, posts }),
    });
    if (res.ok) {
      forumCurPosts = posts;
      forumCurEtag = (await res.json()).eTag || null;
      return;
    }
    if (res.status === 409 || res.status === 412) continue;
    throw new Error("保存主题失败：" + res.status + " " + (await res.text()));
  }
  throw new Error("保存主题冲突，重试多次仍失败。");
}

// newest-activity first (lastUpdated desc, then id desc)
function forumCmp(a, b) {
  if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
  const ka = a.lastUpdated || a.created || "", kb = b.lastUpdated || b.created || "";
  if (ka !== kb) return kb < ka ? -1 : 1;
  return (b.id || "") < (a.id || "") ? -1 : 1;
}

// ---- load ----------------------------------------------------------------
async function forumLoad() {
  if (forumLoaded) return;
  if (forumLoadPromise) return forumLoadPromise;
  forumLoadPromise = forumLoadFull();
  try { await forumLoadPromise; }
  finally { forumLoadPromise = null; }
}
async function forumLoadFull() {
  setStatus("正在载入贴吧…");
  const token = await getToken();
  await forumResolveFolder(token);
  const idx = await forumReadIndex(token);
  forumTopics = idx.topics.slice().sort(forumCmp);
  forumIndexEtag = idx.etag;
  const growth = forumTopics.find((t) => t.id === CLOUD_GROWTH_TOPIC_ID);
  if (growth && (growth.pinned !== true || growth.noDelete !== true || growth.repliesDeletable !== false)) {
    growth.pinned = true; growth.noDelete = true; growth.repliesDeletable = false;
    forumTopics.sort(forumCmp);
    await forumWriteIndex(token);
  }
  forumLoaded = true;
  forumRenderList();
  forumSwitchTab("list");
  setStatus("已载入 " + forumTopics.length + " 个主题。", "ok", 2000);
}

// ---- sub-view switching (inside #blogTabForum) ---------------------------
function forumSwitchTab(tab) {
  els.forumTopicList.classList.toggle("hidden", tab !== "list");
  els.forumTopicEdit.classList.toggle("hidden", tab !== "edit");
  els.forumTopicView.classList.toggle("hidden", tab !== "view");
  requestAnimationFrame(blogUpdateTopButton);
}

// ---- topic list rendering -------------------------------------------------
function forumRenderList() {
  const q = forumSearchText.trim().toLowerCase();
  els.forumClearFilterBtn.classList.toggle("hidden", !q);
  const list = forumTopics.slice().filter((t) => !q || (t.title || "").toLowerCase().includes(q));
  list.forEach((t) => { if (t.id === CLOUD_GROWTH_TOPIC_ID) t.pinned = true; });
  list.sort(forumCmp);
  const pages = Math.max(1, Math.ceil(list.length / FORUM_LIST_PAGE_SIZE));
  forumListPage = Math.min(forumListPage, pages - 1);
  const pageRows = list.slice(forumListPage * FORUM_LIST_PAGE_SIZE, (forumListPage + 1) * FORUM_LIST_PAGE_SIZE);
  els.forumCount.textContent = "共 " + list.length + " 个主题";
  els.forumListPageInput.value = forumListPage + 1;
  els.forumListPageInput.max = pages;
  els.forumListPageInfo.textContent = "/ " + pages + " 页";
  els.forumListFirst.disabled = forumListPage === 0;
  els.forumListPrev.disabled = forumListPage === 0;
  els.forumListNext.disabled = forumListPage >= pages - 1;
  els.forumListLast.disabled = forumListPage >= pages - 1;
  els.forumListPager.classList.toggle("hidden", pages <= 1);
  els.forumList.innerHTML = "";
  els.forumEmpty.classList.toggle("hidden", list.length > 0);
  pageRows.forEach((t) => {
    const item = document.createElement("div");
    item.className = "forum-item" + (t.pinned ? " forum-item-pinned" : "");
    item.tabIndex = 0;
    const h = document.createElement("div");
    h.className = "forum-item-title";
    h.textContent = t.title || "(无标题)";
    if (t.pinned) {
      const badge = document.createElement("span");
      badge.className = "forum-pinned-badge";
      badge.textContent = "置顶";
      h.appendChild(document.createTextNode(" "));
      h.appendChild(badge);
    }
    const meta = document.createElement("div");
    meta.className = "forum-item-meta";
    meta.textContent = (t.author || "匿名") + " 发起 · " + formatBeijingTime(t.created) + " · " + (t.postCount || 0) + " 楼";
    item.appendChild(h); item.appendChild(meta);
    item.onclick = () => forumOpenTopic(t.id);
    item.onkeydown = (e) => { if (e.key === "Enter") forumOpenTopic(t.id); };
    els.forumList.appendChild(item);
  });
}

// ---- open / view a topic --------------------------------------------------
async function forumOpenTopic(id, fromDeepLink) {
  const topic = forumTopics.find((t) => t.id === id);
  if (!topic) return;
  const requestId = ++forumOpenRequestId;
  forumCurTopicId = id;
  forumPostPage = 0;
  history.replaceState(null, "", deepLinkUrl("forum", id));
  forumSwitchTab("view");
  els.forumViewTitle.textContent = topic.title || "(无标题)";
  els.forumViewMeta.textContent = (topic.author || "匿名") + " 发起 · " + formatBeijingTime(topic.created) + " · " + (topic.postCount || 0) + " 楼";
  els.forumEditBtn.classList.toggle("hidden", forumIsProtectedTopic(topic) || !forumIsAuthor(topic.author));
  els.forumDeleteBtn.classList.toggle("hidden", forumCannotDeleteTopic(topic) || !forumIsAuthor(topic.author));
  els.forumPosts.innerHTML = "<p class='muted'>正在载入…</p>";
  els.forumPostPager.classList.add("hidden");
  forumResetReplyEditor();
  try {
    const token = await getToken();
    await forumResolveFolder(token);
    if (id === STK_FORUM_TOPIC_ID) {
      try {
        await stkReadLatestRecords(token);
        if (stockLoaded) {
          stkFillFilters();
          stkRender();
        }
        await stkReconcileForum();
      } catch (e) {
        setStatus("投资收益同步失败，当前显示上次保存的记录：" + (e.message || e), "warn", 8000);
      }
      if (requestId !== forumOpenRequestId || forumCurTopicId !== id) return;
      const updatedTopic = forumTopics.find((t) => t.id === id) || topic;
      els.forumViewMeta.textContent = (updatedTopic.author || "匿名") + " 发起 · " +
        formatBeijingTime(updatedTopic.created) + " · " + (updatedTopic.postCount || 0) + " 楼";
    }
    const data = await forumReadTopic(token, id);
    if (requestId !== forumOpenRequestId || forumCurTopicId !== id) return;
    forumCurPosts = data.posts;
    forumCurEtag = data.etag;
    await forumRenderPosts(token);
  } catch (e) {
    if (requestId !== forumOpenRequestId || forumCurTopicId !== id) return;
    els.forumPosts.innerHTML = "";
    setStatus("打开主题失败：" + (e.message || e), "error");
  }
}

function forumPostSortKey(post) {
  const source = post.source || {};
  if (source.module === "stock" && /^\d{4}-\d{2}-\d{2}$/.test(source.date || "")) {
    return stkRealizedSortKey({
      date: new Date(source.date + "T00:00:00+08:00").toISOString(),
      realizationOrder: source.realizationOrder,
      transactionId: source.transactionId || source.closingTransactionId || post.id,
    });
  }
  return stkRealizedSortKey({ date: post.created, transactionId: post.id });
}

function forumPostLayout(posts, topicId, topic) {
  const isSystemTopic = topicId === STK_FORUM_TOPIC_ID || !!(topic && topic.protected);
  const chronological = posts.slice().sort((a, b) => topicId === STK_FORUM_TOPIC_ID
    ? forumPostSortKey(a).localeCompare(forumPostSortKey(b))
    : String(a.created || "").localeCompare(String(b.created || "")) ||
      String(a.id || "").localeCompare(String(b.id || "")));
  const fixedPost = isSystemTopic
    ? chronological.find((p) => p.id === STK_FORUM_INTRO_POST_ID) : chronological[0];
  const replies = (isSystemTopic
    ? chronological.filter((p) => p.id !== STK_FORUM_INTRO_POST_ID)
    : chronological.slice(1)).reverse();
  return { chronological, fixedPost, replies, isSystemTopic };
}

async function forumRenderPosts(token) {
  els.forumPosts.innerHTML = "";
  if (!forumCurPosts.length) {
    els.forumPosts.innerHTML = "<p class='muted'>暂无回帖。</p>";
    els.forumPostPager.classList.add("hidden");
    return;
  }
  const topic = forumTopics.find((t) => t.id === forumCurTopicId);
  const { chronological, fixedPost, replies, isSystemTopic } =
    forumPostLayout(forumCurPosts, forumCurTopicId, topic);
  const pages = Math.max(1, Math.ceil(replies.length / FORUM_POST_PAGE_SIZE));
  forumPostPage = Math.max(0, Math.min(forumPostPage, pages - 1));
  const pageReplies = replies.slice(forumPostPage * FORUM_POST_PAGE_SIZE, (forumPostPage + 1) * FORUM_POST_PAGE_SIZE);
  const displayPosts = (fixedPost ? [fixedPost] : []).concat(pageReplies);
  els.forumPostPageInput.value = forumPostPage + 1;
  els.forumPostPageInput.max = pages;
  els.forumPostPageInfo.textContent = "/ " + pages + " 页";
  els.forumPostFirst.disabled = forumPostPage === 0;
  els.forumPostPrev.disabled = forumPostPage === 0;
  els.forumPostNext.disabled = forumPostPage >= pages - 1;
  els.forumPostLast.disabled = forumPostPage >= pages - 1;
  els.forumPostPager.classList.toggle("hidden", pages <= 1);
  const floorById = new Map(chronological.map((p, i) => [p.id, i + 1]));
  displayPosts.forEach((p) => {
    const floor = floorById.get(p.id) || 1;
    const isOp = (!isSystemTopic && floor === 1) || p.id === STK_FORUM_INTRO_POST_ID;
    const div = document.createElement("div");
    div.className = "forum-post" + (isOp ? " forum-post-op" : "");
    div.dataset.postId = p.id;
    const meta = document.createElement("div");
    meta.className = "forum-post-meta";
    meta.textContent = (isOp ? "楼主 " : floor + "楼 ") +
      (p.author || "匿名") + " · " + formatBeijingTime(p.created);
    const body = document.createElement("div");
    body.className = "blog-body forum-post-body";
    body.innerHTML = blogRenderMarkdown(p.content || "");
    div.appendChild(meta); div.appendChild(body);
    if (!forumIsProtectedPost(p) && forumIsAuthor(p.author)) {
      const actions = document.createElement("div");
      actions.className = "forum-post-actions";
      const edit = document.createElement("button");
      edit.type = "button"; edit.className = "btn btn-ghost btn-mini"; edit.textContent = "编辑";
      edit.onclick = () => forumStartEditPost(p.id);
      actions.appendChild(edit);
      if (!isOp && !forumCannotDeleteReplies(topic)) {
        const del = document.createElement("button");
        del.type = "button"; del.className = "btn btn-danger btn-mini"; del.textContent = "删除";
        del.onclick = () => forumDeletePost(p.id);
        actions.appendChild(del);
      }
      div.appendChild(actions);
    }
    els.forumPosts.appendChild(div);
  });
  // Media (thumbnails / video URLs) resolve in the background so text, the
  // reply box and scroll-to-post are usable immediately.
  if (token) blogResolveImages(token, els.forumPosts).catch((e) => console.warn("forum media:", e));
  scheduleForumPendingRefresh(token);
  resumeForumPendingVideos(token);
}

// If a page was closed/reloaded while background binding/dispatch was still
// in flight, the video stays "pending". On opening the topic again, resume any
// pending job whose manifest is still uploaded or bound (never dispatched).
const forumVideoResumeAttempted = new Set();
async function resumeForumPendingVideos(token) {
  if (!token || !forumCurTopicId) return;
  const topicId = forumCurTopicId;
  const jobs = [];
  for (const p of forumCurPosts) {
    for (const jobId of blogVideoPendingIds(p.content || "")) {
      jobs.push({ jobId, postId: p.id });
    }
  }
  for (const { jobId, postId } of jobs) {
    const key = topicId + ":" + postId + ":" + jobId;
    if (forumVideoResumeAttempted.has(key)) continue;
    forumVideoResumeAttempted.add(key);
    try {
      const res = await fetch(blogContentUrl("video-jobs/" + jobId + ".json"), {
        cache: "no-store", headers: { Authorization: "Bearer " + token, "Cache-Control": "no-cache" },
      });
      if (!res.ok) continue;
      const manifest = await res.json();
      if (manifest.status !== "uploaded" && manifest.status !== "bound") continue;
      await bindAndDispatchVideoJobs(token, "@[video-pending](" + jobId + ")", {
        kind: "forum-post", path: "forum/" + topicId + ".json", topicId, id: postId,
      });
    } catch (e) {
      forumVideoResumeAttempted.delete(key);
      console.warn("forum video resume:", e);
    }
  }
}

// While a topic still shows "视频正在后台转码", poll the topic file and
// re-render automatically once the transcoder replaces the pending marker.
let forumPendingVideoTimer = null;
const FORUM_PENDING_POLL_MS = 15000;
function forumHasPendingVideos() {
  return forumCurPosts.some((p) => /@\[video-pending\]\(/.test(String((p && p.content) || "")));
}
function clearForumPendingRefresh() {
  if (forumPendingVideoTimer) { clearTimeout(forumPendingVideoTimer); forumPendingVideoTimer = null; }
}
function scheduleForumPendingRefresh(token, delay) {
  clearForumPendingRefresh();
  if (!token || !forumHasPendingVideos()) return;
  const topicId = forumCurTopicId;
  forumPendingVideoTimer = setTimeout(async () => {
    forumPendingVideoTimer = null;
    if (forumCurTopicId !== topicId) return;
    if (mode !== "blog" || els.blogTabForum.classList.contains("hidden") ||
        els.forumTopicView.classList.contains("hidden")) return;
    try {
      const fresh = await forumReadTopic(token, topicId);
      if (forumCurTopicId !== topicId) return;
      if (fresh.posts && JSON.stringify(fresh.posts) !== JSON.stringify(forumCurPosts)) {
        const scrollY = tabScrollPosition();
        forumCurPosts = fresh.posts;
        forumCurEtag = fresh.etag || forumCurEtag;
        await forumRenderPosts(token);
        tabScrollRestorePosition(scrollY);
        return;
      }
    } catch (e) {
      console.warn("forum pending video refresh:", e);
    }
    if (forumCurTopicId === topicId && forumHasPendingVideos()) scheduleForumPendingRefresh(token);
  }, delay == null ? FORUM_PENDING_POLL_MS : delay);
}

function forumPageForPost(id) {
  const topic = forumTopics.find((t) => t.id === forumCurTopicId);
  const { replies } = forumPostLayout(forumCurPosts, forumCurTopicId, topic);
  const index = replies.findIndex((p) => p.id === id);
  return index < 0 ? 0 : Math.floor(index / FORUM_POST_PAGE_SIZE);
}

function scrollToRenderedItem(selector) {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const target = document.querySelector(selector);
    if (target) target.scrollIntoView({ block: "center", behavior: "smooth" });
  }));
}

// ---- new topic ------------------------------------------------------------
function forumNewTopic() {
  forumOpenRequestId++;
  clearDeepLink();
  els.forumEditTitle.textContent = "新建主题";
  els.forumEditTopicId.value = "";
  els.forumSaveBtn.textContent = "发布主题";
  els.forumTitleInput.value = "";
  els.forumBodyInput.value = "";
  forumAutoGrowEditor(els.forumBodyInput);
  forumSwitchTab("edit");
}
function forumNextTopicId() {
  const d = todayStr();
  let n = 0;
  forumTopics.forEach((t) => {
    const m = (t.id || "").match(new RegExp("^" + d + "-(\\d+)$"));
    if (m) n = Math.max(n, parseInt(m[1], 10));
  });
  let id;
  do { n++; id = d + "-" + String(n).padStart(2, "0"); }
  while (forumTopics.some((t) => t.id === id));
  return id;
}
async function forumSaveTopic() {
  await waitForPendingVideoUploads(els.forumBodyInput);
  const title = els.forumTitleInput.value.trim();
  const content = els.forumBodyInput.value.trim();
  if (!title) { setStatus("请填写主题标题。", "warn"); els.forumTitleInput.focus(); return; }
  if (!content) { setStatus("请填写首楼正文。", "warn"); els.forumBodyInput.focus(); return; }
  els.forumSaveBtn.disabled = true;
  try {
    setStatus("正在发布主题…");
    const token = await getToken();
    await forumResolveFolder(token);
    const editId = els.forumEditTopicId.value;
    const id = editId || forumNextTopicId();
    const created = new Date().toISOString();
    const author = forumCurrentAuthor();
    let topic;
    let postId;
    if (editId) {
      topic = forumTopics.find((t) => t.id === editId);
      if (!topic || forumIsProtectedTopic(topic) || !forumIsAuthor(topic.author)) throw new Error("无权编辑该主题。");
      const updated = new Date().toISOString();
      topic.title = title; topic.lastUpdated = updated;
      await forumMutateTopic(token, topic, (posts) => posts.map((p, i) => {
        if (i !== 0) return p;
        postId = p.id;
        return Object.assign({}, p, { content, modified: updated });
      }));
    } else {
      topic = { id, title, author, created, postCount: 1, lastUpdated: created };
      postId = "p1";
      forumCurEtag = null;
      await forumWriteTopic(token, topic, [{ id: postId, author, content, created }]);
      forumTopics.push(topic);
    }
    forumTopics.sort(forumCmp);
    await forumWriteIndex(token);
    forumRenderList();
    await forumOpenTopic(id);
    setStatus(editId ? "主题已更新。" : "主题已发布。", "ok", 2500);
    // Bind and dispatch video jobs after the topic is already on screen.
    if (blogVideoPendingIds(content).length) {
      bindAndDispatchVideoJobs(token, content, {
        kind: "forum-post", path: "forum/" + id + ".json", topicId: id, id: postId,
      }).catch((e) => {
        console.warn("video job submit:", e);
        if (mode === "blog" && forumCurTopicId === id) {
          setStatus("内容已保存，但视频转码任务提交失败，请稍后重试保存。", "warn", 6000);
        }
      });
    }
  } catch (e) {
    setStatus("发布失败：" + (e.message || e), "error");
  } finally {
    els.forumSaveBtn.disabled = false;
  }
}

function forumEditTopic() {
  const topic = forumTopics.find((t) => t.id === forumCurTopicId);
  if (!topic || forumIsProtectedTopic(topic) || !forumIsAuthor(topic.author)) return;
  const chronological = forumCurPosts.slice().sort((a, b) => String(a.created || "").localeCompare(String(b.created || "")));
  els.forumEditTitle.textContent = "编辑主题";
  els.forumEditTopicId.value = topic.id;
  els.forumSaveBtn.textContent = "保存修改";
  els.forumTitleInput.value = topic.title || "";
  els.forumBodyInput.value = chronological[0] ? chronological[0].content || "" : "";
  forumAutoGrowEditor(els.forumBodyInput);
  forumSwitchTab("edit");
}

function forumCancelTopicEdit() {
  const id = els.forumEditTopicId.value;
  if (!id) { forumSwitchTab("list"); return; }
  forumCurTopicId = id;
  history.replaceState(null, "", deepLinkUrl("forum", id));
  forumSwitchTab("view");
}

function forumResetReplyEditor() {
  els.forumEditPostId.value = "";
  els.forumReplyInput.value = "";
  els.forumReplyInput.classList.remove("editing");
  forumAutoGrowEditor(els.forumReplyInput);
  els.forumReplyLabel.textContent = "发表回复（Markdown）";
  els.forumReplyBtn.textContent = "发表回复";
  els.forumReplyCancelBtn.classList.add("hidden");
}

function forumStartEditPost(id) {
  const post = forumCurPosts.find((p) => p.id === id);
  if (!post || forumIsProtectedPost(post) || !forumIsAuthor(post.author)) return;
  els.forumEditPostId.value = id;
  els.forumReplyInput.value = post.content || "";
  els.forumReplyInput.classList.add("editing");
  forumAutoGrowEditor(els.forumReplyInput);
  els.forumReplyLabel.textContent = "编辑回复（Markdown）";
  els.forumReplyBtn.textContent = "保存修改";
  els.forumReplyCancelBtn.classList.remove("hidden");
  els.forumReplyInput.focus();
}

function forumAutoGrowEditor(editor) {
  if (!editor) return;
  editor.style.height = "auto";
  editor.style.height = Math.max(210, editor.scrollHeight) + "px";
}

async function forumOpenImagePicker(target) {
  forumPickerTarget = target;
  els.forumImgPicker.classList.remove("hidden");
  els.forumImgPickerCount.textContent = "正在载入…";
  try {
    const token = await getToken(); await blogResolveFolder(token);
    let url = `${blogDriveBase}:/images:/children?$select=name,file,lastModifiedDateTime&$expand=thumbnails($select=medium,small)&$top=200`;
    const items = [];
    while (url) {
      const res = await fetch(url, { headers: { Authorization: "Bearer " + token } });
      if (!res.ok) throw new Error(String(res.status));
      const data = await res.json();
      (data.value || []).forEach((it) => { if (it.file && BLOG_IMG_EXT.test(it.name || "")) items.push(it); });
      url = data["@odata.nextLink"] || null;
    }
    items.sort((a, b) => new Date(b.lastModifiedDateTime || 0) - new Date(a.lastModifiedDateTime || 0));
    forumPickerItems = items; forumPickerPage = 0;
    forumRenderImagePickerPage();
  } catch (e) { setStatus("载入已有图片失败：" + (e.message || e), "error"); }
}

function forumRenderImagePickerPage() {
  const pages = Math.max(1, Math.ceil(forumPickerItems.length / BLOG_PICKER_PAGE_SIZE));
  forumPickerPage = Math.max(0, Math.min(forumPickerPage, pages - 1));
  const items = forumPickerItems.slice(forumPickerPage * BLOG_PICKER_PAGE_SIZE, (forumPickerPage + 1) * BLOG_PICKER_PAGE_SIZE);
  els.forumImgPickerGrid.innerHTML = "";
  els.forumImgPickerCount.textContent = "共 " + forumPickerItems.length + " 张（点击插入）";
  items.forEach((it) => {
      const cell = document.createElement("button"); cell.type = "button"; cell.className = "blog-img-cell";
      const img = document.createElement("img"); const th = it.thumbnails && it.thumbnails[0];
      img.src = th && ((th.medium && th.medium.url) || (th.small && th.small.url)) || ""; img.alt = it.name;
      cell.appendChild(img); cell.onclick = () => {
        blogInsertAtCursor(forumPickerTarget, "\n\n![](images/" + it.name + ")\n\n");
        forumAutoGrowEditor(forumPickerTarget);
      };
      els.forumImgPickerGrid.appendChild(cell);
  });
  els.forumImgPickerPageInfo.textContent = "第 " + (forumPickerPage + 1) + " / " + pages + " 页";
  els.forumImgPickerPrev.disabled = forumPickerPage === 0;
  els.forumImgPickerNext.disabled = forumPickerPage >= pages - 1;
  els.forumImgPickerPager.classList.toggle("hidden", pages <= 1);
}

async function forumDeletePost(id) {
  const post = forumCurPosts.find((p) => p.id === id);
  const topic = forumTopics.find((t) => t.id === forumCurTopicId);
  if (!post || !topic || forumIsProtectedPost(post) || !forumIsAuthor(post.author)) return;
  if (forumCannotDeleteReplies(topic)) {
    setStatus("该主题的回复不能删除。", "warn", 3000);
    return;
  }
  const chronological = forumCurPosts.slice().sort((a, b) => String(a.created || "").localeCompare(String(b.created || "")));
  if (chronological[0] && chronological[0].id === id) return;
  if (!confirm("确定删除这条回复吗？")) return;
  try {
    const token = await getToken();
    await forumResolveFolder(token);
    await forumMutateTopic(token, topic, (posts) => posts.filter((p) => p.id !== id));
    topic.postCount = forumCurPosts.length;
    topic.lastUpdated = new Date().toISOString();
    forumTopics.sort(forumCmp);
    await forumWriteIndex(token);
    await forumRenderPosts(token);
    forumRenderList();
    setStatus("回复已删除。", "ok", 2000);
  } catch (e) {
    setStatus("删除回复失败：" + (e.message || e), "error");
  }
}

// ---- reply ---------------------------------------------------------------
async function forumReply() {
  await waitForPendingVideoUploads(els.forumReplyInput);
  const content = els.forumReplyInput.value.trim();
  if (!content) { setStatus("请填写回复内容。", "warn"); els.forumReplyInput.focus(); return; }
  const topicId = forumCurTopicId;
  if (!topicId) return;
  const editId = els.forumEditPostId.value;
  let post = null;
  els.forumReplyBtn.disabled = true;
  try {
    setStatus("正在发表回复…");
    const token = await getToken();
    await forumResolveFolder(token);
    const author = (account && (account.name || account.username)) || "";
    const topic = forumTopics.find((t) => t.id === topicId);
    if (!topic || forumCurTopicId !== topicId) throw new Error("当前主题已变化，请重新发表回复。");
    if (editId) {
      const existing = forumCurPosts.find((p) => p.id === editId);
      if (!existing || forumIsProtectedPost(existing) || !forumIsAuthor(existing.author)) throw new Error("无权编辑该回复。");
      const modified = new Date().toISOString();
      await forumMutateTopic(token, topic, (posts) => posts.map((p) =>
        p.id === editId ? Object.assign({}, p, { content, modified }) : p));
      topic.lastUpdated = modified;
    } else {
      post = { id: "p" + Date.now(), author, content, created: new Date().toISOString() };
      forumCurPosts.push(post);
      // Merge into the latest server copy instead of writing our cached posts,
      // which may be stale (e.g. a pending video that has finished meanwhile).
      await forumAppendPost(token, topic, post);
      topic.lastUpdated = post.created;
    }
    if (topic) {
      topic.postCount = forumCurPosts.length;
    }
    forumTopics.sort(forumCmp);
    await forumWriteIndex(token);
    const targetId = editId || post.id;
    if (forumCurTopicId !== topicId) return;
    // Show the reply and scroll to it immediately; video job binding and the
    // GitHub dispatch run in the background so they never delay the jump.
    history.replaceState(null, "", deepLinkUrl("forum", topicId));
    forumResetReplyEditor();
    forumPostPage = forumPageForPost(targetId);
    await forumRenderPosts(token);
    scrollToRenderedItem(`[data-post-id="${CSS.escape(targetId)}"]`);
    forumRenderList();
    setStatus(editId ? "回复已更新。" : "已回复。", "ok", 2000);
    const videoJobIds = blogVideoPendingIds(content);
    if (videoJobIds.length) {
      bindAndDispatchVideoJobs(token, content, {
        kind: "forum-post", path: "forum/" + topicId + ".json", topicId, id: targetId,
      }).catch((e) => {
        console.warn("video job submit:", e);
        if (mode === "blog" && forumCurTopicId === topicId) {
          setStatus("内容已保存，但视频转码任务提交失败，请稍后重试保存。", "warn", 6000);
        }
      });
    }
  } catch (e) {
    if (post) forumCurPosts = forumCurPosts.filter((p) => p.id !== post.id);
    setStatus("回复失败：" + (e.message || e), "error");
  } finally {
    els.forumReplyBtn.disabled = false;
  }
}

// ---- delete topic ---------------------------------------------------------
async function forumDeleteTopic() {
  const topic = forumTopics.find((t) => t.id === forumCurTopicId);
  if (!topic) return;
  if (forumCannotDeleteTopic(topic)) {
    setStatus("该主题已保护，不能手动删除。", "warn", 4000);
    return;
  }
  if (!confirm("确定删除该主题吗？\n「" + (topic.title || "") + "」\n（其下所有回帖将一并删除）")) return;
  try {
    setStatus("正在删除…");
    const token = await getToken();
    await forumResolveFolder(token);
    forumTopics = forumTopics.filter((t) => t.id !== topic.id);
    await forumWriteIndex(token);
    await fetch(`${forumDriveBase}:/${forumEncPath("forum/" + topic.id + ".json")}`, {
      method: "DELETE", headers: { Authorization: "Bearer " + token },
    });
    forumCurTopicId = null;
    forumCurPosts = [];
    forumCurEtag = null;
    clearDeepLink();
    forumRenderList();
    forumSwitchTab("list");
    setStatus("已删除。", "ok", 2500);
  } catch (e) {
    setStatus("删除失败：" + (e.message || e), "error");
  }
}

// ---- wiring --------------------------------------------------------------
function forumWireEvents() {
  els.blogTabForumBtn.onclick = async () => { blogCapturePosition(blogActiveSection()); clearDeepLink(); blogSwitchTab("forum"); await forumLoad(); blogRestorePosition("forum"); };
  els.forumNewTopicBtn.onclick = () => forumNewTopic();
  els.forumSearch.addEventListener("input", () => { forumListPage = 0; forumSearchText = els.forumSearch.value; forumRenderList(); });
  els.forumClearFilterBtn.onclick = () => {
    forumListPage = 0; forumSearchText = ""; els.forumSearch.value = ""; forumRenderList();
  };
  const goForumPage = () => {
    const q = forumSearchText.trim().toLowerCase();
    const total = forumTopics.filter((t) => !q || (t.title || "").toLowerCase().includes(q)).length;
    const pages = Math.max(1, Math.ceil(total / FORUM_LIST_PAGE_SIZE));
    const wanted = Math.floor(Number(els.forumListPageInput.value));
    if (!isFinite(wanted)) return;
    forumListPage = Math.max(0, Math.min(pages - 1, wanted - 1)); forumRenderList();
  };
  els.forumListFirst.onclick = () => { forumListPage = 0; forumRenderList(); };
  els.forumListPrev.onclick = () => { forumListPage--; forumRenderList(); };
  els.forumListNext.onclick = () => { forumListPage++; forumRenderList(); };
  els.forumListLast.onclick = () => { forumListPage = Number(els.forumListPageInput.max || 1) - 1; forumRenderList(); };
  els.forumListGo.onclick = goForumPage;
  els.forumListPageInput.addEventListener("keydown", (e) => { if (e.key === "Enter") goForumPage(); });
  const goForumPostPage = async () => {
    const wanted = Math.floor(Number(els.forumPostPageInput.value));
    if (!isFinite(wanted)) return;
    const pages = Number(els.forumPostPageInput.max || 1);
    forumPostPage = Math.max(0, Math.min(pages - 1, wanted - 1));
    await forumRenderPosts(await getToken());
    els.forumPosts.scrollIntoView({ block: "start", behavior: "smooth" });
  };
  els.forumPostFirst.onclick = async () => { forumPostPage = 0; await forumRenderPosts(await getToken()); els.forumPosts.scrollIntoView({ block: "start", behavior: "smooth" }); };
  els.forumPostPrev.onclick = async () => { forumPostPage--; await forumRenderPosts(await getToken()); els.forumPosts.scrollIntoView({ block: "start", behavior: "smooth" }); };
  els.forumPostNext.onclick = async () => { forumPostPage++; await forumRenderPosts(await getToken()); els.forumPosts.scrollIntoView({ block: "start", behavior: "smooth" }); };
  els.forumPostLast.onclick = async () => { forumPostPage = Number(els.forumPostPageInput.max || 1) - 1; await forumRenderPosts(await getToken()); els.forumPosts.scrollIntoView({ block: "start", behavior: "smooth" }); };
  els.forumPostGo.onclick = goForumPostPage;
  els.forumPostPageInput.addEventListener("keydown", (e) => { if (e.key === "Enter") goForumPostPage(); });
  els.forumSaveBtn.onclick = () => forumSaveTopic();
  els.forumCancelBtn.onclick = () => forumCancelTopicEdit();
  els.forumBackBtn.onclick = () => { blogCapturePosition("forum"); forumReturnToList(); };
  els.forumShareBtn.onclick = () => {
    const topic = forumTopics.find((t) => t.id === forumCurTopicId);
    if (topic) sharePrivateLink("forum", topic.id, topic.title || "贴吧主题");
  };
  els.forumEditBtn.onclick = () => forumEditTopic();
  els.forumDeleteBtn.onclick = () => forumDeleteTopic();
  els.forumReplyBtn.onclick = () => forumReply();
  els.forumReplyCancelBtn.onclick = () => forumResetReplyEditor();
  els.forumReplyInput.addEventListener("input", () => forumAutoGrowEditor(els.forumReplyInput));
  els.forumBodyInput.addEventListener("input", () => forumAutoGrowEditor(els.forumBodyInput));
  document.querySelectorAll(".forum-md-toolbar").forEach((toolbar) => toolbar.addEventListener("click", (e) => {
    const btn = e.target.closest(".md-btn");
    const target = document.getElementById(toolbar.dataset.target);
    if (btn && btn.dataset.md && target) { blogMdAction(btn.dataset.md, target); forumAutoGrowEditor(target); }
  }));
  els.forumTopicImageInput.onchange = () => forumUploadImages(els.forumTopicImageInput.files, els.forumBodyInput, els.forumTopicImageInput, els.forumTopicImageHint);
  els.forumReplyImageInput.onchange = () => forumUploadImages(els.forumReplyImageInput.files, els.forumReplyInput, els.forumReplyImageInput, els.forumReplyImageHint);
  els.forumTopicPickBtn.onclick = () => forumOpenImagePicker(els.forumBodyInput);
  els.forumReplyPickBtn.onclick = () => forumOpenImagePicker(els.forumReplyInput);
  els.forumTopicAudioInput.onchange = () => uploadAudioFiles(els.forumTopicAudioInput.files, els.forumBodyInput, els.forumTopicAudioInput, els.forumTopicAudioHint);
  els.forumReplyAudioInput.onchange = () => uploadAudioFiles(els.forumReplyAudioInput.files, els.forumReplyInput, els.forumReplyAudioInput, els.forumReplyAudioHint);
  els.forumTopicAudioPickBtn.onclick = () => openAudioPicker(els.forumBodyInput);
  els.forumReplyAudioPickBtn.onclick = () => openAudioPicker(els.forumReplyInput);
  els.forumTopicVideoInput.onchange = () => uploadVideoFiles(els.forumTopicVideoInput.files, els.forumBodyInput, els.forumTopicVideoInput, els.forumTopicVideoHint);
  els.forumReplyVideoInput.onchange = () => uploadVideoFiles(els.forumReplyVideoInput.files, els.forumReplyInput, els.forumReplyVideoInput, els.forumReplyVideoHint);
  els.forumTopicVideoPickBtn.onclick = () => openVideoPicker(els.forumBodyInput);
  els.forumReplyVideoPickBtn.onclick = () => openVideoPicker(els.forumReplyInput);
  els.audioPickerClose.onclick = () => els.audioPicker.classList.add("hidden");
  els.videoPickerClose.onclick = () => els.videoPicker.classList.add("hidden");
  els.forumImgPickerClose.onclick = () => els.forumImgPicker.classList.add("hidden");
  els.forumImgPickerPrev.onclick = () => { forumPickerPage--; forumRenderImagePickerPage(); };
  els.forumImgPickerNext.onclick = () => { forumPickerPage++; forumRenderImagePickerPage(); };
  els.forumReplyInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) forumReply();
  });
}

/* ========================================================================= *
 *                    旅行地图 (travel*)  —  腾讯地图 + 记录                     *
 *   Records live in the shared OtherTracker folder (EXTRA_FOLDER_SHARE_URL)  *
 *   as travel.json:  { records: [...], wishlist: [...],                       *
 *   customPeople: [name, ...] }. The map                                     *
 *   is Tencent Map GL JS. customPeople is the shared pool of extra people    *
 *   (besides Nathan/Celine/Cloud) remembered across the family.              *
 * ========================================================================= */
let travelDriveBase = "";
let travelRecords = [];        // travel.json records
let travelWishlist = [];       // travel.json wishlist
let travelCustomPeople = [];   // travel.json customPeople (shared extra people)
let travelEtag = null;
let travelLoaded = false;
let travelMapObj = null;       // TMap.Map instance
let travelMarkerLayer = null;  // TMap.MultiMarker layer
let travelInfoWindow = null;   // currently open info window
let travelMapInited = false;   // map + script ready
let travelMapInitPromise = null;
let travelPickedCoords = null; // {lat, lng} from the latest map click
let travelMarkerClickAt = 0;
let travelIgnoreMapClickUntil = 0;
let travelSuggestionService = null;
let travelPlaceResults = [];
let travelSelectedPlace = null;
let travelSearchMarkerLayer = null;
let travelPlaceRequestId = 0;
let travelPlaceSearchInFlight = 0;
let travelPlaceQuotaExceeded = false;
let travelConvertWishlistId = "";
let travelHighlightId = "";
let travelPendingBlogId = "";
let travelEndDateAuto = true;    // end date follows start date until user edits it
const travelPlaceCache = new Map();
const TRAVEL_INITIAL_CENTER = { lat: 31.2, lng: 121.5 };
const TRAVEL_INITIAL_ZOOM = 5;

const TRAVEL_FAMILY = ["Nathan Zhu", "Celine Rao", "Cloud Zhu"];
function travelCleanCustomPeople(values) {
  return (Array.isArray(values) ? values : []).map(travelNormalizeName)
    .filter((name, index, all) => name && !TRAVEL_FAMILY.includes(name) && all.indexOf(name) === index);
}
function travelPeoplePool() {
  return TRAVEL_FAMILY.concat(travelCleanCustomPeople(travelCustomPeople));
}

// Names in the CSV look like "Nathan Zhu CN" — strip a trailing 2-letter
// country suffix for display/filtering so form checkboxes ("Nathan Zhu") match.
function travelNormalizeName(n) {
  return (n || "").trim().replace(/\s+[A-Za-z]{2}$/, "");
}
function travelPeopleOf(r) {
  return (r && Array.isArray(r.people) ? r.people : []).map(travelNormalizeName).filter(Boolean);
}
// End date defaults to the start date (legacy records had no endDate).
function travelEndDate(r) {
  if (!r) return "";
  return String(r.endDate || r.date || "");
}
// Household spending records whose top-level category is 旅游度假 within [start, end].
function travelTripSpendRecords(list, start, end) {
  const from = String(start || ""), to = String(end || start || "");
  if (!from) return [];
  return (list || []).filter((rec) => {
    if (!rec || rec.i_cat !== "旅游度假") return false;
    const d = String(rec.date || "");
    return d >= from && d <= to;
  }).sort((a, b) => String(a.date || "").localeCompare(String(b.date || "")));
}
// Aggregate trip spend records by a category field (ii_cat or iii_cat), desc by amount.
function travelSpendSlices(records, field) {
  const map = {};
  const names = [];
  (records || []).forEach((rec) => {
    const raw = String((rec && rec[field]) || "").trim();
    const name = raw || "(未分类)";
    if (!Object.prototype.hasOwnProperty.call(map, name)) { map[name] = 0; names.push(name); }
    map[name] += Number(rec && rec.amount) || 0;
  });
  return names
    .map((name) => ({ name, val: map[name] }))
    .sort((a, b) => (b.val - a.val) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}
// Sum household spending whose top-level category is 旅游度假 within [start, end].
function travelTripSpend(list, start, end) {
  return travelTripSpendRecords(list, start, end)
    .reduce((total, rec) => total + (Number(rec.amount) || 0), 0);
}
function travelCmp(a, b) {
  if ((a.date || "") !== (b.date || "")) return (b.date || "") < (a.date || "") ? -1 : 1;
  return (b.title || "") < (a.title || "") ? -1 : 1;
}
function travelWishStatus(value) {
  return ["idea", "planned", "done"].includes(value) ? value : "idea";
}
function travelWishStatusLabel(value) {
  return { idea: "想去", planned: "计划中", done: "已实现" }[travelWishStatus(value)];
}
function travelWishPriority(value) {
  return Math.min(3, Math.max(1, Math.round(Number(value) || 1)));
}
function travelWishCmp(a, b) {
  const order = { planned: 0, idea: 1, done: 2 };
  const statusDiff = order[travelWishStatus(a.status)] - order[travelWishStatus(b.status)];
  if (statusDiff) return statusDiff;
  const priorityDiff = travelWishPriority(b.priority) - travelWishPriority(a.priority);
  if (priorityDiff) return priorityDiff;
  return String(b.modified || b.createdAt || "").localeCompare(String(a.modified || a.createdAt || ""));
}

// ---- folder + file addressing (OtherTracker folder) -----------------------
async function travelResolveFolder(token) {
  if (travelDriveBase) return;
  const sid = encodeShareUrl(TRAVEL_FOLDER_SHARE_URL);
  const res = await fetch(
    `${GRAPH}/shares/${sid}/driveItem?$select=id,parentReference`,
    { headers: { Authorization: "Bearer " + token } }
  );
  if (!res.ok) throw new Error("无法访问 OtherTracker 文件夹：" + res.status + " " + (await res.text()));
  const item = await res.json();
  const driveId = item.parentReference && item.parentReference.driveId;
  travelDriveBase = `${GRAPH}/drives/${driveId}/items/${item.id}`;
}
function travelEncPath(p) { return p.split("/").map(encodeURIComponent).join("/"); }
function travelContentUrl(path) { return `${travelDriveBase}:/${travelEncPath(path)}:/content`; }

// ---- travel.json read/write (eTag optimistic concurrency) ----------------
async function travelRead(token) {
  const res = await fetch(travelContentUrl(TRAVEL_RECORDS_FILE), { headers: { Authorization: "Bearer " + token } });
  if (res.status === 404) return { records: [], wishlist: [], customPeople: [], etag: null };
  if (!res.ok) throw new Error("载入旅行数据失败：" + res.status);
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  const records = (data && Array.isArray(data.records)) ? data.records : [];
  const wishlist = (data && Array.isArray(data.wishlist)) ? data.wishlist : [];
  const customPeople = travelCleanCustomPeople(data && data.customPeople);
  return { records, wishlist, customPeople, etag: res.headers.get("ETag") };
}
async function travelWrite(token) {
  for (let attempt = 0; attempt < 4; attempt++) {
    travelCustomPeople = travelCleanCustomPeople(travelCustomPeople);
    const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
    if (travelEtag) headers["If-Match"] = travelEtag;
    const res = await fetch(travelContentUrl(TRAVEL_RECORDS_FILE), {
      method: "PUT", headers, body: "\uFEFF" + JSON.stringify({ records: travelRecords, wishlist: travelWishlist, customPeople: travelCustomPeople }),
    });
    if (res.ok) { const it = await res.json(); travelEtag = it.eTag; return; }
    if (res.status === 412) { // merge by id, keep our edits
      const fresh = await travelRead(token);
      const byId = {}; fresh.records.forEach((r) => { byId[r.id] = r; });
      travelRecords.forEach((r) => { byId[r.id] = r; });
      travelRecords = Object.values(byId).sort(travelCmp);
      const wishById = {}; fresh.wishlist.forEach((r) => { wishById[r.id] = r; });
      travelWishlist.forEach((r) => { wishById[r.id] = r; });
      travelWishlist = Object.values(wishById).sort(travelWishCmp);
      travelCustomPeople = travelCleanCustomPeople(
        travelCustomPeople.concat(fresh.customPeople || []));
      travelEtag = fresh.etag;
      continue;
    }
    throw new Error("保存旅行数据失败：" + res.status + " " + (await res.text()));
  }
  throw new Error("保存旅行数据冲突，重试多次仍失败。");
}

// ---- load ----------------------------------------------------------------
async function travelLoad(force) {
  if (travelLoaded && !force) return;
  setStatus("正在载入旅行数据…");
  const token = await getToken();
  await travelResolveFolder(token);
  const data = await travelRead(token);
  travelRecords = data.records.slice().sort(travelCmp);
  travelWishlist = data.wishlist.slice().sort(travelWishCmp);
  travelCustomPeople = travelCleanCustomPeople(data.customPeople);
  travelEtag = data.etag;
  travelLoaded = true;
  // One-time backfill: legacy records without endDate default it to the start date.
  if (travelRecords.some((r) => r && !r.endDate)) {
    travelRecords.forEach((r) => { if (r && !r.endDate) r.endDate = r.date || ""; });
    try { await travelWrite(token); } catch (e) { console.warn("travel endDate backfill:", e); }
  }
  travelRenderPersonFilter();
  travelRenderList();
  travelRenderWishlist();
  travelRenderMarkers();
  travelEnsureMap();
  setStatus(`已载入 ${travelRecords.length} 条旅行记录、${travelWishlist.length} 个心愿。`, "ok", 2000);
}

// ---- person filter -------------------------------------------------------
function travelRenderPersonFilter() {
  const selected = els.travelPersonFilter.value || "__all__";
  const names = {};
  travelRecords.forEach((r) => travelPeopleOf(r).forEach((n) => { names[n] = true; }));
  const opts = Object.keys(names).sort();
  els.travelPersonFilter.innerHTML = "";
  const all = document.createElement("option");
  all.value = "__all__"; all.textContent = "全部";
  els.travelPersonFilter.appendChild(all);
  opts.forEach((n) => {
    const o = document.createElement("option");
    o.value = n; o.textContent = n;
    els.travelPersonFilter.appendChild(o);
  });
  els.travelPersonFilter.value = opts.includes(selected) ? selected : "__all__";
}

async function forumMutateTopic(token, topic, mutate) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const fresh = await forumReadTopic(token, topic.id);
    const posts = fresh.posts.slice();
    const next = mutate(posts);
    const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
    if (fresh.etag) headers["If-Match"] = fresh.etag;
    const res = await fetch(forumContentUrl("forum/" + topic.id + ".json"), {
      method: "PUT", headers, body: "\uFEFF" + JSON.stringify({ topic, posts: next }),
    });
    if (res.ok) {
      forumCurPosts = next;
      forumCurEtag = (await res.json()).eTag || null;
      return;
    }
    if (res.status === 412) continue;
    throw new Error("保存主题失败：" + res.status + " " + (await res.text()));
  }
  throw new Error("保存主题冲突，重试多次仍失败。");
}

// ---- list rendering ------------------------------------------------------
// Resolve a travel record's linked blog post. Returns null if none, or
// { deleted: true } when the link points at a post that no longer exists.
function travelBlogLink(r) {
  const id = r && r.blogId;
  if (!id) return null;
  const post = blogPosts.find((p) => p.id === id);
  if (post) return { id, title: post.title || "(无标题)", deleted: false };
  if (blogLoaded) return { id, title: "（文章已删除）", deleted: true };
  return { id, title: r.blogTitle || id, deleted: false };
}

function travelRenderList() {
  const q = (els.travelSearch.value || "").trim().toLowerCase();
  const list = travelRecords.filter((r) => {
    if (!q) return true;
    const blog = travelBlogLink(r);
    return ((r.title || "") + " " + (r.remark || "") + " " + (blog ? blog.title : ""))
      .toLowerCase().includes(q);
  });
  els.travelListCount.textContent = "共 " + list.length + " 条";
  const tbody = els.travelTableBody;
  tbody.innerHTML = "";
  els.travelListEmpty.classList.toggle("hidden", list.length > 0);
  const hlId = travelHighlightId;
  list.forEach((r) => {
    const tr = document.createElement("tr");
    tr.dataset.travelId = r.id;
    tr.className = "travel-row-clickable" + (r.id === hlId ? " travel-row-highlight" : "");
    tr.onclick = () => travelOpenDetail(r.id);
    const td = (t) => { const c = document.createElement("td"); c.textContent = t; return c; };
    tr.appendChild(td(r.date || ""));
    tr.appendChild(td(r.title || ""));
    tr.appendChild(td(travelPeopleOf(r).join(", ")));
    const remark = r.remark || "";
    const remarkCell = document.createElement("td");
    const remarkText = document.createElement("span");
    remarkText.className = "travel-remark-text";
    remarkText.textContent = remark;
    remarkText.title = remark;
    remarkCell.appendChild(remarkText);
    tr.appendChild(remarkCell);
    // Linked blog post (title truncated; click opens the article).
    const blogCell = document.createElement("td");
    const blog = travelBlogLink(r);
    if (blog) {
      if (blog.deleted) {
        const span = document.createElement("span");
        span.className = "travel-blog-link travel-blog-missing";
        span.textContent = blog.title;
        span.title = blog.title;
        blogCell.appendChild(span);
      } else {
        const link = document.createElement("button");
        link.type = "button";
        link.className = "travel-blog-link";
        link.textContent = blog.title;
        link.title = blog.title;
        link.onclick = () => travelOpenBlog(blog.id);
        blogCell.appendChild(link);
      }
    } else {
      blogCell.textContent = "—";
    }
    tr.appendChild(blogCell);
    const ops = document.createElement("td");
    const editBtn = document.createElement("button");
    editBtn.type = "button"; editBtn.className = "btn btn-ghost btn-mini";
    editBtn.textContent = "编辑"; editBtn.onclick = (e) => { e.stopPropagation(); travelEdit(r.id); };
    const delBtn = document.createElement("button");
    delBtn.type = "button"; delBtn.className = "btn btn-danger btn-mini";
    delBtn.textContent = "删除"; delBtn.onclick = (e) => { e.stopPropagation(); travelDelete(r.id); };
    ops.appendChild(editBtn); ops.appendChild(document.createTextNode(" ")); ops.appendChild(delBtn);
    tr.appendChild(ops);
    tbody.appendChild(tr);
  });
  // Refresh linked post titles once the blog index arrives.
  travelEnsureBlogIndex();
}

async function travelOpenBlog(id) {
  if (!id) return;
  try {
    await setMode("blog");
    await blogLoad();
    await blogOpen(id, true);
  } catch (e) {
    setStatus("打开文章失败：" + (e.message || e), "error");
  }
}

// Lazily load the blog index for the 关联博文 dropdown and list titles.
function travelEnsureBlogIndex() {
  if (blogLoaded) { travelRenderBlogOptions(); return; }
  if (!account) return;
  blogLoad().then(() => { travelRenderBlogOptions(); travelRenderList(); })
    .catch((e) => console.warn("travel blog index:", e));
}
function travelRenderBlogOptions() {
  const sel = els.travelBlogSelect;
  if (!sel) return;
  const current = sel.value || travelPendingBlogId || "";
  sel.innerHTML = "";
  const none = document.createElement("option");
  none.value = ""; none.textContent = "不关联";
  sel.appendChild(none);
  const posts = blogPosts.slice().sort(blogCmp);
  posts.forEach((p) => {
    const o = document.createElement("option");
    o.value = p.id;
    o.textContent = (p.title || "(无标题)") + (p.date ? "（" + p.date + "）" : "");
    sel.appendChild(o);
  });
  if (current && !posts.some((p) => p.id === current)) {
    const o = document.createElement("option");
    o.value = current; o.textContent = "（文章已删除）";
    sel.appendChild(o);
  }
  sel.value = current;
}

// ---- map (Tencent GL JS) -------------------------------------------------
let travelMapScriptPromise = null;
function travelLoadMapScript() {
  if (window.TMap) return Promise.resolve();
  if (travelMapScriptPromise) return travelMapScriptPromise;
  travelMapScriptPromise = new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = TENCENT_MAP_LIB_URL + encodeURIComponent(TENCENT_MAP_KEY);
    s.async = true;
    s.onload = resolve;
    s.onerror = () => reject(new Error("腾讯地图脚本加载失败（检查网络或 Key）"));
    document.head.appendChild(s);
  });
  return travelMapScriptPromise;
}

async function travelEnsureMap() {
  if (travelMapInited) return;
  if (travelMapInitPromise) return travelMapInitPromise;
  travelMapInitPromise = travelInitMap();
  try { await travelMapInitPromise; }
  finally { travelMapInitPromise = null; }
}

async function travelInitMap() {
  if (!TENCENT_MAP_KEY || TENCENT_MAP_KEY.startsWith("PASTE-")) {
    els.travelMapEmpty.classList.remove("hidden");
    els.travelMapEmpty.textContent = "请先在 app.js 配置 TENCENT_MAP_KEY（腾讯地图开发者 key）。";
    return;
  }
  try {
    await travelLoadMapScript();
  } catch (e) {
    els.travelMapEmpty.classList.remove("hidden");
    els.travelMapEmpty.textContent = "加载腾讯地图失败：" + (e.message || e);
    return;
  }
  els.travelMapEmpty.classList.add("hidden");
  travelMapObj = new TMap.Map(els.travelMap, {
    center: new TMap.LatLng(TRAVEL_INITIAL_CENTER.lat, TRAVEL_INITIAL_CENTER.lng),
    zoom: TRAVEL_INITIAL_ZOOM,
    viewMode: "2D",
  });
  travelSuggestionService = new TMap.service.Suggestion({ pageSize: 8 });
  travelMapObj.removeControl(TMap.constants.DEFAULT_CONTROL_ID.ROTATION);
  travelMapObj.on("click", (e) => {
    if (Date.now() < travelIgnoreMapClickUntil) return;
    if (Date.now() - travelMarkerClickAt < 500) return;
    const ll = travelLL(e.latLng);
    if (travelInfoWindow) travelInfoWindow.close();
    travelClearPlaceSearch(true);
    travelShowCoords(ll.lat, ll.lng);
  });
  window.addEventListener("resize", () => { if (travelMapObj) travelMapObj.resize(); });
  travelMapInited = true;
  travelMapObj.resize();
  travelShowCoords(null);
  travelRenderMarkers();
}

function travelClearSearchMarker() {
  if (!travelSearchMarkerLayer) return;
  const ids = travelSearchMarkerLayer.getGeometries().map((geometry) => geometry.id);
  if (ids.length) travelSearchMarkerLayer.remove(ids);
}

function travelShowSearchMarker(lat, lng) {
  if (!travelMapObj || typeof TMap === "undefined") return;
  const geometry = [{ id: "travel-search", styleId: "search", position: new TMap.LatLng(lat, lng) }];
  if (!travelSearchMarkerLayer) {
    travelSearchMarkerLayer = new TMap.MultiMarker({
      map: travelMapObj,
      isStopPropagation: true,
      styles: {
        search: new TMap.MarkerStyle({
          width: 32, height: 44, anchor: { x: 16, y: 44 }, src: TRAVEL_SEARCH_MARKER_SRC,
        }),
      },
      geometries: geometry,
    });
    if (travelSearchMarkerLayer.setStopPropagation) travelSearchMarkerLayer.setStopPropagation(true);
  } else {
    travelClearSearchMarker();
    travelSearchMarkerLayer.add(geometry);
  }
}

function travelClearPlaceSearch(clearInput) {
  travelPlaceRequestId++;
  travelPlaceSearchInFlight = 0;
  travelPlaceResults = [];
  travelSelectedPlace = null;
  els.travelPlaceResults.innerHTML = "";
  els.travelPlaceResults.classList.add("hidden");
  els.travelPlaceStatus.textContent = "";
  els.travelPlaceClearBtn.classList.add("hidden");
  if (clearInput) els.travelPlaceSearch.value = "";
  travelClearSearchMarker();
  els.travelCoordPlaceRow.classList.add("hidden");
  els.travelCoordPlace.textContent = "—";
  els.travelPlaceSearchBtn.disabled = false;
}

function travelResetPlaceSearch() {
  travelClearPlaceSearch(true);
  travelShowCoords(null);
  if (travelInfoWindow) { travelInfoWindow.close(); travelInfoWindow = null; }
  els.travelPersonFilter.value = "__all__";
  travelRenderMarkers();
  if (!travelMapObj || typeof TMap === "undefined") return;
  const center = new TMap.LatLng(TRAVEL_INITIAL_CENTER.lat, TRAVEL_INITIAL_CENTER.lng);
  travelMapObj.resize();
  travelMapObj.setCenter(center);
  travelMapObj.setZoom(TRAVEL_INITIAL_ZOOM);
  if (travelMapObj.panTo) travelMapObj.panTo(center, { duration: 350 });
  if (travelMapObj.zoomTo) travelMapObj.zoomTo(TRAVEL_INITIAL_ZOOM, { duration: 350 });
}

function travelRenderPlaceResults(rows) {
  els.travelPlaceResults.innerHTML = "";
  rows.forEach((place, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "travel-place-result";
    button.setAttribute("role", "option");
    const title = document.createElement("strong");
    title.textContent = place.title || place.name || "未命名地点";
    const address = document.createElement("span");
    address.textContent = [place.city, place.address].filter(Boolean).join(" · ");
    button.appendChild(title); button.appendChild(address);
    const stop = (event) => {
      travelIgnoreMapClickUntil = Date.now() + 1500;
      event.stopPropagation();
    };
    button.addEventListener("pointerdown", stop);
    button.addEventListener("touchstart", stop, { passive: true });
    button.addEventListener("mousedown", stop);
    button.onclick = (event) => {
      event.preventDefault(); event.stopPropagation();
      travelSelectPlace(index);
    };
    els.travelPlaceResults.appendChild(button);
  });
  els.travelPlaceResults.classList.toggle("hidden", rows.length === 0);
}

function travelSelectPlace(index) {
  const place = travelPlaceResults[index];
  if (!place || !place.location) return;
  const coords = travelLL(place.location);
  if (!isFinite(coords.lat) || !isFinite(coords.lng)) return;
  travelSelectedPlace = {
    title: place.title || place.name || "",
    address: place.address || "",
    city: place.city || "",
    lat: coords.lat, lng: coords.lng,
  };
  travelIgnoreMapClickUntil = Date.now() + 1500;
  travelMarkerClickAt = Date.now();
  els.travelPlaceSearch.value = travelSelectedPlace.title;
  els.travelPlaceResults.classList.add("hidden");
  els.travelPlaceStatus.textContent = "正在定位到：" + travelSelectedPlace.title;
  els.travelPlaceClearBtn.classList.remove("hidden");
  travelShowCoords(coords.lat, coords.lng);
  els.travelCoordPlace.textContent = travelSelectedPlace.title || "—";
  els.travelCoordPlaceRow.classList.toggle("hidden", !travelSelectedPlace.title);
  els.travelMap.scrollIntoView({ block: "center", behavior: "smooth" });
  travelMapObj.resize();
  const center = new TMap.LatLng(coords.lat, coords.lng);
  let markerShown = false;
  const showMarker = () => {
    if (markerShown || travelSelectedPlace == null ||
        travelSelectedPlace.lat !== coords.lat || travelSelectedPlace.lng !== coords.lng) return;
    markerShown = true;
    try { travelShowSearchMarker(coords.lat, coords.lng); }
    catch (e) { console.warn("travel search marker:", e); }
    els.travelPlaceStatus.textContent = "已定位到：" + [travelSelectedPlace.title, travelSelectedPlace.address]
      .filter(Boolean).join(" · ");
  };
  if (travelMapObj.once) travelMapObj.once("idle", showMarker);
  travelMapObj.setCenter(center);
  travelMapObj.setZoom(16);
  if (travelMapObj.panTo) travelMapObj.panTo(center, { duration: 350 });
  if (travelMapObj.zoomTo) travelMapObj.zoomTo(16, { duration: 350 });
  setTimeout(showMarker, 900);
}

async function travelSearchPlaces() {
  const keyword = (els.travelPlaceSearch.value || "").trim();
  if (!keyword) { setStatus("请输入要搜索的地图位置。", "warn", 2000); return; }
  if (travelPlaceQuotaExceeded) {
    els.travelPlaceStatus.textContent = "腾讯地图地点搜索今日额度已用完，请明日再试；地图点击取坐标仍可使用。";
    return;
  }
  if (travelPlaceSearchInFlight) {
    els.travelPlaceStatus.textContent = "地点搜索正在进行，请稍候。";
    return;
  }
  const cacheKey = keyword.toLocaleLowerCase("zh-CN");
  if (travelPlaceCache.has(cacheKey)) {
    travelPlaceResults = travelPlaceCache.get(cacheKey);
    travelRenderPlaceResults(travelPlaceResults);
    els.travelPlaceStatus.textContent = travelPlaceResults.length
      ? `找到 ${travelPlaceResults.length} 个地图位置，请选择（缓存）。` : "没有找到匹配的地图位置（缓存）。";
    els.travelPlaceClearBtn.classList.remove("hidden");
    return;
  }
  const requestId = ++travelPlaceRequestId;
  travelPlaceSearchInFlight = requestId;
  els.travelPlaceSearchBtn.disabled = true;
  els.travelPlaceStatus.textContent = "正在搜索地图位置…";
  try {
    await travelEnsureMap();
    if (!travelSuggestionService) {
      throw new Error("地点搜索服务尚未加载，请检查腾讯地图 Key 权限。");
    }
    const response = await travelSuggestionService.getSuggestions({
      keyword,
      location: travelMapObj && travelMapObj.getCenter ? travelMapObj.getCenter() : undefined,
    });
    if (requestId !== travelPlaceRequestId) return;
    travelPlaceResults = (response && Array.isArray(response.data) ? response.data : []).slice(0, 8);
    travelPlaceCache.set(cacheKey, travelPlaceResults);
    travelRenderPlaceResults(travelPlaceResults);
    els.travelPlaceStatus.textContent = travelPlaceResults.length
      ? `找到 ${travelPlaceResults.length} 个地图位置，请选择。` : "没有找到匹配的地图位置。";
    els.travelPlaceClearBtn.classList.remove("hidden");
  } catch (e) {
    const status = Number(e && (e.status || e.code));
    if (status === 121 || /调用量|额度|quota/i.test(String(e && (e.message || e)))) {
      travelPlaceQuotaExceeded = true;
    }
    if (requestId !== travelPlaceRequestId) return;
    travelPlaceResults = [];
    travelRenderPlaceResults([]);
    if (travelPlaceQuotaExceeded) {
      els.travelPlaceStatus.textContent = "腾讯地图地点搜索今日额度已用完，请明日再试；地图点击取坐标仍可使用。";
    } else {
      els.travelPlaceStatus.textContent = "搜索地图位置失败：" + (e.message || e);
    }
  } finally {
    if (travelPlaceSearchInFlight === requestId) travelPlaceSearchInFlight = 0;
    if (requestId === travelPlaceRequestId) els.travelPlaceSearchBtn.disabled = false;
  }
}

function travelInfoHtml(r) {
  const esc = (s) => (s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const people = travelPeopleOf(r).map(esc).join(", ");
  const remark = r.remark ? "<div style='margin-top:5px;color:#555;overflow-wrap:anywhere;'>" + esc(r.remark) + "</div>" : "";
  return "<div style='width:220px;max-width:70vw;font-size:13px;line-height:1.5;white-space:normal;'>" +
    "<b style='display:block;overflow-wrap:anywhere;'>" + esc(r.title) + "</b>" +
    "<div style='color:#888;font-size:12px;'>" + esc(r.date) + "</div>" +
    (people ? "<div style='color:#888;font-size:12px;overflow-wrap:anywhere;'>" + people + "</div>" : "") +
    remark + "</div>";
}

function travelFilteredRecords() {
  const sel = els.travelPersonFilter.value;
  if (!sel || sel === "__all__") return travelRecords.slice();
  return travelRecords.filter((r) => travelPeopleOf(r).includes(sel));
}

// TMap.LatLng exposes both .lat/.lng properties and getLat()/getLng() methods
// depending on API version — read whichever is available.
function travelLL(ll) {
  return {
    lat: Number(ll.lat != null ? ll.lat : ll.getLat()),
    lng: Number(ll.lng != null ? ll.lng : ll.getLng()),
  };
}

const TRAVEL_MARKER_SRC = "https://mapapi.qq.com/web/lbs/javascriptGL/demo/img/markerDefault.png";
const TRAVEL_SEARCH_MARKER_SRC = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="44" viewBox="0 0 32 44">' +
  '<path fill="#d92d20" stroke="#fff" stroke-width="2" d="M16 1C8.3 1 2 7.3 2 15c0 10.4 14 27 14 27s14-16.6 14-27C30 7.3 23.7 1 16 1z"/>' +
  '<circle cx="16" cy="15" r="5" fill="#fff"/></svg>');
function travelValidCoords(r) {
  const lat = Number(r && r.latitude), lng = Number(r && r.longitude);
  return isFinite(lat) && isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
}

function travelCreateMarkerLayer(geometries) {
  travelMarkerLayer = new TMap.MultiMarker({
    map: travelMapObj,
    isStopPropagation: true,
    styles: {
      default: new TMap.MarkerStyle({
        width: 25, height: 35,
        anchor: { x: 12, y: 35 },
        src: TRAVEL_MARKER_SRC,
      }),
    },
    geometries,
  });
  if (travelMarkerLayer.setStopPropagation) travelMarkerLayer.setStopPropagation(true);
  travelMarkerLayer.on("click", (e) => {
    travelMarkerClickAt = Date.now();
    const g = e.geometry;
    const recordId = (g.properties && g.properties.id) || g.id;
    const r = travelRecords.find((x) => x.id === recordId);
    if (!r) return;
    if (travelInfoWindow) travelInfoWindow.close();
    const pos = g.position ? travelLL(g.position) : {
      lat: Number(r.latitude), lng: Number(r.longitude),
    };
    travelInfoWindow = new TMap.InfoWindow({
      map: travelMapObj,
      position: new TMap.LatLng(pos.lat, pos.lng),
      content: travelInfoHtml(r),
    });
    if (travelInfoWindow.open) travelInfoWindow.open();
  });
}

// ---- wishlist -------------------------------------------------------------
function travelWishFiltered() {
  const q = String(els.travelWishSearch.value || "").trim().toLowerCase();
  const status = els.travelWishStatusFilter.value || "active";
  return travelWishlist.filter((wish) => {
    const wishStatus = travelWishStatus(wish.status);
    if (status === "active" && wishStatus === "done") return false;
    if (!["active", "all"].includes(status) && wishStatus !== status) return false;
    const hay = [wish.title, wish.note, wish.target, travelPeopleOf(wish).join(" ")]
      .join(" ").toLowerCase();
    return !q || hay.includes(q);
  }).sort(travelWishCmp);
}

function travelWishButton(label, className, handler) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className;
  button.textContent = label;
  button.onclick = handler;
  return button;
}

function travelRenderWishlist() {
  if (!els.travelWishList) return;
  const list = travelWishFiltered();
  const activeCount = travelWishlist.filter((wish) => travelWishStatus(wish.status) !== "done").length;
  els.travelWishCount.textContent = `${activeCount} 个未实现 / 共 ${travelWishlist.length} 个`;
  els.travelWishEmpty.classList.toggle("hidden", list.length > 0);
  els.travelWishList.innerHTML = "";
  for (const wish of list) {
    const status = travelWishStatus(wish.status);
    const card = document.createElement("article");
    card.className = "travel-wish-card" + (status === "done" ? " travel-wish-done" : "");
    const header = document.createElement("div");
    header.className = "travel-wish-card-head";
    const title = document.createElement("h3");
    title.textContent = wish.title || "(未命名目的地)";
    const badges = document.createElement("div");
    badges.className = "travel-wish-badges";
    const priority = document.createElement("span");
    priority.className = "travel-wish-priority";
    priority.textContent = "★".repeat(travelWishPriority(wish.priority));
    priority.title = ["", "想去", "很想去", "梦想"][travelWishPriority(wish.priority)];
    const statusBadge = document.createElement("span");
    statusBadge.className = "travel-wish-status travel-wish-status-" + status;
    statusBadge.textContent = travelWishStatusLabel(status);
    badges.append(priority, statusBadge);
    header.append(title, badges);
    card.appendChild(header);

    if (wish.target) {
      const target = document.createElement("div");
      target.className = "travel-wish-meta";
      target.textContent = "目标时间：" + wish.target;
      card.appendChild(target);
    }
    const people = travelPeopleOf(wish);
    if (people.length) {
      const peopleRow = document.createElement("div");
      peopleRow.className = "travel-wish-meta";
      peopleRow.textContent = "同行人：" + people.join("、");
      card.appendChild(peopleRow);
    }
    if (wish.note) {
      const note = document.createElement("p");
      note.className = "travel-wish-note";
      note.textContent = wish.note;
      card.appendChild(note);
    }
    const actions = document.createElement("div");
    actions.className = "travel-wish-actions";
    actions.appendChild(travelWishButton("编辑", "btn btn-ghost btn-mini", () => travelWishEdit(wish.id)));
    if (status !== "done") {
      actions.appendChild(travelWishButton("转为旅行记录", "btn btn-primary btn-mini", () => travelWishConvert(wish.id)));
    }
    actions.appendChild(travelWishButton("删除", "btn btn-danger btn-mini", () => travelWishDelete(wish.id)));
    card.appendChild(actions);
    els.travelWishList.appendChild(card);
  }
}

function travelWishAutoGrow() {
  if (!els.travelWishNoteInput) return;
  els.travelWishNoteInput.style.height = "auto";
  els.travelWishNoteInput.style.height = els.travelWishNoteInput.scrollHeight + "px";
}

function travelWishNew() {
  travelSwitchTab("wishEdit");
  els.travelWishEditTitle.textContent = "新建心愿";
  els.travelWishEditId.value = "";
  els.travelWishTitleInput.value = "";
  els.travelWishPriorityInput.value = "2";
  els.travelWishStatusInput.value = "idea";
  els.travelWishTargetInput.value = "";
  els.travelWishNoteInput.value = "";
  els.travelWishPeopleExtra.value = "";
  travelRenderWishPeopleBox(new Set());
  requestAnimationFrame(travelWishAutoGrow);
  els.travelWishTitleInput.focus();
}

function travelWishEdit(id) {
  const wish = travelWishlist.find((item) => item.id === id);
  if (!wish) return;
  travelWishNew();
  els.travelWishEditTitle.textContent = "编辑心愿";
  els.travelWishEditId.value = wish.id;
  els.travelWishTitleInput.value = wish.title || "";
  els.travelWishPriorityInput.value = String(travelWishPriority(wish.priority));
  els.travelWishStatusInput.value = travelWishStatus(wish.status);
  els.travelWishTargetInput.value = wish.target || "";
  els.travelWishNoteInput.value = wish.note || "";
  const people = travelPeopleOf(wish);
  travelRenderWishPeopleBox(new Set(people));
  els.travelWishPeopleExtra.value = people.filter((name) => !travelPeoplePool().includes(name)).join(";");
  requestAnimationFrame(travelWishAutoGrow);
}

async function travelWishSave() {
  const title = els.travelWishTitleInput.value.trim();
  if (!title) { setStatus("请填写心愿目的地。", "warn"); els.travelWishTitleInput.focus(); return; }
  const checked = travelCheckedSetFrom(els.travelWishPeopleBox);
  const extra = String(els.travelWishPeopleExtra.value || "").split(";").map(travelNormalizeName).filter(Boolean);
  const people = Array.from(checked).concat(extra).filter((name, index, all) => all.indexOf(name) === index);
  const newCustom = people.filter((name) => !travelPeoplePool().includes(name));
  if (newCustom.length) travelCustomPeople = travelCleanCustomPeople(travelCustomPeople.concat(newCustom));
  const id = els.travelWishEditId.value;
  const existing = travelWishlist.find((item) => item.id === id);
  const status = travelWishStatus(els.travelWishStatusInput.value);
  const now = new Date().toISOString();
  const wish = {
    id: id || ("w" + Date.now() + Math.floor(Math.random() * 1000)),
    title,
    note: els.travelWishNoteInput.value.trim(),
    priority: travelWishPriority(els.travelWishPriorityInput.value),
    target: els.travelWishTargetInput.value.trim(),
    status,
    people,
    travelRecordId: status === "done" ? String(existing && existing.travelRecordId || "") : "",
    doneAt: status === "done" ? String(existing && existing.doneAt || now) : "",
    createdAt: String(existing && existing.createdAt || now),
    createdBy: String(existing && existing.createdBy || (account && (account.name || account.username)) || ""),
    modified: now,
  };
  els.travelWishSaveBtn.disabled = true;
  try {
    setStatus("正在保存心愿…");
    const token = await getToken();
    await travelResolveFolder(token);
    const index = travelWishlist.findIndex((item) => item.id === wish.id);
    if (index >= 0) travelWishlist[index] = wish; else travelWishlist.push(wish);
    travelWishlist.sort(travelWishCmp);
    await travelWrite(token);
    travelRenderWishlist();
    travelSwitchTab("wish");
    setStatus("心愿已保存。", "ok", 2500);
  } catch (error) {
    setStatus("保存心愿失败：" + (error.message || error), "error");
  } finally {
    els.travelWishSaveBtn.disabled = false;
  }
}

async function travelWishDelete(id) {
  const wish = travelWishlist.find((item) => item.id === id);
  if (!wish || !confirm("确定删除心愿「" + (wish.title || "") + "」吗？")) return;
  try {
    setStatus("正在删除心愿…");
    const token = await getToken();
    await travelResolveFolder(token);
    travelWishlist = travelWishlist.filter((item) => item.id !== id);
    await travelWrite(token);
    travelRenderWishlist();
    setStatus("心愿已删除。", "ok", 2500);
  } catch (error) {
    setStatus("删除心愿失败：" + (error.message || error), "error");
  }
}

function travelWishConvert(id) {
  const wish = travelWishlist.find((item) => item.id === id);
  if (!wish) return;
  travelConvertWishlistId = id;
  travelNew(null, null, true);
  travelPrefillRecordFromWish(wish);
  setStatus("心愿内容已填入；可手动填写经纬度，或切到地图取坐标后再保存。", "ok", 4000);
}

document.querySelectorAll(".media-local-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const input = document.getElementById(btn.dataset.input);
    if (input) input.click();
  });
});

function travelRenderMarkers() {
  const filtered = travelFilteredRecords();
  const valid = filtered.filter(travelValidCoords);
  els.travelMapCount.textContent = "显示 " + valid.length + " / " + travelRecords.length + " 处";
  if (!travelMapObj || typeof TMap === "undefined") return;
  const geoms = valid.map((r) => ({
    id: r.id,
    styleId: "default",
    position: new TMap.LatLng(r.latitude, r.longitude),
    properties: { id: r.id },
  }));
  if (travelInfoWindow) { travelInfoWindow.close(); travelInfoWindow = null; }
  if (!travelMarkerLayer) {
    travelCreateMarkerLayer(geoms);
    return;
  }
  const oldIds = travelMarkerLayer.getGeometries().map((g) => g.id);
  if (oldIds.length) travelMarkerLayer.remove(oldIds);
  if (geoms.length) travelMarkerLayer.add(geoms);
}

// ---- click-to-copy coordinates -------------------------------------------
function travelShowCoords(lat, lng) {
  if (lat == null || lng == null) {
    travelPickedCoords = null;
    els.travelCoordPanel.classList.add("hidden");
    els.travelCoordPlaceRow.classList.add("hidden");
    els.travelCoordPlace.textContent = "—";
    return;
  }
  travelPickedCoords = { lat: Number(lat), lng: Number(lng) };
  els.travelCoordPanel.classList.remove("hidden");
  els.travelCoordLat.textContent = travelPickedCoords.lat.toFixed(6);
  els.travelCoordLng.textContent = travelPickedCoords.lng.toFixed(6);
  if (!travelSelectedPlace) {
    els.travelCoordPlaceRow.classList.add("hidden");
    els.travelCoordPlace.textContent = "—";
  }
}
async function travelCopyCoord(which) {
  if (!travelPickedCoords) { setStatus("请先点击地图取坐标。", "warn", 2000); return; }
  const v = travelPickedCoords[which].toFixed(6);
  let copied = false;
  const ta = document.createElement("textarea");
  ta.value = v;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed"; ta.style.opacity = "0";
  document.body.appendChild(ta); ta.focus(); ta.select();
  try { copied = document.execCommand("copy") === true; } catch { copied = false; }
  ta.remove();
  try {
    if (!copied && navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(v);
      copied = true;
    }
  } catch {
    // The synchronous fallback above already had the original user gesture.
  }
  if (!copied) { setStatus("复制失败，请长按坐标手动复制。", "error", 3000); return; }
  setStatus(which === "lng" ? "经度已复制：" + v : "纬度已复制：" + v, "ok", 1500);
}
function travelCoordFill() {
  const picked = travelPickedCoords;
  const place = travelSelectedPlace;
  const convertingWish = travelWishlist.find((wish) => wish.id === travelConvertWishlistId);
  travelNew(picked, place, !!convertingWish);
  if (convertingWish) travelPrefillRecordFromWish(convertingWish);
  if (picked) {
    setStatus("经纬度已填入表单，可补充地点/日期后保存。", "ok", 2500);
  } else {
    setStatus("未选择坐标，请在地图上点击后再填入。", "warn", 2500);
  }
}

// ---- tabs ----------------------------------------------------------------
function travelSwitchTab(tab) {
  if (tab === "list" || tab === "wish") travelConvertWishlistId = "";
  els.travelTabMapBtn.classList.toggle("active", tab === "map");
  els.travelTabListBtn.classList.toggle("active", tab === "list");
  els.travelTabWishBtn.classList.toggle("active", tab === "wish" || tab === "wishEdit");
  els.travelTabMap.classList.toggle("hidden", tab !== "map");
  els.travelTabList.classList.toggle("hidden", tab !== "list");
  els.travelTabWish.classList.toggle("hidden", tab !== "wish");
  els.travelTabWishEdit.classList.toggle("hidden", tab !== "wishEdit");
  els.travelTabEdit.classList.toggle("hidden", tab !== "edit");
  if (tab === "map") {
    travelLoad();
    travelEnsureMap();
    if (travelMapObj) setTimeout(() => travelMapObj.resize(), 60);
  } else if (tab === "wish") {
    travelLoad();
    travelRenderWishlist();
  }
}

// ---- add / edit / delete -------------------------------------------------
function travelRenderPeopleInto(box, checkedSet, allowDelete) {
  const checked = checkedSet || new Set();
  box.innerHTML = "";
  travelPeoplePool().forEach((n) => {
    const isFamily = TRAVEL_FAMILY.includes(n);
    const lbl = document.createElement("label");
    lbl.className = "travel-people-item";
    const cb = document.createElement("input");
    cb.type = "checkbox"; cb.value = n; cb.checked = checked.has(n);
    lbl.appendChild(cb);
    lbl.appendChild(document.createTextNode(" " + n));
    if (allowDelete && !isFamily) {
      const del = document.createElement("span");
      del.className = "travel-chip-del"; del.textContent = "×";
      del.title = "删除该人员";
      del.addEventListener("click", (e) => {
        e.preventDefault(); e.stopPropagation();
        travelRemoveCustom(n);
      });
      lbl.appendChild(del);
    }
    box.appendChild(lbl);
  });
}
function travelRenderPeopleBox(checkedSet) {
  travelRenderPeopleInto(els.travelPeopleBox, checkedSet, true);
  if (els.travelPeopleList) {
    const dl = els.travelPeopleList;
    dl.innerHTML = "";
    travelCustomPeople.forEach((n) => {
      const o = document.createElement("option");
      o.value = n;
      dl.appendChild(o);
    });
  }
}
function travelRenderWishPeopleBox(checkedSet) {
  travelRenderPeopleInto(els.travelWishPeopleBox, checkedSet, false);
}
function travelCheckedSetFrom(box) {
  return new Set(Array.from(box.querySelectorAll("input:checked")).map((c) => c.value));
}
function travelCheckedSet() {
  return travelCheckedSetFrom(els.travelPeopleBox);
}
async function travelAddCustomFromInput() {
  const raw = (els.travelPeopleExtra.value || "").split(";").map(travelNormalizeName).filter(Boolean);
  if (!raw.length) { setStatus("请先输入要添加的人员名字。", "warn"); els.travelPeopleExtra.focus(); return; }
  const fresh = raw.filter((n) => !travelPeoplePool().includes(n));
  if (!fresh.length) { setStatus("这些人员已在列表中。", "warn", 1800); els.travelPeopleExtra.value = ""; return; }
  const checked = travelCheckedSet();
  fresh.forEach((n) => checked.add(n));
  travelCustomPeople = travelCleanCustomPeople(travelCustomPeople.concat(fresh));
  els.travelPeopleExtra.value = "";
  travelRenderPeopleBox(checked);
  try {
    const token = await getToken();
    await travelResolveFolder(token);
    await travelWrite(token);
    setStatus("已记住人员：" + fresh.join("、"), "ok", 2000);
  } catch (e) {
    setStatus("已添加，但同步到云端失败：" + (e.message || e), "error");
  }
}
async function travelRemoveCustom(name) {
  const checked = travelCheckedSet();
  checked.delete(name);
  travelCustomPeople = travelCustomPeople.filter((n) => n !== name);
  travelRenderPeopleBox(checked);
  try {
    const token = await getToken();
    await travelResolveFolder(token);
    await travelWrite(token);
    setStatus("已删除人员：" + name, "ok", 2000);
  } catch (e) {
    setStatus("已删除，但同步到云端失败：" + (e.message || e), "error");
  }
}
function travelAutoGrowRemark() {
  if (!els.travelRemarkInput) return;
  els.travelRemarkInput.style.height = "auto";
  els.travelRemarkInput.style.height = els.travelRemarkInput.scrollHeight + "px";
}
let travelSpendExpanded = false;
let travelSpendState = { loaded: false, start: "", end: "", records: [] };
function travelSetSpendStatus(text, isWarn, canExpand) {
  if (!els.travelSpendTotal) return;
  els.travelSpendTotal.textContent = text;
  els.travelSpendTotal.classList.toggle("travel-spend-warn", !!isWarn);
  if (els.travelSpendToggle) {
    els.travelSpendToggle.disabled = !canExpand;
    els.travelSpendToggle.classList.toggle("is-ready", !!canExpand);
  }
}
function travelSetSpendExpanded(open) {
  travelSpendExpanded = !!open && !els.travelSpendToggle?.disabled;
  if (els.travelSpendArrow) els.travelSpendArrow.textContent = travelSpendExpanded ? "▾" : "▸";
  if (els.travelSpendToggle) els.travelSpendToggle.setAttribute("aria-expanded", travelSpendExpanded ? "true" : "false");
  if (els.travelSpendDetail) els.travelSpendDetail.classList.toggle("hidden", !travelSpendExpanded);
  travelRenderSpendDetail();
}
function travelRenderSpendDetail() {
  const box = els.travelSpendDetail;
  if (!box || !travelSpendExpanded) return;
  travelBuildSpendDetail(box, travelSpendState);
}
// Render total + pies + detail table for a spend state into any container.
function travelBuildSpendDetail(box, st) {
  box.innerHTML = "";
  const total = st.records.reduce((sum, rec) => sum + (Number(rec.amount) || 0), 0);
  const head = document.createElement("div");
  head.className = "travel-spend-detail-head";
  head.textContent = "旅游支出明细" + (st.start ? "（" + st.start + " ~ " + st.end + "）" : "") +
    (st.loaded && st.records.length ? " · " + st.records.length + " 笔，合计 ¥" + fmtAmount(total) : "");
  box.appendChild(head);
  if (!st.loaded) {
    const p = document.createElement("p");
    p.className = "muted travel-spend-empty";
    p.textContent = "正在计算…";
    box.appendChild(p);
    return;
  }
  if (!st.records.length) {
    const p = document.createElement("p");
    p.className = "muted travel-spend-empty";
    p.textContent = "该时间段没有旅游度假支出。";
    box.appendChild(p);
    return;
  }
  // Two pies (level-2 / level-3 categories) between the total and the table.
  const pies = document.createElement("div");
  pies.className = "travel-spend-pies";
  [["ii_cat", "按二级分类"], ["iii_cat", "按三级分类"]].forEach(([field, title]) => {
    const slices = travelSpendSlices(st.records, field);
    const card = document.createElement("section");
    card.className = "travel-spend-pie-card";
    const h = document.createElement("div");
    h.className = "travel-spend-pie-title";
    h.textContent = title;
    card.appendChild(h);
    const pieWrap = document.createElement("div");
    pieWrap.className = "pie-wrap travel-spend-pie-wrap";
    const pie = document.createElement("div");
    pie.className = "pie travel-spend-pie";
    pie.setAttribute("role", "img");
    pie.setAttribute("aria-label", title + "饼图");
    const sum = slices.reduce((s, x) => s + x.val, 0) || 1;
    const stops = [];
    let acc = 0;
    slices.forEach((s, k) => {
      const col = PIE_COLORS[k % PIE_COLORS.length];
      const from = (acc / sum) * 100;
      acc += s.val;
      const to = (acc / sum) * 100;
      stops.push(`${col} ${from}% ${to}%`);
    });
    pie.style.background = slices.length ? `conic-gradient(${stops.join(",")})` : "";
    pieWrap.appendChild(pie);
    const legend = document.createElement("div");
    legend.className = "pie-legend travel-spend-pie-legend";
    slices.forEach((s, k) => {
      const col = PIE_COLORS[k % PIE_COLORS.length];
      const pct = ((s.val / sum) * 100).toFixed(0);
      const row = document.createElement("div");
      row.className = "legend-row";
      row.innerHTML =
        `<span class="legend-dot" style="background:${col}"></span>` +
        `<span class="legend-name">${escapeHtml(s.name)}</span>` +
        `<span class="legend-val">${fmtAmount(s.val)} (${pct}%)</span>`;
      legend.appendChild(row);
    });
    pieWrap.appendChild(legend);
    card.appendChild(pieWrap);
    pies.appendChild(card);
  });
  box.appendChild(pies);
  // Same columns/style as the household spending detail list, minus the 操作 column.
  const wrap = document.createElement("div");
  wrap.className = "table-wrap travel-spend-table-wrap";
  const table = document.createElement("table");
  table.id = "travelSpendTable";
  table.className = "travel-spend-table";
  const thead = document.createElement("thead");
  const hr = document.createElement("tr");
  ["日期", "一级分类", "二级分类", "三级分类", "金额", "备注"].forEach((label, idx) => {
    const th = document.createElement("th");
    if (idx === 4) th.className = "num";
    th.textContent = label;
    hr.appendChild(th);
  });
  thead.appendChild(hr);
  table.appendChild(thead);
  const tbody = document.createElement("tbody");
  let prevDate = null;
  let dateBand = 0;
  // Newest first, same as the household list.
  st.records.slice().sort((a, b) => {
    if ((a.date || "") !== (b.date || "")) return (a.date || "") < (b.date || "") ? 1 : -1;
    return (b.modified || "") < (a.modified || "") ? -1
      : (b.modified || "") > (a.modified || "") ? 1 : 0;
  }).forEach((rec) => {
    if (rec.date !== prevDate) { if (prevDate !== null) dateBand ^= 1; prevDate = rec.date; }
    const tr = document.createElement("tr");
    tr.className = dateBand ? "date-band-b" : "date-band-a";
    tr.dataset.date = rec.date || "";
    tr.innerHTML = `
      <td>${escapeHtml(fmtDateShort(rec.date))}</td>
      <td>${escapeHtml(rec.i_cat || "")}</td>
      <td>${escapeHtml(rec.ii_cat || "")}</td>
      <td>${escapeHtml(rec.iii_cat || "")}</td>
      <td class="num">${fmtAmount(rec.amount)}</td>
      <td>${escapeHtml(rec.note || "")}</td>`;
    tbody.appendChild(tr);
  });
  table.appendChild(tbody);
  wrap.appendChild(table);
  box.appendChild(wrap);
}
// Load household spending lazily and show the trip total in the edit form.
// Ensure household spending (hot + archive) is loaded, then return records in range.
// Only called when the user opens a spend view (edit form / detail modal).
async function travelLoadSpendRange(start, end) {
  if (!spendingLoaded) await loadRecords();
  if (!archiveLoaded) { try { await ensureArchive(); } catch (e) { /* compute with what we have */ } }
  return travelTripSpendRecords(records, start, end);
}
async function travelRefreshSpend() {
  const start = els.travelDateInput.value;
  const end = els.travelEndDateInput.value || start;
  if (!start) {
    travelSpendState = { loaded: false, start: "", end: "", records: [] };
    travelSetSpendStatus("—", false, false);
    travelSetSpendExpanded(false);
    return;
  }
  travelSetSpendStatus("计算中…", true, false);
  let list;
  try {
    list = await travelLoadSpendRange(start, end);
  } catch (e) {
    travelSpendState = { loaded: false, start, end, records: [] };
    travelSetSpendStatus("—", true, false);
    return;
  }
  // User may have changed the dates while data was loading.
  if (els.travelDateInput.value !== start || (els.travelEndDateInput.value || els.travelDateInput.value) !== end) return;
  const total = travelTripSpend(records, start, end);
  travelSpendState = { loaded: true, start, end, records: list };
  travelSetSpendStatus("¥" + fmtAmount(total), false, true);
  travelRenderSpendDetail();
}
function travelSyncEndDate() {
  if (!travelEndDateAuto) return;
  els.travelEndDateInput.value = els.travelDateInput.value || "";
}
function travelNew(coords, place, preserveWishConversion) {
  if (!preserveWishConversion) travelConvertWishlistId = "";
  travelSwitchTab("edit");
  els.travelEditTitle.textContent = "新建记录";
  els.travelEditId.value = "";
  els.travelTitleInput.value = (place && place.title) || "";
  els.travelDateInput.value = todayStr();
  travelEndDateAuto = true;
  els.travelEndDateInput.value = els.travelDateInput.value;
  els.travelLatInput.value = "";
  els.travelLngInput.value = "";
  els.travelRemarkInput.value = "";
  if (els.travelPrepInput) els.travelPrepInput.value = "";
  travelPendingBlogId = "";
  travelRenderBlogOptions();
  travelEnsureBlogIndex();
  travelSpendState = { loaded: false, start: "", end: "", records: [] };
  travelSetSpendStatus("—", false, false);
  travelSetSpendExpanded(false);
  travelRefreshSpend();
  requestAnimationFrame(travelAutoGrowRemark);
  // The people-box render must never block navigation to the form.
  try { travelRenderPeopleBox(new Set()); } catch (e) { console.warn("travelRenderPeopleBox:", e); }
  els.travelPeopleExtra.value = "";
  if (coords) {
    els.travelLatInput.value = Number(coords.lat).toFixed(6);
    els.travelLngInput.value = Number(coords.lng).toFixed(6);
  }
}
function travelPrefillRecordFromWish(wish) {
  if (!wish) return;
  els.travelEditTitle.textContent = "心愿转为旅行记录";
  els.travelTitleInput.value = wish.title || "";
  els.travelRemarkInput.value = [wish.note || "", wish.target ? "目标时间：" + wish.target : ""].filter(Boolean).join("\n");
  travelRenderPeopleBox(new Set(travelPeopleOf(wish)));
  requestAnimationFrame(travelAutoGrowRemark);
}
// Render Markdown text safely; empty content shows a muted placeholder.
function travelDetailMdHtml(text) {
  const raw = String(text || "").trim();
  if (!raw) return '<p class="muted">暂无</p>';
  // blogRenderMarkdown escapes HTML itself before rendering.
  return blogRenderMarkdown(raw);
}
let travelDetailRequestId = 0;
async function travelOpenDetail(id) {
  const r = travelRecords.find((x) => x.id === id);
  if (!r || !els.travelDetailModal) return;
  const requestId = ++travelDetailRequestId;
  els.travelDetailTitle.textContent = r.title || "(未命名)";
  const dateText = r.endDate && r.endDate !== r.date ? (r.date + " ~ " + r.endDate) : (r.date || "");
  els.travelDetailMeta.textContent = dateText;
  const info = els.travelDetailInfo;
  info.innerHTML = "";
  const addRow = (label, value) => {
    if (!value) return;
    const row = document.createElement("div");
    row.className = "travel-detail-row";
    const k = document.createElement("span");
    k.className = "travel-detail-label";
    k.textContent = label;
    const v = document.createElement("span");
    v.className = "travel-detail-value";
    v.textContent = value;
    row.append(k, v);
    info.appendChild(row);
  };
  addRow("人员", travelPeopleOf(r).join(", "));
  const blog = travelBlogLink(r);
  if (blog) {
    const row = document.createElement("div");
    row.className = "travel-detail-row";
    const k = document.createElement("span");
    k.className = "travel-detail-label";
    k.textContent = "关联博文";
    const v = document.createElement("span");
    v.className = "travel-detail-value";
    if (blog.deleted) {
      v.textContent = blog.title;
    } else {
      const link = document.createElement("button");
      link.type = "button";
      link.className = "travel-blog-link";
      link.textContent = blog.title;
      link.title = blog.title;
      link.onclick = () => { travelCloseDetail(); travelOpenBlog(blog.id); };
      v.appendChild(link);
    }
    row.append(k, v);
    info.appendChild(row);
  }
  els.travelDetailRemark.innerHTML = travelDetailMdHtml(r.remark || "");
  els.travelDetailPrep.innerHTML = travelDetailMdHtml(r.prep || "");
  els.travelDetailEditBtn.onclick = () => { travelCloseDetail(); travelEdit(r.id); };
  els.travelDetailCloseBtn.onclick = () => travelCloseDetail();
  if (els.travelDetailBackdrop) els.travelDetailBackdrop.onclick = () => travelCloseDetail();
  els.travelDetailModal.classList.remove("hidden");
  document.body.classList.add("info-modal-open");
  // Spending total only by default; detail is built lazily when toggled open.
  const start = r.date || "";
  const end = travelEndDate(r) || start;
  travelDetailSpendState = { loaded: false, start, end, records: [] };
  travelDetailSpendExpanded = false;
  els.travelDetailSpendTotal.textContent = "计算中…";
  els.travelDetailSpendTotal.classList.add("travel-spend-warn");
  els.travelDetailSpendToggle.disabled = true;
  els.travelDetailSpendToggle.classList.remove("is-ready");
  els.travelDetailSpendArrow.textContent = "▸";
  els.travelDetailSpendToggle.setAttribute("aria-expanded", "false");
  els.travelDetailSpendDetail.classList.add("hidden");
  els.travelDetailSpendDetail.innerHTML = "";
  if (!start) {
    els.travelDetailSpendTotal.textContent = "—";
    return;
  }
  let list;
  try {
    list = await travelLoadSpendRange(start, end);
  } catch (e) {
    if (requestId !== travelDetailRequestId) return;
    els.travelDetailSpendTotal.textContent = "—";
    return;
  }
  if (requestId !== travelDetailRequestId) return;
  travelDetailSpendState = { loaded: true, start, end, records: list };
  const total = travelTripSpend(records, start, end);
  els.travelDetailSpendTotal.textContent = "¥" + fmtAmount(total);
  els.travelDetailSpendTotal.classList.remove("travel-spend-warn");
  els.travelDetailSpendToggle.disabled = false;
  els.travelDetailSpendToggle.classList.add("is-ready");
}
let travelDetailSpendState = { loaded: false, start: "", end: "", records: [] };
let travelDetailSpendExpanded = false;
function travelDetailSetSpendExpanded(open) {
  travelDetailSpendExpanded = !!open && !els.travelDetailSpendToggle.disabled;
  els.travelDetailSpendArrow.textContent = travelDetailSpendExpanded ? "▾" : "▸";
  els.travelDetailSpendToggle.setAttribute("aria-expanded", travelDetailSpendExpanded ? "true" : "false");
  els.travelDetailSpendDetail.classList.toggle("hidden", !travelDetailSpendExpanded);
  if (travelDetailSpendExpanded) {
    travelBuildSpendDetail(els.travelDetailSpendDetail, travelDetailSpendState);
  }
}
function travelCloseDetail() {
  if (!els.travelDetailModal) return;
  els.travelDetailModal.classList.add("hidden");
  document.body.classList.remove("info-modal-open");
}
function travelEdit(id) {
  const r = travelRecords.find((x) => x.id === id);
  if (!r) return;
  travelNew();
  els.travelEditTitle.textContent = "编辑记录";
  els.travelEditId.value = r.id;
  els.travelTitleInput.value = r.title || "";
  els.travelDateInput.value = r.date || todayStr();
  const endDate = travelEndDate(r);
  travelEndDateAuto = !r.endDate || r.endDate === r.date;
  els.travelEndDateInput.value = endDate || els.travelDateInput.value;
  els.travelLatInput.value = r.latitude;
  els.travelLngInput.value = r.longitude;
  els.travelRemarkInput.value = r.remark || "";
  if (els.travelPrepInput) els.travelPrepInput.value = r.prep || "";
  travelPendingBlogId = r.blogId || "";
  travelRenderBlogOptions();
  travelEnsureBlogIndex();
  travelRefreshSpend();
  requestAnimationFrame(travelAutoGrowRemark);
  const names = travelPeopleOf(r);
  els.travelPeopleBox.querySelectorAll("input").forEach((c) => { c.checked = names.includes(c.value); });
  const extra = names.filter((n) => !travelPeoplePool().includes(n));
  els.travelPeopleExtra.value = extra.join(";");
  travelSwitchTab("edit");
}
async function travelSave() {
  const title = els.travelTitleInput.value.trim();
  const lat = parseFloat(els.travelLatInput.value);
  const lng = parseFloat(els.travelLngInput.value);
  const date = els.travelDateInput.value || todayStr();
  let endDate = els.travelEndDateInput.value || date;
  if (!title) { setStatus("请填写地点。", "warn"); els.travelTitleInput.focus(); return; }
  if (endDate < date) {
    endDate = date;
    els.travelEndDateInput.value = date;
    setStatus("结束日期早于起始日期，已自动调整为与起始日期一致。", "warn", 3000);
  }
  if (isNaN(lat) || isNaN(lng)) { setStatus("请填写有效的经度/纬度。", "warn"); (isNaN(lat) ? els.travelLatInput : els.travelLngInput).focus(); return; }
  const checked = Array.from(els.travelPeopleBox.querySelectorAll("input:checked")).map((c) => c.value);
  const extra = (els.travelPeopleExtra.value || "").split(";").map(travelNormalizeName).filter(Boolean);
  const people = checked.concat(extra).filter((n, i, a) => a.indexOf(n) === i);
  const newCustom = people.filter((n) => !travelPeoplePool().includes(n));
  if (newCustom.length) {
    travelCustomPeople = travelCleanCustomPeople(travelCustomPeople.concat(newCustom));
  }
  els.travelSaveBtn.disabled = true;
  let convertedWishIndex = -1;
  let convertedWishSnapshot = null;
  try {
    setStatus("正在保存…");
    const token = await getToken();
    await travelResolveFolder(token);
    const id = els.travelEditId.value;
    const blogId = els.travelBlogSelect ? els.travelBlogSelect.value : "";
    const blogPost = blogId ? blogPosts.find((p) => p.id === blogId) : null;
    const blogTitle = blogId ? ((blogPost && blogPost.title) || (travelRecords.find((x) => x.id === id) || {}).blogTitle || "") : "";
    const rec = {
      id: id || ("t" + Date.now() + Math.floor(Math.random() * 1000)),
      title, date, endDate, latitude: lat, longitude: lng,
      blogId: blogId || "", blogTitle,
      remark: els.travelRemarkInput.value.trim(),
      prep: els.travelPrepInput ? els.travelPrepInput.value.trim() : "",
      people,
      createdBy: (account && (account.name || account.username)) || "",
      modified: new Date().toISOString(),
    };
    const idx = travelRecords.findIndex((x) => x.id === rec.id);
    if (idx >= 0) travelRecords[idx] = rec; else travelRecords.push(rec);
    travelRecords.sort(travelCmp);
    if (travelConvertWishlistId) {
      convertedWishIndex = travelWishlist.findIndex((wish) => wish.id === travelConvertWishlistId);
      if (convertedWishIndex >= 0) {
        convertedWishSnapshot = Object.assign({}, travelWishlist[convertedWishIndex]);
        travelWishlist[convertedWishIndex] = Object.assign({}, travelWishlist[convertedWishIndex], {
          status: "done",
          travelRecordId: rec.id,
          doneAt: new Date().toISOString(),
          modified: new Date().toISOString(),
        });
        travelWishlist.sort(travelWishCmp);
      }
    }
    await travelWrite(token);
    travelRenderPersonFilter();
    travelRenderList();
    travelRenderWishlist();
    travelRenderMarkers();
    travelConvertWishlistId = "";
    travelSwitchTab("list");
    setStatus("已保存。", "ok", 2500);
  } catch (e) {
    if (convertedWishSnapshot) {
      const restoreIndex = travelWishlist.findIndex((wish) => wish.id === convertedWishSnapshot.id);
      if (restoreIndex >= 0) travelWishlist[restoreIndex] = convertedWishSnapshot;
      else travelWishlist.push(convertedWishSnapshot);
      travelWishlist.sort(travelWishCmp);
    }
    setStatus("保存失败：" + (e.message || e), "error");
  } finally {
    els.travelSaveBtn.disabled = false;
  }
}
async function travelDelete(id) {
  const r = travelRecords.find((x) => x.id === id);
  if (!r) return;
  if (!confirm("确定删除「" + (r.title || "") + "」吗？")) return;
  try {
    setStatus("正在删除…");
    const token = await getToken();
    await travelResolveFolder(token);
    travelRecords = travelRecords.filter((x) => x.id !== id);
    await travelWrite(token);
    travelRenderPersonFilter();
    travelRenderList();
    travelRenderMarkers();
    setStatus("已删除。", "ok", 2500);
  } catch (e) {
    setStatus("删除失败：" + (e.message || e), "error");
  }
}

// ---- wiring --------------------------------------------------------------
function travelWireEvents() {
  // Bind coordinate controls first; unrelated wiring failures must not disable them.
  if (els.travelCopyLngBtn) els.travelCopyLngBtn.onclick = (e) => { e.stopPropagation(); travelCopyCoord("lng"); };
  if (els.travelCopyLatBtn) els.travelCopyLatBtn.onclick = (e) => { e.stopPropagation(); travelCopyCoord("lat"); };
  if (els.travelCoordFillBtn) els.travelCoordFillBtn.onclick = (e) => { e.stopPropagation(); travelCoordFill(); };
  els.travelTabMapBtn.onclick = () => travelSwitchTab("map");
  els.travelTabListBtn.onclick = () => { travelLoad(); travelSwitchTab("list"); };
  els.travelTabWishBtn.onclick = () => { travelLoad(); travelSwitchTab("wish"); };
  els.travelPersonFilter.addEventListener("change", () => travelRenderMarkers());
  els.travelRefreshBtn.onclick = () => { travelLoad(true); travelEnsureMap(); };
  els.travelPlaceSearchBtn.onclick = () => travelSearchPlaces();
  els.travelPlaceClearBtn.onclick = () => travelResetPlaceSearch();
  ["pointerdown", "mousedown", "click", "touchstart"].forEach((eventName) => {
    els.travelPlaceResults.addEventListener(eventName, (event) => {
      travelIgnoreMapClickUntil = Date.now() + 1500;
      event.stopPropagation();
    },
      eventName === "touchstart" ? { passive: true } : false);
  });
  els.travelPlaceSearch.addEventListener("input", () => {
    travelClearPlaceSearch(false);
  });
  els.travelPlaceSearch.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); travelSearchPlaces(); }
    else if (e.key === "Escape") travelClearPlaceSearch(false);
  });
  els.travelSearch.addEventListener("input", () => travelRenderList());
  els.travelWishSearch.addEventListener("input", () => travelRenderWishlist());
  els.travelWishStatusFilter.addEventListener("change", () => travelRenderWishlist());
  els.travelRemarkInput.addEventListener("input", travelAutoGrowRemark);
  document.querySelectorAll("#travelTabEdit .travel-md-toolbar").forEach((toolbar) => {
    toolbar.addEventListener("click", (e) => {
      const btn = e.target.closest(".md-btn");
      const target = document.getElementById(toolbar.dataset.target);
      if (btn && btn.dataset.md && target) blogMdAction(btn.dataset.md, target);
    });
  });
  if (els.travelSpendToggle) els.travelSpendToggle.addEventListener("click", () => {
    if (els.travelSpendToggle.disabled) return;
    travelSetSpendExpanded(!travelSpendExpanded);
  });
  if (els.travelDetailSpendToggle) els.travelDetailSpendToggle.addEventListener("click", () => {
    if (els.travelDetailSpendToggle.disabled) return;
    travelDetailSetSpendExpanded(!travelDetailSpendExpanded);
  });
  if (els.travelDateInput) els.travelDateInput.addEventListener("change", () => {
    travelSyncEndDate();
    travelRefreshSpend();
  });
  if (els.travelEndDateInput) els.travelEndDateInput.addEventListener("input", () => {
    travelEndDateAuto = false;
  });
  if (els.travelEndDateInput) els.travelEndDateInput.addEventListener("change", () => {
    travelEndDateAuto = els.travelEndDateInput.value === els.travelDateInput.value;
    travelRefreshSpend();
  });
  if (els.travelBlogSelect) els.travelBlogSelect.addEventListener("change", () => {
    if (els.travelBlogSelect.value) travelEnsureBlogIndex();
  });
  if (els.travelBlogOpenBtn) els.travelBlogOpenBtn.onclick = () => {
    const id = els.travelBlogSelect ? els.travelBlogSelect.value : "";
    if (!id) { setStatus("请先选择要关联的博客文章。", "warn", 2000); return; }
    travelOpenBlog(id);
  };
  els.travelWishNoteInput.addEventListener("input", travelWishAutoGrow);
  els.travelNewBtn.onclick = () => travelNew();
  els.travelWishNewBtn.onclick = () => travelWishNew();
  els.travelWishSaveBtn.onclick = () => travelWishSave();
  els.travelWishCancelBtn.onclick = () => travelSwitchTab("wish");
  els.travelSaveBtn.onclick = () => travelSave();
  els.travelCancelBtn.onclick = () => {
    const fromWishlist = !!travelConvertWishlistId;
    travelConvertWishlistId = "";
    travelSwitchTab(fromWishlist ? "wish" : "list");
  };
  if (els.travelPeopleAddBtn) els.travelPeopleAddBtn.onclick = () => travelAddCustomFromInput();
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && els.travelDetailModal && !els.travelDetailModal.classList.contains("hidden")) travelCloseDetail();
  });
}

/* ========================================================================= *
 *                       AI 对话 (chat*)  —  DeepSeek                          *
 *   Multi-conversation, streaming chat. History is stored in its own          *
 *   OneDrive folder:  chat-index.json  +  chats/<id>.json                      *
 *   DeepSeek is reached through the Cloudflare Worker at CHAT_API_URL, which   *
 *   injects the secret API key and only serves the allowed accounts.          *
 * ========================================================================= */
// ---- official DeepSeek page bridge ---------------------------------------
// The iframe keeps the official React app isolated. This parent bridge owns
// Microsoft authentication and Graph I/O, so neither concern is duplicated in
// the child bundle and no provider credential is exposed to browser storage.
var deepSeekBridgeWired = false;
var deepSeekIndexEtag = null;
var deepSeekSessionEtags = {};

function deepSeekLoadFrame() {
  const frame = els.deepSeekFrame;
  if (frame && !frame.src) frame.src = frame.dataset.src;
}

function deepSeekSessionPath(id) {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(String(id || ""))) throw new Error("对话 ID 不合法。");
  return DEEPSEEK_SESSION_PREFIX + id + ".json";
}

// Never start a redirect inside the iframe: that would navigate only the child
// document and break the parent bridge. If silent renewal fails, ask the user to
// reload the parent page so its normal full-page login flow can run.
async function deepSeekGetToken() {
  if (!account) throw new Error("请先登录 Microsoft 账户。");
  try {
    const res = await msalApp.acquireTokenSilent({ scopes: SCOPES, account });
    return res.accessToken;
  } catch {
    throw new Error("Microsoft 登录已过期，请刷新页面重新登录。");
  }
}

async function deepSeekReadJson(token, path) {
  const res = await fetch(chatContentUrl(path), { headers: { Authorization: "Bearer " + token } });
  if (res.status === 404) return { value: null, etag: null };
  if (!res.ok) throw new Error("读取 DeepSeek 对话失败：" + res.status);
  return { value: await res.json(), etag: res.headers.get("ETag") };
}

async function deepSeekPutJson(token, path, value, etag) {
  const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
  if (etag) headers["If-Match"] = etag;
  else headers["If-None-Match"] = "*";
  const res = await fetch(chatContentUrl(path), {
    method: "PUT", headers, body: "\uFEFF" + JSON.stringify(value),
  });
  if (res.status === 409 || res.status === 412) {
    throw new Error("对话已在另一台设备更新，请重新打开 DeepSeek 页面后再试。");
  }
  if (!res.ok) throw new Error("保存 DeepSeek 对话失败：" + res.status + " " + (await res.text()));
  const item = await res.json();
  return item.eTag || res.headers.get("ETag") || null;
}

async function deepSeekReadIndex(token) {
  const result = await deepSeekReadJson(token, DEEPSEEK_INDEX_FILE);
  const sessions = result.value && Array.isArray(result.value.sessions) ? result.value.sessions : [];
  deepSeekIndexEtag = result.etag;
  return sessions;
}

async function deepSeekWriteIndex(token, mutate) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const current = await deepSeekReadIndex(token);
    const sessions = mutate(current.slice());
    try {
      deepSeekIndexEtag = await deepSeekPutJson(
        token, DEEPSEEK_INDEX_FILE, { version: 1, sessions }, deepSeekIndexEtag);
      return;
    } catch (error) {
      if (attempt === 3 || !String(error.message || error).includes("另一台设备")) throw error;
    }
  }
}

async function deepSeekLoadSessions(token) {
  await chatResolveFolder(token);
  const summaries = await deepSeekReadIndex(token);
  const sessions = [];
  for (const summary of summaries) {
    if (!summary || !summary.id) continue;
    const result = await deepSeekReadJson(token, deepSeekSessionPath(summary.id));
    if (result.value && Array.isArray(result.value.messages)) {
      sessions.push(result.value);
      deepSeekSessionEtags[summary.id] = result.etag;
    }
  }
  return sessions;
}

async function deepSeekSaveSession(token, session) {
  if (!session || !session.id || !Array.isArray(session.messages)) throw new Error("对话数据不合法。");
  await chatResolveFolder(token);
  const path = deepSeekSessionPath(session.id);
  let etag = deepSeekSessionEtags[session.id] || null;
  if (!etag) etag = (await deepSeekReadJson(token, path)).etag;
  try {
    deepSeekSessionEtags[session.id] = await deepSeekPutJson(token, path, session, etag);
  } catch (error) {
    if (!String(error.message || error).includes("另一台设备")) throw error;
    // Refresh the ETag and save this device's version, while making the
    // last-write-wins outcome visible instead of failing every later save.
    const fresh = await deepSeekReadJson(token, path);
    deepSeekSessionEtags[session.id] = await deepSeekPutJson(token, path, session, fresh.etag);
    setStatus("该对话在另一台设备上也有更新，已保留本机版本。", "warn", 5000);
  }
  const summary = {
    id: session.id,
    title: String(session.title || "").slice(0, 200),
    createdAt: Number(session.createdAt) || Date.now(),
    updatedAt: Number(session.updatedAt) || Date.now(),
  };
  await deepSeekWriteIndex(token, (current) => {
    const byId = new Map(current.map((item) => [item.id, item]));
    byId.set(summary.id, summary);
    return Array.from(byId.values()).sort((a, b) => b.updatedAt - a.updatedAt);
  });
}

async function deepSeekDeleteSession(token, id) {
  await chatResolveFolder(token);
  const res = await fetch(`${chatDriveBase}:/${chatEncPath(deepSeekSessionPath(id))}`, {
    method: "DELETE", headers: { Authorization: "Bearer " + token },
  });
  if (!res.ok && res.status !== 404) throw new Error("删除 DeepSeek 对话失败：" + res.status);
  delete deepSeekSessionEtags[id];
  await deepSeekWriteIndex(token, (current) => current.filter((item) => item.id !== id));
}

async function deepSeekReplaceSessions(token, sessions) {
  if (!Array.isArray(sessions) || sessions.some((session) =>
      !session || !session.id || !Array.isArray(session.messages))) {
    throw new Error("导入的 DeepSeek 对话数据不合法。");
  }
  await chatResolveFolder(token);
  const old = await deepSeekReadIndex(token);
  const nextIds = new Set(sessions.map((session) => session.id));
  for (const session of sessions) {
    const path = deepSeekSessionPath(session.id);
    const current = await deepSeekReadJson(token, path);
    deepSeekSessionEtags[session.id] = await deepSeekPutJson(token, path, session, current.etag);
  }
  for (const summary of old) {
    if (!nextIds.has(summary.id)) {
      const res = await fetch(`${chatDriveBase}:/${chatEncPath(deepSeekSessionPath(summary.id))}`, {
        method: "DELETE", headers: { Authorization: "Bearer " + token },
      });
      if (!res.ok && res.status !== 404) throw new Error("清理旧 DeepSeek 对话失败：" + res.status);
      delete deepSeekSessionEtags[summary.id];
    }
  }
  const summaries = sessions.map((session) => ({
    id: session.id,
    title: String(session.title || "").slice(0, 200),
    createdAt: Number(session.createdAt) || Date.now(),
    updatedAt: Number(session.updatedAt) || Date.now(),
  })).sort((a, b) => b.updatedAt - a.updatedAt);
  const latest = await deepSeekReadJson(token, DEEPSEEK_INDEX_FILE);
  deepSeekIndexEtag = await deepSeekPutJson(
    token, DEEPSEEK_INDEX_FILE, { version: 1, sessions: summaries }, latest.etag);
}

async function deepSeekHandleRequest(message) {
  const token = message.action === "ready" ? null : await deepSeekGetToken();
  switch (message.action) {
    case "ready": return { ready: !!account };
    case "get-token": return { token };
    case "load-sessions": return { sessions: await deepSeekLoadSessions(token) };
    case "save-session": await deepSeekSaveSession(token, message.payload && message.payload.session); return {};
    case "delete-session": await deepSeekDeleteSession(token, message.payload && message.payload.id); return {};
    case "replace-sessions": await deepSeekReplaceSessions(
      token, message.payload && message.payload.sessions); return {};
    default: throw new Error("未知的 DeepSeek 页面请求。");
  }
}

function deepSeekWireBridge() {
  if (deepSeekBridgeWired) return;
  deepSeekBridgeWired = true;
  window.addEventListener("message", async (event) => {
    const frameWindow = els.deepSeekFrame && els.deepSeekFrame.contentWindow;
    const message = event.data;
    if (event.origin !== window.location.origin || event.source !== frameWindow ||
        !message || message.source !== "deepseek-chat" || message.type !== "deepseek-request") return;
    try {
      const result = await deepSeekHandleRequest(message);
      frameWindow.postMessage({
        source: "family-tracker", type: "deepseek-response", id: message.id, ok: true, result,
      }, window.location.origin);
    } catch (error) {
      frameWindow.postMessage({
        source: "family-tracker", type: "deepseek-response", id: message.id, ok: false,
        error: error && error.message ? error.message : String(error),
      }, window.location.origin);
    }
  });
}

// NOTE: these use `var` (hoisted, no TDZ) because boot() calls chatWireEvents()
// -> chatRenderModels() early, before this line executes in source order.
var chatDriveBase = "";
var chatConvs = [];          // index entries [{id,title,updated}]
var chatIndexEtag = null;
var chatModelsEtag = null;   // eTag for chat-models.json (custom models sync)
var chatLoaded = false;
var chatCurId = null;        // id of the open conversation
var chatMessages = [];       // messages of the open conversation [{role,content,reasoning}]
var chatCurEtag = null;      // eTag of chats/<id>.json (optimistic concurrency)
var chatSending = false;     // guard against concurrent sends
var chatLastModel = "";      // last valid model selection (for revert on cancel)
var chatStatusTimer = null;  // auto-hide timer for stream completion status
var chatWired = false;       // idempotency guard for chatWireEvents()
var chatSearchQuery = "";    // lower-cased sidebar title filter (title-only search)
var chatMenuId = null;       // conversation id the ⋯ popup menu currently targets
var chatThinkingEtag = null;
var chatThinkingRevision = 0;
var chatThinkingSaveQueue = Promise.resolve();
var chatAccountGeneration = 0;
var chatLoadedUsername = "";
var chatModelsSaveQueue = Promise.resolve();

// ---- local content cache (instant re-open) -------------------------------
// Caches each conversation's messages + eTag in localStorage so re-opening is
// instant. On open we show the cached copy immediately, then revalidate against
// OneDrive in the background and re-render only if the eTag changed.
const CHAT_CACHE_KEY = "chatConvCache";
function chatCacheAll() {
  try { return JSON.parse(localStorage.getItem(CHAT_CACHE_KEY) || "{}") || {}; }
  catch { return {}; }
}
function chatCacheGet(id) {
  const all = chatCacheAll();
  const e = all[id];
  return e && Array.isArray(e.messages) ? e : null;
}
function chatCacheSet(id, etag, messages) {
  if (!etag) return; // don't cache un-versioned (e.g. 404) content
  try {
    const all = chatCacheAll();
    all[id] = { etag, messages };
    localStorage.setItem(CHAT_CACHE_KEY, JSON.stringify(all));
  } catch { /* quota exceeded etc. — cache is best-effort */ }
}
function chatCacheDelete(id) {
  try {
    const all = chatCacheAll();
    if (id in all) { delete all[id]; localStorage.setItem(CHAT_CACHE_KEY, JSON.stringify(all)); }
  } catch {}
}

// ---- folder + file addressing (own driveBase from CHAT_FOLDER_SHARE_URL) --
async function chatResolveFolder(token) {
  if (chatDriveBase) return;
  const sid = encodeShareUrl(CHAT_FOLDER_SHARE_URL);
  const res = await fetch(
    `${GRAPH}/shares/${sid}/driveItem?$select=id,parentReference`,
    { headers: { Authorization: "Bearer " + token } }
  );
  if (!res.ok) throw new Error("无法访问对话文件夹：" + res.status + " " + (await res.text()));
  const item = await res.json();
  const driveId = item.parentReference && item.parentReference.driveId;
  chatDriveBase = `${GRAPH}/drives/${driveId}/items/${item.id}`;
}
function chatEncPath(p) { return p.split("/").map(encodeURIComponent).join("/"); }
function chatContentUrl(path) { return `${chatDriveBase}:/${chatEncPath(path)}:/content`; }

// ---- account-scoped thinking preference (local instant cache + OneDrive) --
function chatThinkingUsername(accountValue) {
  return String((accountValue && accountValue.username) || "unknown").toLowerCase();
}
function chatThinkingAccountIsActive(username) {
  return !!account && chatThinkingUsername(account) === username;
}
function chatReadLocalThinking(username) {
  try {
    return ChatPreferences.normalize(JSON.parse(
      localStorage.getItem(ChatPreferences.localKey(username)) || "{}"));
  } catch { return ChatPreferences.normalize(null); }
}
function chatWriteLocalThinking(username, thinking, pending, modified) {
  const value = { version: 1, thinking: !!thinking, pending: !!pending, modified: modified || "" };
  try {
    localStorage.setItem(ChatPreferences.localKey(username), JSON.stringify(value));
  } catch {}
  return value;
}
function chatRestoreLocalThinking() {
  if (!els.aiThinking || !account) return;
  els.aiThinking.checked = chatReadLocalThinking(chatThinkingUsername(account)).thinking;
}
async function chatReadThinkingFile(token, username) {
  const path = ChatPreferences.fileName(username);
  const res = await fetch(chatContentUrl(path), { headers: { Authorization: "Bearer " + token } });
  if (res.status === 404) return { value: ChatPreferences.normalize(null), etag: null };
  if (!res.ok) throw new Error("载入思考模式设置失败：" + res.status);
  let data = null; try { data = await res.json(); } catch {}
  return { value: ChatPreferences.normalize(data), etag: res.headers.get("ETag") };
}
async function chatSyncThinking(token, username, desired, revision) {
  const path = ChatPreferences.fileName(username);
  let etag = chatThinkingEtag;
  for (let attempt = 0; attempt < 4; attempt++) {
    const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
    if (etag) headers["If-Match"] = etag;
    else headers["If-None-Match"] = "*";
    const res = await fetch(chatContentUrl(path), {
      method: "PUT", headers,
      body: "\uFEFF" + JSON.stringify({ version: 1, thinking: desired.thinking, modified: desired.modified }),
    });
    if (res.ok) {
      const item = await res.json();
      if (chatThinkingAccountIsActive(username)) {
        chatThinkingEtag = item.eTag || res.headers.get("ETag") || null;
      }
      if (chatThinkingAccountIsActive(username) && revision === chatThinkingRevision &&
          els.aiThinking.checked === desired.thinking) {
        chatWriteLocalThinking(username, desired.thinking, false, desired.modified);
      }
      return;
    }
    if (res.status === 409 || res.status === 412) {
      const fresh = await chatReadThinkingFile(token, username);
      if (ChatPreferences.cloudIsNewer(desired, fresh.value)) {
        if (chatThinkingAccountIsActive(username) && revision === chatThinkingRevision) {
          els.aiThinking.checked = fresh.value.thinking;
          chatWriteLocalThinking(username, fresh.value.thinking, false, fresh.value.modified);
        }
        if (chatThinkingAccountIsActive(username)) chatThinkingEtag = fresh.etag;
        return;
      }
      etag = fresh.etag;
      if (chatThinkingAccountIsActive(username)) chatThinkingEtag = fresh.etag;
      continue;
    }
    throw new Error("保存思考模式设置失败：" + res.status);
  }
  throw new Error("保存思考模式设置冲突，重试多次仍失败。");
}
function chatQueueThinkingSave(value, modified) {
  const accountValue = account;
  if (!accountValue) return;
  const username = chatThinkingUsername(accountValue);
  const revision = ++chatThinkingRevision;
  const desired = chatWriteLocalThinking(username, value, true, modified || new Date().toISOString());
  chatThinkingSaveQueue = chatThinkingSaveQueue
    .catch(() => {})
    .then(() => {
      if (!chatThinkingAccountIsActive(username)) throw new Error("thinking preference account changed");
    })
    .then(() => getToken(accountValue))
    .then((token) => chatResolveFolder(token).then(() => chatSyncThinking(token, username, desired, revision)))
    .catch((error) => console.warn("thinking preference sync:", error));
}
async function chatLoadThinking(token, accountValue) {
  const username = chatThinkingUsername(accountValue);
  const local = chatReadLocalThinking(username);
  els.aiThinking.checked = local.thinking;
  const revision = chatThinkingRevision;
  if (local.pending) {
    const cloud = await chatReadThinkingFile(token, username);
    if (!chatThinkingAccountIsActive(username) || revision !== chatThinkingRevision) return;
    if (chatThinkingAccountIsActive(username) && revision === chatThinkingRevision) {
      chatThinkingEtag = cloud.etag;
    }
    if (ChatPreferences.cloudIsNewer(local, cloud.value)) {
      els.aiThinking.checked = cloud.value.thinking;
      chatWriteLocalThinking(username, cloud.value.thinking, false, cloud.value.modified);
    } else {
      chatQueueThinkingSave(local.thinking, local.modified);
    }
    return;
  }
  const cloud = await chatReadThinkingFile(token, username);
  if (!chatThinkingAccountIsActive(username) || revision !== chatThinkingRevision) return;
  chatThinkingEtag = cloud.etag;
  els.aiThinking.checked = cloud.value.thinking;
  chatWriteLocalThinking(username, cloud.value.thinking, false, cloud.value.modified);
}
function chatRetryThinkingPreference() {
  const accountValue = account;
  if (!accountValue) return;
  chatRestoreLocalThinking();
  const local = chatReadLocalThinking(chatThinkingUsername(accountValue));
  if (!local.pending) return;
  getToken(accountValue)
    .then((token) => chatResolveFolder(token).then(() => chatLoadThinking(token, accountValue)))
    .catch((error) => console.warn("thinking preference retry:", error));
}

// ---- index JSON read/write (eTag optimistic concurrency) -----------------
async function chatReadIndex(token) {
  const res = await fetch(chatContentUrl(CHAT_INDEX_FILE), { headers: { Authorization: "Bearer " + token } });
  if (res.status === 404) return { convs: [], etag: null };
  if (!res.ok) throw new Error("载入对话索引失败：" + res.status);
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  const convs = (data && Array.isArray(data.convs)) ? data.convs : [];
  return { convs, etag: res.headers.get("ETag") };
}
async function chatWriteIndex(token) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
    if (chatIndexEtag) headers["If-Match"] = chatIndexEtag;
    const res = await fetch(chatContentUrl(CHAT_INDEX_FILE), {
      method: "PUT", headers, body: "\uFEFF" + JSON.stringify({ convs: chatConvs }),
    });
    if (res.ok) { const it = await res.json(); chatIndexEtag = it.eTag; return; }
    if (res.status === 412) { // merge by id, keep our edits
      const fresh = await chatReadIndex(token);
      const byId = {}; fresh.convs.forEach((c) => { byId[c.id] = c; });
      chatConvs.forEach((c) => { byId[c.id] = c; });
      chatConvs = Object.values(byId).sort(chatCmp);
      chatIndexEtag = fresh.etag;
      continue;
    }
    throw new Error("保存对话索引失败：" + res.status + " " + (await res.text()));
  }
  throw new Error("保存对话索引冲突，重试多次仍失败。");
}
function chatCmp(a, b) {
  const ua = a.updated || "", ub = b.updated || "";
  if (ua !== ub) return ub < ua ? -1 : 1;   // updated desc
  return (b.id || "") < (a.id || "") ? -1 : 1;
}

// ---- single conversation read/write --------------------------------------
async function chatReadConv(token, id) {
  const res = await fetch(chatContentUrl("chats/" + id + ".json"), { headers: { Authorization: "Bearer " + token } });
  if (res.status === 404) return { messages: [], etag: null };
  if (!res.ok) throw new Error("载入对话失败：" + res.status);
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  const messages = (data && Array.isArray(data.messages)) ? data.messages : [];
  const etag = res.headers.get("ETag");
  chatCacheSet(id, etag, messages);
  return { messages, etag };
}
async function chatWriteConv(token, id) {
  const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
  if (chatCurEtag) headers["If-Match"] = chatCurEtag;
  const res = await fetch(chatContentUrl("chats/" + id + ".json"), {
    method: "PUT", headers, body: "\uFEFF" + JSON.stringify({ messages: chatMessages }),
  });
  if (res.status === 412) { // conflict: overwrite without If-Match (last write wins for a single chat)
    delete headers["If-Match"];
    const res2 = await fetch(chatContentUrl("chats/" + id + ".json"), {
      method: "PUT", headers, body: "\uFEFF" + JSON.stringify({ messages: chatMessages }),
    });
    if (!res2.ok) throw new Error("保存对话失败：" + res2.status);
    const it2 = await res2.json(); chatCurEtag = it2.eTag; chatCacheSet(id, it2.eTag, chatMessages); return;
  }
  if (!res.ok) throw new Error("保存对话失败：" + res.status + " " + (await res.text()));
  const it = await res.json(); chatCurEtag = it.eTag; chatCacheSet(id, it.eTag, chatMessages);
}
async function chatDeleteConv(token, id) {
  chatCacheDelete(id);
  await fetch(`${chatDriveBase}:/${chatEncPath("chats/" + id + ".json")}`, {
    method: "DELETE", headers: { Authorization: "Bearer " + token },
  });
}

// ---- load ----------------------------------------------------------------
async function chatLoad() {
  const accountValue = account;
  const username = chatThinkingUsername(accountValue);
  if (chatLoaded && chatLoadedUsername === username) {
    chatRetryThinkingPreference();
    chatRetryCustomModelChanges(accountValue);
    return;
  }
  const generation = ++chatAccountGeneration;
  // Guarantee the UI is wired (idempotent) even if the boot-time call didn't
  // complete for any reason — this runs the moment the user opens the tab.
  try { chatWireEvents(); } catch (e) { console.warn("chatWireEvents (load) failed:", e); }
  if (CHAT_FOLDER_SHARE_URL.startsWith("PASTE-")) {
    setStatus("请先在 app.js 里填入 CHAT_FOLDER_SHARE_URL（对话文件夹分享链接）。", "error");
    return;
  }
  setStatus("正在载入对话…");
  const token = await getToken(accountValue);
  await chatResolveFolder(token);
  if (generation !== chatAccountGeneration || !chatThinkingAccountIsActive(username)) return;
  try { await chatLoadThinking(token, accountValue); }
  catch (e) { console.warn("thinking preference load:", e); }
  const idx = await chatReadIndex(token);
  if (generation !== chatAccountGeneration || !chatThinkingAccountIsActive(username)) return;
  chatConvs = idx.convs.slice().sort(chatCmp);
  chatIndexEtag = idx.etag;
  chatLoaded = true;
  chatLoadedUsername = username;
  chatRenderList();
  // Cloud model state is authoritative; stale local caches must not resurrect deletions.
  try {
    const cloud = await chatReadCustomModelsFile(token);
    if (generation !== chatAccountGeneration || !chatThinkingAccountIsActive(username)) return;
    chatModelsEtag = cloud.etag;
    const state = ChatModels.loadState(cloud, chatGetCustomModels(), chatGetRemovedModels());
    chatSaveCustomModels(state.custom);
    chatSaveRemovedModels(state.removed);
    chatRenderModels(chatLastModel);
    try { localStorage.setItem("chatModel", chatLastModel); } catch {}
    if (state.needsWrite) {
      chatQueueCustomModelChange({ type: "bootstrap" }, accountValue);
    }
    chatRetryCustomModelChanges(accountValue);
  } catch (e) { console.warn("custom-model sync (load) failed:", e); }
  if (generation !== chatAccountGeneration || !chatThinkingAccountIsActive(username)) return;
  // Always start on a fresh new conversation; existing ones are in the sidebar.
  chatNew();
  setStatus("已载入 " + chatConvs.length + " 个对话。", "ok", 1500);
}

// ---- conversation list rendering -----------------------------------------
function chatRenderList() {
  const box = els.aiConvList;
  box.innerHTML = "";
  if (!chatConvs.length) {
    box.innerHTML = '<p class="muted" style="padding:8px;">还没有对话，点“新对话”开始。</p>';
    return;
  }
  const q = chatSearchQuery;
  const list = q
    ? chatConvs.filter((c) => (c.title || "").toLowerCase().includes(q))
    : chatConvs;
  if (!list.length) {
    box.innerHTML = '<p class="muted" style="padding:8px;">无匹配对话。</p>';
    return;
  }
  list.forEach((c) => {
    const item = document.createElement("div");
    item.className = "ai-conv-item" + (c.id === chatCurId ? " active" : "");
    const t = document.createElement("span");
    t.className = "ai-conv-title";
    t.textContent = c.title || "新对话";
    t.onclick = () => chatOpen(c.id);
    const more = document.createElement("button");
    more.className = "ai-conv-more";
    more.textContent = "⋯";
    more.title = "更多";
    more.onclick = (e) => { e.stopPropagation(); chatOpenConvMenu(c.id, more); };
    item.appendChild(t);
    item.appendChild(more);
    box.appendChild(item);
  });
}

// Position and show the shared ⋯ popup menu (重命名 / 删除) next to the button
// that was clicked. A single fixed-position element is reused for every row so
// it is never clipped by the scrollable list's overflow.
function chatOpenConvMenu(id, anchorEl) {
  chatMenuId = id;
  const menu = els.aiConvMenu;
  if (!menu) return;
  const r = anchorEl.getBoundingClientRect();
  menu.classList.remove("hidden");
  // Measure now that it's visible, then clamp within the viewport.
  const mw = menu.offsetWidth || 140;
  const mh = menu.offsetHeight || 80;
  let left = r.right - mw;
  if (left < 6) left = 6;
  let top = r.bottom + 4;
  if (top + mh > window.innerHeight - 6) top = r.top - mh - 4; // flip up near bottom
  if (top < 6) top = 6;
  menu.style.left = left + "px";
  menu.style.top = top + "px";
}
function chatCloseConvMenu() {
  if (els.aiConvMenu) els.aiConvMenu.classList.add("hidden");
  chatMenuId = null;
}

// Rename a conversation. The title lives only in the index (chat-index.json),
// so we mutate chatConvs and persist via chatWriteIndex — chatWriteConv (the
// per-conversation messages file) is not involved. `updated` is left untouched
// so the sort order stays stable.
async function chatRename(id) {
  const c = chatConvs.find((x) => x.id === id);
  if (!c) return;
  const name = (prompt("重命名对话：", c.title || "新对话") || "").trim();
  if (!name || name === c.title) return;
  c.title = name.slice(0, 60);
  chatRenderList();
  if (id === chatCurId) els.aiTitle.textContent = c.title;
  try {
    await chatWriteIndex(await getToken());
    setStatus("已重命名。", "ok", 2000);
  } catch (e) {
    setStatus("重命名同步失败：" + (e.message || e), "warn", 5000);
  }
}

// ---- open / new / delete -------------------------------------------------
async function chatOpen(id) {
  chatSetStreamStatus("", "", 0);
  // Respond instantly: highlight the item, set the title, and close the mobile
  // sidebar BEFORE the (slow) network read so the UI never feels laggy.
  chatCurId = id;
  const meta = chatConvs.find((c) => c.id === id);
  els.aiTitle.textContent = (meta && meta.title) || "对话";
  chatRenderList();
  chatCloseSidebarMobile();

  // Show the cached copy immediately (秒开) if we have one; otherwise a spinner.
  const cached = chatCacheGet(id);
  if (cached) {
    chatMessages = cached.messages;
    chatCurEtag = cached.etag;
    chatRenderMessages();
  } else if (els.aiMessages) {
    els.aiMessages.innerHTML = '<div class="ai-loading">加载中…</div>';
  }

  // Revalidate against OneDrive in the background; re-render only if changed.
  let conv;
  try {
    const token = await getToken();
    conv = await chatReadConv(token, id);
  } catch (e) {
    if (!cached && els.aiMessages) {
      els.aiMessages.innerHTML = '<div class="ai-loading">载入失败：' + escapeHtml(e.message || String(e)) + "</div>";
    }
    return;
  }
  // Guard against a race: user may have opened another conversation meanwhile.
  if (chatCurId !== id) return;
  if (cached && conv.etag && cached.etag === conv.etag) return; // unchanged
  chatMessages = conv.messages;
  chatCurEtag = conv.etag;
  chatRenderMessages();
}
function chatNew() {
  chatSetStreamStatus("", "", 0);
  chatCurId = null;
  chatMessages = [];
  chatCurEtag = null;
  els.aiTitle.textContent = "新对话";
  chatRenderList();
  chatRenderMessages();
  els.aiInput.focus();
  chatCloseSidebarMobile();
}
async function chatDelete(id) {
  if (!confirm("删除这个对话？此操作无法撤销。")) return;
  const token = await getToken();
  await chatDeleteConv(token, id);
  chatConvs = chatConvs.filter((c) => c.id !== id);
  await chatWriteIndex(token);
  if (chatCurId === id) {
    if (chatConvs.length) await chatOpen(chatConvs[0].id);
    else chatNew();
  } else {
    chatRenderList();
  }
  setStatus("对话已删除。", "ok", 1500);
}

// ---- message rendering ---------------------------------------------------
function chatRenderMessages() {
  const box = els.aiMessages;
  box.innerHTML = "";
  if (!chatMessages.length) {
    box.innerHTML =
      '<div class="ai-empty">向 DeepSeek 提问吧 👋' +
      '<div class="ai-empty-note">Qwen- 开头为阿里云免费模型<br>其余为收费模型</div>' +
      '</div>';
    return;
  }
  chatMessages.forEach((m) => box.appendChild(chatBubble(m)));
  chatScrollBottom();
}
function chatBubble(m) {
  const wrap = document.createElement("div");
  wrap.className = "ai-msg ai-" + (m.role === "user" ? "user" : "assistant");
  if (m.role === "assistant" && m.reasoning) {
    const det = document.createElement("details");
    det.className = "ai-reasoning";
    const sum = document.createElement("summary");
    sum.textContent = "💭 思考过程";
    const rc = document.createElement("div");
    rc.className = "ai-reasoning-body";
    rc.textContent = m.reasoning;
    det.appendChild(sum);
    det.appendChild(rc);
    wrap.appendChild(det);
  }
  const body = document.createElement("div");
  body.className = "ai-msg-body";
  if (m.role === "assistant") body.innerHTML = blogRenderMarkdown(m.content || "");
  else body.textContent = m.content || "";
  wrap.appendChild(body);
  return wrap;
}
function chatScrollBottom() {
  const box = els.aiMessages;
  box.scrollTop = box.scrollHeight;
}
function chatClearTurnSpacer() {
  els.aiMessages?.querySelector(".ai-turn-spacer")?.remove();
}
function chatPositionTurnAtTop(userWrap, spacer) {
  const box = els.aiMessages;
  if (!box || !userWrap || !spacer) return;
  requestAnimationFrame(() => {
    // Reserve enough space below this turn for the user bubble to sit at the
    // top even while the assistant response is still short.
    const reserve = Math.max(0, box.clientHeight - userWrap.offsetHeight - 24);
    spacer.style.height = reserve + "px";
    const boxTop = box.getBoundingClientRect().top;
    const userTop = userWrap.getBoundingClientRect().top;
    box.scrollTop += userTop - boxTop - 6;
  });
}
function chatSetStreamStatus(text, cls, autoHideMs) {
  if (!els.aiStreamStatus) return;
  if (chatStatusTimer) { clearTimeout(chatStatusTimer); chatStatusTimer = null; }
  els.aiStreamStatus.textContent = text || "";
  els.aiStreamStatus.className = "ai-stream-status" + (cls ? " " + cls : "");
  els.aiStreamStatus.classList.toggle("hidden", !text);
  if (text && autoHideMs) {
    chatStatusTimer = setTimeout(() => {
      els.aiStreamStatus.classList.add("hidden");
      chatStatusTimer = null;
    }, autoHideMs);
  }
}

// ---- send (streaming) ----------------------------------------------------
async function chatSend() {
  if (chatSending) return;
  if (!els.aiInput || !els.aiMessages) return;
  const text = els.aiInput.value.trim();
  if (!text) return;
  chatSending = true;
  if (els.aiSendBtn) els.aiSendBtn.disabled = true;
  chatSetStreamStatus("正在输出…", "", 0);

  let acc = "";      // assistant content
  let reasoning = "";// reasoning content
  let liveBody = null;
  try {
    els.aiInput.value = "";
    chatClearTurnSpacer();

    // Append the user message, render it.
    chatMessages.push({ role: "user", content: text, created: new Date().toISOString() });
    els.aiMessages.querySelector(".ai-empty")?.remove();
    const userWrap = chatBubble({ role: "user", content: text });
    els.aiMessages.appendChild(userWrap);

    // Create a live assistant bubble to stream into.
    const liveWrap = document.createElement("div");
    liveWrap.className = "ai-msg ai-assistant";
    const reDet = document.createElement("details");
    reDet.className = "ai-reasoning hidden";
    reDet.open = true;
    const reSum = document.createElement("summary"); reSum.textContent = "💭 思考过程";
    const reBody = document.createElement("div"); reBody.className = "ai-reasoning-body";
    reDet.appendChild(reSum); reDet.appendChild(reBody);
    liveBody = document.createElement("div"); liveBody.className = "ai-msg-body";
    liveBody.innerHTML = '<span class="ai-cursor">▋</span>';
    liveWrap.appendChild(reDet); liveWrap.appendChild(liveBody);
    els.aiMessages.appendChild(liveWrap);
    const turnSpacer = document.createElement("div");
    turnSpacer.className = "ai-turn-spacer";
    turnSpacer.setAttribute("aria-hidden", "true");
    els.aiMessages.appendChild(turnSpacer);
    chatPositionTurnAtTop(userWrap, turnSpacer);

    const token = await getToken();
    // A "Qwen-" prefix in the dropdown value marks an Aliyun Bailian model.
    // Strip it to get the real model name and tell the Worker which provider to
    // use; the Worker translates the thinking params for Bailian.
    const selVal = els.aiModel.value || CHAT_MODELS[0];
    let provider = "deepseek", modelName = selVal;
    if (selVal.startsWith("Qwen-")) { provider = "bailian"; modelName = selVal.slice(5); }
    const body = {
      model: modelName,
      provider,
      messages: chatMessages.map((m) => ({ role: m.role, content: m.content })),
      stream: true,
    };
    if (els.aiThinking.checked) {
      body.thinking = { type: "enabled" };
      body.reasoning_effort = "high";
    } else {
      body.thinking = { type: "disabled" };
    }
    const res = await fetch(CHAT_API_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": "Bearer " + token },
      body: JSON.stringify(body),
    });
    if (!res.ok || !res.body) {
      const errTxt = await res.text().catch(() => "");
      throw new Error("请求失败 " + res.status + " " + errTxt);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      // Parse SSE lines: "data: {...}\n"
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (data === "[DONE]") continue;
        let obj;
        try { obj = JSON.parse(data); } catch { continue; }
        if (obj.error) { throw new Error(typeof obj.error === "string" ? obj.error : (obj.error.message || JSON.stringify(obj.error))); }
        const delta = obj.choices && obj.choices[0] && obj.choices[0].delta;
        if (!delta) continue;
        if (delta.reasoning_content) {
          reasoning += delta.reasoning_content;
          reDet.classList.remove("hidden");
          reBody.textContent = reasoning;
        }
        if (delta.content) {
          acc += delta.content;
          liveBody.innerHTML = blogRenderMarkdown(acc) + '<span class="ai-cursor">▋</span>';
        }
      }
    }
    liveBody.innerHTML = blogRenderMarkdown(acc);

    // Persist the assistant message.
    chatSetStreamStatus("正在保存…", "", 0);
    const msg = { role: "assistant", content: acc, created: new Date().toISOString() };
    if (reasoning) msg.reasoning = reasoning;
    chatMessages.push(msg);
    await chatPersistAfterTurn(text);
    chatSetStreamStatus("输出完成", "done", 3000);
  } catch (e) {
    const errHtml = '<span class="ai-error">出错了：' + escapeHtml(e.message || String(e)) + "</span>";
    if (liveBody) liveBody.innerHTML = errHtml;
    else setStatus("发送失败：" + (e.message || e), "error");
    chatSetStreamStatus("输出失败", "error", 5000);
    // Roll back the user message we optimistically added so a retry is clean.
    if (chatMessages.length && chatMessages[chatMessages.length - 1].role === "user") chatMessages.pop();
  } finally {
    chatSending = false;
    if (els.aiSendBtn) els.aiSendBtn.disabled = false;
  }
}

// After a successful turn: ensure a conversation id/title exist, save the
// conversation file, and update the index.
async function chatPersistAfterTurn(firstUserText) {
  const token = await getToken();
  const now = new Date().toISOString();
  if (!chatCurId) {
    chatCurId = "c" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const title = firstUserText.slice(0, 24) || "新对话";
    chatConvs.unshift({ id: chatCurId, title, updated: now });
    els.aiTitle.textContent = title;
  } else {
    const meta = chatConvs.find((c) => c.id === chatCurId);
    if (meta) meta.updated = now;
  }
  chatConvs.sort(chatCmp);
  await chatWriteConv(token, chatCurId);
  await chatWriteIndex(token);
  chatRenderList();
}

// ---- mobile sidebar toggle -----------------------------------------------
function chatSetSidebar(open) {
  if (!els.aiSidebar) return;
  els.aiSidebar.classList.toggle("open", open);
  const bd = els.aiBackdrop || document.getElementById("aiBackdrop");
  if (bd) bd.classList.toggle("show", open && window.innerWidth <= 700);
}
function chatCloseSidebarMobile() {
  if (window.innerWidth <= 700) chatSetSidebar(false);
}

// ---- wiring --------------------------------------------------------------
// ---- model dropdown (built-in + user-defined custom models) --------------
function chatGetCustomModels() {
  try {
    const arr = JSON.parse(localStorage.getItem("chatCustomModels") || "[]");
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}
function chatSaveCustomModels(arr) {
  try { localStorage.setItem("chatCustomModels", JSON.stringify(arr)); } catch {}
}

// ---- custom-model cross-device sync (OneDrive chat-models.json) ----------
// Only the user-defined custom models are synced. The selected model and any
// hidden built-ins stay device-local. localStorage remains the instant-open
// cache; the cloud file is the cross-device source of truth.
async function chatReadCustomModelsFile(token) {
  const res = await fetch(chatContentUrl(CHAT_MODELS_FILE), { headers: { Authorization: "Bearer " + token } });
  if (res.status === 404) return Object.assign(ChatModels.cloud(null, false), { etag: null });
  if (!res.ok) throw new Error("载入自定义模型失败：" + res.status);
  let data = null;
  try { data = await res.json(); }
  catch { throw new Error("自定义模型文件不是有效 JSON。"); }
  if (!data || typeof data !== "object" || !Array.isArray(data.custom) ||
      (Object.prototype.hasOwnProperty.call(data, "removed") && !Array.isArray(data.removed))) {
    throw new Error("自定义模型文件结构无效。");
  }
  return Object.assign(ChatModels.cloud(data, true), { etag: res.headers.get("ETag") });
}
// Apply one operation to freshly read cloud state. This preserves concurrent
// edits while preventing stale local caches from restoring deleted models.
async function chatSyncCustomModelsChange(token, change, username) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const fresh = await chatReadCustomModelsFile(token);
    if (!chatThinkingAccountIsActive(username)) {
      throw new Error("custom-model account changed");
    }
    const resolved = ChatModels.applyChange(
      fresh, change, chatGetCustomModels(), chatGetRemovedModels());
    const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
    if (fresh.etag) headers["If-Match"] = fresh.etag;
    else headers["If-None-Match"] = "*";
    if (!chatThinkingAccountIsActive(username)) {
      throw new Error("custom-model account changed");
    }
    const res = await fetch(chatContentUrl(CHAT_MODELS_FILE), {
      method: "PUT", headers,
      body: "\uFEFF" + JSON.stringify({ custom: resolved.custom, removed: resolved.removed }),
    });
    if (res.ok) {
      const it = await res.json();
      if (chatThinkingAccountIsActive(username)) {
        chatModelsEtag = it.eTag;
        chatSaveCustomModels(resolved.custom);
        chatSaveRemovedModels(resolved.removed);
        chatRenderModels(chatLastModel);
        try { localStorage.setItem("chatModel", chatLastModel); } catch {}
      }
      return resolved;
    }
    if (res.status === 409 || res.status === 412) {
      if (chatThinkingAccountIsActive(username)) chatModelsEtag = null;
      continue;
    }
    throw new Error("保存自定义模型失败：" + res.status);
  }
  throw new Error("保存自定义模型冲突，重试多次仍失败。");
}
function chatModelPendingKey(username) {
  return "chatModelOps:" + ChatPreferences.accountId(username);
}
function chatReadPendingModelChanges(username) {
  try {
    const value = JSON.parse(localStorage.getItem(chatModelPendingKey(username)) || "[]");
    return Array.isArray(value) ? value : [];
  } catch { return []; }
}
function chatWritePendingModelChanges(username, changes) {
  try { localStorage.setItem(chatModelPendingKey(username), JSON.stringify(changes)); } catch {}
}
function chatProcessCustomModelChanges(accountValue) {
  if (!accountValue) return;
  const username = chatThinkingUsername(accountValue);
  chatModelsSaveQueue = chatModelsSaveQueue.catch(() => {}).then(async () => {
    if (!chatThinkingAccountIsActive(username)) return;
    let pending = chatReadPendingModelChanges(username);
    if (!pending.length) return;
    const token = await getToken(accountValue);
    await chatResolveFolder(token);
    while (pending.length && chatThinkingAccountIsActive(username)) {
      const current = pending[0];
      await chatSyncCustomModelsChange(token, current, username);
      // Re-read so an operation appended while the request was in flight is kept.
      pending = chatReadPendingModelChanges(username).filter((item) => item.id !== current.id);
      chatWritePendingModelChanges(username, pending);
    }
  }).catch((e) => console.warn("custom-model sync:", e));
}
function chatQueueCustomModelChange(change, accountValue) {
  accountValue = accountValue || account;
  if (!accountValue) return;
  const username = chatThinkingUsername(accountValue);
  const pending = chatReadPendingModelChanges(username);
  pending.push(Object.assign({
    id: Date.now().toString(36) + Math.random().toString(36).slice(2),
  }, change));
  chatWritePendingModelChanges(username, pending);
  chatProcessCustomModelChanges(accountValue);
}
function chatRetryCustomModelChanges(accountValue) {
  chatProcessCustomModelChanges(accountValue);
}

// Built-in models the user has chosen to hide from the dropdown.
function chatGetRemovedModels() {
  try {
    const arr = JSON.parse(localStorage.getItem("chatRemovedModels") || "[]");
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}
function chatSaveRemovedModels(arr) {
  try { localStorage.setItem("chatRemovedModels", JSON.stringify(arr)); } catch {}
}
// The full, visible model list (built-in + custom, minus removed).
function chatModelList() {
  const removed = chatGetRemovedModels();
  const list = [];
  CHAT_MODELS.forEach((m) => { if (!removed.includes(m)) list.push(m); });
  chatGetCustomModels().forEach((m) => { if (!list.includes(m) && !removed.includes(m)) list.push(m); });
  if (!list.length) list.push(CHAT_MODELS[0]); // never leave the dropdown empty
  return list;
}
function chatRenderModels(selected) {
  const sel = els.aiModel;
  if (!sel) return;
  sel.innerHTML = "";
  const list = chatModelList();
  list.forEach((m) => {
    const o = document.createElement("option");
    o.value = m; o.textContent = m;
    sel.appendChild(o);
  });
  const cust = document.createElement("option");
  cust.value = "__custom__"; cust.textContent = "＋ 自定义…";
  sel.appendChild(cust);
  // Always offer a delete entry as long as there's more than one model.
  if (list.length > 1) {
    const del = document.createElement("option");
    del.value = "__delete__"; del.textContent = "－ 删除模型…";
    sel.appendChild(del);
  }
  const want = selected && list.includes(selected) ? selected : list[0];
  sel.value = want;
  chatLastModel = want;
}

function chatWireEvents() {
  // Defensive: if the AI UI isn't present (e.g. an old cached index.html is
  // being served alongside a new app.js), skip wiring entirely so we never
  // throw and brick the rest of boot() (MSAL init, login, etc.).
  if (!els.aiApp || !els.aiModel) return;
  if (chatWired) return;   // idempotent: safe to call from boot() and chatLoad()
  chatWired = true;

  // ---- Wire the CRITICAL handlers FIRST, before anything that could throw
  // (model dropdown / localStorage), so the 发送 button is always usable. ----
  if (els.aiSendBtn) els.aiSendBtn.onclick = () => chatSend();
  if (els.aiThinking) els.aiThinking.onchange = () => chatQueueThinkingSave(els.aiThinking.checked);
  if (els.aiNewChatBtn) els.aiNewChatBtn.onclick = () => chatNew();
  if (els.aiConvSearch) {
    els.aiConvSearch.oninput = () => {
      chatSearchQuery = els.aiConvSearch.value.trim().toLowerCase();
      chatRenderList();
    };
  }
  if (els.aiConvMenu) {
    els.aiConvMenu.querySelectorAll(".ai-conv-menu-item").forEach((it) => {
      it.onclick = (e) => {
        e.stopPropagation();
        const id = chatMenuId;
        const act = it.dataset.act;
        chatCloseConvMenu();
        if (!id) return;
        if (act === "rename") chatRename(id);
        else if (act === "delete") chatDelete(id);
      };
    });
    // Close on outside-click, list scroll, or window resize.
    document.addEventListener("click", (e) => {
      if (!els.aiConvMenu.contains(e.target)) chatCloseConvMenu();
    });
    if (els.aiConvList) els.aiConvList.addEventListener("scroll", chatCloseConvMenu);
    window.addEventListener("resize", chatCloseConvMenu);
  }
  if (els.aiInput) {
    els.aiInput.addEventListener("keydown", (e) => {
      // Enter sends; Shift+Enter makes a newline.
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); chatSend(); }
    });
  }
  if (els.aiToggleSidebar) {
    els.aiToggleSidebar.onclick = () => chatSetSidebar(!els.aiSidebar.classList.contains("open"));
  }
  const bd = els.aiBackdrop || document.getElementById("aiBackdrop");
  if (bd) bd.onclick = () => chatSetSidebar(false);

  // ---- Non-critical: model dropdown (built-in + saved custom + "自定义…") ----
  let savedModel = CHAT_MODELS[0];
  try { savedModel = localStorage.getItem("chatModel") || CHAT_MODELS[0]; } catch {}
  chatRenderModels(savedModel);
  els.aiModel.onchange = () => {
    if (els.aiModel.value === "__custom__") {
      const name = (prompt(
        "输入模型名称：\n\n" +
        "• DeepSeek 模型：直接填模型 ID，如 deepseek-v5-pro\n" +
        "• 百炼(阿里云 DashScope)模型：加 Qwen- 前缀，如 Qwen-qwen-max\n\n" +
        "注意：Qwen- 前缀是路由标记（走百炼），去掉前缀后须与百炼控制台的真实模型 ID 完全一致。"
      ) || "").trim();
      if (name) {
        // Re-adding: un-hide a previously removed built-in, or store a new custom.
        const removed = chatGetRemovedModels();
        if (removed.includes(name)) chatSaveRemovedModels(removed.filter((m) => m !== name));
        const arr = chatGetCustomModels();
        if (!CHAT_MODELS.includes(name) && !arr.includes(name)) {
          arr.push(name); chatSaveCustomModels(arr);
          chatQueueCustomModelChange({ type: "add-custom", name });
        } else if (CHAT_MODELS.includes(name)) {
          chatQueueCustomModelChange({ type: "unhide-built-in", name });
        }
        chatRenderModels(name);
      } else {
        chatRenderModels(chatLastModel);   // cancelled: revert
      }
    } else if (els.aiModel.value === "__delete__") {
      const list = chatModelList();
      const name = (prompt(
        "输入要删除的模型名称：\n\n可删除：" + list.join("、")
      ) || "").trim();
      if (name && list.includes(name)) {
        // Custom models are removed from the custom list; built-ins are hidden.
        const custom = chatGetCustomModels();
        if (custom.includes(name)) {
          chatSaveCustomModels(custom.filter((m) => m !== name));
          chatQueueCustomModelChange({ type: "delete-custom", name });
        } else {
          const removed = chatGetRemovedModels();
          if (!removed.includes(name)) { removed.push(name); chatSaveRemovedModels(removed); }
          chatQueueCustomModelChange({ type: "hide-built-in", name });
        }
        // If the deleted model was the current default, fall back to the first remaining one.
        const remaining = chatModelList();
        const keep = chatLastModel === name ? remaining[0] : chatLastModel;
        if (chatLastModel === name) { try { localStorage.setItem("chatModel", keep); } catch {} }
        chatRenderModels(keep);
        setStatus("已删除模型：" + name, "ok", 1500);
      } else {
        if (name) setStatus("未找到可删除的模型：" + name, "warn", 2000);
        chatRenderModels(chatLastModel);   // cancelled: revert
      }
    }
    chatLastModel = els.aiModel.value;
    try { localStorage.setItem("chatModel", chatLastModel); } catch {}
  };
}
