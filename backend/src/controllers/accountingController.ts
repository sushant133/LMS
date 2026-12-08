import crypto from "crypto";
import type { Request, Response } from "express";
import { keepProvidedFields } from "../utils/partialUpdate.js";
import { Error as MongooseError, Types } from "mongoose";
import {
  accountantSchema,
  accountingExpenseSchema,
  accountingIncomeSchema,
  accountingPurchaseSchema,
  accountingSettingsSchema,
  bankAccountSchema,
  cashBookEntrySchema,
  enhancedFeeCollectionSchema,
  extendedFeeStructureSchema,
  salaryPaymentSchema,
  salarySheetSaveSchema,
  studentScholarshipAwardSchema,
  buildFinancialSummaryRows,
  buildFinancialSummaryCsv,
  buildReportCsv,
  BS_MONTH_NAMES,
  JOURNAL_SOURCE_LABELS,
  resolveScholarshipType,
  sumAmount,
  SYSTEM_ACCOUNT_CODES,
  type AccountingReportType,
  type FinancialSummaryReport
} from "@phit-erp/shared";
import { Accountant } from "../models/Accountant.js";
import { AccountingExpense } from "../models/AccountingExpense.js";
import { AccountingIncome } from "../models/AccountingIncome.js";
import { AccountingPurchase } from "../models/AccountingPurchase.js";
import { AccountingSettings } from "../models/AccountingSettings.js";
import { AuditLog } from "../models/AuditLog.js";
import { BankAccount } from "../models/BankAccount.js";
import { CashBookEntry } from "../models/CashBookEntry.js";
import { FeeCollection } from "../models/FeeCollection.js";
import { FeeStructure } from "../models/FeeStructure.js";
import { StudentScholarshipAward } from "../models/StudentScholarshipAward.js";
import { SalaryPayment } from "../models/SalaryPayment.js";
import { ensurePaidSalariesPosted } from "../utils/salaryJournalSync.js";
import { School } from "../models/School.js";
import { Batch } from "../models/Batch.js";
import { SchoolClass } from "../models/SchoolClass.js";
import { Section } from "../models/Section.js";
import { Year } from "../models/Year.js";
import { Setting } from "../models/Setting.js";
import { Student } from "../models/Student.js";
import { CollegeStaff } from "../models/CollegeStaff.js";
import { Teacher } from "../models/Teacher.js";
import { User } from "../models/User.js";
import {
  assertStudentLoginActive,
  filterLoginActiveStudents
} from "../utils/studentLoginAccess.js";
import {
  applyScholarshipAwardToYearCollections,
  buildProgramYearFeeSummary,
  buildStudentFeePosition,
  calculateFeeTotals,
  calculateNetSalary,
  capProgramYearChargesNpr,
  validateAdvanceAllocations,
  carryExcessToNextYear,
  computeBalanceAfterEntry,
  computeYearScopedDueSnapshots,
  defaultCoversYearFromTopped,
  ensureActiveScholarshipAwardsApplied,
  filterOutOpeningTuitionCharges,
  REAL_RECEIPT_FILTER,
  PROGRAM_YEAR_LABELS,
  recalculateStudentFeesDue,
  receiptAdvanceTotalNpr,
  reverseScholarshipAwardFromCollections,
  summarizeUnassignedFees
} from "../utils/accountingCalculations.js";
import { buildLedgerCashBook, getLatestCashBalance, recordCashEntry, reverseCashEntry } from "../utils/accountingCashBook.js";
import { registerPurchasedAsset, resolvePurchasePosting } from "../utils/purchaseCapitalization.js";
import { getFiscalYearFromBsDate } from "../utils/fiscalYear.js";
import {
  aggregateJournalBalances,
  buildGeneralLedger,
  getBankOpeningTotal
} from "../utils/accountingReports.js";
import { generateReceiptVerificationCode } from "../utils/receiptVerification.js";
import { nextVoucherNumber, nextVoucherNumberForDate } from "../utils/voucherNumbering.js";
import {
  postExpenseJournal,
  postFeeCollectionJournal,
  postIncomeJournal,
  postPurchaseJournal,
  postPurchasePaymentJournal,
  postSalaryJournal,
  reverseJournalEntry
} from "../utils/journalPosting.js";
import { FeeRefund } from "../models/FeeRefund.js";
import { JournalEntry } from "../models/JournalEntry.js";
import { recordAudit } from "../utils/audit.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { ApiError } from "../utils/apiError.js";
import {
  buildCredentialsAdminMessage,
  notifyAccountCredentials,
  resolvePortalPassword
} from "../utils/credentialEmail.js";
import {
  adToBsDate,
  bsToAdDate,
  ensureValidBsDate,
  getDaysInBsMonth,
  getTodayBs,
  resolveAdBsDatePair
} from "../utils/nepaliDate.js";
import { withFinancialTransaction } from "../utils/financialTransaction.js";
import { voidFeeCollection, voidWithJournalReversal } from "../utils/accountingVoid.js";
import {
  formatNrsAmountInWords,
  isInstitutionAdmin,
  isPortalRole,
  normalizeTeacherPaymentType,
  normalizeUserRole,
  sumTeacherTenderAmountNpr
} from "@phit-erp/shared";
import {
  buildSalarySheet,
  calculateSalarySheetLine,
  calculateTenderProgress,
  loadTenderAlreadyPaid
} from "../utils/salarySheetService.js";
import { needsApprovalForAmount } from "./accountingApprovalController.js";
import { FinancialApproval } from "../models/FinancialApproval.js";
import { getUserSecondaryRoles } from "../utils/moduleAccessService.js";
import { z } from "zod";

const reverseReasonSchema = z.object({
  reason: z.string().min(3, "Reason must be at least 3 characters")
});

const emptyToUndef = (value?: string | null): string | undefined => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
};

/**
 * Super Admin / College Admin only may edit/delete sensitive accounting records
 * (fee payments, salary sheet / payroll, voids that reverse books).
 */
const assertCanEditOrDeleteFeePayment = async (req: {
  user?: { userId: string; role: string };
}): Promise<void> => {
  const role = normalizeUserRole(req.user?.role ?? "");
  if (isInstitutionAdmin(role)) return;
  const secondary = await getUserSecondaryRoles(req.user!.userId);
  if (secondary.some((r) => isInstitutionAdmin(normalizeUserRole(r)))) return;
  throw new ApiError(
    403,
    "Only Super Admin or College Admin can edit or delete this accounting record"
  );
};

const actorAccountingRoles = async (req: {
  user?: { userId: string; role: string };
}): Promise<string[]> => {
  const roles = [normalizeUserRole(req.user?.role ?? "")];
  if (req.user?.userId) {
    const secondary = await getUserSecondaryRoles(req.user.userId);
    roles.push(...secondary.map((r) => normalizeUserRole(r)));
  }
  return [...new Set(roles.filter(Boolean))];
};

const isSalarySheetAdmin = (roles: string[]): boolean =>
  roles.some((r) => r === "SUPER_ADMIN" || r === "COLLEGE_ADMIN" || isInstitutionAdmin(r));

/** HR / teacher record rates — accountants cannot change these on the sheet. */
const officialPayrollRate = async (
  schoolId: ReturnType<typeof tenantObjectId>,
  row: {
    employeeType: "TEACHER" | "STAFF";
    teacherId?: string;
    staffId?: string;
    monthlySalaryNpr?: number;
    paymentType?: string;
    periodRateNpr?: number;
    tenderAmountNpr?: number;
  }
) => {
  if (row.employeeType === "TEACHER" && row.teacherId) {
    const teacher = await Teacher.findOne({ _id: row.teacherId, schoolId })
      .select("basicSalaryNpr paymentType periodRateNpr tenders")
      .lean();
    const paymentType = normalizeTeacherPaymentType(teacher?.paymentType ?? row.paymentType);
    const tenderAmountNpr = sumTeacherTenderAmountNpr(
      (teacher as { tenders?: Array<{ tenderAmountNpr?: number }> } | null)?.tenders
    );
    const periodRateNpr = Math.max(0, Number(teacher?.periodRateNpr ?? row.periodRateNpr) || 0);
    const monthlySalaryNpr =
      paymentType === "PERIOD"
        ? periodRateNpr
        : paymentType === "TENDER"
          ? tenderAmountNpr
          : Math.max(0, Number(teacher?.basicSalaryNpr) || 0);
    return { paymentType, monthlySalaryNpr, periodRateNpr, tenderAmountNpr };
  }
  if (row.employeeType === "STAFF" && row.staffId) {
    const staff = await CollegeStaff.findOne({ _id: row.staffId, schoolId })
      .select("basicSalaryNpr")
      .lean();
    return {
      paymentType: "MONTHLY" as const,
      monthlySalaryNpr: Math.max(0, Number(staff?.basicSalaryNpr) || 0),
      periodRateNpr: 0,
      tenderAmountNpr: 0
    };
  }
  return {
    paymentType: normalizeTeacherPaymentType(row.paymentType),
    monthlySalaryNpr: Math.max(0, Number(row.monthlySalaryNpr) || 0),
    periodRateNpr: Math.max(0, Number(row.periodRateNpr) || 0),
    tenderAmountNpr: Math.max(0, Number(row.tenderAmountNpr) || 0)
  };
};
import { formatAddressLine } from "../utils/formatAddress.js";
import { generateFeeReceiptPDF } from "../utils/pdf.js";
import { getInstitutionType, isCollege } from "../utils/institution.js";
import { sendSuccess } from "../utils/response.js";
import { sendReportCsv } from "../utils/reportCsv.js";
import { tenantObjectId, withTenantScope } from "../utils/tenant.js";

const getOrCreateSettings = async (schoolId: ReturnType<typeof tenantObjectId>) => {
  let settings = await AccountingSettings.findOne({ schoolId });
  if (!settings) {
    settings = await AccountingSettings.create({ schoolId });
  }
  return settings;
};

const requireManualReceiptNumber = (raw: unknown): string => {
  const receiptNumber = String(raw ?? "").trim();
  if (!receiptNumber) {
    throw new ApiError(400, "Enter receipt number");
  }
  return receiptNumber;
};

const assertReceiptNumberAvailable = async (
  schoolId: ReturnType<typeof tenantObjectId>,
  receiptNumber: string,
  options?: { excludeFeeId?: string; excludeIncomeId?: string }
): Promise<void> => {
  const feeFilter: Record<string, unknown> = {
    schoolId,
    receiptNumber,
    isDeleted: false
  };
  if (options?.excludeFeeId) feeFilter._id = { $ne: options.excludeFeeId };
  const fee = await FeeCollection.findOne(feeFilter).select("_id").lean();
  if (fee) {
    throw new ApiError(400, `Receipt number ${receiptNumber} is already used on a fee receipt`);
  }

  const incomeFilter: Record<string, unknown> = {
    schoolId,
    receiptNumber,
    isDeleted: false
  };
  if (options?.excludeIncomeId) incomeFilter._id = { $ne: options.excludeIncomeId };
  const income = await AccountingIncome.findOne(incomeFilter).select("_id").lean();
  if (income) {
    throw new ApiError(400, `Receipt number ${receiptNumber} is already used on another receipt`);
  }
};

/**
 * Display name of the signed-in user recording the entry.
 * Used for fee "Received by" / "Collected By" so Super Admin, College Admin,
 * College Administrator, and Accountant names all appear the same way.
 */
const getActorName = async (req: Request): Promise<string> => {
  if (!req.user?.userId) return "System";
  const user = await User.findById(req.user.userId).select("fullName email").lean();
  const name = user?.fullName?.trim();
  if (name) return name;
  const email = user?.email?.trim();
  if (email) return email;
  return "Staff";
};

export const getAccountingDashboard = asyncHandler(async (req: Request, res: Response) => {
  const schoolId = tenantObjectId(req);
  const today = getTodayBs();
  const currentMonth = today.slice(0, 7);

  const [
    collections,
    expenses,
    incomes,
    paidSalaries,
    paidPurchases,
    refunds,
    recentCollections,
    recentExpenses,
    recentSalaries,
    recentPurchases,
    recentRefunds,
    recentDepositCollections,
    cashEntries
  ] = await Promise.all([
    FeeCollection.find({ schoolId, isDeleted: false }).lean(),
    AccountingExpense.find({ schoolId, isDeleted: false }).lean(),
    AccountingIncome.find({ schoolId, isDeleted: false }).lean(),
    SalaryPayment.find({ schoolId, isDeleted: false, status: "PAID" }).select("netSalaryNpr").lean(),
    AccountingPurchase.find({ schoolId, isDeleted: false, paymentStatus: "PAID" })
      .select("totalAmountNpr")
      .lean(),
    FeeRefund.find({
      schoolId,
      isDeleted: false,
      status: { $nin: ["PENDING_APPROVAL", "REJECTED"] }
    }).select("amountNpr").lean(),
    FeeCollection.find({ schoolId, isDeleted: false, ...REAL_RECEIPT_FILTER })
      .populate({ path: "studentId", populate: { path: "user", select: "fullName" } })
      // Latest by receipt date (BS), then by entry time for receipts of the same day
      .sort({ paidDateBs: -1, createdAt: -1 })
      .limit(8)
      .lean(),
    AccountingExpense.find({ schoolId, isDeleted: false }).sort({ createdAt: -1 }).limit(8).lean(),
    SalaryPayment.find({ schoolId, isDeleted: false })
      .populate({ path: "teacherId", populate: { path: "user", select: "fullName" } })
      .populate("staffId", "fullName staffId department designation")
      .sort({ createdAt: -1 })
      .limit(8)
      .lean(),
    AccountingPurchase.find({ schoolId, isDeleted: false }).sort({ createdAt: -1 }).limit(8).lean(),
    FeeRefund.find({
      schoolId,
      isDeleted: false,
      status: { $nin: ["PENDING_APPROVAL", "REJECTED"] }
    })
      .populate({ path: "studentId", populate: { path: "user", select: "fullName" } })
      .sort({ createdAt: -1 })
      .limit(8)
      .lean(),
    FeeCollection.find({
      schoolId,
      isDeleted: false,
      securityDepositPaidNpr: { $gt: 0 }
    })
      .populate({ path: "studentId", populate: { path: "user", select: "fullName" } })
      .sort({ createdAt: -1 })
      .limit(8)
      .lean(),
    buildLedgerCashBook(schoolId, { limit: 10 })
  ]);

  // Real payments only — exclude admission OPEN- plan rows from income / activity
  const paymentCollections = filterOutOpeningTuitionCharges(
    collections as unknown as Array<Record<string, unknown>>
  ) as typeof collections;
  const recentPayments = filterOutOpeningTuitionCharges(
    recentCollections as unknown as Array<Record<string, unknown>>
  ) as typeof recentCollections;

  const totalRegisterExpensesNpr = expenses.reduce((sum, item) => sum + item.amountNpr, 0);
  const totalSalaryPaidNpr = paidSalaries.reduce((sum, item) => sum + (item.netSalaryNpr || 0), 0);
  const totalPurchasesPaidNpr = paidPurchases.reduce((sum, item) => sum + (item.totalAmountNpr || 0), 0);
  const totalRefundsNpr = refunds.reduce((sum, item) => sum + (item.amountNpr || 0), 0);
  const totalOtherIncomeNpr = incomes.reduce((sum, item) => sum + item.amountNpr, 0);
  // Tuition fee income for cards (exclude OPEN plan rows and security deposit liability)
  const totalTuitionCollectedNpr = paymentCollections.reduce(
    (sum, item) => sum + (item.amountPaidNpr || 0),
    0
  );
  const totalIncomeNpr = totalTuitionCollectedNpr + totalOtherIncomeNpr;
  // Cash-basis outflow for dashboard card
  const totalExpensesNpr =
    totalRegisterExpensesNpr + totalSalaryPaidNpr + totalPurchasesPaidNpr + totalRefundsNpr;

  // Fee collected (OPEN- plan charges already excluded). Security deposits are a liability,
  // not fee income: they are left out of the cards and charts and shown as a memo figure.
  const feePaid = (item: { amountPaidNpr?: number }) => Number(item.amountPaidNpr) || 0;
  const depositPaid = (item: { securityDepositPaidNpr?: number }) => Number(item.securityDepositPaidNpr) || 0;
  const todayReceipts = paymentCollections.filter((item) => item.paidDateBs === today);
  const monthReceipts = paymentCollections.filter(
    (item) => typeof item.paidDateBs === "string" && item.paidDateBs.startsWith(currentMonth)
  );
  const todayCollectionNpr = todayReceipts.reduce((sum, item) => sum + feePaid(item), 0);
  const monthlyCollectionNpr = monthReceipts.reduce((sum, item) => sum + feePaid(item), 0);
  const todayDepositNpr = todayReceipts.reduce((sum, item) => sum + depositPaid(item), 0);
  const monthlyDepositNpr = monthReceipts.reduce((sum, item) => sum + depositPaid(item), 0);
  const depositMemo = (amount: number) =>
    amount > 0 ? `+ NPR ${amount.toLocaleString("en-NP", { maximumFractionDigits: 2 })} security deposit (held, not income)` : undefined;

  const feeByMonth = paymentCollections.reduce<Record<string, number>>((acc, item) => {
    if (typeof item.paidDateBs !== "string" || item.paidDateBs.length < 7) return acc;
    const month = item.paidDateBs.slice(0, 7);
    acc[month] = (acc[month] ?? 0) + feePaid(item);
    return acc;
  }, {});

  // Income, expense, cash and bank come from the ledger so the dashboard agrees with the
  // Trial Balance, Income & Expenditure and Bank / Cash. (Register totals and the old cash
  // book disagreed whenever a record had no voucher, a payment went through the bank, or
  // cash moved between cash and bank.)
  // Paid teacher / staff salaries must count in Total Expenses — post any that never
  // got their voucher before reading the ledger.
  try {
    await ensurePaidSalariesPosted(schoolId, req.user!.userId);
  } catch (error) {
    console.error("Salary journal sync failed:", error);
  }
  const [ledgerBalances, bankOpeningNpr, postedExpenseIds] = await Promise.all([
    aggregateJournalBalances(schoolId, { excludeClosingEntries: true }),
    getBankOpeningTotal(schoolId),
    JournalEntry.distinct("referenceId", {
      schoolId,
      isDeleted: false,
      isReversal: { $ne: true },
      isReversed: { $ne: true },
      referenceType: "AccountingExpense",
      referenceId: { $in: recentExpenses.map((e) => e._id) }
    })
  ]);
  const round2 = (n: number) => Math.round(n * 100) / 100;
  const ledgerNet = (code: string) => {
    const row = ledgerBalances.find((b) => b.accountCode === code);
    return row ? row.debitNpr - row.creditNpr : 0;
  };
  const incomeAccounts = ledgerBalances
    .filter((b) => b.accountType === "INCOME")
    .map((b) => ({ label: b.accountName, amount: round2(b.creditNpr - b.debitNpr) }))
    .filter((row) => Math.abs(row.amount) >= 0.01);
  const expenseAccounts = ledgerBalances
    .filter((b) => b.accountType === "EXPENSE")
    .map((b) => ({ label: b.accountName, amount: round2(b.debitNpr - b.creditNpr) }))
    .filter((row) => Math.abs(row.amount) >= 0.01);
  const ledgerIncomeNpr = round2(incomeAccounts.reduce((s, r) => s + r.amount, 0));
  const ledgerExpenseNpr = round2(expenseAccounts.reduce((s, r) => s + r.amount, 0));

  // Split Total Expenses so the parts always add up to the card. Records posted by a
  // module go by that module (salary sheet / Direct Expenses / Indirect Expenses);
  // manual vouchers go by the account they hit (salary account, direct-expense account,
  // other operating expense accounts = indirect). Refunds, scholarships and
  // depreciation are shown as "Other".
  const expenseCodes = ledgerBalances
    .filter((b) => b.accountType === "EXPENSE")
    .map((b) => b.accountCode);
  const expenseBySource = expenseCodes.length
    ? await JournalEntry.aggregate<{
        _id: { ref: string | null; code: string };
        amount: number;
      }>([
        {
          $match: {
            schoolId,
            isDeleted: false,
            isPosted: true,
            isClosingEntry: { $ne: true },
            "lines.accountCode": { $in: expenseCodes }
          }
        },
        { $unwind: "$lines" },
        { $match: { "lines.accountCode": { $in: expenseCodes } } },
        {
          $group: {
            _id: { ref: "$referenceType", code: "$lines.accountCode" },
            amount: { $sum: { $subtract: ["$lines.debitNpr", "$lines.creditNpr"] } }
          }
        }
      ])
    : [];
  const otherExpenseCodes = new Set<string>([
    SYSTEM_ACCOUNT_CODES.REFUND_EXPENSE,
    SYSTEM_ACCOUNT_CODES.SCHOLARSHIP_EXPENSE,
    SYSTEM_ACCOUNT_CODES.DEPRECIATION_EXPENSE
  ]);
  const expenseBucket = (ref: string, code: string) => {
    if (ref === "SalaryPayment") return "salary";
    if (ref === "AccountingPurchase") return "direct";
    if (ref === "AccountingExpense") return "indirect";
    if (code === SYSTEM_ACCOUNT_CODES.SALARY_EXPENSE) return "salary";
    if (code === SYSTEM_ACCOUNT_CODES.PURCHASE_EXPENSE) return "direct";
    if (otherExpenseCodes.has(code)) return "other";
    return "indirect";
  };
  const bucketTotals = { salary: 0, direct: 0, indirect: 0, other: 0 };
  for (const row of expenseBySource) {
    bucketTotals[expenseBucket(String(row._id.ref ?? ""), String(row._id.code))] += row.amount;
  }
  // Salary given comes from the salary sheet itself: net salary of every APPROVED or
  // PAID row (teachers + staff). Colleges often finish the sheet at "Approved" and never
  // switch it to "Paid" — those salaries were counted nowhere before (no ledger voucher
  // is posted until Paid). Pending / draft / rejected sheets are not counted.
  // The tax withheld on those rows is part of the salary cost, shown on its own line.
  const givenSheetRows = await SalaryPayment.find({
    schoolId,
    isDeleted: false,
    status: { $in: ["APPROVED", "PAID"] }
  })
    .select("status netSalaryNpr taxNpr")
    .lean();
  const salaryGivenNpr = round2(
    givenSheetRows.reduce((s, r) => s + (Number(r.netSalaryNpr) || 0), 0)
  );
  const salaryTaxNpr = round2(
    givenSheetRows.reduce((s, r) => s + (Number(r.taxNpr) || 0), 0)
  );
  // Approved-but-not-Paid salary has no ledger voucher yet, so add it on top of the
  // ledger expenses for the Total Expenses card (net + tax = gross salary cost).
  const approvedUnpostedSalaryNpr = round2(
    givenSheetRows
      .filter((r) => r.status === "APPROVED")
      .reduce((s, r) => s + (Number(r.netSalaryNpr) || 0) + (Number(r.taxNpr) || 0), 0)
  );
  const dashboardExpensesNpr = round2(ledgerExpenseNpr + approvedUnpostedSalaryNpr);
  const directExpenseNpr = round2(bucketTotals.direct);
  const indirectExpenseNpr = round2(bucketTotals.indirect);
  // Whatever is left (refunds, depreciation, salary vouchers not on the sheet…) so the
  // lines still add up to Total Expenses.
  const otherExpenseNpr = round2(
    dashboardExpensesNpr - salaryGivenNpr - salaryTaxNpr - directExpenseNpr - indirectExpenseNpr
  );
  const expenseBreakdown = [
    { label: "Salary given", value: salaryGivenNpr },
    ...(salaryTaxNpr > 0 ? [{ label: "Salary tax withheld", value: salaryTaxNpr }] : []),
    { label: "Direct expenses", value: directExpenseNpr },
    { label: "Indirect expenses", value: indirectExpenseNpr },
    ...(Math.abs(otherExpenseNpr) >= 0.01
      ? [{ label: "Other expenses", value: otherExpenseNpr }]
      : [])
  ];
  const cashBalanceNpr = round2(ledgerNet(SYSTEM_ACCOUNT_CODES.CASH));
  const bankBalanceNpr = round2(ledgerNet(SYSTEM_ACCOUNT_CODES.BANK) + bankOpeningNpr);
  // Security deposits are a liability (2102), kept apart from income. Held = ledger
  // balance, so an approved deposit refund (Dr 2102 · Cr Cash/Bank) lowers it at once.
  const depositRow = ledgerBalances.find(
    (b) => b.accountCode === SYSTEM_ACCOUNT_CODES.SECURITY_DEPOSIT_LIABILITY
  );
  const securityDepositHeldNpr = round2(
    (depositRow?.creditNpr ?? 0) - (depositRow?.debitNpr ?? 0)
  );
  // Breakdown for the card: leave out cancelled receipts and their reversals, so
  // "refunded" means deposits actually returned to students.
  const [depositMoves, pendingDepositRefunds] = await Promise.all([
    JournalEntry.aggregate<{ debit: number; credit: number }>([
      {
        $match: {
          schoolId,
          isDeleted: false,
          isClosingEntry: { $ne: true },
          isReversal: { $ne: true },
          isReversed: { $ne: true }
        }
      },
      { $unwind: "$lines" },
      { $match: { "lines.accountCode": SYSTEM_ACCOUNT_CODES.SECURITY_DEPOSIT_LIABILITY } },
      {
        $group: {
          _id: null,
          debit: { $sum: "$lines.debitNpr" },
          credit: { $sum: "$lines.creditNpr" }
        }
      }
    ]),
    FeeRefund.find({
      schoolId,
      isDeleted: false,
      refundType: "DEPOSIT_REFUND",
      status: "PENDING_APPROVAL"
    })
      .select("amountNpr")
      .lean()
  ]);
  // Total turnover of the current fiscal year (Shrawan–Ashadh) = all money handled:
  // every rupee received into cash/bank plus every rupee paid out of cash/bank (fees,
  // deposits, income, salaries, expenses, refunds…). Cash ↔ bank transfers (vouchers
  // touching only cash/bank) and cancelled / reversed vouchers are left out — no money
  // actually came in or went out there.
  const currentFiscalYearBs = getFiscalYearFromBsDate(today);
  const moneyAccounts = [SYSTEM_ACCOUNT_CODES.CASH, SYSTEM_ACCOUNT_CODES.BANK];
  const moneyFlow = await JournalEntry.aggregate<{ inflow: number; outflow: number }>([
    {
      $match: {
        schoolId,
        isDeleted: false,
        isPosted: true,
        isClosingEntry: { $ne: true },
        isReversal: { $ne: true },
        isReversed: { $ne: true },
        fiscalYearBs: currentFiscalYearBs,
        // must touch cash/bank, and at least one other account (not a contra transfer),
        // and must not be an opening-balance entry (bringing in last year's balance is
        // not money handled this year)
        $and: [
          { "lines.accountCode": { $in: moneyAccounts } },
          { lines: { $elemMatch: { accountCode: { $nin: moneyAccounts } } } },
          { "lines.accountCode": { $ne: SYSTEM_ACCOUNT_CODES.OPENING_BALANCE } }
        ]
      }
    },
    { $unwind: "$lines" },
    { $match: { "lines.accountCode": { $in: moneyAccounts } } },
    {
      $group: {
        _id: null,
        inflow: { $sum: "$lines.debitNpr" },
        outflow: { $sum: "$lines.creditNpr" }
      }
    }
  ]);
  const fyMoneyInNpr = round2(moneyFlow[0]?.inflow ?? 0);
  const fyMoneyOutNpr = round2(moneyFlow[0]?.outflow ?? 0);
  const turnoverNpr = round2(fyMoneyInNpr + fyMoneyOutNpr);
  const securityDepositCollectedNpr = round2(depositMoves[0]?.credit ?? 0);
  const securityDepositRefundedNpr = round2(depositMoves[0]?.debit ?? 0);
  const securityDepositPendingRefundNpr = round2(
    pendingDepositRefunds.reduce((s, r) => s + (Number(r.amountNpr) || 0), 0)
  );
  const postedExpenseSet = new Set(postedExpenseIds.map((id) => String(id)));

  const studentParty = (row: { studentId?: unknown }) => {
    const s = row.studentId as
      | { user?: { fullName?: string }; admissionNumber?: string }
      | string
      | null
      | undefined;
    if (!s || typeof s === "string") return "—";
    return s.user?.fullName || s.admissionNumber || "Student";
  };

  const salaryParty = (row: {
    staffName?: string | null;
    staffId?: unknown;
    teacherId?: unknown;
  }) => {
    if (row.staffName) return row.staffName;
    const staff = row.staffId as { fullName?: string } | string | null | undefined;
    if (staff && typeof staff === "object" && staff.fullName) return staff.fullName;
    const teacher = row.teacherId as
      | { user?: { fullName?: string } }
      | string
      | null
      | undefined;
    if (teacher && typeof teacher === "object" && teacher.user?.fullName) {
      return teacher.user.fullName;
    }
    return "Staff";
  };

  return sendSuccess(res, "Accounting dashboard fetched", {
    stats: [
      { label: "Today's Collection", value: todayCollectionNpr, change: depositMemo(todayDepositNpr) },
      { label: "Monthly Collection", value: monthlyCollectionNpr, change: depositMemo(monthlyDepositNpr) },
      {
        label: "Total Turnover",
        value: turnoverNpr,
        change: `FY ${currentFiscalYearBs} · Received NPR ${fyMoneyInNpr.toLocaleString("en-NP", { maximumFractionDigits: 2 })} + Paid out NPR ${fyMoneyOutNpr.toLocaleString("en-NP", { maximumFractionDigits: 2 })}`
      },
      { label: "Total Income", value: ledgerIncomeNpr },
      { label: "Total Expenses", value: dashboardExpensesNpr, breakdown: expenseBreakdown },
      { label: "Cash Balance", value: cashBalanceNpr },
      { label: "Bank Balance", value: bankBalanceNpr },
      {
        label: "Security Deposit Held",
        value: securityDepositHeldNpr,
        change:
          [
            securityDepositRefundedNpr > 0
              ? `Collected NPR ${securityDepositCollectedNpr.toLocaleString("en-NP", { maximumFractionDigits: 2 })} · Returned NPR ${securityDepositRefundedNpr.toLocaleString("en-NP", { maximumFractionDigits: 2 })}`
              : "Refundable — not income",
            securityDepositPendingRefundNpr > 0
              ? `NPR ${securityDepositPendingRefundNpr.toLocaleString("en-NP", { maximumFractionDigits: 2 })} refund awaiting approval`
              : ""
          ]
            .filter(Boolean)
            .join(" · ")
      }
    ],
    feeChart: Object.entries(feeByMonth)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([label, amount]) => ({ label, amount })),
    // Every expense account in the ledger (indirect, direct, salary, refunds…), so the
    // chart adds up to the Total Expenses card beside it.
    expenseChart: expenseAccounts.sort((a, b) => b.amount - a.amount),
    collectionTrend: Object.entries(feeByMonth)
      .sort(([a], [b]) => a.localeCompare(b))
      .slice(-6)
      .map(([label, amount]) => ({ label, amount })),
    // Income accounts only — a security deposit is a liability, not revenue.
    revenueSources: incomeAccounts.sort((a, b) => b.amount - a.amount),
    recentCollections: recentPayments,
    recentExpenses,
    recentTransactions: cashEntries.map((entry) => ({
      dateBs: entry.dateBs,
      type: entry.category,
      description: entry.description,
      amountNpr: entry.amountNpr,
      entryType: entry.entryType
    })),
    todayCollectionNpr,
    monthlyCollectionNpr,
    todayDepositNpr,
    monthlyDepositNpr,
    totalIncomeNpr: ledgerIncomeNpr,
    totalExpensesNpr: dashboardExpensesNpr,
    /** Ledger-only expenses (excludes approved salary not yet marked Paid). */
    ledgerExpensesNpr: ledgerExpenseNpr,
    expenseBreakdown,
    /** Register-based totals, kept for reference (they include records without a voucher). */
    registerIncomeNpr: totalIncomeNpr,
    registerExpensesNpr: totalExpensesNpr,
    cashBalanceNpr,
    securityDepositHeldNpr,
    securityDepositCollectedNpr,
    securityDepositRefundedNpr,
    securityDepositPendingRefundNpr,
    turnoverNpr,
    turnoverFiscalYearBs: currentFiscalYearBs,
    turnoverMoneyInNpr: fyMoneyInNpr,
    turnoverMoneyOutNpr: fyMoneyOutNpr,
    recentFees: recentPayments.map((c) => {
      const feePaid = Number(c.amountPaidNpr) || 0;
      const depositPaid =
        Number((c as { securityDepositPaidNpr?: number }).securityDepositPaidNpr) || 0;
      const cashTotal = feePaid + depositPaid;
      // Avoid NPR 0.00 on deposit-only receipts; label status clearly
      let status = "PAID";
      if (depositPaid > 0 && feePaid <= 0) status = "DEPOSIT";
      else if (depositPaid > 0 && feePaid > 0) status = "FEE+DEPOSIT";
      return {
        id: c._id.toString(),
        dateBs: c.paidDateBs,
        voucherNo: c.receiptNumber,
        party: studentParty(c),
        amountNpr: cashTotal,
        status,
        linkTab: depositPaid > 0 && feePaid <= 0 ? "deposit-records" : "fee-records"
      };
    }),
    // Align with Salary Sheet / Payroll (not the legacy "Pay Salary" form)
    recentSalaries: recentSalaries.map((s) => {
      const present = Number(s.presentDays ?? 0);
      const absent = Number(s.absentDays ?? 0);
      const salaryAmt = Number(s.salaryAmountNpr ?? 0);
      const net = Number(s.netSalaryNpr ?? 0);
      const typeLabel =
        s.employeeType === "TEACHER"
          ? "Teacher"
          : s.employeeType === "STAFF"
            ? "Staff"
            : "";
      const dayBits = [
        present > 0 || absent > 0 ? `P ${present}` : "",
        absent > 0 ? `A ${absent}` : ""
      ]
        .filter(Boolean)
        .join(" · ");
      return {
        id: s._id.toString(),
        dateBs: s.paidDateBs || s.monthBs,
        /** Payroll month (BS YYYY-MM) — primary reference for the sheet */
        voucherNo: `Payroll ${s.monthBs}`,
        party: salaryParty(s),
        amountNpr: net > 0 ? net : salaryAmt,
        status: s.status,
        linkTab: "salary-records",
        /** Extra fields for dashboard card (sheet-aligned) */
        monthBs: s.monthBs,
        employeeType: s.employeeType,
        presentDays: present,
        absentDays: absent,
        salaryAmountNpr: salaryAmt,
        netSalaryNpr: net,
        detail: [typeLabel, dayBits, s.status]
          .filter(Boolean)
          .join(" · ")
      };
    }),
    recentPurchases: recentPurchases.map((p) => ({
      id: p._id.toString(),
      dateBs: p.purchaseDateBs,
      voucherNo: p.invoiceNumber || p._id.toString().slice(-6),
      party: p.vendor,
      amountNpr: p.totalAmountNpr,
      status: p.paymentStatus,
      linkTab: "purchases"
    })),
    recentExpenseItems: recentExpenses.map((e) => ({
      id: e._id.toString(),
      dateBs: e.dateBs,
      voucherNo: e._id.toString().slice(-6).toUpperCase(),
      party: e.vendor,
      amountNpr: e.amountNpr,
      status: postedExpenseSet.has(e._id.toString()) ? "POSTED" : "NOT POSTED",
      linkTab: "expenses"
    })),
    recentRefunds: recentRefunds.map((r) => ({
      id: r._id.toString(),
      dateBs: r.dateBs,
      voucherNo: r.refundNumber,
      party: studentParty(r),
      amountNpr: r.amountNpr,
      status: r.refundType || "REFUND",
      linkTab: "refund-records"
    })),
    recentDeposits: recentDepositCollections.map((c) => {
      const depositPaid =
        Number((c as { securityDepositPaidNpr?: number }).securityDepositPaidNpr) || 0;
      const feePaid = Number(c.amountPaidNpr) || 0;
      return {
        id: c._id.toString(),
        dateBs: c.paidDateBs,
        voucherNo: c.receiptNumber,
        party: studentParty(c),
        amountNpr: depositPaid,
        status: feePaid > 0 ? "FEE+DEPOSIT" : "DEPOSIT",
        linkTab: "deposit-records"
      };
    }),
    // legacy compatibility
    pendingFeesTotal: 0,
    bankBalanceNpr,
    pendingApprovals: 0,
    generatedAt: today
  });
});

