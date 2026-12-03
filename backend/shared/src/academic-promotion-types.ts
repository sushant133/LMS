import type {
  ACADEMIC_PROMOTION_OUTCOMES,
  ACADEMIC_PROMOTION_STATUSES,
  STUDENT_ACADEMIC_STATUSES
} from "./constants.js";

export type StudentAcademicStatus = (typeof STUDENT_ACADEMIC_STATUSES)[number];
export type AcademicPromotionStatus = (typeof ACADEMIC_PROMOTION_STATUSES)[number];
export type AcademicPromotionOutcome = (typeof ACADEMIC_PROMOTION_OUTCOMES)[number];

export interface AcademicPromotionStudentSnapshot {
  studentId: string;
  admissionNumber: string;
  fullName?: string;
  previousYearId?: string;
  previousYearName?: string;
  previousLevel?: number;
  newYearId?: string;
  newYearName?: string;
  newLevel?: number;
  /** Roll number before promotion (restored on rollback). */
  previousRollNumber?: number;
  /** Roll number in the new year (changed only if the old one was taken there). */
  newRollNumber?: number;
  previousStatus: StudentAcademicStatus;
  newStatus: StudentAcademicStatus;
  batchId: string;
  batchName: string;
  outcome: AcademicPromotionOutcome;
  /** Running-batch backlog papers before promotion (restored on rollback). */
  previousRunningBacklogs?: AcademicPromotionPaperSnapshot[];
  /** Back papers before promotion (restored on rollback). */
  previousBackPapers?: AcademicPromotionPaperSnapshot[];
  previousBackCount?: number;
}

export interface AcademicPromotionPaperSnapshot {
  subjectName: string;
  subjectCode?: string;
  programYear: number;
}

export interface AcademicPromotionGroupSummary {
  batchId: string;
  batchName: string;
  previousYearId?: string;
  previousYearName: string;
  previousLevel: number;
  newYearId?: string;
  newYearName: string;
  newLevel?: number;
  outcome: AcademicPromotionOutcome;
  studentCount: number;
  students: AcademicPromotionStudentSnapshot[];
}

export interface AcademicPromotionPreview {
  academicSessionBs: string;
  batchId?: string;
  yearId?: string;
  canPromote: boolean;
  totalStudents: number;
  groups: AcademicPromotionGroupSummary[];
  validationErrors: string[];
  validationWarnings: string[];
  existingPromotionId?: string;
  batchesDetected: number;
  feeStructuresToEnsure: number;
  /** Subjects students will have in the next year (existing + auto-allotted). */
  nextYearSubjectCount?: number;
  /** Subjects that will be auto-allotted from Master Subjects on promotion. */
  subjectsToAllot?: number;
}

export interface AcademicPromotionRecord {
  _id: string;
  schoolId: string;
  academicSessionBs: string;
  /** Scope of the promotion (absent on legacy whole-institution promotions). */
  batchId?: string;
  yearId?: string;
  promotionDate: string;
  promotedBy: string;
  promotedByName: string;
  remarks?: string;
  status: AcademicPromotionStatus;
  totalStudents: number;
  groups: AcademicPromotionGroupSummary[];
  rolledBackAt?: string;
  rolledBackBy?: string;
  rolledBackByName?: string;
  rollbackRemarks?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface AcademicPromotionExecuteResult {
  promotion: AcademicPromotionRecord;
  message: string;
}

export interface AcademicPromotionRollbackResult {
  promotion: AcademicPromotionRecord;
  restoredStudents: number;
  message: string;
}
