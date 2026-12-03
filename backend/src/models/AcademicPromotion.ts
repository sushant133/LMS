import mongoose, { Schema, type InferSchemaType } from "mongoose";
import {
  ACADEMIC_PROMOTION_OUTCOMES,
  ACADEMIC_PROMOTION_STATUSES,
  STUDENT_ACADEMIC_STATUSES
} from "@phit-erp/shared";

const paperSnapshotSchema = new Schema(
  {
    subjectName: { type: String, required: true },
    subjectCode: { type: String, default: "" },
    programYear: { type: Number, required: true }
  },
  { _id: false }
);

const studentSnapshotSchema = new Schema(
  {
    studentId: { type: Schema.Types.ObjectId, ref: "Student", required: true },
    admissionNumber: { type: String, required: true },
    fullName: { type: String },
    previousYearId: { type: Schema.Types.ObjectId, ref: "Year" },
    previousYearName: { type: String },
    previousLevel: { type: Number },
    newYearId: { type: Schema.Types.ObjectId, ref: "Year" },
    newYearName: { type: String },
    newLevel: { type: Number },
    previousRollNumber: { type: Number },
    newRollNumber: { type: Number },
    previousStatus: { type: String, enum: STUDENT_ACADEMIC_STATUSES, required: true },
    newStatus: { type: String, enum: STUDENT_ACADEMIC_STATUSES, required: true },
    batchId: { type: Schema.Types.ObjectId, ref: "Batch", required: true },
    batchName: { type: String, required: true },
    outcome: { type: String, enum: ACADEMIC_PROMOTION_OUTCOMES, required: true },
    // Backlog state before promotion, so rollback can restore it exactly
    previousRunningBacklogs: { type: [paperSnapshotSchema], default: undefined },
    previousBackPapers: { type: [paperSnapshotSchema], default: undefined },
    previousBackCount: { type: Number }
  },
  { _id: false }
);

const promotionGroupSchema = new Schema(
  {
    batchId: { type: Schema.Types.ObjectId, ref: "Batch", required: true },
    batchName: { type: String, required: true },
    previousYearId: { type: Schema.Types.ObjectId, ref: "Year" },
    previousYearName: { type: String, required: true },
    previousLevel: { type: Number, required: true },
    newYearId: { type: Schema.Types.ObjectId, ref: "Year" },
    newYearName: { type: String, required: true },
    newLevel: { type: Number },
    outcome: { type: String, enum: ACADEMIC_PROMOTION_OUTCOMES, required: true },
    studentCount: { type: Number, required: true, min: 0 },
    students: { type: [studentSnapshotSchema], default: [] }
  },
  { _id: false }
);

const academicPromotionSchema = new Schema(
  {
    schoolId: { type: Schema.Types.ObjectId, ref: "School", required: true, index: true },
    academicSessionBs: { type: String, required: true, trim: true },
    // Scope: one batch + one year per promotion (absent on legacy whole-institution runs)
    batchId: { type: Schema.Types.ObjectId, ref: "Batch" },
    yearId: { type: Schema.Types.ObjectId, ref: "Year" },
    promotionDate: { type: Date, required: true, default: () => new Date() },
    promotedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    promotedByName: { type: String, required: true },
    remarks: { type: String },
    status: { type: String, enum: ACADEMIC_PROMOTION_STATUSES, default: "COMPLETED", index: true },
    totalStudents: { type: Number, required: true, min: 0 },
    groups: { type: [promotionGroupSchema], default: [] },
    rolledBackAt: { type: Date },
    rolledBackBy: { type: Schema.Types.ObjectId, ref: "User" },
    rolledBackByName: { type: String },
    rollbackRemarks: { type: String }
  },
  { timestamps: true }
);

academicPromotionSchema.index({ schoolId: 1, createdAt: -1 });
// One completed promotion per session + batch + year (legacy runs have no batch/year)
academicPromotionSchema.index(
  { schoolId: 1, academicSessionBs: 1, batchId: 1, yearId: 1, status: 1 },
  { unique: true, partialFilterExpression: { status: "COMPLETED" } }
);

export type AcademicPromotionDocument = InferSchemaType<typeof academicPromotionSchema>;
export const AcademicPromotion = mongoose.model("AcademicPromotion", academicPromotionSchema);