export const listAccountingStructures = asyncHandler(async (req: Request, res: Response) => {
  const structures = await FeeStructure.find(withTenantScope(req)).sort({ createdAt: -1 });
  return sendSuccess(res, "Fee structures fetched", structures);
});

export const createAccountingStructure = asyncHandler(async (req: Request, res: Response) => {
  const payload = extendedFeeStructureSchema.parse(req.body);
  const schoolId = tenantObjectId(req);
  const versionGroupId = payload.versionGroupId || crypto.randomUUID();
  const structure = await FeeStructure.create({
    ...payload,
    schoolId,
    versionGroupId,
    status: payload.status ?? "ACTIVE"
  });
  await recordAudit(req, { action: "accounting.structure.create", entity: "FeeStructure", entityId: structure._id.toString(), after: structure });
  return sendSuccess(res, "Fee structure created", structure, 201);
});

export const createFeeStructureVersion = asyncHandler(async (req: Request, res: Response) => {
  const schoolId = tenantObjectId(req);
  const existing = await FeeStructure.findOne({ _id: req.params.id, schoolId });
  if (!existing) throw new ApiError(404, "Fee structure not found");

  existing.status = "ARCHIVED";
  await existing.save();

  const payload = extendedFeeStructureSchema.parse(req.body);
  const newVersion = await FeeStructure.create({
    ...payload,
    schoolId,
    versionGroupId: existing.versionGroupId ?? existing._id.toString(),
    version: (existing.version ?? 1) + 1,
    status: "ACTIVE"
  });

  await recordAudit(req, {
    action: "accounting.structure.version",
    entity: "FeeStructure",
    entityId: newVersion._id.toString(),
    before: existing,
    after: newVersion
  });
  return sendSuccess(res, "New fee structure version created", newVersion, 201);
});

export const updateAccountingStructure = asyncHandler(async (req: Request, res: Response) => {
  const payload = extendedFeeStructureSchema.parse(req.body);
  const before = await FeeStructure.findOne(withTenantScope(req, { _id: req.params.id }));
  if (!before) throw new ApiError(404, "Fee structure not found");

  const structure = await FeeStructure.findOneAndUpdate(withTenantScope(req, { _id: req.params.id }), payload, { new: true });
  await recordAudit(req, { action: "accounting.structure.update", entity: "FeeStructure", entityId: String(req.params.id), before, after: structure });
  return sendSuccess(res, "Fee structure updated", structure);
});

export const deleteAccountingStructure = asyncHandler(async (req: Request, res: Response) => {
  const structure = await FeeStructure.findOneAndDelete(withTenantScope(req, { _id: req.params.id }));
  if (!structure) throw new ApiError(404, "Fee structure not found");
  await recordAudit(req, { action: "accounting.structure.delete", entity: "FeeStructure", entityId: String(req.params.id), before: structure });
  return sendSuccess(res, "Fee structure deleted");
});

export const listStudentAccounts = asyncHandler(async (req: Request, res: Response) => {
  const schoolId = tenantObjectId(req);
  const institutionType = await getInstitutionType(req);
  const college = isCollege(institutionType);

  const [studentsRaw, primaryGroups, secondaryGroups, collections] = await Promise.all([
    Student.find({ schoolId }).populate("user", "-password").sort({ rollNumber: 1 }).lean(),
    college ? Batch.find({ schoolId }).lean() : SchoolClass.find({ schoolId }).lean(),
    college ? Year.find({ schoolId }).lean() : Section.find({ schoolId }).lean(),
    FeeCollection.find({ schoolId, isDeleted: false }).lean()
  ]);

  // Hide students whose portal login is disabled (User.isActive === false)
  const students = filterLoginActiveStudents(studentsRaw);

  const primaryMap = new Map(primaryGroups.map((item) => [item._id.toString(), item.name]));
  const secondaryMap = new Map(secondaryGroups.map((item) => [item._id.toString(), item.name]));

  const awards = await StudentScholarshipAward.find({
    schoolId,
    isDeleted: false,
    status: { $in: ["ACTIVE", "APPLIED"] }
  }).lean();

  const accounts = students.map((student) => {
    const sid = student._id.toString();
    const studentCollections = collections.filter(
      (item) => item.studentId != null && String(item.studentId) === sid
    );
    const paymentCollections = filterOutOpeningTuitionCharges(
      studentCollections as unknown as Array<Record<string, unknown>>
    ) as typeof studentCollections;
    const totalPaid = paymentCollections.reduce((sum, item) => sum + item.amountPaidNpr, 0);
    const totalDiscount = paymentCollections.reduce((sum, item) => sum + (item.discountNpr ?? 0), 0);
    const totalScholarship = paymentCollections.reduce(
      (sum, item) => sum + (item.scholarshipNpr ?? 0),
      0
    );
    const lastPayment = paymentCollections
      .filter((c) => typeof c.paidDateBs === "string" && Number(c.amountPaidNpr) > 0)
      .sort((a, b) => b.paidDateBs.localeCompare(a.paidDateBs))[0];
    const studentAwards = awards.filter((a) => a.studentId != null && String(a.studentId) === sid);

    const primaryId = college ? student.batchId?.toString() : student.classId?.toString();
    const secondaryId = college ? student.yearId?.toString() : student.sectionId?.toString();

    const plannedFees = {
      1: Math.max(0, Number((student as { year1FeeNpr?: number }).year1FeeNpr) || 0),
      2: Math.max(0, Number((student as { year2FeeNpr?: number }).year2FeeNpr) || 0),
      3: Math.max(0, Number((student as { year3FeeNpr?: number }).year3FeeNpr) || 0)
    };
    const position = buildStudentFeePosition(
      studentCollections as unknown as Array<Record<string, unknown>>,
      studentAwards as unknown as Array<Record<string, unknown>>,
      plannedFees
    );
    const yearWise = position.years;
    // Same outstanding as the Student Ledger and Receivables Aging
    const yearWiseRemaining = position.totals.outstandingNpr;
    const unassigned = position.unassigned;

    return {
      student,
      unassignedFees:
        unassigned.count > 0 && (unassigned.chargedNpr > 0 || unassigned.remainingNpr > 0) ? unassigned : undefined,
      advanceNpr: position.totals.advanceNpr,
      className: primaryId ? (primaryMap.get(primaryId) ?? "") : "",
      sectionName: secondaryId ? (secondaryMap.get(secondaryId) ?? "") : "",
      previousDueNpr: yearWiseRemaining,
      totalPaidNpr: totalPaid,
      totalDiscountNpr: totalDiscount,
      totalScholarshipNpr: totalScholarship,
      remainingDueNpr: yearWiseRemaining,
      lastPaymentDateBs: lastPayment?.paidDateBs,
      lastPaymentDateAd: (() => {
        if (!lastPayment?.paidDateBs) return undefined;
        const stored = (lastPayment as { paidDateAd?: string }).paidDateAd;
        if (stored) return stored;
        try {
          return bsToAdDate(lastPayment.paidDateBs).dateAd;
        } catch {
          return undefined;
        }
      })(),
      yearWise
    };
  });

  return sendSuccess(res, "Student accounts fetched", accounts);
});

const YEAR_LABELS = PROGRAM_YEAR_LABELS;

export const getStudentFinancialHistory = asyncHandler(async (req: Request, res: Response) => {
  const schoolId = tenantObjectId(req);

  // Held deposit only from fee receipts — never treat admission planned amount as paid
  const { syncStudentSecurityDepositHeldFromLedger } = await import(
    "../utils/studentSecurityDeposit.js"
  );
  await syncStudentSecurityDepositHeldFromLedger(req.params.studentId as string, schoolId);

  const student = await Student.findOne({ _id: req.params.studentId, schoolId }).populate("user", "-password").lean();
  if (!student) throw new ApiError(404, "Student not found");

  if (req.user?.role === "STUDENT") {
    const ownStudent = await Student.findOne({ schoolId, user: req.user.userId }).lean();
    if (!ownStudent || ownStudent._id.toString() !== student._id.toString()) {
      throw new ApiError(403, "You can only view your own financial records");
    }
  }

  const institutionType = await getInstitutionType(req);
  const college = isCollege(institutionType);

  const [primaryDoc, secondaryDoc, collections, refunds, scholarshipAwards] =
    await Promise.all([
      college ? Batch.findById(student.batchId).lean() : SchoolClass.findById(student.classId).lean(),
      college ? Year.findById(student.yearId).lean() : Section.findById(student.sectionId).lean(),
      FeeCollection.find({ schoolId, studentId: student._id, isDeleted: false })
        .sort({ paidDateBs: -1 })
        .lean(),
      FeeRefund.find({
        schoolId,
        studentId: student._id,
        isDeleted: false,
        status: { $nin: ["PENDING_APPROVAL", "REJECTED"] }
      })
        .sort({ dateBs: -1 })
        .lean(),
      StudentScholarshipAward.find({
        schoolId,
        studentId: student._id,
        isDeleted: false
      })
        .sort({ createdAt: -1 })
        .lean()
    ]);

  let feeCollections = collections;
  let awardRows = scholarshipAwards as unknown as Array<Record<string, unknown>>;
  const activeBefore = awardRows.filter((a) => a.status !== "REVOKED");
  if (activeBefore.some((a) => a.status === "ACTIVE")) {
    awardRows = await ensureActiveScholarshipAwardsApplied({
      schoolId,
      studentId: student._id.toString(),
      awards: activeBefore
    });
    // Re-load collections + student after ledger apply
    feeCollections = await FeeCollection.find({
      schoolId,
      studentId: student._id,
      isDeleted: false
    })
      .sort({ paidDateBs: -1 })
      .lean();
    const refreshed = await Student.findById(student._id).lean();
    if (refreshed) {
      (student as { feesDueNpr?: number }).feesDueNpr = refreshed.feesDueNpr ?? 0;
    }
    // Keep revoked awards in list for history
    const revoked = scholarshipAwards.filter((a) => a.status === "REVOKED");
    awardRows = [
      ...awardRows,
      ...(revoked as unknown as Array<Record<string, unknown>>)
    ];
  }

  const totalRefunds = refunds.reduce((sum, item) => sum + item.amountNpr, 0);

  const activeAwards = awardRows.filter((a) => a.status !== "REVOKED");
  // Repair inflated dues when opening the fee ledger
  try {
    const repairedDue = await recalculateStudentFeesDue(student._id, schoolId);
    (student as { feesDueNpr?: number }).feesDueNpr = repairedDue;
    feeCollections = await FeeCollection.find({
      schoolId,
      studentId: student._id,
      isDeleted: false
    })
      .sort({ paidDateBs: -1 })
      .lean();
  } catch {
    // Non-blocking
  }

  const totalPaid = feeCollections.reduce((sum, item) => sum + item.amountPaidNpr, 0);
  const totalDiscount = feeCollections.reduce((sum, item) => sum + (item.discountNpr ?? 0), 0);
  const totalScholarship = feeCollections.reduce(
    (sum, item) => sum + (item.scholarshipNpr ?? 0),
    0
  );
  const totalFine = feeCollections.reduce((sum, item) => sum + (item.lateFeeNpr ?? 0), 0);
  // advanceBalance comes from the fee position below (paid beyond every due)

  const dueInstallments = feeCollections
    .filter((c) => c.isInstallment && c.installmentNumber && c.totalInstallments)
    .map((c) => ({
      installmentNumber: c.installmentNumber!,
      totalInstallments: c.totalInstallments!,
      amountNpr: c.amountPaidNpr,
      dueDateBs: c.paidDateBs
    }));

  const plannedFees = {
    1: Math.max(0, Number((student as { year1FeeNpr?: number }).year1FeeNpr) || 0),
    2: Math.max(0, Number((student as { year2FeeNpr?: number }).year2FeeNpr) || 0),
    3: Math.max(0, Number((student as { year3FeeNpr?: number }).year3FeeNpr) || 0)
  };
  const position = buildStudentFeePosition(
    feeCollections as unknown as Array<Record<string, unknown>>,
    activeAwards as unknown as Array<Record<string, unknown>>,
    plannedFees
  );
  const yearWise = position.years;
  const yearWiseRemaining = position.totals.outstandingNpr;
  const advanceBalance = position.totals.advanceNpr;

  const scholarshipStatus =
    activeAwards.length > 0
      ? activeAwards
          .map(
            (a) =>
              `Merit in ${YEAR_LABELS[Number(a.toppedProgramYear)] ?? a.toppedProgramYear} → ${YEAR_LABELS[Number(a.coversProgramYear)] ?? a.coversProgramYear} scholarship`
          )
          .join("; ")
      : totalScholarship > 0
        ? "Scholarship Applied"
        : "None";

  const stuDeposit = student as {
    securityDepositExpectedNpr?: number;
    securityDepositNpr?: number;
    securityDepositRefundedNpr?: number;
    securityDepositWaived?: boolean;
  };

  return sendSuccess(res, "Student financial history fetched", {
    student,
    className: college ? "" : (primaryDoc?.name ?? ""),
    sectionName: college ? "" : (secondaryDoc?.name ?? ""),
    batchName: college ? (primaryDoc?.name ?? "") : undefined,
    yearName: college ? (secondaryDoc?.name ?? "") : undefined,
    guardianName: student.guardianName,
    scholarshipStatus,
    // Payable = year plan total (charged); outstanding = remaining after payments
    totalPayableNpr: position.totals.payableNpr,
    outstandingDueNpr: yearWiseRemaining,
    totalPaidNpr: totalPaid,
    totalDiscountNpr: totalDiscount,
    totalScholarshipNpr: totalScholarship,
    totalFineNpr: totalFine,
    advanceBalanceNpr: advanceBalance,
    totalRefundsNpr: totalRefunds,
    securityDepositExpectedNpr: Number(stuDeposit.securityDepositExpectedNpr) || 0,
    securityDepositHeldNpr: Number(stuDeposit.securityDepositNpr) || 0,
    securityDepositRefundedNpr: Number(stuDeposit.securityDepositRefundedNpr) || 0,
    securityDepositWaived: Boolean(stuDeposit.securityDepositWaived),
    // Only real payments — admission year-fee plan rows are not payment history
    collections: filterOutOpeningTuitionCharges(
      feeCollections as unknown as Array<Record<string, unknown>>
    ),
    refunds: refunds.map((r) => ({
      _id: r._id.toString(),
      refundNumber: r.refundNumber,
      dateBs: r.dateBs,
      amountNpr: r.amountNpr,
      reason: r.reason
    })),
    dueInstallments,
    yearWise,
    scholarshipAwards: awardRows.map((a) => ({
      _id: String(a._id),
      schoolId: schoolId.toString(),
      studentId: String(a.studentId),
      toppedProgramYear: Number(a.toppedProgramYear),
      coversProgramYear: Number(a.coversProgramYear),
      academicYearBs: (a.academicYearBs as string) || undefined,
      examName: (a.examName as string) || undefined,
      rank: a.rank != null ? Number(a.rank) : undefined,
      waiverType: (a.waiverType as "FULL" | "PARTIAL") || "FULL",
      amountNpr: Number(a.amountNpr ?? 0),
      reason: (a.reason as string) || undefined,
      status: (a.status as "ACTIVE" | "APPLIED" | "REVOKED") || "ACTIVE",
      feeCollectionId: a.feeCollectionId ? String(a.feeCollectionId) : undefined,
      notes: (a.notes as string) || undefined,
      createdAt:
        a.createdAt instanceof Date
          ? a.createdAt.toISOString()
          : typeof a.createdAt === "string"
            ? a.createdAt
            : undefined
    }))
  });
});

export const listFeeReceipts = asyncHandler(async (req: Request, res: Response) => {
  const schoolId = tenantObjectId(req);
  const collections = await FeeCollection.find(withTenantScope(req, { isDeleted: false }))
    .populate({
      path: "studentId",
      populate: [
        { path: "user", select: "fullName email phone" },
        { path: "batchId", select: "name" },
        { path: "yearId", select: "name" },
        { path: "classId", select: "name" },
        { path: "sectionId", select: "name" }
      ]
    })
    .sort({ paidDateBs: -1 })
    .lean();

  // Overlay year-scoped remaining (Y1 receipt → Y1 remaining only, not all years).
  // Group all ledger rows (incl. OPEN plan charges) per student, then recompute.
  const awards = await StudentScholarshipAward.find({
    schoolId,
    isDeleted: false,
    status: { $in: ["ACTIVE", "APPLIED"] }
  }).lean();

  const byStudent = new Map<string, Array<Record<string, unknown>>>();
  for (const row of collections) {
    const sid =
      row.studentId && typeof row.studentId === "object" && "_id" in row.studentId
        ? String((row.studentId as { _id: unknown })._id)
        : String(row.studentId ?? "");
    if (!sid) continue;
    const list = byStudent.get(sid) ?? [];
    list.push(row as unknown as Record<string, unknown>);
    byStudent.set(sid, list);
  }

  const remainingById = new Map<
    string,
    { previousDueNpr: number; remainingDueNpr: number }
  >();
  for (const [sid, rows] of byStudent) {
    const studentDoc = rows[0]?.studentId as
      | {
          year1FeeNpr?: number;
          year2FeeNpr?: number;
          year3FeeNpr?: number;
        }
      | undefined;
    const planned = {
      1: Math.max(0, Number(studentDoc?.year1FeeNpr) || 0),
      2: Math.max(0, Number(studentDoc?.year2FeeNpr) || 0),
      3: Math.max(0, Number(studentDoc?.year3FeeNpr) || 0)
    };
    const studentAwards = awards.filter(
      (a) => a.studentId != null && String(a.studentId) === sid
    );
    const snaps = computeYearScopedDueSnapshots(
      rows,
      studentAwards as unknown as Array<Record<string, unknown>>,
      planned
    );
    for (const [id, snap] of snaps) {
      remainingById.set(id, snap);
    }
  }

  const withYearRemaining = collections.map((row) => {
    const snap = remainingById.get(String(row._id));
    if (!snap) return row;
    return {
      ...row,
      previousDueNpr: snap.previousDueNpr,
      remainingDueNpr: snap.remainingDueNpr
    };
  });

  // Hide system OPEN- year-plan rows (fee structure at admission, not payments)
  const paymentsOnly = filterOutOpeningTuitionCharges(
    withYearRemaining as unknown as Array<Record<string, unknown>>
  );
  return sendSuccess(res, "Fee receipts fetched", paymentsOnly);
});

