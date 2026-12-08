import type {
  AddressSelection,
  CollegeStaffRecord,
  FeeType,
  StudentRecord,
  TeacherPaymentType,
  TeacherRecord,
  UserProfile
} from "./types.js";

export type PaymentMethod =
  | "CASH"
  | "BANK_TRANSFER"
  | "CHEQUE"
  | "ESEWA"
  | "KHALTI"
  | "IMEPAY"
  | "FONEPAY"
  | "CONNECT_IPS"
  | "ONLINE"
  | "OTHER";

export type PaymentStatus = "PENDING" | "PARTIAL" | "PAID";

export type SalaryPaymentStatus =
  | "DRAFT"
  | "PROCESSED"
  | "PENDING_APPROVAL"
  | "APPROVED"
  | "PAID";

export type CashBookEntryType = "DEBIT" | "CREDIT";

export type AccountingReportType =
  | "daily-fee-collection"
  | "monthly-fee-collection"
  | "pending-fees"
  | "fee-defaulters"
  | "salary-payments"
  | "expenses"
  | "purchases"
  | "income"
  | "refunds"
  | "journal"
  | "ledger"
  | "cash-summary"
  | "financial-summary"
  | "trial-balance"
  | "balance-sheet"
  | "income-expenditure"
  | "cash-flow"
  | "receivables-aging"
  | "student-ledger"
  | "student-due"
  | "bank-book"
  | "day-book"
  | "fee-collection-summary"
  | "scholarship-report"
  | "vendor-ledger";

export interface FeeBreakdownItem {
  feeType: FeeType;
  title: string;
  amountNpr: number;
}

export interface AccountantRecord {
  _id: string;
  schoolId: string;
  user: UserProfile;
  employeeId: string;
  gender: string;
  address: AddressSelection;
  joinedDateBs: string;
  photoUrl?: string;
  status: "ACTIVE" | "INACTIVE";
  createdAt?: string;
  updatedAt?: string;
}

export interface FeePaymentAttachment {
  name?: string;
  url: string;
  mimeType?: string;
  size?: number;
  kind?: "BANK_VOUCHER" | "PAYMENT_SCREENSHOT" | "INVOICE" | "RECEIPT_SLIP" | "OTHER";
}

