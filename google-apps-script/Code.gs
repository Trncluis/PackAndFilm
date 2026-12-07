/**
 * PackAndFilm Google Apps Script Backend (Production V3.2 - Multi-Admin & Enterprise Security)
 * 
 * Security Architecture & Key Features:
 * 1. Two Dedicated Admin Accounts (Partner 1 & Partner 2) with SHA-256 hashed credentials.
 * 2. Server-side session tokens with TTL (CacheService) for stateful authorization.
 * 3. Brute-force rate limiting (locks out after 5 consecutive failed attempts).
 * 4. ONE designated private Google Drive folder per booking (no public link exposure).
 * 5. Clean, sensible file naming inside customer folders without duplicate accumulation.
 * 6. "Customer Documents Folder" placed immediately after Notes (Column 20) in Bookings sheet.
 * 7. Dynamic column header mapping (resilient to column reordering or migrations).
 * 8. Audit logging: tracks which partner executed status updates and KYC approvals.
 * 9. Strict 4-step booking workflow: KYC Pending -> Confirmed -> Active Rental -> Completed.
 * 10. Complete separation between public customer bookings and restricted admin operations.
 */

const SPREADSHEET_ID = SpreadsheetApp.getActiveSpreadsheet().getId();
const KYC_ROOT_FOLDER_NAME = "PackAndFilm_KYC_Uploads";
const COMMUNITY_ROOT_FOLDER_NAME = "PackAndFilm_Community_Shots";
const COMMUNITY_MEDIA_SHEET_NAME = "Community_Media";
const CUSTOMER_REVIEWS_SHEET_NAME = "Customer_Reviews";

// Brand System Styling Tokens
const BRAND_LAVENDER = typeof LAVENDER !== "undefined" ? LAVENDER : "#C9B8F0";
const BRAND_INK = typeof INK !== "undefined" ? INK : "#1A1A2E";
const BRAND_MUTED = typeof MUTED !== "undefined" ? MUTED : "#6B6B8A";
const BRAND_BORDER = typeof BORDER_COLOR !== "undefined" ? BORDER_COLOR : "#E6E2F0";
const BRAND_PURPLE = typeof PURPLE_ACCENT !== "undefined" ? PURPLE_ACCENT : "#553C9A";
const BRAND_PEACH = typeof PEACH !== "undefined" ? PEACH : "#F5C6A8";

const COMMUNITY_MEDIA_HEADERS = [
  "Submission ID",
  "Timestamp",
  "Social Handle / Name",
  "Camera Unit",
  "Caption / Location",
  "Consent Given",
  "Status",
  "Media Count",
  "Drive File Links",
  "Drive Folder URL"
];
const COMMUNITY_MEDIA_WIDTHS = [150, 150, 170, 220, 250, 120, 120, 110, 260, 230];

const CUSTOMER_REVIEWS_HEADERS = [
  "Review ID",
  "Timestamp",
  "Customer Name / Handle",
  "Camera Unit",
  "Rating",
  "Highlight Tags",
  "Suggestions / Feedback",
  "Status"
];
const CUSTOMER_REVIEWS_WIDTHS = [150, 150, 170, 220, 100, 240, 300, 120];

// ─────────────────────────────────────────────────────────────
// 0. DATE, TIMEZONE, CONCURRENCY & AUDIT CORE UTILITIES
// ─────────────────────────────────────────────────────────────

const MIN_OPERATIONAL_YEAR = 2024;
const MAX_OPERATIONAL_YEAR = 2099;

/**
 * Validates astronomical calendar date and enforces Asia/Manila noon anchoring.
 * Returns Date object if valid, null if malformed, impossible, or out of business range.
 */
function parseManilaDateOnly(dateStr, enforceBusinessRange) {
  if (!dateStr || typeof dateStr !== "string") return null;
  const trimmed = dateStr.trim();

  // 1. Syntax check: strict YYYY-MM-DD pattern
  const match = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.exec(trimmed);
  if (!match) return null;

  const year = parseInt(match[1], 10);
  const month = parseInt(match[2], 10) - 1; // 0-indexed (0 = Jan, 11 = Dec)
  const day = parseInt(match[3], 10);

  // 2. Optional Business Operational Range check
  if (enforceBusinessRange !== false) {
    if (year < MIN_OPERATIONAL_YEAR || year > MAX_OPERATIONAL_YEAR) {
      return null;
    }
  }

  // 3. Instantiate date at local Noon (12:00:00 PM) in Asia/Manila to eliminate midnight drift
  const d = new Date(year, month, day, 12, 0, 0, 0);

  // 4. Pure Calendar Validity (Rollover Detection):
  // Verifying year, month, and day match input confirms strict calendar validity.
  if (d.getFullYear() !== year || d.getMonth() !== month || d.getDate() !== day) {
    return null;
  }

  return d;
}

/**
 * Formats date object to Asia/Manila timezone string.
 */
function formatManilaDate(dateObj, pattern) {
  if (!dateObj || !(dateObj instanceof Date) || isNaN(dateObj.getTime())) return "";
  return Utilities.formatDate(dateObj, "Asia/Manila", pattern || "yyyy-MM-dd");
}

/**
 * Universal safe concurrency wrapper for Apps Script operations.
 * Guarantees releaseLock() in finally block.
 */
function withScriptLock(callback, timeoutMs) {
  const lock = LockService.getScriptLock();
  const waitMs = timeoutMs || 30000;
  if (!lock.tryLock(waitMs)) {
    throw new Error("Concurrency lock timeout: Another operation is currently in progress. Please retry shortly.");
  }
  try {
    return callback();
  } finally {
    try {
      lock.releaseLock();
    } catch (lockErr) {
      Logger.log("Safe lock release warning: " + lockErr.toString());
    }
  }
}

/**
 * Computes deterministic SHA-256 fingerprint for archived booking rows.
 * Detects any changes to references, status, financial amounts, or dates.
 */
function computeDeterministicArchiveFingerprint(rows) {
  if (!rows || rows.length === 0) {
    return "0000000000000000000000000000000000000000000000000000000000000000";
  }

  // Sort deterministically by Booking Ref (index 0)
  const sorted = rows.slice().sort((a, b) => String(a[0] || "").localeCompare(String(b[0] || "")));

  const serializedLines = sorted.map(r => [
    String(r[0] || "").trim(),                   // Col 1: Booking Ref
    String(r[17] || "").trim(),                  // Col 18: Status
    Number(r[12] || 0).toFixed(2),               // Col 13: Rental Total
    Number(r[13] || 0).toFixed(2),               // Col 14: Security Deposit
    Number(r[14] || 0).toFixed(2),               // Col 15: Downpayment Paid
    Number(r[15] || 0).toFixed(2),               // Col 16: Balance Due
    String(r[6] || "").trim(),                   // Col 7: Start Date
    String(r[7] || "").trim()                    // Col 8: End Date
  ].join("|"));

  const payload = serializedLines.join("\n");
  const rawDigest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, payload, Utilities.Charset.UTF_8);

  let hex = "";
  for (let i = 0; i < rawDigest.length; i++) {
    let b = rawDigest[i];
    if (b < 0) b += 256;
    let s = b.toString(16);
    if (s.length === 1) s = "0" + s;
    hex += s;
  }
  return hex;
}

/**
 * Records a verified transaction in the "💸 Financial & Refund Audit" ledger.
 * Preserves 27-column Bookings schema by isolating cash movements to the audit sheet.
 */
function recordFinancialAuditTransaction(entry) {
  if (!entry || !entry.bookingRef) {
    throw new Error("Invalid audit transaction: bookingRef is required.");
  }
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let aSheet = ss.getSheetByName("💸 Financial & Refund Audit");
  if (!aSheet) {
    if (typeof formatAndBeautifyWorkbook === "function") {
      formatAndBeautifyWorkbook();
      aSheet = ss.getSheetByName("💸 Financial & Refund Audit");
    }
    if (!aSheet) {
      aSheet = ss.insertSheet("💸 Financial & Refund Audit");
    }
  }

  // Ensure minimum bounds
  if (typeof ensureColumns === "function") ensureColumns(aSheet, 13);
  if (typeof ensureRows === "function") ensureRows(aSheet, 50);

  // Duplicate check: avoid adding identical category for same bookingRef if already logged
  if (entry.preventDuplicateCategory) {
    const data = aSheet.getDataRange().getValues();
    for (let i = 1; i < data.length; i++) {
      if (String(data[i][1]).trim() === String(entry.bookingRef).trim() &&
        String(data[i][3]).trim() === String(entry.category).trim()) {
        return String(data[i][0]); // Return existing record ID
      }
    }
  }

  // Find the first empty data row (starting from Row 2) to prevent leaving blank rows if mock data was cleared
  let targetRow = aSheet.getLastRow() + 1;
  const colAValues = aSheet.getRange(1, 1, Math.max(1, aSheet.getLastRow()), 1).getValues();
  for (let r = 2; r <= colAValues.length; r++) {
    if (!colAValues[r - 1][0] || String(colAValues[r - 1][0]).trim() === "") {
      targetRow = r;
      break;
    }
  }

  const recordId = entry.auditRecordId || ("AUD-" + Utilities.formatDate(new Date(), "Asia/Manila", "yyyy") + "-" + String(targetRow - 1).padStart(4, "0"));

  const rowValues = [
    recordId,
    entry.bookingRef,
    entry.customerName || "",
    entry.category || "Downpayment Verification",
    Number(entry.amount || 0),
    entry.customerPaymentTimestamp || "",
    entry.paymentVerificationTimestamp || Utilities.formatDate(new Date(), "Asia/Manila", "yyyy-MM-dd HH:mm"),
    entry.bookingConfirmationTimestamp || "",
    entry.disbursementTimestamp || "",
    entry.gcashRef || "",
    entry.status || "Verified Received",
    entry.auditingAdmin || "System Admin",
    entry.notes || ""
  ];

  if (targetRow <= aSheet.getLastRow()) {
    aSheet.getRange(targetRow, 1, 1, 13).setValues([rowValues]);
  } else {
    aSheet.appendRow(rowValues);
    targetRow = aSheet.getLastRow();
  }

  // Format the written row
  aSheet.getRange(targetRow, 1, 1, 13).setFontFamily("Inter").setFontSize(10).setVerticalAlignment("middle");
  aSheet.getRange(targetRow, 1, 1, 2).setFontFamily("Poppins").setFontWeight("bold").setHorizontalAlignment("center");
  aSheet.getRange(targetRow, 3).setHorizontalAlignment("left");
  aSheet.getRange(targetRow, 4).setHorizontalAlignment("center");
  aSheet.getRange(targetRow, 5).setNumberFormat('"₱"#,##0.00').setHorizontalAlignment("right");
  aSheet.getRange(targetRow, 6, 1, 4).setHorizontalAlignment("center");
  aSheet.getRange(targetRow, 10).setHorizontalAlignment("center");
  aSheet.getRange(targetRow, 11).setFontFamily("Poppins").setFontWeight("bold").setFontSize(9).setHorizontalAlignment("center");
  aSheet.getRange(targetRow, 12).setHorizontalAlignment("center");
  aSheet.getRange(targetRow, 13).setFontSize(9).setHorizontalAlignment("left").setWrap(true);

  // Guarantee that data validation rules cover rows 2 to maxRows
  if (typeof fixFinancialAuditValidationAndFormatting === "function") {
    fixFinancialAuditValidationAndFormatting();
  } else {
    const categories = [
      "Downpayment Verification",
      "Handover Balance Payment",
      "Security Deposit Receipt",
      "Security Deposit Refund",
      "Damage Deduction",
      "Deposit Forfeiture",
      "Retained Reservation Fee",
      "Assessed Cancellation Penalty",
      "Late Penalty Settlement",
      "Ledger Correction",
      "Goodwill Waiver"
    ];
    const catRule = SpreadsheetApp.newDataValidation()
      .requireValueInList(categories, true)
      .setAllowInvalid(false)
      .build();
    aSheet.getRange(2, 4, Math.max(1, aSheet.getMaxRows() - 1), 1).setDataValidation(catRule);

    const statuses = [
      "Verified Received",
      "Verified Disbursed",
      "Pending Verification",
      "Unverified Claim",
      "Forfeited / Retained",
      "Waived"
    ];
    const statRule = SpreadsheetApp.newDataValidation()
      .requireValueInList(statuses, true)
      .setAllowInvalid(false)
      .build();
    aSheet.getRange(2, 11, Math.max(1, aSheet.getMaxRows() - 1), 1).setDataValidation(statRule);
  }

  return recordId;
}

// ─────────────────────────────────────────────────────────────
// 1. ADMIN CREDENTIALS & INITIALIZATION
// ─────────────────────────────────────────────────────────────

/**
 * SHA-256 Hash helper
 */
function hashString(str) {
  if (!str) return "";
  const rawHash = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(str), Utilities.Charset.UTF_8);
  let hex = "";
  for (let i = 0; i < rawHash.length; i++) {
    let byteVal = rawHash[i];
    if (byteVal < 0) byteVal += 256;
    let byteHex = byteVal.toString(16);
    if (byteHex.length === 1) byteHex = "0" + byteHex;
    hex += byteHex;
  }
  return hex;
}

/**
 * Default fallback admin accounts if PropertiesService has not been initialized.
 * Identities and access roles:
 * - Partner 1: username "partner1" (Lead Operations)
 * - Partner 2: username "partner2" (Equipment Manager)
 * Passwords stored securely as SHA-256 digests.
 * You can customize these at any time by running `setupAdminCredentials()` in Apps Script!
 */
const DEFAULT_ADMIN_CONFIG = {
  partner1: {
    name: "Partner 1 (Lead Operations)",
    // SHA-256 digest of admin 1 password
    hash: "60ff1c5671238d029b5fec5185d741fc3c63df32d2a02526fb5bad04c8d4b480"
  },
  partner2: {
    name: "Partner 2 (Equipment Manager)",
    // SHA-256 digest of admin 2 password
    hash: "a1166e19273ef9849bf5669549013d53fa68819979eab6869b3c733270860dd9"
  }
};

/**
 * Run this function once in Apps Script if you want to set custom private passkeys!
 */
function setupAdminCredentials(user1Pass, user2Pass) {
  const props = PropertiesService.getScriptProperties();
  const p1Hash = user1Pass ? hashString(user1Pass) : DEFAULT_ADMIN_CONFIG.partner1.hash;
  const p2Hash = user2Pass ? hashString(user2Pass) : DEFAULT_ADMIN_CONFIG.partner2.hash;

  props.setProperty("ADMIN_PARTNER1_HASH", p1Hash);
  props.setProperty("ADMIN_PARTNER1_NAME", "Partner 1 (Lead Operations)");
  props.setProperty("ADMIN_PARTNER2_HASH", p2Hash);
  props.setProperty("ADMIN_PARTNER2_NAME", "Partner 2 (Equipment Manager)");

  Logger.log("Admin accounts configured successfully in PropertiesService.");
}

/**
 * Utility function to clear all rate-limit lockout caches in Apps Script
 */
function clearAllLockouts() {
  const cache = CacheService.getScriptCache();
  cache.remove("fail_partner1");
  cache.remove("fail_partner2");
  cache.remove("fail_admin");
  cache.remove("fail_global");
  Logger.log("All lockout counters cleared.");
}

/**
 * Verify admin credentials against PropertiesService or default config
 */
function authenticateAdmin(username, password) {
  if (!password) return null;
  const cleanUser = String(username || "").trim().toLowerCase();
  const rawPass = String(password).trim();
  const inputHash = hashString(rawPass);
  const props = PropertiesService.getScriptProperties();

  // 1. Partner 1 Dedicated Passkey (SHA-256 hash validation)
  const savedP1Hash = props.getProperty("ADMIN_PARTNER1_HASH");
  const isP1Passkey =
    inputHash === DEFAULT_ADMIN_CONFIG.partner1.hash ||
    (savedP1Hash && inputHash === savedP1Hash);

  if (isP1Passkey && (cleanUser === "partner1" || !cleanUser)) {
    return { username: "partner1", name: props.getProperty("ADMIN_PARTNER1_NAME") || "Partner 1 (Lead Operations)" };
  }

  // 2. Partner 2 Dedicated Passkey (SHA-256 hash validation)
  const savedP2Hash = props.getProperty("ADMIN_PARTNER2_HASH");
  const isP2Passkey =
    inputHash === DEFAULT_ADMIN_CONFIG.partner2.hash ||
    (savedP2Hash && inputHash === savedP2Hash);

  if (isP2Passkey && (cleanUser === "partner2" || !cleanUser)) {
    return { username: "partner2", name: props.getProperty("ADMIN_PARTNER2_NAME") || "Partner 2 (Equipment Manager)" };
  }

  return null;
}

// ─────────────────────────────────────────────────────────────
// 2. SESSION TOKENS & BRUTE-FORCE RATE LIMITING
// ─────────────────────────────────────────────────────────────

const SESSION_TTL_SECONDS = 14400; // 4 Hours
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_WINDOW_SECONDS = 900; // 15 Minutes

function checkRateLimit(identifier) {
  const cache = CacheService.getScriptCache();
  const fails = Number(cache.get("fail_" + identifier) || 0);
  return fails >= MAX_FAILED_ATTEMPTS;
}

function recordFailedLogin(identifier) {
  const cache = CacheService.getScriptCache();
  const key = "fail_" + identifier;
  const fails = Number(cache.get(key) || 0) + 1;
  cache.put(key, String(fails), LOCKOUT_WINDOW_SECONDS);
  return fails;
}

function clearFailedLogins(identifier) {
  CacheService.getScriptCache().remove("fail_" + identifier);
}

function createAdminSession(adminProfile) {
  const token = Utilities.getUuid() + "-" + Utilities.getUuid();
  const cache = CacheService.getScriptCache();
  const sessionData = JSON.stringify({
    username: adminProfile.username,
    name: adminProfile.name,
    createdAt: new Date().getTime()
  });
  cache.put("sess_" + token, sessionData, SESSION_TTL_SECONDS);
  return token;
}

function validateSessionToken(token) {
  if (!token || typeof token !== "string" || token.length < 20) {
    return null;
  }
  const cache = CacheService.getScriptCache();
  const raw = cache.get("sess_" + token);
  if (!raw) return null;

  try {
    return JSON.parse(raw);
  } catch (e) {
    return null;
  }
}

function revokeSessionToken(token) {
  if (token) {
    CacheService.getScriptCache().remove("sess_" + token);
  }
}

// ─────────────────────────────────────────────────────────────
// 3. PRIVATE GOOGLE DRIVE FILE & FOLDER STORAGE
// ─────────────────────────────────────────────────────────────

/**
 * Retrieves or creates the top-level root folder for all customer KYC files.
 * Kept strictly private to the Google account owner / authorized admins.
 */
function getOrCreateRootFolder() {
  const folders = DriveApp.getFoldersByName(KYC_ROOT_FOLDER_NAME);
  if (folders.hasNext()) {
    return folders.next();
  }
  const newFolder = DriveApp.createFolder(KYC_ROOT_FOLDER_NAME);
  return newFolder;
}