export const collectAccountingFee = asyncHandler(async (req: Request, res: Response) => {
  const payload = enhancedFeeCollectionSchema.parse(req.body);
  const { dateBs: paidDateBs, dateAd: paidDateAd } = resolveAdBsDatePair({
    dateBs: payload.paidDateBs,
    dateAd: payload.paidDateAd
  });

  const schoolId = tenantObjectId(req);
  const { assertFiscalPeriodOpen } = await import("../utils/fiscalYear.js");
  await assertFiscalPeriodOpen(schoolId, paidDateBs);

  const settings = await getOrCreateSettings(schoolId);
  const studentExists = await Student.findOne({ _id: payload.studentId, schoolId }).select("_id").lean();
  if (!studentExists) throw new ApiError(404, "Student not found");
  await assertStudentLoginActive(payload.studentId, schoolId, "recording fee payments");

  let structure = null;
  if (payload.feeStructureId) {
    structure = await FeeStructure.findOne({ _id: payload.feeStructureId, schoolId });
    if (!structure) throw new ApiError(404, "Fee structure not found");
  }

  if (payload.applyToOldestDue) {
    const [existingRows, awardRows, planStudent] = await Promise.all([
      FeeCollection.find({ schoolId, studentId: payload.studentId, isDeleted: false }).lean(),
      StudentScholarshipAward.find({
        schoolId,
        studentId: payload.studentId,
        isDeleted: false,
        status: { $in: ["ACTIVE", "APPLIED"] }
      }).lean(),
      Student.findOne({ _id: payload.studentId, schoolId })
        .select("year1FeeNpr year2FeeNpr year3FeeNpr")
        .lean()
    ]);
    const summary = buildProgramYearFeeSummary(
      existingRows as unknown as Array<Record<string, unknown>>,
      awardRows as unknown as Array<Record<string, unknown>>,
      {
        1: Math.max(0, Number(planStudent?.year1FeeNpr) || 0),
        2: Math.max(0, Number(planStudent?.year2FeeNpr) || 0),
        3: Math.max(0, Number(planStudent?.year3FeeNpr) || 0)
      }
    );
    const oldestDue = summary.find((y) => y.remainingNpr > 0);
    if (oldestDue) payload.programYear = oldestDue.programYear;
  }

  const currentChargesNpr = payload.currentChargesNpr || structure?.amountNpr || 0;
  const securityDepositPaidNpr = Math.max(0, Number(payload.securityDepositPaidNpr) || 0);
  const accountantName = await getActorName(req);
  let feeBreakdown =
    payload.feeBreakdown.length > 0
      ? [...payload.feeBreakdown]
      : structure
        ? [{ feeType: structure.feeType, title: structure.title, amountNpr: currentChargesNpr }]
        : [];
  // Money paid with no fee line: it is a payment against the fee plan — tuition.
  const paidNpr = Math.max(0, Number(payload.amountPaidNpr) || 0);
  if (paidNpr > 0 && !feeBreakdown.some((b) => String(b.feeType) !== "SECURITY_DEPOSIT")) {
    console.warn(`[fee-collection] Receipt ${payload.receiptNumber ?? ""}: no fee breakdown sent — defaulting to Tuition`);
    feeBreakdown = [
      ...feeBreakdown,
      { feeType: "TUITION" as const, title: "Tuition / program fee", amountNpr: currentChargesNpr > 0 ? currentChargesNpr : paidNpr }
    ];
  }

  // Append security deposit line when collecting deposit with this receipt
  if (securityDepositPaidNpr > 0) {
    const hasDepositLine = feeBreakdown.some(
      (b) => String(b.feeType) === "SECURITY_DEPOSIT"
    );
    if (!hasDepositLine) {
      feeBreakdown = [
        ...feeBreakdown,
        {
          feeType: "SECURITY_DEPOSIT" as const,
          title: "Security / caution deposit",
          amountNpr: securityDepositPaidNpr
        }
      ];
    }
  }

  const fiscalYearBs = getFiscalYearFromBsDate(paidDateBs, settings.currentFiscalYearBs);
  const paymentMethod = payload.paymentMethod ?? settings.defaultPaymentMethod;
  const cashReceivedNpr = (payload.amountPaidNpr || 0) + securityDepositPaidNpr;
  // Advance for 2nd / 3rd year paid on this receipt (part of amountPaidNpr)
  let advanceAllocations: Array<{ programYear: 2 | 3; amountNpr: number }> = [];
  try {
    advanceAllocations = validateAdvanceAllocations(
      payload.programYear,
      payload.amountPaidNpr || 0,
      payload.advanceAllocations
    );
  } catch (error) {
    throw new ApiError(400, (error as Error).message);
  }

  const collection = await withFinancialTransaction(async (session) => {
    // Reload student inside the transaction to reduce lost-update races on feesDueNpr
    const studentQuery = Student.findOne({ _id: payload.studentId, schoolId });
    if (session) studentQuery.session(session);
    const student = await studentQuery;
    if (!student) throw new ApiError(404, "Student not found");

    if (securityDepositPaidNpr > 0) {
      if (student.securityDepositWaived) {
        throw new ApiError(
          400,
          "Security deposit was marked not taken / cancelled for this student. Clear that flag before recording a deposit."
        );
      }
      student.securityDepositNpr =
        (Number(student.securityDepositNpr) || 0) + securityDepositPaidNpr;
      // If expected was never set, adopt first collected amount as expected plan
      if (!(Number(student.securityDepositExpectedNpr) > 0)) {
        student.securityDepositExpectedNpr = student.securityDepositNpr;
      }
      await student.save(session ? { session } : undefined);
    }

    const previousDueNpr = student.feesDueNpr ?? 0;
    // Late fee / fine is disabled for student fee collections.
    const lateFeeNpr = 0;

    // Avoid double-charging: admission OPEN rows already booked year plan fees.
    // Payment "Fee charged" should only add unbilled amount for that program year.
    let effectiveChargesNpr = currentChargesNpr;
    const programYear = payload.programYear;
    if (programYear === 1 || programYear === 2 || programYear === 3) {
      const priorYearQuery = FeeCollection.find({
        schoolId,
        studentId: payload.studentId,
        programYear,
        isDeleted: false
      }).select("currentChargesNpr");
      if (session) priorYearQuery.session(session);
      const priorYearRows = await priorYearQuery.lean();
      const priorCharged = priorYearRows.reduce(
        (s, r) => s + Number(r.currentChargesNpr ?? 0),
        0
      );
      const plannedMap: Record<number, number> = {
        1: Math.max(0, Number(student.year1FeeNpr) || 0),
        2: Math.max(0, Number(student.year2FeeNpr) || 0),
        3: Math.max(0, Number(student.year3FeeNpr) || 0)
      };
      effectiveChargesNpr = capProgramYearChargesNpr({
        programYear,
        requestedChargesNpr: currentChargesNpr,
        priorChargedNpr: priorCharged,
        plannedYearFeeNpr: plannedMap[programYear] ?? 0
      });
    }

    const totals = calculateFeeTotals({
      previousDueNpr,
      currentChargesNpr: effectiveChargesNpr,
      amountPaidNpr: payload.amountPaidNpr,
      discountNpr: payload.discountNpr,
      scholarshipNpr: payload.scholarshipNpr,
      lateFeeNpr
    });

    // Money above what this year still owes (e.g. 1st year already cleared and
    // more paid another day) goes to the next year instead of being lost.
    if (payload.programYear === 1 || payload.programYear === 2) {
      const existingQuery = FeeCollection.find({
        schoolId,
        studentId: payload.studentId,
        isDeleted: false
      });
      const awardsQuery = StudentScholarshipAward.find({
        schoolId,
        studentId: payload.studentId,
        isDeleted: false,
        status: { $in: ["ACTIVE", "APPLIED"] }
      });
      if (session) {
        existingQuery.session(session);
        awardsQuery.session(session);
      }
      const [existingRows, awardRows] = await Promise.all([
        existingQuery.lean(),
        awardsQuery.lean()
      ]);
      advanceAllocations = carryExcessToNextYear({
        existingCollections: existingRows as unknown as Array<Record<string, unknown>>,
        awards: awardRows as unknown as Array<Record<string, unknown>>,
        plannedFees: {
          1: Math.max(0, Number(student.year1FeeNpr) || 0),
          2: Math.max(0, Number(student.year2FeeNpr) || 0),
          3: Math.max(0, Number(student.year3FeeNpr) || 0)
        },
        newRow: {
          programYear: payload.programYear,
          amountPaidNpr: payload.amountPaidNpr,
          currentChargesNpr: effectiveChargesNpr,
          discountNpr: payload.discountNpr,
          scholarshipNpr: payload.scholarshipNpr,
          paymentMethod,
          advanceAllocations
        }
      });
    }

    const receiptNumber = requireManualReceiptNumber(payload.receiptNumber);
    await assertReceiptNumberAvailable(schoolId, receiptNumber);

    const verificationCode = generateReceiptVerificationCode(
      schoolId.toString(),
      receiptNumber,
      cashReceivedNpr,
      paidDateBs
    );

    // Align breakdown with effective (non-duplicated) charges
    let storedBreakdown = feeBreakdown;
    if (effectiveChargesNpr <= 0) {
      // No new charge (paying against the plan): keep the fee lines at the amount paid so
      // the fee head survives later edits / reposting.
      const feeLines = feeBreakdown.filter((b) => String(b.feeType) !== "SECURITY_DEPOSIT");
      const feeLineTotal = feeLines.reduce((s, b) => s + (Number(b.amountNpr) || 0), 0);
      storedBreakdown = [
        ...(paidNpr > 0 && feeLineTotal > 0
          ? feeLines.map((b) => ({
              ...b,
              amountNpr: Math.round(((Number(b.amountNpr) || 0) / feeLineTotal) * paidNpr * 100) / 100
            }))
          : []),
        ...feeBreakdown.filter((b) => String(b.feeType) === "SECURITY_DEPOSIT")
      ];
    } else if (
      effectiveChargesNpr !== currentChargesNpr &&
      storedBreakdown.length > 0
    ) {
      storedBreakdown = storedBreakdown.map((b) =>
        String(b.feeType) === "SECURITY_DEPOSIT"
          ? b
          : { ...b, amountNpr: effectiveChargesNpr }
      );
    }

    const [created] = await FeeCollection.create(
      [
        {
          schoolId,
          studentId: payload.studentId,
          feeStructureId: payload.feeStructureId,
          receiptNumber,
          paidDateBs,
          paidDateAd,
          fiscalYearBs,
          academicYearBs: payload.academicYearBs ?? structure?.academicYearBs,
          semesterBs: payload.semesterBs ?? structure?.semesterBs,
          programYear: payload.programYear,
          advanceAllocations,
          previousDueNpr,
          currentChargesNpr: effectiveChargesNpr,
          amountPaidNpr: payload.amountPaidNpr,
          securityDepositPaidNpr,
          discountNpr: payload.discountNpr,
          scholarshipNpr: payload.scholarshipNpr,
          scholarshipType: resolveScholarshipType(payload.scholarshipNpr, payload.scholarshipType),
          lateFeeNpr,
          advancePaymentNpr: totals.advancePaymentNpr,
          remainingDueNpr: totals.remainingDueNpr,
          paymentMethod,
          bankAccountId: payload.bankAccountId,
          transactionNumber: payload.transactionNumber,
          // Always the person recording this payment
          // (Super Admin / College Admin / College Administrator / Accountant)
          receivedByName:
            payload.receivedByName?.trim() || accountantName,
          paidByName: payload.paidByName?.trim() || "",
          verificationCode,
          feeBreakdown: storedBreakdown,
          attachments: payload.attachments ?? [],
          isInstallment: payload.isInstallment,
          installmentNumber: payload.installmentNumber,
          totalInstallments: payload.totalInstallments ?? structure?.installmentCount,
          notes: payload.notes,
          accountantName,
          createdBy: req.user!.userId
        }
      ],
      session ? { session } : undefined
    );
    if (!created) throw new ApiError(500, "Failed to create fee collection");

    // Mark linked topper scholarship as APPLIED when payment used it
    if (payload.scholarshipAwardId && (payload.scholarshipNpr ?? 0) > 0) {
      await StudentScholarshipAward.findOneAndUpdate(
        {
          _id: payload.scholarshipAwardId,
          schoolId,
          studentId: payload.studentId,
          isDeleted: false
        },
        {
          status: "APPLIED",
          feeCollectionId: created._id
        },
        session ? { session } : undefined
      );
    }

    // Replay all collections for authoritative outstanding balance (handles concurrent cashiers better)
    // and rewrite remainingDueNpr on each receipt to that program year's balance only.
    await recalculateStudentFeesDue(payload.studentId, schoolId, session);

    if (cashReceivedNpr > 0) {
      const cashCategory =
        securityDepositPaidNpr > 0 && payload.amountPaidNpr <= 0
          ? "Security Deposit Collection"
          : securityDepositPaidNpr > 0
            ? "Fee Collection + Security Deposit"
            : "Fee Collection";
      await recordCashEntry(
        req,
        {
          dateBs: paidDateBs,
          direction: "RECEIPT",
          category: cashCategory,
          description:
            securityDepositPaidNpr > 0
              ? `Receipt ${receiptNumber} (fee ${payload.amountPaidNpr} + deposit ${securityDepositPaidNpr})`
              : `Fee receipt ${receiptNumber}`,
          amountNpr: cashReceivedNpr,
          paymentMethod,
          referenceType: "FeeCollection",
          referenceId: created._id.toString(),
          bankAccountId: payload.bankAccountId
        },
        session
      );
    }

    await postFeeCollectionJournal({
      schoolId,
      userId: req.user!.userId as unknown as import("mongoose").Types.ObjectId,
      collectionId: created._id,
      studentId: payload.studentId,
      dateBs: paidDateBs,
      amountPaidNpr: payload.amountPaidNpr,
      securityDepositPaidNpr,
      discountNpr: payload.discountNpr,
      scholarshipNpr: payload.scholarshipNpr,
      lateFeeNpr,
      paymentMethod,
      bankAccountId: payload.bankAccountId,
      receiptNumber,
      feeBreakdown,
      session
    });

    // Re-read so remainingDueNpr is the year-scoped value written by recalculate
    const refreshedQuery = FeeCollection.findById(created._id);
    if (session) refreshedQuery.session(session);
    const refreshed = await refreshedQuery;
    return refreshed ?? created;
  });

  await recordAudit(req, {
    action: "accounting.fee.collect",
    entity: "FeeCollection",
    entityId: collection._id.toString(),
    after: collection
  });

  return sendSuccess(
    res,
    securityDepositPaidNpr > 0
      ? "Fee and security deposit recorded successfully"
      : "Fee collected successfully",
    collection,
    201
  );
});

/** Record merit scholarship: merit in Entrance/1st/2nd final → waive next program year fees. */
export const createStudentScholarshipAward = asyncHandler(async (req: Request, res: Response) => {
  const payload = studentScholarshipAwardSchema.parse(req.body);
  const schoolId = tenantObjectId(req);
  const student = await Student.findOne({ _id: payload.studentId, schoolId }).select("_id").lean();
  if (!student) throw new ApiError(404, "Student not found");
  await assertStudentLoginActive(payload.studentId, schoolId, "recording scholarships");

  const coversProgramYear =
    payload.coversProgramYear ?? defaultCoversYearFromTopped(payload.toppedProgramYear);

  const existing = await StudentScholarshipAward.findOne({
    schoolId,
    studentId: payload.studentId,
    coversProgramYear,
    isDeleted: false,
    status: { $in: ["ACTIVE", "APPLIED"] }
  }).lean();
  if (existing) {
    throw new ApiError(
      400,
      `An active scholarship already covers ${YEAR_LABELS[coversProgramYear] ?? `year ${coversProgramYear}`} for this student`
    );
  }

  const toppedLabel = YEAR_LABELS[payload.toppedProgramYear] ?? `Year ${payload.toppedProgramYear}`;
  const coversLabel = YEAR_LABELS[coversProgramYear] ?? `Year ${coversProgramYear}`;
  const examPhrase =
    payload.toppedProgramYear === 0
      ? "Entrance examination"
      : `${toppedLabel} final examination`;

  const created = await StudentScholarshipAward.create({
    schoolId,
    studentId: payload.studentId,
    toppedProgramYear: payload.toppedProgramYear,
    coversProgramYear,
    academicYearBs: payload.academicYearBs ?? "",
    examName: payload.examName ?? (payload.toppedProgramYear === 0 ? "Entrance" : ""),
    rank: payload.rank,
    waiverType: payload.waiverType,
    amountNpr: payload.amountNpr ?? 0,
    reason:
      payload.reason?.trim() ||
      `Merit in ${examPhrase} — scholarship for ${coversLabel}`,
    notes: payload.notes ?? "",
    status: "ACTIVE",
    createdBy: req.user!.userId
  });

  // Zero (or reduce) year fee dues on opening tuition charges for the covered year.
  const applied = await applyScholarshipAwardToYearCollections({
    schoolId,
    studentId: payload.studentId,
    coversProgramYear,
    waiverType: payload.waiverType ?? "FULL",
    amountNpr: payload.amountNpr ?? 0,
    awardId: created._id.toString(),
    scholarshipType: "TOPPER_YEAR_WAIVER"
  });

  if (applied.appliedNpr > 0) {
    created.status = "APPLIED";
    if (applied.collectionIds[0]) {
      created.feeCollectionId = applied
        .collectionIds[0] as unknown as typeof created.feeCollectionId;
    }
    if (payload.waiverType === "FULL" || !payload.waiverType) {
      if (!created.amountNpr) {
        created.amountNpr = applied.appliedNpr;
      }
    }
    await created.save();
  }

  await recordAudit(req, {
    action: "accounting.scholarship.award",
    entity: "StudentScholarshipAward",
    entityId: created._id.toString(),
    after: created
  });

  return sendSuccess(
    res,
    `Merit scholarship recorded: ${coversLabel} fee waiver (based on ${toppedLabel})${
      applied.appliedNpr > 0
        ? ` — NPR ${applied.appliedNpr.toLocaleString("en-NP")} applied; year dues set to zero`
        : ""
    }`,
    created,
    201
  );
});

export const listStudentScholarshipAwards = asyncHandler(async (req: Request, res: Response) => {
  const schoolId = tenantObjectId(req);
  const filter: Record<string, unknown> = { schoolId, isDeleted: false };
  if (typeof req.query.studentId === "string" && req.query.studentId) {
    filter.studentId = req.query.studentId;
  }
  if (typeof req.query.status === "string" && req.query.status) {
    filter.status = req.query.status;
  }
  const rows = await StudentScholarshipAward.find(filter)
    .populate({
      path: "studentId",
      select: "admissionNumber registrationNumber batchId yearId user",
      populate: [
        { path: "user", select: "fullName email phone" },
        { path: "batchId", select: "name" },
        { path: "yearId", select: "name" }
      ]
    })
    .sort({ createdAt: -1 })
    .lean();
  return sendSuccess(res, "Scholarship awards fetched", rows);
});

export const updateStudentScholarshipAward = asyncHandler(async (req: Request, res: Response) => {
  const payload = studentScholarshipAwardSchema.partial().parse(req.body);
  const schoolId = tenantObjectId(req);
  const award = await StudentScholarshipAward.findOne({
    _id: req.params.id,
    schoolId,
    isDeleted: false
  });
  if (!award) throw new ApiError(404, "Scholarship award not found");
  if (award.status === "REVOKED") {
    throw new ApiError(400, "Cannot edit a revoked scholarship");
  }

  const before = award.toObject();
  const prevCovers = award.coversProgramYear;
  const prevStudentId = award.studentId.toString();

  if (payload.studentId) {
    const student = await Student.findOne({ _id: payload.studentId, schoolId }).select("_id").lean();
    if (!student) throw new ApiError(404, "Student not found");
    await assertStudentLoginActive(payload.studentId, schoolId, "recording scholarships");
    award.studentId = student._id as typeof award.studentId;
  }

  if (payload.toppedProgramYear !== undefined) {
    award.toppedProgramYear = payload.toppedProgramYear;
  }
  if (payload.coversProgramYear !== undefined) {
    award.coversProgramYear = payload.coversProgramYear;
  } else if (payload.toppedProgramYear !== undefined) {
    award.coversProgramYear = defaultCoversYearFromTopped(payload.toppedProgramYear);
  }
  if (payload.academicYearBs !== undefined) award.academicYearBs = payload.academicYearBs ?? "";
  if (payload.examName !== undefined) award.examName = payload.examName ?? "";
  if (payload.rank !== undefined) award.rank = payload.rank;
  if (payload.waiverType !== undefined) award.waiverType = payload.waiverType;
  if (payload.amountNpr !== undefined) award.amountNpr = payload.amountNpr;
  if (payload.notes !== undefined) award.notes = payload.notes ?? "";
  if (payload.reason !== undefined && payload.reason.trim()) {
    award.reason = payload.reason.trim();
  } else {
    const toppedLabel = YEAR_LABELS[award.toppedProgramYear] ?? String(award.toppedProgramYear);
    const coversLabel = YEAR_LABELS[award.coversProgramYear] ?? String(award.coversProgramYear);
    const examPhrase =
      award.toppedProgramYear === 0
        ? "Entrance examination"
        : `${toppedLabel} final examination`;
    award.reason = `Merit in ${examPhrase} — scholarship for ${coversLabel}`;
  }

  // Undo previous ledger application, then re-apply with new settings
  await reverseScholarshipAwardFromCollections({
    schoolId,
    studentId: prevStudentId,
    coversProgramYear: prevCovers,
    feeCollectionId: award.feeCollectionId
  });

  const dup = await StudentScholarshipAward.findOne({
    schoolId,
    studentId: award.studentId,
    coversProgramYear: award.coversProgramYear,
    isDeleted: false,
    status: { $in: ["ACTIVE", "APPLIED"] },
    _id: { $ne: award._id }
  }).lean();
  if (dup) {
    throw new ApiError(
      400,
      `Another active scholarship already covers ${YEAR_LABELS[award.coversProgramYear]} for this student`
    );
  }

  award.status = "ACTIVE";
  award.feeCollectionId = undefined;

  const applied = await applyScholarshipAwardToYearCollections({
    schoolId,
    studentId: award.studentId,
    coversProgramYear: award.coversProgramYear,
    waiverType: award.waiverType ?? "FULL",
    amountNpr: award.amountNpr ?? 0,
    awardId: award._id.toString(),
    scholarshipType: "TOPPER_YEAR_WAIVER"
  });

  if (applied.appliedNpr > 0) {
    award.status = "APPLIED";
    if (applied.collectionIds[0]) {
      award.feeCollectionId = applied
        .collectionIds[0] as unknown as typeof award.feeCollectionId;
    }
    if ((award.waiverType === "FULL" || !award.waiverType) && !award.amountNpr) {
      award.amountNpr = applied.appliedNpr;
    }
  }

  await award.save();

  await recordAudit(req, {
    action: "accounting.scholarship.update",
    entity: "StudentScholarshipAward",
    entityId: award._id.toString(),
    before,
    after: award
  });

  return sendSuccess(res, "Scholarship updated — student fee ledger refreshed", award);
});

export const revokeStudentScholarshipAward = asyncHandler(async (req: Request, res: Response) => {
  const schoolId = tenantObjectId(req);
  const award = await StudentScholarshipAward.findOne({
    _id: req.params.id,
    schoolId,
    isDeleted: false
  });
  if (!award) throw new ApiError(404, "Scholarship award not found");
  if (award.status === "REVOKED") {
    throw new ApiError(400, "Scholarship is already revoked");
  }

  const before = award.toObject();

  // Undo scholarship amounts on fee rows so student dues return to payable
  await reverseScholarshipAwardFromCollections({
    schoolId,
    studentId: award.studentId,
    coversProgramYear: award.coversProgramYear,
    feeCollectionId: award.feeCollectionId
  });

  award.status = "REVOKED";
  award.feeCollectionId = undefined;
  await award.save();

  await recordAudit(req, {
    action: "accounting.scholarship.revoke",
    entity: "StudentScholarshipAward",
    entityId: award._id.toString(),
    before,
    after: { status: "REVOKED" }
  });
  return sendSuccess(
    res,
    "Scholarship revoked — student fee dues restored where applicable",
    award
  );
});

export const deleteStudentScholarshipAward = asyncHandler(async (req: Request, res: Response) => {
  const schoolId = tenantObjectId(req);
  const award = await StudentScholarshipAward.findOne({
    _id: req.params.id,
    schoolId,
    isDeleted: false
  });
  if (!award) throw new ApiError(404, "Scholarship award not found");

  const before = award.toObject();

  if (award.status !== "REVOKED") {
    await reverseScholarshipAwardFromCollections({
      schoolId,
      studentId: award.studentId,
      coversProgramYear: award.coversProgramYear,
      feeCollectionId: award.feeCollectionId
    });
  }

  award.status = "REVOKED";
  award.isDeleted = true;
  award.feeCollectionId = undefined;
  await award.save();

  await recordAudit(req, {
    action: "accounting.scholarship.delete",
    entity: "StudentScholarshipAward",
    entityId: award._id.toString(),
    before,
    after: { isDeleted: true, status: "REVOKED" }
  });

  return sendSuccess(
    res,
    "Scholarship deleted — student fee ledger corrected",
    award
  );
});

/**
 * Super Admin / College Admin: edit a posted fee payment.
 * Non-financial fields update in place. Money / date / method changes reverse
 * the original journal + cash book lines, re-post with new values, and
 * recalculate the student outstanding balance (profile + ledger).
 */