export interface EnhancedFeeCollectionRecord {
  _id: string;
  schoolId: string;
  studentId: string;
  feeStructureId?: string;
  receiptNumber: string;
  paidDateBs: string;
  /** Gregorian (AD) equivalent of paidDateBs */
  paidDateAd?: string;
  fiscalYearBs?: string;
  academicYearBs?: string;
  semesterBs?: string;
  /** 1st / 2nd / 3rd program year (HA) */
  programYear?: number;
  /** Advance on this receipt for later years; included in amountPaidNpr. */
  advanceAllocations?: Array<{ programYear: number; amountNpr: number }>;
  previousDueNpr: number;
  currentChargesNpr: number;
  amountPaidNpr: number;
  /** Security / caution deposit collected on this receipt (NPR). */
  securityDepositPaidNpr?: number;
  discountNpr: number;
  scholarshipNpr: number;
  scholarshipType?: "NONE" | "TOPPER_YEAR_WAIVER" | "MERIT" | "OTHER";
  lateFeeNpr: number;
  advancePaymentNpr: number;
  remainingDueNpr: number;
  paymentMethod: PaymentMethod;
  bankAccountId?: string;
  transactionNumber?: string;
  /** Staff / person who received cash, voucher, or deposit slip */
  receivedByName?: string;
  /** Person who paid or deposited cash / voucher (payer / depositor) */
  paidByName?: string;
  verificationCode?: string;
  feeBreakdown: FeeBreakdownItem[];
  attachments?: FeePaymentAttachment[];
  isInstallment: boolean;
  installmentNumber?: number;
  totalInstallments?: number;
  notes?: string;
  accountantName: string;
  createdBy: string;
  printCount?: number;
  lastPrintedAt?: string;
  isDeleted?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

/** Year-wise fee ledger line for multi-year programs (e.g. HA 1–3). */
export interface ProgramYearFeeSummary {
  programYear: 1 | 2 | 3;
  label: string;
  chargedNpr: number;
  paidNpr: number;
  /** Part of paidNpr that came from another year's receipt. */
  advanceNpr?: number;
  scholarshipNpr: number;
  discountNpr: number;
  remainingNpr: number;
  status: "PAID" | "PARTIAL" | "DUE" | "SCHOLARSHIP" | "NO_RECORD";
  scholarshipNote?: string;
}

export interface StudentScholarshipAwardRecord {
  _id: string;
  schoolId: string;
  /** May be populated with student user fields from list endpoint */
  studentId: string | {
    _id: string;
    admissionNumber?: string;
    registrationNumber?: string;
    user?: { fullName?: string; email?: string; phone?: string };
    batchId?: string | { name?: string };
    yearId?: string | { name?: string };
  };
  /** 0 = Entrance, 1 = 1st year, 2 = 2nd year */
  toppedProgramYear: number;
  coversProgramYear: number;
  academicYearBs?: string;
  examName?: string;
  rank?: number;
  waiverType: "FULL" | "PARTIAL";
  amountNpr: number;
  reason?: string;
  status: "ACTIVE" | "APPLIED" | "REVOKED";
  feeCollectionId?: string;
  notes?: string;
  createdAt?: string;
}

export interface StudentAccountSummary {
  student: StudentRecord;
  className: string;
  sectionName: string;
  previousDueNpr: number;
  totalPaidNpr: number;
  totalDiscountNpr: number;
  totalScholarshipNpr: number;
  remainingDueNpr: number;
  lastPaymentDateBs?: string;
  lastPaymentDateAd?: string;
  yearWise?: ProgramYearFeeSummary[];
  /** Paid beyond every due (credit balance). */
  advanceNpr?: number;
  /** Receipts saved without a program year (older / imported) — not in any year column. */
  unassignedFees?: { count: number; chargedNpr: number; paidNpr: number; remainingNpr: number };
}

export interface AccountingExpenseRecord {
  _id: string;
  /** False when the record has no journal voucher (not in the ledger / reports yet). */
  journalPosted?: boolean;
  schoolId: string;
  category: string;
  vendor: string;
  dateBs: string;
  amountNpr: number;
  paymentMethod: PaymentMethod;
  bankAccountId?: string;
  /** Printed on the Journal Voucher */
  voucherDetails?: {
    narration?: string;
    receiptNo?: string;
    chequeNo?: string;
    chequeDateBs?: string;
    preparedByName?: string;
    preparedByDesignation?: string;
    checkedByName?: string;
    approvedByName?: string;
    receivedByName?: string;
    receivedByDesignation?: string;
  };
  description: string;
  voucherNumber?: string;
  approvedBy?: string;
  attachmentUrl?: string;
  createdBy: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface AccountingPurchaseRecord {
  _id: string;
  /** False when the record has no journal voucher (not in the ledger / reports yet). */
  journalPosted?: boolean;
  schoolId: string;
  category: string;
  vendor: string;
  purchaseDateBs: string;
  invoiceNumber: string;
  item?: string;
  quantity: number;
  unitPriceNpr: number;
  totalAmountNpr: number;
  paymentStatus: PaymentStatus;
  paymentMethod: PaymentMethod;
  bankAccountId?: string;
  /** Printed on the Journal Voucher */
  voucherDetails?: {
    narration?: string;
    receiptNo?: string;
    chequeNo?: string;
    chequeDateBs?: string;
    preparedByName?: string;
    preparedByDesignation?: string;
    checkedByName?: string;
    approvedByName?: string;
    receivedByName?: string;
    receivedByDesignation?: string;
  };
  description?: string;
  voucherNumber?: string;
  attachmentUrl?: string;
  createdBy: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface AccountingIncomeRecord {
  _id: string;
  /** False when the record has no journal voucher (not in the ledger / reports yet). */
  journalPosted?: boolean;
  schoolId: string;
  category: string;
  source: string;
  dateBs: string;
  amountNpr: number;
  paymentMethod: PaymentMethod;
  bankAccountId?: string;
  description?: string;
  receiptNumber?: string;
  voucherNumber?: string;
  createdBy: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface SalaryPaymentRecord {
  _id: string;
  schoolId: string;
  employeeType: "TEACHER" | "STAFF";
  teacherId?: string;
  staffId?: string;
  staffName?: string;
  monthBs: string;
  basicSalaryNpr: number;
  paymentType?: TeacherPaymentType;
  periodRateNpr?: number;
  periodsAttended?: number;
  tenderAmountNpr?: number;
  syllabusCompletedPercent?: number;
  syllabusAlreadyPaidPercent?: number;
  syllabusThisMonthPercent?: number;
  syllabusRemainingPercent?: number;
  tenderAlreadyPaidNpr?: number;
  tenderThisMonthNpr?: number;
  payBreakdown?: string;
  academicYearBs?: string;
  allowancesNpr: number;
  bonusNpr: number;
  advanceSalaryNpr: number;
  loanDeductionNpr: number;
  taxNpr: number;
  otherDeductionsNpr: number;
  presentDays?: number;
  absentDays?: number;
  leaveDays?: number;
  extraDuty?: number;
  absentDeductionNpr?: number;
  extraAmountNpr?: number;
  salaryAmountNpr?: number;
  attendanceIncomplete?: boolean;
  attendanceManualOverride?: boolean;
  /** Admin entered money totals manually (skip auto calc on load/save). */
  valuesManualOverride?: boolean;
  netSalaryNpr: number;
  status: SalaryPaymentStatus;
  paidDateBs?: string;
  paymentMethod: PaymentMethod;
  transactionNumber?: string;
  notes?: string;
  attachments?: Array<{ name?: string; url: string; mimeType?: string; size?: number }>;
  createdBy: string;
  teacher?: TeacherRecord;
  collegeStaff?: Pick<
    CollegeStaffRecord,
    "_id" | "fullName" | "staffId" | "department" | "designation"
  >;
  /** Resolved display helpers from API */
  employeeName?: string;
  department?: string;
  designation?: string;
  createdAt?: string;
  updatedAt?: string;
}

/** One line on the monthly salary sheet (payroll). */
export interface SalarySheetRow {
  sn: number;
  employeeType: "TEACHER" | "STAFF";
  teacherId?: string;
  staffId?: string;
  employeeName: string;
  department: string;
  designation: string;
  monthlySalaryNpr: number;
  /** Teacher pay basis. Staff and legacy rows are MONTHLY. */
  paymentType?: TeacherPaymentType;
  periodRateNpr?: number;
  periodsAttended?: number;
  tenderAmountNpr?: number;
  /** Cumulative syllabus completed (auto from allotted syllabus). */
  syllabusCompletedPercent?: number;
  /** Syllabus % already paid in earlier PAID months this academic year. */
  syllabusAlreadyPaidPercent?: number;
  /** Payable this month = completed − already paid (e.g. 33 − 14 = 19). */
  syllabusThisMonthPercent?: number;
  /** 100 − completed. */
  syllabusRemainingPercent?: number;
  tenderAlreadyPaidNpr?: number;
  tenderThisMonthNpr?: number;
  payBreakdown?: string;
  presentDays: number;
  absentDays: number;
  /** LEAVE register marks. Deducted like absence. */
  leaveDays: number;
  extraDuty: number;
  absentDeductionNpr: number;
  extraAmountNpr: number;
  salaryAmountNpr: number;
  tax1PercentNpr: number;
  /** Net rounded to the nearest rupee: Net − (Salary amount − 1% tax). */
  roundingNpr?: number;
  netSalaryNpr: number;
  remarks: string;
  attendanceIncomplete: boolean;
  attendanceManualOverride: boolean;
  /** Super Admin / College Admin fully overrode money columns. */
  valuesManualOverride?: boolean;
  attendanceDaysRecorded: number;
  /**
   * Day sheets that exist this month for this employee's category.
   * attendanceDaysRecorded < attendanceExpectedDays means the employee is
   * missing from some day sheets — those days are paid as present.
   */
  attendanceExpectedDays?: number;
  /**
   * Working days with no register mark for this employee.
   * Paid as present so Present + Absent + Leave = working days.
   */
  unrecordedDays?: number;
  /** Register dates (BS, YYYY-MM-DD) this employee is missing from — set when incomplete. */
  attendanceMissingDates?: string[];
  workingDaysInMonth: number;
  /** Calendar days in the BS month — the monthly per-day salary divisor. */
  calendarDaysInMonth?: number;
  salaryPaymentId?: string;
  status?: SalaryPaymentStatus;
}

export interface SalarySheetTotals {
  totalMonthlySalaryNpr: number;
  totalAbsentDeductionNpr: number;
  totalExtraAmountNpr: number;
  totalSalaryAmountNpr: number;
  totalTax1PercentNpr: number;
  totalRoundingNpr?: number;
  totalNetSalaryNpr: number;
  totalNetSalaryInWords: string;
}

export interface SalarySheetApproval {
  submitted: boolean;
  collegeAdminApproved: boolean;
  superAdminApproved: boolean;
  collegeAdminApprovedByName?: string;
  superAdminApprovedByName?: string;
  fullyApproved: boolean;
}

export interface SalarySheetIncompleteEmployee {
  employeeName: string;
  employeeType: "TEACHER" | "STAFF";
  department?: string;
  designation?: string;
  daysRecorded: number;
  expectedDays: number;
  /** BS dates (YYYY-MM-DD) with a register but no mark for this employee. */
  missingDates: string[];
  reason: string;
}

/** One salary sheet inside a payroll month. */
export interface SalarySheetSummary {
  sheetNo: number;
  sheetLabel: string;
  employeeCount: number;
  employeeTypes: Array<"TEACHER" | "STAFF">;
  status: SalaryPaymentStatus | "MIXED";
  totalNetSalaryNpr: number;
}

export interface SalarySheetResponse {
  monthBs: string;
  /** Sheet shown (1 when the month has a single sheet). */
  sheetNo?: number;
  sheetLabel?: string;
  /** Every saved sheet in this month, in order. */
  sheets?: SalarySheetSummary[];
  /** Working days = calendar days - Saturdays - other holidays. */
  workingDaysInMonth: number;
  /** Every day of the BS month, holidays included. The monthly per-day salary divisor. */
  calendarDaysInMonth?: number;
  /** Saturday weekly offs (WORKING_DAY override excluded). */
  saturdayDaysInMonth?: number;
  /** Calendar / vacation / legacy holidays that are not Saturdays. */
  otherHolidayDaysInMonth?: number;
  /** Saturdays + other holidays. */
  holidayDaysInMonth?: number;
  /** Distinct day sheets in the month across both categories. */
  attendanceCoverageDays: number;
  /** Distinct TEACHER day sheets in the month. */
  attendanceCoverageDaysTeacher?: number;
  /** Distinct STAFF day sheets in the month. */
  attendanceCoverageDaysStaff?: number;
  attendanceIncomplete: boolean;
  attendanceWarning?: string;
  /** Saved signature blocks for this month (print / PDF / Excel). */
  signatories?: Array<{ position: string; name: string }>;
  /** e.g. "Bhadra 2083 (2083-05)" */
  attendanceMonthLabel?: string;
  /** Employees flagged incomplete, with the register dates to fix. */
  attendanceIncompleteEmployees?: SalarySheetIncompleteEmployee[];
  rows: SalarySheetRow[];
  totals: SalarySheetTotals;
  approval?: SalarySheetApproval;
}

/**
 * One month already saved in payroll (archive / history list).
 * Aggregated from SalaryPayment rows for that BS month.
 */
export interface SalarySheetMonthSummary {
  monthBs: string;
  /** Each saved sheet of a month is listed separately. */
  sheetNo?: number;
  sheetLabel?: string;
  employeeTypes?: Array<"TEACHER" | "STAFF">;
  employeeCount: number;
  totalNetSalaryNpr: number;
  totalSalaryAmountNpr: number;
  /** Single status when all rows match; MIXED when statuses differ */
  status: SalaryPaymentStatus | "MIXED";
  draftCount: number;
  processedCount: number;
  pendingApprovalCount?: number;
  approvedCount?: number;
  paidCount: number;
  collegeAdminApproved?: boolean;
  superAdminApproved?: boolean;
  /** Latest non-empty paid date among rows, if any */
  paidDateBs?: string;
  paymentMethod?: PaymentMethod;
  /** BS dates (Nepal calendar day) of submit / each admin approval. */
  submittedDateBs?: string;
  collegeAdminApprovedDateBs?: string;
  superAdminApprovedDateBs?: string;
  collegeAdminApprovedByName?: string;
  superAdminApprovedByName?: string;
  updatedAt?: string;
}

export interface BankAccountRecord {
  _id: string;
  schoolId: string;
  bankName: string;
  accountName: string;
  accountNumber: string;
  branch?: string;
  openingBalanceNpr: number;
  currentBalanceNpr: number;
  isActive: boolean;
  createdAt?: string;
  updatedAt?: string;
}

/** One bank account's balance, from the ledger lines tagged to it. */
export interface BankCashAccountBalance {
  bankAccountId: string;
  bankName: string;
  accountName: string;
  accountNumber: string;
  branch?: string;
  isActive: boolean;
  openingBalanceNpr: number;
  receiptsNpr: number;
  paymentsNpr: number;
  balanceNpr: number;
  /** Statement date of the latest reconciliation of this bank. */
  lastReconciledBs?: string;
  lastReconciliationStatus?: "DRAFT" | "COMPLETED";
}

/** A Bank (1101) line with no bank account — counted in Bank, but in no bank's book. */
export interface UnlinkedBankLine {
  journalEntryId: string;
  voucherNumber: string;
  dateBs: string;
  narration: string;
  referenceType?: string;
  /** Money into the bank (debit) is positive, money out (credit) negative. */
  amountNpr: number;
}

export interface UnlinkedBankResponse {
  /** Net of every unlinked Bank line, reversed pairs included (equals the summary figure). */
  totalNpr: number;
  /** Active vouchers to fix: reverse, then post again with the bank account. */
  lines: UnlinkedBankLine[];
}

export interface BankCashSummary {
  /** Ledger balance of Cash in Hand. */
  cashInHandNpr: number;
  /** Ledger balance of the Bank control account. */
  bankLedgerNpr: number;
  /** Bank balance including every bank account's opening balance (ledger + openings). */
  bankBalanceNpr?: number;
  banks: BankCashAccountBalance[];
  /** Bank ledger movement not tagged to any bank account. */
  unlinkedBankNpr: number;
  todayBs: string;
  todayReceiptsNpr: number;
  todayPaymentsNpr: number;
}

export type BankCashSectionKey =
  | "STUDENT_FEE"
  | "SECURITY_DEPOSIT"
  | "OTHER_RECEIPT"
  | "DIRECT_EXPENSE"
  | "INDIRECT_EXPENSE"
  | "TRANSFER"
  | "SALARY"
  | "REFUND"
  | "JOURNAL"
  | "CASH_BOOK";

export interface BankCashVoucherLine {
  account: string;
  accountCode: string;
  description: string;
  debitNpr: number;
  creditNpr: number;
}

export interface BankCashRegisterRow {
  id: string;
  journalEntryId: string;
  dateBs: string;
  voucherNumber: string;
  voucherType: string;
  sectionKey: BankCashSectionKey;
  account: string;
  description: string;
  cashBank: string;
  debitNpr: number;
  creditNpr: number;
  remarks: string;
  isReversal: boolean;
  isReversed: boolean;
  canVoid: boolean;
  voucherLines: BankCashVoucherLine[];
  voucherDebitNpr: number;
  voucherCreditNpr: number;
  isBalanced: boolean;
}

export interface BankCashRegisterResponse {
  rows: BankCashRegisterRow[];
  total: number;
  page: number;
  limit: number;
  hasMore: boolean;
  totalDebitNpr: number;
  totalCreditNpr: number;
}

export interface BankCashIntegrity {
  voucherCount: number;
  totalDebitNpr: number;
  totalCreditNpr: number;
  differenceNpr: number;
  isBalanced: boolean;
  unbalanced: Array<{ journalEntryId: string; voucherNumber: string; dateBs: string; differenceNpr: number }>;
  unbalancedCount: number;
}

export interface BankCashBookRow {
  dateBs: string;
  voucherNumber: string;
  narration: string;
  receiptNpr: number;
  paymentNpr: number;
  balanceNpr: number;
  isOpening?: boolean;
}

export interface BankCashBookResponse {
  title: string;
  openingNpr: number;
  closingNpr: number;
  totalReceiptsNpr: number;
  totalPaymentsNpr: number;
  rows: BankCashBookRow[];
}

export interface BankCashTransferRecord {
  _id: string;
  voucherNumber: string;
  dateBs: string;
  transferType: "CASH_TO_BANK" | "BANK_TO_CASH" | "BANK_TO_BANK" | "OTHER";
  fromLabel: string;
  toLabel: string;
  amountNpr: number;
  narration: string;
  isReversed: boolean;
  createdAt?: string;
}

export interface CashBookEntryRecord {
  _id: string;
  schoolId: string;
  dateBs: string;
  entryType: CashBookEntryType;
  category: string;
  description: string;
  amountNpr: number;
  paymentMethod: PaymentMethod;
  referenceType?: string;
  referenceId?: string;
  balanceAfterNpr: number;
  createdBy: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface AccountingSettingsRecord {
  _id: string;
  schoolId: string;
  lateFinePercent: number;
  lateFineGraceDays: number;
  receiptPrefix: string;
  autoReceiptNumber: boolean;
  defaultPaymentMethod: PaymentMethod;
  voucherPrefix: string;
  currentFiscalYearBs: string;
  auditLockDateBs?: string;
  panNumber?: string;
  vatNumber?: string;
  tdsEnabled: boolean;
  institutionSignatureUrl?: string;
  createdAt?: string;
  updatedAt?: string;
}

/** Compact row for accounting dashboard recent-activity lists */
export interface AccountingDashboardActivityItem {
  id: string;
  dateBs: string;
  voucherNo: string;
  party: string;
  amountNpr: number;
  status: string;
  /** Navigate target tab in Accounting UI */
  linkTab?: string;
}

export interface AccountingDashboardResponse {
  stats: Array<{
    label: string;
    value: number;
    change?: string;
    /** Parts of the figure, shown as lines inside the card (e.g. Total Expenses). */
    breakdown?: Array<{ label: string; value: number }>;
  }>;
  /** Total Expenses split: salary given, direct, indirect, other. */
  expenseBreakdown?: Array<{ label: string; value: number }>;
  feeChart: Array<{ label: string; amount: number }>;
  expenseChart: Array<{ label: string; amount: number }>;
  collectionTrend: Array<{ label: string; amount: number }>;
  revenueSources: Array<{ label: string; amount: number }>;
  recentCollections: EnhancedFeeCollectionRecord[];
  recentExpenses: AccountingExpenseRecord[];
  recentTransactions: Array<{
    dateBs: string;
    type: string;
    description: string;
    amountNpr: number;
    entryType: "DEBIT" | "CREDIT";
  }>;
  /** Nepal-college dashboard cards */
  todayCollectionNpr: number;
  monthlyCollectionNpr: number;
  /** Security deposits collected (memo — a liability, not in the collection cards or charts) */
  todayDepositNpr?: number;
  monthlyDepositNpr?: number;
  totalIncomeNpr: number;
  totalExpensesNpr: number;
  cashBalanceNpr: number;
  /** Security deposits held (liability 2102): collected minus refunded. */
  securityDepositHeldNpr?: number;
  securityDepositCollectedNpr?: number;
  securityDepositRefundedNpr?: number;
  /** Deposit refunds recorded but not yet approved (not yet deducted). */
  securityDepositPendingRefundNpr?: number;
  /** Current fiscal year: all money handled = received + paid out via cash/bank. */
  turnoverNpr?: number;
  turnoverFiscalYearBs?: string;
  turnoverMoneyInNpr?: number;
  turnoverMoneyOutNpr?: number;
  /** Recent activity panels (dashboard redesign) */
  recentFees: AccountingDashboardActivityItem[];
  recentSalaries: AccountingDashboardActivityItem[];
  recentPurchases: AccountingDashboardActivityItem[];
  recentExpenseItems: AccountingDashboardActivityItem[];
  recentRefunds: AccountingDashboardActivityItem[];
  /** Receipts that collected security deposit (amount = deposit portion only) */
  recentDeposits: AccountingDashboardActivityItem[];
  /** @deprecated kept for older clients */
  pendingFeesTotal?: number;
  bankBalanceNpr?: number;
  pendingApprovals?: number;
}

export interface StudentFinancialHistory {
  student: StudentRecord;
  className: string;
  sectionName: string;
  batchName?: string;
  yearName?: string;
  guardianName?: string;
  scholarshipStatus?: string;
  totalPayableNpr: number;
  outstandingDueNpr: number;
  totalPaidNpr: number;
  totalDiscountNpr: number;
  totalScholarshipNpr: number;
  totalFineNpr: number;
  advanceBalanceNpr: number;
  totalRefundsNpr: number;
  /** Planned security deposit (admission plan). */
  securityDepositExpectedNpr?: number;
  /** Deposit collected and held. */
  securityDepositHeldNpr?: number;
  /** Deposit already refunded. */
  securityDepositRefundedNpr?: number;
  securityDepositWaived?: boolean;
  collections: EnhancedFeeCollectionRecord[];
  refunds: Array<{ _id?: string; refundNumber?: string; dateBs: string; amountNpr: number; reason: string }>;
  dueInstallments: Array<{ installmentNumber: number; totalInstallments: number; amountNpr: number; dueDateBs?: string }>;
  /** HA-style year ledger: 1st / 2nd / 3rd year paid, scholarship, remaining */
  yearWise?: ProgramYearFeeSummary[];
  scholarshipAwards?: StudentScholarshipAwardRecord[];
}

export interface AuditLogRecord {
  _id: string;
  schoolId: string;
  actorUserId: string | { fullName?: string; email?: string };
  actorRole: string;
  action: string;
  entity: string;
  entityId: string;
  before?: unknown;
  after?: unknown;
  ipAddress?: string;
  userAgent?: string;
  createdAt?: string;
}