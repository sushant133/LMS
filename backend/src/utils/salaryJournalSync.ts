import type { Types } from "mongoose";
import { JournalEntry } from "../models/JournalEntry.js";
import { SalaryPayment } from "../models/SalaryPayment.js";
import { postSalaryJournal } from "./journalPosting.js";

/** One sync per school at a time, so two dashboard loads never post the same voucher twice. */
const running = new Map<string, Promise<number>>();

/**
 * Post the ledger voucher for every PAID salary (teacher or staff) that has none.
 *
 * Total Expenses on the accounting dashboard, the Trial Balance and Income &
 * Expenditure all read the ledger, so a paid salary without a voucher (older /
 * imported rows, or a slip marked Paid without a paid date) was missing from them.
 * Posts exactly what the normal "mark as paid" flow posts (Dr Salary Expense,
 * Cr TDS Payable / Cash-Bank), dated on the paid date. Idempotent: a salary with an
 * active voucher is skipped. Rows whose period is closed or locked are skipped.
 */
export const ensurePaidSalariesPosted = async (
  schoolId: Types.ObjectId,
  fallbackUserId: Types.ObjectId | string
): Promise<number> => {
  const key = String(schoolId);
  const inFlight = running.get(key);
  if (inFlight) return inFlight;

  const task = (async () => {
    const salaries = await SalaryPayment.find({
      schoolId,
      isDeleted: false,
      status: "PAID",
      netSalaryNpr: { $gt: 0 }
    })
      .select("_id createdBy paidDateBs monthBs netSalaryNpr taxNpr paymentMethod")
      .lean();
    if (salaries.length === 0) return 0;

    const posted = await JournalEntry.distinct("referenceId", {
      schoolId,
      isDeleted: false,
      isReversal: { $ne: true },
      isReversed: { $ne: true },
      referenceType: "SalaryPayment",
      referenceId: { $in: salaries.map((s) => s._id) }
    });
    const postedSet = new Set(posted.map((id) => String(id)));

    let count = 0;
    for (const s of salaries) {
      if (postedSet.has(String(s._id))) continue;
      const dateBs = s.paidDateBs || `${s.monthBs}-01`;
      try {
        await postSalaryJournal({
          schoolId,
          userId: (s.createdBy ?? fallbackUserId) as Types.ObjectId,
          salaryId: s._id,
          dateBs,
          amountNpr: Number(s.netSalaryNpr) || 0,
          taxNpr: Number(s.taxNpr) || 0,
          paymentMethod: s.paymentMethod ?? "CASH",
          monthBs: s.monthBs
        });
        count += 1;
      } catch (error) {
        // Closed fiscal year / audit lock etc. — leave it for the accountant to handle
        console.warn(
          `[salary-journal-sync] Salary ${String(s._id)} (${s.monthBs}) not posted:`,
          error instanceof Error ? error.message : error
        );
      }
    }
    return count;
  })();

  running.set(key, task);
  try {
    return await task;
  } finally {
    running.delete(key);
  }
};