export const updateAccountingFeeCollection = asyncHandler(async (req: Request, res: Response) => {
  await assertCanEditOrDeleteFeePayment(req);

  // Only the fields sent are changed (schema defaults must not overwrite saved values)
  const payload = keepProvidedFields(enhancedFeeCollectionSchema.partial().parse(req.body), req.body);
  const schoolId = tenantObjectId(req);
  const userId = req.user!.userId as unknown as import("mongoose").Types.ObjectId;
  const existing = await FeeCollection.findOne({
    _id: req.params.id,
    schoolId,
    isDeleted: false
  });
  if (!existing) throw new ApiError(404, "Fee collection not found");

  const settings = await getOrCreateSettings(schoolId);
  if (settings.auditLockDateBs && existing.paidDateBs <= settings.auditLockDateBs) {
    throw new ApiError(403, "This fiscal period is audit-locked. Cannot edit.");
  }

  const before = existing.toObject();

  // Resolve payment date pair if either calendar was sent
  let nextPaidDateBs = existing.paidDateBs;
  let nextPaidDateAd =
    (existing as { paidDateAd?: string }).paidDateAd ||
    (() => {
      try {
        return bsToAdDate(existing.paidDateBs).dateAd;
      } catch {
        return "";
      }
    })();

  if (payload.paidDateBs !== undefined || payload.paidDateAd !== undefined) {
    const pair = resolveAdBsDatePair({
      dateBs: payload.paidDateBs ?? existing.paidDateBs,
      dateAd: payload.paidDateAd ?? nextPaidDateAd
    });
    nextPaidDateBs = pair.dateBs;
    nextPaidDateAd = pair.dateAd;
    await assertFiscalPeriodOpenIfNeeded(schoolId, nextPaidDateBs);
  }

  const nextAmountPaid =
    payload.amountPaidNpr !== undefined ? payload.amountPaidNpr : existing.amountPaidNpr;
  const prevDepositPaid = Math.max(
    0,
    Number((existing as { securityDepositPaidNpr?: number }).securityDepositPaidNpr) || 0
  );
  const nextDepositPaid =
    payload.securityDepositPaidNpr !== undefined
      ? Math.max(0, Number(payload.securityDepositPaidNpr) || 0)
      : prevDepositPaid;
  let nextCharges =
    payload.currentChargesNpr !== undefined
      ? payload.currentChargesNpr
      : existing.currentChargesNpr;
  const nextDiscount =
    payload.discountNpr !== undefined ? payload.discountNpr : existing.discountNpr ?? 0;
  const nextScholarship =
    payload.scholarshipNpr !== undefined
      ? payload.scholarshipNpr
      : existing.scholarshipNpr ?? 0;
  // Late fee / fine disabled for student fee collections
  const nextLateFee = 0;
  const nextPaymentMethod =
    payload.paymentMethod !== undefined ? payload.paymentMethod : existing.paymentMethod;
  const nextBankAccountId =
    payload.bankAccountId !== undefined ? payload.bankAccountId : existing.bankAccountId?.toString();
  type BreakdownLine = { feeType: string; title: string; amountNpr: number };
  const existingBreakdown: BreakdownLine[] = (existing.feeBreakdown ?? []).map((b) => ({
    feeType: String(b.feeType),
    title: String(b.title),
    amountNpr: Number(b.amountNpr) || 0
  }));
  let nextFeeBreakdown: BreakdownLine[] =
    payload.feeBreakdown !== undefined && payload.feeBreakdown.length > 0
      ? payload.feeBreakdown.map((b) => ({
          feeType: String(b.feeType),
          title: String(b.title),
          amountNpr: Number(b.amountNpr) || 0
        }))
      : existingBreakdown;
  // Keep fee breakdown deposit line in sync with securityDepositPaidNpr
  if (nextDepositPaid > 0) {
    const withoutDeposit = nextFeeBreakdown.filter(
      (b) => String(b.feeType) !== "SECURITY_DEPOSIT"
    );
    nextFeeBreakdown = [
      ...withoutDeposit,
      {
        feeType: "SECURITY_DEPOSIT",
        title: "Security / caution deposit",
        amountNpr: nextDepositPaid
      }
    ];
  } else {
    nextFeeBreakdown = nextFeeBreakdown.filter(
      (b) => String(b.feeType) !== "SECURITY_DEPOSIT"
    );
  }
  const nextProgramYear =
    payload.programYear !== undefined ? payload.programYear : existing.programYear;
  const nextScholarshipType =
    payload.scholarshipType !== undefined
      ? payload.scholarshipType
      : existing.scholarshipType ?? "NONE";
  let nextAdvanceAllocations: Array<{ programYear: 2 | 3; amountNpr: number }> = [];
  try {
    nextAdvanceAllocations = validateAdvanceAllocations(
      nextProgramYear,
      nextAmountPaid,
      payload.advanceAllocations !== undefined
        ? payload.advanceAllocations
        : ((existing as { advanceAllocations?: Array<{ programYear: number; amountNpr: number }> })
            .advanceAllocations ?? [])
    );
  } catch (error) {
    throw new ApiError(400, (error as Error).message);
  }
  const advanceChanged =
    JSON.stringify(nextAdvanceAllocations) !==
    JSON.stringify(
      ((existing as { advanceAllocations?: Array<{ programYear: number; amountNpr: number }> })
        .advanceAllocations ?? []).map((a) => ({
        programYear: Number(a.programYear),
        amountNpr: Number(a.amountNpr)
      }))
    );

  const accountingFieldsChanged =
    nextAmountPaid !== existing.amountPaidNpr ||
    nextDepositPaid !== prevDepositPaid ||
    nextCharges !== existing.currentChargesNpr ||
    nextDiscount !== (existing.discountNpr ?? 0) ||
    nextScholarship !== (existing.scholarshipNpr ?? 0) ||
    nextLateFee !== (existing.lateFeeNpr ?? 0) ||
    nextPaidDateBs !== existing.paidDateBs ||
    nextPaymentMethod !== existing.paymentMethod ||
    // A different bank account re-tags the journal
    (nextBankAccountId ?? "") !== (existing.bankAccountId?.toString() ?? "") ||
    (payload.feeBreakdown !== undefined && payload.feeBreakdown.length > 0) ||
    payload.securityDepositPaidNpr !== undefined;

  const updated = await withFinancialTransaction(async (session) => {
    if (accountingFieldsChanged) {
      // Reverse original GL + cash impact (student balance fixed after re-post)
      await reverseJournalEntry(schoolId, userId, "FeeCollection", existing._id);
      await reverseCashEntry(
        req,
        "FeeCollection",
        existing._id.toString(),
        existing.paidDateBs,
        session
      );
    }

    // Cap charges against year plan / other rows so edit cannot re-double OPEN plan
    const programYearForCap =
      payload.programYear !== undefined ? payload.programYear : existing.programYear;
    if (programYearForCap === 1 || programYearForCap === 2 || programYearForCap === 3) {
      const studentPlanQuery = Student.findOne({
        _id: existing.studentId,
        schoolId
      }).select("year1FeeNpr year2FeeNpr year3FeeNpr");
      if (session) studentPlanQuery.session(session);
      const studentForPlan = await studentPlanQuery.lean();
      const priorYearQuery = FeeCollection.find({
        schoolId,
        studentId: existing.studentId,
        programYear: programYearForCap,
        isDeleted: false,
        _id: { $ne: existing._id }
      }).select("currentChargesNpr");
      if (session) priorYearQuery.session(session);
      const priorYearRows = await priorYearQuery.lean();
      const priorCharged = priorYearRows.reduce(
        (s, r) => s + Number(r.currentChargesNpr ?? 0),
        0
      );
      const plannedMap: Record<number, number> = {
        1: Math.max(0, Number(studentForPlan?.year1FeeNpr) || 0),
        2: Math.max(0, Number(studentForPlan?.year2FeeNpr) || 0),
        3: Math.max(0, Number(studentForPlan?.year3FeeNpr) || 0)
      };
      nextCharges = capProgramYearChargesNpr({
        programYear: programYearForCap,
        requestedChargesNpr: nextCharges,
        priorChargedNpr: priorCharged,
        plannedYearFeeNpr: plannedMap[programYearForCap] ?? 0
      });
    }

    // Snapshot previous due for the receipt only (authoritative balance via recalculate after)
    const studentBalQuery = Student.findById(existing.studentId).select("feesDueNpr");
    if (session) studentBalQuery.session(session);
    const studentBal = await studentBalQuery.lean();
    const previousDueNpr = Math.max(0, Number(studentBal?.feesDueNpr ?? 0));

    const totals = calculateFeeTotals({
      previousDueNpr,
      currentChargesNpr: nextCharges,
      amountPaidNpr: nextAmountPaid,
      discountNpr: nextDiscount,
      scholarshipNpr: nextScholarship,
      lateFeeNpr: nextLateFee
    });

    existing.paidDateBs = nextPaidDateBs;
    (existing as { paidDateAd?: string }).paidDateAd = nextPaidDateAd;
    existing.fiscalYearBs = getFiscalYearFromBsDate(
      nextPaidDateBs,
      settings.currentFiscalYearBs
    );
    existing.amountPaidNpr = nextAmountPaid;
    (existing as { securityDepositPaidNpr?: number }).securityDepositPaidNpr =
      nextDepositPaid;
    existing.currentChargesNpr = nextCharges;
    existing.discountNpr = nextDiscount;
    existing.scholarshipNpr = nextScholarship;
    existing.lateFeeNpr = nextLateFee;
    existing.previousDueNpr = previousDueNpr;
    existing.remainingDueNpr = totals.remainingDueNpr;
    existing.advancePaymentNpr = totals.advancePaymentNpr;
    existing.paymentMethod = nextPaymentMethod;
    if (payload.bankAccountId !== undefined) {
      existing.bankAccountId = payload.bankAccountId
        ? (payload.bankAccountId as unknown as typeof existing.bankAccountId)
        : undefined;
    }
    if (payload.receiptNumber !== undefined) {
      const nextReceiptNumber = requireManualReceiptNumber(payload.receiptNumber);
      if (nextReceiptNumber !== existing.receiptNumber) {
        await assertReceiptNumberAvailable(schoolId, nextReceiptNumber, {
          excludeFeeId: existing._id.toString()
        });
        existing.receiptNumber = nextReceiptNumber;
        const cashReceived = nextAmountPaid + nextDepositPaid;
        existing.verificationCode = generateReceiptVerificationCode(
          schoolId.toString(),
          nextReceiptNumber,
          cashReceived,
          nextPaidDateBs
        );
      }
    }
    if (payload.transactionNumber !== undefined) {
      existing.transactionNumber = emptyToUndef(payload.transactionNumber) ?? "";
    }
    if (payload.receivedByName !== undefined) {
      (existing as { receivedByName?: string }).receivedByName =
        payload.receivedByName?.trim() || "";
    }
    if (payload.paidByName !== undefined) {
      (existing as { paidByName?: string }).paidByName = payload.paidByName?.trim() || "";
    }
    if (payload.notes !== undefined) existing.notes = payload.notes;
    if (payload.attachments !== undefined) {
      existing.attachments = payload.attachments as typeof existing.attachments;
    }
    if (nextProgramYear !== undefined) existing.programYear = nextProgramYear;
    if (advanceChanged) {
      (existing as unknown as { advanceAllocations: typeof nextAdvanceAllocations }).advanceAllocations =
        nextAdvanceAllocations;
    }
    existing.scholarshipType = resolveScholarshipType(nextScholarship, nextScholarshipType);
    existing.feeBreakdown = nextFeeBreakdown as typeof existing.feeBreakdown;
    if (payload.academicYearBs !== undefined) {
      existing.academicYearBs = emptyToUndef(payload.academicYearBs);
    }
    if (payload.semesterBs !== undefined) {
      existing.semesterBs = emptyToUndef(payload.semesterBs);
    }

    await existing.save(session ? { session } : undefined);

    // Adjust student held deposit when deposit amount on this receipt changes
    if (nextDepositPaid !== prevDepositPaid) {
      const studentQuery = Student.findOne({ _id: existing.studentId, schoolId });
      if (session) studentQuery.session(session);
      const student = await studentQuery;
      if (student) {
        if (nextDepositPaid > 0 && student.securityDepositWaived) {
          throw new ApiError(
            400,
            "Security deposit was marked not taken for this student. Cannot set deposit on this receipt."
          );
        }
        const delta = nextDepositPaid - prevDepositPaid;
        const held = Math.max(0, Number(student.securityDepositNpr) || 0);
        const refunded = Math.max(0, Number(student.securityDepositRefundedNpr) || 0);
        const nextHeld = Math.max(refunded, held + delta);
        student.securityDepositNpr = nextHeld;
        if (nextHeld > 0 && !(Number(student.securityDepositExpectedNpr) > 0)) {
          student.securityDepositExpectedNpr = nextHeld;
        }
        await student.save(session ? { session } : undefined);
      }
    }

    if (accountingFieldsChanged) {
      const cashReceived = nextAmountPaid + nextDepositPaid;
      if (cashReceived > 0) {
        await recordCashEntry(
          req,
          {
            dateBs: nextPaidDateBs,
            direction: "RECEIPT",
            category:
              nextDepositPaid > 0
                ? "Fee Collection + Security Deposit"
                : "Fee Collection",
            description: `Fee receipt ${existing.receiptNumber} (edited)`,
            amountNpr: cashReceived,
            paymentMethod: nextPaymentMethod,
            referenceType: "FeeCollection",
            referenceId: existing._id.toString(),
            bankAccountId: nextBankAccountId
          },
          session
        );
      }

      await postFeeCollectionJournal({
        schoolId,
        userId,
        collectionId: existing._id,
        studentId: existing.studentId,
        dateBs: nextPaidDateBs,
        amountPaidNpr: nextAmountPaid,
        securityDepositPaidNpr: nextDepositPaid,
        discountNpr: nextDiscount,
        scholarshipNpr: nextScholarship,
        lateFeeNpr: nextLateFee,
        paymentMethod: nextPaymentMethod,
        bankAccountId: nextBankAccountId,
        receiptNumber: existing.receiptNumber,
        feeBreakdown: (existing.feeBreakdown ?? []).map((item) => ({
          feeType: item.feeType,
          title: item.title,
          amountNpr: item.amountNpr
        })),
        session
      });
    }

    await recalculateStudentFeesDue(existing.studentId, schoolId, session);
    // Re-read year-scoped remaining after snapshot sync
    const refreshedQuery = FeeCollection.findById(existing._id);
    if (session) refreshedQuery.session(session);
    const refreshed = await refreshedQuery;
    return refreshed ?? existing;
  });

  await recordAudit(req, {
    action: "accounting.fee.update",
    entity: "FeeCollection",
    entityId: existing._id.toString(),
    before,
    after: updated
  });

  return sendSuccess(
    res,
    accountingFieldsChanged
      ? "Fee payment updated — accounts and student balance corrected"
      : "Fee collection updated",
    updated
  );
});

export const reverseFeeCollection = asyncHandler(async (req: Request, res: Response) => {
  await assertCanEditOrDeleteFeePayment(req);

  const payload = reverseReasonSchema.parse(req.body ?? { reason: "Deleted by administrator" });
  const schoolId = tenantObjectId(req);
  const userId = req.user!.userId as unknown as import("mongoose").Types.ObjectId;

  const collection = await FeeCollection.findOne({
    _id: req.params.id,
    schoolId,
    isDeleted: false
  });
  if (!collection) throw new ApiError(404, "Fee collection not found");

  const settings = await getOrCreateSettings(schoolId);
  if (settings.auditLockDateBs && collection.paidDateBs <= settings.auditLockDateBs) {
    throw new ApiError(403, "This fiscal period is audit-locked. Cannot reverse.");
  }

  // Institution admins never need dual approval (needsApprovalForAmount already skips them)
  const requiresApproval = await needsApprovalForAmount(
    schoolId,
    collection.amountPaidNpr,
    req.user!.role,
    req.user!.userId
  );
  if (requiresApproval) {
    const existing = await FinancialApproval.findOne({
      schoolId,
      entityType: "FeeCollection",
      entityId: collection._id,
      status: "PENDING",
      isDeleted: false
    });
    if (existing) throw new ApiError(409, "An approval request is already pending");

    const approval = await FinancialApproval.create({
      schoolId,
      entityType: "FeeCollection",
      entityId: collection._id,
      actionType: "REVERSE",
      amountNpr: collection.amountPaidNpr,
      reason: payload.reason,
      requestedBy: req.user!.userId,
      beforeSnapshot: collection.toObject()
    });

    await recordAudit(req, {
      action: "accounting.approval.request",
      entity: "FinancialApproval",
      entityId: approval._id.toString(),
      after: approval
    });

    return sendSuccess(res, "Reversal submitted for approval", approval, 202);
  }

  const before = collection.toObject();

  await withFinancialTransaction(async (session) => {
    await voidFeeCollection(req, collection, schoolId, userId, payload.reason, session);
  });

  await recordAudit(req, {
    action: "accounting.fee.reverse",
    entity: "FeeCollection",
    entityId: collection._id.toString(),
    before,
    after: { isDeleted: true, voidReason: payload.reason }
  });

  return sendSuccess(
    res,
    "Fee payment deleted — journal, cash book, and student balance updated"
  );
});

/**
 * Super Admin / College Admin — edit a student's security deposit *plan*
 * (admission expected amount / waived). Does not change held cash from receipts.
 */
export const updateStudentSecurityDepositPlan = asyncHandler(
  async (req: Request, res: Response) => {
    await assertCanEditOrDeleteFeePayment(req);

    const schema = z.object({
      securityDepositExpectedNpr: z.number().min(0).optional(),
      securityDepositWaived: z.boolean().optional()
    });
    const payload = schema.parse(req.body ?? {});
    if (
      payload.securityDepositExpectedNpr === undefined &&
      payload.securityDepositWaived === undefined
    ) {
      throw new ApiError(
        400,
        "Provide securityDepositExpectedNpr and/or securityDepositWaived"
      );
    }

    const schoolId = tenantObjectId(req);
    const student = await Student.findOne(
      withTenantScope(req, { _id: req.params.studentId })
    );
    if (!student) throw new ApiError(404, "Student not found");

    try {
      const { syncStudentSecurityDepositHeldFromLedger } = await import(
        "../utils/studentSecurityDeposit.js"
      );
      await syncStudentSecurityDepositHeldFromLedger(student._id, schoolId);
      const latest = await Student.findById(student._id).select(
        "securityDepositNpr securityDepositRefundedNpr securityDepositExpectedNpr securityDepositWaived"
      );
      if (latest) {
        student.securityDepositNpr = latest.securityDepositNpr;
        student.securityDepositRefundedNpr = latest.securityDepositRefundedNpr;
        student.securityDepositExpectedNpr = latest.securityDepositExpectedNpr;
        student.securityDepositWaived = latest.securityDepositWaived;
      }
    } catch {
      // use in-memory student fields
    }

    const before = {
      securityDepositExpectedNpr: Number(student.securityDepositExpectedNpr) || 0,
      securityDepositNpr: Number(student.securityDepositNpr) || 0,
      securityDepositRefundedNpr: Number(student.securityDepositRefundedNpr) || 0,
      securityDepositWaived: Boolean(student.securityDepositWaived)
    };

    const held = Math.max(0, Number(student.securityDepositNpr) || 0);
    const refunded = Math.max(0, Number(student.securityDepositRefundedNpr) || 0);
    const remainingHeld = Math.max(0, held - refunded);

    const nextWaived =
      payload.securityDepositWaived !== undefined
        ? Boolean(payload.securityDepositWaived)
        : Boolean(student.securityDepositWaived);

    if (nextWaived && remainingHeld > 0.001) {
      throw new ApiError(
        400,
        `Cannot mark deposit as not taken while ${remainingHeld} NPR is still held. Delete deposit receipts or refund first.`
      );
    }

    let nextExpected = nextWaived
      ? 0
      : payload.securityDepositExpectedNpr !== undefined
        ? Math.max(0, Number(payload.securityDepositExpectedNpr) || 0)
        : Math.max(0, Number(student.securityDepositExpectedNpr) || 0);

    // If plan is cleared but money is still held, keep expected at least held so status stays coherent
    if (!nextWaived && nextExpected < remainingHeld - 0.001) {
      // Allow plan lower than held only when explicitly set — still due becomes 0 (overpaid plan)
      // Leave as user requested; stillDue = max(0, expected - held) already handles overpay.
    }

    student.securityDepositWaived = nextWaived;
    student.securityDepositExpectedNpr = nextExpected;
    await student.save();

    const after = {
      securityDepositExpectedNpr: nextExpected,
      securityDepositNpr: held,
      securityDepositRefundedNpr: refunded,
      securityDepositWaived: nextWaived
    };

    await recordAudit(req, {
      action: "accounting.security_deposit.plan_update",
      entity: "Student",
      entityId: String(student._id),
      before,
      after
    });

    return sendSuccess(res, "Student security deposit plan updated", {
      studentId: String(student._id),
      ...after
    });
  }
);

/**
 * Super Admin / College Admin — clear a student's deposit plan from Student status.
 * Held amounts from receipts are never deleted here (use deposit receipt Delete).
 * - If nothing held: zeros plan + clears waived flag
 * - If money held: zeros plan only (held stays); refuse if trying to wipe with held and waived
 */
export const clearStudentSecurityDepositPlan = asyncHandler(
  async (req: Request, res: Response) => {
    await assertCanEditOrDeleteFeePayment(req);

    const payload = reverseReasonSchema.parse(
      req.body ?? { reason: "Deposit plan cleared by administrator" }
    );

    const schoolId = tenantObjectId(req);
    const student = await Student.findOne(
      withTenantScope(req, { _id: req.params.studentId })
    );
    if (!student) throw new ApiError(404, "Student not found");

    try {
      const { syncStudentSecurityDepositHeldFromLedger } = await import(
        "../utils/studentSecurityDeposit.js"
      );
      await syncStudentSecurityDepositHeldFromLedger(student._id, schoolId);
      const latest = await Student.findById(student._id).select(
        "securityDepositNpr securityDepositRefundedNpr securityDepositExpectedNpr securityDepositWaived"
      );
      if (latest) {
        student.securityDepositNpr = latest.securityDepositNpr;
        student.securityDepositRefundedNpr = latest.securityDepositRefundedNpr;
        student.securityDepositExpectedNpr = latest.securityDepositExpectedNpr;
        student.securityDepositWaived = latest.securityDepositWaived;
      }
    } catch {
      // continue
    }

    const before = {
      securityDepositExpectedNpr: Number(student.securityDepositExpectedNpr) || 0,
      securityDepositNpr: Number(student.securityDepositNpr) || 0,
      securityDepositRefundedNpr: Number(student.securityDepositRefundedNpr) || 0,
      securityDepositWaived: Boolean(student.securityDepositWaived)
    };

    const held = Math.max(0, Number(student.securityDepositNpr) || 0);
    const refunded = Math.max(0, Number(student.securityDepositRefundedNpr) || 0);
    const remainingHeld = Math.max(0, held - refunded);
    const hadPlan =
      before.securityDepositExpectedNpr > 0.001 || before.securityDepositWaived;

    if (!hadPlan && remainingHeld <= 0.001) {
      throw new ApiError(400, "No security deposit plan to clear for this student");
    }

    // Clear plan only — never zero held from ledger here
    if (remainingHeld <= 0.001) {
      // No money held: remove plan entirely
      student.securityDepositExpectedNpr = 0;
      student.securityDepositWaived = false;
    } else if (
      before.securityDepositWaived ||
      before.securityDepositExpectedNpr > remainingHeld + 0.001
    ) {
      // Drop waived flag / unpaid plan remainder; align plan with held → status PAID
      student.securityDepositExpectedNpr = remainingHeld;
      student.securityDepositWaived = false;
    } else {
      throw new ApiError(
        400,
        `This student has ${remainingHeld} NPR held from deposit receipts and no extra plan to clear. Delete deposit receipts under Deposit receipts to reverse money.`
      );
    }

    await student.save();

    const after = {
      securityDepositExpectedNpr: Number(student.securityDepositExpectedNpr) || 0,
      securityDepositNpr: held,
      securityDepositRefundedNpr: refunded,
      securityDepositWaived: Boolean(student.securityDepositWaived),
      reason: payload.reason
    };

    await recordAudit(req, {
      action: "accounting.security_deposit.plan_clear",
      entity: "Student",
      entityId: String(student._id),
      before,
      after
    });

    return sendSuccess(
      res,
      remainingHeld > 0.001
        ? "Deposit plan cleared — held amount from receipts is unchanged (delete deposit receipts to reverse money)"
        : "Student security deposit plan cleared",
      {
        studentId: String(student._id),
        ...after
      }
    );
  }
);

/** Ensure fiscal period is open for a BS date (lazy import to avoid circular deps). */
const assertFiscalPeriodOpenIfNeeded = async (
  schoolId: import("mongoose").Types.ObjectId,
  dateBs: string
): Promise<void> => {
  const { assertFiscalPeriodOpen } = await import("../utils/fiscalYear.js");
  await assertFiscalPeriodOpen(schoolId, dateBs);
};

export const downloadFeeReceipt = asyncHandler(async (req: Request, res: Response) => {
  const schoolId = tenantObjectId(req);
  const collection = await FeeCollection.findOne({ _id: req.params.id, schoolId, isDeleted: false });
  if (!collection) throw new ApiError(404, "Receipt not found");

  const role = normalizeUserRole(req.user?.role ?? "");
  if (isPortalRole(role) || role === "STUDENT" || role === "PARENT") {
    throw new ApiError(
      403,
      "Official receipts are issued by the college. Students cannot download receipts."
    );
  }

  // Individual official receipt PDFs are Administrator-only.
  // Accountants / staff with Accounts allotted use bulk table print on All receipts.
  if (!isInstitutionAdmin(role)) {
    const secondary = req.user?.userId
      ? await getUserSecondaryRoles(req.user.userId)
      : [];
    if (!secondary.some((r) => isInstitutionAdmin(normalizeUserRole(r)))) {
      throw new ApiError(403, "Only administrators can print individual receipts");
    }
  }

  const institutionType = await getInstitutionType(req);
  const college = isCollege(institutionType);

  const [school, student, settings] = await Promise.all([
    School.findById(schoolId).lean(),
    Student.findById(collection.studentId).populate("user", "-password").lean(),
    Setting.findOne({ schoolId }).lean()
  ]);

  if (!student || !school) throw new ApiError(404, "Receipt data incomplete");

  const [classDoc, sectionDoc, studentCollections, studentAwards] = await Promise.all([
    college
      ? Batch.findById(student.batchId).lean()
      : SchoolClass.findById(student.classId).lean(),
    college ? Year.findById(student.yearId).lean() : Section.findById(student.sectionId).lean(),
    FeeCollection.find({
      schoolId,
      studentId: collection.studentId,
      isDeleted: false
    })
      .sort({ createdAt: 1 })
      .lean(),
    StudentScholarshipAward.find({
      schoolId,
      studentId: collection.studentId,
      isDeleted: false,
      status: { $in: ["ACTIVE", "APPLIED"] }
    }).lean()
  ]);

  // Remaining on PDF must match this receipt's program year, not all-years total
  const plannedFees = {
    1: Math.max(0, Number((student as { year1FeeNpr?: number }).year1FeeNpr) || 0),
    2: Math.max(0, Number((student as { year2FeeNpr?: number }).year2FeeNpr) || 0),
    3: Math.max(0, Number((student as { year3FeeNpr?: number }).year3FeeNpr) || 0)
  };
  const yearSnaps = computeYearScopedDueSnapshots(
    studentCollections as unknown as Array<Record<string, unknown>>,
    studentAwards as unknown as Array<Record<string, unknown>>,
    plannedFees
  );
  const yearRemaining =
    yearSnaps.get(String(collection._id))?.remainingDueNpr ??
    Number(collection.remainingDueNpr ?? 0);

  const depositPaid = Math.max(
    0,
    Number((collection as { securityDepositPaidNpr?: number }).securityDepositPaidNpr) || 0
  );
  const feeTitle =
    collection.feeBreakdown?.map((item) => item.title).join(", ") ||
    (depositPaid > 0 && collection.amountPaidNpr <= 0
      ? "Security Deposit"
      : "College Fee");
  const isReprint = (collection.printCount ?? 0) > 0;
  const printAction = isReprint ? "accounting.receipt.reprint" : "accounting.receipt.print";
  const cashTotal = collection.amountPaidNpr + depositPaid;

  collection.printCount = (collection.printCount ?? 0) + 1;
  collection.lastPrintedAt = new Date();
  collection.lastPrintedBy = req.user!.userId as unknown as import("mongoose").Types.ObjectId;
  // Heal stored remaining if it still holds all-years total
  if (Number(collection.remainingDueNpr ?? 0) !== yearRemaining) {
    collection.remainingDueNpr = yearRemaining;
    const prevSnap = yearSnaps.get(String(collection._id));
    if (prevSnap) collection.previousDueNpr = prevSnap.previousDueNpr;
  }
  await collection.save();

  await recordAudit(req, {
    action: printAction,
    entity: "FeeCollection",
    entityId: collection._id.toString(),
    before: { printCount: (collection.printCount ?? 1) - 1 },
    after: {
      printCount: collection.printCount,
      receiptNumber: collection.receiptNumber,
      isReprint
    }
  });

  const schoolAddress = formatAddressLine(
    settings?.address ?? (school as { address?: Parameters<typeof formatAddressLine>[0] }).address
  );

  await generateFeeReceiptPDF(
    {
      schoolName: settings?.schoolName ?? school.name,
      // Accounting documents are English only
      schoolAddress,
      receiptNumber: collection.receiptNumber,
      paidDateBs: collection.paidDateBs,
      studentName: String((student.user as { fullName?: string } | null)?.fullName ?? ""),
      admissionNumber: student.admissionNumber,
      className: classDoc?.name ?? "",
      sectionName: sectionDoc?.name ?? "",
      feeTitle,
      amountPaidNpr: cashTotal,
      discountNpr: collection.discountNpr ?? 0,
      lateFeeNpr: collection.lateFeeNpr ?? 0,
      totalPaid: cashTotal,
      scholarshipNpr: collection.scholarshipNpr ?? 0,
      remainingDueNpr: yearRemaining,
      paymentMethod: collection.paymentMethod ?? "CASH",
      accountantName: collection.accountantName ?? "",
      rollNumber: student.rollNumber,
      feeBreakdown: collection.feeBreakdown ?? [],
      advanceAllocations: (
        (collection as { advanceAllocations?: Array<{ programYear: number; amountNpr: number }> })
          .advanceAllocations ?? []
      ).map((a) => ({ programYear: Number(a.programYear), amountNpr: Number(a.amountNpr) })),
      verificationCode: collection.verificationCode ?? undefined,
      transactionNumber: collection.transactionNumber ?? undefined,
      isDuplicate: isReprint
    },
    res
  );
});

/** Mark which register rows have a journal voucher (rows without one are not in the ledger). */
const withJournalPostedFlag = async <T extends { _id: Types.ObjectId }>(
  schoolId: Types.ObjectId,
  referenceType: string,
  rows: T[]
): Promise<Array<T & { journalPosted: boolean }>> => {
  const posted = new Set(
    (
      // Active vouchers only: a reversed voucher no longer puts the record in the ledger
      await JournalEntry.distinct("referenceId", {
        schoolId,
        isDeleted: false,
        isReversal: { $ne: true },
        isReversed: { $ne: true },
        referenceType,
        referenceId: { $in: rows.map((r) => r._id) }
      })
    ).map((id) => String(id))
  );
  return rows.map((row) => ({ ...row, journalPosted: posted.has(String(row._id)) }));
};