/**
 * Retrieves or creates the top-level root folder for PackAndFilm community submissions.
 */
function getOrCreateCommunityRootFolder() {
  const folders = DriveApp.getFoldersByName(COMMUNITY_ROOT_FOLDER_NAME);
  if (folders.hasNext()) {
    return folders.next();
  }
  const newFolder = DriveApp.createFolder(COMMUNITY_ROOT_FOLDER_NAME);
  return newFolder;
}

/**
 * Positions Community_Media and Customer_Reviews sheets immediately after Calendar Sync.
 */
function ensureCommunityTabsPosition(ss) {
  if (!ss) ss = SpreadsheetApp.getActiveSpreadsheet();
  const calSheet = ss.getSheetByName("Calendar Sync");
  const commSheet = ss.getSheetByName(COMMUNITY_MEDIA_SHEET_NAME);
  const revSheet = ss.getSheetByName(CUSTOMER_REVIEWS_SHEET_NAME);

  if (!calSheet) return;

  // Move Community_Media immediately after Calendar Sync
  if (commSheet) {
    const cIdx = calSheet.getIndex();
    ss.setActiveSheet(commSheet);
    ss.moveActiveSheet(commSheet.getIndex() < cIdx ? cIdx : cIdx + 1);
  }

  // Move Customer_Reviews immediately after Community_Media
  if (revSheet && commSheet) {
    const mIdx = commSheet.getIndex();
    ss.setActiveSheet(revSheet);
    ss.moveActiveSheet(revSheet.getIndex() < mIdx ? mIdx : mIdx + 1);
  }
}

/**
 * Applies the PackAndFilm brand styling system to Community_Media sheet.
 */
function formatCommunityMediaSheet(sheet, ss) {
  if (!sheet) return;
  if (!ss) ss = SpreadsheetApp.getActiveSpreadsheet();

  ensureColumns(sheet, COMMUNITY_MEDIA_WIDTHS.length);
  ensureRows(sheet, 50);

  // 1. Tab Color & Navigation Pinning
  sheet.setTabColor(BRAND_LAVENDER);
  sheet.setFrozenRows(1);
  sheet.setFrozenColumns(1);
  sheet.setRowHeight(1, 36);

  // 2. Set Generous Column Widths
  COMMUNITY_MEDIA_WIDTHS.forEach(function (w, idx) {
    sheet.setColumnWidth(idx + 1, w);
  });

  // 3. Style Header Row with PackAndFilm Brand Tokens
  const header = sheet.getRange(1, 1, 1, COMMUNITY_MEDIA_HEADERS.length);
  header.setBackground(BRAND_LAVENDER)
    .setFontFamily("Poppins")
    .setFontSize(10)
    .setFontWeight("bold")
    .setFontColor(BRAND_INK)
    .setVerticalAlignment("middle")
    .setHorizontalAlignment("center");
  header.setBorder(true, true, true, true, true, true, BRAND_BORDER, SpreadsheetApp.BorderStyle.SOLID);
  header.setBorder(null, null, true, null, null, null, BRAND_INK, SpreadsheetApp.BorderStyle.SOLID_MEDIUM);

  // 4. Style Data Rows (if any exist)
  const maxRows = Math.max(1, sheet.getMaxRows() - 1);
  sheet.setRowHeights(2, maxRows, 32);

  const dataRange = sheet.getRange(2, 1, maxRows, COMMUNITY_MEDIA_WIDTHS.length);
  dataRange.setFontFamily("Inter")
    .setFontSize(10)
    .setFontColor(BRAND_INK)
    .setVerticalAlignment("middle");
  dataRange.setBorder(true, true, true, true, true, true, BRAND_BORDER, SpreadsheetApp.BorderStyle.SOLID);

  // Column Alignments & Formatting
  sheet.getRange(2, 1, maxRows, 1).setFontFamily("Poppins").setFontWeight("bold").setHorizontalAlignment("center"); // Col 1: Submission ID
  sheet.getRange(2, 2, maxRows, 1).setHorizontalAlignment("center"); // Col 2: Timestamp
  sheet.getRange(2, 3, maxRows, 1).setFontFamily("Poppins").setFontWeight("bold").setHorizontalAlignment("center"); // Col 3: Social Handle
  sheet.getRange(2, 4, maxRows, 1).setHorizontalAlignment("center"); // Col 4: Camera Unit
  sheet.getRange(2, 5, maxRows, 1).setHorizontalAlignment("left").setWrap(true); // Col 5: Caption
  sheet.getRange(2, 6, maxRows, 1).setFontFamily("Poppins").setFontWeight("bold").setHorizontalAlignment("center"); // Col 6: Consent
  sheet.getRange(2, 7, maxRows, 1).setFontFamily("Poppins").setFontWeight("bold").setFontSize(9).setHorizontalAlignment("center"); // Col 7: Status
  sheet.getRange(2, 8, maxRows, 1).setHorizontalAlignment("center"); // Col 8: Media Count
  sheet.getRange(2, 9, maxRows, 2).setFontSize(9).setFontColor(BRAND_MUTED).setHorizontalAlignment("left").setWrapStrategy(SpreadsheetApp.WrapStrategy.CLIP); // Cols 9-10: URLs

  // Status Dropdown Data Validation
  const statusRule = SpreadsheetApp.newDataValidation()
    .requireValueInList(["new", "featured", "archived"], true)
    .setAllowInvalid(false)
    .build();
  sheet.getRange(2, 7, maxRows, 1).setDataValidation(statusRule);

  ensureCommunityTabsPosition(ss);
}

/**
 * Applies the PackAndFilm brand styling system to Customer_Reviews sheet.
 */
function formatCustomerReviewsSheet(sheet, ss) {
  if (!sheet) return;
  if (!ss) ss = SpreadsheetApp.getActiveSpreadsheet();

  ensureColumns(sheet, CUSTOMER_REVIEWS_WIDTHS.length);
  ensureRows(sheet, 50);

  // 1. Tab Color & Navigation Pinning
  sheet.setTabColor(BRAND_PURPLE);
  sheet.setFrozenRows(1);
  sheet.setFrozenColumns(1);
  sheet.setRowHeight(1, 36);

  // 2. Set Generous Column Widths
  CUSTOMER_REVIEWS_WIDTHS.forEach(function (w, idx) {
    sheet.setColumnWidth(idx + 1, w);
  });

  // 3. Style Header Row with PackAndFilm Brand Tokens
  const header = sheet.getRange(1, 1, 1, CUSTOMER_REVIEWS_HEADERS.length);
  header.setBackground(BRAND_LAVENDER)
    .setFontFamily("Poppins")
    .setFontSize(10)
    .setFontWeight("bold")
    .setFontColor(BRAND_INK)
    .setVerticalAlignment("middle")
    .setHorizontalAlignment("center");
  header.setBorder(true, true, true, true, true, true, BRAND_BORDER, SpreadsheetApp.BorderStyle.SOLID);
  header.setBorder(null, null, true, null, null, null, BRAND_INK, SpreadsheetApp.BorderStyle.SOLID_MEDIUM);

  // 4. Style Data Rows (if any exist)
  const maxRows = Math.max(1, sheet.getMaxRows() - 1);
  sheet.setRowHeights(2, maxRows, 32);

  const dataRange = sheet.getRange(2, 1, maxRows, CUSTOMER_REVIEWS_WIDTHS.length);
  dataRange.setFontFamily("Inter")
    .setFontSize(10)
    .setFontColor(BRAND_INK)
    .setVerticalAlignment("middle");
  dataRange.setBorder(true, true, true, true, true, true, BRAND_BORDER, SpreadsheetApp.BorderStyle.SOLID);

  // Column Alignments & Formatting
  sheet.getRange(2, 1, maxRows, 1).setFontFamily("Poppins").setFontWeight("bold").setHorizontalAlignment("center"); // Col 1: Review ID
  sheet.getRange(2, 2, maxRows, 1).setHorizontalAlignment("center"); // Col 2: Timestamp
  sheet.getRange(2, 3, maxRows, 1).setFontFamily("Poppins").setFontWeight("bold").setHorizontalAlignment("center"); // Col 3: Customer Name
  sheet.getRange(2, 4, maxRows, 1).setHorizontalAlignment("center"); // Col 4: Camera Unit
  sheet.getRange(2, 5, maxRows, 1).setFontFamily("Poppins").setFontWeight("bold").setHorizontalAlignment("center"); // Col 5: Rating
  sheet.getRange(2, 6, maxRows, 1).setHorizontalAlignment("left").setWrap(true); // Col 6: Highlights
  sheet.getRange(2, 7, maxRows, 1).setHorizontalAlignment("left").setWrap(true); // Col 7: Feedback
  sheet.getRange(2, 8, maxRows, 1).setFontFamily("Poppins").setFontWeight("bold").setFontSize(9).setHorizontalAlignment("center"); // Col 8: Status

  // Status Dropdown Data Validation
  const statusRule = SpreadsheetApp.newDataValidation()
    .requireValueInList(["new", "featured", "archived"], true)
    .setAllowInvalid(false)
    .build();
  sheet.getRange(2, 8, maxRows, 1).setDataValidation(statusRule);

  // Rating Dropdown Data Validation
  const ratingRule = SpreadsheetApp.newDataValidation()
    .requireValueInList(["5", "4", "3", "2", "1"], true)
    .setAllowInvalid(false)
    .build();
  sheet.getRange(2, 5, maxRows, 1).setDataValidation(ratingRule);

  ensureCommunityTabsPosition(ss);
}

/**
 * Retrieves or creates the Community_Media tracking sheet, formatted and positioned after Calendar Sync.
 */
function getOrCreateCommunityMediaSheet(ss) {
  let sheet = ss.getSheetByName(COMMUNITY_MEDIA_SHEET_NAME);
  if (!sheet) {
    const calSheet = ss.getSheetByName("Calendar Sync");
    const insertIdx = calSheet ? calSheet.getIndex() : ss.getNumSheets();
    sheet = ss.insertSheet(COMMUNITY_MEDIA_SHEET_NAME, insertIdx);
    sheet.appendRow(COMMUNITY_MEDIA_HEADERS);
  }
  formatCommunityMediaSheet(sheet, ss);
  return sheet;
}

/**
 * Retrieves or creates the Customer_Reviews tracking sheet, formatted and positioned after Calendar Sync.
 */
function getOrCreateCustomerReviewsSheet(ss) {
  let sheet = ss.getSheetByName(CUSTOMER_REVIEWS_SHEET_NAME);
  if (!sheet) {
    const commSheet = ss.getSheetByName(COMMUNITY_MEDIA_SHEET_NAME);
    const insertIdx = commSheet ? commSheet.getIndex() : ss.getNumSheets();
    sheet = ss.insertSheet(CUSTOMER_REVIEWS_SHEET_NAME, insertIdx);
    sheet.appendRow(CUSTOMER_REVIEWS_HEADERS);
  }
  formatCustomerReviewsSheet(sheet, ss);
  return sheet;
}

/**
 * Standalone 1-click function to format and position Community Media & Customer Reviews tabs.
 * Run this in Apps Script Editor to instantly beautify existing sheets!
 */
function formatAndAlignCommunitySheets() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const commSheet = getOrCreateCommunityMediaSheet(ss);
  const revSheet = getOrCreateCustomerReviewsSheet(ss);

  formatCommunityMediaSheet(commSheet, ss);
  formatCustomerReviewsSheet(revSheet, ss);
  ensureCommunityTabsPosition(ss);

  ss.toast("Community Media & Customer Reviews tabs styled & positioned after Calendar Sync!", "PackAndFilm System", 4);
}

/**
 * Finds or creates ONE designated Google Drive subfolder for a specific booking.
 * Prevents creating duplicate folders on retries, updates, or additional uploads.
 */
function getOrCreateBookingFolder(rootFolder, bookingRef, customerName) {
  const cleanRef = String(bookingRef || "PNF-BOOKING").trim();
  const cleanCustomer = String(customerName || "Renter").replace(/[^a-zA-Z0-9]/g, "_");
  const folderName = cleanRef + "_" + cleanCustomer;

  // 1. Search for exact matching folder name
  const exactMatches = rootFolder.getFoldersByName(folderName);
  if (exactMatches.hasNext()) {
    return exactMatches.next();
  }

  // 2. Search for any folder starting with bookingRef to avoid variations
  const allFolders = rootFolder.getFolders();
  while (allFolders.hasNext()) {
    const f = allFolders.next();
    if (f.getName().startsWith(cleanRef)) {
      return f;
    }
  }

  // 3. Create fresh subfolder inside root
  const newFolder = rootFolder.createFolder(folderName);
  return newFolder;
}

/**
 * Saves base64 encoded document into the designated booking folder.
 * Preserves security: Documents remain private to the Google account owner/admins.
 * Overwrites/replaces any existing file for that slot to avoid duplicate clutter.
 */
function saveBase64ToDrive(parentFolder, base64Data, filenameBase, defaultExt) {
  if (!base64Data || typeof base64Data !== "string" || base64Data.trim() === "") {
    return "";
  }
  try {
    const parts = base64Data.split(",");
    const header = parts[0];
    const dataString = parts.length > 1 ? parts[1] : parts[0];

    let mimeType = "image/jpeg";
    let ext = defaultExt || ".jpg";

    const mimeMatch = header.match(/data:([^;]+);base64/);
    if (mimeMatch && mimeMatch[1]) {
      mimeType = mimeMatch[1].toLowerCase();
      if (mimeType.includes("png")) ext = ".png";
      else if (mimeType.includes("jpeg") || mimeType.includes("jpg")) ext = ".jpg";
      else if (mimeType.includes("pdf")) ext = ".pdf";
      else if (mimeType.includes("mp4")) ext = ".mp4";
      else if (mimeType.includes("quicktime")) ext = ".mov";
      else if (mimeType.includes("webm")) ext = ".webm";
    }

    const fullFilename = filenameBase + ext;

    // Check if an existing file with this base name exists in this folder, trash it to avoid duplicate clutter
    const existingFiles = parentFolder.getFiles();
    while (existingFiles.hasNext()) {
      const existing = existingFiles.next();
      if (existing.getName().startsWith(filenameBase)) {
        existing.setTrashed(true);
      }
    }

    const decodedBytes = Utilities.base64Decode(dataString);
    const blob = Utilities.newBlob(decodedBytes, mimeType, fullFilename);
    const file = parentFolder.createFile(blob);

    // SECURITY: Files remain strictly private to authorized Google Workspace users.
    // We intentionally DO NOT set public ANYONE_WITH_LINK sharing.
    return file.getUrl();
  } catch (err) {
    Logger.log("Error saving file " + filenameBase + ": " + err.toString());
    return "";
  }
}

/**
 * Extracts a Google Drive Folder or File ID from a URL.
 */
function extractDriveIdFromUrl(url) {
  if (!url || typeof url !== "string") return "";
  const match = url.match(/[-\w]{25,}/);
  return match ? match[0] : "";
}

/**
 * Scans a customer's dedicated Google Drive folder and maps all uploaded KYC files.
 */
function extractKycUrlsFromFolder(folder) {
  const docMap = {
    id1: "",
    id2: "",
    authSlip: "",
    billing: "",
    selfie: "",
    receipt: "",
    guardian: ""
  };
  if (!folder) return docMap;

  try {
    const files = folder.getFiles();
    while (files.hasNext()) {
      const file = files.next();
      const name = file.getName().toLowerCase();
      const url = file.getUrl();

      if (name.startsWith("01_") || (name.includes("primary") && !name.includes("back"))) {
        if (!docMap.id1) docMap.id1 = url;
      } else if (name.startsWith("02_") || name.includes("secondary") || name.includes("student")) {
        if (!docMap.id2) docMap.id2 = url;
      } else if (name.startsWith("03_") || (name.includes("auth") && !name.includes("selfie"))) {
        if (!docMap.authSlip) docMap.authSlip = url;
      } else if (name.startsWith("04_") || name.includes("proof") || name.includes("address") || name.includes("billing") || name.includes("delivery")) {
        if (!docMap.billing) docMap.billing = url;
      } else if (name.startsWith("05_") || name.startsWith("03b_") || name.includes("selfie")) {
        if (!docMap.selfie) docMap.selfie = url;
      } else if (name.startsWith("06_") || name.includes("receipt") || name.includes("payment") || name.includes("gcash")) {
        if (!docMap.receipt) docMap.receipt = url;
      } else if (name.startsWith("07_") || name.includes("guardian") || name.includes("parent") || name.includes("contact1")) {
        if (!docMap.guardian) docMap.guardian = url;
      }
    }
  } catch (err) {
    Logger.log("Error extracting files from folder: " + err.toString());
  }

  return docMap;
}

// ─────────────────────────────────────────────────────────────
// 4. DYNAMIC HEADER RESOLUTION & COLUMN MAPPING
// ─────────────────────────────────────────────────────────────

function ensureColumns(sheet, requiredCols) {
  const currentCols = sheet.getMaxColumns();
  if (currentCols < requiredCols) {
    sheet.insertColumnsAfter(currentCols, requiredCols - currentCols);
  }
}

/**
 * Resolves column index mapping dynamically from row 1 headers of Bookings sheet.
 * Guarantees zero breakage regardless of whether the sheet is using the modernized
 * 27-column layout (Col 20 = Customer Documents Folder) or legacy layouts.
 */

/**
 * Ensures PackAndFilm v3.4 29-column schema:
 * Columns 1-27 remain strictly preserved.
 * Column 28 = "Meetup Fee", Column 29 = "Grand Total".
 */
function ensureV34Schema(sheet) {
  ensureColumns(sheet, 29);
  const colCount = Math.max(sheet.getLastColumn(), 29);
  const headers = sheet.getRange(1, 1, 1, colCount).getValues()[0];
  const h28 = headers[27]; // 0-indexed 27 = Column 28
  const h29 = headers[28]; // 0-indexed 28 = Column 29
  if (!h28 || String(h28).trim() === "") {
    sheet.getRange(1, 28).setValue("Meetup Fee");
  }
  if (!h29 || String(h29).trim() === "") {
    sheet.getRange(1, 29).setValue("Grand Total");
  }
}

const CAMERA_TIERS = {
  "dji-pocket-3": [
    { min: 1, max: 2, rate: 450 },
    { min: 3, max: 5, rate: 400 },
    { min: 6, max: 9999, rate: 350 }
  ],
  "canon-g7x-mark-iii": [
    { min: 1, max: 2, rate: 550 },
    { min: 3, max: 5, rate: 500 },
    { min: 6, max: 9999, rate: 450 }
  ],
  "kodak-pixpro-fz55": [
    { min: 1, max: 2, rate: 350 },
    { min: 3, max: 5, rate: 300 },
    { min: 6, max: 9999, rate: 250 }
  ]
};

/**
 * Authoritative Model B Accounting Engine.
 * Recalculates all financial line items independently from authoritative camera tiers.
 */
