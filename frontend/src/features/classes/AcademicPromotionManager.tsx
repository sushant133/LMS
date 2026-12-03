import { useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  DEFAULT_ACADEMIC_YEAR_BS,
  type AcademicPromotionPreview,
  type AcademicPromotionRecord,
  type BatchRecord,
  type YearRecord,
} from "@phit-erp/shared";
import { ArrowRight, GraduationCap, History, RotateCcw, Users } from "lucide-react";
import { toast } from "sonner";
import { EmptyState } from "components/shared/EmptyState";
import { FormField } from "components/shared/FormField";
import { PageHeader } from "components/shared/PageHeader";
import { Badge } from "components/ui/badge";
import { Button } from "components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "components/ui/card";
import { Input } from "components/ui/input";
import { Select } from "components/ui/select";
import { Table, TableBody, Td, Th, TableHead } from "components/ui/table";
import { useCanManageGrantedModule } from "hooks/useModuleAccess";
import { api, unwrap } from "lib/api";
import { queryClient } from "lib/queryClient";
import { parseErrorMessage } from "lib/utils";

const statusBadgeClass = (status: string): string => {
  if (status === "COMPLETED") return "bg-emerald-100 text-emerald-800";
  if (status === "ROLLED_BACK") return "bg-amber-100 text-amber-800";
  return "bg-slate-100 text-slate-700";
};

const summarizeGroups = (record: AcademicPromotionRecord): string =>
  record.groups
    .map(
      (group) =>
        `${group.batchName}: ${group.previousYearName} → ${group.newYearName} (${group.studentCount})`,
    )
    .join(" · ");