export const listExpenses = asyncHandler(async (req: Request, res: Response) => {
  const expenses = await AccountingExpense.find(withTenantScope(req, { isDeleted: false }))
    .sort({ dateBs: -1 })
    .lean();
  return sendSuccess(
    res,
    "Expenses fetched",
    await withJournalPostedFlag(tenantObjectId(req), "AccountingExpense", expenses)
  );
});

/**
 * Voucher number for the expense / purchase / income registers.
 *
 * These used to count the register's own documents and append random characters, so the
 * series was neither sequential nor gap-free and two users saving at once could collide.
 * Each prefix now owns an independent per-fiscal-year counter — which also fixes income
 * records, where `INC` and `RCPT` were both derived from the same document count and so
 * always moved in lockstep.
 */
const nextRegisterVoucher = async (
  schoolId: import("mongoose").Types.ObjectId,
  prefix: string,
  dateBs: string
): Promise<string> => nextVoucherNumberForDate({ schoolId, prefix, dateBs });

export const createExpense = asyncHandler(async (req: Request, res: Response) => {
  const payload = accountingExpenseSchema.parse(req.body);
  ensureValidBsDate(payload.dateBs);
  const schoolId = tenantObjectId(req);
  const { assertFiscalPeriodOpen } = await import("../utils/fiscalYear.js");
  await assertFiscalPeriodOpen(schoolId, payload.dateBs);
  const voucherNumber =
    payload.voucherNumber?.trim() ||
    (await nextRegisterVoucher(schoolId, "EXP", payload.dateBs));
  const expense = await AccountingExpense.create({
    ...payload,
    vendor: payload.vendor?.trim() || "",
    voucherNumber,
    schoolId,
    createdBy: req.user!.userId
  });

  await recordCashEntry(req, {
    dateBs: payload.dateBs,
    direction: "PAYMENT",
    category: payload.category,
    description: payload.description,
    amountNpr: payload.amountNpr,
    paymentMethod: payload.paymentMethod,
    referenceType: "AccountingExpense",
    referenceId: expense._id.toString(),
    bankAccountId: payload.bankAccountId
  });

  await postExpenseJournal({
    schoolId,
    userId: req.user!.userId as unknown as import("mongoose").Types.ObjectId,
    expenseId: expense._id,
    dateBs: payload.dateBs,
    amountNpr: payload.amountNpr,
    category: payload.category,
    paymentMethod: payload.paymentMethod,
    description: payload.description,
    bankAccountId: payload.bankAccountId
  });

  await recordAudit(req, { action: "accounting.expense.create", entity: "AccountingExpense", entityId: expense._id.toString(), after: expense });
  return sendSuccess(res, "Expense recorded", expense, 201);
});

export const updateExpense = asyncHandler(async (req: Request, res: Response) => {
  // Only the fields sent are changed (schema defaults must not overwrite saved values)
  const payload = keepProvidedFields(accountingExpenseSchema.partial().parse(req.body), req.body);
  // Bank account is fixed once posted (journal is tagged with it)
  delete payload.bankAccountId;
  const before = await AccountingExpense.findOne(withTenantScope(req, { _id: req.params.id, isDeleted: false }));
  if (!before) throw new ApiError(404, "Expense not found");

  // Amount/date/category changes after posting would desync journal/cash — require void + re-enter
  if (
    (payload.amountNpr !== undefined && payload.amountNpr !== before.amountNpr) ||
    (payload.dateBs !== undefined && payload.dateBs !== before.dateBs) ||
    (payload.paymentMethod !== undefined && payload.paymentMethod !== before.paymentMethod) ||
    (payload.category !== undefined && payload.category !== before.category)
  ) {
    throw new ApiError(
      400,
      "Cannot change amount, date, category, or payment method on a posted expense. Void it and create a new entry."
    );
  }

  const expense = await AccountingExpense.findOneAndUpdate(
    withTenantScope(req, { _id: req.params.id, isDeleted: false }),
    payload,
    { new: true }
  );
  await recordAudit(req, { action: "accounting.expense.update", entity: "AccountingExpense", entityId: String(req.params.id), before, after: expense });
  return sendSuccess(res, "Expense updated", expense);
});

export const deleteExpense = asyncHandler(async (req: Request, res: Response) => {
  const payload = reverseReasonSchema.parse(req.body ?? { reason: "Voided by administrator" });
  const schoolId = tenantObjectId(req);
  const userId = req.user!.userId as unknown as import("mongoose").Types.ObjectId;

  const expense = await AccountingExpense.findOne(withTenantScope(req, { _id: req.params.id, isDeleted: false }));
  if (!expense) throw new ApiError(404, "Expense not found");

  const requiresApproval = await needsApprovalForAmount(
    schoolId,
    expense.amountNpr,
    req.user!.role,
    req.user!.userId
  );
  if (requiresApproval) {
    const approval = await FinancialApproval.create({
      schoolId,
      entityType: "AccountingExpense",
      entityId: expense._id,
      actionType: "VOID",
      amountNpr: expense.amountNpr,
      reason: payload.reason,
      requestedBy: req.user!.userId,
      beforeSnapshot: expense.toObject()
    });
    await recordAudit(req, { action: "accounting.approval.request", entity: "FinancialApproval", entityId: approval._id.toString(), after: approval });
    return sendSuccess(res, "Void request submitted for approval", approval, 202);
  }

  const before = expense.toObject();
  await withFinancialTransaction(async (session) => {
    await voidWithJournalReversal(req, expense, schoolId, userId, "AccountingExpense", payload.reason, expense.dateBs, session);
  });
  await recordAudit(req, { action: "accounting.expense.void", entity: "AccountingExpense", entityId: String(req.params.id), before, after: { isDeleted: true } });
  return sendSuccess(res, "Expense voided (record retained for audit)");
});

export const listPurchases = asyncHandler(async (req: Request, res: Response) => {
  const purchases = await AccountingPurchase.find(withTenantScope(req, { isDeleted: false }))
    .sort({ purchaseDateBs: -1 })
    .lean();
  return sendSuccess(
    res,
    "Purchases fetched",
    await withJournalPostedFlag(tenantObjectId(req), "AccountingPurchase", purchases)
  );
});

export const createPurchase = asyncHandler(async (req: Request, res: Response) => {
  const payload = accountingPurchaseSchema.parse(req.body);
  ensureValidBsDate(payload.purchaseDateBs);
  const schoolId = tenantObjectId(req);
  const { assertFiscalPeriodOpen } = await import("../utils/fiscalYear.js");
  await assertFiscalPeriodOpen(schoolId, payload.purchaseDateBs);
  const totalAmountNpr = payload.quantity * payload.unitPriceNpr;
  const voucherNumber =
    payload.voucherNumber?.trim() ||
    (await nextRegisterVoucher(schoolId, "PUR", payload.purchaseDateBs));
  const purchase = await AccountingPurchase.create({
    ...payload,
    totalAmountNpr,
    voucherNumber,
    schoolId,
    createdBy: req.user!.userId
  });

  if (payload.paymentStatus === "PAID") {
    await recordCashEntry(req, {
      dateBs: payload.purchaseDateBs,
      direction: "PAYMENT",
      category: "Purchase",
      description: `${payload.category} - ${payload.vendor}`,
      amountNpr: totalAmountNpr,
      paymentMethod: payload.paymentMethod,
      referenceType: "AccountingPurchase",
      referenceId: purchase._id.toString(),
      bankAccountId: payload.bankAccountId
    });
  }

  // Asset category at or above the capitalisation threshold → fixed-asset pool + register
  const posting = await resolvePurchasePosting(schoolId, payload.category, totalAmountNpr);
  const journal = await postPurchaseJournal({
    schoolId,
    userId: req.user!.userId as unknown as import("mongoose").Types.ObjectId,
    purchaseId: purchase._id,
    dateBs: payload.purchaseDateBs,
    amountNpr: totalAmountNpr,
    category: payload.category,
    paymentStatus: payload.paymentStatus,
    paymentMethod: payload.paymentMethod,
    vendor: payload.vendor,
    bankAccountId: payload.bankAccountId,
    debitAccountCode: posting.accountCode
  });
  if (posting.assetPool) {
    await registerPurchasedAsset({
      schoolId,
      userId: req.user!.userId as unknown as import("mongoose").Types.ObjectId,
      pool: posting.assetPool,
      purchase,
      journalEntryId: journal._id
    });
  }

  await recordAudit(req, { action: "accounting.purchase.create", entity: "AccountingPurchase", entityId: purchase._id.toString(), after: purchase });
  return sendSuccess(res, "Purchase recorded", purchase, 201);
});

export const updatePurchase = asyncHandler(async (req: Request, res: Response) => {
  // Only the fields sent are changed (schema defaults must not overwrite saved values)
  const payload = keepProvidedFields(accountingPurchaseSchema.partial().parse(req.body), req.body);
  const before = await AccountingPurchase.findOne(
    withTenantScope(req, { _id: req.params.id, isDeleted: false })
  );
  if (!before) throw new ApiError(404, "Purchase not found");
  // Bank account can be chosen until the purchase is paid, then it is fixed
  if (before.paymentStatus === "PAID") delete payload.bankAccountId;

  // Posted purchase amounts/date/vendor/category must not change — journal would desync
  if (
    (payload.quantity !== undefined && payload.quantity !== before.quantity) ||
    (payload.unitPriceNpr !== undefined && payload.unitPriceNpr !== before.unitPriceNpr) ||
    (payload.purchaseDateBs !== undefined && payload.purchaseDateBs !== before.purchaseDateBs) ||
    (payload.category !== undefined && payload.category !== before.category) ||
    (payload.vendor !== undefined && payload.vendor !== before.vendor)
  ) {
    throw new ApiError(
      400,
      "Cannot change quantity, price, date, category, or vendor on a posted purchase. Void it and create a new entry."
    );
  }

  if (before.paymentStatus === "PAID" && payload.paymentStatus && payload.paymentStatus !== "PAID") {
    throw new ApiError(400, "Paid purchases cannot be marked unpaid. Void the purchase if needed.");
  }

  if (
    before.paymentStatus === "PAID" &&
    payload.paymentMethod !== undefined &&
    payload.paymentMethod !== before.paymentMethod
  ) {
    throw new ApiError(400, "Cannot change payment method on a paid purchase.");
  }

  const quantity = payload.quantity ?? before.quantity;
  const unitPriceNpr = payload.unitPriceNpr ?? before.unitPriceNpr;
  const purchase = await AccountingPurchase.findOneAndUpdate(
    withTenantScope(req, { _id: req.params.id, isDeleted: false }),
    { ...payload, totalAmountNpr: quantity * unitPriceNpr },
    { new: true }
  );

  const wasPaid = before.paymentStatus === "PAID";
  const isPaid = (purchase?.paymentStatus ?? before.paymentStatus) === "PAID";
  if (!wasPaid && isPaid && purchase) {
    const schoolId = tenantObjectId(req);
    const userId = req.user!.userId as unknown as import("mongoose").Types.ObjectId;

    await recordCashEntry(req, {
      dateBs: purchase.purchaseDateBs,
      direction: "PAYMENT",
      category: "Purchase",
      description: `${purchase.category} - ${purchase.vendor}`,
      amountNpr: purchase.totalAmountNpr,
      paymentMethod: purchase.paymentMethod,
      referenceType: "AccountingPurchase",
      referenceId: purchase._id.toString(),
      bankAccountId: purchase.bankAccountId?.toString()
    });

    // Settle AP from original pending purchase journal
    await postPurchasePaymentJournal({
      schoolId,
      userId,
      purchaseId: purchase._id,
      dateBs: purchase.purchaseDateBs,
      amountNpr: purchase.totalAmountNpr,
      paymentMethod: purchase.paymentMethod,
      vendor: purchase.vendor,
      bankAccountId: purchase.bankAccountId ?? undefined
    });
  }

  await recordAudit(req, { action: "accounting.purchase.update", entity: "AccountingPurchase", entityId: String(req.params.id), before, after: purchase });
  return sendSuccess(res, "Purchase updated", purchase);
});

export const deletePurchase = asyncHandler(async (req: Request, res: Response) => {
  const payload = reverseReasonSchema.parse(req.body ?? { reason: "Voided by administrator" });
  const schoolId = tenantObjectId(req);
  const userId = req.user!.userId as unknown as import("mongoose").Types.ObjectId;

  const purchase = await AccountingPurchase.findOne(withTenantScope(req, { _id: req.params.id, isDeleted: false }));
  if (!purchase) throw new ApiError(404, "Purchase not found");

  const requiresApproval = await needsApprovalForAmount(
    schoolId,
    purchase.totalAmountNpr,
    req.user!.role,
    req.user!.userId
  );
  if (requiresApproval) {
    const approval = await FinancialApproval.create({
      schoolId,
      entityType: "AccountingPurchase",
      entityId: purchase._id,
      actionType: "VOID",
      amountNpr: purchase.totalAmountNpr,
      reason: payload.reason,
      requestedBy: req.user!.userId,
      beforeSnapshot: purchase.toObject()
    });
    await recordAudit(req, { action: "accounting.approval.request", entity: "FinancialApproval", entityId: approval._id.toString(), after: approval });
    return sendSuccess(res, "Void request submitted for approval", approval, 202);
  }

  const before = purchase.toObject();
  await withFinancialTransaction(async (session) => {
    await voidWithJournalReversal(req, purchase, schoolId, userId, "AccountingPurchase", payload.reason, purchase.purchaseDateBs, session);
  });
  await recordAudit(req, { action: "accounting.purchase.void", entity: "AccountingPurchase", entityId: String(req.params.id), before, after: { isDeleted: true } });
  return sendSuccess(res, "Purchase voided (record retained for audit)");
});

export const listIncome = asyncHandler(async (req: Request, res: Response) => {
  const income = await AccountingIncome.find(withTenantScope(req, { isDeleted: false }))
    .sort({ dateBs: -1 })
    .lean();
  return sendSuccess(
    res,
    "Income records fetched",
    await withJournalPostedFlag(tenantObjectId(req), "AccountingIncome", income)
  );
});

/** Human label for a fee type code on the income overview. */
const FEE_TYPE_INCOME_LABELS: Record<string, string> = {
  ADMISSION: "Admission Fee",
  REGISTRATION: "Registration Fee",
  TUITION: "Tuition Fee",
  MONTHLY: "Monthly Fee",
  EXAM: "Exam Fee",
  PRACTICAL: "Practical Fee",
  LIBRARY: "Library Fee",
  LAB: "Lab Fee",
  TRANSPORT: "Transport Fee",
  HOSTEL: "Hostel Fee",
  FINE: "Fine / Late Fee",
  MISC: "Miscellaneous Fee",
  OTHER: "Other Fee",
  ANNUAL: "Annual Fee"
};

/**
 * Complete income picture for the Income screen.
 *
 * Student fees and the Other Income register are two different books: fees live in
 * FeeCollection (posted from Student Fee Records) and non-fee income in
 * AccountingIncome. Both credit 4xxx income accounts, so a screen that lists only
 * AccountingIncome looks empty even when fees have been collected all year. This
 * endpoint merges the two into one cash-basis view.
 *
 * Excluded on purpose: admission OPEN- plan rows (a charge, not a receipt) and
 * security deposits (a refundable liability — reported separately as a memo).
 */
export const getIncomeOverview = asyncHandler(async (req: Request, res: Response) => {
  const schoolId = tenantObjectId(req);
  const fromDateBs = typeof req.query.fromDateBs === "string" ? req.query.fromDateBs.trim() : "";
  const toDateBs = typeof req.query.toDateBs === "string" ? req.query.toDateBs.trim() : "";

  // BS dates are zero-padded YYYY-MM-DD, so lexical compare is chronological.
  const inRange = (value: unknown): boolean => {
    const dateBs = String(value ?? "");
    if (!dateBs) return false;
    if (fromDateBs && dateBs < fromDateBs) return false;
    if (toDateBs && dateBs > toDateBs) return false;
    return true;
  };

  const [collections, incomes] = await Promise.all([
    FeeCollection.find({ schoolId, isDeleted: false })
      .populate({ path: "studentId", populate: { path: "user", select: "fullName" } })
      .sort({ paidDateBs: -1 })
      .lean(),
    AccountingIncome.find({ schoolId, isDeleted: false }).sort({ dateBs: -1 }).lean()
  ]);

  const feeReceipts = filterOutOpeningTuitionCharges(
    collections as unknown as Array<Record<string, unknown>>
  ).filter((row) => inRange(row.paidDateBs)) as unknown as typeof collections;

  const otherIncomes = incomes.filter((row) => inRange(row.dateBs));

  const byCategory = new Map<string, { label: string; amountNpr: number; kind: "FEE" | "OTHER" }>();
  const addCategory = (label: string, amountNpr: number, kind: "FEE" | "OTHER") => {
    if (amountNpr <= 0) return;
    const key = `${kind}:${label}`;
    const current = byCategory.get(key) ?? { label, amountNpr: 0, kind };
    current.amountNpr += amountNpr;
    byCategory.set(key, current);
  };

  const studentName = (row: { studentId?: unknown }): string => {
    const student = row.studentId as
      | { user?: { fullName?: string }; admissionNumber?: string }
      | string
      | null
      | undefined;
    if (!student || typeof student === "string") return "Student";
    return student.user?.fullName || student.admissionNumber || "Student";
  };

  type OverviewRow = {
    id: string;
    kind: "FEE" | "OTHER";
    dateBs: string;
    receiptNumber: string;
    category: string;
    source: string;
    description: string;
    paymentMethod: string;
    amountNpr: number;
  };

  const rows: OverviewRow[] = [];
  let studentFeeNpr = 0;
  let securityDepositNpr = 0;

  for (const receipt of feeReceipts) {
    const paid = Number(receipt.amountPaidNpr) || 0;
    const deposit = Number((receipt as { securityDepositPaidNpr?: number }).securityDepositPaidNpr) || 0;
    securityDepositNpr += deposit;
    if (paid <= 0) continue;
    studentFeeNpr += paid;

    // Split the cash received across the fee lines it was collected against so the
    // category totals mirror the journal (deposit lines are liability, not income).
    const feeLines = (receipt.feeBreakdown ?? []).filter(
      (line) => String(line.feeType) !== "SECURITY_DEPOSIT"
    );
    const lineTotal = feeLines.reduce((sum, line) => sum + (Number(line.amountNpr) || 0), 0);
    if (lineTotal > 0) {
      for (const line of feeLines) {
        const share = paid * ((Number(line.amountNpr) || 0) / lineTotal);
        const type = String(line.feeType);
        addCategory(FEE_TYPE_INCOME_LABELS[type] ?? type, share, "FEE");
      }
    } else {
      addCategory("Tuition Fee", paid, "FEE");
    }

    rows.push({
      id: String(receipt._id),
      kind: "FEE",
      dateBs: String(receipt.paidDateBs ?? ""),
      receiptNumber: String(receipt.receiptNumber ?? ""),
      category: "Student Fee",
      source: studentName(receipt),
      description:
        feeLines.map((line) => line.title).filter(Boolean).join(", ") || "Fee collection",
      paymentMethod: String(receipt.paymentMethod ?? ""),
      amountNpr: paid
    });
  }

  let otherIncomeNpr = 0;
  for (const income of otherIncomes) {
    const amount = Number(income.amountNpr) || 0;
    otherIncomeNpr += amount;
    addCategory(income.category, amount, "OTHER");
    rows.push({
      id: String(income._id),
      kind: "OTHER",
      dateBs: String(income.dateBs ?? ""),
      receiptNumber: String(income.receiptNumber ?? income.voucherNumber ?? ""),
      category: income.category,
      source: income.source,
      description: income.description ?? "",
      paymentMethod: String(income.paymentMethod ?? ""),
      amountNpr: amount
    });
  }

  rows.sort((a, b) => b.dateBs.localeCompare(a.dateBs) || b.amountNpr - a.amountNpr);

  const byMonth = new Map<string, number>();
  for (const row of rows) {
    if (row.dateBs.length < 7) continue;
    const month = row.dateBs.slice(0, 7);
    byMonth.set(month, (byMonth.get(month) ?? 0) + row.amountNpr);
  }

  return sendSuccess(res, "Income overview fetched", {
    fromDateBs: fromDateBs || null,
    toDateBs: toDateBs || null,
    totals: {
      studentFeeNpr,
      otherIncomeNpr,
      totalIncomeNpr: studentFeeNpr + otherIncomeNpr,
      /** Memo only — refundable, never income. */
      securityDepositCollectedNpr: securityDepositNpr,
      feeReceiptCount: rows.filter((row) => row.kind === "FEE").length,
      otherIncomeCount: otherIncomes.length
    },
    byCategory: [...byCategory.values()].sort((a, b) => b.amountNpr - a.amountNpr),
    byMonth: [...byMonth.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([label, amountNpr]) => ({ label, amountNpr })),
    rowCount: rows.length,
    /** Capped for payload size — totals above always cover every row. */
    rows: rows.slice(0, 500)
  });
});

export const createIncome = asyncHandler(async (req: Request, res: Response) => {
  const payload = accountingIncomeSchema.parse(req.body);
  ensureValidBsDate(payload.dateBs);
  const schoolId = tenantObjectId(req);
  const { assertFiscalPeriodOpen } = await import("../utils/fiscalYear.js");
  await assertFiscalPeriodOpen(schoolId, payload.dateBs);
  const voucherNumber =
    payload.voucherNumber?.trim() ||
    (await nextRegisterVoucher(schoolId, "INC", payload.dateBs));
  const receiptNumber = requireManualReceiptNumber(payload.receiptNumber);
  await assertReceiptNumberAvailable(schoolId, receiptNumber);
  const income = await AccountingIncome.create({
    ...payload,
    voucherNumber,
    receiptNumber,
    schoolId,
    createdBy: req.user!.userId
  });

  await recordCashEntry(req, {
    dateBs: payload.dateBs,
    direction: "RECEIPT",
    category: payload.category,
    description: payload.description || payload.source,
    amountNpr: payload.amountNpr,
    paymentMethod: payload.paymentMethod,
    referenceType: "AccountingIncome",
    referenceId: income._id.toString(),
    bankAccountId: payload.bankAccountId
  });

  await postIncomeJournal({
    schoolId: tenantObjectId(req),
    userId: req.user!.userId as unknown as import("mongoose").Types.ObjectId,
    incomeId: income._id,
    dateBs: payload.dateBs,
    amountNpr: payload.amountNpr,
    category: payload.category,
    paymentMethod: payload.paymentMethod,
    description: payload.description || payload.source,
    bankAccountId: payload.bankAccountId
  });

  await recordAudit(req, { action: "accounting.income.create", entity: "AccountingIncome", entityId: income._id.toString(), after: income });
  return sendSuccess(res, "Income recorded", income, 201);
});

export const updateIncome = asyncHandler(async (req: Request, res: Response) => {
  // Only the fields sent are changed (schema defaults must not overwrite saved values)
  const payload = keepProvidedFields(accountingIncomeSchema.partial().parse(req.body), req.body);
  // Bank account is fixed once posted (journal is tagged with it)
  delete payload.bankAccountId;
  const before = await AccountingIncome.findOne(
    withTenantScope(req, { _id: req.params.id, isDeleted: false })
  );
  if (!before) throw new ApiError(404, "Income record not found");

  if (
    (payload.amountNpr !== undefined && payload.amountNpr !== before.amountNpr) ||
    (payload.dateBs !== undefined && payload.dateBs !== before.dateBs) ||
    (payload.paymentMethod !== undefined && payload.paymentMethod !== before.paymentMethod) ||
    (payload.category !== undefined && payload.category !== before.category)
  ) {
    throw new ApiError(
      400,
      "Cannot change amount, date, category, or payment method on posted income. Void it and create a new entry."
    );
  }

  if (payload.receiptNumber !== undefined) {
    const nextReceiptNumber = requireManualReceiptNumber(payload.receiptNumber);
    if (nextReceiptNumber !== (before.receiptNumber ?? "").trim()) {
      await assertReceiptNumberAvailable(tenantObjectId(req), nextReceiptNumber, {
        excludeIncomeId: before._id.toString()
      });
    }
    payload.receiptNumber = nextReceiptNumber;
  }

  const record = await AccountingIncome.findOneAndUpdate(
    withTenantScope(req, { _id: req.params.id, isDeleted: false }),
    payload,
    { new: true }
  );
  await recordAudit(req, { action: "accounting.income.update", entity: "AccountingIncome", entityId: String(req.params.id), before, after: record });
  return sendSuccess(res, "Income updated", record);
});

export const deleteIncome = asyncHandler(async (req: Request, res: Response) => {
  const payload = reverseReasonSchema.parse(req.body ?? { reason: "Voided by administrator" });
  const schoolId = tenantObjectId(req);
  const userId = req.user!.userId as unknown as import("mongoose").Types.ObjectId;

  const record = await AccountingIncome.findOne(withTenantScope(req, { _id: req.params.id, isDeleted: false }));
  if (!record) throw new ApiError(404, "Income record not found");

  const requiresApproval = await needsApprovalForAmount(
    schoolId,
    record.amountNpr,
    req.user!.role,
    req.user!.userId
  );
  if (requiresApproval) {
    const approval = await FinancialApproval.create({
      schoolId,
      entityType: "AccountingIncome",
      entityId: record._id,
      actionType: "VOID",
      amountNpr: record.amountNpr,
      reason: payload.reason,
      requestedBy: req.user!.userId,
      beforeSnapshot: record.toObject()
    });
    await recordAudit(req, { action: "accounting.approval.request", entity: "FinancialApproval", entityId: approval._id.toString(), after: approval });
    return sendSuccess(res, "Void request submitted for approval", approval, 202);
  }

  const before = record.toObject();
  await withFinancialTransaction(async (session) => {
    await voidWithJournalReversal(req, record, schoolId, userId, "AccountingIncome", payload.reason, record.dateBs, session);
  });
  await recordAudit(req, { action: "accounting.income.void", entity: "AccountingIncome", entityId: String(req.params.id), before, after: { isDeleted: true } });
  return sendSuccess(res, "Income voided (record retained for audit)");
});

export const listSalaries = asyncHandler(async (req: Request, res: Response) => {
  /**
   * Avoid nested .populate() select quirks (mixed include/exclude projections throw
   * MongoServerError and surface as HTTP 500). Resolve employee names with plain
   * ObjectId lookups instead.
   */
  const salaries = await SalaryPayment.find(withTenantScope(req, { isDeleted: false }))
    .sort({ monthBs: -1, createdAt: -1 })
    .lean();

  const teacherIds = [
    ...new Set(
      salaries
        .map((s) => (s.teacherId ? String(s.teacherId) : ""))
        .filter(Boolean)
    )
  ];
  const staffIds = [
    ...new Set(
      salaries
        .map((s) => (s.staffId ? String(s.staffId) : ""))
        .filter(Boolean)
    )
  ];

  const [teachers, staffRows] = await Promise.all([
    teacherIds.length
      ? Teacher.find({ _id: { $in: teacherIds } })
          .select("teacherCode user basicSalaryNpr")
          .populate({ path: "user", select: "fullName email designation" })
          .lean()
      : Promise.resolve([]),
    staffIds.length
      ? CollegeStaff.find({ _id: { $in: staffIds } })
          .select("fullName staffId department designation basicSalaryNpr")
          .lean()
      : Promise.resolve([])
  ]);

  const teacherById = new Map(
    teachers.map((t) => {
      const user = t.user as
        | { _id?: unknown; fullName?: string; email?: string; designation?: string }
        | null
        | undefined;
      return [
        String(t._id),
        {
          _id: String(t._id),
          teacherCode: t.teacherCode,
          user: user
            ? {
                _id: user._id ? String(user._id) : undefined,
                fullName: user.fullName,
                email: user.email,
                designation: user.designation
              }
            : undefined
        }
      ] as const;
    })
  );
  const staffById = new Map(
    staffRows.map((s) => [
      String(s._id),
      {
        _id: String(s._id),
        fullName: s.fullName ?? "",
        staffId: s.staffId,
        department: s.department,
        designation: s.designation
      }
    ])
  );

  const normalized = salaries.map((salary) => {
    const teacherId = salary.teacherId ? String(salary.teacherId) : undefined;
    const staffId = salary.staffId ? String(salary.staffId) : undefined;
    const teacher = teacherId ? teacherById.get(teacherId) : undefined;
    const collegeStaff = staffId ? staffById.get(staffId) : undefined;

    const employeeName =
      salary.staffName ||
      collegeStaff?.fullName ||
      teacher?.user?.fullName ||
      "—";
    const department = collegeStaff?.department || "";
    const designation =
      collegeStaff?.designation || teacher?.user?.designation || "";

    return {
      ...salary,
      _id: String(salary._id),
      schoolId: salary.schoolId ? String(salary.schoolId) : "",
      teacherId,
      staffId,
      teacher,
      collegeStaff,
      employeeName,
      department,
      designation,
      createdBy: salary.createdBy ? String(salary.createdBy) : "",
      paymentMethod: salary.paymentMethod || "BANK_TRANSFER",
      status: salary.status || "DRAFT",
      attachments: Array.isArray(salary.attachments) ? salary.attachments : []
    };
  });

  return sendSuccess(res, "Salary payments fetched", normalized);
});