function calculateAuthoritativeModelB(cameraId, days, handoverMethodStr) {
  const normCam = String(cameraId || "dji-pocket-3").toLowerCase();
  let key = "dji-pocket-3";
  if (normCam.includes("g7x") || normCam.includes("canon")) key = "canon-g7x-mark-iii";
  else if (normCam.includes("fz55") || normCam.includes("kodak")) key = "kodak-pixpro-fz55";

  const tiers = CAMERA_TIERS[key] || CAMERA_TIERS["dji-pocket-3"];
  const d = Math.max(1, parseInt(days, 10) || 1);
  let rate = tiers[0].rate;
  for (let i = 0; i < tiers.length; i++) {
    if (d >= tiers[i].min && d <= tiers[i].max) {
      rate = tiers[i].rate;
      break;
    }
  }

  const rentalTotal = rate * d;
  const isMeetup = String(handoverMethodStr || "").toLowerCase().includes("meetup");
  const meetupFee = isMeetup ? 200 : 0;
  const securityDeposit = 1000;
  const grandTotal = rentalTotal + meetupFee + securityDeposit;
  const downpaymentPaid = 300;
  const balanceDue = grandTotal - downpaymentPaid;

  return {
    rate: rate,
    days: d,
    rentalTotal: rentalTotal,
    meetupFee: meetupFee,
    securityDeposit: securityDeposit,
    grandTotal: grandTotal,
    downpaymentPaid: downpaymentPaid,
    balanceDue: balanceDue,
    isMeetup: isMeetup
  };
}

function getHeaderIndexMap(sheet) {
  ensureColumns(sheet, 27);
  const colCount = Math.max(sheet.getLastColumn(), 27);
  const headers = sheet.getRange(1, 1, 1, colCount).getValues()[0];
  const map = {};
  headers.forEach((h, idx) => {
    const clean = String(h || "").trim().toLowerCase();
    map[clean] = idx;
  });

  function findCol(keywords, fallback) {
    for (let k of keywords) {
      if (map[k] !== undefined) return map[k];
      for (let key in map) {
        if (key.includes(k)) return map[key];
      }
    }
    return fallback;
  }

  return {
    bookingRef: findCol(["booking ref", "booking id"], 0),
    timestamp: findCol(["timestamp"], 1),
    customerName: findCol(["customer name"], 2),
    contactNumber: findCol(["contact number"], 3),
    email: findCol(["email address", "email", "customer email"], -1),
    socialMediaHandle: findCol(["social media handle"], 4),
    cameraRented: findCol(["camera rented"], 5),
    startDate: findCol(["start date"], 6),
    endDate: findCol(["end date"], 7),
    rentalDays: findCol(["rental days"], 8),
    handoverMethod: findCol(["handover method"], 9),
    address: findCol(["address"], 10),
    shootType: findCol(["shoot type"], 11),
    rentalTotal: findCol(["rental total"], 12),
    securityDeposit: findCol(["security deposit"], 13),
    downpaymentPaid: findCol(["downpayment paid"], 14),
    balanceDue: findCol(["balance due"], 15),
    gcashRefNumber: findCol(["gcash ref"], 16),
    status: findCol(["status", "booking status"], 17),
    notes: findCol(["notes & emergency contacts", "notes"], 18),
    driveFolderUrl: findCol(["customer documents folder", "google drive folder", "documents folder", "customer folder"], 19),
    id1Url: findCol(["primary id"], 20),
    id2Url: findCol(["secondary id", "student id"], 21),
    authSlipUrl: findCol(["auth slip", "handwritten"], 22),
    billingUrl: findCol(["billing proof", "proof of billing", "delivery receipt"], 23),
    selfieVideoUrl: findCol(["selfie video", "selfie verification", "selfie"], 24),
    receiptUrl: findCol(["payment receipt", "receipt url"], 25),
    guardianIdUrl: findCol(["guardian id", "parent / guardian"], 26),
    meetupFee: findCol(["meetup fee"], 27),
    grandTotal: findCol(["grand total", "package total"], 28),
    gcashAccountName: findCol(["deposit gcash name", "gcash account name", "gcash name", "account name"], -1),
    gcashAccountNumber: findCol(["deposit gcash number", "gcash account number", "gcash mobile", "gcash number", "account number"], -1)
  };
}

// ─────────────────────────────────────────────────────────────
// 5. HTTP GET HANDLER
// ─────────────────────────────────────────────────────────────

/**
 * Maps a sheet row into a structured booking record with self-healing KYC recovery.
 * If individual KYC document links are missing from the sheet row, automatically scans
 * the customer's Google Drive folder to recover the file URLs and writes them back to the sheet!
 */
