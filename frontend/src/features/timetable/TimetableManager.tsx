import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  DAYS_OF_WEEK,
  TIMETABLE_BREAK_LABELS,
  TIMETABLE_ROOM_KINDS,
  TIMETABLE_SESSION_TYPES,
  timetableSlotSchema,
  type TimetableSlotInput,
} from "@phit-erp/shared";
import {
  Download,
  Image as ImageIcon,
  Plus,
  Printer,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { useAuth } from "features/auth/AuthProvider";
import { EmptyState } from "components/shared/EmptyState";
import { FormField } from "components/shared/FormField";
import { LoadingState } from "components/shared/LoadingState";
import { PageHeader } from "components/shared/PageHeader";
import { Badge } from "components/ui/badge";
import { Button } from "components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "components/ui/card";
import { Input } from "components/ui/input";
import { NumberInput } from "components/ui/number-input";
import { Select } from "components/ui/select";
import { useIsCollege } from "hooks/useInstitutionType";
import { useCanEditOrDeleteRecords, useIsGrantedAdmin } from "hooks/useModuleAccess";
import { useTeacherScope } from "hooks/useTeacherScope";
import { getAcademicLabels } from "lib/academicStructureUtils";
import { api, unwrap } from "lib/api";
import {
  formatPrintAddress,
  getPrintInstitutionBranding,
} from "lib/printBranding";
import {
  downloadImageFromElementById,
  downloadPdfFromElementById,
  printElementById,
} from "lib/printUtils";
import { queryClient } from "lib/queryClient";
import {
  filterSectionsByClass,
  filterSubjectsByClass,
  filterSubjectsByYear,
  filterYearsByBatch,
  type ScopeOption,
} from "lib/teacherScopeUtils";
import { cn, parseErrorMessage } from "lib/utils";

import { SESSION_COLORS, SESSION_LABELS } from "./timetableColors";
import { TimetablePrintView } from "./TimetablePrintView";
import {
  buildWeeklyMatrix,
  filterSlotsByView,
  idOf,
  nameOf,
  uniqueRooms,
  type PeriodColumn,
  type TimetableSlotRow,
} from "./timetableMatrixUtils";
import { StaffTimetablePanel } from "./StaffTimetablePanel";
import { WeeklyTimetableGrid } from "./WeeklyTimetableGrid";

type PeriodTimeEdit = {
  period: PeriodColumn;
  /** Academic group this table belongs to */
  batchId?: string;
  yearId?: string;
  classId?: string;
  sectionId?: string;
  academicYearBs: string;
  tableTitle: string;
};

type ViewMode = "group" | "mine" | "teacher" | "room" | "lab";

/**
 * Academic = class/batch teaching timetable. Staff = non-teaching duty roster.
 * They share nothing but the weekly layout, so they are separate sections
 * rather than another ViewMode on the academic grid.
 */
type TimetableSection = "academic" | "staff";

const SATURDAY_KEY = "phit-timetable-saturday-holiday";

const defaultSlot = (): TimetableSlotInput => ({
  classId: "",
  sectionId: "",
  batchId: "",
  yearId: "",
  dayOfWeek: 0,
  periodNumber: 1,
  subjectId: "",
  teacherId: "",
  room: "",
  startTime: "06:30",
  endTime: "07:20",
  academicYearBs: "2083/2084",
  sessionType: "THEORY",
  breakLabel: "",
  remarks: "",
  roomKind: undefined,
});

/** Program years only for weekly tables (exclude Ended). */
const isProgramYear = (year: ScopeOption & { level?: number; name?: string }) => {
  const name = (year.name ?? "").toLowerCase();
  if (name === "ended") return false;
  if (year.level != null && year.level >= 4) return false;
  return true;
};

export const TimetableManager = () => {
  const { user } = useAuth();
  const isAdmin = useIsGrantedAdmin("timetable");
  const canEditDelete = useCanEditOrDeleteRecords();
  const isTeacher =
    (user?.role === "TEACHER" ||
      (user?.secondaryRoles ?? []).includes("TEACHER")) &&
    !isAdmin;
  const isStudent = user?.role === "STUDENT";
  const canWrite = isAdmin || isTeacher;
  const isCollege = useIsCollege();
  const labels = getAcademicLabels(isCollege ? "COLLEGE" : "SCHOOL");
  const teacherScopeQuery = useTeacherScope(isTeacher);

  const [section, setSection] = useState<TimetableSection>("academic");
  const [form, setForm] = useState<TimetableSlotInput>(defaultSlot);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [activeYearId, setActiveYearId] = useState("");
  /** Filters & view → Year: show only this year's weekly table ("" = all years). */
  const [viewYearId, setViewYearId] = useState("");
  const [viewMode, setViewMode] = useState<ViewMode>(
    isTeacher ? "mine" : isStudent ? "group" : "group",
  );
  const [filterTeacherId, setFilterTeacherId] = useState("");
  const [filterRoom, setFilterRoom] = useState("");
  /** Change period column time (all days) */
  const [periodTimeEdit, setPeriodTimeEdit] = useState<PeriodTimeEdit | null>(
    null,
  );
  const [periodNewStart, setPeriodNewStart] = useState("");
  const [periodNewEnd, setPeriodNewEnd] = useState("");
  const [saturdayIsHoliday, setSaturdayIsHoliday] = useState(() => {
    try {
      const v = localStorage.getItem(SATURDAY_KEY);
      return v === null ? true : v === "1";
    } catch {
      return true;
    }
  });

  useEffect(() => {
    try {
      localStorage.setItem(SATURDAY_KEY, saturdayIsHoliday ? "1" : "0");
    } catch {
      /* ignore */
    }
  }, [saturdayIsHoliday]);

  const settingsQuery = useQuery({
    queryKey: ["settings"],
    queryFn: () =>
      unwrap<{
        schoolName?: string;
        schoolNameNp?: string;
        principalName?: string;
        academicYearBs?: string;
      }>(api.get("/settings")),
    enabled: !isStudent,
  });

  const classesQuery = useQuery({
    queryKey: ["classes"],
    queryFn: () => unwrap<ScopeOption[]>(api.get("/academics/classes")),
    enabled: canWrite && !isCollege && !isStudent,
  });
  const sectionsQuery = useQuery({
    queryKey: ["sections", form.classId],
    queryFn: () =>
      unwrap<ScopeOption[]>(
        api.get("/academics/sections", { params: { classId: form.classId } }),
      ),
    enabled: canWrite && !isCollege && Boolean(form.classId),
  });
  const batchesQuery = useQuery({
    queryKey: ["batches"],
    queryFn: () => unwrap<ScopeOption[]>(api.get("/academics/batches")),
    // Teachers use /teacher/scope for assigned batches
    enabled: isAdmin && isCollege,
  });
  const yearsQuery = useQuery({
    queryKey: ["years", form.batchId],
    queryFn: () =>
      unwrap<Array<ScopeOption & { level?: number; name?: string }>>(
        api.get("/academics/years", { params: { batchId: form.batchId } }),
      ),
    enabled: isAdmin && isCollege && Boolean(form.batchId),
  });
  const subjectsQuery = useQuery({
    queryKey: ["subjects"],
    queryFn: () => unwrap<ScopeOption[]>(api.get("/academics/subjects")),
    enabled: canWrite && !isStudent && !isTeacher,
  });
  const teachersQuery = useQuery({
    queryKey: ["teachers"],
    queryFn: () =>
      unwrap<Array<{ _id: string; user: { fullName: string } }>>(
        api.get("/teachers"),
      ),
    enabled: isAdmin || viewMode === "teacher",
  });

  /**
   * Teachers' batch/year lists come from their subject assignments, which promotion
   * does not move. Add every batch/year that has timetable slots, so a promoted
   * year's routine (e.g. 2nd Year after 1st → 2nd) is always selectable.
   */
  const teacherAllSlotsQuery = useQuery({
    queryKey: ["timetable", "teacher-all-groups"],
    queryFn: () => unwrap<TimetableSlotRow[]>(api.get("/timetable")),
    enabled: isTeacher && isCollege,
    staleTime: 60_000,
  });
  const slotGroupOptions = useMemo(() => {
    const batches = new Map<string, ScopeOption>();
    const years = new Map<string, ScopeOption & { level?: number }>();
    for (const slot of teacherAllSlotsQuery.data ?? []) {
      const bid = idOf(slot.batchId);
      const yid = idOf(slot.yearId);
      if (bid && !batches.has(bid)) {
        batches.set(bid, { _id: bid, name: nameOf(slot.batchId, "Batch") });
      }
      if (yid && !years.has(yid)) {
        const level =
          typeof slot.yearId === "object" && slot.yearId ? slot.yearId.level : undefined;
        years.set(yid, { _id: yid, name: nameOf(slot.yearId, "Year"), level, batchId: bid });
      }
    }
    return { batches: [...batches.values()], years: [...years.values()] };
  }, [teacherAllSlotsQuery.data]);

  const mergeOptions = <T extends ScopeOption & { level?: number }>(
    base: T[],
    extra: T[],
  ): T[] => {
    const byId = new Map<string, T>();
    for (const item of base) byId.set(item._id, item);
    for (const item of extra) {
      const existing = byId.get(item._id);
      if (!existing) byId.set(item._id, item);
      else if (existing.level == null && item.level != null) {
        byId.set(item._id, { ...existing, level: item.level });
      }
    }
    return [...byId.values()];
  };

  const primaryOptions: ScopeOption[] = isCollege
    ? isTeacher
      ? mergeOptions(
          teacherScopeQuery.data?.batches ?? batchesQuery.data ?? [],
          slotGroupOptions.batches,
        )
      : (batchesQuery.data ?? [])
    : isTeacher
      ? (teacherScopeQuery.data?.classes ?? [])
      : (classesQuery.data ?? []);

  const secondaryOptions = isCollege
    ? isTeacher
      ? mergeOptions(
          (teacherScopeQuery.data?.years ?? yearsQuery.data ?? []) as Array<
            ScopeOption & { level?: number }
          >,
          slotGroupOptions.years,
        )
      : (yearsQuery.data ?? [])
    : isTeacher
      ? (teacherScopeQuery.data?.sections ?? [])
      : (sectionsQuery.data ?? []);

  const subjects = isTeacher
    ? (teacherScopeQuery.data?.subjects ?? [])
    : (subjectsQuery.data ?? []);
  const teacherId = isTeacher
    ? (teacherScopeQuery.data?.scope.teacherId ?? "")
    : form.teacherId;

  const filteredSections = useMemo(
    () => filterSectionsByClass(secondaryOptions, form.classId ?? ""),
    [form.classId, secondaryOptions],
  );
  const filteredYears = useMemo(() => {
    const years = filterYearsByBatch(
      secondaryOptions as ScopeOption[],
      form.batchId ?? "",
    ) as Array<ScopeOption & { level?: number; name?: string }>;
    return years.filter(isProgramYear).sort((a, b) => (a.level ?? 0) - (b.level ?? 0));
  }, [form.batchId, secondaryOptions]);

  const formYearId = form.yearId || activeYearId;
  const filteredSubjects = useMemo(
    () =>
      isCollege
        ? filterSubjectsByYear(subjects, formYearId)
        : filterSubjectsByClass(subjects, form.classId ?? ""),
    [form.classId, formYearId, isCollege, subjects],
  );

  useEffect(() => {
    if (!isTeacher || !teacherScopeQuery.data) return;
    setForm((current) => ({
      ...current,
      teacherId: teacherScopeQuery.data!.scope.teacherId,
    }));
  }, [isTeacher, teacherScopeQuery.data]);

  const timetableParams = useMemo(() => {
    if (isStudent) return {};
    if (isCollege) {
      const params: Record<string, string> = {};
      if (form.batchId) params.batchId = form.batchId;
      if (viewMode === "mine") params.mineOnly = "1";
      if (viewMode === "teacher" && filterTeacherId) {
        params.teacherId = filterTeacherId;
      }
      if (viewMode === "room" && filterRoom) params.room = filterRoom;
      if (viewMode === "lab") params.labOnly = "1";
      return params;
    }
    const params: Record<string, string> = {};
    if (form.classId) params.classId = form.classId;
    if (form.sectionId) params.sectionId = form.sectionId;
    if (viewMode === "mine") params.mineOnly = "1";
    if (viewMode === "teacher" && filterTeacherId) {
      params.teacherId = filterTeacherId;
    }
    if (viewMode === "room" && filterRoom) params.room = filterRoom;
    if (viewMode === "lab") params.labOnly = "1";
    return params;
  }, [
    filterRoom,
    filterTeacherId,
    form.batchId,
    form.classId,
    form.sectionId,
    isCollege,
    isStudent,
    viewMode,
  ]);

  const timetableQuery = useQuery({
    queryKey: ["timetable", timetableParams, isStudent, isTeacher, viewMode],
    queryFn: () =>
      unwrap<TimetableSlotRow[]>(
        api.get("/timetable", {
          params: Object.keys(timetableParams).length
            ? timetableParams
            : undefined,
        }),
      ),
    enabled: isStudent || isAdmin || isTeacher,
  });

  const slots = timetableQuery.data ?? [];
  const mineTeacherId = teacherScopeQuery.data?.scope.teacherId ?? "";

  const tables = useMemo(() => {
    const scoped = filterSlotsByView(slots, {
      mode: viewMode === "group" ? "group" : viewMode,
      teacherId: filterTeacherId,
      room: filterRoom,
      mineTeacherId,
    });

    if (isCollege) {
      if (filteredYears.length > 0 && viewMode === "group") {
        const known = new Set(filteredYears.map((year) => year._id));
        const fromScope = filteredYears.map((year) => ({
          key: year._id,
          title: year.name || `Year ${year.level ?? ""}`,
          yearId: year._id,
          batchId: form.batchId ?? "",
          slots: scoped.filter((s) => idOf(s.yearId) === year._id),
        }));
        // Teachers' year list comes from their subject assignments, which are not
        // moved on promotion — still show any other year of this batch that has slots
        // (e.g. 2nd Year routine after a 1st → 2nd promotion).
        const extra = new Map<
          string,
          { key: string; title: string; yearId: string; batchId: string; slots: TimetableSlotRow[] }
        >();
        for (const slot of scoped) {
          const yid = idOf(slot.yearId);
          if (!yid || known.has(yid)) continue;
          if (form.batchId && idOf(slot.batchId) !== form.batchId) continue;
          const title = nameOf(slot.yearId, "Year");
          if (title.toLowerCase() === "ended") continue;
          const existing = extra.get(yid);
          if (existing) existing.slots.push(slot);
          else
            extra.set(yid, {
              key: yid,
              title,
              yearId: yid,
              batchId: form.batchId ?? "",
              slots: [slot],
            });
        }
        return [...fromScope, ...extra.values()];
      }
      const byYear = new Map<
        string,
        { title: string; yearId: string; batchId: string; slots: TimetableSlotRow[] }
      >();
      for (const slot of scoped) {
        const yid = idOf(slot.yearId) || "all";
        const title = nameOf(slot.yearId, "All years");
        if (title.toLowerCase() === "ended") continue;
        const existing = byYear.get(yid);
        if (existing) existing.slots.push(slot);
        else
          byYear.set(yid, {
            title,
            yearId: yid,
            batchId: idOf(slot.batchId) || form.batchId || "",
            slots: [slot],
          });
      }
      if (byYear.size === 0 && scoped.length === 0) {
        return filteredYears.map((year) => ({
          key: year._id,
          title: year.name || `Year ${year.level ?? ""}`,
          yearId: year._id,
          batchId: form.batchId ?? "",
          slots: [] as TimetableSlotRow[],
        }));
      }
      return Array.from(byYear.entries()).map(([key, value]) => ({
        key,
        ...value,
      }));
    }

    if (!form.classId || !form.sectionId) {
      return scoped.length
        ? [
            {
              key: "all",
              title: "Weekly timetable",
              yearId: "",
              batchId: "",
              slots: scoped,
            },
          ]
        : [];
    }
    return [
      {
        key: `${form.classId}-${form.sectionId}`,
        title: "Weekly timetable",
        yearId: form.sectionId ?? "",
        batchId: form.classId ?? "",
        slots: scoped.filter(
          (s) =>
            idOf(s.classId) === form.classId &&
            idOf(s.sectionId) === form.sectionId,
        ),
      },
    ];
  }, [
    filterRoom,
    filterTeacherId,
    filteredYears,
    form.batchId,
    form.classId,
    form.sectionId,
    isCollege,
    mineTeacherId,
    slots,
    viewMode,
  ]);

  const visibleTables = useMemo(
    () =>
      isCollege && viewYearId
        ? tables.filter((table) => table.yearId === viewYearId)
        : tables,
    [isCollege, tables, viewYearId],
  );

  const allRooms = useMemo(() => uniqueRooms(slots), [slots]);

  const saveMutation = useMutation({
    mutationFn: (payload: TimetableSlotInput) =>
      editingId
        ? unwrap(api.put(`/timetable/${editingId}`, payload))
        : unwrap(api.post("/timetable", payload)),
    onSuccess: async () => {
      toast.success(editingId ? "Timetable slot updated" : "Timetable slot saved");
      setEditingId(null);
      setShowForm(false);
      setForm((c) => ({
        ...defaultSlot(),
        batchId: c.batchId,
        yearId: activeYearId || c.yearId,
        classId: c.classId,
        sectionId: c.sectionId,
        academicYearBs: c.academicYearBs,
        teacherId: isTeacher ? teacherId : "",
      }));
      await queryClient.invalidateQueries({ queryKey: ["timetable"] });
    },
    onError: (error) => toast.error(parseErrorMessage(error)),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => unwrap(api.delete(`/timetable/${id}`)),
    onSuccess: async () => {
      toast.success("Timetable slot deleted");
      await queryClient.invalidateQueries({ queryKey: ["timetable"] });
    },
    onError: (error) => toast.error(parseErrorMessage(error)),
  });

  const deleteYearMutation = useMutation({
    mutationFn: async (slotIds: string[]) => {
      for (const id of slotIds) {
        await unwrap(api.delete(`/timetable/${id}`));
      }
    },
    onSuccess: async () => {
      toast.success("Year timetable cleared");
      await queryClient.invalidateQueries({ queryKey: ["timetable"] });
    },
    onError: (error) => toast.error(parseErrorMessage(error)),
  });

  const periodTimeMutation = useMutation({
    mutationFn: (payload: {
      academicYearBs: string;
      batchId?: string;
      yearId?: string;
      classId?: string;
      sectionId?: string;
      oldStartTime: string;
      oldEndTime: string;
      newStartTime: string;
      newEndTime: string;
    }) =>
      unwrap<{
        updatedCount: number;
        daysUpdated: number;
        newStartTime: string;
        newEndTime: string;
      }>(api.put("/timetable/period-times", payload)),
    onSuccess: async (data) => {
      toast.success(
        `Period time updated for ${data.updatedCount} slot(s) across ${data.daysUpdated} day(s) → ${data.newStartTime}–${data.newEndTime}`,
      );
      setPeriodTimeEdit(null);
      await queryClient.invalidateQueries({ queryKey: ["timetable"] });
    },
    onError: (error) => toast.error(parseErrorMessage(error)),
  });

  const openPeriodTimeEdit = (
    period: PeriodColumn,
    scope: {
      batchId?: string;
      yearId?: string;
      classId?: string;
      sectionId?: string;
      academicYearBs: string;
      tableTitle: string;
    },
  ) => {
    setPeriodTimeEdit({
      period,
      ...scope,
    });
    setPeriodNewStart(period.startTime);
    setPeriodNewEnd(period.endTime);
  };

  const submitPeriodTimeEdit = () => {
    if (!periodTimeEdit) return;
    const start = periodNewStart.trim();
    const end = periodNewEnd.trim();
    if (!/^\d{2}:\d{2}$/.test(start) || !/^\d{2}:\d{2}$/.test(end)) {
      toast.error("Times must be HH:MM (24-hour), e.g. 10:00 and 10:30");
      return;
    }
    const toMin = (t: string) => {
      const [h, m] = t.split(":").map(Number);
      return (h || 0) * 60 + (m || 0);
    };
    if (toMin(start) >= toMin(end)) {
      toast.error("End time must be after start time");
      return;
    }
    if (
      start === periodTimeEdit.period.startTime &&
      end === periodTimeEdit.period.endTime
    ) {
      toast.error("Change the start or end time first");
      return;
    }
    const label =
      periodTimeEdit.period.periodNumber >= 1 &&
      periodTimeEdit.period.periodNumber <= 12
        ? `P${periodTimeEdit.period.periodNumber}`
        : "this break/period";
    if (
      !window.confirm(
        `Change ${label} from ${periodTimeEdit.period.startTime}–${periodTimeEdit.period.endTime} to ${start}–${end} for ALL days in ${periodTimeEdit.tableTitle}?\n\nEvery cell in that column will use the new time.`,
      )
    ) {
      return;
    }
    periodTimeMutation.mutate({
      academicYearBs: periodTimeEdit.academicYearBs,
      batchId: periodTimeEdit.batchId || undefined,
      yearId: periodTimeEdit.yearId || undefined,
      classId: periodTimeEdit.classId || undefined,
      sectionId: periodTimeEdit.sectionId || undefined,
      oldStartTime: periodTimeEdit.period.startTime,
      oldEndTime: periodTimeEdit.period.endTime,
      newStartTime: start,
      newEndTime: end,
    });
  };

  const isBreak = form.sessionType === "BREAK" || form.sessionType === "HOLIDAY";
  /** Sports = play period: only session type, day, period, and times required */
  const isSports = form.sessionType === "SPORTS";
  const staffOptional = isBreak || isSports;

  const buildPayload = (): TimetableSlotInput => {
    const base: TimetableSlotInput = {
      dayOfWeek: form.dayOfWeek,
      // Breaks/holidays are time intervals only — period number is not a teaching period
      ...(isBreak
        ? {}
        : { periodNumber: form.periodNumber }),
      subjectId: staffOptional ? "" : form.subjectId,
      teacherId: staffOptional ? "" : isTeacher ? teacherId : form.teacherId,
      room: form.room?.trim() ? form.room : undefined,
      startTime: form.startTime,
      endTime: form.endTime,
      academicYearBs: form.academicYearBs,
      sessionType: form.sessionType ?? "THEORY",
      breakLabel: form.breakLabel ?? "",
      remarks: form.remarks ?? "",
      roomKind: form.roomKind,
    };
    if (isCollege) {
      return {
        ...base,
        batchId: form.batchId,
        yearId: form.yearId || activeYearId,
      };
    }
    return { ...base, classId: form.classId, sectionId: form.sectionId };
  };

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    if (!form.startTime?.trim() || !form.endTime?.trim()) {
      toast.error("Start time and end time are required");
      return;
    }
    if (isBreak) {
      const toMin = (t: string) => {
        const [h, m] = t.split(":").map(Number);
        return (h || 0) * 60 + (m || 0);
      };
      if (toMin(form.startTime) >= toMin(form.endTime)) {
        toast.error("Break end time must be after start time");
        return;
      }
    } else if (
      form.periodNumber == null ||
      form.periodNumber < 1 ||
      form.periodNumber > 12
    ) {
      toast.error(
        isSports
          ? "Period number (1–12) is required for Sports"
          : "Period number (1–12) is required for teaching slots",
      );
      return;
    } else if (!isSports) {
      // Normal teaching slots require subject and teacher
      if (!form.subjectId?.trim()) {
        toast.error("Subject is required");
        return;
      }
      if (!isTeacher && !form.teacherId?.trim()) {
        toast.error("Teacher is required");
        return;
      }
    }
    // Sports: subject & teacher not required — only type, day, period, times
    const payload = buildPayload();
    const parsed = timetableSlotSchema.safeParse(payload);
    if (!parsed.success) {
      toast.error(parsed.error.issues[0]?.message ?? "Validation failed");
      return;
    }
    saveMutation.mutate(parsed.data);
  };

  const canEditSlot = (slot: TimetableSlotRow): boolean => {
    if (isAdmin) return true;
    if (!isTeacher || !canWrite) return false;
    // Teachers may edit their own periods; breaks without teacher: admin only
    const slotTeacher = idOf(slot.teacherId);
    if (!slotTeacher) return false;
    return slotTeacher === teacherId;
  };

  const startEdit = (slot: TimetableSlotRow) => {
    if (!canWrite) {
      toast.error("You do not have permission to edit the timetable");
      return;
    }
    if (!canEditSlot(slot)) {
      toast.error("You can only edit your own periods");
      return;
    }
    setEditingId(slot._id);
    setShowForm(true);
    setActiveYearId(idOf(slot.yearId));
    setForm({
      classId: idOf(slot.classId),
      sectionId: idOf(slot.sectionId),
      batchId: idOf(slot.batchId) || form.batchId || "",
      yearId: idOf(slot.yearId),
      dayOfWeek: slot.dayOfWeek,
      periodNumber: slot.periodNumber,
      subjectId: idOf(slot.subjectId),
      teacherId: idOf(slot.teacherId),
      room: slot.room ?? "",
      startTime: slot.startTime,
      endTime: slot.endTime,
      academicYearBs: slot.academicYearBs || form.academicYearBs,
      sessionType: (slot.sessionType as TimetableSlotInput["sessionType"]) ?? "THEORY",
      breakLabel: slot.breakLabel ?? "",
      remarks: slot.remarks ?? "",
      roomKind: slot.roomKind as TimetableSlotInput["roomKind"],
    });
    toast.message("Edit period — update fields below and click Update slot");
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const handleDeleteSlot = (slot: TimetableSlotRow) => {
    if (!canEditSlot(slot)) {
      toast.error("You can only delete your own periods");
      return;
    }
    const label = nameOf(slot.subjectId, "this period");
    if (
      !window.confirm(
        `Delete ${label} (${slot.startTime}–${slot.endTime})? This cannot be undone.`,
      )
    ) {
      return;
    }
    deleteMutation.mutate(slot._id);
  };

  const startAddForYear = (yearId: string) => {
    setEditingId(null);
    setActiveYearId(yearId);
    setShowForm(true);
    setForm((c) => ({
      ...defaultSlot(),
      batchId: c.batchId,
      yearId,
      academicYearBs: c.academicYearBs,
      teacherId: isTeacher ? teacherId : "",
    }));
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const batchName =
    primaryOptions.find((b) => b._id === form.batchId)?.name ??
    nameOf(slots[0]?.batchId, "");

  const handlePrint = (printId: string) => {
    void printElementById(printId, "timetable-print");
  };

  const handlePdf = async (printId: string, title: string) => {
    try {
      toast.message("Generating PDF…");
      await downloadPdfFromElementById(printId, `${title}.pdf`);
      toast.success("PDF downloaded");
    } catch (error) {
      toast.error(
        parseErrorMessage(error) ||
          "Could not download PDF. Try Print → Save as PDF.",
      );
    }
  };

  const handleImage = async (printId: string, filename: string) => {
    try {
      toast.message("Generating image…");
      await downloadImageFromElementById(printId, `${filename}.png`);
      toast.success("Image downloaded");
    } catch (error) {
      toast.error(
        parseErrorMessage(error) ||
          "Could not download image. Try Print → Save as PDF.",
      );
    }
  };

  if (timetableQuery.isLoading && isStudent) {
    return <LoadingState />;
  }

  /** Students only ever see their own class timetable — no section switch. */
  const showSectionSwitch = !isStudent;
  const sectionSwitch = showSectionSwitch ? (
    <div className="flex flex-wrap gap-2">
      {(
        [
          ["academic", "Academic Timetable"],
          ["staff", "Staff Timetable"],
        ] as Array<[TimetableSection, string]>
      ).map(([key, label]) => (
        <Button
          key={key}
          type="button"
          size="sm"
          variant={section === key ? "default" : "outline"}
          className={cn(section === key && "bg-brand-600 hover:bg-brand-700")}
          onClick={() => setSection(key)}
        >
          {label}
        </Button>
      ))}
    </div>
  ) : null;

  if (section === "staff") {
    return (
      <div className="space-y-6">
        <PageHeader
          title="Timetable Management"
          description="Create a weekly staff duty timetable the same way as Academic Timetable — add periods, print, PDF, and image."
        />
        {sectionSwitch}
        <Card>
          <CardContent className="flex flex-wrap items-center gap-3 py-3">
            <label className="ml-auto flex items-center gap-2 text-sm text-slate-700">
              <input
                type="checkbox"
                checked={saturdayIsHoliday}
                onChange={(e) => setSaturdayIsHoliday(e.target.checked)}
              />
              Saturday is holiday
            </label>
          </CardContent>
        </Card>
        <StaffTimetablePanel
          academicYearBs={
            settingsQuery.data?.academicYearBs || form.academicYearBs
          }
          saturdayIsHoliday={saturdayIsHoliday}
          canWrite={isAdmin}
        />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title={isStudent || isTeacher ? "My Timetable" : "Timetable Management"}
        description={
          isStudent
            ? "Your weekly class schedule (Nepali college format)."
            : isTeacher
              ? "Your teaching periods and full year weekly matrices. Create/edit your own slots."
              : "Create periods as before; the weekly matrix updates automatically for print-ready display."
        }
      />

      {sectionSwitch}

      {/* Note + Saturday toggle */}
      <Card>
        <CardContent className="flex flex-wrap items-center gap-3 py-3">
          <span className="text-xs font-semibold uppercase tracking-wide text-slate-500">
            Note
          </span>
          {(Object.keys(SESSION_LABELS) as Array<keyof typeof SESSION_LABELS>).map(
            (key) => (
              <Badge
                key={key}
                className={`${SESSION_COLORS[key].badge} border ${SESSION_COLORS[key].border}`}
              >
                {SESSION_LABELS[key]}
              </Badge>
            ),
          )}
          <Badge className={`${SESSION_COLORS.HOLIDAY_ROW.badge} border`}>
            Saturday holiday
          </Badge>
          {!isStudent ? (
            <label className="ml-auto flex items-center gap-2 text-sm text-slate-700">
              <input
                type="checkbox"
                checked={saturdayIsHoliday}
                onChange={(e) => setSaturdayIsHoliday(e.target.checked)}
              />
              Saturday is holiday
            </label>
          ) : null}
        </CardContent>
      </Card>

      {/* Scope + view mode */}
      {!isStudent ? (
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-base">Filters & view</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
            {isCollege ? (
              <FormField label="Batch">
                <Select
                  value={form.batchId ?? ""}
                  onChange={(e) => {
                    setForm((c) => ({
                      ...c,
                      batchId: e.target.value,
                      yearId: "",
                      subjectId: "",
                    }));
                    setActiveYearId("");
                    setViewYearId("");
                  }}
                >
                  <option value="">Select batch</option>
                  {primaryOptions.map((item) => (
                    <option key={item._id} value={item._id}>
                      {item.name}
                    </option>
                  ))}
                </Select>
              </FormField>
            ) : null}
            {isCollege ? (
              <FormField label="Year">
                <Select
                  value={viewYearId}
                  onChange={(e) => setViewYearId(e.target.value)}
                  disabled={!form.batchId}
                >
                  <option value="">
                    {form.batchId ? "All years" : "Select batch first"}
                  </option>
                  {filteredYears.map((year) => (
                    <option key={year._id} value={year._id}>
                      {year.name || `Year ${year.level ?? ""}`}
                    </option>
                  ))}
                </Select>
              </FormField>
            ) : (
              <>
                <FormField label="Class">
                  <Select
                    value={form.classId ?? ""}
                    onChange={(e) =>
                      setForm((c) => ({
                        ...c,
                        classId: e.target.value,
                        sectionId: "",
                        subjectId: "",
                      }))
                    }
                  >
                    <option value="">Select class</option>
                    {primaryOptions.map((item) => (
                      <option key={item._id} value={item._id}>
                        {item.name}
                      </option>
                    ))}
                  </Select>
                </FormField>
                <FormField label="Section">
                  <Select
                    value={form.sectionId ?? ""}
                    onChange={(e) =>
                      setForm((c) => ({
                        ...c,
                        sectionId: e.target.value,
                        subjectId: "",
                      }))
                    }
                    disabled={!form.classId}
                  >
                    <option value="">Select section</option>
                    {filteredSections.map((item) => (
                      <option key={item._id} value={item._id}>
                        {item.name}
                      </option>
                    ))}
                  </Select>
                </FormField>
              </>
            )}
            <FormField label="Academic Year (BS)">
              <Input
                value={form.academicYearBs}
                onChange={(e) =>
                  setForm((c) => ({ ...c, academicYearBs: e.target.value }))
                }
              />
            </FormField>
            <FormField label="View mode">
              <Select
                value={viewMode}
                onChange={(e) => setViewMode(e.target.value as ViewMode)}
              >
                <option value="group">
                  {isCollege ? "By year (class timetable)" : "Class timetable"}
                </option>
                {isTeacher ? <option value="mine">My timetable only</option> : null}
                {isAdmin ? <option value="teacher">By teacher</option> : null}
                <option value="room">By classroom</option>
                <option value="lab">By laboratory</option>
              </Select>
            </FormField>
            {viewMode === "teacher" ? (
              <FormField label="Teacher">
                <Select
                  value={filterTeacherId}
                  onChange={(e) => setFilterTeacherId(e.target.value)}
                >
                  <option value="">All teachers</option>
                  {(teachersQuery.data ?? []).map((t) => (
                    <option key={t._id} value={t._id}>
                      {t.user.fullName}
                    </option>
                  ))}
                </Select>
              </FormField>
            ) : null}
            {viewMode === "room" ? (
              <FormField label="Room">
                <Select
                  value={filterRoom}
                  onChange={(e) => setFilterRoom(e.target.value)}
                >
                  <option value="">All rooms</option>
                  {allRooms.map((r) => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))}
                </Select>
              </FormField>
            ) : null}
          </CardContent>
        </Card>
      ) : null}

      {/* Add / Edit form */}
      {canWrite && showForm ? (
        <Card className="border-brand-200 shadow-md">
          <CardHeader className="flex flex-row items-center justify-between gap-2">
            <CardTitle>
              {editingId ? "Edit timetable slot" : "Add timetable slot"}
              {isCollege && (form.yearId || activeYearId)
                ? ` · ${
                    filteredYears.find(
                      (y) => y._id === (form.yearId || activeYearId),
                    )?.name ?? "Year"
                  }`
                : ""}
            </CardTitle>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                setShowForm(false);
                setEditingId(null);
              }}
            >
              Close
            </Button>
          </CardHeader>
          <CardContent>
            <form
              className="grid gap-4 md:grid-cols-2 xl:grid-cols-4"
              onSubmit={handleSubmit}
            >
              {isCollege ? (
                <FormField label="Year">
                  <Select
                    value={form.yearId || activeYearId}
                    onChange={(e) => {
                      setActiveYearId(e.target.value);
                      setForm((c) => ({
                        ...c,
                        yearId: e.target.value,
                        subjectId: "",
                      }));
                    }}
                  >
                    <option value="">Select year</option>
                    {filteredYears.map((item) => (
                      <option key={item._id} value={item._id}>
                        {item.name}
                      </option>
                    ))}
                  </Select>
                </FormField>
              ) : null}
              <FormField label="Session type">
                <Select
                  value={form.sessionType ?? "THEORY"}
                  onChange={(e) =>
                    setForm((c) => ({
                      ...c,
                      sessionType: e.target
                        .value as TimetableSlotInput["sessionType"],
                    }))
                  }
                >
                  {TIMETABLE_SESSION_TYPES.map((t) => (
                    <option key={t} value={t}>
                      {SESSION_LABELS[t] ?? t}
                    </option>
                  ))}
                </Select>
              </FormField>
              {isBreak ? (
                <FormField label="Break label">
                  <Select
                    value={form.breakLabel || ""}
                    onChange={(e) =>
                      setForm((c) => ({ ...c, breakLabel: e.target.value }))
                    }
                  >
                    <option value="">Select break</option>
                    {TIMETABLE_BREAK_LABELS.map((b) => (
                      <option key={b} value={b === "Custom" ? "" : b}>
                        {b}
                      </option>
                    ))}
                  </Select>
                </FormField>
              ) : isSports ? (
                <div className="flex items-end md:col-span-1">
                  <p className="pb-2 text-xs text-lime-800">
                    Sports: subject and teacher are not required.
                  </p>
                </div>
              ) : (
                <FormField label="Subject">
                  <Select
                    value={form.subjectId ?? ""}
                    onChange={(e) =>
                      setForm((c) => ({ ...c, subjectId: e.target.value }))
                    }
                  >
                    <option value="">Select subject</option>
                    {filteredSubjects.map((item) => (
                      <option key={item._id} value={item._id}>
                        {item.name}
                      </option>
                    ))}
                  </Select>
                </FormField>
              )}
              {isAdmin && !isBreak && !isSports ? (
                <FormField label="Teacher">
                  <Select
                    value={form.teacherId ?? ""}
                    onChange={(e) =>
                      setForm((c) => ({ ...c, teacherId: e.target.value }))
                    }
                  >
                    <option value="">Select teacher</option>
                    {(teachersQuery.data ?? []).map((teacher) => (
                      <option key={teacher._id} value={teacher._id}>
                        {teacher.user.fullName}
                      </option>
                    ))}
                  </Select>
                </FormField>
              ) : null}
              {isSports ? (
                <div className="md:col-span-2 rounded-lg border border-lime-200 bg-lime-50 px-3 py-2 text-xs text-lime-900">
                  Sports period: only set day, period, and start/end time.
                  Students play sports in this slot.
                </div>
              ) : null}
              <FormField label="Day">
                <Select
                  value={form.dayOfWeek}
                  onChange={(e) =>
                    setForm((c) => ({
                      ...c,
                      dayOfWeek: Number(e.target.value),
                    }))
                  }
                >
                  {DAYS_OF_WEEK.map((day, index) => (
                    <option key={day} value={index}>
                      {day}
                    </option>
                  ))}
                </Select>
              </FormField>
              {!isBreak ? (
                <FormField label="Period">
                  <NumberInput
                    min={1}
                    max={12}
                    value={form.periodNumber}
                    onChange={(e) =>
                      setForm((c) => ({
                        ...c,
                        periodNumber: e.target.valueAsNumber,
                      }))
                    }
                  />
                </FormField>
              ) : (
                <div className="flex items-end">
                  <p className="pb-2 text-xs text-slate-500">
                    Break is not a teaching period — only set the time interval.
                  </p>
                </div>
              )}
              <FormField label={isBreak ? "Break start time" : "Start time"}>
                <Input
                  type="time"
                  value={form.startTime}
                  required
                  onChange={(e) =>
                    setForm((c) => ({ ...c, startTime: e.target.value }))
                  }
                />
              </FormField>
              <FormField label={isBreak ? "Break end time" : "End time"}>
                <Input
                  type="time"
                  value={form.endTime}
                  required
                  onChange={(e) =>
                    setForm((c) => ({ ...c, endTime: e.target.value }))
                  }
                />
              </FormField>
              <FormField label="Room / Lab">
                <Input
                  value={form.room ?? ""}
                  onChange={(e) =>
                    setForm((c) => ({ ...c, room: e.target.value }))
                  }
                  placeholder="e.g. Room 204 or Computer Lab"
                />
              </FormField>
              <FormField label="Room kind">
                <Select
                  value={form.roomKind ?? ""}
                  onChange={(e) =>
                    setForm((c) => ({
                      ...c,
                      roomKind: (e.target.value ||
                        undefined) as TimetableSlotInput["roomKind"],
                    }))
                  }
                >
                  <option value="">Auto / not set</option>
                  {TIMETABLE_ROOM_KINDS.map((k) => (
                    <option key={k} value={k}>
                      {k}
                    </option>
                  ))}
                </Select>
              </FormField>
              <FormField label="Remarks">
                <Input
                  value={form.remarks ?? ""}
                  onChange={(e) =>
                    setForm((c) => ({ ...c, remarks: e.target.value }))
                  }
                />
              </FormField>
              <div className="md:col-span-2 xl:col-span-4 flex flex-wrap justify-end gap-2">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setShowForm(false);
                    setEditingId(null);
                  }}
                >
                  Cancel
                </Button>
                <Button type="submit" disabled={saveMutation.isPending}>
                  {editingId ? "Update slot" : "Save slot"}
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      ) : null}

      {/* Weekly matrices */}
      {timetableQuery.isLoading ? (
        <LoadingState />
      ) : isStudent ? (
        <StudentMatrix
          slots={slots}
          saturdayIsHoliday={saturdayIsHoliday}
          settings={settingsQuery.data}
          academicYearBs={form.academicYearBs}
          onPrint={handlePrint}
          onPdf={handlePdf}
          onImage={handleImage}
        />
      ) : isCollege && !form.batchId && viewMode === "group" ? (
        <EmptyState
          title="Select a batch"
          description="Choose a batch to view weekly timetables for each program year."
        />
      ) : !isCollege &&
        (!form.classId || !form.sectionId) &&
        viewMode === "group" ? (
        <EmptyState
          title={`Select ${labels.primary.toLowerCase()} and ${labels.secondary.toLowerCase()}`}
          description="Then view the weekly matrix."
        />
      ) : (
        <div className="space-y-6">
          {visibleTables.length === 0 && viewYearId ? (
            <EmptyState
              title="No timetable for this year"
              description="No periods are scheduled for the selected year in this view."
            />
          ) : null}
          {visibleTables.map((table) => {
            const matrix = buildWeeklyMatrix(table.slots, { saturdayIsHoliday });
            const printId = `timetable-print-${table.key}`;
            const viewTitle =
              viewMode === "mine"
                ? "My teaching timetable"
                : viewMode === "teacher"
                  ? `Teacher: ${
                      (teachersQuery.data ?? []).find(
                        (t) => t._id === filterTeacherId,
                      )?.user.fullName ?? "All"
                    }`
                  : viewMode === "room"
                    ? `Room: ${filterRoom || "All"}`
                    : viewMode === "lab"
                      ? "Laboratory timetable"
                      : isCollege
                        ? `${batchName} · ${table.title}`
                        : table.title;

            return (
              <Card key={table.key} className="border-slate-200">
                <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
                  <div>
                    <CardTitle className="text-lg">{viewTitle}</CardTitle>
                    <p className="text-xs text-slate-500">
                      {table.slots.length} period
                      {table.slots.length === 1 ? "" : "s"} · Matrix generated
                      from existing slots · Click a cell to edit
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      className="no-print"
                      onClick={() => handlePrint(printId)}
                    >
                      <Printer className="mr-1.5 h-4 w-4" />
                      Print
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      className="no-print"
                      onClick={() =>
                        void handlePdf(printId, `timetable-${table.key}`)
                      }
                    >
                      <Download className="mr-1.5 h-4 w-4" />
                      PDF
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      className="no-print"
                      onClick={() =>
                        void handleImage(printId, `timetable-${table.key}`)
                      }
                    >
                      <ImageIcon className="mr-1.5 h-4 w-4" />
                      Image
                    </Button>
                    {canWrite && viewMode === "group" ? (
                      <Button
                        size="sm"
                        className="no-print"
                        onClick={() => {
                          if (isCollege) {
                            startAddForYear(table.yearId);
                            return;
                          }
                          setEditingId(null);
                          setShowForm(true);
                        }}
                      >
                        <Plus className="mr-1.5 h-4 w-4" />
                        Add period
                      </Button>
                    ) : null}
                    {canEditDelete && table.slots.length > 0 && viewMode === "group" ? (
                      <Button
                        size="sm"
                        variant="outline"
                        className="no-print text-rose-700 border-rose-200"
                        disabled={deleteYearMutation.isPending}
                        onClick={() => {
                          if (
                            !window.confirm(
                              `Delete all ${table.slots.length} slots for ${table.title}?`,
                            )
                          ) {
                            return;
                          }
                          deleteYearMutation.mutate(
                            table.slots.map((s) => s._id),
                          );
                        }}
                      >
                        <Trash2 className="mr-1.5 h-4 w-4" />
                        Clear
                      </Button>
                    ) : null}
                  </div>
                </CardHeader>
                <CardContent className="space-y-4">
                  {table.slots.length === 0 ? (
                    <p className="text-sm text-slate-500">
                      No periods scheduled yet.
                      {canWrite
                        ? " Use Add period — the weekly matrix builds automatically."
                        : ""}
                    </p>
                  ) : (
                    <WeeklyTimetableGrid
                      matrix={matrix}
                      onEditSlot={canEditDelete ? startEdit : undefined}
                      onDeleteSlot={canEditDelete ? handleDeleteSlot : undefined}
                      onChangePeriodTime={
                        isAdmin && viewMode === "group"
                          ? (period) =>
                              openPeriodTimeEdit(period, {
                                batchId: isCollege
                                  ? form.batchId || table.batchId
                                  : undefined,
                                yearId: isCollege
                                  ? table.yearId
                                  : undefined,
                                classId: !isCollege
                                  ? form.classId
                                  : undefined,
                                sectionId: !isCollege
                                  ? form.sectionId
                                  : undefined,
                                academicYearBs: form.academicYearBs,
                                tableTitle: viewTitle,
                              })
                          : undefined
                      }
                    />
                  )}
                  <TimetablePrintView
                    printId={printId}
                    matrix={matrix}
                    meta={{
                      collegeName:
                        settingsQuery.data?.schoolName ||
                        getPrintInstitutionBranding().name ||
                        "College",
                      collegeNameNp: settingsQuery.data?.schoolNameNp,
                      collegeAddress:
                        formatPrintAddress(
                          (
                            settingsQuery.data as
                              | { address?: Parameters<typeof formatPrintAddress>[0] }
                              | undefined
                          )?.address,
                        ) || getPrintInstitutionBranding().address,
                      principalName: settingsQuery.data?.principalName,
                      batchName: isCollege ? batchName : undefined,
                      yearName: isCollege ? table.title : undefined,
                      className: !isCollege
                        ? nameOf(
                            primaryOptions.find((c) => c._id === form.classId),
                            form.classId ?? "",
                          )
                        : undefined,
                      sectionName: !isCollege
                        ? nameOf(
                            filteredSections.find(
                              (s) => s._id === form.sectionId,
                            ),
                            form.sectionId ?? "",
                          )
                        : undefined,
                      academicYearBs: form.academicYearBs,
                      // Group view: batch / year (or class / section) are already in the
                      // details line — repeating them as a title printed them twice.
                      viewTitle: viewMode === "group" ? "" : viewTitle,
                    }}
                  />
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      {/* Change period column time (all days of the week) */}
      {periodTimeEdit ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="period-time-edit-title"
        >
          <Card className="w-full max-w-md shadow-xl">
            <CardHeader>
              <CardTitle id="period-time-edit-title" className="text-lg">
                Change period time (all days)
              </CardTitle>
              <p className="text-sm text-slate-500">
                {periodTimeEdit.tableTitle}
                {" · "}
                {periodTimeEdit.period.periodNumber >= 1 &&
                periodTimeEdit.period.periodNumber <= 12
                  ? `P${periodTimeEdit.period.periodNumber}`
                  : "Break / interval"}
                {" · "}
                Current: {periodTimeEdit.period.startTime}–
                {periodTimeEdit.period.endTime}
              </p>
              <p className="text-xs text-slate-500">
                This updates every weekday that uses this period column so the
                full week stays aligned.
              </p>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="grid grid-cols-2 gap-3">
                <FormField label="New start (HH:MM)">
                  <Input
                    type="time"
                    value={periodNewStart}
                    onChange={(e) => setPeriodNewStart(e.target.value)}
                  />
                </FormField>
                <FormField label="New end (HH:MM)">
                  <Input
                    type="time"
                    value={periodNewEnd}
                    onChange={(e) => setPeriodNewEnd(e.target.value)}
                  />
                </FormField>
              </div>
              <div className="flex flex-wrap justify-end gap-2">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setPeriodTimeEdit(null)}
                  disabled={periodTimeMutation.isPending}
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  onClick={submitPeriodTimeEdit}
                  disabled={periodTimeMutation.isPending}
                >
                  {periodTimeMutation.isPending
                    ? "Updating…"
                    : "Update all days"}
                </Button>
              </div>
            </CardContent>
          </Card>
        </div>
      ) : null}
    </div>
  );
};

const StudentMatrix = ({
  slots,
  saturdayIsHoliday,
  settings,
  academicYearBs,
  onPrint,
  onPdf,
  onImage,
}: {
  slots: TimetableSlotRow[];
  saturdayIsHoliday: boolean;
  settings?: {
    schoolName?: string;
    schoolNameNp?: string;
    principalName?: string;
  };
  academicYearBs: string;
  onPrint: (id: string) => void;
  onPdf: (id: string, title: string) => Promise<void>;
  onImage: (id: string, filename: string) => Promise<void>;
}) => {
  const matrix = buildWeeklyMatrix(slots, { saturdayIsHoliday });
  const printId = "timetable-print-student";
  const yearName = nameOf(slots[0]?.yearId, "");
  const batchName = nameOf(slots[0]?.batchId, "");

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
        <div>
          <CardTitle>My weekly timetable</CardTitle>
          <p className="text-sm text-slate-600">
            Schedule for your enrolled year only.
          </p>
        </div>
        <div className="flex flex-wrap gap-2 no-print">
          <Button size="sm" variant="outline" onClick={() => onPrint(printId)}>
            <Printer className="mr-1.5 h-4 w-4" />
            Print
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => void onPdf(printId, "my-timetable")}
          >
            <Download className="mr-1.5 h-4 w-4" />
            PDF
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => void onImage(printId, "my-timetable")}
          >
            <ImageIcon className="mr-1.5 h-4 w-4" />
            Image
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {slots.length === 0 ? (
          <EmptyState
            title="No timetable yet"
            description="Your year timetable has not been published. Contact the college office."
          />
        ) : (
          <WeeklyTimetableGrid matrix={matrix} />
        )}
        <TimetablePrintView
          printId={printId}
          matrix={matrix}
          meta={{
            collegeName:
              settings?.schoolName ||
              getPrintInstitutionBranding().name ||
              "College",
            collegeNameNp: settings?.schoolNameNp,
            collegeAddress:
              formatPrintAddress(
                (settings as { address?: Parameters<typeof formatPrintAddress>[0] } | undefined)
                  ?.address,
              ) || getPrintInstitutionBranding().address,
            principalName: settings?.principalName,
            batchName,
            yearName,
            academicYearBs,
            viewTitle: "Student weekly timetable",
          }}
        />
      </CardContent>
    </Card>
  );
};