/** Calendar days (29–32) of a BS "YYYY-MM" month; undefined when unparseable. */
const calendarDaysOfMonthBs = (monthBs?: string): number | undefined => {
  const [year, month] = String(monthBs || "").split("-").map(Number);
  if (!year || !month) return undefined;
  try {
    return getDaysInBsMonth(year, month);
  } catch {
    return undefined;
  }
};

const resolvePayrollAmounts = (payload: {
  basicSalaryNpr: number;
  presentDays?: number;
  absentDays?: number;
  leaveDays?: number;
  extraDuty?: number;
  extraAmountNpr?: number;
  absentDeductionNpr?: number;
  salaryAmountNpr?: number;
  taxNpr?: number;
  allowancesNpr?: number;
  bonusNpr?: number;
  advanceSalaryNpr?: number;
  loanDeductionNpr?: number;
  otherDeductionsNpr?: number;
  workingDaysInMonth?: number;
  monthBs?: string;
  paymentType?: string;
  periodRateNpr?: number;
  periodsAttended?: number;
  tenderAmountNpr?: number;
  syllabusCompletedPercent?: number;
  syllabusAlreadyPaidPercent?: number;
  tenderAlreadyPaidNpr?: number;
  tenderThisMonthNpr?: number;
}) => {
  const useSheet =
    payload.presentDays !== undefined ||
    payload.absentDays !== undefined ||
    payload.extraDuty !== undefined ||
    payload.extraAmountNpr !== undefined ||
    payload.salaryAmountNpr !== undefined ||
    payload.periodsAttended !== undefined ||
    payload.paymentType === "PERIOD" ||
    payload.paymentType === "TENDER";

  if (useSheet) {
    const paymentType = normalizeTeacherPaymentType(payload.paymentType);
    const tenderThisMonthNpr =
      paymentType === "TENDER"
        ? calculateTenderProgress({
            tenderAmountNpr: Number(
              payload.tenderAmountNpr ?? payload.basicSalaryNpr ?? 0
            ),
            syllabusCompletedPercent: Number(payload.syllabusCompletedPercent ?? 0),
            syllabusAlreadyPaidPercent: Number(
              payload.syllabusAlreadyPaidPercent ??
                (Number(payload.tenderAmountNpr ?? payload.basicSalaryNpr ?? 0) > 0
                  ? (Number(payload.tenderAlreadyPaidNpr ?? 0) /
                      Number(payload.tenderAmountNpr ?? payload.basicSalaryNpr ?? 1)) *
                    100
                  : 0)
            )
          }).tenderThisMonthNpr
        : Number(payload.tenderThisMonthNpr ?? 0);
    const calc = calculateSalarySheetLine({
      paymentType,
      monthlySalaryNpr: payload.basicSalaryNpr,
      presentDays: payload.presentDays ?? 0,
      absentDays: payload.absentDays ?? 0,
      leaveDays: payload.leaveDays ?? 0,
      extraDuty: payload.extraDuty ?? 0,
      workingDaysInMonth: payload.workingDaysInMonth ?? 30,
      calendarDaysInMonth: calendarDaysOfMonthBs(payload.monthBs),
      extraAmountOverrideNpr:
        payload.extraAmountNpr !== undefined &&
        (payload.extraDuty === undefined || payload.extraDuty === 0)
          ? payload.extraAmountNpr
          : undefined,
      periodRateNpr: payload.periodRateNpr ?? payload.basicSalaryNpr,
      periodsAttended: payload.periodsAttended,
      tenderThisMonthNpr
    });
    return {
      absentDeductionNpr: calc.absentDeductionNpr,
      extraAmountNpr: calc.extraAmountNpr,
      salaryAmountNpr: calc.salaryAmountNpr,
      taxNpr: calc.tax1PercentNpr,
      netSalaryNpr: calc.netSalaryNpr
    };
  }

  return {
    absentDeductionNpr: payload.absentDeductionNpr ?? 0,
    extraAmountNpr: payload.extraAmountNpr ?? 0,
    salaryAmountNpr: payload.salaryAmountNpr ?? 0,
    taxNpr: payload.taxNpr ?? 0,
    netSalaryNpr: calculateNetSalary(
      payload as Parameters<typeof calculateNetSalary>[0]
    )
  };
};

/** Sheet number from a query/body value (1 when absent). */
const sheetNoOf = (value: unknown): number => Math.max(1, Math.floor(Number(value) || 1));

/** Mongo filter for one sheet — legacy rows without sheetNo belong to sheet 1. */
const sheetScope = (sheetNo: number) => ({
  sheetNo: sheetNo === 1 ? { $in: [1, null] } : sheetNo
});

const loadSalarySheetApproval = async (
  schoolId: ReturnType<typeof tenantObjectId>,
  monthBs: string,
  sheetNo = 1
) => {
  const rows = await SalaryPayment.find({
    schoolId,
    monthBs,
    isDeleted: false,
    ...sheetScope(sheetNo)
  })
    .select(
      "status submittedAt collegeAdminApprovedBy superAdminApprovedBy collegeAdminApprovedAt superAdminApprovedAt"
    )
    .lean();

  if (!rows.length) {
    return {
      submitted: false,
      collegeAdminApproved: false,
      superAdminApproved: false,
      fullyApproved: false
    };
  }

  const submitted = rows.every(
    (r) =>
      r.status === "PENDING_APPROVAL" ||
      r.status === "APPROVED" ||
      r.status === "PAID" ||
      Boolean(r.submittedAt)
  );
  const collegeAdminApproved = rows.every((r) => Boolean(r.collegeAdminApprovedBy));
  const superAdminApproved = rows.every((r) => Boolean(r.superAdminApprovedBy));
  // Single-step approval — an admin approval (or Approved/Paid status) is final.
  const fullyApproved =
    rows.every((r) => r.status === "APPROVED" || r.status === "PAID") || collegeAdminApproved;

  const adminId = rows.find((r) => r.collegeAdminApprovedBy)?.collegeAdminApprovedBy;
  const superId = rows.find((r) => r.superAdminApprovedBy)?.superAdminApprovedBy;
  const users = await User.find({
    _id: { $in: [adminId, superId].filter(Boolean) }
  })
    .select("fullName")
    .lean();
  const nameById = new Map(users.map((u) => [String(u._id), u.fullName?.trim() || ""]));

  return {
    submitted,
    collegeAdminApproved,
    superAdminApproved,
    fullyApproved,
    collegeAdminApprovedByName: adminId
      ? nameById.get(String(adminId)) || undefined
      : undefined,
    superAdminApprovedByName: superId
      ? nameById.get(String(superId)) || undefined
      : undefined
  };
};

const clearSalarySheetApprovals = (row: InstanceType<typeof SalaryPayment>) => {
  row.collegeAdminApprovedAt = undefined;
  row.collegeAdminApprovedBy = undefined;
  row.superAdminApprovedAt = undefined;
  row.superAdminApprovedBy = undefined;
  row.rejectedAt = undefined;
  row.rejectedBy = undefined;
};

/**
 * Legacy payroll rows can hold malformed ObjectId values (e.g. "" in submittedBy).
 * Mongoose records those as init cast errors and every later save() fails with
 * "Cast to ObjectId failed" (surfaced as "Invalid identifier"). Clear optional
 * refs and point a broken required ref (createdBy) at the current user.
 */
const repairInvalidSalaryRefs = (
  row: InstanceType<typeof SalaryPayment>,
  fallbackUserId: string
) => {
  type InternalState = { $__: { validationError?: { errors?: Record<string, unknown> } } };
  const errors = (row as unknown as InternalState).$__.validationError?.errors;
  for (const path of Object.keys(errors ?? {})) {
    const type = row.schema.path(path) as { instance?: string; isRequired?: boolean } | undefined;
    if (type?.instance !== "ObjectId") continue;
    if (type.isRequired) {
      row.set(path, fallbackUserId);
    } else {
      row.set(path, undefined);
      row.markModified(path);
    }
  }
};

const SALARY_OBJECT_ID_PATHS = (() => {
  const paths: string[] = [];
  SalaryPayment.schema.eachPath((path, type) => {
    if (path !== "_id" && (type as { instance?: string }).instance === "ObjectId") paths.push(path);
  });
  return paths;
})();

const toObjectIdOrNull = (value: unknown): Types.ObjectId | null => {
  if (value instanceof Types.ObjectId) return value;
  if (typeof value === "string" && /^[a-f\d]{24}$/i.test(value)) return new Types.ObjectId(value);
  return null;
};

/** Malformed stored ids (cast / BSON failures) — the "Invalid identifier" family. */
const isIdCastError = (error: unknown): boolean =>
  error instanceof MongooseError.CastError ||
  (error instanceof MongooseError.ValidationError &&
    Object.values(error.errors).some((e) => e instanceof MongooseError.CastError)) ||
  (error instanceof Error && (/ObjectId/i.test(error.message) || /BSON/i.test(error.name)));

const isDuplicateKeyError = (error: unknown): boolean =>
  typeof error === "object" && error !== null && (error as { code?: number }).code === 11000;

/**
 * Save a payroll row even when the stored document carries malformed ids.
 * Falls back to a direct collection update that writes the current values of the
 * row, unsets broken optional refs and repoints a broken createdBy at the actor.
 */
const forceSaveSalaryRow = async (
  row: InstanceType<typeof SalaryPayment>,
  fallbackUserId: string
): Promise<void> => {
  repairInvalidSalaryRefs(row, fallbackUserId);
  try {
    await row.save();
    return;
  } catch (error) {
    if (!isIdCastError(error)) throw error;
  }

  const raw = ((await SalaryPayment.collection.findOne({ _id: row._id })) ?? {}) as Record<
    string,
    unknown
  >;
  const plain = row.toObject({ depopulate: true }) as Record<string, unknown>;
  const $set: Record<string, unknown> = {};
  const $unset: Record<string, ""> = {};
  for (const [key, value] of Object.entries(plain)) {
    if (key === "_id" || key === "__v" || value === undefined) continue;
    if (SALARY_OBJECT_ID_PATHS.includes(key)) {
      const id = toObjectIdOrNull(value);
      if (id) $set[key] = id;
      else $unset[key] = "";
    } else {
      $set[key] = value;
    }
  }
  for (const path of SALARY_OBJECT_ID_PATHS) {
    const stored = raw[path];
    if (stored != null && !toObjectIdOrNull(stored) && !(path in $set)) $unset[path] = "";
  }
  if (!$set.createdBy) {
    const actor = toObjectIdOrNull(fallbackUserId);
    if (actor) {
      $set.createdBy = actor;
      delete $unset.createdBy;
    }
  }
  $set.updatedAt = new Date();
  await SalaryPayment.collection.updateOne(
    { _id: row._id },
    Object.keys($unset).length ? { $set, $unset } : { $set }
  );
};

/**
 * Create a payroll row. A soft-deleted row for the same employee + month still
 * holds the unique (school, employee, month) slot, so revive it instead of failing.
 */
const createSalaryRowSafely = async (
  fields: Record<string, unknown>,
  fallbackUserId: string
): Promise<InstanceType<typeof SalaryPayment>> => {
  try {
    return await SalaryPayment.create(fields);
  } catch (error) {
    if (!isDuplicateKeyError(error) && !isIdCastError(error)) throw error;
  }
  const slot: Record<string, unknown> = { schoolId: fields.schoolId, monthBs: fields.monthBs };
  if (fields.teacherId) slot.teacherId = fields.teacherId;
  else if (fields.staffId) slot.staffId = fields.staffId;
  else throw new ApiError(400, "Salary row has no employee");

  const previous = await SalaryPayment.findOne(slot);
  if (!previous) throw new ApiError(400, "Could not create salary row");
  if (!previous.isDeleted && previous.status === "PAID") {
    throw new ApiError(400, "Salary for this employee is already paid for this month");
  }
  previous.set({
    ...fields,
    isDeleted: false,
    deletedAt: undefined,
    deletedBy: undefined,
    voidReason: undefined
  });
  await forceSaveSalaryRow(previous, fallbackUserId);
  return previous;
};

export const getSalarySheet = asyncHandler(async (req: Request, res: Response) => {
  const monthBs = String(req.query.monthBs || "").trim();
  if (!/^\d{4}-\d{2}$/.test(monthBs)) {
    throw new ApiError(400, "monthBs is required (YYYY-MM BS)");
  }
  const schoolId = tenantObjectId(req);
  const sheetNo = sheetNoOf(req.query.sheetNo);
  const sheet = await buildSalarySheet({
    schoolId,
    monthBs,
    sheetNo,
    department: typeof req.query.department === "string" ? req.query.department : "",
    employeeType:
      req.query.employeeType === "TEACHER" || req.query.employeeType === "STAFF"
        ? req.query.employeeType
        : "",
    employeeId: typeof req.query.employeeId === "string" ? req.query.employeeId : "",
    search: typeof req.query.q === "string" ? req.query.q : ""
  });
  const approval = await loadSalarySheetApproval(schoolId, monthBs, sheetNo);
  return sendSuccess(res, "Salary sheet generated", { ...sheet, approval });
});

export const saveSalarySheet = asyncHandler(async (req: Request, res: Response) => {
  const payload = salarySheetSaveSchema.parse(req.body);
  const schoolId = tenantObjectId(req);
  const sheetNo = sheetNoOf(payload.sheetNo);
  const sheetLabel = payload.sheetLabel;
  const userId = req.user!.userId;
  const roles = await actorAccountingRoles(req);
  const admin = isSalarySheetAdmin(roles);

  // Lock / paid checks are per sheet — Sheet 2 can be prepared while Sheet 1 is approved.
  const existingMonth = await SalaryPayment.find({
    schoolId,
    monthBs: payload.monthBs,
    isDeleted: false,
    ...sheetScope(sheetNo)
  })
    .select("status submittedAt collegeAdminApprovedBy superAdminApprovedBy")
    .lean();

  const monthLockedForAccountant = existingMonth.some(
    (r) =>
      r.status === "PENDING_APPROVAL" ||
      r.status === "APPROVED" ||
      r.status === "PAID"
  );
  if (!admin && monthLockedForAccountant) {
    throw new ApiError(403, "This salary sheet is locked until it is rejected or paid");
  }

  if (!admin && (payload.status === "PAID" || payload.status === "APPROVED")) {
    throw new ApiError(403, "Only the Administrator can approve or mark paid");
  }

  if (payload.status === "PAID") {
    const approval = await loadSalarySheetApproval(schoolId, payload.monthBs, sheetNo);
    const hasRows = existingMonth.length > 0 || payload.rows.length > 0;
    if (hasRows && !approval.fullyApproved && existingMonth.some((r) => r.status !== "PAID")) {
      throw new ApiError(400, "Salary sheet must be approved before it can be marked paid");
    }
  }

  // Admins may save fully manual money columns
  const canManualValues = admin;
  const saveStatus = !admin
    ? payload.status === "PENDING_APPROVAL"
      ? "PENDING_APPROVAL"
      : "DRAFT"
    : payload.status;
  // Paid without a date would never reach the ledger (Total Expenses) — use today
  if (saveStatus === "PAID" && !payload.paidDateBs) {
    payload.paidDateBs = getTodayBs();
  }

  // Derive working days from the academic calendar (month length minus
  // Saturdays / holidays) so saved amounts match what the sheet displayed.
  const { resolveMonthHolidayDates } = await import(
    "../utils/academicCalendarService.js"
  );
  const { workingDays: workingDaysInMonth, calendarDays } = await resolveMonthHolidayDates(
    schoolId,
    payload.monthBs
  );
  const schoolRow = await School.findById(schoolId).select("academicYearBs").lean();
  const schoolAcademicYearBs = String(schoolRow?.academicYearBs || "").trim();

  if (saveStatus === "PAID" && payload.paidDateBs) {
    const { assertFiscalPeriodOpen } = await import("../utils/fiscalYear.js");
    await assertFiscalPeriodOpen(schoolId, payload.paidDateBs);
  }

  // Already-paid tender % always comes from earlier saved months on the server,
  // never from the browser, so a stale page cannot pay the same syllabus % twice.
  const tenderAlreadyPaid = await loadTenderAlreadyPaid(
    schoolId,
    payload.monthBs,
    payload.rows
      .filter((r) => r.employeeType === "TEACHER" && r.teacherId)
      .map((r) => r.teacherId!),
    schoolAcademicYearBs
  );

  const savedIds: string[] = [];
  const failedRows: Array<{ employeeName: string; message: string }> = [];

  const saveRow = async (row: (typeof payload.rows)[number]) => {
    let existing = null as InstanceType<typeof SalaryPayment> | null;
    if (row.salaryPaymentId) {
      existing = await SalaryPayment.findOne({
        _id: row.salaryPaymentId,
        schoolId,
        isDeleted: false
      });
    }
    if (!existing) {
      const filter: Record<string, unknown> = {
        schoolId,
        monthBs: payload.monthBs,
        isDeleted: false
      };
      if (row.employeeType === "TEACHER" && row.teacherId) filter.teacherId = row.teacherId;
      if (row.employeeType === "STAFF" && row.staffId) filter.staffId = row.staffId;
      existing = await SalaryPayment.findOne(filter);
    }
    // One employee, one sheet per month: never pull a row over from another sheet.
    if (existing && sheetNoOf(existing.sheetNo) !== sheetNo) {
      throw new ApiError(
        409,
        `${row.employeeName || "This employee"} is already on Sheet ${sheetNoOf(existing.sheetNo)} of this month`
      );
    }

    let paymentType = normalizeTeacherPaymentType(row.paymentType);
    let monthlySalaryNpr = Number(row.monthlySalaryNpr) || 0;
    let periodRateNpr = Number(row.periodRateNpr ?? 0);
    let tenderAmountNpr = Number(
      row.tenderAmountNpr ?? (paymentType === "TENDER" ? row.monthlySalaryNpr : 0)
    );
    let preserveAdminAmounts = false;

    if (!admin) {
      if (existing?.valuesManualOverride) {
        paymentType = normalizeTeacherPaymentType(existing.paymentType);
        monthlySalaryNpr = Number(existing.basicSalaryNpr) || 0;
        periodRateNpr = Number(existing.periodRateNpr) || 0;
        tenderAmountNpr = Number(existing.tenderAmountNpr) || 0;
        preserveAdminAmounts = true;
      } else {
        const official = await officialPayrollRate(schoolId, row);
        paymentType = official.paymentType;
        monthlySalaryNpr = official.monthlySalaryNpr;
        periodRateNpr = official.periodRateNpr;
        tenderAmountNpr = official.tenderAmountNpr;
      }
    }

    const tenderContract = tenderAmountNpr || monthlySalaryNpr;
    const tenderProgress =
      paymentType === "TENDER"
        ? calculateTenderProgress({
            tenderAmountNpr: tenderContract,
            syllabusCompletedPercent: Number(row.syllabusCompletedPercent ?? 0),
            syllabusAlreadyPaidPercent:
              tenderAlreadyPaid.get(String(row.teacherId ?? ""))?.percent ?? 0
          })
        : null;
    const tenderThisMonthNpr =
      paymentType === "TENDER"
        ? tenderProgress!.tenderThisMonthNpr
        : Number(row.tenderThisMonthNpr ?? 0);
    const calc = calculateSalarySheetLine({
      paymentType,
      monthlySalaryNpr,
      presentDays: row.presentDays,
      absentDays: row.absentDays,
      leaveDays: row.leaveDays,
      extraDuty: row.extraDuty,
      workingDaysInMonth,
      calendarDaysInMonth: calendarDays,
      extraAmountOverrideNpr:
        admin && row.extraAmountNpr !== undefined && row.extraDuty === 0
          ? row.extraAmountNpr
          : undefined,
      periodRateNpr: periodRateNpr || monthlySalaryNpr,
      periodsAttended: row.periodsAttended,
      tenderThisMonthNpr
    });

    // Only Super Admin / College Admin may persist (or keep) manual money overrides
    const useManualValues = admin
      ? Boolean(row.valuesManualOverride)
      : preserveAdminAmounts;

    const money = useManualValues
      ? {
          absentDeductionNpr: Math.max(
            0,
            Number(
              (admin ? row.absentDeductionNpr : existing?.absentDeductionNpr) ?? 0
            )
          ),
          extraAmountNpr: Math.max(
            0,
            Number((admin ? row.extraAmountNpr : existing?.extraAmountNpr) ?? 0)
          ),
          salaryAmountNpr: Math.max(
            0,
            Number((admin ? row.salaryAmountNpr : existing?.salaryAmountNpr) ?? 0)
          ),
          taxNpr: Math.max(
            0,
            Number((admin ? row.tax1PercentNpr : existing?.taxNpr) ?? calc.tax1PercentNpr)
          ),
          netSalaryNpr: Math.max(
            0,
            Number(
              (admin ? row.netSalaryNpr : existing?.netSalaryNpr) ?? calc.netSalaryNpr
            )
          )
        }
      : {
          absentDeductionNpr: calc.absentDeductionNpr,
          extraAmountNpr: calc.extraAmountNpr,
          salaryAmountNpr: calc.salaryAmountNpr,
          taxNpr: calc.tax1PercentNpr,
          netSalaryNpr: calc.netSalaryNpr
        };

    const docFields = {
      sheetNo,
      ...(sheetLabel !== undefined ? { sheetLabel } : {}),
      employeeType: row.employeeType,
      teacherId: row.employeeType === "TEACHER" ? row.teacherId : undefined,
      staffId: row.employeeType === "STAFF" ? row.staffId : undefined,
      staffName: row.employeeName ?? "",
      monthBs: payload.monthBs,
      basicSalaryNpr: monthlySalaryNpr,
      allowancesNpr: 0,
      bonusNpr: 0,
      advanceSalaryNpr: 0,
      loanDeductionNpr: 0,
      otherDeductionsNpr: 0,
      presentDays: row.presentDays,
      absentDays: row.absentDays,
      leaveDays: row.leaveDays ?? 0,
      extraDuty: row.extraDuty,
      paymentType,
      periodRateNpr:
        paymentType === "PERIOD" ? periodRateNpr || monthlySalaryNpr : periodRateNpr,
      periodsAttended: Number(row.periodsAttended ?? 0),
      tenderAmountNpr: paymentType === "TENDER" ? tenderAmountNpr || monthlySalaryNpr : tenderAmountNpr,
      syllabusCompletedPercent: Number(
        tenderProgress?.syllabusCompletedPercent ?? row.syllabusCompletedPercent ?? 0
      ),
      syllabusAlreadyPaidPercent: Number(
        tenderProgress?.syllabusAlreadyPaidPercent ?? row.syllabusAlreadyPaidPercent ?? 0
      ),
      syllabusThisMonthPercent: Number(
        tenderProgress?.syllabusThisMonthPercent ?? row.syllabusThisMonthPercent ?? 0
      ),
      syllabusRemainingPercent: Number(
        tenderProgress?.syllabusRemainingPercent ?? row.syllabusRemainingPercent ?? 100
      ),
      tenderAlreadyPaidNpr: Number(
        tenderProgress?.tenderAlreadyPaidNpr ?? row.tenderAlreadyPaidNpr ?? 0
      ),
      tenderThisMonthNpr,
      payBreakdown: row.payBreakdown ?? "",
      academicYearBs: schoolAcademicYearBs,
      absentDeductionNpr: money.absentDeductionNpr,
      extraAmountNpr: money.extraAmountNpr,
      salaryAmountNpr: money.salaryAmountNpr,
      taxNpr: money.taxNpr,
      netSalaryNpr: money.netSalaryNpr,
      attendanceManualOverride: Boolean(row.attendanceManualOverride),
      valuesManualOverride: useManualValues,
      attendanceIncomplete: false,
      notes: row.remarks ?? "",
      status: saveStatus,
      paidDateBs: payload.paidDateBs || undefined,
      paymentMethod: payload.paymentMethod,
      // Admin adding an employee to an approved sheet: the row is approved by that admin.
      ...(saveStatus === "APPROVED"
        ? {
            collegeAdminApprovedBy: existing?.collegeAdminApprovedBy ?? userId,
            collegeAdminApprovedAt: existing?.collegeAdminApprovedAt ?? new Date()
          }
        : {})
    };

    if (existing) {
      if (existing.status === "PAID" && saveStatus !== "PAID") {
        return;
      }
      const wasPaid = existing.status === "PAID";
      if (saveStatus === "DRAFT" || saveStatus === "PENDING_APPROVAL") {
        clearSalarySheetApprovals(existing);
      }
      if (saveStatus === "PENDING_APPROVAL") {
        existing.submittedAt = new Date();
        existing.submittedBy = userId as unknown as typeof existing.submittedBy;
      }
      Object.assign(existing, docFields);
      await forceSaveSalaryRow(existing, userId);
      savedIds.push(String(existing._id));

      if (!wasPaid && saveStatus === "PAID" && payload.paidDateBs) {
        await recordCashEntry(req, {
          dateBs: payload.paidDateBs,
          direction: "PAYMENT",
          category: "Salary",
          description: `Salary payment ${payload.monthBs} — ${row.employeeName || ""}`,
          amountNpr: money.netSalaryNpr,
          paymentMethod: payload.paymentMethod,
          referenceType: "SalaryPayment",
          referenceId: existing._id.toString()
        });
        await postSalaryJournal({
          schoolId,
          userId: userId as unknown as import("mongoose").Types.ObjectId,
          salaryId: existing._id,
          dateBs: payload.paidDateBs,
          amountNpr: money.netSalaryNpr,
          taxNpr: money.taxNpr,
          paymentMethod: payload.paymentMethod,
          monthBs: payload.monthBs
        });
      }
    } else {
      const created = await createSalaryRowSafely(
        {
          ...docFields,
          schoolId,
          createdBy: userId,
          ...(saveStatus === "PENDING_APPROVAL"
            ? { submittedAt: new Date(), submittedBy: userId }
            : {})
        },
        userId
      );
      savedIds.push(String(created._id));

      if (saveStatus === "PAID" && payload.paidDateBs) {
        await recordCashEntry(req, {
          dateBs: payload.paidDateBs,
          direction: "PAYMENT",
          category: "Salary",
          description: `Salary payment ${payload.monthBs} — ${row.employeeName || ""}`,
          amountNpr: money.netSalaryNpr,
          paymentMethod: payload.paymentMethod,
          referenceType: "SalaryPayment",
          referenceId: created._id.toString()
        });
        await postSalaryJournal({
          schoolId,
          userId: userId as unknown as import("mongoose").Types.ObjectId,
          salaryId: created._id,
          dateBs: payload.paidDateBs,
          amountNpr: money.netSalaryNpr,
          taxNpr: money.taxNpr,
          paymentMethod: payload.paymentMethod,
          monthBs: payload.monthBs
        });
      }
    }
  };

  // One broken employee row must not block the rest of the sheet.
  for (const row of payload.rows) {
    try {
      await saveRow(row);
    } catch (error) {
      console.error("Salary row save failed:", row.employeeName, error);
      if (payload.rows.length === 1) throw error;
      failedRows.push({
        employeeName: row.employeeName || "Employee",
        message: error instanceof ApiError ? error.message : "Could not save this row"
      });
    }
  }
  if (savedIds.length === 0 && failedRows.length > 0) {
    throw new ApiError(
      400,
      `Salary sheet could not be saved: ${failedRows.map((f) => f.employeeName).join(", ")}`
    );
  }

  // Signatures belong to the month: store them on every row so the admin (or anyone
  // reopening the sheet) sees exactly what the accountant entered.
  if (payload.signatories !== undefined) {
    await SalaryPayment.updateMany(
      { schoolId, monthBs: payload.monthBs, isDeleted: false, ...sheetScope(sheetNo) },
      { $set: { sheetSignatories: payload.signatories } }
    );
  }

  // The sheet name applies to every row on the sheet.
  if (sheetLabel !== undefined) {
    await SalaryPayment.updateMany(
      { schoolId, monthBs: payload.monthBs, isDeleted: false, ...sheetScope(sheetNo) },
      { $set: { sheetLabel } }
    );
  }

  await recordAudit(req, {
    action: "accounting.salary.sheet.save",
    entity: "SalaryPayment",
    entityId: payload.monthBs,
    after: { monthBs: payload.monthBs, count: savedIds.length, status: saveStatus }
  });

  const sheet = await buildSalarySheet({ schoolId, monthBs: payload.monthBs, sheetNo });
  const approval = await loadSalarySheetApproval(schoolId, payload.monthBs, sheetNo);
  const savedMessage = failedRows.length
    ? `Salary sheet saved (${savedIds.length} employee(s); ${failedRows.length} could not be saved)`
    : `Salary sheet saved (${savedIds.length} employee(s))`;
  return sendSuccess(res, savedMessage, {
    ...sheet,
    approval,
    savedIds,
    failedRows,
    totalNetInWords: formatNrsAmountInWords(sheet.totals.totalNetSalaryNpr)
  });
});

