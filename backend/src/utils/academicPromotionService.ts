import type { ClientSession, Types } from "mongoose";
import type {
  AcademicPromotionGroupSummary,
  AcademicPromotionPaperSnapshot,
  AcademicPromotionPreview,
  AcademicPromotionRecord,
  AcademicPromotionStudentSnapshot,
  StudentAcademicStatus
} from "@phit-erp/shared";
import { DEFAULT_ACADEMIC_YEAR_BS, NON_PROMOTABLE_STUDENT_STATUSES } from "@phit-erp/shared";
import { AcademicPromotion } from "../models/AcademicPromotion.js";
import { Batch } from "../models/Batch.js";
import { FeeStructure } from "../models/FeeStructure.js";
import { MasterSubject } from "../models/MasterSubject.js";
import { Student } from "../models/Student.js";
import { Subject } from "../models/Subject.js";
import { Year } from "../models/Year.js";
import { ApiError } from "./apiError.js";
import { provisionSubjectsForBatch } from "./masterSubjectProvisioning.js";
import { getTodayBs } from "./nepaliDate.js";
import { getSessionOption, withTransaction } from "./transaction.js";

type ObjectIdLike = Types.ObjectId | string;

interface BuildPreviewOptions {
  schoolId: ObjectIdLike;
  academicSessionBs?: string;
  batchId?: string;
  yearId?: string;
}

interface ExecutePromotionOptions {
  schoolId: ObjectIdLike;
  academicSessionBs: string;
  batchId: string;
  yearId: string;
  promotedBy: ObjectIdLike;
  promotedByName: string;
  remarks?: string;
}

interface RollbackPromotionOptions {
  schoolId: ObjectIdLike;
  promotionId?: string;
  rolledBackBy: ObjectIdLike;
  rolledBackByName: string;
  remarks?: string;
}

const asString = (value: unknown): string => {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "object" && value !== null && "toString" in value) {
    return String((value as { toString(): string }).toString());
  }
  return String(value);
};

const resolveAcademicStatus = (status?: string | null): StudentAcademicStatus => {
  if (!status || status === "ACTIVE") {
    return "ACTIVE";
  }
  if ((NON_PROMOTABLE_STUDENT_STATUSES as readonly string[]).includes(status)) {
    return status as StudentAcademicStatus;
  }
  return "ACTIVE";
};

type PaperLike = { subjectName?: string | null; subjectCode?: string | null; programYear?: number | null };

const toPaperSnapshots = (papers?: PaperLike[] | null): AcademicPromotionPaperSnapshot[] =>
  (papers ?? [])
    .filter((p) => p && String(p.subjectName ?? "").trim())
    .map((p) => ({
      subjectName: String(p.subjectName).trim(),
      subjectCode: String(p.subjectCode ?? "").trim(),
      programYear: Number(p.programYear) || 1
    }));