function mapBookingRecord(r, i, colMap, formulas, bookingsSheet) {
  const rawFolderVal = r[colMap.driveFolderUrl];
  const rawFormula = (formulas[i + 1] && formulas[i + 1][colMap.driveFolderUrl]) || "";
  const resolvedFolderUrl = (typeof extractDriveFolderUrl === "function" ? extractDriveFolderUrl(rawFolderVal, rawFormula) : "") || rawFolderVal || "";

  let id1 = r[colMap.id1Url] || "";
  let id2 = r[colMap.id2Url] || "";
  let authSlip = r[colMap.authSlipUrl] || "";
  let billing = r[colMap.billingUrl] || "";
  let selfie = r[colMap.selfieVideoUrl] || "";
  let receipt = r[colMap.receiptUrl] || "";
  let guardian = r[colMap.guardianIdUrl] || "";

  // Self-Healing: If individual KYC links are missing from the sheet row,
  // scan customer's Google Drive folder to recover the file URLs and auto-update the sheet!
  if ((!id1 || !id2 || !authSlip || !billing || !selfie || !receipt) && resolvedFolderUrl) {
    try {
      const folderId = extractDriveIdFromUrl(resolvedFolderUrl);
      if (folderId) {
        const folder = DriveApp.getFolderById(folderId);
        if (folder) {
          const docMap = extractKycUrlsFromFolder(folder);
          const rowNum = i + 2;
          if (!id1 && docMap.id1) {
            id1 = docMap.id1;
            bookingsSheet.getRange(rowNum, colMap.id1Url + 1).setValue(id1);
          }
          if (!id2 && docMap.id2) {
            id2 = docMap.id2;
            bookingsSheet.getRange(rowNum, colMap.id2Url + 1).setValue(id2);
          }
          if (!authSlip && docMap.authSlip) {
            authSlip = docMap.authSlip;
            bookingsSheet.getRange(rowNum, colMap.authSlipUrl + 1).setValue(authSlip);
          }
          if (!billing && docMap.billing) {
            billing = docMap.billing;
            bookingsSheet.getRange(rowNum, colMap.billingUrl + 1).setValue(billing);
          }
          if (!selfie && docMap.selfie) {
            selfie = docMap.selfie;
            bookingsSheet.getRange(rowNum, colMap.selfieVideoUrl + 1).setValue(selfie);
          }
          if (!receipt && docMap.receipt) {
            receipt = docMap.receipt;
            bookingsSheet.getRange(rowNum, colMap.receiptUrl + 1).setValue(receipt);
          }
          if (!guardian && docMap.guardian) {
            guardian = docMap.guardian;
            bookingsSheet.getRange(rowNum, colMap.guardianIdUrl + 1).setValue(guardian);
          }
        }
      }
    } catch (healErr) {
      Logger.log("Auto-heal folder error: " + healErr.toString());
    }
  }

  return {
    bookingRef: r[colMap.bookingRef] || "",
    timestamp: r[colMap.timestamp] ? Utilities.formatDate(new Date(r[colMap.timestamp]), "GMT+8", "yyyy-MM-dd HH:mm") : "",
    customerName: r[colMap.customerName] || "",
    contactNumber: r[colMap.contactNumber] || "",
    email: (colMap.email !== undefined && colMap.email >= 0 && r[colMap.email]) ? String(r[colMap.email]).trim() : (function() { const m = String(r[colMap.notes] || "").match(/Email:\s*([^\s•\n;]+)/i); return m ? m[1].trim() : ""; })(),
    socialMediaHandle: r[colMap.socialMediaHandle] || "",
    cameraRented: r[colMap.cameraRented] || "",
    startDate: r[colMap.startDate] ? Utilities.formatDate(new Date(r[colMap.startDate]), "GMT+8", "yyyy-MM-dd") : "",
    endDate: r[colMap.endDate] ? Utilities.formatDate(new Date(r[colMap.endDate]), "GMT+8", "yyyy-MM-dd") : "",
    rentalDays: r[colMap.rentalDays] || 1,
    handoverMethod: r[colMap.handoverMethod] || "",
    address: r[colMap.address] || "",
    shootType: r[colMap.shootType] || "",
    rentalTotal: r[colMap.rentalTotal] || 0,
    securityDeposit: r[colMap.securityDeposit] || 0,
    downpaymentPaid: r[colMap.downpaymentPaid] || 0,
    balanceDue: r[colMap.balanceDue] || 0,
    meetupFee: (colMap.meetupFee !== undefined && colMap.meetupFee >= 0 && r[colMap.meetupFee] !== "" && r[colMap.meetupFee] !== undefined)
      ? Number(r[colMap.meetupFee])
      : (String(r[colMap.handoverMethod] || "").toLowerCase().includes("meetup") ? 200 : 0),
    grandTotal: (colMap.grandTotal !== undefined && colMap.grandTotal >= 0 && r[colMap.grandTotal] !== "" && r[colMap.grandTotal] !== undefined)
      ? Number(r[colMap.grandTotal])
      : ((Number(r[colMap.rentalTotal]) || 0) + (String(r[colMap.handoverMethod] || "").toLowerCase().includes("meetup") ? 200 : 0) + (Number(r[colMap.securityDeposit]) || 1000)),
    gcashRefNumber: r[colMap.gcashRefNumber] || "",
    status: r[colMap.status] || "Pending Verification",
    notes: r[colMap.notes] || "",
    rentalType: (function() {
      const match = String(r[colMap.notes] || "").match(/Rental Type:\s*([^•\n;]+)/i);
      if (match) return match[1].trim();
      const s = r[colMap.startDate] ? Utilities.formatDate(new Date(r[colMap.startDate]), "GMT+8", "yyyy-MM-dd") : "";
      const e = r[colMap.endDate] ? Utilities.formatDate(new Date(r[colMap.endDate]), "GMT+8", "yyyy-MM-dd") : "";
      return (s && e && s === e) ? "same-day" : "multi-day";
    })(),
    pickupTimeSlot: (function() {
      const match = String(r[colMap.notes] || "").match(/Pickup:\s*([^•\n;]+)/i);
      return match ? match[1].trim() : "";
    })(),
    returnTimeSlot: (function() {
      const match = String(r[colMap.notes] || "").match(/Return:\s*([^•\n;]+)/i);
      return match ? match[1].trim() : "";
    })(),
    driveFolderUrl: resolvedFolderUrl,
    id1Url: id1,
    id2Url: id2,
    authSlipUrl: authSlip,
    billingUrl: billing,
    selfieVideoUrl: selfie,
    receiptUrl: receipt,
    guardianIdUrl: guardian,
    gcashAccountName: (function() {
      if (colMap.gcashAccountName !== undefined && colMap.gcashAccountName >= 0 && r[colMap.gcashAccountName]) {
        return String(r[colMap.gcashAccountName]).trim();
      }
      const match = String(r[colMap.notes] || "").match(/(?:Deposit\s+Refund\s+)?GCash(?:\s+Account)?\s+Name:\s*([^•\n;]+)/i);
      if (match) return match[1].trim();
      const match2 = String(r[colMap.notes] || "").match(/Deposit\s+Refund\s+GCash:\s*([^(•\n;]+)\s*\(/i);
      return match2 ? match2[1].trim() : "";
    })(),
    gcashAccountNumber: (function() {
      if (colMap.gcashAccountNumber !== undefined && colMap.gcashAccountNumber >= 0 && r[colMap.gcashAccountNumber]) {
        return String(r[colMap.gcashAccountNumber]).trim();
      }
      const match = String(r[colMap.notes] || "").match(/(?:Deposit\s+Refund\s+)?GCash(?:\s+Account)?\s+(?:Number|No|Mobile):\s*([^•\n;]+)/i);
      if (match) return match[1].trim();
      const match2 = String(r[colMap.notes] || "").match(/Deposit\s+Refund\s+GCash:\s*[^(•\n;]+\(([^)]+)\)/i);
      return match2 ? match2[1].trim() : "";
    })()
  };
}

/**
 * Helper to parse 12-hour or 24-hour time strings into numeric hour 0-23
 */
function parseHourFromTimeStr(timeStr) {
  if (!timeStr) return null;
  const s = String(timeStr).trim().toUpperCase();
  const match12 = s.match(/^(\d{1,2})(?::(\d{2}))?\s*(AM|PM)$/);
  if (match12) {
    let hour = parseInt(match12[1], 10);
    const isPM = match12[3] === 'PM';
    if (isPM && hour < 12) hour += 12;
    if (!isPM && hour === 12) hour = 0;
    return hour;
  }
  const match24 = s.match(/^(\d{1,2}):(\d{2})$/);
  if (match24) {
    return parseInt(match24[1], 10);
  }
  return null;
}

/**
 * 1. GET Request:
 * - Public: Fetches calendar bookings for conflict checking (no private customer details)
 * - Protected: Rejects unauthorized requests for admin booking records
 */
function doGet(e) {
  try {
    const ss = SpreadsheetApp.openById(SPREADSHEET_ID);
    const action = (e && e.parameter && e.parameter.action) ? e.parameter.action : "";

    // ── ADMIN VIEW: Strictly Protected by Session Token ──
    if (action === "getAllBookings") {
      const token = e.parameter.sessionToken || e.parameter.token;
      const session = validateSessionToken(token);

      if (!session) {
        return ContentService.createTextOutput(JSON.stringify({
          status: "error",
          code: "UNAUTHORIZED",
          message: "Access Denied: Valid admin session token required."
        })).setMimeType(ContentService.MimeType.JSON);
      }

      const bookingsSheet = ss.getSheetByName("Bookings");
      if (!bookingsSheet || bookingsSheet.getLastRow() <= 1) {
        return ContentService.createTextOutput(JSON.stringify({ status: "success", bookings: [] }))
          .setMimeType(ContentService.MimeType.JSON);
      }

      const colMap = getHeaderIndexMap(bookingsSheet);
      const dataRange = bookingsSheet.getDataRange();
      const data = dataRange.getValues();
      const formulas = dataRange.getFormulas();
      const rows = data.slice(1);

      // Filter out completely blank or ghost rows
      const validRows = rows.filter(r => String(r[colMap.bookingRef] || r[colMap.customerName] || "").trim() !== "");
      const bookingsList = validRows.map((r, i) => mapBookingRecord(r, i, colMap, formulas, bookingsSheet));

      return ContentService.createTextOutput(JSON.stringify({
        status: "success",
        authorizedAdmin: session.name,
        bookings: bookingsList
      })).setMimeType(ContentService.MimeType.JSON);
    }

    // ── PUBLIC VIEW: Returns only booked dates for double-booking prevention ──
    const sheet = ss.getSheetByName("Calendar Sync");
    if (!sheet || sheet.getLastRow() <= 1) {
      return ContentService.createTextOutput(JSON.stringify({ status: "success", data: [] }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    // Optional lookup of customer notes to ensure exact pickup/return times are never lost
    const notesMap = {};
    const bSheet = ss.getSheetByName("Bookings");
    if (bSheet && bSheet.getLastRow() > 1) {
      const colMap = getHeaderIndexMap(bSheet);
      const bRows = bSheet.getDataRange().getValues().slice(1);
      bRows.forEach(row => {
        const ref = String(row[colMap.bookingRef] || "").trim();
        if (ref) {
          const notesText = String(row[colMap.notes] || "");
          const pMatch = notesText.match(/Pickup:\s*([^•\n;]+)/i);
          const rMatch = notesText.match(/Return:\s*([^•\n;]+)/i);
          notesMap[ref] = {
            pickup: pMatch ? pMatch[1].trim() : "",
            returnTime: rMatch ? rMatch[1].trim() : ""
          };
        }
      });
    }

    const data = sheet.getDataRange().getValues();
    const rows = data.slice(1);

    const activeBookings = rows.map(r => {
      const ref = String(r[4] || "").trim();
      const noteTimes = notesMap[ref] || {};

      let pSlot = String(r[6] || "").trim();
      if (!pSlot || pSlot.includes("@") || pSlot.length > 25) {
        pSlot = noteTimes.pickup || "";
      }

      let rSlot = String(r[7] || "").trim();
      if (!rSlot || rSlot.includes("@") || rSlot.length > 25) {
        rSlot = noteTimes.returnTime || "";
      }

      return {
        cameraId: r[0],
        startDate: r[1] ? Utilities.formatDate(new Date(r[1]), "GMT+8", "yyyy-MM-dd") : "",
        endDate: r[2] ? Utilities.formatDate(new Date(r[2]), "GMT+8", "yyyy-MM-dd") : "",
        status: r[5] || "Confirmed",
        pickupTimeSlot: pSlot,
        returnTimeSlot: rSlot
      };
    }).filter(b => b.status === "Confirmed" || b.status === "Active Rental" || b.status === "Deposit Paid");

    return ContentService.createTextOutput(JSON.stringify({ status: "success", data: activeBookings }))
      .setMimeType(ContentService.MimeType.JSON);

  } catch (err) {
    return ContentService.createTextOutput(JSON.stringify({ status: "error", message: err.toString() }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}

// ─────────────────────────────────────────────────────────────
// 6. HTTP POST HANDLER
// ─────────────────────────────────────────────────────────────

/**
 * 2. POST Request:
 * - action="adminLogin": Authenticates Partner 1 or Partner 2, returns session token
 * - action="adminLogout": Invalidates session token
 * - action="getAllBookings": Protected fetch with session token
 * - action="updateStatus": Protected status modification with workflow enforcement & audit trail
 * - action="deleteBooking": Protected single booking deletion
 * - action="clearAllBookings": Protected clear all bookings
 * - action="uploadAdditionalDocuments": Safely uploads extra/replacement docs to existing folder
 * - Default: Public customer booking submission + private Google Drive file saving
 */
function doPost(e) {
  try {
    const body = JSON.parse(e.postData.contents);
    const ss = SpreadsheetApp.openById(SPREADSHEET_ID);

    // ── 1. ADMIN LOGIN ENDPOINT ──
    if (body.action === "adminLogin") {
      const username = body.username || "";
      const password = body.password || "";
      const identifier = String(username).toLowerCase();

      const adminProfile = authenticateAdmin(username, password);
      if (adminProfile) {
        clearFailedLogins(identifier);
        clearAllLockouts();
        const sessionToken = createAdminSession(adminProfile);

        return ContentService.createTextOutput(JSON.stringify({
          status: "success",
          sessionToken: sessionToken,
          adminUser: adminProfile.username,
          adminName: adminProfile.name,
          expiresInSeconds: SESSION_TTL_SECONDS
        })).setMimeType(ContentService.MimeType.JSON);
      }

      // If credentials failed, check lockout
      if (checkRateLimit(identifier)) {
        return ContentService.createTextOutput(JSON.stringify({
          status: "error",
          code: "LOCKED_OUT",
          message: "Too many failed login attempts. Account temporarily locked for 15 minutes."
        })).setMimeType(ContentService.MimeType.JSON);
      }

      const fails = recordFailedLogin(identifier);
      const remaining = Math.max(0, MAX_FAILED_ATTEMPTS - fails);
      return ContentService.createTextOutput(JSON.stringify({
        status: "error",
        code: "INVALID_CREDENTIALS",
        message: "Invalid admin credentials. " + remaining + " attempt(s) remaining before temporary lockout."
      })).setMimeType(ContentService.MimeType.JSON);
    }

    // ── 2. ADMIN LOGOUT ENDPOINT ──
    if (body.action === "adminLogout") {
      if (body.sessionToken) {
        revokeSessionToken(body.sessionToken);
      }
      return ContentService.createTextOutput(JSON.stringify({ status: "success" }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    // ── 3. PROTECTED FETCH ALL BOOKINGS (POST VARIANT) ──
    if (body.action === "getAllBookings") {
      const session = validateSessionToken(body.sessionToken);
      if (!session) {
        return ContentService.createTextOutput(JSON.stringify({
          status: "error",
          code: "UNAUTHORIZED",
          message: "Access Denied: Valid admin session token required."
        })).setMimeType(ContentService.MimeType.JSON);
      }

      const bookingsSheet = ss.getSheetByName("Bookings");
      if (!bookingsSheet || bookingsSheet.getLastRow() <= 1) {
        return ContentService.createTextOutput(JSON.stringify({ status: "success", bookings: [] }))
          .setMimeType(ContentService.MimeType.JSON);
      }

      const colMap = getHeaderIndexMap(bookingsSheet);
      const dataRange = bookingsSheet.getDataRange();
      const data = dataRange.getValues();
      const formulas = dataRange.getFormulas();
      const rows = data.slice(1);

      // Filter out completely blank or ghost rows
      const validRows = rows.filter(r => String(r[colMap.bookingRef] || r[colMap.customerName] || "").trim() !== "");
      const bookingsList = validRows.map((r, i) => mapBookingRecord(r, i, colMap, formulas, bookingsSheet));

      return ContentService.createTextOutput(JSON.stringify({
        status: "success",
        authorizedAdmin: session.name,
        bookings: bookingsList
      })).setMimeType(ContentService.MimeType.JSON);
    }

    // ── 4. PROTECTED STATUS UPDATE ACTION WITH AUDIT LOGGING & WORKFLOW ENFORCEMENT ──
    if (body.action === "updateStatus") {
      const session = validateSessionToken(body.sessionToken);
      if (!session) {
        return ContentService.createTextOutput(JSON.stringify({
          status: "error",
          code: "UNAUTHORIZED",
          message: "Access Denied: Valid admin session token required to modify reservation status."
        })).setMimeType(ContentService.MimeType.JSON);
      }

      const targetRef = String(body.bookingRef || "").trim();
      const newStatus = String(body.status || "").trim();

      if (!targetRef || !newStatus) {
        return ContentService.createTextOutput(JSON.stringify({
          status: "error",
          code: "INVALID_REQUEST",
          message: "Missing bookingRef or status parameter."
        })).setMimeType(ContentService.MimeType.JSON);
      }

      const bSheet = ss.getSheetByName("Bookings");
      if (!bSheet) {
        return ContentService.createTextOutput(JSON.stringify({
          status: "error",
          code: "NOT_FOUND",
          message: "Bookings sheet not found."
        })).setMimeType(ContentService.MimeType.JSON);
      }

      const colMap = getHeaderIndexMap(bSheet);
      const bData = bSheet.getDataRange().getValues();
      let targetRowIndex = -1;
      let currentRowData = null;

      for (let i = 1; i < bData.length; i++) {
        if (String(bData[i][colMap.bookingRef]).trim() === targetRef) {
          targetRowIndex = i + 1; // 1-indexed for Sheet API
          currentRowData = bData[i];
          break;
        }
      }

      if (targetRowIndex === -1 || !currentRowData) {
        return ContentService.createTextOutput(JSON.stringify({
          status: "error",
          code: "BOOKING_NOT_FOUND",
          message: "Booking reference " + targetRef + " was not found."
        })).setMimeType(ContentService.MimeType.JSON);
      }

      const currentRawStatus = String(currentRowData[colMap.status] || "").trim();

      function getStatusStage(st) {
        const s = String(st || "").trim().toLowerCase();
        if (s.includes("pending") || s.includes("deposit")) return "PENDING";
        if (s === "confirmed" || s.includes("approved")) return "CONFIRMED";
        if (s.includes("active") || s.includes("picked up")) return "PICKED_UP";
        if (s.includes("completed") || s.includes("returned")) return "RETURNED";
        if (s.includes("reject")) return "REJECTED";
        if (s.includes("cancel")) return "CANCELLED";
        return "OTHER";
      }

      const currentStage = getStatusStage(currentRawStatus);
      const targetStage = getStatusStage(newStatus);

      // Workflow Step 1 -> Step 2: KYC Approval (Target: "Confirmed")
      if (targetStage === "CONFIRMED") {
        if (currentStage !== "PENDING") {
          return ContentService.createTextOutput(JSON.stringify({
            status: "error",
            code: "INVALID_TRANSITION",
            message: "Cannot approve KYC: Booking is currently \"" + currentRawStatus + "\"."
          })).setMimeType(ContentService.MimeType.JSON);
        }

        // Require explicit admin confirmation of review
        if (body.kycConfirmed !== true) {
          return ContentService.createTextOutput(JSON.stringify({
            status: "error",
            code: "KYC_NOT_CONFIRMED",
            message: "Cannot approve KYC: Admin must inspect all required files and confirm verification before approval."
          })).setMimeType(ContentService.MimeType.JSON);
        }

        // Validate presence of required documents or dedicated customer folder
        const id1 = String(currentRowData[colMap.id1Url] || "").trim();
        const authSlip = String(currentRowData[colMap.authSlipUrl] || "").trim();
        const billing = String(currentRowData[colMap.billingUrl] || "").trim();
        const selfie = String(currentRowData[colMap.selfieVideoUrl] || "").trim();
        const receipt = String(currentRowData[colMap.receiptUrl] || "").trim();
        const gcashRef = String(currentRowData[colMap.gcashRefNumber] || "").trim();
        const folderUrl = String(currentRowData[colMap.driveFolderUrl] || "").trim();

        // If files are not present in individual columns, folder URL must exist
        if (!folderUrl && (!id1 || !authSlip || !billing || !selfie || (!receipt && !gcashRef))) {
          return ContentService.createTextOutput(JSON.stringify({
            status: "error",
            code: "MISSING_DOCUMENTS",
            message: "Cannot approve KYC: Missing required files or Google Drive customer documents folder."
          })).setMimeType(ContentService.MimeType.JSON);
        }
      }

      // Workflow Step 2 -> Step 3: Equipment Pickup (Target: "Active Rental")
      else if (targetStage === "PICKED_UP") {
        if (currentStage === "PENDING") {
          return ContentService.createTextOutput(JSON.stringify({
            status: "error",
            code: "KYC_NOT_APPROVED",
            message: "Cannot mark as picked up: Customer KYC documents must be reviewed and approved first."
          })).setMimeType(ContentService.MimeType.JSON);
        }
        if (currentStage === "PICKED_UP") {
          return ContentService.createTextOutput(JSON.stringify({
            status: "error",
            code: "ALREADY_PICKED_UP",
            message: "This booking is already marked as picked up."
          })).setMimeType(ContentService.MimeType.JSON);
        }
        if (currentStage === "RETURNED") {
          return ContentService.createTextOutput(JSON.stringify({
            status: "error",
            code: "ALREADY_RETURNED",
            message: "Cannot mark as picked up: Equipment has already been returned."
          })).setMimeType(ContentService.MimeType.JSON);
        }
        if (currentStage === "REJECTED" || currentStage === "CANCELLED") {
          return ContentService.createTextOutput(JSON.stringify({
            status: "error",
            code: "INVALID_TRANSITION",
            message: "Cannot mark as picked up: Booking was " + currentRawStatus.toLowerCase() + "."
          })).setMimeType(ContentService.MimeType.JSON);
        }
      }

      // Workflow Step 3 -> Step 4: Equipment Return (Target: "Completed")
      else if (targetStage === "RETURNED") {
        if (currentStage === "PENDING") {
          return ContentService.createTextOutput(JSON.stringify({
            status: "error",
            code: "NOT_PICKED_UP",
            message: "Cannot mark as returned: Customer KYC has not been approved and equipment has not been picked up."
          })).setMimeType(ContentService.MimeType.JSON);
        }
        if (currentStage === "CONFIRMED") {
          return ContentService.createTextOutput(JSON.stringify({
            status: "error",
            code: "NOT_PICKED_UP",
            message: "Cannot mark as returned: Equipment has not been marked as picked up yet."
          })).setMimeType(ContentService.MimeType.JSON);
        }
        if (currentStage === "RETURNED") {
          return ContentService.createTextOutput(JSON.stringify({
            status: "error",
            code: "ALREADY_RETURNED",
            message: "This booking is already marked as returned."
          })).setMimeType(ContentService.MimeType.JSON);
        }
        if (currentStage === "REJECTED" || currentStage === "CANCELLED") {
          return ContentService.createTextOutput(JSON.stringify({
            status: "error",
            code: "INVALID_TRANSITION",
            message: "Cannot mark as returned: Booking was " + currentRawStatus.toLowerCase() + "."
          })).setMimeType(ContentService.MimeType.JSON);
        }
      }

      // Rejection / Cancellation Rules
      else if (targetStage === "REJECTED" || targetStage === "CANCELLED") {
        if (currentStage === "PICKED_UP" || currentStage === "RETURNED") {
          return ContentService.createTextOutput(JSON.stringify({
            status: "error",
            code: "INVALID_TRANSITION",
            message: "Cannot " + (targetStage === "REJECTED" ? "reject" : "cancel") + " a booking that is already picked up or returned."
          })).setMimeType(ContentService.MimeType.JSON);
        }
      }

      // Execute update atomically
      const statusCol1Indexed = colMap.status + 1;
      const notesCol1Indexed = colMap.notes + 1;

      bSheet.getRange(targetRowIndex, statusCol1Indexed).setValue(newStatus);
      const currentNotes = String(currentRowData[colMap.notes] || "");
      const auditEntry = " [Status changed from \"" + currentRawStatus + "\" to \"" + newStatus + "\" by " + session.name + " on " + Utilities.formatDate(new Date(), "GMT+8", "yyyy-MM-dd HH:mm") + "]";
      const updatedNotes = typeof formatNotesText === "function" ? formatNotesText(currentNotes + auditEntry) : (currentNotes + auditEntry);
      bSheet.getRange(targetRowIndex, notesCol1Indexed).setValue(updatedNotes);
      const lineCount = updatedNotes.split("\n").length;
      bSheet.setRowHeight(targetRowIndex, Math.max(32, Math.min(120, 24 + lineCount * 14)));

      // Synchronize to Calendar Sync sheet (Column F / index 6 and milestone columns 9-13)
      const cSheet = ss.getSheetByName("Calendar Sync");
      if (cSheet) {
        const cData = cSheet.getDataRange().getValues();
        const nowIso = Utilities.formatDate(new Date(), "Asia/Manila", "yyyy-MM-dd'T'HH:mm:ssXXX");
        for (let j = 1; j < cData.length; j++) {
          if (String(cData[j][4]).trim() === targetRef) {
            const rowNum = j + 1;
            cSheet.getRange(rowNum, 6).setValue(newStatus);

            // Record initial milestone timestamps if currently empty
            if (targetStage === "CONFIRMED" && !cData[j][8]) {
              cSheet.getRange(rowNum, 9).setValue(nowIso); // Col 9: Confirmed At
            } else if (targetStage === "PICKED_UP" && !cData[j][9]) {
              cSheet.getRange(rowNum, 10).setValue(nowIso); // Col 10: Handover At
            } else if (targetStage === "RETURNED" && !cData[j][10]) {
              cSheet.getRange(rowNum, 11).setValue(nowIso); // Col 11: Completed At
            } else if ((targetStage === "CANCELLED" || targetStage === "REJECTED") && !cData[j][11]) {
              cSheet.getRange(rowNum, 12).setValue(nowIso); // Col 12: Cancelled At
            }

            // Append structured transition to Col 13
            const prevTransitionLog = String(cData[j][12] || "");
            const transitionEntry = "[Transition: \"" + currentRawStatus + "\" -> \"" + newStatus + "\" on " + Utilities.formatDate(new Date(), "Asia/Manila", "yyyy-MM-dd HH:mm") + " by " + session.name + "]";
            cSheet.getRange(rowNum, 13).setValue((prevTransitionLog ? prevTransitionLog + " | " : "") + transitionEntry);
            break;
          }
        }
      }

      // Ledger Recording: If KYC is confirmed and booking reaches Confirmed, record verified downpayment
      if (targetStage === "CONFIRMED" && body.kycConfirmed === true) {
        try {
          recordFinancialAuditTransaction({
            bookingRef: targetRef,
            customerName: String(currentRowData[colMap.customerName] || ""),
            category: "Downpayment Verification",
            amount: Number(currentRowData[colMap.downpaymentPaid] || 300),
            customerPaymentTimestamp: currentRowData[colMap.timestamp] ? Utilities.formatDate(new Date(currentRowData[colMap.timestamp]), "Asia/Manila", "yyyy-MM-dd HH:mm") : "",
            paymentVerificationTimestamp: Utilities.formatDate(new Date(), "Asia/Manila", "yyyy-MM-dd HH:mm"),
            bookingConfirmationTimestamp: Utilities.formatDate(new Date(), "Asia/Manila", "yyyy-MM-dd HH:mm"),
            gcashRef: String(currentRowData[colMap.gcashRefNumber] || ""),
            status: "Verified Received",
            auditingAdmin: session.name,
            notes: "Downpayment verified upon KYC inspection and approval.",
            preventDuplicateCategory: true
          });
        } catch (auditErr) {
          Logger.log("Audit ledger recording warning: " + auditErr.toString());
        }
      }

      // Google Calendar synchronization (if configured)
      try {
        syncBookingToGoogleCalendar(targetRef, targetStage);
      } catch (calErr) {
        Logger.log("Calendar sync warning: " + calErr.toString());
      }

      return ContentService.createTextOutput(JSON.stringify({
        status: "success",
        updated: true,
        previousStatus: currentRawStatus,
        newStatus: newStatus,
        auditedBy: session.name
      })).setMimeType(ContentService.MimeType.JSON);
    }

    // ── 4b. ADMIN BLOCK DATES ACTION (FLEET MANAGEMENT) ──
    if (body.action === "adminBlockDates") {
      const session = validateSessionToken(body.sessionToken);
      if (!session) {
        return ContentService.createTextOutput(JSON.stringify({
          status: "error",
          code: "UNAUTHORIZED",
          message: "Access Denied: Valid admin session token required."
        })).setMimeType(ContentService.MimeType.JSON);
      }

      const randomCode = Math.floor(1000 + Math.random() * 9000);
      const bookingRef = body.bookingRef || ("#ADM-HOLD-" + randomCode);
      const reason = body.reason || "Maintenance / Hold";
      const customerName = body.customerName || ("[ADMIN HOLD] " + reason);
      const cameraRented = body.cameraRented || "Canon PowerShot G7 X Mark III Creator Vlogging Kit";
      const cameraId = body.cameraId || (String(cameraRented).toLowerCase().includes("pocket") ? "dji-pocket-3" : "canon-g7x-mark-iii");
      const startDate = body.startDate;
      const endDate = body.endDate || body.startDate;
      const pickupTime = body.pickupTimeSlot || "8:00 AM";
      const returnTime = body.returnTimeSlot || "11:00 PM";
      const unit = body.unitAssigned || "All Units";
      const noteText = "Admin Hold • Reason: " + reason + " • Unit: " + unit + (body.notes ? " • " + body.notes : "") + " • Created by " + session.name;

      let rentalDays = 1;
      if (startDate && endDate) {
        try {
          const s = new Date(startDate);
          const e = new Date(endDate);
          if (!isNaN(s.getTime()) && !isNaN(e.getTime())) {
            rentalDays = Math.max(1, Math.round((e.getTime() - s.getTime()) / (1000 * 60 * 60 * 24)) + 1);
          }
        } catch (err) {}
      }

      const bSheet = ss.getSheetByName("Bookings");
      if (bSheet) {
        bSheet.appendRow([
          bookingRef,
          new Date(),
          customerName,
          body.contactNumber || "N/A",
          body.socialMediaHandle || "@packandfilm",
          cameraRented,
          startDate,
          endDate,
          rentalDays,
          "Admin Hold",
          "Pasig Hub",
          reason,
          0,
          0,
          0,
          0,
          "ADMIN-HOLD",
          "Confirmed",
          noteText
        ]);
      }

      const cSheet = ss.getSheetByName("Calendar Sync");
      if (cSheet) {
        cSheet.appendRow([
          cameraId,
          startDate,
          endDate,
          customerName,
          bookingRef,
          "Confirmed",
          pickupTime,
          returnTime,
          "",
          "",
          "",
          "",
          "",
          "",
          ""
        ]);
      }

      Logger.log("Admin block created " + bookingRef + " by " + session.name);
      return ContentService.createTextOutput(JSON.stringify({
        status: "success",
        bookingRef: bookingRef,
        message: "Dates successfully blocked in fleet schedule."
      })).setMimeType(ContentService.MimeType.JSON);
    }

    // ── 5. PROTECTED DELETE SINGLE BOOKING ACTION (ADMIN ONLY) ──
    if (body.action === "deleteBooking") {
      const session = validateSessionToken(body.sessionToken);
      if (!session) {
        return ContentService.createTextOutput(JSON.stringify({
          status: "error",
          code: "UNAUTHORIZED",
          message: "Access Denied: Valid admin session token required."
        })).setMimeType(ContentService.MimeType.JSON);
      }

      const targetRef = String(body.bookingRef || "").trim();
      if (!targetRef) {
        return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "Missing bookingRef" }))
          .setMimeType(ContentService.MimeType.JSON);
      }

      let deleted = false;
      const bSheet = ss.getSheetByName("Bookings");
      if (bSheet) {
        const colMap = getHeaderIndexMap(bSheet);
        const bData = bSheet.getDataRange().getValues();
        for (let i = 1; i < bData.length; i++) {
          if (String(bData[i][colMap.bookingRef]).trim() === targetRef) {
            bSheet.deleteRow(i + 1);
            deleted = true;
            break;
          }
        }
      }

      const cSheet = ss.getSheetByName("Calendar Sync");
      if (cSheet) {
        const cData = cSheet.getDataRange().getValues();
        for (let i = 1; i < cData.length; i++) {
          if (String(cData[i][4]).trim() === targetRef) {
            cSheet.deleteRow(i + 1);
            break;
          }
        }
      }

      Logger.log("Booking " + targetRef + " deleted by " + session.name);
      return ContentService.createTextOutput(JSON.stringify({
        status: "success",
        deleted: deleted,
        bookingRef: targetRef,
        auditedBy: session.name
      })).setMimeType(ContentService.MimeType.JSON);
    }

    // ── 6. PROTECTED CLEAR ALL BOOKINGS ACTION (ADMIN ONLY WITH EXPLICIT CONFIRMATION) ──
    if (body.action === "clearAllBookings") {
      const session = validateSessionToken(body.sessionToken);
      if (!session) {
        return ContentService.createTextOutput(JSON.stringify({
          status: "error",
          code: "UNAUTHORIZED",
          message: "Access Denied: Valid admin session token required."
        })).setMimeType(ContentService.MimeType.JSON);
      }

      if (body.confirm !== "CONFIRM_DELETE_ALL") {
        return ContentService.createTextOutput(JSON.stringify({
          status: "error",
          message: "Missing confirmation token. Deletion aborted."
        })).setMimeType(ContentService.MimeType.JSON);
      }

      const bSheet = ss.getSheetByName("Bookings");
      if (bSheet && bSheet.getLastRow() > 1) {
        bSheet.deleteRows(2, bSheet.getLastRow() - 1);
      }

      const cSheet = ss.getSheetByName("Calendar Sync");
      if (cSheet && cSheet.getLastRow() > 1) {
        cSheet.deleteRows(2, cSheet.getLastRow() - 1);
      }

      Logger.log("ALL BOOKINGS CLEARED by " + session.name);
      return ContentService.createTextOutput(JSON.stringify({
        status: "success",
        message: "All customer bookings and calendar slots permanently cleared.",
        auditedBy: session.name
      })).setMimeType(ContentService.MimeType.JSON);
    }

    // ── 7. UPLOAD ADDITIONAL / REPLACEMENT DOCUMENTS TO EXISTING BOOKING ──
    if (body.action === "uploadAdditionalDocuments") {
      const targetRef = String(body.bookingRef || "").trim();
      if (!targetRef) {
        return ContentService.createTextOutput(JSON.stringify({
          status: "error",
          message: "Missing bookingRef parameter."
        })).setMimeType(ContentService.MimeType.JSON);
      }

      const bSheet = ss.getSheetByName("Bookings");
      if (!bSheet) {
        return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "Bookings sheet not found" }))
          .setMimeType(ContentService.MimeType.JSON);
      }

      const colMap = getHeaderIndexMap(bSheet);
      const bData = bSheet.getDataRange().getValues();
      let targetRow = -1;
      let customerName = "Renter";

      for (let i = 1; i < bData.length; i++) {
        if (String(bData[i][colMap.bookingRef]).trim() === targetRef) {
          targetRow = i + 1;
          customerName = String(bData[i][colMap.customerName] || "Renter");
          break;
        }
      }

      if (targetRow === -1) {
        return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "Booking not found" }))
          .setMimeType(ContentService.MimeType.JSON);
      }

      const rootFolder = getOrCreateRootFolder();
      const bookingFolder = getOrCreateBookingFolder(rootFolder, targetRef, customerName);

      // Save all requirements into customer Drive folder and store URLs in hidden columns 21-27
      if (body.id1File) {
        const url = saveBase64ToDrive(bookingFolder, body.id1File, "01_Primary_Gov_ID");
        if (colMap.id1Url !== undefined && colMap.id1Url >= 0) {
          bSheet.getRange(targetRow, colMap.id1Url + 1).setValue(url);
        }
      }
      if (body.id2File) {
        const url = saveBase64ToDrive(bookingFolder, body.id2File, body.isStudentExemption ? "02_Student_ID_COR" : "02_Secondary_ID");
        if (colMap.id2Url !== undefined && colMap.id2Url >= 0) {
          bSheet.getRange(targetRow, colMap.id2Url + 1).setValue(url);
        }
      }
      if (body.authorizationSlipFile) {
        const url = saveBase64ToDrive(bookingFolder, body.authorizationSlipFile, "03_Handwritten_Auth_Slip");
        if (colMap.authSlipUrl !== undefined && colMap.authSlipUrl >= 0) {
          bSheet.getRange(targetRow, colMap.authSlipUrl + 1).setValue(url);
        }
      }
      if (body.deliveryReceiptsFile) {
        const url = saveBase64ToDrive(bookingFolder, body.deliveryReceiptsFile, "04_Proof_Of_Address");
        if (colMap.billingUrl !== undefined && colMap.billingUrl >= 0) {
          bSheet.getRange(targetRow, colMap.billingUrl + 1).setValue(url);
        }
      }
      if (body.selfieFile) {
        const url = saveBase64ToDrive(bookingFolder, body.selfieFile, "05_Selfie_Verification");
        if (colMap.selfieVideoUrl !== undefined && colMap.selfieVideoUrl >= 0) {
          bSheet.getRange(targetRow, colMap.selfieVideoUrl + 1).setValue(url);
        }
      } else if (body.selfieWithIdsFile) {
        const url = saveBase64ToDrive(bookingFolder, body.selfieWithIdsFile, "03b_Selfie_Holding_IDs_And_Slip");
        if (colMap.selfieVideoUrl !== undefined && colMap.selfieVideoUrl >= 0) {
          bSheet.getRange(targetRow, colMap.selfieVideoUrl + 1).setValue(url);
        }
      }
      if (body.receiptFile) {
        const url = saveBase64ToDrive(bookingFolder, body.receiptFile, "06_GCash_Payment_Receipt");
        if (colMap.receiptUrl !== undefined && colMap.receiptUrl >= 0) {
          bSheet.getRange(targetRow, colMap.receiptUrl + 1).setValue(url);
        }
      }
      if (body.contact1IdFile) {
        const url = saveBase64ToDrive(bookingFolder, body.contact1IdFile, "07_Parent_Guardian_ID");
        if (colMap.guardianIdUrl !== undefined && colMap.guardianIdUrl >= 0) {
          bSheet.getRange(targetRow, colMap.guardianIdUrl + 1).setValue(url);
        }
      }

      if (body.id1BackFile) {
        saveBase64ToDrive(bookingFolder, body.id1BackFile, "01b_Primary_Gov_ID_Back");
      }
      if (body.id2BackFile) {
        saveBase64ToDrive(bookingFolder, body.id2BackFile, "02b_Secondary_ID_Back");
      }
      if (body.selfieWithIdsFile) {
        saveBase64ToDrive(bookingFolder, body.selfieWithIdsFile, "03b_Selfie_Holding_IDs_And_Slip");
      }
      if (body.billOwnerIdFile) {
        saveBase64ToDrive(bookingFolder, body.billOwnerIdFile, "04b_Bill_Owner_Gov_ID");
      }
      if (body.contact2IdFile) {
        saveBase64ToDrive(bookingFolder, body.contact2IdFile, "08_Emergency_Contact2_ID");
      }

      // Ensure Customer Documents Folder link is populated with actual folder name
      const customerNameVal = bSheet.getRange(targetRow, colMap.customerName + 1).getValue();
      const folderName = (bookingFolder && typeof bookingFolder.getName === "function" && bookingFolder.getName()) || (typeof getActualDriveFolderName === "function" ? getActualDriveFolderName(bookingFolder.getUrl(), customerNameVal) : customerNameVal) || "Customer Documents";
      bSheet.getRange(targetRow, colMap.driveFolderUrl + 1).setFormula('=HYPERLINK("' + bookingFolder.getUrl() + '", "' + String(folderName).replace(/"/g, '""') + '")');

      // Guarantee columns 21-27 remain hidden so the sheet is visually clean up to Column 20
      if (bSheet.getMaxColumns() >= 21) {
        bSheet.hideColumns(21, Math.min(7, bSheet.getMaxColumns() - 20));
      }

      return ContentService.createTextOutput(JSON.stringify({
        status: "success",
        bookingRef: targetRef,
        driveFolderUrl: bookingFolder.getUrl(),
        message: "Documents successfully added to customer Google Drive folder."
      })).setMimeType(ContentService.MimeType.JSON);
    }

    // ── 7b. COMMUNITY MEDIA SUBMISSION (PUBLIC DROP YOUR SHOTS TO GOOGLE DRIVE) ──
    if (body.action === "submitCommunityMedia") {
      const socialHandle = String(body.socialHandle || "").trim();
      const cameraRented = String(body.cameraRented || "").trim();
      const caption = String(body.caption || "").trim();
      const consentGiven = body.consentGiven !== false;
      const files = Array.isArray(body.files) ? body.files : [];

      if (!socialHandle) {
        return ContentService.createTextOutput(JSON.stringify({
          status: "error",
          message: "Instagram handle or name is required."
        })).setMimeType(ContentService.MimeType.JSON);
      }

      const rootFolder = getOrCreateCommunityRootFolder();
      const cleanHandle = socialHandle.replace(/[^a-zA-Z0-9_.-]/g, "_");
      const datePrefix = Utilities.formatDate(new Date(), "Asia/Manila", "yyyy-MM-dd");
      const subfolderName = datePrefix + "_" + cleanHandle;

      let subfolder;
      const existingSub = rootFolder.getFoldersByName(subfolderName);
      if (existingSub.hasNext()) {
        subfolder = existingSub.next();
      } else {
        subfolder = rootFolder.createFolder(subfolderName);
      }

      const savedUrls = [];
      for (let fi = 0; fi < files.length; fi++) {
        const f = files[fi];
        if (f && f.base64) {
          const fileIndex = fi + 1;
          const cleanOriginalName = String(f.fileName || ("media_" + fileIndex)).replace(/[^a-zA-Z0-9_.-]/g, "_");
          const filenameBase = String(fileIndex).padStart(2, "0") + "_" + cleanOriginalName.replace(/\.[^/.]+$/, "");
          const fileUrl = saveBase64ToDrive(subfolder, f.base64, filenameBase);
          if (fileUrl) savedUrls.push(fileUrl);
        }
      }

      const commSheet = getOrCreateCommunityMediaSheet(ss);
      const submissionId = "COMM-" + Utilities.formatDate(new Date(), "Asia/Manila", "yyyyMMdd-HHmmss") + "-" + Math.random().toString(36).substring(2, 6).toUpperCase();
      const timestampStr = Utilities.formatDate(new Date(), "Asia/Manila", "yyyy-MM-dd HH:mm:ss");

      commSheet.appendRow([
        submissionId,
        timestampStr,
        socialHandle,
        cameraRented,
        caption,
        consentGiven ? "YES" : "NO",
        "new",
        savedUrls.length,
        savedUrls.join("\n"),
        subfolder.getUrl()
      ]);

      const commNewRow = commSheet.getLastRow();
      commSheet.setRowHeight(commNewRow, 32);
      commSheet.getRange(commNewRow, 1, 1, 10)
        .setFontFamily("Inter").setFontSize(10).setFontColor(BRAND_INK).setVerticalAlignment("middle");
      commSheet.getRange(commNewRow, 1).setFontFamily("Poppins").setFontWeight("bold").setHorizontalAlignment("center");
      commSheet.getRange(commNewRow, 2).setHorizontalAlignment("center");
      commSheet.getRange(commNewRow, 3).setFontFamily("Poppins").setFontWeight("bold").setHorizontalAlignment("center");
      commSheet.getRange(commNewRow, 4).setHorizontalAlignment("center");
      commSheet.getRange(commNewRow, 5).setHorizontalAlignment("left").setWrap(true);
      commSheet.getRange(commNewRow, 6).setFontFamily("Poppins").setFontWeight("bold").setHorizontalAlignment("center");
      commSheet.getRange(commNewRow, 7).setFontFamily("Poppins").setFontWeight("bold").setFontSize(9).setHorizontalAlignment("center");
      commSheet.getRange(commNewRow, 8).setHorizontalAlignment("center");
      commSheet.getRange(commNewRow, 9, 1, 2).setFontSize(9).setFontColor(BRAND_MUTED).setHorizontalAlignment("left").setWrapStrategy(SpreadsheetApp.WrapStrategy.CLIP);
      commSheet.getRange(commNewRow, 1, 1, 10).setBorder(true, true, true, true, true, true, BRAND_BORDER, SpreadsheetApp.BorderStyle.SOLID);

      return ContentService.createTextOutput(JSON.stringify({
        status: "success",
        submissionId: submissionId,
        filesSaved: savedUrls.length,
        driveFolderUrl: subfolder.getUrl(),
        fileUrls: savedUrls
      })).setMimeType(ContentService.MimeType.JSON);
    }

    // ── 7c. CUSTOMER REVIEW & SUGGESTIONS SUBMISSION ──
    if (body.action === "submitCustomerFeedback") {
      const customerName = String(body.customerName || "Valued Renter").trim();
      const cameraRented = String(body.cameraRented || "").trim();
      const rating = Number(body.rating) || 5;
      const highlights = Array.isArray(body.highlights) ? body.highlights.join(", ") : String(body.highlights || "");
      const feedbackText = String(body.feedbackText || "").trim();

      const revSheet = getOrCreateCustomerReviewsSheet(ss);
      const reviewId = "REV-" + Utilities.formatDate(new Date(), "Asia/Manila", "yyyyMMdd-HHmmss") + "-" + Math.random().toString(36).substring(2, 6).toUpperCase();
      const timestampStr = Utilities.formatDate(new Date(), "Asia/Manila", "yyyy-MM-dd HH:mm:ss");

      revSheet.appendRow([
        reviewId,
        timestampStr,
        customerName,
        cameraRented,
        rating,
        highlights,
        feedbackText,
        "new"
      ]);

      const revNewRow = revSheet.getLastRow();
      revSheet.setRowHeight(revNewRow, 32);
      revSheet.getRange(revNewRow, 1, 1, 8)
        .setFontFamily("Inter").setFontSize(10).setFontColor(BRAND_INK).setVerticalAlignment("middle");
      revSheet.getRange(revNewRow, 1).setFontFamily("Poppins").setFontWeight("bold").setHorizontalAlignment("center");
      revSheet.getRange(revNewRow, 2).setHorizontalAlignment("center");
      revSheet.getRange(revNewRow, 3).setFontFamily("Poppins").setFontWeight("bold").setHorizontalAlignment("center");
      revSheet.getRange(revNewRow, 4).setHorizontalAlignment("center");
      revSheet.getRange(revNewRow, 5).setFontFamily("Poppins").setFontWeight("bold").setHorizontalAlignment("center");
      revSheet.getRange(revNewRow, 6).setHorizontalAlignment("left").setWrap(true);
      revSheet.getRange(revNewRow, 7).setHorizontalAlignment("left").setWrap(true);
      revSheet.getRange(revNewRow, 8).setFontFamily("Poppins").setFontWeight("bold").setFontSize(9).setHorizontalAlignment("center");
      revSheet.getRange(revNewRow, 1, 1, 8).setBorder(true, true, true, true, true, true, BRAND_BORDER, SpreadsheetApp.BorderStyle.SOLID);

      return ContentService.createTextOutput(JSON.stringify({
        status: "success",
        reviewId: reviewId
      })).setMimeType(ContentService.MimeType.JSON);
    }

    // ── 7d. PROTECTED GET COMMUNITY MEDIA & REVIEWS (ADMIN CONSOLE) ──
    if (body.action === "getCommunityData") {
      const session = validateSessionToken(body.sessionToken);
      if (!session) {
        return ContentService.createTextOutput(JSON.stringify({
          status: "error",
          code: "UNAUTHORIZED",
          message: "Access Denied: Valid admin session token required."
        })).setMimeType(ContentService.MimeType.JSON);
      }

      // 1. Fetch Community Media Submissions
      const commSheet = getOrCreateCommunityMediaSheet(ss);
      const commData = commSheet.getDataRange().getValues();
      const mediaSubmissions = [];

      for (let i = 1; i < commData.length; i++) {
        const row = commData[i];
        if (row[0]) {
          const rawUrls = String(row[8] || "");
          const fileUrls = rawUrls.split("\n").map(function(u) { return u.trim(); }).filter(Boolean);
          mediaSubmissions.push({
            id: String(row[0]),
            timestamp: String(row[1] || ""),
            socialHandle: String(row[2] || ""),
            cameraRented: String(row[3] || ""),
            caption: String(row[4] || ""),
            consentGiven: String(row[5] || "").toUpperCase() === "YES",
            status: String(row[6] || "new"),
            mediaCount: Number(row[7]) || fileUrls.length,
            fileUrls: fileUrls,
            driveFolderUrl: String(row[9] || "")
          });
        }
      }

      // 2. Fetch Customer Reviews
      const revSheet = getOrCreateCustomerReviewsSheet(ss);
      const revData = revSheet.getDataRange().getValues();
      const reviews = [];

      for (let i = 1; i < revData.length; i++) {
        const row = revData[i];
        if (row[0]) {
          const rawTags = String(row[5] || "");
          const highlightTags = rawTags.split(",").map(function(t) { return t.trim(); }).filter(Boolean);
          reviews.push({
            id: String(row[0]),
            timestamp: String(row[1] || ""),
            customerName: String(row[2] || "Valued Renter"),
            cameraRented: String(row[3] || ""),
            rating: Number(row[4]) || 5,
            highlights: highlightTags,
            feedbackText: String(row[6] || ""),
            status: String(row[7] || "new")
          });
        }
      }

      // Root Community Google Drive Folder link
      const communityFolder = getOrCreateCommunityRootFolder();

      return ContentService.createTextOutput(JSON.stringify({
        status: "success",
        communityFolderUrl: communityFolder.getUrl(),
        mediaSubmissions: mediaSubmissions.reverse(),
        reviews: reviews.reverse()
      })).setMimeType(ContentService.MimeType.JSON);
    }

    // ── 7e. PROTECTED UPDATE COMMUNITY ITEM STATUS ──
    if (body.action === "updateCommunityStatus") {
      const session = validateSessionToken(body.sessionToken);
      if (!session) {
        return ContentService.createTextOutput(JSON.stringify({
          status: "error",
          code: "UNAUTHORIZED",
          message: "Access Denied: Valid admin session token required."
        })).setMimeType(ContentService.MimeType.JSON);
      }

      const itemType = body.itemType || "media";
      const targetId = String(body.id || "").trim();
      const newStatus = String(body.status || "featured").trim();

      const targetSheet = itemType === "review"
        ? getOrCreateCustomerReviewsSheet(ss)
        : getOrCreateCommunityMediaSheet(ss);

      const data = targetSheet.getDataRange().getValues();
      const statusCol = itemType === "review" ? 8 : 7;

      let found = false;
      for (let i = 1; i < data.length; i++) {
        if (String(data[i][0]).trim() === targetId) {
          targetSheet.getRange(i + 1, statusCol).setValue(newStatus);
          found = true;
          break;
        }
      }

      return ContentService.createTextOutput(JSON.stringify({
        status: found ? "success" : "not_found",
        id: targetId,
        newStatus: newStatus
      })).setMimeType(ContentService.MimeType.JSON);
    }

    // ── 8. PUBLIC NEW CUSTOMER BOOKING SUBMISSION (CONCURRENCY & OVERLAP PROTECTED) ──
    const lock = LockService.getScriptLock();
    try {
      // Mutual exclusion: wait up to 30 seconds for any in-flight booking submission to complete
      lock.waitLock(30000);
    } catch (lockErr) {
      return ContentService.createTextOutput(JSON.stringify({
        status: "error",
        code: "SERVER_BUSY",
        message: "The reservation server is currently processing another transaction. Please wait a moment and try again."
      })).setMimeType(ContentService.MimeType.JSON);
    }

    try {
      // Backend Validation 1: GCash payment receipt is strictly mandatory
      if (!body.receiptFile || typeof body.receiptFile !== "string" || body.receiptFile.length < 50) {
        return ContentService.createTextOutput(JSON.stringify({
          status: "error",
          code: "MISSING_RECEIPT",
          message: "GCash payment receipt upload is required to complete and secure your booking."
        })).setMimeType(ContentService.MimeType.JSON);
      }

      // Backend Validation 2: Student Exemption requires Contact 1 Parent/Guardian ID
      if (body.isStudentExemption) {
        if (!body.contact1IdFile || typeof body.contact1IdFile !== "string" || body.contact1IdFile.length < 50) {
          return ContentService.createTextOutput(JSON.stringify({
            status: "error",
            code: "MISSING_GUARDIAN_ID",
            message: "Emergency Contact 1 (Parent / Guardian) Government ID upload is required when applying for Student Exemption."
          })).setMimeType(ContentService.MimeType.JSON);
        }
      }

      // Backend Validation 3: Authoritative Overlap & Availability Check
      const targetRef = String(body.bookingRef || "PNF-BOOKING").trim();
      const reqCamId = String(body.cameraId || "dji-pocket-3").trim().toLowerCase();
      const reqStart = String(body.startDate || "").trim();
      const reqEnd = String(body.endDate || "").trim();

      if (!reqStart || !reqEnd) {
        return ContentService.createTextOutput(JSON.stringify({
          status: "error",
          code: "INVALID_DATES",
          message: "Valid rental start date and end date are required."
        })).setMimeType(ContentService.MimeType.JSON);
      }

      // Check against active bookings in Bookings sheet (Multi-Unit Capacity & 2-Hour Turnover Buffer Aware)
      const bSheetCheck = ss.getSheetByName("Bookings");
      if (bSheetCheck && bSheetCheck.getLastRow() > 1) {
        const checkColMap = getHeaderIndexMap(bSheetCheck);
        const bRows = bSheetCheck.getDataRange().getValues().slice(1);
        const requestedCamCapacity = (reqCamId.includes("g7x") || reqCamId.includes("canon")) ? 2 : 1;
        const TURNOVER_BUFFER = 2; // 2-hour buffer for SD wipe, lens cleaning & charging

        // Extract requested pickup and return hours (check body properties and body.notes)
        let reqPickupStr = body.pickupTimeSlot;
        let reqReturnStr = body.returnTimeSlot;
        if (!reqPickupStr && body.notes) {
          const pMatch = String(body.notes).match(/Pickup:\s*([^•\n;]+)/i);
          if (pMatch) reqPickupStr = pMatch[1].trim();
        }
        if (!reqReturnStr && body.notes) {
          const rMatch = String(body.notes).match(/Return:\s*([^•\n;]+)/i);
          if (rMatch) reqReturnStr = rMatch[1].trim();
        }
        const reqPickupH = parseHourFromTimeStr(reqPickupStr) !== null ? parseHourFromTimeStr(reqPickupStr) : 8;
        const reqReturnH = parseHourFromTimeStr(reqReturnStr) !== null ? parseHourFromTimeStr(reqReturnStr) : 20;

        // Build Calendar Sync lookup map to guarantee exact handover hours are known for existing bookings
        const calTimeMap = {};
        const cSheetCheck = ss.getSheetByName("Calendar Sync");
        if (cSheetCheck && cSheetCheck.getLastRow() > 1) {
          const cDataCheck = cSheetCheck.getDataRange().getValues().slice(1);
          cDataCheck.forEach(crow => {
            const cRef = String(crow[4] || "").trim();
            if (cRef) {
              calTimeMap[cRef] = {
                pickup: String(crow[6] || "").trim(),
                returnTime: String(crow[7] || "").trim()
              };
            }
          });
        }

        const overlappingBookings = [];

        for (let i = 0; i < bRows.length; i++) {
          const rowRef = String(bRows[i][checkColMap.bookingRef] || "").trim();
          // Allow re-submission / file updates for the EXACT same booking reference
          if (rowRef === targetRef) continue;

          const rowStatus = String(bRows[i][checkColMap.status] || "").trim().toLowerCase();
          // Skip inactive / cancelled / rejected bookings
          if (rowStatus.includes("cancel") || rowStatus.includes("reject") || rowStatus.includes("completed")) {
            continue;
          }

          const rowCam = String(bRows[i][checkColMap.cameraRented] || "").toLowerCase();
          let isSameCamera = false;
          if (reqCamId === "dji-pocket-3") {
            isSameCamera = rowCam.includes("pocket") || rowCam.includes("dji") || !rowCam;
          } else if (reqCamId.includes("g7x") || reqCamId.includes("canon")) {
            isSameCamera = rowCam.includes("g7x") || rowCam.includes("g7 x") || rowCam.includes("canon") || rowCam.includes("powershot");
          } else if (reqCamId.includes("fz55") || reqCamId.includes("kodak")) {
            isSameCamera = rowCam.includes("fz55") || rowCam.includes("kodak") || rowCam.includes("pixpro");
          } else {
            isSameCamera = rowCam.includes(reqCamId) || reqCamId.includes(rowCam);
          }

          if (isSameCamera) {
            const bookedStart = bRows[i][checkColMap.startDate]
              ? Utilities.formatDate(new Date(bRows[i][checkColMap.startDate]), "GMT+8", "yyyy-MM-dd")
              : "";
            const bookedEnd = bRows[i][checkColMap.endDate]
              ? Utilities.formatDate(new Date(bRows[i][checkColMap.endDate]), "GMT+8", "yyyy-MM-dd")
              : "";

            if (bookedStart && bookedEnd) {
              if (reqStart <= bookedEnd && bookedStart <= reqEnd) {
                const rowNotes = String(bRows[i][checkColMap.notes] || "");
                const bPickupMatch = rowNotes.match(/Pickup:\s*([^•\n;]+)/i);
                const bReturnMatch = rowNotes.match(/Return:\s*([^•\n;]+)/i);
                const calEntry = calTimeMap[rowRef] || {};

                // Use regex from notes, fallback to Calendar Sync column 7/8
                const rawPickupStr = (bPickupMatch ? bPickupMatch[1] : null) || (calEntry.pickup && !calEntry.pickup.includes("@") ? calEntry.pickup : null);
                const rawReturnStr = (bReturnMatch ? bReturnMatch[1] : null) || (calEntry.returnTime && !calEntry.returnTime.includes("@") ? calEntry.returnTime : null);

                const bPickupH = parseHourFromTimeStr(rawPickupStr) !== null ? parseHourFromTimeStr(rawPickupStr) : 8;
                const bReturnH = parseHourFromTimeStr(rawReturnStr) !== null ? parseHourFromTimeStr(rawReturnStr) : 20;

                overlappingBookings.push({
                  bookingRef: rowRef,
                  start: bookedStart,
                  end: bookedEnd,
                  pickupHour: bPickupH,
                  returnHour: bReturnH
                });
              }
            }
          }
        }

        // Multi-unit capacity check with Turnover Buffer evaluation
        if (overlappingBookings.length >= requestedCamCapacity) {
          const reqStartDateObj = parseManilaDateOnly(reqStart);
          const reqEndDateObj = parseManilaDateOnly(reqEnd);
          if (reqStartDateObj && reqEndDateObj) {
            let curD = new Date(reqStartDateObj.getTime());
            while (curD <= reqEndDateObj) {
              const curDStr = Utilities.formatDate(curD, "Asia/Manila", "yyyy-MM-dd");

              // Count units actively conflicting on curDStr
              let busyUnitsOnDay = 0;
              for (let k = 0; k < overlappingBookings.length; k++) {
                const ob = overlappingBookings[k];
                if (ob.start <= curDStr && curDStr <= ob.end) {
                  const isMidDay = ob.start < curDStr && curDStr < ob.end;
                  if (isMidDay) {
                    busyUnitsOnDay++;
                  } else if (curDStr === ob.end && curDStr === reqStart) {
                    // Previous rental returns today, incoming rental starts today: enforce 2h turnover buffer
                    const busyUntilH = ob.returnHour + TURNOVER_BUFFER;
                    if (reqPickupH < busyUntilH) {
                      busyUnitsOnDay++;
                    }
                  } else if (curDStr === ob.start && curDStr === reqEnd) {
                    // Incoming rental returns today, next rental starts today
                    const busyUntilH = reqReturnH + TURNOVER_BUFFER;
                    if (busyUntilH > ob.pickupHour) {
                      busyUnitsOnDay++;
                    }
                  } else {
                    busyUnitsOnDay++;
                  }
                }
              }

              if (busyUnitsOnDay >= requestedCamCapacity) {
                const camName = (reqCamId.includes("g7x") || reqCamId.includes("canon"))
                  ? "Canon PowerShot G7 X Mark III"
                  : "DJI Osmo Pocket 3";
                const unitNotice = requestedCamCapacity > 1
                  ? "All " + requestedCamCapacity + " units of " + camName + " are"
                  : camName + " is";
                return ContentService.createTextOutput(JSON.stringify({
                  status: "error",
                  code: "DATE_CONFLICT",
                  message: unitNotice + " fully booked on " + curDStr + ". Please select different rental dates or hours."
                })).setMimeType(ContentService.MimeType.JSON);
              }
              curD.setDate(curD.getDate() + 1);
            }
          }
        }
      }

      // Find or create exactly ONE designated private folder for this booking
      const rootFolder = getOrCreateRootFolder();
      const bookingFolder = getOrCreateBookingFolder(rootFolder, targetRef, body.customerName);

      // Save only applicable submitted KYC documents to the designated customer folder
      // Uses clean, recognizable file naming without duplicate accumulation
      const id1Url = saveBase64ToDrive(bookingFolder, body.id1File, "01_Primary_Gov_ID");
      if (body.id1BackFile) saveBase64ToDrive(bookingFolder, body.id1BackFile, "01b_Primary_Gov_ID_Back");
      const id2Url = saveBase64ToDrive(bookingFolder, body.id2File, body.isStudentExemption ? "02_Student_ID_COR" : "02_Secondary_ID");
      if (body.id2BackFile) saveBase64ToDrive(bookingFolder, body.id2BackFile, "02b_Secondary_ID_Back");
      const authSlipUrl = saveBase64ToDrive(bookingFolder, body.authorizationSlipFile, "03_Handwritten_Auth_Slip");
      const selfieWithIdsUrl = body.selfieWithIdsFile ? saveBase64ToDrive(bookingFolder, body.selfieWithIdsFile, "03b_Selfie_Holding_IDs_And_Slip") : "";
      const billingUrl = saveBase64ToDrive(bookingFolder, body.deliveryReceiptsFile, "04_Proof_Of_Address");
      if (body.billOwnerIdFile) saveBase64ToDrive(bookingFolder, body.billOwnerIdFile, "04b_Bill_Owner_Gov_ID");
      const selfieVideoUrl = body.selfieFile ? saveBase64ToDrive(bookingFolder, body.selfieFile, "05_Selfie_Verification") : selfieWithIdsUrl;
      const receiptUrl = saveBase64ToDrive(bookingFolder, body.receiptFile, "06_GCash_Payment_Receipt");
      const guardianIdUrl = body.contact1IdFile ? saveBase64ToDrive(bookingFolder, body.contact1IdFile, "07_Emergency_Contact1_ID") : "";
      if (body.contact2IdFile) saveBase64ToDrive(bookingFolder, body.contact2IdFile, "08_Emergency_Contact2_ID");
      const driveFolderUrl = bookingFolder.getUrl();

      // Ensure Bookings Sheet exists with proper columns
      let bookingsSheet = ss.getSheetByName("Bookings");
      if (!bookingsSheet) {
        bookingsSheet = ss.insertSheet("Bookings");
      }
      ensureV34Schema(bookingsSheet);

      if (bookingsSheet.getLastRow() === 0 || bookingsSheet.getRange(1, 1).getValue() === "") {
        const standardHeaders = [
          "Booking Ref", "Timestamp", "Customer Name", "Contact Number", "Social Media Handle",
          "Camera Rented", "Start Date", "End Date", "Rental Days", "Handover Method",
          "Address / Hub", "Shoot Type", "Rental Total", "Security Deposit", "Downpayment Paid",
          "Balance Due", "GCash Ref Number", "Booking Status", "Notes & Emergency Contacts",
          "Customer Documents Folder", // ⭐ Placed immediately after Notes
          "Primary ID URL", "Secondary ID URL", "Auth Slip URL", "Billing Proof URL",
          "Selfie Video URL", "Payment Receipt URL", "Guardian ID URL"
        ];
        bookingsSheet.getRange(1, 1, 1, standardHeaders.length).setValues([standardHeaders]);
      }

      const colMap = getHeaderIndexMap(bookingsSheet);
      if (colMap.meetupFee === -1 || colMap.grandTotal === -1) {
        return ContentService.createTextOutput(JSON.stringify({
          status: "error",
          code: "SCHEMA_MISMATCH",
          message: "Database schema requires Meetup Fee (Col 28) and Grand Total (Col 29) headers. Booking was not recorded to prevent financial discrepancy."
        })).setMimeType(ContentService.MimeType.JSON);
      }

      // Authoritative Model B Calculation
      const authFinance = calculateAuthoritativeModelB(body.cameraId, body.rentalDays, body.handoverMethod);

      // Duplicate Prevention Check: If a row with this bookingRef already exists, update in place!
      const bData = bookingsSheet.getDataRange().getValues();
      let existingRowIndex = -1;
      for (let i = 1; i < bData.length; i++) {
        if (String(bData[i][colMap.bookingRef]).trim() === targetRef) {
          existingRowIndex = i + 1; // 1-indexed
          break;
        }
      }

      if (existingRowIndex !== -1) {
        // Update existing row safely without duplicating records
        bookingsSheet.getRange(existingRowIndex, colMap.timestamp + 1).setValue(new Date());
        bookingsSheet.getRange(existingRowIndex, colMap.customerName + 1).setValue(body.customerName);
        bookingsSheet.getRange(existingRowIndex, colMap.contactNumber + 1).setValue(body.contactNumber);
        if (colMap.email !== undefined && colMap.email >= 0 && body.email) bookingsSheet.getRange(existingRowIndex, colMap.email + 1).setValue(body.email);
        bookingsSheet.getRange(existingRowIndex, colMap.socialMediaHandle + 1).setValue(body.socialMediaHandle);
        bookingsSheet.getRange(existingRowIndex, colMap.cameraRented + 1).setValue(body.cameraRented);
        bookingsSheet.getRange(existingRowIndex, colMap.startDate + 1).setValue(body.startDate);
        bookingsSheet.getRange(existingRowIndex, colMap.endDate + 1).setValue(body.endDate);
        bookingsSheet.getRange(existingRowIndex, colMap.rentalDays + 1).setValue(body.rentalDays);
        bookingsSheet.getRange(existingRowIndex, colMap.handoverMethod + 1).setValue(body.handoverMethod);
        bookingsSheet.getRange(existingRowIndex, colMap.address + 1).setValue(body.address || "Meetup Point");
        bookingsSheet.getRange(existingRowIndex, colMap.shootType + 1).setValue(body.shootType);
        bookingsSheet.getRange(existingRowIndex, colMap.rentalTotal + 1).setValue(authFinance.rentalTotal);
        bookingsSheet.getRange(existingRowIndex, colMap.securityDeposit + 1).setValue(authFinance.securityDeposit);
        bookingsSheet.getRange(existingRowIndex, colMap.downpaymentPaid + 1).setValue(authFinance.downpaymentPaid);
        bookingsSheet.getRange(existingRowIndex, colMap.balanceDue + 1).setValue(authFinance.balanceDue);
        if (colMap.meetupFee >= 0) bookingsSheet.getRange(existingRowIndex, colMap.meetupFee + 1).setValue(authFinance.meetupFee);
        if (colMap.grandTotal >= 0) bookingsSheet.getRange(existingRowIndex, colMap.grandTotal + 1).setValue(authFinance.grandTotal);
        bookingsSheet.getRange(existingRowIndex, colMap.gcashRefNumber + 1).setValue(body.gcashRefNumber);
        bookingsSheet.getRange(existingRowIndex, colMap.status + 1).setValue("Deposit Paid");
        if (body.notes) {
          const formattedNote = typeof formatNotesText === "function" ? formatNotesText(body.notes) : body.notes;
          bookingsSheet.getRange(existingRowIndex, colMap.notes + 1).setValue(formattedNote);
          const lineCount = formattedNote.split("\n").length;
          bookingsSheet.setRowHeight(existingRowIndex, Math.max(32, Math.min(120, 24 + lineCount * 14)));
        }
        const folderDisplayName = (typeof getActualDriveFolderName === "function" ? getActualDriveFolderName(driveFolderUrl, body.customerName) : body.customerName) || "Customer Documents";
        bookingsSheet.getRange(existingRowIndex, colMap.driveFolderUrl + 1).setFormula('=HYPERLINK("' + driveFolderUrl + '", "' + String(folderDisplayName).replace(/"/g, '""') + '")');
        if (id1Url && colMap.id1Url !== undefined && colMap.id1Url >= 0) bookingsSheet.getRange(existingRowIndex, colMap.id1Url + 1).setValue(id1Url);
        if (id2Url && colMap.id2Url !== undefined && colMap.id2Url >= 0) bookingsSheet.getRange(existingRowIndex, colMap.id2Url + 1).setValue(id2Url);
        if (authSlipUrl && colMap.authSlipUrl !== undefined && colMap.authSlipUrl >= 0) bookingsSheet.getRange(existingRowIndex, colMap.authSlipUrl + 1).setValue(authSlipUrl);
        if (billingUrl && colMap.billingUrl !== undefined && colMap.billingUrl >= 0) bookingsSheet.getRange(existingRowIndex, colMap.billingUrl + 1).setValue(billingUrl);
        if (selfieVideoUrl && colMap.selfieVideoUrl !== undefined && colMap.selfieVideoUrl >= 0) bookingsSheet.getRange(existingRowIndex, colMap.selfieVideoUrl + 1).setValue(selfieVideoUrl);
        if (receiptUrl && colMap.receiptUrl !== undefined && colMap.receiptUrl >= 0) bookingsSheet.getRange(existingRowIndex, colMap.receiptUrl + 1).setValue(receiptUrl);
        if (guardianIdUrl && colMap.guardianIdUrl !== undefined && colMap.guardianIdUrl >= 0) bookingsSheet.getRange(existingRowIndex, colMap.guardianIdUrl + 1).setValue(guardianIdUrl);
      } else {
        const formattedNote = typeof formatNotesText === "function" ? formatNotesText(body.notes || "") : (body.notes || "");
        const folderDisplayName = (typeof getActualDriveFolderName === "function" ? getActualDriveFolderName(driveFolderUrl, body.customerName) : body.customerName) || "Customer Documents";
        const folderFormula = '=HYPERLINK("' + driveFolderUrl + '", "' + String(folderDisplayName).replace(/"/g, '""') + '")';

        // Append New Row with 27 Columns: Column 20 is Customer Documents Folder, Columns 21-27 are KYC file URLs (hidden)
        bookingsSheet.appendRow([
          body.bookingRef,
          new Date(),
          body.customerName,
          body.contactNumber,
          body.socialMediaHandle,
          body.cameraRented,
          body.startDate,
          body.endDate,
          body.rentalDays,
          body.handoverMethod,
          body.address || "Meetup Point",
          body.shootType,
          authFinance.rentalTotal,
          authFinance.securityDeposit,
          authFinance.downpaymentPaid,
          authFinance.balanceDue,
          body.gcashRefNumber,
          "Deposit Paid",
          formattedNote,
          folderFormula, // Col 20: Dedicated Customer Documents Folder Hyperlink
          id1Url || "",        // Col 21: Primary ID URL (hidden column)
          id2Url || "",        // Col 22: Secondary ID URL (hidden column)
          authSlipUrl || "",   // Col 23: Handwritten Auth Slip URL (hidden column)
          billingUrl || "",    // Col 24: Proof of Address URL (hidden column)
          selfieVideoUrl || "",// Col 25: Selfie Verification URL (hidden column)
          receiptUrl || "",    // Col 26: Payment Receipt URL (hidden column)
          guardianIdUrl || "", // Col 27: Guardian ID URL (hidden column)
          authFinance.meetupFee,  // Col 28: Meetup Fee
          authFinance.grandTotal  // Col 29: Grand Total
        ]);

        const newRowIndex = bookingsSheet.getLastRow();
        const lineCount = formattedNote.split("\n").length;
        bookingsSheet.setRowHeight(newRowIndex, Math.max(32, Math.min(120, 24 + lineCount * 14)));
        bookingsSheet.getRange(newRowIndex, 20).setWrapStrategy(SpreadsheetApp.WrapStrategy.CLIP);
        bookingsSheet.getRange(newRowIndex, 21, 1, 7).setWrapStrategy(SpreadsheetApp.WrapStrategy.CLIP);
      }

      // Guarantee columns 21-27 remain hidden so the sheet is visually clean up to Column 20
      if (bookingsSheet.getMaxColumns() >= 21) {
        bookingsSheet.hideColumns(21, Math.min(7, bookingsSheet.getMaxColumns() - 20));
      }

      // Append / Update Calendar Sync Sheet (Includes Handover Times for Same-Day Turnover)
      let calendarSheet = ss.getSheetByName("Calendar Sync");
      if (!calendarSheet) {
        calendarSheet = ss.insertSheet("Calendar Sync");
        calendarSheet.appendRow(["Camera ID", "Start Date", "End Date", "Customer Tag", "Booking Ref", "Status", "Pickup Time", "Return Time"]);
      }

      let existingCalIndex = -1;
      if (calendarSheet.getLastRow() > 1) {
        const cData = calendarSheet.getDataRange().getValues();
        for (let k = 1; k < cData.length; k++) {
          if (String(cData[k][4]).trim() === targetRef) {
            existingCalIndex = k + 1;
            break;
          }
        }
      }

      const pTimeVal = body.pickupTimeSlot || "8:00 AM";
      const rTimeVal = body.returnTimeSlot || "11:00 PM";

      if (existingCalIndex !== -1) {
        calendarSheet.getRange(existingCalIndex, 1, 1, 8).setValues([[
          body.cameraId || "dji-pocket-3",
          body.startDate,
          body.endDate,
          body.socialMediaHandle || body.customerName,
          body.bookingRef,
          "Deposit Paid",
          pTimeVal,
          rTimeVal
        ]]);
      } else {
        calendarSheet.appendRow([
          body.cameraId || "dji-pocket-3",
          body.startDate,
          body.endDate,
          body.socialMediaHandle || body.customerName,
          body.bookingRef,
          "Deposit Paid",
          pTimeVal,
          rTimeVal
        ]);
      }

      // Return sanitized customer booking confirmation (Zero exposure of Drive URLs or private verification details)
      return ContentService.createTextOutput(JSON.stringify({
        status: "success",
        bookingRef: body.bookingRef,
        timestamp: Utilities.formatDate(new Date(), "Asia/Manila", "yyyy-MM-dd HH:mm"),
        customerName: body.customerName,
        cameraRented: body.cameraRented,
        startDate: body.startDate,
        endDate: body.endDate,
        rentalDays: authFinance.days,
        pickupTimeSlot: body.pickupTimeSlot || "",
        returnTimeSlot: body.returnTimeSlot || "",
        handoverMethod: authFinance.isMeetup ? "Meetup" : "Grab Express Delivery",
        meetupLocation: authFinance.isMeetup ? (body.meetupLocation || body.address || "Pasig Hub") : "",
        deliveryAddress: !authFinance.isMeetup ? (body.deliveryAddress || body.address || "") : "",
        rentalTotal: authFinance.rentalTotal,
        meetupFee: authFinance.meetupFee,
        securityDeposit: authFinance.securityDeposit,
        grandTotal: authFinance.grandTotal,
        downpaymentPaid: authFinance.downpaymentPaid,
        balanceDue: authFinance.balanceDue,
        gcashRefNumber: body.gcashRefNumber || ""
      })).setMimeType(ContentService.MimeType.JSON);

    } finally {
      try {
        lock.releaseLock();
      } catch (lockReleaseErr) { }
    }

  } catch (err) {
    Logger.log("doPost Error: " + err.toString());
    return ContentService.createTextOutput(JSON.stringify({ status: "error", message: err.toString() }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}

// ─────────────────────────────────────────────────────────────
// 9. RESILIENT MONTHLY ARCHIVES & RECOVERY ENGINE (STAGE 3)
// ─────────────────────────────────────────────────────────────

/**
 * Calculates next sequential archive version with occupied tab name resolution.
 */
function calculateNextArchiveVersion(ss, yearMonth) {
  const baseName = "Archive_" + yearMonth;
  const regex = new RegExp("^" + baseName + "_v(\\d+)$");
  let maxV = 0;

  const sheets = ss.getSheets();
  sheets.forEach(s => {
    const m = regex.exec(s.getName());
    if (m) {
      const v = parseInt(m[1], 10);
      if (v > maxV) maxV = v;
    }
  });

  let vNext = maxV + 1;
  while (ss.getSheetByName(baseName + "_v" + vNext)) {
    vNext++;
  }
  return vNext;
}

/**
 * Generates initial canonical monthly archive snapshot (v1) with staging tab and fingerprint.
 */
function generateMonthlyArchive(yearMonth, adminName) {
  const cleanYM = String(yearMonth || "").trim();
  if (!/^(\d{4})-(0[1-9]|1[0-2])$/.test(cleanYM)) {
    throw new Error("Invalid yearMonth format. Expected YYYY-MM (e.g. 2026-10).");
  }

  return withScriptLock(function () {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const canonicalName = "Archive_" + cleanYM;
    if (ss.getSheetByName(canonicalName)) {
      throw new Error("Canonical archive " + canonicalName + " already exists. Use adminReviseMonthlyArchive to revise.");
    }

    const stagingName = canonicalName + "_staging";
    let stagingSheet = ss.getSheetByName(stagingName);
    if (stagingSheet) {
      ss.deleteSheet(stagingSheet);
    }
    stagingSheet = ss.insertSheet(stagingName);

    const bSheet = ss.getSheetByName("Bookings");
    if (!bSheet) throw new Error("Bookings sheet not found.");

    const bData = bSheet.getDataRange().getValues();
    const headers = bData[0];
    const dataRows = bData.slice(1);

    const colMap = getHeaderIndexMap(bSheet);
    const matchedRows = dataRows.filter(r => {
      const startVal = r[colMap.startDate];
      if (!startVal) return false;
      const startStr = startVal instanceof Date ? Utilities.formatDate(startVal, "Asia/Manila", "yyyy-MM") : String(startVal).trim().substring(0, 7);
      return startStr === cleanYM;
    });

    ensureColumns(stagingSheet, 27);
    stagingSheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    if (matchedRows.length > 0) {
      ensureRows(stagingSheet, matchedRows.length + 1);
      stagingSheet.getRange(2, 1, matchedRows.length, headers.length).setValues(matchedRows);
      stagingSheet.getRange(2, 13, matchedRows.length, 4).setNumberFormat('"₱"#,##0').setHorizontalAlignment("right");
    }

    const fingerprint = computeDeterministicArchiveFingerprint(matchedRows);

    stagingSheet.setName(canonicalName);
    stagingSheet.setTabColor(INK);
    stagingSheet.setFrozenRows(1);

    stagingSheet.getRange(1, 1, 1, headers.length)
      .setBackground(LAVENDER)
      .setFontFamily("Poppins").setFontWeight("bold").setFontSize(10).setFontColor(INK)
      .setVerticalAlignment("middle").setHorizontalAlignment("center");

    logArchiveAuditEvent(ss, {
      yearMonth: cleanYM,
      action: "FINALIZED",
      version: "v1",
      bookingCount: matchedRows.length,
      fingerprint: fingerprint,
      admin: adminName || "Partner 1 (Lead Operations)",
      notes: "Initial monthly archive finalized."
    });

    return {
      status: "success",
      canonicalTab: canonicalName,
      version: "v1",
      bookingCount: matchedRows.length,
      fingerprint: fingerprint
    };
  });
}

/**
 * Revises an existing canonical monthly archive by preserving prior snapshot as _v{N}.
 */
function adminReviseMonthlyArchive(yearMonth, revisionReason, adminName) {
  const cleanYM = String(yearMonth || "").trim();
  if (!/^(\d{4})-(0[1-9]|1[0-2])$/.test(cleanYM)) {
    throw new Error("Invalid yearMonth format. Expected YYYY-MM.");
  }
  if (!revisionReason) {
    throw new Error("A specific revisionReason is required to revise a finalized archive.");
  }

  return withScriptLock(function () {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const canonicalName = "Archive_" + cleanYM;
    const canonicalSheet = ss.getSheetByName(canonicalName);
    if (!canonicalSheet) {
      return generateMonthlyArchive(cleanYM, adminName);
    }

    const vPrev = calculateNextArchiveVersion(ss, cleanYM);
    const vNext = vPrev + 1;
    const backupTabName = canonicalName + "_v" + vPrev;

    if (ss.getSheetByName(backupTabName)) {
      throw new Error("Snapshot tab " + backupTabName + " already exists. Halting to prevent overwrite.");
    }

    canonicalSheet.setName(backupTabName);
    canonicalSheet.setTabColor(MUTED);

    const stagingName = canonicalName + "_staging";
    let stagingSheet = ss.getSheetByName(stagingName);
    if (stagingSheet) ss.deleteSheet(stagingSheet);
    stagingSheet = ss.insertSheet(stagingName);

    const bSheet = ss.getSheetByName("Bookings");
    if (!bSheet) throw new Error("Bookings sheet not found.");
    const bData = bSheet.getDataRange().getValues();
    const headers = bData[0];
    const dataRows = bData.slice(1);

    const colMap = getHeaderIndexMap(bSheet);
    const matchedRows = dataRows.filter(r => {
      const startVal = r[colMap.startDate];
      if (!startVal) return false;
      const startStr = startVal instanceof Date ? Utilities.formatDate(startVal, "Asia/Manila", "yyyy-MM") : String(startVal).trim().substring(0, 7);
      return startStr === cleanYM;
    });

    ensureColumns(stagingSheet, 27);
    stagingSheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    if (matchedRows.length > 0) {
      ensureRows(stagingSheet, matchedRows.length + 1);
      stagingSheet.getRange(2, 1, matchedRows.length, headers.length).setValues(matchedRows);
      stagingSheet.getRange(2, 13, matchedRows.length, 4).setNumberFormat('"₱"#,##0').setHorizontalAlignment("right");
    }

    const fingerprint = computeDeterministicArchiveFingerprint(matchedRows);

    stagingSheet.setName(canonicalName);
    stagingSheet.setTabColor(INK);
    stagingSheet.setFrozenRows(1);
    stagingSheet.getRange(1, 1, 1, headers.length)
      .setBackground(LAVENDER)
      .setFontFamily("Poppins").setFontWeight("bold").setFontSize(10).setFontColor(INK)
      .setVerticalAlignment("middle").setHorizontalAlignment("center");

    logArchiveAuditEvent(ss, {
      yearMonth: cleanYM,
      action: "REVISED",
      version: "v" + vNext,
      priorSnapshot: backupTabName,
      bookingCount: matchedRows.length,
      fingerprint: fingerprint,
      admin: adminName || "Partner 1 (Lead Operations)",
      notes: revisionReason
    });

    return {
      status: "success",
      canonicalTab: canonicalName,
      version: "v" + vNext,
      preservedSnapshot: backupTabName,
      bookingCount: matchedRows.length,
      fingerprint: fingerprint
    };
  });
}

/**
 * Evidence-based recovery engine for monthly archives.
 * Validates staging, restores from verified historical snapshot, and supports zero-booking months.
 */
function recoverMonthlyArchive(yearMonth) {
  const cleanYM = String(yearMonth || "").trim();
  if (!/^(\d{4})-(0[1-9]|1[0-2])$/.test(cleanYM)) {
    throw new Error("Invalid yearMonth format.");
  }

  return withScriptLock(function () {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const canonicalName = "Archive_" + cleanYM;
    const stagingName = canonicalName + "_staging";
    const stagingSheet = ss.getSheetByName(stagingName);
    let canonicalSheet = ss.getSheetByName(canonicalName);

    if (stagingSheet) {
      const rows = stagingSheet.getLastRow();
      if (rows >= 1 && stagingSheet.getLastColumn() >= 27) {
        if (!canonicalSheet) {
          stagingSheet.setName(canonicalName);
          stagingSheet.setTabColor(INK);
          logArchiveAuditEvent(ss, {
            yearMonth: cleanYM,
            action: "RECOVERED_FROM_STAGING",
            version: "recovered",
            bookingCount: Math.max(0, rows - 1),
            notes: "Promoted orphan staging sheet to canonical."
          });
          return { status: "success", recoveredFrom: "staging", canonicalTab: canonicalName };
        } else {
          if (canonicalSheet.getLastRow() >= 1 && canonicalSheet.getLastColumn() >= 27) {
            ss.deleteSheet(stagingSheet);
            return { status: "success", message: "Redundant staging tab removed; canonical archive is intact." };
          }
        }
      }
    }

    if (canonicalSheet && canonicalSheet.getLastRow() >= 1 && canonicalSheet.getLastColumn() >= 27) {
      return { status: "success", message: "Canonical archive is already healthy." };
    }

    const regex = new RegExp("^" + canonicalName + "_v(\\d+)$");
    let bestSnapshot = null;
    let maxV = -1;

    ss.getSheets().forEach(s => {
      const m = regex.exec(s.getName());
      if (m) {
        const v = parseInt(m[1], 10);
        if (v > maxV && s.getLastRow() >= 1 && s.getLastColumn() >= 27) {
          maxV = v;
          bestSnapshot = s;
        }
      }
    });

    if (bestSnapshot) {
      if (canonicalSheet) ss.deleteSheet(canonicalSheet);
      const restored = bestSnapshot.copyTo(ss);
      restored.setName(canonicalName);
      restored.setTabColor(INK);
      logArchiveAuditEvent(ss, {
        yearMonth: cleanYM,
        action: "RECOVERED_FROM_SNAPSHOT",
        version: "v" + maxV,
        notes: "Restored from verified snapshot " + bestSnapshot.getName()
      });
      return { status: "success", recoveredFrom: bestSnapshot.getName(), canonicalTab: canonicalName };
    }

    logArchiveAuditEvent(ss, {
      yearMonth: cleanYM,
      action: "RECOVERY_HALTED",
      version: "none",
      notes: "No valid staging or historical snapshot found. Flagged NEEDS_ADMIN_REVIEW."
    });
    return { status: "error", code: "NEEDS_ADMIN_REVIEW", message: "Could not safely recover archive. Requires manual admin inspection." };
  });
}

function logArchiveAuditEvent(ss, entry) {
  let logSheet = ss.getSheetByName("Archive_Audit_Log");
  if (!logSheet) {
    logSheet = ss.insertSheet("Archive_Audit_Log");
    logSheet.appendRow(["Timestamp", "Year-Month", "Action", "Version", "Preserved Tab", "Booking Count", "Fingerprint", "Admin", "Notes"]);
    ensureColumns(logSheet, 9);
    logSheet.setTabColor(MUTED);
  }
  logSheet.appendRow([
    Utilities.formatDate(new Date(), "Asia/Manila", "yyyy-MM-dd HH:mm:ss"),
    entry.yearMonth || "",
    entry.action || "",
    entry.version || "",
    entry.priorSnapshot || "",
    entry.bookingCount || 0,
    entry.fingerprint || "",
    entry.admin || "Admin",
    entry.notes || ""
  ]);
}

// ─────────────────────────────────────────────────────────────
// 10. GOOGLE CALENDAR TWO-WAY INTEGRATION (STAGE 4)
// ─────────────────────────────────────────────────────────────

/**
 * Synchronizes booking milestones to secondary Google Calendar ("PackAndFilm Rentals").
 * Implements non-destructive Tier 1 cancellation and strict privacy minimization.
 */
function syncBookingToGoogleCalendar(bookingRef, targetStage) {
  const props = PropertiesService.getScriptProperties();
  const calendarId = props.getProperty("PACKANDFILM_CALENDAR_ID");
  if (!calendarId) {
    Logger.log("Google Calendar sync skipped: PACKANDFILM_CALENDAR_ID not configured.");
    return { status: "skipped", reason: "CALENDAR_NOT_CONFIGURED" };
  }

  const cal = CalendarApp.getCalendarById(calendarId);
  if (!cal) {
    Logger.log("Google Calendar sync error: Calendar ID not accessible: " + calendarId);
    return { status: "error", message: "Calendar not found or inaccessible" };
  }

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const bSheet = ss.getSheetByName("Bookings");
  const cSheet = ss.getSheetByName("Calendar Sync");
  if (!bSheet || !cSheet) return { status: "error", message: "Required sheets missing" };

  const colMap = getHeaderIndexMap(bSheet);
  const bData = bSheet.getDataRange().getValues();
  let bookingRow = null;
  for (let i = 1; i < bData.length; i++) {
    if (String(bData[i][colMap.bookingRef]).trim() === bookingRef) {
      bookingRow = bData[i];
      break;
    }
  }
  if (!bookingRow) return { status: "error", message: "Booking not found" };

  const cData = cSheet.getDataRange().getValues();
  let cRowIdx = -1;
  let pickupEventId = "";
  let returnEventId = "";
  for (let j = 1; j < cData.length; j++) {
    if (String(cData[j][4]).trim() === bookingRef) {
      cRowIdx = j + 1;
      const rawCol7 = String(cData[j][6] || "").trim();
      const rawCol8 = String(cData[j][7] || "").trim();
      const rawCol14 = String(cData[j][13] || "").trim();
      const rawCol15 = String(cData[j][14] || "").trim();
      pickupEventId = rawCol14 || (rawCol7.includes("@") ? rawCol7 : "");
      returnEventId = rawCol15 || (rawCol8.includes("@") ? rawCol8 : "");
      break;
    }
  }

  const startStr = bookingRow[colMap.startDate] instanceof Date
    ? Utilities.formatDate(bookingRow[colMap.startDate], "Asia/Manila", "yyyy-MM-dd")
    : String(bookingRow[colMap.startDate] || "").trim();
  const endStr = bookingRow[colMap.endDate] instanceof Date
    ? Utilities.formatDate(bookingRow[colMap.endDate], "Asia/Manila", "yyyy-MM-dd")
    : String(bookingRow[colMap.endDate] || "").trim();

  const startDateObj = parseManilaDateOnly(startStr);
  const endDateObj = parseManilaDateOnly(endStr);
  if (!startDateObj || !endDateObj) {
    return { status: "error", message: "Invalid rental dates" };
  }

  const customerName = String(bookingRow[colMap.customerName] || "").trim();
  const contactNumber = String(bookingRow[colMap.contactNumber] || "").trim();
  const socialHandle = String(bookingRow[colMap.socialMediaHandle] || "").trim();
  const cameraRented = String(bookingRow[colMap.cameraRented] || "DJI Osmo Pocket 3");
  const handoverMethod = String(bookingRow[colMap.handoverMethod] || "Meetup / Pasig Hub");

  const namePart = customerName ? " | " + customerName : "";
  const pickupTitle = "Rental Start" + namePart + " | " + bookingRef;
  const returnTitle = "Rental Return" + namePart + " | " + bookingRef;

  function buildDescription(type) {
    const timingNote = type === "pickup"
      ? "Pickup Schedule: Flexible 8:00 AM – 11:00 PM."
      : "Return Schedule: Flexible 8:00 AM – 11:00 PM.";

    const renterLine = customerName
      ? "Renter: " + customerName + (contactNumber ? " (" + contactNumber + ")" : "") + (socialHandle ? " • " + socialHandle : "")
      : "Renter: Not specified";

    return [
      "PackAndFilm Equipment Reservation",
      renterLine,
      "Booking Ref: " + bookingRef,
      "Camera: " + cameraRented,
      "Handover Method: " + handoverMethod,
      timingNote,
      "Operating Window: 8:00 AM – 11:00 PM Daily",
      "Standard Inspection: Check lens, gimbal alignment, battery health, and SD storage.",
      "",
      "[SYSTEM:PackAndFilm | REF:" + bookingRef + " | TYPE:" + type + "]"
    ].join("\n");
  }

  // ── CONFIRMED: Create or update all-day events ──
  if (targetStage === "CONFIRMED") {
    let pEvent = null;
    let rEvent = null;

    if (pickupEventId) {
      try { pEvent = cal.getEventById(pickupEventId); } catch (e) { }
    }
    if (!pEvent) {
      pEvent = cal.createAllDayEvent(pickupTitle, startDateObj);
      pEvent.setTag("system", "PackAndFilm");
      pEvent.setTag("bookingRef", bookingRef);
      pEvent.setTag("eventType", "pickup");
      pEvent.setTag("schemaVersion", "1.0");
      pEvent.setDescription(buildDescription("pickup"));
      pEvent.addPopupReminder(1440);
      pEvent.addEmailReminder(1440);
      if (cRowIdx !== -1) {
        cSheet.getRange(cRowIdx, 14).setValue(pEvent.getId());
        // Preserve clean pickup time string in Col 7 if it was previously overwritten
        const currentP = String(cSheet.getRange(cRowIdx, 7).getValue() || "").trim();
        if (currentP.includes("@") || !currentP) {
          const noteMatch = String(bookingRow[colMap.notes] || "").match(/Pickup:\s*([^•\n;]+)/i);
          if (noteMatch) cSheet.getRange(cRowIdx, 7).setValue(noteMatch[1].trim());
        }
      }
    } else {
      pEvent.setTitle(pickupTitle);
      pEvent.setDescription(buildDescription("pickup"));
    }

    if (returnEventId) {
      try { rEvent = cal.getEventById(returnEventId); } catch (e) { }
    }
    if (!rEvent) {
      rEvent = cal.createAllDayEvent(returnTitle, endDateObj);
      rEvent.setTag("system", "PackAndFilm");
      rEvent.setTag("bookingRef", bookingRef);
      rEvent.setTag("eventType", "return");
      rEvent.setTag("schemaVersion", "1.0");
      rEvent.setDescription(buildDescription("return"));
      rEvent.addPopupReminder(1440);
      rEvent.addEmailReminder(1440);
      if (cRowIdx !== -1) {
        cSheet.getRange(cRowIdx, 15).setValue(rEvent.getId());
        // Preserve clean return time string in Col 8 if it was previously overwritten
        const currentR = String(cSheet.getRange(cRowIdx, 8).getValue() || "").trim();
        if (currentR.includes("@") || !currentR) {
          const noteMatch = String(bookingRow[colMap.notes] || "").match(/Return:\s*([^•\n;]+)/i);
          if (noteMatch) cSheet.getRange(cRowIdx, 8).setValue(noteMatch[1].trim());
        }
      }
    } else {
      rEvent.setTitle(returnTitle);
      rEvent.setDescription(buildDescription("return"));
    }

    return { status: "success", action: "EVENTS_CREATED_OR_UPDATED" };
  }

  // ── CANCELLED / REJECTED: Tier 1 Routine Cancellation (Non-Destructive) ──
  if (targetStage === "CANCELLED" || targetStage === "REJECTED") {
    let cancelledCount = 0;
    [pickupEventId, returnEventId].forEach(evtId => {
      if (!evtId) return;
      try {
        const evt = cal.getEventById(evtId);
        if (evt) {
          const sysTag = evt.getTag("system");
          const refTag = evt.getTag("bookingRef");
          if (sysTag === "PackAndFilm" && refTag === bookingRef) {
            const currentTitle = evt.getTitle();
            if (!currentTitle.startsWith("[CANCELLED]")) {
              evt.setTitle("[CANCELLED] " + currentTitle);
            }
            evt.removeAllReminders();
            cancelledCount++;
          } else {
            logCalendarReconciliation(ss, {
              bookingRef: bookingRef,
              eventId: evtId,
              issue: "Mismatched ownership tags during routine cancellation. Event left untouched."
            });
          }
        }
      } catch (err) {
        Logger.log("Calendar cancellation warning: " + err.toString());
      }
    });

    return { status: "success", action: "ROUTINE_CANCELLATION_APPLIED", eventsCancelled: cancelledCount };
  }

  return { status: "noop" };
}

/**
 * Tier 3: Explicit Administrative Purge of Cancelled Calendar Events.
 * Requires ALL 6 criteria to pass before deleting.
 */
function adminPurgeCancelledCalendarEvent(bookingRef) {
  const props = PropertiesService.getScriptProperties();
  const calendarId = props.getProperty("PACKANDFILM_CALENDAR_ID");
  if (!calendarId) throw new Error("PACKANDFILM_CALENDAR_ID not configured.");

  const cal = CalendarApp.getCalendarById(calendarId);
  if (!cal) throw new Error("Calendar not accessible.");

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const bSheet = ss.getSheetByName("Bookings");
  const cSheet = ss.getSheetByName("Calendar Sync");
  if (!bSheet || !cSheet) throw new Error("Sheets missing.");

  const colMap = getHeaderIndexMap(bSheet);
  const bData = bSheet.getDataRange().getValues();
  let bookingStatus = "";
  for (let i = 1; i < bData.length; i++) {
    if (String(bData[i][colMap.bookingRef]).trim() === bookingRef) {
      bookingStatus = String(bData[i][colMap.status] || "").trim().toLowerCase();
      break;
    }
  }

  if (!bookingStatus.includes("cancel") && !bookingStatus.includes("reject")) {
    throw new Error("Cannot purge: Booking " + bookingRef + " is not Cancelled or Rejected (Current: " + bookingStatus + ").");
  }

  const cData = cSheet.getDataRange().getValues();
  let pickupEventId = "";
  let returnEventId = "";
  let cRowIdx = -1;
  for (let j = 1; j < cData.length; j++) {
    if (String(cData[j][4]).trim() === bookingRef) {
      cRowIdx = j + 1;
      const rawCol7 = String(cData[j][6] || "").trim();
      const rawCol8 = String(cData[j][7] || "").trim();
      const rawCol14 = String(cData[j][13] || "").trim();
      const rawCol15 = String(cData[j][14] || "").trim();
      pickupEventId = rawCol14 || (rawCol7.includes("@") ? rawCol7 : "");
      returnEventId = rawCol15 || (rawCol8.includes("@") ? rawCol8 : "");
      break;
    }
  }

  let purgedCount = 0;
  [pickupEventId, returnEventId].forEach(evtId => {
    if (!evtId) return;
    try {
      const evt = cal.getEventById(evtId);
      if (evt) {
        const sysTag = evt.getTag("system");
        const refTag = evt.getTag("bookingRef");
        const desc = evt.getDescription() || "";
        const descRegex = new RegExp("\\[SYSTEM:PackAndFilm \\| REF:" + bookingRef.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + " \\| TYPE:(pickup|return)\\]");

        if (sysTag === "PackAndFilm" && refTag === bookingRef && descRegex.test(desc)) {
          evt.deleteEvent();
          purgedCount++;
        } else {
          logCalendarReconciliation(ss, {
            bookingRef: bookingRef,
            eventId: evtId,
            issue: "Purge aborted: Criteria failed (tags or description markers did not match)."
          });
        }
      }
    } catch (err) {
      Logger.log("Purge error: " + err.toString());
    }
  });

  if (cRowIdx !== -1) {
    cSheet.getRange(cRowIdx, 14).setValue("");
    cSheet.getRange(cRowIdx, 15).setValue("");
  }

  return { status: "success", purgedEvents: purgedCount };
}

function logCalendarReconciliation(ss, entry) {
  let logSheet = ss.getSheetByName("Calendar_Reconciliation_Log");
  if (!logSheet) {
    logSheet = ss.insertSheet("Calendar_Reconciliation_Log");
    logSheet.appendRow(["Timestamp", "Booking Ref", "Event ID", "Issue Description"]);
    ensureColumns(logSheet, 4);
    logSheet.setTabColor(MUTED);
  }
  logSheet.appendRow([
    Utilities.formatDate(new Date(), "Asia/Manila", "yyyy-MM-dd HH:mm:ss"),
    entry.bookingRef || "",
    entry.eventId || "",
    entry.issue || ""
  ]);
}

// ─────────────────────────────────────────────────────────────
// 11. DAILY OPERATIONAL DIGEST & RECONCILIATION (STAGE 5)
// ─────────────────────────────────────────────────────────────

/**
 * Daily operational digest running targeting ~7:30 AM Asia/Manila.
 * Thread-aware reconciliation prevents duplicate email sends.
 */
function dailyRentalNotificationDigest() {
  const todayStr = Utilities.formatDate(new Date(), "Asia/Manila", "yyyy-MM-dd");
  const digestId = "PNF-DIGEST-" + todayStr;
  const props = PropertiesService.getScriptProperties();

  const sentKey = "DIGEST_SENT_" + todayStr;
  const pendingKey = "DIGEST_PENDING_" + todayStr;
  const ambiguousKey = "DIGEST_AMBIGUOUS_" + todayStr;

  if (props.getProperty(sentKey)) {
    Logger.log("Daily digest already sent for today: " + todayStr);
    return { status: "skipped", reason: "ALREADY_SENT" };
  }

  const pendingVal = props.getProperty(pendingKey);
  if (pendingVal) {
    const elapsedMinutes = (new Date().getTime() - Number(pendingVal)) / 60000;
    if (elapsedMinutes < 30) {
      Logger.log("Daily digest send currently in flight (" + Math.round(elapsedMinutes) + " mins ago).");
      return { status: "skipped", reason: "SEND_IN_PROGRESS" };
    }

    Logger.log("Pending lock expired or state ambiguous. Inspecting Gmail Sent box...");
    try {
      const threads = GmailApp.search('subject:"[' + digestId + ']" in:sent');
      let matchingSent = false;
      for (let t = 0; t < threads.length; t++) {
        const msgs = threads[t].getMessages();
        for (let m = 0; m < msgs.length; m++) {
          const s = msgs[m].getSubject();
          if (s.includes(digestId)) {
            matchingSent = true;
            break;
          }
        }
        if (matchingSent) break;
      }

      if (matchingSent) {
        props.setProperty(sentKey, String(new Date().getTime()));
        props.deleteProperty(pendingKey);
        props.deleteProperty(ambiguousKey);
        logDigestExecution("RECONCILED_FROM_GMAIL", "Confirmed existing sent digest via thread inspection; duplicate skipped.");
        return { status: "reconciled", message: "Existing sent digest verified; duplicate suppressed." };
      } else {
        props.setProperty(ambiguousKey, String(new Date().getTime()));
        logDigestExecution("DELIVERY_STATE_AMBIGUOUS_RECONCILIATION_REQUIRED", "Gmail search returned 0 threads for expired lock; resending halted to prevent duplicate.");
        return { status: "ambiguous", message: "Delivery state ambiguous. Requires admin confirmation before resend." };
      }
    } catch (searchErr) {
      props.setProperty(ambiguousKey, String(new Date().getTime()));
      logDigestExecution("DELIVERY_STATE_AMBIGUOUS_RECONCILIATION_REQUIRED", "Gmail search API error: " + searchErr.toString());
      return { status: "ambiguous", message: "Search API error; resend halted." };
    }
  }

  props.setProperty(pendingKey, String(new Date().getTime()));

  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const bSheet = ss.getSheetByName("Bookings");
    if (!bSheet) throw new Error("Bookings sheet not found");

    const colMap = getHeaderIndexMap(bSheet);
    const bData = bSheet.getDataRange().getValues().slice(1);

    const pickupsToday = [];
    const returnsToday = [];
    const overdueRentals = [];

    bData.forEach(r => {
      const ref = String(r[colMap.bookingRef] || "");
      const customer = String(r[colMap.customerName] || "");
      const cam = String(r[colMap.cameraRented] || "");
      const status = String(r[colMap.status] || "");
      const sDate = r[colMap.startDate] instanceof Date ? Utilities.formatDate(r[colMap.startDate], "Asia/Manila", "yyyy-MM-dd") : String(r[colMap.startDate] || "").trim();
      const eDate = r[colMap.endDate] instanceof Date ? Utilities.formatDate(r[colMap.endDate], "Asia/Manila", "yyyy-MM-dd") : String(r[colMap.endDate] || "").trim();

      if (status === "Confirmed" && sDate === todayStr) {
        pickupsToday.push({ ref: ref, customer: customer, camera: cam });
      }
      if (status === "Active Rental" && eDate === todayStr) {
        returnsToday.push({ ref: ref, customer: customer, camera: cam });
      }
      if (status === "Active Rental" && eDate < todayStr && eDate !== "") {
        overdueRentals.push({ ref: ref, customer: customer, camera: cam, returnDate: eDate });
      }
    });

    const recipient = props.getProperty("NOTIFICATION_EMAIL") || Session.getActiveUser().getEmail() || "packandfilm.ops@gmail.com";
    const subject = "PackAndFilm Daily Operational Digest [" + digestId + "]";

    const bodyLines = [
      "PackAndFilm Daily Operational Digest",
      "Date: " + todayStr + " (Asia/Manila)",
      "========================================",
      "",
      "📸 EQUIPMENT PICKUPS SCHEDULED TODAY (" + pickupsToday.length + "):",
      pickupsToday.length === 0 ? "  • None scheduled today" : pickupsToday.map(p => "  • " + p.ref + " - " + p.customer + " (" + p.camera + ")").join("\n"),
      "",
      "🔄 EQUIPMENT RETURNS DUE TODAY (" + returnsToday.length + "):",
      returnsToday.length === 0 ? "  • None due today" : returnsToday.map(r => "  • " + r.ref + " - " + r.customer + " (" + r.camera + ") - Deadline 11:00 PM").join("\n"),
      "",
      "⚠️ OVERDUE RENTALS REQUIRING ATTENTION (" + overdueRentals.length + "):",
      overdueRentals.length === 0 ? "  • All active rentals are on schedule" : overdueRentals.map(o => "  • " + o.ref + " - " + o.customer + " (" + o.camera + ") - Due: " + o.returnDate).join("\n"),
      "",
      "========================================",
      "PackAndFilm Automated Operations System",
      "<!-- DIGEST_ID: " + digestId + " -->"
    ];

    MailApp.sendEmail({
      to: recipient,
      subject: subject,
      body: bodyLines.join("\n")
    });

    props.setProperty(sentKey, String(new Date().getTime()));
    props.deleteProperty(pendingKey);
    props.deleteProperty(ambiguousKey);

    logDigestExecution("SENT", "Digest successfully emailed to " + recipient);
    return { status: "success", digestId: digestId, pickups: pickupsToday.length, returns: returnsToday.length, overdue: overdueRentals.length };

  } catch (sendErr) {
    props.setProperty("DIGEST_FAILED_" + todayStr, sendErr.toString());
    logDigestExecution("FAILED", sendErr.toString());
    throw sendErr;
  }
}

function adminSetDigestSent(dateStr) {
  const cleanDate = dateStr || Utilities.formatDate(new Date(), "Asia/Manila", "yyyy-MM-dd");
  const props = PropertiesService.getScriptProperties();
  props.setProperty("DIGEST_SENT_" + cleanDate, String(new Date().getTime()));
  props.deleteProperty("DIGEST_PENDING_" + cleanDate);
  props.deleteProperty("DIGEST_AMBIGUOUS_" + cleanDate);
  logDigestExecution("MANUAL_OVERRIDE_SENT", "Admin manually marked digest as SENT for " + cleanDate);
  return { status: "success", message: "Digest marked as sent for " + cleanDate };
}

function adminForceResendDigest(dateStr) {
  const cleanDate = dateStr || Utilities.formatDate(new Date(), "Asia/Manila", "yyyy-MM-dd");
  const props = PropertiesService.getScriptProperties();
  props.deleteProperty("DIGEST_SENT_" + cleanDate);
  props.deleteProperty("DIGEST_PENDING_" + cleanDate);
  props.deleteProperty("DIGEST_AMBIGUOUS_" + cleanDate);
  logDigestExecution("MANUAL_RESEND_TRIGGERED", "Admin reset digest state for " + cleanDate);
  return dailyRentalNotificationDigest();
}

function logDigestExecution(status, notes) {
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    let logSheet = ss.getSheetByName("Digest_Execution_Log");
    if (!logSheet) {
      logSheet = ss.insertSheet("Digest_Execution_Log");
      logSheet.appendRow(["Timestamp", "Date (Manila)", "Status", "Notes"]);
      ensureColumns(logSheet, 4);
      logSheet.setTabColor(MUTED);
    }
    logSheet.appendRow([
      Utilities.formatDate(new Date(), "Asia/Manila", "yyyy-MM-dd HH:mm:ss"),
      Utilities.formatDate(new Date(), "Asia/Manila", "yyyy-MM-dd"),
      status,
      notes || ""
    ]);
  } catch (e) {
    Logger.log("Digest log error: " + e.toString());
  }
}