const monthBsParam = (value: string): string => {
  const monthBs = String(value || "").trim();
  if (!/^\d{4}-\d{2}$/.test(monthBs)) {
    throw new ApiError(400, "monthBs must be YYYY-MM (BS)");
  }
  return monthBs;
};

export const submitSalarySheet = asyncHandler(async (req: Request, res: Response) => {
  const monthBs = monthBsParam(String(req.params.monthBs || ""));
  const sheetNo = sheetNoOf(req.query.sheetNo);
  const schoolId = tenantObjectId(req);
  const userId = req.user!.userId;
  const rows = await SalaryPayment.find({
    schoolId,
    monthBs,
    isDeleted: false,
    ...sheetScope(sheetNo)
  });
  if (!rows.length) {
    throw new ApiError(400, "Save the salary sheet first");
  }
  if (rows.some((r) => r.status === "PAID")) {
    throw new ApiError(400, "Paid salary sheet cannot be submitted");
  }

  for (const row of rows) {
    clearSalarySheetApprovals(row);
    row.status = "PENDING_APPROVAL";
    row.submittedAt = new Date();
    row.submittedBy = userId as unknown as typeof row.submittedBy;
    await forceSaveSalaryRow(row, userId);
  }

  await recordAudit(req, {
    action: "accounting.salary.sheet.submit",
    entity: "SalaryPayment",
    entityId: monthBs,
    after: { monthBs, count: rows.length }
  });

  const sheet = await buildSalarySheet({ schoolId, monthBs, sheetNo });
  const approval = await loadSalarySheetApproval(schoolId, monthBs, sheetNo);
  return sendSuccess(res, "Salary sheet submitted", { ...sheet, approval });
});

export const approveSalarySheet = asyncHandler(async (req: Request, res: Response) => {
  await assertCanEditOrDeleteFeePayment(req);
  const monthBs = monthBsParam(String(req.params.monthBs || ""));
  const sheetNo = sheetNoOf(req.query.sheetNo);
  const schoolId = tenantObjectId(req);
  const userId = req.user!.userId;
  const roles = await actorAccountingRoles(req);
  // Single-step approval: the college admin approves. No second (Super Admin) sign-off.
  if (!isSalarySheetAdmin(roles)) {
    throw new ApiError(403, "Only the Administrator can approve the salary sheet");
  }

  const rows = await SalaryPayment.find({
    schoolId,
    monthBs,
    isDeleted: false,
    ...sheetScope(sheetNo)
  });
  if (!rows.length) {
    throw new ApiError(404, "Salary sheet not found");
  }
  if (rows.some((r) => r.status === "PAID")) {
    throw new ApiError(400, "Paid salary sheet is already final");
  }
  if (rows.some((r) => r.status !== "PENDING_APPROVAL" && r.status !== "APPROVED")) {
    throw new ApiError(400, "Salary sheet must be submitted before approval");
  }

  const now = new Date();
  for (const row of rows) {
    row.collegeAdminApprovedAt = now;
    row.collegeAdminApprovedBy = userId as unknown as typeof row.collegeAdminApprovedBy;
    row.status = "APPROVED";
    await forceSaveSalaryRow(row, userId);
  }

  await recordAudit(req, {
    action: "accounting.salary.sheet.approve",
    entity: "SalaryPayment",
    entityId: monthBs,
    after: { monthBs }
  });

  const sheet = await buildSalarySheet({ schoolId, monthBs, sheetNo });
  const approval = await loadSalarySheetApproval(schoolId, monthBs, sheetNo);
  return sendSuccess(res, "Salary sheet approved", { ...sheet, approval });
});

export const rejectSalarySheet = asyncHandler(async (req: Request, res: Response) => {
  await assertCanEditOrDeleteFeePayment(req);
  const monthBs = monthBsParam(String(req.params.monthBs || ""));
  const sheetNo = sheetNoOf(req.query.sheetNo);
  const schoolId = tenantObjectId(req);
  const userId = req.user!.userId;

  const rows = await SalaryPayment.find({
    schoolId,
    monthBs,
    isDeleted: false,
    ...sheetScope(sheetNo)
  });
  if (!rows.length) {
    throw new ApiError(404, "Salary sheet not found");
  }
  if (rows.some((r) => r.status === "PAID")) {
    throw new ApiError(400, "Paid salary sheet cannot be rejected");
  }

  for (const row of rows) {
    clearSalarySheetApprovals(row);
    row.status = "DRAFT";
    row.submittedAt = undefined;
    row.submittedBy = undefined;
    row.rejectedAt = new Date();
    row.rejectedBy = userId as unknown as typeof row.rejectedBy;
    await forceSaveSalaryRow(row, userId);
  }

  await recordAudit(req, {
    action: "accounting.salary.sheet.reject",
    entity: "SalaryPayment",
    entityId: monthBs,
    after: { monthBs }
  });

  const sheet = await buildSalarySheet({ schoolId, monthBs, sheetNo });
  const approval = await loadSalarySheetApproval(schoolId, monthBs, sheetNo);
  return sendSuccess(res, "Salary sheet returned for correction", { ...sheet, approval });
});

export const createSalary = asyncHandler(async (req: Request, res: Response) => {
  // Super Admin / College Admin only — no accountant / other staff writes
  await assertCanEditOrDeleteFeePayment(req);

  const payload = salaryPaymentSchema.parse(req.body);
  // Paid without a date would never reach the ledger (Total Expenses) — use today
  if (payload.status === "PAID" && !payload.paidDateBs) {
    payload.paidDateBs = getTodayBs();
  }
  const schoolId = tenantObjectId(req);
  const amounts = resolvePayrollAmounts(payload);
  const netSalaryNpr = amounts.netSalaryNpr;

  // Prevent duplicate month payslip for same employee
  const dupFilter: Record<string, unknown> = {
    schoolId,
    monthBs: payload.monthBs,
    isDeleted: false
  };
  if (payload.employeeType === "TEACHER" && payload.teacherId) {
    dupFilter.teacherId = payload.teacherId;
  } else if (payload.staffId) {
    dupFilter.staffId = payload.staffId;
  }
  const existingMonth = await SalaryPayment.findOne(dupFilter).lean();
  if (existingMonth) {
    throw new ApiError(
      409,
      `A salary record already exists for this employee for ${payload.monthBs}. Edit that record instead.`
    );
  }

  if (payload.status === "PAID" && payload.paidDateBs) {
    const { assertFiscalPeriodOpen } = await import("../utils/fiscalYear.js");
    await assertFiscalPeriodOpen(schoolId, payload.paidDateBs);
  }

  const salary = await SalaryPayment.create({
    schoolId,
    employeeType: payload.employeeType,
    teacherId: payload.teacherId,
    staffId: payload.staffId,
    staffName: payload.staffName ?? "",
    monthBs: payload.monthBs,
    basicSalaryNpr: payload.basicSalaryNpr,
    allowancesNpr: payload.allowancesNpr,
    bonusNpr: payload.bonusNpr,
    advanceSalaryNpr: payload.advanceSalaryNpr,
    loanDeductionNpr: payload.loanDeductionNpr,
    taxNpr: amounts.taxNpr,
    otherDeductionsNpr: payload.otherDeductionsNpr,
    presentDays: payload.presentDays ?? 0,
    absentDays: payload.absentDays ?? 0,
    extraDuty: payload.extraDuty ?? 0,
    absentDeductionNpr: amounts.absentDeductionNpr,
    extraAmountNpr: amounts.extraAmountNpr,
    salaryAmountNpr: amounts.salaryAmountNpr,
    attendanceIncomplete: payload.attendanceIncomplete ?? false,
    attendanceManualOverride: payload.attendanceManualOverride ?? false,
    netSalaryNpr,
    status: payload.status,
    paidDateBs: payload.paidDateBs || undefined,
    paymentMethod: payload.paymentMethod,
    transactionNumber: payload.transactionNumber ?? "",
    notes: payload.notes ?? "",
    attachments: payload.attachments ?? [],
    createdBy: req.user!.userId
  });

  if (payload.status === "PAID" && payload.paidDateBs) {
    await recordCashEntry(req, {
      dateBs: payload.paidDateBs,
      direction: "PAYMENT",
      category: "Salary",
      description: `Salary payment ${payload.monthBs}`,
      amountNpr: netSalaryNpr,
      paymentMethod: payload.paymentMethod,
      referenceType: "SalaryPayment",
      referenceId: salary._id.toString()
    });

    await postSalaryJournal({
      schoolId,
      userId: req.user!.userId as unknown as import("mongoose").Types.ObjectId,
      salaryId: salary._id,
      dateBs: payload.paidDateBs,
      amountNpr: netSalaryNpr,
      taxNpr: amounts.taxNpr,
      paymentMethod: payload.paymentMethod,
      monthBs: payload.monthBs
    });
  }

  await recordAudit(req, {
    action: "accounting.salary.create",
    entity: "SalaryPayment",
    entityId: salary._id.toString(),
    after: salary
  });
  return sendSuccess(res, "Salary payment recorded", salary, 201);
});

export const updateSalary = asyncHandler(async (req: Request, res: Response) => {
  // Super Admin / College Admin only — no accountant / other staff writes
  await assertCanEditOrDeleteFeePayment(req);

  const payload = salaryPaymentSchema.partial().parse(req.body);
  const existing = await SalaryPayment.findOne(
    withTenantScope(req, { _id: req.params.id, isDeleted: false })
  );
  if (!existing) throw new ApiError(404, "Salary payment not found");

  if (existing.status === "PAID" && payload.status && payload.status !== "PAID") {
    throw new ApiError(400, "Paid salary slips cannot change status. Void via reverse workflow if needed.");
  }
  // Marking Paid without a date would never reach the ledger (Total Expenses) — use today
  if (payload.status === "PAID" && !payload.paidDateBs && !existing.paidDateBs) {
    payload.paidDateBs = getTodayBs();
  }

  const merged = { ...existing.toObject(), ...payload };
  const amounts = resolvePayrollAmounts(
    merged as Parameters<typeof resolvePayrollAmounts>[0]
  );
  const netSalaryNpr = amounts.netSalaryNpr;
  const before = existing.toObject();
  const salary = await SalaryPayment.findOneAndUpdate(
    withTenantScope(req, { _id: req.params.id }),
    {
      ...payload,
      taxNpr: amounts.taxNpr,
      absentDeductionNpr: amounts.absentDeductionNpr,
      extraAmountNpr: amounts.extraAmountNpr,
      salaryAmountNpr: amounts.salaryAmountNpr,
      netSalaryNpr,
      ...(payload.transactionNumber !== undefined
        ? { transactionNumber: payload.transactionNumber }
        : {}),
      ...(payload.notes !== undefined ? { notes: payload.notes } : {}),
      ...(payload.attachments !== undefined ? { attachments: payload.attachments } : {})
    },
    { new: true }
  );

  const wasPaid = before.status === "PAID";
  const isPaid = (salary?.status ?? before.status) === "PAID";
  const paidDateBs = salary?.paidDateBs || payload.paidDateBs;
  if (!wasPaid && isPaid && salary && paidDateBs) {
    const schoolId = tenantObjectId(req);
    const { assertFiscalPeriodOpen } = await import("../utils/fiscalYear.js");
    await assertFiscalPeriodOpen(schoolId, paidDateBs);

    await recordCashEntry(req, {
      dateBs: paidDateBs,
      direction: "PAYMENT",
      category: "Salary",
      description: `Salary payment ${salary.monthBs}`,
      amountNpr: netSalaryNpr,
      paymentMethod: salary.paymentMethod,
      referenceType: "SalaryPayment",
      referenceId: salary._id.toString()
    });

    await postSalaryJournal({
      schoolId,
      userId: req.user!.userId as unknown as import("mongoose").Types.ObjectId,
      salaryId: salary._id,
      dateBs: paidDateBs,
      amountNpr: netSalaryNpr,
      taxNpr: amounts.taxNpr,
      paymentMethod: salary.paymentMethod,
      monthBs: salary.monthBs
    });
  }

  await recordAudit(req, { action: "accounting.salary.update", entity: "SalaryPayment", entityId: String(req.params.id), before, after: salary });
  return sendSuccess(res, "Salary payment updated", salary);
});

/**
 * Super Admin / College Admin only — soft-delete a salary payroll row.
 * If the slip was PAID, reverse journal + cash book entries for audit integrity.
 */
export const deleteSalary = asyncHandler(async (req: Request, res: Response) => {
  await assertCanEditOrDeleteFeePayment(req);

  const payload = reverseReasonSchema.parse(
    req.body ?? { reason: "Deleted by administrator from salary dashboard" }
  );
  const schoolId = tenantObjectId(req);
  const userId = req.user!.userId as unknown as import("mongoose").Types.ObjectId;

  const salary = await SalaryPayment.findOne(
    withTenantScope(req, { _id: req.params.id, isDeleted: false })
  );
  if (!salary) throw new ApiError(404, "Salary payment not found");

  const before = salary.toObject();
  const wasPaid = salary.status === "PAID";
  const reverseDateBs =
    salary.paidDateBs ||
    (typeof salary.monthBs === "string" && /^\d{4}-\d{2}$/.test(salary.monthBs)
      ? `${salary.monthBs}-01`
      : getTodayBs());

  await withFinancialTransaction(async (session) => {
    if (wasPaid) {
      await voidWithJournalReversal(
        req,
        salary,
        schoolId,
        userId,
        "SalaryPayment",
        payload.reason,
        reverseDateBs,
        session
      );
    } else {
      salary.isDeleted = true;
      (salary as { deletedAt?: Date }).deletedAt = new Date();
      (salary as { deletedBy?: import("mongoose").Types.ObjectId }).deletedBy =
        userId;
      (salary as { voidReason?: string }).voidReason = payload.reason;
      await salary.save(session ? { session } : undefined);
    }
  });

  await recordAudit(req, {
    action: "accounting.salary.delete",
    entity: "SalaryPayment",
    entityId: String(req.params.id),
    before,
    after: { isDeleted: true, voidReason: payload.reason }
  });

  return sendSuccess(
    res,
    wasPaid
      ? "Salary payment deleted — journal and cash book reversed"
      : "Salary payment deleted"
  );
});

/**
 * Archive list: months that already have saved salary sheet / payroll rows.
 * Used by Salary Sheet → Saved months history.
 */
/** Stored timestamp → BS date on the Nepal calendar day it happened (NPT = UTC+5:45). */
const timestampToBs = (value: Date | string | null | undefined): string | undefined => {
  if (!value) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return undefined;
  const npt = new Date(date.getTime() + 345 * 60_000);
  const ad = `${npt.getUTCFullYear()}-${String(npt.getUTCMonth() + 1).padStart(2, "0")}-${String(npt.getUTCDate()).padStart(2, "0")}`;
  try {
    return adToBsDate(ad).dateBs;
  } catch {
    return undefined;
  }
};

export const listSalarySheetMonths = asyncHandler(
  async (req: Request, res: Response) => {
    const schoolId = tenantObjectId(req);
    const grouped = await SalaryPayment.aggregate<{
      _id: { monthBs: string; sheetNo: number };
      sheetLabel: string | null;
      employeeTypes: string[];
      employeeCount: number;
      totalNetSalaryNpr: number;
      totalSalaryAmountNpr: number;
      draftCount: number;
      processedCount: number;
      pendingApprovalCount: number;
      approvedCount: number;
      paidCount: number;
      collegeAdminApprovedCount: number;
      superAdminApprovedCount: number;
      paidDates: Array<string | null | undefined>;
      paymentMethods: Array<string | null | undefined>;
      updatedAt: Date | null;
      submittedAt: Date | null;
      collegeAdminApprovedAt: Date | null;
      superAdminApprovedAt: Date | null;
      collegeAdminApprovedBy: unknown;
      superAdminApprovedBy: unknown;
    }>([
      {
        $match: {
          schoolId,
          isDeleted: false,
          monthBs: { $type: "string", $ne: "" }
        }
      },
      {
        $group: {
          // One line per sheet of each month (legacy rows → sheet 1)
          _id: { monthBs: "$monthBs", sheetNo: { $ifNull: ["$sheetNo", 1] } },
          sheetLabel: { $max: "$sheetLabel" },
          employeeTypes: { $addToSet: "$employeeType" },
          employeeCount: { $sum: 1 },
          totalNetSalaryNpr: { $sum: { $ifNull: ["$netSalaryNpr", 0] } },
          totalSalaryAmountNpr: {
            $sum: { $ifNull: ["$salaryAmountNpr", 0] }
          },
          draftCount: {
            $sum: { $cond: [{ $eq: ["$status", "DRAFT"] }, 1, 0] }
          },
          processedCount: {
            $sum: { $cond: [{ $eq: ["$status", "PROCESSED"] }, 1, 0] }
          },
          pendingApprovalCount: {
            $sum: { $cond: [{ $eq: ["$status", "PENDING_APPROVAL"] }, 1, 0] }
          },
          approvedCount: {
            $sum: { $cond: [{ $eq: ["$status", "APPROVED"] }, 1, 0] }
          },
          paidCount: {
            $sum: { $cond: [{ $eq: ["$status", "PAID"] }, 1, 0] }
          },
          collegeAdminApprovedCount: {
            $sum: { $cond: [{ $ifNull: ["$collegeAdminApprovedBy", false] }, 1, 0] }
          },
          superAdminApprovedCount: {
            $sum: { $cond: [{ $ifNull: ["$superAdminApprovedBy", false] }, 1, 0] }
          },
          paidDates: { $push: "$paidDateBs" },
          paymentMethods: { $push: "$paymentMethod" },
          updatedAt: { $max: "$updatedAt" },
          submittedAt: { $max: "$submittedAt" },
          collegeAdminApprovedAt: { $max: "$collegeAdminApprovedAt" },
          superAdminApprovedAt: { $max: "$superAdminApprovedAt" },
          collegeAdminApprovedBy: { $max: "$collegeAdminApprovedBy" },
          superAdminApprovedBy: { $max: "$superAdminApprovedBy" }
        }
      },
      { $sort: { "_id.monthBs": -1, "_id.sheetNo": 1 } }
    ]);

    // Approver names for the "Approved by …" label
    const approverIds = [
      ...new Set(
        grouped
          .flatMap((g) => [g.collegeAdminApprovedBy, g.superAdminApprovedBy])
          .map((id) => (id ? String(id) : ""))
          .filter((id) => /^[a-f\d]{24}$/i.test(id))
      )
    ];
    const approvers = approverIds.length
      ? await User.find({ _id: { $in: approverIds } }).select("fullName").lean()
      : [];
    const approverName = new Map(
      approvers.map((u) => [String(u._id), String(u.fullName || "").trim()])
    );

    const months = grouped.map((g) => {
      const monthBs = String(g._id?.monthBs || "").trim();
      const draftCount = Number(g.draftCount || 0);
      const processedCount = Number(g.processedCount || 0);
      const pendingApprovalCount = Number(g.pendingApprovalCount || 0);
      const approvedCount = Number(g.approvedCount || 0);
      const paidCount = Number(g.paidCount || 0);
      const distinctStatuses = [
        draftCount > 0 ? "DRAFT" : null,
        processedCount > 0 ? "PROCESSED" : null,
        pendingApprovalCount > 0 ? "PENDING_APPROVAL" : null,
        approvedCount > 0 ? "APPROVED" : null,
        paidCount > 0 ? "PAID" : null
      ].filter(Boolean) as Array<
        "DRAFT" | "PROCESSED" | "PENDING_APPROVAL" | "APPROVED" | "PAID"
      >;
      const status =
        distinctStatuses.length === 1
          ? distinctStatuses[0]!
          : distinctStatuses.length > 1
            ? ("MIXED" as const)
            : ("DRAFT" as const);

      const paidDateBs =
        (g.paidDates || [])
          .map((d) => (typeof d === "string" ? d.trim() : ""))
          .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
          .sort()
          .at(-1) || undefined;

      const methods = (g.paymentMethods || [])
        .map((m) => (typeof m === "string" ? m.trim() : ""))
        .filter(Boolean);
      const paymentMethod = methods[0] || undefined;

      return {
        monthBs,
        sheetNo: Math.max(1, Number(g._id?.sheetNo) || 1),
        sheetLabel: String(g.sheetLabel || ""),
        employeeTypes: (g.employeeTypes || []).filter(Boolean) as Array<"TEACHER" | "STAFF">,
        employeeCount: Number(g.employeeCount || 0),
        totalNetSalaryNpr: Math.round(Number(g.totalNetSalaryNpr || 0) * 100) / 100,
        totalSalaryAmountNpr:
          Math.round(Number(g.totalSalaryAmountNpr || 0) * 100) / 100,
        status,
        draftCount,
        processedCount,
        pendingApprovalCount,
        approvedCount,
        paidCount,
        collegeAdminApproved:
          Number(g.collegeAdminApprovedCount || 0) === Number(g.employeeCount || 0) &&
          Number(g.employeeCount || 0) > 0,
        superAdminApproved:
          Number(g.superAdminApprovedCount || 0) === Number(g.employeeCount || 0) &&
          Number(g.employeeCount || 0) > 0,
        paidDateBs,
        paymentMethod,
        submittedDateBs: timestampToBs(g.submittedAt),
        collegeAdminApprovedDateBs: timestampToBs(g.collegeAdminApprovedAt),
        superAdminApprovedDateBs: timestampToBs(g.superAdminApprovedAt),
        collegeAdminApprovedByName:
          approverName.get(String(g.collegeAdminApprovedBy ?? "")) || undefined,
        superAdminApprovedByName:
          approverName.get(String(g.superAdminApprovedBy ?? "")) || undefined,
        updatedAt: g.updatedAt ? new Date(g.updatedAt).toISOString() : undefined
      };
    });

    return sendSuccess(res, "Salary sheet months fetched", months);
  }
);

/**
 * Super Admin / College Admin — delete an entire payroll month (all employees).
 * Paid rows reverse journal + cash book; drafts are soft-deleted.
 */
export const deleteSalarySheetMonth = asyncHandler(
  async (req: Request, res: Response) => {
    await assertCanEditOrDeleteFeePayment(req);

    const monthBs = String(req.params.monthBs || "").trim();
    if (!/^\d{4}-\d{2}$/.test(monthBs)) {
      throw new ApiError(400, "monthBs must be YYYY-MM (BS)");
    }

    const payload = reverseReasonSchema.parse(
      req.body ?? {
        reason: `Deleted entire salary sheet for ${monthBs} by administrator`
      }
    );
    const schoolId = tenantObjectId(req);
    const userId = req.user!.userId as unknown as import("mongoose").Types.ObjectId;

    // ?sheetNo=N deletes one sheet of the month; without it the whole month goes.
    const onlySheet = req.query.sheetNo !== undefined ? sheetNoOf(req.query.sheetNo) : undefined;
    const salaries = await SalaryPayment.find(
      withTenantScope(req, {
        monthBs,
        isDeleted: false,
        ...(onlySheet !== undefined ? sheetScope(onlySheet) : {})
      })
    );
    if (salaries.length === 0) {
      throw new ApiError(404, `No salary sheet found for ${monthBs}`);
    }

    let paidReversed = 0;
    let softDeleted = 0;

    await withFinancialTransaction(async (session) => {
      for (const salary of salaries) {
        const wasPaid = salary.status === "PAID";
        const reverseDateBs =
          salary.paidDateBs ||
          (typeof salary.monthBs === "string" &&
          /^\d{4}-\d{2}$/.test(salary.monthBs)
            ? `${salary.monthBs}-01`
            : getTodayBs());

        if (wasPaid) {
          await voidWithJournalReversal(
            req,
            salary,
            schoolId,
            userId,
            "SalaryPayment",
            payload.reason,
            reverseDateBs,
            session
          );
          paidReversed += 1;
        } else {
          salary.isDeleted = true;
          (salary as { deletedAt?: Date }).deletedAt = new Date();
          (salary as { deletedBy?: import("mongoose").Types.ObjectId }).deletedBy =
            userId;
          (salary as { voidReason?: string }).voidReason = payload.reason;
          await salary.save(session ? { session } : undefined);
          softDeleted += 1;
        }
      }
    });

    await recordAudit(req, {
      action: "accounting.salary.month_delete",
      entity: "SalaryPayment",
      entityId: monthBs,
      before: {
        monthBs,
        count: salaries.length,
        ids: salaries.map((s) => String(s._id))
      },
      after: {
        isDeleted: true,
        voidReason: payload.reason,
        paidReversed,
        softDeleted
      }
    });

    return sendSuccess(
      res,
      paidReversed > 0
        ? `Salary sheet for ${monthBs} deleted — ${paidReversed} paid row(s) reversed, ${softDeleted} draft/processed removed`
        : `Salary sheet for ${monthBs} deleted (${softDeleted} employee row(s))`,
      { monthBs, paidReversed, softDeleted, total: salaries.length }
    );
  }
);

export const listBankAccounts = asyncHandler(async (req: Request, res: Response) => {
  const accounts = await BankAccount.find(withTenantScope(req)).sort({ createdAt: -1 });
  return sendSuccess(res, "Bank accounts fetched", accounts);
});

export const createBankAccount = asyncHandler(async (req: Request, res: Response) => {
  const payload = bankAccountSchema.parse(req.body);
  const account = await BankAccount.create({
    ...payload,
    schoolId: tenantObjectId(req),
    currentBalanceNpr: payload.openingBalanceNpr
  });
  await recordAudit(req, { action: "accounting.bank.create", entity: "BankAccount", entityId: account._id.toString(), after: account });
  return sendSuccess(res, "Bank account created", account, 201);
});

export const updateBankAccount = asyncHandler(async (req: Request, res: Response) => {
  // Only the fields sent are changed (schema defaults must not overwrite saved values)
  const payload = keepProvidedFields(bankAccountSchema.partial().parse(req.body), req.body);
  const before = await BankAccount.findOne(withTenantScope(req, { _id: req.params.id }));
  if (!before) throw new ApiError(404, "Bank account not found");

  const account = await BankAccount.findOneAndUpdate(withTenantScope(req, { _id: req.params.id }), payload, { new: true });
  await recordAudit(req, { action: "accounting.bank.update", entity: "BankAccount", entityId: String(req.params.id), before, after: account });
  return sendSuccess(res, "Bank account updated", account);
});