/** Union of two paper lists (same subject + year counted once). */
const mergePapers = (
  a: AcademicPromotionPaperSnapshot[],
  b: AcademicPromotionPaperSnapshot[]
): AcademicPromotionPaperSnapshot[] => {
  const seen = new Set<string>();
  const out: AcademicPromotionPaperSnapshot[] = [];
  for (const paper of [...a, ...b]) {
    const key = `${paper.subjectName.toLowerCase()}|${(paper.subjectCode ?? "").toLowerCase()}|${paper.programYear}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(paper);
  }
  return out;
};

const serializePromotion = (doc: {
  _id: { toString(): string };
  schoolId: { toString(): string };
  academicSessionBs: string;
  batchId?: { toString(): string } | null;
  yearId?: { toString(): string } | null;
  promotionDate: Date;
  promotedBy: { toString(): string };
  promotedByName: string;
  remarks?: string | null;
  status: string;
  totalStudents: number;
  groups: AcademicPromotionGroupSummary[];
  rolledBackAt?: Date | null;
  rolledBackBy?: { toString(): string } | null;
  rolledBackByName?: string | null;
  rollbackRemarks?: string | null;
  createdAt?: Date;
  updatedAt?: Date;
  toObject?: () => Record<string, unknown>;
}): AcademicPromotionRecord => {
  const raw = typeof doc.toObject === "function" ? doc.toObject() : doc;
  const groups = (raw.groups as AcademicPromotionGroupSummary[] | undefined) ?? doc.groups ?? [];

  return {
    _id: asString(doc._id),
    schoolId: asString(doc.schoolId),
    academicSessionBs: doc.academicSessionBs,
    batchId: doc.batchId ? asString(doc.batchId) : undefined,
    yearId: doc.yearId ? asString(doc.yearId) : undefined,
    promotionDate: (doc.promotionDate ?? new Date()).toISOString(),
    promotedBy: asString(doc.promotedBy),
    promotedByName: doc.promotedByName,
    remarks: doc.remarks ?? undefined,
    status: doc.status as AcademicPromotionRecord["status"],
    totalStudents: doc.totalStudents,
    groups: groups.map((group) => ({
      ...group,
      batchId: asString(group.batchId as unknown as ObjectIdLike),
      previousYearId: group.previousYearId ? asString(group.previousYearId as unknown as ObjectIdLike) : undefined,
      newYearId: group.newYearId ? asString(group.newYearId as unknown as ObjectIdLike) : undefined,
      students: (group.students ?? []).map((student) => ({
        ...student,
        studentId: asString(student.studentId as unknown as ObjectIdLike),
        batchId: asString(student.batchId as unknown as ObjectIdLike),
        previousYearId: student.previousYearId
          ? asString(student.previousYearId as unknown as ObjectIdLike)
          : undefined,
        newYearId: student.newYearId ? asString(student.newYearId as unknown as ObjectIdLike) : undefined
      }))
    })),
    rolledBackAt: doc.rolledBackAt ? doc.rolledBackAt.toISOString() : undefined,
    rolledBackBy: doc.rolledBackBy ? asString(doc.rolledBackBy) : undefined,
    rolledBackByName: doc.rolledBackByName ?? undefined,
    rollbackRemarks: doc.rollbackRemarks ?? undefined,
    createdAt: doc.createdAt?.toISOString?.() ?? (doc.createdAt as unknown as string | undefined),
    updatedAt: doc.updatedAt?.toISOString?.() ?? (doc.updatedAt as unknown as string | undefined)
  };
};

const buildGroupsFromStudents = (params: {
  students: Array<{
    _id: { toString(): string };
    admissionNumber: string;
    academicStatus?: string | null;
    batchId?: ObjectIdLike | null;
    yearId?: ObjectIdLike | null;
    rollNumber?: number | null;
    user?: { fullName?: string } | null;
    runningBacklogs?: PaperLike[] | null;
    backPapers?: PaperLike[] | null;
    backCount?: number | null;
  }>;
  yearsById: Map<string, { _id: { toString(): string }; name: string; level: number; batchId: ObjectIdLike }>;
  yearsByBatchLevel: Map<string, Map<number, { _id: { toString(): string }; name: string; level: number }>>;
  batchesById: Map<string, { _id: { toString(): string }; name: string; isActive?: boolean }>;
}): {
  groups: AcademicPromotionGroupSummary[];
  validationErrors: string[];
  validationWarnings: string[];
} => {
  const groupMap = new Map<string, AcademicPromotionGroupSummary>();
  const validationErrors: string[] = [];
  const validationWarnings: string[] = [];
  let skippedNoYear = 0;
  let skippedNoBatch = 0;
  let skippedInactiveBatch = 0;
  let keptBackInFinalYear = 0;

  for (const student of params.students) {
    const status = resolveAcademicStatus(student.academicStatus);
    // Running years promote Active and Back students alike; other statuses never move.
    if (status !== "ACTIVE" && status !== "PENDING_NOT_PASSED") {
      continue;
    }

    const batchId = asString(student.batchId);
    const yearId = asString(student.yearId);

    if (!batchId) {
      skippedNoBatch += 1;
      continue;
    }
    if (!yearId) {
      skippedNoYear += 1;
      continue;
    }

    const batch = params.batchesById.get(batchId);
    if (!batch) {
      validationErrors.push(`Student ${student.admissionNumber} references a missing batch.`);
      continue;
    }
    if (batch.isActive === false) {
      skippedInactiveBatch += 1;
      continue;
    }

    const currentYear = params.yearsById.get(yearId);
    if (!currentYear) {
      validationErrors.push(`Student ${student.admissionNumber} references a missing year.`);
      continue;
    }

    const batchYears = params.yearsByBatchLevel.get(batchId);
    if (!batchYears || batchYears.size === 0) {
      validationErrors.push(`Batch ${batch.name} has no year configuration.`);
      continue;
    }

    // "Ended" is a placement year only — not part of the 1st→2nd→3rd promotion ladder
    if (currentYear.name === "Ended") {
      continue;
    }

    const programLevels = [...batchYears.entries()]
      .filter(([, year]) => year.name !== "Ended")
      .map(([level]) => level);
    if (programLevels.length === 0) {
      validationErrors.push(`Batch ${batch.name} has no program year configuration.`);
      continue;
    }

    const maxLevel = Math.max(...programLevels);
    const isFinalYear = currentYear.level >= maxLevel;
    const nextYear = isFinalYear ? undefined : batchYears.get(currentYear.level + 1);

    if (!isFinalYear && (!nextYear || nextYear.name === "Ended")) {
      validationErrors.push(
        `Batch ${batch.name}: no Year level ${currentYear.level + 1} configured for promotion from ${currentYear.name}.`
      );
      continue;
    }

    const runningBacklogs = toPaperSnapshots(student.runningBacklogs);
    const backPapers = toPaperSnapshots(student.backPapers);

    // Final year: a student already Back stays Back (nothing to promote).
    if (isFinalYear && status === "PENDING_NOT_PASSED") {
      keptBackInFinalYear += 1;
      continue;
    }

    /**
     * Running years (1st → 2nd, 2nd → 3rd): everyone moves up — backlogs are only
     * recorded, the student keeps studying and sits the backlog exam later.
     * Final year: students with backlog papers become Back; the rest pass out.
     */
    const outcome: AcademicPromotionStudentSnapshot["outcome"] = !isFinalYear
      ? "PROMOTED"
      : runningBacklogs.length > 0
        ? "BACK"
        : "PASSED_OUT";
    const newStatus: StudentAcademicStatus =
      outcome === "PROMOTED" ? "ACTIVE" : outcome === "BACK" ? "PENDING_NOT_PASSED" : "PASSED_OUT";
    const newYearLabel =
      outcome === "PROMOTED" ? nextYear!.name : outcome === "BACK" ? "Back (backlog papers)" : "Passed Out";
    const groupKey = `${batchId}:${currentYear.level}:${outcome}`;

    const snapshot: AcademicPromotionStudentSnapshot = {
      studentId: student._id.toString(),
      admissionNumber: student.admissionNumber,
      fullName: student.user?.fullName,
      previousYearId: yearId,
      previousYearName: currentYear.name,
      previousLevel: currentYear.level,
      newYearId: nextYear?._id.toString(),
      newYearName: newYearLabel,
      newLevel: isFinalYear ? undefined : nextYear!.level,
      previousRollNumber: typeof student.rollNumber === "number" ? student.rollNumber : undefined,
      previousStatus: status,
      newStatus,
      batchId,
      batchName: batch.name,
      outcome,
      previousRunningBacklogs: runningBacklogs,
      previousBackPapers: backPapers,
      previousBackCount: Math.max(0, Math.floor(Number(student.backCount) || 0))
    };

    const existing = groupMap.get(groupKey);
    if (existing) {
      existing.studentCount += 1;
      existing.students.push(snapshot);
    } else {
      groupMap.set(groupKey, {
        batchId,
        batchName: batch.name,
        previousYearId: yearId,
        previousYearName: currentYear.name,
        previousLevel: currentYear.level,
        newYearId: nextYear?._id.toString(),
        newYearName:
          outcome === "PASSED_OUT" ? "Passed Out / Alumni" : outcome === "BACK" ? "Back Students" : nextYear!.name,
        newLevel: isFinalYear ? undefined : nextYear!.level,
        outcome,
        studentCount: 1,
        students: [snapshot]
      });
    }
  }

  if (skippedNoBatch > 0) {
    validationWarnings.push(`${skippedNoBatch} active student(s) skipped (no batch assigned).`);
  }
  if (skippedNoYear > 0) {
    validationWarnings.push(`${skippedNoYear} active student(s) skipped (no year assigned).`);
  }
  if (skippedInactiveBatch > 0) {
    validationWarnings.push(`${skippedInactiveBatch} student(s) skipped (inactive batch).`);
  }
  if (keptBackInFinalYear > 0) {
    validationWarnings.push(
      `${keptBackInFinalYear} final-year student(s) already Back stay in Back Students.`
    );
  }

  const outcomeOrder = { PROMOTED: 0, PASSED_OUT: 1, BACK: 2 } as const;
  const groups = Array.from(groupMap.values()).sort((a, b) => {
    if (a.batchName !== b.batchName) {
      return a.batchName.localeCompare(b.batchName);
    }
    if (a.previousLevel !== b.previousLevel) return a.previousLevel - b.previousLevel;
    return outcomeOrder[a.outcome] - outcomeOrder[b.outcome];
  });

  return { groups, validationErrors, validationWarnings };
};

const countMissingFeeStructures = async (
  schoolId: ObjectIdLike,
  groups: AcademicPromotionGroupSummary[]
): Promise<number> => {
  const targetYearIds = [
    ...new Set(groups.filter((g) => g.outcome === "PROMOTED" && g.newYearId).map((g) => g.newYearId!))
  ];
  if (targetYearIds.length === 0) {
    return 0;
  }

  const existing = await FeeStructure.find({
    schoolId,
    status: "ACTIVE",
    yearIds: { $in: targetYearIds }
  })
    .select("yearIds")
    .lean();

  const covered = new Set<string>();
  for (const structure of existing) {
    for (const yearId of structure.yearIds ?? []) {
      covered.add(yearId.toString());
    }
  }

  return targetYearIds.filter((id) => !covered.has(id)).length;
};

/**
 * Clone active fee structures from previous year onto the promoted year when none exist.
 * Historical payment records are never modified.
 */
const ensureFeeStructuresForPromotion = async (
  schoolId: ObjectIdLike,
  groups: AcademicPromotionGroupSummary[],
  academicSessionBs: string,
  session: ClientSession | null
): Promise<number> => {
  let created = 0;

  for (const group of groups) {
    if (group.outcome !== "PROMOTED" || !group.newYearId || !group.previousYearId) {
      continue;
    }

    const existingForTarget = await FeeStructure.countDocuments(
      {
        schoolId,
        status: "ACTIVE",
        yearIds: group.newYearId
      },
      getSessionOption(session)
    );

    if (existingForTarget > 0) {
      continue;
    }

    const sourceQuery = FeeStructure.find({
      schoolId,
      status: "ACTIVE",
      yearIds: group.previousYearId
    });
    const sourceStructures = session ? await sourceQuery.session(session) : await sourceQuery;

    for (const source of sourceStructures) {
      const title = `${source.title} (${group.newYearName})`;
      const alreadyQuery = FeeStructure.findOne({
        schoolId,
        title,
        academicYearBs: academicSessionBs
      });
      const already = session ? await alreadyQuery.session(session) : await alreadyQuery;

      if (already) {
        if (!(already.yearIds ?? []).some((id) => id.toString() === group.newYearId)) {
          already.yearIds = [...(already.yearIds ?? []), group.newYearId as unknown as Types.ObjectId];
          await already.save(getSessionOption(session));
        }
        continue;
      }

      const createPayload = {
        schoolId,
        title,
        classIds: source.classIds ?? [],
        batchIds: source.batchIds?.length ? source.batchIds : [group.batchId],
        yearIds: [group.newYearId],
        faculty: source.faculty,
        program: source.program,
        feeType: source.feeType,
        frequency: source.frequency,
        academicYearBs: academicSessionBs,
        semesterBs: source.semesterBs,
        amountNpr: source.amountNpr,
        installmentCount: source.installmentCount,
        isOptional: source.isOptional,
        status: "ACTIVE" as const,
        version: 1,
        versionGroupId: source.versionGroupId,
        effectiveFromBs: source.effectiveFromBs
      };

      if (session) {
        await FeeStructure.create([createPayload], { session });
      } else {
        await FeeStructure.create(createPayload);
      }
      created += 1;
    }
  }

  return created;
};

const ACTIVE_STATUS_FILTER = [
  { academicStatus: "ACTIVE" },
  { academicStatus: { $exists: false } },
  { academicStatus: null }
];

/**
 * Load the selected batch + year and build its promotion groups.
 * Students already moved by a completed promotion in the same session are excluded,
 * so a batch can never be promoted twice in one session (e.g. 1st → 2nd → 3rd).
 */
const loadScopedGroups = async (params: {
  schoolId: ObjectIdLike;
  academicSessionBs: string;
  batchId: string;
  yearId: string;
}): Promise<{
  groups: AcademicPromotionGroupSummary[];
  validationErrors: string[];
  validationWarnings: string[];
  existingPromotionId?: string;
}> => {
  const { schoolId, academicSessionBs, batchId, yearId } = params;
  const validationErrors: string[] = [];
  const validationWarnings: string[] = [];

  const [batch, years, selectedYear, existingPromotion, sessionPromotions] = await Promise.all([
    Batch.findOne({ _id: batchId, schoolId }).lean(),
    Year.find({ schoolId, batchId }).lean(),
    Year.findOne({ _id: yearId, schoolId }).lean(),
    AcademicPromotion.findOne({ schoolId, academicSessionBs, batchId, yearId, status: "COMPLETED" })
      .select("_id")
      .lean(),
    AcademicPromotion.find({
      schoolId,
      academicSessionBs,
      status: "COMPLETED",
      "groups.batchId": batchId
    })
      .select("groups.students.studentId")
      .lean()
  ]);

  if (!batch) {
    return { groups: [], validationErrors: ["Selected batch was not found."], validationWarnings };
  }
  if (!selectedYear || asString(selectedYear.batchId) !== batchId) {
    return {
      groups: [],
      validationErrors: ["Selected year does not belong to the selected batch."],
      validationWarnings
    };
  }
  if (batch.isActive === false) {
    validationErrors.push(`Batch ${batch.name} is inactive.`);
  }
  if (selectedYear.name === "Ended") {
    validationErrors.push(`"Ended" is a placement year and cannot be promoted.`);
  }
  if (existingPromotion) {
    validationErrors.push(
      `${batch.name} · ${selectedYear.name} was already promoted for session ${academicSessionBs}. Roll it back first to promote again.`
    );
  }

  const alreadyPromotedIds = new Set<string>();
  for (const promotion of sessionPromotions) {
    for (const group of promotion.groups ?? []) {
      for (const student of group.students ?? []) {
        alreadyPromotedIds.add(asString(student.studentId));
      }
    }
  }

  // Back students are loaded too: in running years they are promoted with everyone else
  const students = await Student.find({
    schoolId,
    batchId,
    yearId,
    $or: [...ACTIVE_STATUS_FILTER, { academicStatus: "PENDING_NOT_PASSED" }]
  })
    .populate("user", "fullName")
    .lean();

  const eligibleStudents = students.filter((student) => !alreadyPromotedIds.has(student._id.toString()));
  const skippedAlreadyPromoted = students.length - eligibleStudents.length;
  if (skippedAlreadyPromoted > 0) {
    validationWarnings.push(
      `${skippedAlreadyPromoted} student(s) skipped (already promoted in session ${academicSessionBs}).`
    );
  }

  const yearsById = new Map(
    years.map((year) => [
      year._id.toString(),
      { _id: year._id, name: year.name, level: year.level, batchId: year.batchId }
    ])
  );
  const levelMap = new Map<number, { _id: { toString(): string }; name: string; level: number }>();
  for (const year of years) {
    levelMap.set(year.level, { _id: year._id, name: year.name, level: year.level });
  }

  const built = buildGroupsFromStudents({
    students: eligibleStudents as Array<{
      _id: { toString(): string };
      admissionNumber: string;
      academicStatus?: string | null;
      batchId?: ObjectIdLike | null;
      yearId?: ObjectIdLike | null;
      user?: { fullName?: string } | null;
      runningBacklogs?: PaperLike[] | null;
      backPapers?: PaperLike[] | null;
      backCount?: number | null;
    }>,
    yearsById,
    yearsByBatchLevel: new Map([[batchId, levelMap]]),
    batchesById: new Map([[batchId, batch]])
  });

  return {
    groups: built.groups,
    validationErrors: [...validationErrors, ...built.validationErrors],
    validationWarnings: [...validationWarnings, ...built.validationWarnings],
    existingPromotionId: existingPromotion?._id.toString()
  };
};

/**
 * Roll numbers are unique per batch + year. When students move into a year that
 * already has students, keep each one's preferred roll if it is free there,
 * otherwise give the next free number after the highest in use.
 * `movers` are the students being moved (their own current rolls are ignored).
 */
const assignRollNumbers = async (params: {
  schoolId: ObjectIdLike;
  batchId: string;
  targetYearId: string;
  movers: Array<{ studentId: string; preferredRoll?: number }>;
  session: ClientSession | null;
}): Promise<Map<string, number>> => {
  const moverIds = params.movers.map((m) => m.studentId);
  const occupantsQuery = Student.find({
    schoolId: params.schoolId,
    batchId: params.batchId,
    yearId: params.targetYearId,
    _id: { $nin: moverIds }
  }).select("rollNumber");
  const occupants = params.session ? await occupantsQuery.session(params.session).lean() : await occupantsQuery.lean();

  const taken = new Set(occupants.map((s) => Number(s.rollNumber ?? 0)));
  const assigned = new Map<string, number>();
  const needsNew: string[] = [];

  // Lowest preferred rolls first so ordering stays natural
  const sorted = [...params.movers].sort((a, b) => (a.preferredRoll ?? 0) - (b.preferredRoll ?? 0));
  for (const mover of sorted) {
    const roll = mover.preferredRoll;
    if (typeof roll === "number" && roll > 0 && !taken.has(roll)) {
      taken.add(roll);
      assigned.set(mover.studentId, roll);
    } else {
      needsNew.push(mover.studentId);
    }
  }

  let next = Math.max(0, ...taken) + 1;
  for (const studentId of needsNew) {
    while (taken.has(next)) next += 1;
    taken.add(next);
    assigned.set(studentId, next);
  }
  return assigned;
};

/**
 * Subjects a promoted group will study next year. Students see subjects through
 * Subject.yearIds, so moving their yearId switches subjects automatically; any
 * Master Subject for that level not yet created for this year is allotted on promote.
 */
const countNextYearSubjects = async (
  schoolId: ObjectIdLike,
  groups: AcademicPromotionGroupSummary[]
): Promise<{ total: number; toAllot: number } | null> => {
  const target = groups.find((g) => g.outcome === "PROMOTED" && g.newYearId && g.newLevel);
  if (!target) {
    return null;
  }

  const [existing, masters] = await Promise.all([
    Subject.find({ schoolId, yearIds: target.newYearId, isActive: { $ne: false } })
      .select("masterSubjectId")
      .lean(),
    MasterSubject.find({ schoolId, isActive: true, yearLevel: target.newLevel }).select("_id").lean()
  ]);

  const existingMasterIds = new Set(
    existing.map((s) => (s.masterSubjectId ? s.masterSubjectId.toString() : "")).filter(Boolean)
  );
  const toAllot = masters.filter((m) => !existingMasterIds.has(m._id.toString())).length;
  return { total: existing.length + toAllot, toAllot };
};

export const buildPromotionPreview = async (
  options: BuildPreviewOptions
): Promise<AcademicPromotionPreview> => {
  const schoolId = options.schoolId;
  const academicSessionBs = options.academicSessionBs?.trim() || DEFAULT_ACADEMIC_YEAR_BS;
  const batchId = options.batchId?.trim() || "";
  const yearId = options.yearId?.trim() || "";

  if (!batchId || !yearId) {
    return {
      academicSessionBs,
      batchId: batchId || undefined,
      yearId: yearId || undefined,
      canPromote: false,
      totalStudents: 0,
      groups: [],
      validationErrors: [],
      validationWarnings: [],
      batchesDetected: 0,
      feeStructuresToEnsure: 0
    };
  }

  const { groups, validationErrors, validationWarnings, existingPromotionId } = await loadScopedGroups({
    schoolId,
    academicSessionBs,
    batchId,
    yearId
  });

  const totalStudents = groups.reduce((sum, group) => sum + group.studentCount, 0);
  if (totalStudents === 0 && validationErrors.length === 0) {
    validationErrors.push("No eligible active students in the selected batch and year.");
  }

  const feeStructuresToEnsure = await countMissingFeeStructures(schoolId, groups);
  if (feeStructuresToEnsure > 0) {
    validationWarnings.push(
      `The next year has no active fee structure; it will be cloned from the current year when available.`
    );
  }

  for (const group of groups) {
    if (group.outcome !== "PROMOTED" || !group.newYearId) continue;
    // Preview uses only the first 5 snapshots later, but roll checks need everyone.
    const rolls = await assignRollNumbers({
      schoolId,
      batchId,
      targetYearId: group.newYearId,
      movers: group.students.map((s) => ({ studentId: s.studentId, preferredRoll: s.previousRollNumber })),
      session: null
    });
    const changed = group.students.filter((s) => rolls.get(s.studentId) !== s.previousRollNumber).length;
    if (changed > 0) {
      validationWarnings.push(
        `${changed} student(s) will get a new roll number because ${group.newYearName} already uses theirs.`
      );
    }
  }

  const subjects = await countNextYearSubjects(schoolId, groups);
  if (subjects && subjects.total === 0) {
    validationWarnings.push(
      `No subjects are configured for ${groups[0]?.newYearName ?? "the next year"}. Add Master Subjects for that year so students get subjects after promotion.`
    );
  }

  return {
    academicSessionBs,
    batchId,
    yearId,
    canPromote: validationErrors.length === 0 && totalStudents > 0,
    totalStudents,
    groups: groups.map((group) => ({
      ...group,
      // Keep payload lighter for preview UI; full snapshots are stored on execute
      students: group.students.slice(0, 5)
    })),
    validationErrors,
    validationWarnings,
    existingPromotionId,
    batchesDetected: new Set(groups.map((g) => g.batchId)).size,
    feeStructuresToEnsure,
    nextYearSubjectCount: subjects?.total,
    subjectsToAllot: subjects?.toAllot
  };
};

export const executePromotion = async (
  options: ExecutePromotionOptions
): Promise<{
  promotion: AcademicPromotionRecord;
  feeStructuresCreated: number;
  subjectsAllotted: number;
}> => {
  const scoped = await loadScopedGroups({
    schoolId: options.schoolId,
    academicSessionBs: options.academicSessionBs,
    batchId: options.batchId,
    yearId: options.yearId
  });

  if (scoped.validationErrors.length > 0) {
    throw new ApiError(400, scoped.validationErrors.join(" "));
  }
  const totalStudents = scoped.groups.reduce((sum, g) => sum + g.studentCount, 0);
  if (totalStudents === 0) {
    throw new ApiError(400, "No eligible active students in the selected batch and year.");
  }

  return withTransaction(async (session) => {
    const feeStructuresCreated = await ensureFeeStructuresForPromotion(
      options.schoolId,
      scoped.groups,
      options.academicSessionBs,
      session
    );

    // Auto-allot next-year subjects (from Master Subjects) before students move,
    // so their portal, attendance, exams and homework show the new subjects at once.
    const subjectsToAllot = (await countNextYearSubjects(options.schoolId, scoped.groups))?.toAllot ?? 0;
    if (subjectsToAllot > 0) {
      await provisionSubjectsForBatch(
        options.schoolId as Types.ObjectId,
        options.batchId as unknown as Types.ObjectId,
        session
      );
    }

    // Graduation date stamped here so Passed-Out Students can show it without
    // walking the promotion history for every row.
    const passedOutAt = new Date();
    const passedOutAtBs = getTodayBs();

    // The next year may already hold students (e.g. repeaters or an earlier
    // intake), so promoted students get a roll number that is free there.
    for (const group of scoped.groups) {
      if (group.outcome !== "PROMOTED" || !group.newYearId) continue;
      const rolls = await assignRollNumbers({
        schoolId: options.schoolId,
        batchId: options.batchId,
        targetYearId: group.newYearId,
        movers: group.students.map((s) => ({ studentId: s.studentId, preferredRoll: s.previousRollNumber })),
        session
      });
      for (const student of group.students) {
        student.newRollNumber = rolls.get(student.studentId);
      }
    }

    const bulkOps = scoped.groups.flatMap((group) =>
      group.students.map((student) => {
        if (student.outcome === "PASSED_OUT") {
          return {
            updateOne: {
              filter: { _id: student.studentId, schoolId: options.schoolId },
              update: {
                $set: {
                  academicStatus: "PASSED_OUT" as StudentAcademicStatus,
                  passedOutAt,
                  passedOutAtBs
                }
              }
            }
          };
        }
        if (student.outcome === "BACK") {
          // Final year with backlogs: the running backlogs become their back papers
          const papers = student.previousRunningBacklogs ?? [];
          return {
            updateOne: {
              filter: { _id: student.studentId, schoolId: options.schoolId },
              update: {
                $set: {
                  academicStatus: "PENDING_NOT_PASSED" as StudentAcademicStatus,
                  backPapers: papers,
                  backCount: Math.max(1, papers.length),
                  runningBacklogs: []
                }
              }
            }
          };
        }
        // Running year: a Back student keeps studying — their back papers carry on
        // as running-batch backlogs, recorded only for the backlog exam.
        const wasBack = student.previousStatus === "PENDING_NOT_PASSED";
        return {
          updateOne: {
            filter: { _id: student.studentId, schoolId: options.schoolId },
            update: {
              $set: {
                yearId: student.newYearId
                  ? (student.newYearId as unknown as Types.ObjectId)
                  : undefined,
                ...(typeof student.newRollNumber === "number" ? { rollNumber: student.newRollNumber } : {}),
                academicStatus: "ACTIVE" as StudentAcademicStatus,
                ...(wasBack
                  ? {
                      runningBacklogs: mergePapers(
                        student.previousRunningBacklogs ?? [],
                        student.previousBackPapers ?? []
                      ),
                      backPapers: [],
                      backCount: 0
                    }
                  : {})
              }
            }
          }
        };
      })
    );

    if (bulkOps.length > 0) {
      await Student.bulkWrite(bulkOps as Parameters<typeof Student.bulkWrite>[0], getSessionOption(session));
    }

    // Mark the batch fully graduated when every remaining student is non-active
    const stillActive = await Student.countDocuments(
      { schoolId: options.schoolId, batchId: options.batchId, $or: ACTIVE_STATUS_FILTER },
      getSessionOption(session)
    );
    if (stillActive === 0) {
      await Batch.updateOne(
        { _id: options.batchId, schoolId: options.schoolId },
        { $set: { isActive: false } },
        getSessionOption(session)
      );
    }

    const promotionPayload = {
      schoolId: options.schoolId,
      academicSessionBs: options.academicSessionBs,
      batchId: options.batchId,
      yearId: options.yearId,
      promotionDate: new Date(),
      promotedBy: options.promotedBy,
      promotedByName: options.promotedByName,
      remarks: options.remarks?.trim() || undefined,
      status: "COMPLETED" as const,
      totalStudents,
      groups: scoped.groups
    };

    const promotionDoc = session
      ? (await AcademicPromotion.create([promotionPayload], { session }))[0]!
      : await AcademicPromotion.create(promotionPayload);

    return {
      promotion: serializePromotion(promotionDoc as never),
      feeStructuresCreated,
      subjectsAllotted: subjectsToAllot
    };
  });
};

export const rollbackLatestPromotion = async (
  options: RollbackPromotionOptions
): Promise<{ promotion: AcademicPromotionRecord; restoredStudents: number }> => {
  const latest = options.promotionId
    ? await AcademicPromotion.findOne({
        _id: options.promotionId,
        schoolId: options.schoolId,
        status: "COMPLETED"
      })
    : await AcademicPromotion.findOne({
        schoolId: options.schoolId,
        status: "COMPLETED"
      }).sort({ createdAt: -1 });

  if (!latest) {
    throw new ApiError(404, "No completed promotion found to roll back.");
  }

  const groups = (latest.toObject().groups ?? []) as unknown as AcademicPromotionGroupSummary[];
  const batchIds = [...new Set(groups.map((g) => asString(g.batchId as unknown as ObjectIdLike)))];

  // A promotion can only be undone if no later promotion moved the same batch again
  const newer = await AcademicPromotion.findOne({
    schoolId: options.schoolId,
    status: "COMPLETED",
    createdAt: { $gt: latest.createdAt },
    "groups.batchId": { $in: batchIds }
  }).lean();

  if (newer) {
    throw new ApiError(
      400,
      "A newer promotion exists for this batch. Roll back the most recent promotion of this batch first."
    );
  }

  return withTransaction(async (session) => {
    // Restore original roll numbers (recorded since per-batch promotion); if one was
    // taken in the meantime, the next free number is used instead.
    const restoredRolls = new Map<string, number>();
    for (const group of groups) {
      if (group.outcome !== "PROMOTED" || !group.previousYearId) continue;
      const movers = (group.students ?? [])
        .filter((s) => typeof s.previousRollNumber === "number")
        .map((s) => ({
          studentId: asString(s.studentId as unknown as ObjectIdLike),
          preferredRoll: s.previousRollNumber
        }));
      if (movers.length === 0) continue;
      const rolls = await assignRollNumbers({
        schoolId: options.schoolId,
        batchId: asString(group.batchId as unknown as ObjectIdLike),
        targetYearId: asString(group.previousYearId as unknown as ObjectIdLike),
        movers,
        session
      });
      rolls.forEach((roll, id) => restoredRolls.set(id, roll));
    }

    const bulkOps = groups.flatMap((group) =>
      (group.students ?? []).map((student) => {
        const previousStatus = (student.previousStatus || "ACTIVE") as StudentAcademicStatus;
        const restoredRoll = restoredRolls.get(asString(student.studentId as unknown as ObjectIdLike));
        return {
          updateOne: {
            filter: { _id: student.studentId, schoolId: options.schoolId },
            update: {
              $set: {
                yearId: student.previousYearId
                  ? (student.previousYearId as unknown as Types.ObjectId)
                  : undefined,
                ...(typeof restoredRoll === "number" ? { rollNumber: restoredRoll } : {}),
                academicStatus: previousStatus,
                // Restore backlog state recorded at promotion (absent on older promotions)
                ...(Array.isArray(student.previousRunningBacklogs)
                  ? { runningBacklogs: student.previousRunningBacklogs }
                  : {}),
                ...(Array.isArray(student.previousBackPapers)
                  ? {
                      backPapers: student.previousBackPapers,
                      backCount: student.previousBackCount ?? 0
                    }
                  : {})
              },
              // Student is active again, so the graduation stamp must go with it.
              // Any character certificate already issued is deliberately kept —
              // issued certificates are a permanent record.
              ...(previousStatus === "PASSED_OUT"
                ? {}
                : { $unset: { passedOutAt: "", passedOutAtBs: "" } })
            }
          }
        };
      })
    );

    if (bulkOps.length > 0) {
      await Student.bulkWrite(bulkOps as Parameters<typeof Student.bulkWrite>[0], getSessionOption(session));
    }

    if (batchIds.length > 0) {
      await Batch.updateMany(
        { _id: { $in: batchIds }, schoolId: options.schoolId },
        { $set: { isActive: true } },
        getSessionOption(session)
      );
    }

    latest.status = "ROLLED_BACK";
    latest.rolledBackAt = new Date();
    latest.rolledBackBy = options.rolledBackBy as Types.ObjectId;
    latest.rolledBackByName = options.rolledBackByName;
    latest.rollbackRemarks = options.remarks?.trim() || undefined;
    await latest.save(getSessionOption(session));

    return {
      promotion: serializePromotion(latest as never),
      restoredStudents: bulkOps.length
    };
  });
};

export const listPromotionHistory = async (schoolId: ObjectIdLike): Promise<AcademicPromotionRecord[]> => {
  const promotions = await AcademicPromotion.find({ schoolId }).sort({ createdAt: -1 }).lean();
  return promotions.map((item) =>
    serializePromotion({
      ...item,
      promotionDate: item.promotionDate,
      rolledBackAt: item.rolledBackAt ?? undefined,
      rolledBackBy: item.rolledBackBy ?? undefined,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt
    } as never)
  );
};

export const getPromotionById = async (
  schoolId: ObjectIdLike,
  promotionId: string
): Promise<AcademicPromotionRecord | null> => {
  const promotion = await AcademicPromotion.findOne({ _id: promotionId, schoolId }).lean();
  if (!promotion) {
    return null;
  }
  return serializePromotion(promotion as never);
};
