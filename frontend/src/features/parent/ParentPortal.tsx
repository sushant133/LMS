import { useQuery } from "@tanstack/react-query";
import type { ParentPortalResponse } from "@phit-erp/shared";
import { EmptyState } from "components/shared/EmptyState";
import { LoadingState } from "components/shared/LoadingState";
import { PageHeader } from "components/shared/PageHeader";
import { StudentNameLink } from "components/shared/StudentNameLink";
import { Badge } from "components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "components/ui/card";
import { FieldDutyPortalPanel } from "features/attendance/FieldDutyPortalPanel";
import { ParentAttendancePanel } from "features/parent/ParentAttendancePanel";
import { ParentFeesPanel } from "features/parent/ParentFeesPanel";
import { useIsCollege } from "hooks/useInstitutionType";
import { useParentPortalAccess } from "hooks/useParentPortalAccess";
import { api, unwrap } from "lib/api";
import { formatCurrencyNpr, parseErrorMessage } from "lib/utils";

export const ParentPortal = () => {
  const isCollege = useIsCollege();
  const primaryLabel = isCollege ? "Batch" : "Class";
  const secondaryLabel = isCollege ? "Year" : "Section";
  const { isModuleEnabled } = useParentPortalAccess();

  const portalQuery = useQuery({
    queryKey: ["parent-portal"],
    queryFn: () => unwrap<ParentPortalResponse>(api.get("/parent/portal")),
  });

  const data = portalQuery.data;
  const children = data?.children ?? [];
  const access = data?.portalAccess;
  const can = (key: Parameters<typeof isModuleEnabled>[0]) => {
    if (access && typeof access[key] === "boolean") {
      return access[key] !== false;
    }
    return isModuleEnabled(key);
  };

  const showOverview = can("overview");
  const showAttendance = can("attendance");
  const showFees = can("fees");
  const showHomework = can("homework");
  const showField = can("field-attendance");
  const showNotifications = can("notifications");

  if (portalQuery.isLoading) {
    return <LoadingState />;
  }

  if (portalQuery.isError) {
    return (
      <div className="space-y-6">
        <PageHeader
          title="Parent Portal"
          description="View your children's attendance, fees, assignments, and college alerts."
        />
        <EmptyState
          title="Could not load parent portal"
          description={
            parseErrorMessage(portalQuery.error) ||
            "Please try again, or contact the college administrator if this continues."
          }
        />
      </div>
    );
  }

  if (
    !showOverview &&
    !showAttendance &&
    !showHomework &&
    !showNotifications &&
    !showField
  ) {
    return (
      <div className="space-y-6">
        <PageHeader
          title="Parent Portal"
          description="Your parent portal access is limited by the college administrator."
        />
        <EmptyState
          title="No portal sections available"
          description="The administrator has not enabled any parent portal sections for this college. Please contact the office."
        />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Parent Portal"
        description="View your children's classroom and field attendance, fees, assignments, and college alerts."
      />

      {showOverview ? (
        children.length === 0 ? (
          <EmptyState
            title="No children linked yet"
            description="Ask the college administrator to link your account to your child's student profile under Parent Links. Once linked, attendance, fees, and assignments will appear here."
          />
        ) : (
          <div className="grid gap-4 md:grid-cols-2">
            {children.map((child) => (
              <Card key={child.studentId}>
                <CardHeader>
                  <CardTitle>
                    <StudentNameLink
                      studentId={child.studentId}
                      name={child.fullName}
                    />
                  </CardTitle>
                  <p className="text-sm text-slate-500">
                    {primaryLabel} {child.className} · {secondaryLabel}{" "}
                    {child.sectionName} · Roll {child.rollNumber}
                  </p>
                </CardHeader>
                <CardContent className="space-y-3 text-sm">
                  <div className="grid grid-cols-2 gap-3">
                    {showAttendance ? (
                      <div>
                        <p className="text-slate-500">Attendance</p>
                        <p className="font-semibold">{child.attendanceRate}%</p>
                      </div>
                    ) : null}
                    {showFees ? (
                      <>
                        <div>
                          <p className="text-slate-500">Fees remaining</p>
                          <p className="font-semibold text-rose-700">
                            {formatCurrencyNpr(child.feesDueNpr)}
                          </p>
                        </div>
                        {(child as { securityDepositNpr?: number })
                          .securityDepositNpr ? (
                          <div>
                            <p className="text-slate-500">
                              Security deposit held
                            </p>
                            <p className="font-semibold text-slate-800">
                              {formatCurrencyNpr(
                                (child as { securityDepositNpr?: number })
                                  .securityDepositNpr ?? 0,
                              )}
                            </p>
                          </div>
                        ) : null}
                        <div>
                          <p className="text-slate-500">Total paid</p>
                          <p className="font-semibold text-emerald-700">
                            {formatCurrencyNpr(
                              (child as { totalPaidNpr?: number }).totalPaidNpr ??
                                0,
                            )}
                          </p>
                        </div>
                        <div>
                          <p className="text-slate-500">Scholarship</p>
                          <p className="font-semibold text-violet-700">
                            {formatCurrencyNpr(
                              (child as { totalScholarshipNpr?: number })
                                .totalScholarshipNpr ?? 0,
                            )}
                          </p>
                        </div>
                      </>
                    ) : null}
                    {showHomework ? (
                      <div>
                        <p className="text-slate-500">Pending assignments</p>
                        <p className="font-semibold">{child.pendingHomework}</p>
                      </div>
                    ) : null}
                    <div>
                      <p className="text-slate-500">Relationship</p>
                      <p className="font-semibold">{child.relationship}</p>
                    </div>
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>
        )
      ) : null}

      {showOverview && showFees
        ? children.map((child) => (
            <ParentFeesPanel key={`fees-${child.studentId}`} child={child} />
          ))
        : null}

      {showAttendance ? <ParentAttendancePanel embedded /> : null}

      {showField
        ? children.map((child) => (
            <FieldDutyPortalPanel
              key={`field-${child.studentId}`}
              studentId={child.studentId}
              title={`Field Attendance · ${child.fullName}`}
            />
          ))
        : null}

      {showNotifications ? (
        <Card>
          <CardHeader>
            <CardTitle>Recent notifications</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {(data?.recentNotifications ?? []).length === 0 ? (
              <p className="text-sm text-slate-500">No notifications yet.</p>
            ) : (
              (data?.recentNotifications ?? []).map((n) => (
                <div
                  key={n._id}
                  className="rounded-xl border border-slate-100 p-3"
                >
                  <div className="flex items-center justify-between gap-2">
                    <p className="font-medium">{n.title}</p>
                    <Badge>{n.type}</Badge>
                  </div>
                  <p className="mt-1 text-sm text-slate-600">{n.message}</p>
                </div>
              ))
            )}
          </CardContent>
        </Card>
      ) : null}

      {showHomework ? (
        <Card>
          <CardHeader>
            <CardTitle>Upcoming assignments</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {(data?.upcomingHomework ?? []).length === 0 ? (
              <p className="text-sm text-slate-500">
                No upcoming assignments for your linked children.
              </p>
            ) : (
              (data?.upcomingHomework ?? []).map((hw) => (
                <div
                  key={hw._id}
                  className="rounded-xl border border-slate-100 p-3"
                >
                  <p className="font-medium">{hw.title}</p>
                  <p className="text-sm text-slate-600">{hw.description}</p>
                  {hw.dueDateBs ? (
                    <p className="mt-1 text-xs text-slate-500">
                      Due {hw.dueDateBs}
                    </p>
                  ) : null}
                </div>
              ))
            )}
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
};