export const deleteBankAccount = asyncHandler(async (req: Request, res: Response) => {
  const account = await BankAccount.findOneAndUpdate(
    withTenantScope(req, { _id: req.params.id }),
    { isActive: false },
    { new: true }
  );
  if (!account) throw new ApiError(404, "Bank account not found");
  await recordAudit(req, { action: "accounting.bank.deactivate", entity: "BankAccount", entityId: String(req.params.id), before: account });
  return sendSuccess(res, "Bank account deactivated", account);
});

/** Cash Book from the ledger (1001 Cash in Hand): receipts DEBIT, payments CREDIT, newest first. */
export const listCashBook = asyncHandler(async (req: Request, res: Response) => {
  const entries = await buildLedgerCashBook(tenantObjectId(req), {
    fromDateBs: typeof req.query.fromDateBs === "string" && isBsDay(req.query.fromDateBs) ? req.query.fromDateBs : undefined,
    toDateBs: typeof req.query.toDateBs === "string" && isBsDay(req.query.toDateBs) ? req.query.toDateBs : undefined
  });
  return sendSuccess(res, "Cash book entries fetched", entries);
});

/**
 * A cash-book row without a voucher never reaches the ledger, so the cash book and
 * 1001 Cash in Hand would disagree. Cash is recorded through Bank / Cash → Entry.
 */
export const createCashBookEntry = asyncHandler(async () => {
  throw new ApiError(
    400,
    "Record cash transactions in Accounting → Bank / Cash → Entry — each one posts its voucher, so the cash book stays equal to Cash in Hand."
  );
});

export const getAccountingSettings = asyncHandler(async (req: Request, res: Response) => {
  const settings = await getOrCreateSettings(tenantObjectId(req));
  return sendSuccess(res, "Accounting settings fetched", settings);
});

export const updateAccountingSettings = asyncHandler(async (req: Request, res: Response) => {
  const payload = accountingSettingsSchema.parse(req.body);
  const schoolId = tenantObjectId(req);
  const before = await AccountingSettings.findOne({ schoolId });
  const settings = await AccountingSettings.findOneAndUpdate({ schoolId }, payload, { new: true, upsert: true });
  await recordAudit(req, { action: "accounting.settings.update", entity: "AccountingSettings", entityId: settings!._id.toString(), before, after: settings });
  return sendSuccess(res, "Accounting settings updated", settings);
});

export const listAuditLogs = asyncHandler(async (req: Request, res: Response) => {
  const filter: Record<string, unknown> = withTenantScope(req);
  if (typeof req.query.entity === "string") filter.entity = req.query.entity;
  if (typeof req.query.action === "string") filter.action = req.query.action;
  if (typeof req.query.entityId === "string") filter.entityId = req.query.entityId;

  const logs = await AuditLog.find(filter)
    .populate("actorUserId", "fullName email")
    .sort({ createdAt: -1 })
    .limit(500)
    .lean();
  return sendSuccess(res, "Audit logs fetched", logs);
});

/** BS month filter YYYY-MM — reject free-form input to prevent regex injection. */
const monthDateFilter = (monthBs?: string): Record<string, unknown> | undefined => {
  if (!monthBs || !/^\d{4}-\d{2}$/.test(monthBs)) return undefined;
  return { $regex: `^${monthBs}` };
};

const isBsDay = (value?: string): value is string =>
  Boolean(value && /^\d{4}-\d{2}-\d{2}$/.test(value));

/**
 * Build a Mongo date filter for a BS date field.
 * Priority: exact dateBs → from/to range → month prefix.
 */
const bsFieldDateFilter = (
  field: string,
  opts: {
    fromDateBs?: string;
    toDateBs?: string;
    monthBs?: string;
    dateBs?: string;
  }
): Record<string, unknown> => {
  if (isBsDay(opts.dateBs)) {
    return { [field]: opts.dateBs };
  }
  if (isBsDay(opts.fromDateBs) || isBsDay(opts.toDateBs)) {
    const range: Record<string, string> = {};
    if (isBsDay(opts.fromDateBs)) range.$gte = opts.fromDateBs;
    if (isBsDay(opts.toDateBs)) range.$lte = opts.toDateBs;
    return { [field]: range };
  }
  const monthFilter = monthDateFilter(opts.monthBs);
  if (monthFilter) return { [field]: monthFilter };
  return {};
};

/** Refund rows with the student name / admission no. / approver the report columns show. */
const mapRefundReportRows = <T extends { studentId?: unknown; approvedBy?: string | null }>(rows: T[]) =>
  rows.map((row) => {
    const student = row.studentId as
      | { admissionNumber?: string; user?: { fullName?: string } }
      | null
      | undefined;
    return {
      ...row,
      studentName: student?.user?.fullName ?? "—",
      admissionNumber: student?.admissionNumber ?? "—",
      approvedByName: row.approvedBy?.trim() || "—"
    };
  });

export const generateAccountingReport = asyncHandler(async (req: Request, res: Response) => {
  const reportType = req.params.reportType as AccountingReportType;
  const schoolId = tenantObjectId(req);
  let monthBs = typeof req.query.monthBs === "string" ? req.query.monthBs : undefined;
  const dateBs = typeof req.query.dateBs === "string" ? req.query.dateBs : undefined;
  const fromDateBs =
    typeof req.query.fromDateBs === "string" ? req.query.fromDateBs.trim() : undefined;
  const toDateBs =
    typeof req.query.toDateBs === "string" ? req.query.toDateBs.trim() : undefined;

  // Derive month from from-date when month not provided (financial summary / salary)
  if ((!monthBs || !/^\d{4}-\d{2}$/.test(monthBs)) && isBsDay(fromDateBs)) {
    monthBs = fromDateBs.slice(0, 7);
  }

  const dateOpts = { fromDateBs, toDateBs, monthBs, dateBs };

  let data: unknown = [];
  let summaryPayload: FinancialSummaryReport | null = null;

  switch (reportType) {
    case "daily-fee-collection":
    case "monthly-fee-collection": {
      const filter: Record<string, unknown> = {
        schoolId,
        isDeleted: false,
        ...REAL_RECEIPT_FILTER,
        ...bsFieldDateFilter("paidDateBs", dateOpts)
      };
      // Fee-plan rows created with the student are charges, not money received.
      const receipts = filterOutOpeningTuitionCharges(
        (await FeeCollection.find(filter)
          .populate({ path: "studentId", populate: { path: "user", select: "-password" } })
          .sort({ paidDateBs: -1, receiptNumber: -1 })
          .lean()) as unknown as Array<Record<string, unknown>>
      );
      if (reportType === "daily-fee-collection") {
        data = receipts;
        break;
      }
      // Monthly report: one row per BS month (the daily report is the receipt-wise list).
      type MonthRow = {
        receipts: number;
        amountPaidNpr: number;
        discountNpr: number;
        scholarshipNpr: number;
        lateFeeNpr: number;
        securityDepositPaidNpr: number;
      };
      const emptyMonth = (): MonthRow => ({
        receipts: 0,
        amountPaidNpr: 0,
        discountNpr: 0,
        scholarshipNpr: 0,
        lateFeeNpr: 0,
        securityDepositPaidNpr: 0
      });
      const months = new Map<string, MonthRow>();
      // A From–To range lists every month in it, including months with no receipts.
      if (isBsDay(fromDateBs) && isBsDay(toDateBs) && fromDateBs <= toDateBs) {
        let [year, month] = fromDateBs.split("-").map(Number) as [number, number];
        const last = toDateBs.slice(0, 7);
        for (let guard = 0; guard < 120; guard++) {
          const key = `${year}-${String(month).padStart(2, "0")}`;
          if (key > last) break;
          months.set(key, emptyMonth());
          month = month === 12 ? 1 : month + 1;
          if (month === 1) year += 1;
        }
      }
      for (const r of receipts) {
        const month = String(r.paidDateBs ?? "").slice(0, 7);
        if (!month) continue;
        const row = months.get(month) ?? emptyMonth();
        row.receipts += 1;
        row.amountPaidNpr += Number(r.amountPaidNpr) || 0;
        row.discountNpr += Number(r.discountNpr) || 0;
        row.scholarshipNpr += Number(r.scholarshipNpr) || 0;
        row.lateFeeNpr += Number(r.lateFeeNpr) || 0;
        row.securityDepositPaidNpr += Number(r.securityDepositPaidNpr) || 0;
        months.set(month, row);
      }
      data = Array.from(months.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([monthKey, row]) => ({
          monthBs: `${monthKey} ${BS_MONTH_NAMES[Number(monthKey.slice(5, 7)) - 1] ?? ""}`.trim(),
          ...row,
          // Fee paid + security deposit (the deposit is shown separately, not as fee).
          totalReceivedNpr: row.amountPaidNpr + row.securityDepositPaidNpr
        }));
      break;
    }
    case "pending-fees":
    case "fee-defaulters": {
      const students = await Student.find({ schoolId, feesDueNpr: { $gt: 0 } })
        .populate("user", "-password")
        .sort({ feesDueNpr: -1 })
        .lean();
      data = students;
      break;
    }
    case "salary-payments": {
      const filter: Record<string, unknown> = { schoolId, isDeleted: false };
      // Prefer paid-date range when provided; else month sheet key
      const paidRange = bsFieldDateFilter("paidDateBs", dateOpts);
      if (Object.keys(paidRange).length > 0 && (isBsDay(fromDateBs) || isBsDay(toDateBs) || isBsDay(dateBs))) {
        Object.assign(filter, paidRange);
      } else if (monthBs) {
        filter.monthBs = monthBs;
      }
      // Flat populate (include-only) — avoid nested mixed projections
      data = await SalaryPayment.find(filter)
        .populate({ path: "teacherId", populate: { path: "user", select: "fullName email designation" } })
        .populate("staffId")
        .sort({ monthBs: -1 })
        .lean();
      break;
    }
    case "expenses": {
      const filter: Record<string, unknown> = {
        schoolId,
        isDeleted: false,
        ...bsFieldDateFilter("dateBs", dateOpts)
      };
      data = await AccountingExpense.find(filter).sort({ dateBs: -1 }).lean();
      break;
    }
    case "purchases": {
      const filter: Record<string, unknown> = {
        schoolId,
        isDeleted: false,
        ...bsFieldDateFilter("purchaseDateBs", dateOpts)
      };
      data = await AccountingPurchase.find(filter).sort({ purchaseDateBs: -1 }).lean();
      break;
    }
    case "income": {
      const filter: Record<string, unknown> = {
        schoolId,
        isDeleted: false,
        ...bsFieldDateFilter("dateBs", dateOpts)
      };
      data = await AccountingIncome.find(filter).sort({ dateBs: -1 }).lean();
      break;
    }
    case "refunds": {
      const filter: Record<string, unknown> = {
        schoolId,
        isDeleted: false,
        status: { $nin: ["PENDING_APPROVAL", "REJECTED"] },
        ...bsFieldDateFilter("dateBs", dateOpts)
      };
      data = mapRefundReportRows(
        await FeeRefund.find(filter)
          .populate({ path: "studentId", populate: { path: "user", select: "-password" } })
          .sort({ dateBs: -1 })
          .lean()
      );
      break;
    }
    case "journal": {
      const filter: Record<string, unknown> = {
        schoolId,
        isDeleted: false,
        ...bsFieldDateFilter("dateBs", dateOpts)
      };
      const vouchers = await JournalEntry.find(filter).sort({ dateBs: 1, voucherNumber: 1, createdAt: 1 }).lean();
      // Summary: one line per voucher. Detailed (default): voucher heading, its account lines,
      // and a voucher total; the grand TOTAL adds up the account lines only.
      if (req.query.view === "summary") {
        data = vouchers.map((v) => ({
          dateBs: v.dateBs,
          voucherNumber: v.voucherNumber,
          voucherType: v.voucherType,
          referenceType: v.referenceType,
          particulars: v.narration,
          debitNpr: v.totalDebitNpr ?? 0,
          creditNpr: v.totalCreditNpr ?? 0
        }));
        break;
      }
      const sourceOf = (v: (typeof vouchers)[number]) =>
        v.voucherType === "CONTRA"
          ? "Cash/Bank Transfer"
          : JOURNAL_SOURCE_LABELS[String(v.referenceType ?? "")] ?? (v.referenceType || "Manual");
      data = vouchers.flatMap((v) => {
        const lines = v.lines ?? [];
        return [
          {
            rowKind: "heading",
            dateBs: v.dateBs,
            voucherNumber: v.voucherNumber,
            voucherType: v.voucherType,
            particulars: v.narration,
            sourceLabel: sourceOf(v)
          },
          ...lines.map((line) => ({
            accountCode: line.accountCode,
            accountName: line.accountName,
            particulars: line.description || "",
            debitNpr: line.debitNpr ?? 0,
            creditNpr: line.creditNpr ?? 0
          })),
          {
            rowKind: "subtotal",
            particulars: `Voucher total — ${v.voucherNumber}`,
            debitNpr: Math.round(lines.reduce((t, l) => t + (l.debitNpr ?? 0), 0) * 100) / 100,
            creditNpr: Math.round(lines.reduce((t, l) => t + (l.creditNpr ?? 0), 0) * 100) / 100
          }
        ];
      });
      break;
    }
    case "ledger": {
      const filter: Record<string, unknown> = {
        schoolId,
        isDeleted: false,
        ...bsFieldDateFilter("dateBs", dateOpts)
      };
      const accountCode =
        typeof req.query.accountCode === "string" ? req.query.accountCode.trim() : "";
      const range = (filter.dateBs ?? {}) as { $gte?: string; $lte?: string } | string;
      const fromBs = typeof range === "string" ? range : range.$gte;
      const toBs = typeof range === "string" ? range : range.$lte;
      data = await buildGeneralLedger(schoolId, {
        fromDateBs: fromBs,
        toDateBs: toBs,
        accountCode: accountCode || undefined
      });
      break;
    }
    case "cash-summary": {
      const filter: Record<string, unknown> = {
        schoolId,
        ...bsFieldDateFilter("dateBs", dateOpts)
      };
      void filter;
      // From the ledger, so the running balance equals 1001 Cash in Hand
      data = await buildLedgerCashBook(schoolId, {
        fromDateBs: isBsDay(fromDateBs) ? fromDateBs : isBsDay(dateBs) ? dateBs : undefined,
        toDateBs: isBsDay(toDateBs) ? toDateBs : isBsDay(dateBs) ? dateBs : undefined
      });
      break;
    }
    case "financial-summary": {
      if (!monthBs || !/^\d{4}-\d{2}$/.test(monthBs)) {
        throw new ApiError(
          400,
          "Select From date (BS) or month so the financial summary period can be determined"
        );
      }

      // Prefer explicit from–to day range when both ends are set; else full month
      const feeDateFilter =
        isBsDay(fromDateBs) || isBsDay(toDateBs)
          ? bsFieldDateFilter("paidDateBs", dateOpts)
          : { paidDateBs: monthDateFilter(monthBs) };
      const dayDateFilter =
        isBsDay(fromDateBs) || isBsDay(toDateBs)
          ? bsFieldDateFilter("dateBs", dateOpts)
          : { dateBs: monthDateFilter(monthBs) };
      const purchaseDateFilter =
        isBsDay(fromDateBs) || isBsDay(toDateBs)
          ? bsFieldDateFilter("purchaseDateBs", dateOpts)
          : { purchaseDateBs: monthDateFilter(monthBs) };
      const usesDayRange = isBsDay(fromDateBs) || isBsDay(toDateBs);
      // Salary: paid within the day range when one is given, else the month's sheet.
      const salaryFilter: Record<string, unknown> = usesDayRange
        ? { schoolId, isDeleted: false, status: "PAID", ...bsFieldDateFilter("paidDateBs", dateOpts) }
        : { schoolId, isDeleted: false, monthBs, status: "PAID" };
      const [feeRows, income, expenses, purchases, salaries, pendingStudents, refundRows] = await Promise.all([
        FeeCollection.find({ schoolId, isDeleted: false, ...REAL_RECEIPT_FILTER, ...feeDateFilter })
          .populate({ path: "studentId", populate: { path: "user", select: "-password" } })
          .sort({ paidDateBs: -1 })
          .lean(),
        AccountingIncome.find({ schoolId, isDeleted: false, ...dayDateFilter })
          .sort({ dateBs: -1 })
          .lean(),
        AccountingExpense.find({ schoolId, isDeleted: false, ...dayDateFilter })
          .sort({ dateBs: -1 })
          .lean(),
        AccountingPurchase.find({ schoolId, isDeleted: false, ...purchaseDateFilter })
          .sort({ purchaseDateBs: -1 })
          .lean(),
        SalaryPayment.find(salaryFilter)
          .populate({ path: "teacherId", populate: { path: "user", select: "-password" } })
          .populate("staffId")
          .sort({ monthBs: -1 })
          .lean(),
        Student.find({ schoolId, feesDueNpr: { $gt: 0 } }).select("feesDueNpr").lean(),
        FeeRefund.find({
          schoolId,
          isDeleted: false,
          status: { $nin: ["PENDING_APPROVAL", "REJECTED"] },
          ...dayDateFilter
        })
          .populate({ path: "studentId", populate: { path: "user", select: "-password" } })
          .sort({ dateBs: -1 })
          .lean()
      ]);

      const fees = filterOutOpeningTuitionCharges(feeRows as unknown as Array<Record<string, unknown>>);
      const refunds = mapRefundReportRows(refundRows);
      const feeCollectionNpr = sumAmount(fees, "amountPaidNpr");
      const incomeNpr = sumAmount(income, "amountNpr");
      const expenseNpr = sumAmount(expenses, "amountNpr");
      // Cash-basis summary: only paid purchases count as outflow
      const paidPurchases = purchases.filter((p) => p.paymentStatus === "PAID");
      const purchaseNpr = sumAmount(paidPurchases, "totalAmountNpr");
      const salaryNpr = sumAmount(salaries, "netSalaryNpr");
      const pendingFeesNpr = sumAmount(pendingStudents, "feesDueNpr");
      const refundNpr = sumAmount(refunds, "amountNpr");
      const inflowNpr = feeCollectionNpr + incomeNpr;
      const outflowNpr = expenseNpr + purchaseNpr + salaryNpr + refundNpr;
      const round = (n: number) => Math.round(n * 100) / 100;

      const totals = {
        feeCollectionNpr: round(feeCollectionNpr),
        incomeNpr: round(incomeNpr),
        expenseNpr: round(expenseNpr),
        purchaseNpr: round(purchaseNpr),
        salaryNpr: round(salaryNpr),
        refundNpr: round(refundNpr),
        pendingFeesNpr: round(pendingFeesNpr),
        netSurplusNpr: round(inflowNpr - outflowNpr)
      };

      const periodLabel =
        isBsDay(fromDateBs) && isBsDay(toDateBs)
          ? `BS ${fromDateBs} to ${toDateBs}`
          : isBsDay(fromDateBs)
            ? `BS ${fromDateBs} onwards`
            : isBsDay(toDateBs)
              ? `Up to BS ${toDateBs}`
              : `BS month ${monthBs}`;

      summaryPayload = {
        reportType: "financial-summary",
        period: { monthBs, label: periodLabel },
        totals,
        sections: { fees, income, expenses, purchases, salaries, refunds },
        data: buildFinancialSummaryRows(totals, {
          fees: fees.length,
          income: income.length,
          expenses: expenses.length,
          purchases: paidPurchases.length,
          salaries: salaries.length,
          refunds: refunds.length,
          pendingStudents: pendingStudents.length
        })
      };
      data = summaryPayload.data;
      break;
    }
    default:
      throw new ApiError(400, "Invalid report type");
  }

  if (req.query.format === "csv") {
    const csv = summaryPayload
      ? buildFinancialSummaryCsv(summaryPayload)
      : buildReportCsv(reportType, Array.isArray(data) ? data : []);
    return sendReportCsv(res, csv, reportType, { fromDateBs, toDateBs });
  }

  if (summaryPayload) {
    return sendSuccess(res, "Financial summary generated", summaryPayload);
  }

  return sendSuccess(res, "Report generated", { reportType, data, monthBs, dateBs });
});

export const listAccountants = asyncHandler(async (req: Request, res: Response) => {
  const accountants = await Accountant.find(withTenantScope(req, { isDeleted: false }))
    .populate("user", "-password")
    .sort({ createdAt: -1 });
  return sendSuccess(res, "Accountants fetched", accountants);
});

export const createAccountant = asyncHandler(async (req: Request, res: Response) => {
  const payload = accountantSchema.parse(req.body);
  const email = payload.email.toLowerCase().trim();
  const existingUser = await User.findOne({ email });
  if (existingUser) throw new ApiError(409, "A user with this email already exists");

  const { password: portalPassword, wasGenerated } = resolvePortalPassword(payload.password);
  const user = await User.create({
    schoolId: req.tenantSchoolId,
    fullName: payload.fullName,
    email,
    phone: payload.phone,
    password: portalPassword,
    role: "ACCOUNTANT",
    isActive: payload.status === "ACTIVE",
    mustChangePassword: wasGenerated
  });

  const accountant = await Accountant.create({
    schoolId: req.tenantSchoolId,
    user: user._id,
    employeeId: payload.employeeId,
    gender: payload.gender,
    address: payload.address,
    joinedDateBs: payload.joinedDateBs,
    photoUrl: payload.photoUrl,
    status: payload.status
  });

  const populated = await Accountant.findById(accountant._id).populate("user", "-password");
  await recordAudit(req, { action: "accounting.accountant.create", entity: "Accountant", entityId: accountant._id.toString(), after: populated });

  const credentialsEmail = await notifyAccountCredentials({
    userId: user._id.toString(),
    fullName: payload.fullName,
    email,
    password: portalPassword,
    schoolId: req.tenantSchoolId?.toString(),
    req,
    accountKind: "STAFF"
  });

  return sendSuccess(
    res,
    buildCredentialsAdminMessage(credentialsEmail),
    {
      accountant: populated,
      loginEmail: email,
      defaultPassword: portalPassword,
      credentialsEmail
    },
    201
  );
});

export const updateAccountant = asyncHandler(async (req: Request, res: Response) => {
  const payload = accountantSchema.partial().parse(req.body);
  const accountant = await Accountant.findOne(withTenantScope(req, { _id: req.params.id, isDeleted: false }));
  if (!accountant) throw new ApiError(404, "Accountant not found");

  const user = await User.findById(accountant.user);
  if (!user) throw new ApiError(404, "Accountant user not found");

  const before = await Accountant.findById(accountant._id).populate("user", "-password").lean();

  if (payload.fullName) user.fullName = payload.fullName;
  if (payload.phone !== undefined) user.phone = payload.phone;
  if (payload.password) {
    user.password = payload.password;
    user.mustChangePassword = false;
  }
  if (payload.email) {
    const email = payload.email.toLowerCase().trim();
    const duplicate = await User.findOne({ email, _id: { $ne: user._id } });
    if (duplicate) throw new ApiError(409, "A user with this email already exists");
    user.email = email;
  }
  if (payload.status) {
    accountant.status = payload.status;
    user.isActive = payload.status === "ACTIVE";
  }
  if (payload.employeeId) accountant.employeeId = payload.employeeId;
  if (payload.gender) accountant.gender = payload.gender;
  if (payload.address) accountant.address = payload.address;
  if (payload.joinedDateBs) accountant.joinedDateBs = payload.joinedDateBs;
  const previousAccountantPhoto = accountant.photoUrl;
  if (payload.photoUrl !== undefined) accountant.photoUrl = payload.photoUrl;

  await user.save();
  await accountant.save();

  if (payload.photoUrl !== undefined) {
    const { deleteReplacedMedia } = await import("../utils/mediaCleanup.js");
    await deleteReplacedMedia(previousAccountantPhoto, accountant.photoUrl);
  }

  const updated = await Accountant.findById(accountant._id).populate("user", "-password");
  await recordAudit(req, { action: "accounting.accountant.update", entity: "Accountant", entityId: accountant._id.toString(), before, after: updated });
  return sendSuccess(res, "Accountant updated", updated);
});

export const deleteAccountant = asyncHandler(async (req: Request, res: Response) => {
  const accountant = await Accountant.findOne(withTenantScope(req, { _id: req.params.id, isDeleted: false }));
  if (!accountant) throw new ApiError(404, "Accountant not found");

  const photoToDelete = accountant.photoUrl;
  accountant.isDeleted = true;
  accountant.status = "INACTIVE";
  accountant.photoUrl = undefined;
  await accountant.save();

  await User.findByIdAndUpdate(accountant.user, { isActive: false });
  if (photoToDelete) {
    const { deleteStoredMediaUrl } = await import("../utils/mediaCleanup.js");
    await deleteStoredMediaUrl(photoToDelete);
  }
  await recordAudit(req, { action: "accounting.accountant.deactivate", entity: "Accountant", entityId: accountant._id.toString(), before: accountant });
  return sendSuccess(res, "Accountant deactivated");
});

export const resetAccountantPassword = asyncHandler(async (req: Request, res: Response) => {
  const { password } = req.body as { password?: string };
  const accountant = await Accountant.findOne(withTenantScope(req, { _id: req.params.id, isDeleted: false }));
  if (!accountant) throw new ApiError(404, "Accountant not found");

  const user = await User.findById(accountant.user);
  if (!user) throw new ApiError(404, "Accountant user not found");

  const { password: portalPassword } = resolvePortalPassword(password);
  user.password = portalPassword;
  user.mustChangePassword = true;
  await user.save();

  const credentialsEmail = await notifyAccountCredentials({
    userId: user._id.toString(),
    fullName: user.fullName,
    email: user.email,
    password: portalPassword,
    schoolId: user.schoolId?.toString(),
    req,
    emailType: "PASSWORD_RESET",
    accountKind: "STAFF"
  });

  await recordAudit(req, { action: "accounting.accountant.reset-password", entity: "Accountant", entityId: accountant._id.toString() });
  return sendSuccess(
    res,
    credentialsEmail.sent
      ? `Accountant password reset. Credentials sent to: ${credentialsEmail.email}`
      : `Accountant password reset. Credential email could not be delivered. Reason: ${credentialsEmail.error ?? "Unknown error"}`,
    {
      loginEmail: user.email,
      defaultPassword: portalPassword,
      credentialsEmail
    }
  );
});

export const listSalaryEmployees = asyncHandler(async (req: Request, res: Response) => {
  const [teachers, collegeStaff] = await Promise.all([
    Teacher.find(withTenantScope(req))
      .populate("user", "-password")
      .sort({ createdAt: -1 })
      .lean(),
    CollegeStaff.find(withTenantScope(req, { isDeleted: false, status: "ACTIVE" }))
      .sort({ fullName: 1 })
      .lean()
  ]);

  // Prefer active teachers with login (isActive !== false)
  const teachersOut = teachers
    .filter((t) => {
      const user = t.user as { isActive?: boolean } | null;
      if (user && user.isActive === false) return false;
      if (String(t.teacherCode || "").includes("__deleted__")) return false;
      const status = (t as { status?: string }).status;
      if (status === "INACTIVE") return false;
      return true;
    })
    .map((t) => ({
      _id: t._id.toString(),
      teacherCode: t.teacherCode,
      basicSalaryNpr: t.basicSalaryNpr ?? 0,
      paymentType: (t as { paymentType?: string }).paymentType || "MONTHLY",
      periodRateNpr: (t as { periodRateNpr?: number }).periodRateNpr ?? 0,
      tenders: (t as { tenders?: unknown[] }).tenders ?? [],
      user: t.user,
      designation: (t.user as { designation?: string } | null)?.designation
    }));

  const staffOut = collegeStaff.map((s) => ({
    _id: s._id.toString(),
    staffId: s.staffId,
    fullName: s.fullName,
    department: s.department ?? "",
    designation: s.designation ?? "",
    basicSalaryNpr: s.basicSalaryNpr ?? 0
  }));

  return sendSuccess(res, "Salary employees fetched", {
    teachers: teachersOut,
    collegeStaff: staffOut
  });
});