export const AcademicPromotionManager = () => {
  const canManage = useCanManageGrantedModule("academic-structure");
  const [academicSessionBs, setAcademicSessionBs] = useState(
    DEFAULT_ACADEMIC_YEAR_BS,
  );
  const [batchId, setBatchId] = useState("");
  const [yearId, setYearId] = useState("");
  const [remarks, setRemarks] = useState("");
  const [confirmOpen, setConfirmOpen] = useState(false);

  const batchesQuery = useQuery({
    queryKey: ["batches"],
    queryFn: () => unwrap<BatchRecord[]>(api.get("/academics/batches")),
  });
  const yearsQuery = useQuery({
    queryKey: ["years"],
    queryFn: () => unwrap<YearRecord[]>(api.get("/academics/years")),
  });

  const batches = useMemo(
    () =>
      (batchesQuery.data ?? [])
        .filter((batch) => batch.isActive !== false)
        .sort((a, b) => a.name.localeCompare(b.name)),
    [batchesQuery.data],
  );
  const years = useMemo(
    () =>
      (yearsQuery.data ?? [])
        .filter(
          (year) => String(year.batchId) === batchId && year.name !== "Ended",
        )
        .sort((a, b) => a.level - b.level),
    [yearsQuery.data, batchId],
  );

  const scopeReady = Boolean(batchId && yearId);

  const previewQuery = useQuery({
    queryKey: ["academic-promotion-preview", academicSessionBs, batchId, yearId],
    enabled: scopeReady,
    queryFn: () =>
      unwrap<AcademicPromotionPreview>(
        api.get("/academic-promotion/preview", {
          params: { academicSessionBs, batchId, yearId },
        }),
      ),
  });

  const historyQuery = useQuery({
    queryKey: ["academic-promotion-history"],
    queryFn: () =>
      unwrap<AcademicPromotionRecord[]>(api.get("/academic-promotion/history")),
  });

  // Promotion changes each student's year, which drives subjects, accounts, fees,
  // attendance, exams, portals and dashboards — refresh every cached query.
  const invalidateAll = () => queryClient.invalidateQueries();

  const executeMutation = useMutation({
    mutationFn: async () =>
      unwrap<{
        promotion: AcademicPromotionRecord;
        feeStructuresCreated: number;
        subjectsAllotted: number;
        notificationMessage: string;
      }>(
        api.post("/academic-promotion/execute", {
          academicSessionBs,
          batchId,
          yearId,
          remarks: remarks.trim() || undefined,
        }),
      ),
    onSuccess: async (result) => {
      const extras = [
        result.subjectsAllotted > 0
          ? `${result.subjectsAllotted} subject(s) allotted`
          : "",
        result.feeStructuresCreated > 0
          ? `${result.feeStructuresCreated} fee structure(s) created`
          : "",
      ].filter(Boolean);
      toast.success(
        [result.notificationMessage.replace(/\n/g, " · "), ...extras].join(" · "),
      );
      setConfirmOpen(false);
      setRemarks("");
      setYearId("");
      await invalidateAll();
    },
    onError: (error) => toast.error(parseErrorMessage(error)),
  });

  const rollbackMutation = useMutation({
    mutationFn: async (promotionId: string) =>
      unwrap<{ promotion: AcademicPromotionRecord; restoredStudents: number }>(
        api.post("/academic-promotion/rollback", { promotionId }),
      ),
    onSuccess: async (result) => {
      toast.success(
        `Promotion rolled back. ${result.restoredStudents} student(s) restored.`,
      );
      await invalidateAll();
    },
    onError: (error) => toast.error(parseErrorMessage(error)),
  });

  const preview = scopeReady ? previewQuery.data : undefined;
  const group = preview?.groups[0];
  const history = historyQuery.data ?? [];
  const selectedBatch = batches.find((batch) => batch._id === batchId);
  const selectedYear = years.find((year) => year._id === yearId);
  const isFinalYear = (preview?.groups ?? []).some((g) => g.outcome !== "PROMOTED");
  const passedOutCount = (preview?.groups ?? [])
    .filter((g) => g.outcome === "PASSED_OUT")
    .reduce((sum, g) => sum + g.studentCount, 0);
  const backCount = (preview?.groups ?? [])
    .filter((g) => g.outcome === "BACK")
    .reduce((sum, g) => sum + g.studentCount, 0);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Academic Promotion"
        description="Promote one batch and year at a time. 1st and 2nd year promote every student (running backlogs stay recorded). In the final year, students with no backlog pass out and students with backlog papers move to Back Students."
      />

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-xl">
            <GraduationCap className="h-5 w-5 text-brand-600" />
            Promote a Batch
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <FormField label="Academic Session (BS)">
              <Input
                value={academicSessionBs}
                onChange={(event) => setAcademicSessionBs(event.target.value)}
                placeholder="2083/2084"
              />
            </FormField>
            <FormField label="Batch">
              <Select
                value={batchId}
                onChange={(event) => {
                  setBatchId(event.target.value);
                  setYearId("");
                }}
              >
                <option value="">Select batch</option>
                {batches.map((batch) => (
                  <option key={batch._id} value={batch._id}>
                    {batch.name}
                  </option>
                ))}
              </Select>
            </FormField>
            <FormField label="Current Year">
              <Select
                value={yearId}
                onChange={(event) => setYearId(event.target.value)}
                disabled={!batchId}
              >
                <option value="">
                  {batchId ? "Select year" : "Select batch first"}
                </option>
                {years.map((year) => (
                  <option key={year._id} value={year._id}>
                    {year.name}
                  </option>
                ))}
              </Select>
            </FormField>
            <FormField label="Remarks (optional)">
              <Input
                value={remarks}
                onChange={(event) => setRemarks(event.target.value)}
                placeholder="End of year promotion"
                disabled={!canManage}
              />
            </FormField>
          </div>

          {!scopeReady ? (
            <p className="rounded-2xl border border-dashed border-slate-300 bg-slate-50 p-4 text-sm text-slate-600">
              Select a batch and its current year to see who will be promoted.
            </p>
          ) : previewQuery.isLoading ? (
            <p className="text-sm text-slate-500">Loading preview…</p>
          ) : previewQuery.isError ? (
            <p className="text-sm text-red-600">
              {parseErrorMessage(previewQuery.error)}
            </p>
          ) : preview ? (
            <div className="space-y-3">
              {preview.groups.map((g) => (
                <div
                  key={g.outcome}
                  className="flex flex-wrap items-center gap-3 rounded-2xl border border-slate-200 bg-white p-4"
                >
                  <Users className="h-5 w-5 text-brand-600" />
                  <span className="text-2xl font-semibold text-slate-900">
                    {g.studentCount}
                  </span>
                  <span className="text-sm text-slate-600">student(s)</span>
                  <span className="font-medium text-slate-900">
                    {g.previousYearName}
                  </span>
                  <ArrowRight className="h-4 w-4 text-slate-400" />
                  <Badge
                    className={
                      g.outcome === "BACK"
                        ? "bg-orange-100 text-orange-900"
                        : g.outcome === "PASSED_OUT"
                          ? "bg-amber-100 text-amber-800"
                          : "bg-emerald-100 text-emerald-800"
                    }
                  >
                    {g.newYearName}
                  </Badge>
                  {g.outcome === "BACK" ? (
                    <span className="text-sm text-slate-600">
                      · have running backlog papers; their backlogs become back papers
                    </span>
                  ) : null}
                  {g.outcome === "PROMOTED" && preview.nextYearSubjectCount !== undefined ? (
                    <span className="text-sm text-slate-600">
                      · {preview.nextYearSubjectCount} subject(s) in{" "}
                      {g.newYearName}
                      {preview.subjectsToAllot
                        ? ` (${preview.subjectsToAllot} will be allotted automatically)`
                        : ""}
                    </span>
                  ) : null}
                </div>
              ))}

              {preview.validationErrors.length > 0 ? (
                <div className="rounded-2xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">
                  <ul className="list-disc space-y-1 pl-5">
                    {preview.validationErrors.map((error) => (
                      <li key={error}>{error}</li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {preview.validationWarnings.length > 0 ? (
                <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
                  <ul className="list-disc space-y-1 pl-5">
                    {preview.validationWarnings.map((warning) => (
                      <li key={warning}>{warning}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          ) : null}

          {canManage ? (
            <Button
              type="button"
              size="lg"
              disabled={!preview?.canPromote || executeMutation.isPending}
              onClick={() => setConfirmOpen(true)}
            >
              {executeMutation.isPending
                ? "Promoting…"
                : isFinalYear
                  ? backCount > 0
                    ? "Pass Out / Move to Back"
                    : "Mark as Passed Out"
                  : "Promote All"}
            </Button>
          ) : (
            <p className="text-sm text-slate-500">
              Only Super Admin and Admin can execute promotions.
            </p>
          )}
        </CardContent>
      </Card>

      {confirmOpen && preview && group ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4">
          <Card className="w-full max-w-md shadow-2xl">
            <CardHeader>
              <CardTitle>Confirm Promotion</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              {isFinalYear ? (
                <p className="text-sm text-slate-600">
                  Final year of{" "}
                  <strong>{selectedBatch?.name ?? group.batchName}</strong> (
                  {selectedYear?.name ?? group.previousYearName}), session{" "}
                  <strong>{preview.academicSessionBs}</strong>:{" "}
                  <strong>{passedOutCount}</strong> student(s) with no backlog will
                  be listed under Passed Out Students
                  {backCount > 0 ? (
                    <>
                      , and <strong>{backCount}</strong> student(s) with backlog
                      papers will move to Back Students (their backlogs become back
                      papers)
                    </>
                  ) : null}
                  .
                </p>
              ) : (
                <p className="text-sm text-slate-600">
                  All <strong>{preview.totalStudents}</strong> student(s) of{" "}
                  <strong>{selectedBatch?.name ?? group.batchName}</strong> will move
                  from <strong>{selectedYear?.name ?? group.previousYearName}</strong>{" "}
                  to <strong>{group.newYearName}</strong> for session{" "}
                  <strong>{preview.academicSessionBs}</strong>, including students
                  with running backlogs. Their profile, accounts, attendance, exams
                  and subjects will switch to the new year; backlogs stay recorded
                  for the backlog exam.
                </p>
              )}
              <div className="flex justify-end gap-2">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setConfirmOpen(false)}
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  disabled={executeMutation.isPending}
                  onClick={() => void executeMutation.mutateAsync()}
                >
                  {executeMutation.isPending ? "Confirming…" : "Confirm"}
                </Button>
              </div>
            </CardContent>
          </Card>
        </div>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <History className="h-5 w-5" />
            Promotion History
          </CardTitle>
        </CardHeader>
        <CardContent>
          {history.length === 0 ? (
            <EmptyState
              title="No promotion history"
              description="Completed promotions will appear here."
            />
          ) : (
            <Table>
              <TableHead>
                <tr>
                  <Th>Date</Th>
                  <Th>Session</Th>
                  <Th>Promotion</Th>
                  <Th>Promoted By</Th>
                  <Th>Status</Th>
                  {canManage ? <Th></Th> : null}
                </tr>
              </TableHead>
              <TableBody>
                {history.map((item) => (
                  <tr key={item._id}>
                    <Td className="whitespace-nowrap">
                      {new Date(item.promotionDate).toLocaleString()}
                    </Td>
                    <Td>{item.academicSessionBs}</Td>
                    <Td className="max-w-xs text-sm text-slate-600">
                      {summarizeGroups(item)}
                      {item.remarks ? (
                        <p className="mt-1 text-xs text-slate-500">
                          Remarks: {item.remarks}
                        </p>
                      ) : null}
                    </Td>
                    <Td>{item.promotedByName}</Td>
                    <Td>
                      <Badge className={statusBadgeClass(item.status)}>
                        {item.status === "ROLLED_BACK" ? "ROLLED BACK" : item.status}
                      </Badge>
                      {item.rolledBackAt ? (
                        <p className="mt-1 text-xs text-slate-500">
                          {new Date(item.rolledBackAt).toLocaleString()}
                          {item.rolledBackByName ? ` by ${item.rolledBackByName}` : ""}
                        </p>
                      ) : null}
                    </Td>
                    {canManage ? (
                      <Td>
                        {item.status === "COMPLETED" ? (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={rollbackMutation.isPending}
                            onClick={() => {
                              const confirmed = window.confirm(
                                `Roll back this promotion (${summarizeGroups(item)})? ${item.totalStudents} student(s) will return to their previous year.`,
                              );
                              if (confirmed) {
                                void rollbackMutation.mutateAsync(item._id);
                              }
                            }}
                          >
                            <RotateCcw className="mr-1 h-4 w-4" />
                            Rollback
                          </Button>
                        ) : null}
                      </Td>
                    ) : null}
                  </tr>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
};
