import type { ParentPortalChildSummary } from "@phit-erp/shared";
import { Badge } from "components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "components/ui/card";
import { Table, TableBody, TableHead, Td, Th } from "components/ui/table";
import { formatCurrencyNpr } from "lib/utils";

type YearRow = NonNullable<ParentPortalChildSummary["yearWise"]>[number];

const STATUS_STYLES: Record<YearRow["status"], string> = {
  PAID: "bg-emerald-100 text-emerald-700",
  PARTIAL: "bg-amber-100 text-amber-800",
  DUE: "bg-rose-100 text-rose-700",
  SCHOLARSHIP: "bg-violet-100 text-violet-700",
  NO_RECORD: "bg-slate-100 text-slate-600",
};

const STATUS_LABELS: Record<YearRow["status"], string> = {
  PAID: "Paid",
  PARTIAL: "Partially paid",
  DUE: "Due",
  SCHOLARSHIP: "Scholarship",
  NO_RECORD: "No fee set",
};

const money = (n: number | undefined) => formatCurrencyNpr(Number(n ?? 0));

/** Year-wise fee statement for one linked child: total fee, paid and remaining per year. */
export const ParentFeesPanel = ({
  child,
}: {
  child: ParentPortalChildSummary;
}) => {
  const years = child.yearWise ?? [];
  const unassigned = child.unassignedFees;
  const totals = child.feeTotals;
  const showUnassigned = (unassigned?.count ?? 0) > 0;

  const sum = (pick: (y: YearRow) => number) =>
    years.reduce((s, y) => s + Number(pick(y) || 0), 0);
  const totalCharged =
    totals?.payableNpr ?? sum((y) => y.chargedNpr) + (unassigned?.chargedNpr ?? 0);
  const totalDiscount = totals?.discountNpr ?? sum((y) => y.discountNpr);
  const totalScholarship = totals?.scholarshipNpr ?? sum((y) => y.scholarshipNpr);
  const totalPaid = totals?.paidNpr ?? child.totalPaidNpr ?? sum((y) => y.paidNpr);
  const totalRemaining = totals?.outstandingNpr ?? child.feesDueNpr;
  const advance = totals?.advanceNpr ?? 0;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Fees · {child.fullName}</CardTitle>
        <p className="text-sm text-slate-500">
          Year-wise fee statement — total fee, amount paid and amount remaining.
        </p>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
          <div className="rounded-xl border border-slate-100 p-3">
            <p className="text-slate-500">Total fee</p>
            <p className="font-semibold text-slate-900">{money(totalCharged)}</p>
          </div>
          <div className="rounded-xl border border-slate-100 p-3">
            <p className="text-slate-500">Discount + scholarship</p>
            <p className="font-semibold text-violet-700">
              {money(totalDiscount + totalScholarship)}
            </p>
          </div>
          <div className="rounded-xl border border-slate-100 p-3">
            <p className="text-slate-500">Total paid</p>
            <p className="font-semibold text-emerald-700">{money(totalPaid)}</p>
          </div>
          <div className="rounded-xl border border-slate-100 p-3">
            <p className="text-slate-500">Total remaining</p>
            <p className="font-semibold text-rose-700">{money(totalRemaining)}</p>
          </div>
        </div>

        {years.length === 0 && !showUnassigned ? (
          <p className="text-sm text-slate-500">
            No fee records yet for this student.
          </p>
        ) : (
          <Table>
            <TableHead>
              <tr>
                <Th>Year</Th>
                <Th className="text-right">Total fee</Th>
                <Th className="text-right">Discount</Th>
                <Th className="text-right">Scholarship</Th>
                <Th className="text-right">Paid</Th>
                <Th className="text-right">Remaining</Th>
                <Th>Status</Th>
              </tr>
            </TableHead>
            <TableBody>
              {years.map((y) => (
                <tr key={y.programYear}>
                  <Td className="font-medium text-slate-800">
                    {y.label}
                    {y.scholarshipNote ? (
                      <p className="text-xs font-normal text-violet-600">
                        {y.scholarshipNote}
                      </p>
                    ) : null}
                  </Td>
                  <Td className="text-right">{money(y.chargedNpr)}</Td>
                  <Td className="text-right">{money(y.discountNpr)}</Td>
                  <Td className="text-right">{money(y.scholarshipNpr)}</Td>
                  <Td className="text-right text-emerald-700">
                    {money(y.paidNpr)}
                    {(y.advanceNpr ?? 0) > 0 ? (
                      <p className="text-xs text-slate-500">
                        incl. {money(y.advanceNpr)} advance
                      </p>
                    ) : null}
                  </Td>
                  <Td
                    className={
                      y.remainingNpr > 0
                        ? "text-right font-semibold text-rose-700"
                        : "text-right text-slate-500"
                    }
                  >
                    {money(y.remainingNpr)}
                  </Td>
                  <Td>
                    <Badge className={STATUS_STYLES[y.status]}>
                      {STATUS_LABELS[y.status] ?? y.status}
                    </Badge>
                  </Td>
                </tr>
              ))}
              {showUnassigned && unassigned ? (
                <tr>
                  <Td className="font-medium text-slate-800">
                    Other fees
                    <p className="text-xs font-normal text-slate-500">
                      Not assigned to a year
                    </p>
                  </Td>
                  <Td className="text-right">{money(unassigned.chargedNpr)}</Td>
                  <Td className="text-right">—</Td>
                  <Td className="text-right">—</Td>
                  <Td className="text-right text-emerald-700">
                    {money(unassigned.paidNpr)}
                  </Td>
                  <Td
                    className={
                      unassigned.remainingNpr > 0
                        ? "text-right font-semibold text-rose-700"
                        : "text-right text-slate-500"
                    }
                  >
                    {money(unassigned.remainingNpr)}
                  </Td>
                  <Td />
                </tr>
              ) : null}
              <tr className="bg-slate-50 font-semibold">
                <Td>Total</Td>
                <Td className="text-right">{money(totalCharged)}</Td>
                <Td className="text-right">{money(totalDiscount)}</Td>
                <Td className="text-right">{money(totalScholarship)}</Td>
                <Td className="text-right text-emerald-700">{money(totalPaid)}</Td>
                <Td className="text-right text-rose-700">{money(totalRemaining)}</Td>
                <Td />
              </tr>
            </TableBody>
          </Table>
        )}

        {advance > 0 ? (
          <p className="text-sm text-emerald-700">
            Advance / credit balance: {money(advance)} (paid beyond all dues).
          </p>
        ) : null}
        {child.securityDepositNpr ? (
          <p className="text-sm text-slate-600">
            Security deposit held: {money(child.securityDepositNpr)}
            {child.securityDepositRefundedNpr
              ? ` · refunded ${money(child.securityDepositRefundedNpr)}`
              : ""}
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
};
