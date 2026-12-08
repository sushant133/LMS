import {
  WeeklyTimetableGrid,
  densityForPeriodCount,
} from "./WeeklyTimetableGrid";
import type { WeeklyMatrix } from "./timetableMatrixUtils";

export type TimetablePrintMeta = {
  collegeName: string;
  collegeNameNp?: string;
  collegeAddress?: string;
  logoUrl?: string;
  batchName?: string;
  yearName?: string;
  className?: string;
  sectionName?: string;
  academicYearBs?: string;
  principalName?: string;
  viewTitle: string;
  /** Printed heading under the college name. Defaults to weekly class timetable. */
  documentTitle?: string;
  staffName?: string;
  department?: string;
};

interface TimetablePrintViewProps {
  matrix: WeeklyMatrix;
  meta: TimetablePrintMeta;
  printId?: string;
}

/**
 * Hidden print/PDF root for weekly timetable.
 * Compact layout; printUtils scales + centers onto one A4 landscape page.
 */
export const TimetablePrintView = ({
  matrix,
  meta,
  printId = "timetable-print-root",
}: TimetablePrintViewProps) => {
  const density = densityForPeriodCount(matrix.periods.length);
  const periodCount = matrix.periods.length;

  return (
    <div
      id={printId}
      className="timetable-print-sheet hidden print:block bg-white text-black"
      data-print-fit="timetable"
      data-tt-density={density}
      data-tt-period-count={periodCount}
      style={{
        WebkitPrintColorAdjust: "exact",
        printColorAdjust: "exact",
        color: "#000000",
        backgroundColor: "#ffffff",
        boxSizing: "border-box",
        display: "flex",
        flexDirection: "column",
        gap: "1.5mm",
        // Width/height are assigned by the print + PDF page-fit pass
        // (printUtils `fitTimetableSheet`); a fixed width here fights it.
        width: "100%",
        minWidth: 0,
        maxWidth: "none",
        padding: "2mm 2.5mm 1.5mm",
        fontFamily:
          '"IBM Plex Sans", "Noto Sans Devanagari", "Nirmala UI", sans-serif',
      }}
    >
      <header
        className="tt-print-header text-center text-black"
        style={{
          borderBottom: "2px solid #000",
          paddingBottom: "2mm",
          marginBottom: "0.5mm",
          flexShrink: 0,
        }}
      >
        {/* Letterhead: logo left, college name centred on the page, spacer right */}
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "16mm 1fr 16mm",
            alignItems: "center",
            columnGap: "3mm",
          }}
        >
          <div style={{ display: "flex", justifyContent: "flex-start" }}>
            {meta.logoUrl ? (
              <img
                src={meta.logoUrl}
                alt=""
                style={{
                  height: "15mm",
                  width: "15mm",
                  objectFit: "contain",
                }}
              />
            ) : null}
          </div>
          <div style={{ minWidth: 0, textAlign: "center" }}>
            <h1
              style={{
                margin: 0,
                fontSize: "20px",
                fontWeight: 800,
                letterSpacing: "0.05em",
                textTransform: "uppercase",
                lineHeight: 1.15,
                color: "#000",
              }}
            >
              {meta.collegeName}
            </h1>
            {meta.collegeNameNp ? (
              <p
                style={{
                  margin: "1.2mm 0 0",
                  fontSize: "15px",
                  fontWeight: 700,
                  lineHeight: 1.2,
                  color: "#000",
                }}
              >
                {meta.collegeNameNp}
              </p>
            ) : null}
            {meta.collegeAddress ? (
              <p
                style={{
                  margin: "1mm 0 0",
                  fontSize: "11px",
                  fontWeight: 500,
                  lineHeight: 1.2,
                  color: "#1e293b",
                }}
              >
                {meta.collegeAddress}
              </p>
            ) : null}
          </div>
          <div />
        </div>
        <p
          style={{
            margin: "2mm auto 0",
            display: "inline-block",
            padding: "0.6mm 4mm",
            border: "1.5px solid #000",
            borderRadius: "1mm",
            fontSize: "13px",
            fontWeight: 800,
            letterSpacing: "0.06em",
            textTransform: "uppercase",
            lineHeight: 1.2,
            color: "#000",
          }}
        >
          {meta.documentTitle || "Weekly Class Timetable"}
        </p>
        {meta.viewTitle ? (
          <p
            style={{
              margin: "1mm 0 0",
              fontSize: "11px",
              fontWeight: 600,
              lineHeight: 1.2,
              color: "#0f172a",
            }}
          >
            {meta.viewTitle}
          </p>
        ) : null}
        <div
          style={{
            marginTop: "1mm",
            display: "flex",
            flexWrap: "wrap",
            justifyContent: "center",
            gap: "0.8mm 4mm",
            fontSize: "10px",
            fontWeight: 600,
            lineHeight: 1.2,
            color: "#000",
          }}
        >
          {/* Names like "Batch 2082" / "2nd Year" already say what they are */}
          {meta.batchName ? (
            <span>
              {/^batch\b/i.test(meta.batchName.trim()) ? "" : "Batch: "}
              {meta.batchName}
            </span>
          ) : null}
          {meta.yearName ? (
            <span>
              {/\byear\b/i.test(meta.yearName.trim()) ? "" : "Year: "}
              {meta.yearName}
            </span>
          ) : null}
          {meta.className ? <span>Class: {meta.className}</span> : null}
          {meta.sectionName ? <span>Section: {meta.sectionName}</span> : null}
          {meta.staffName ? <span>Staff: {meta.staffName}</span> : null}
          {meta.department ? <span>Department: {meta.department}</span> : null}
          {meta.academicYearBs ? (
            <span>Academic Year (BS): {meta.academicYearBs}</span>
          ) : null}
        </div>
      </header>

      <div style={{ flex: "1 1 auto", minHeight: 0, width: "100%" }}>
        <WeeklyTimetableGrid matrix={matrix} density={density} />
      </div>

      <footer
        className="tt-print-footer"
        style={{
          flexShrink: 0,
          paddingTop: "1mm",
          borderTop: "1px solid #94a3b8",
          display: "grid",
          gridTemplateColumns: "1fr 1fr 1fr",
          gap: "3mm",
          textAlign: "center",
          fontSize: "7px",
          color: "#000",
        }}
      >
        <div>
          <div
            style={{
              margin: "0 auto 1mm",
              height: "5mm",
              width: "70%",
              borderBottom: "1px solid #000",
            }}
          />
          <p style={{ margin: 0, fontWeight: 700 }}>Administrator</p>
          <p style={{ margin: 0, fontWeight: 500 }}>Signature</p>
        </div>
        <div>
          <div
            style={{
              margin: "0 auto 1mm",
              height: "5mm",
              display: "flex",
              alignItems: "flex-end",
              justifyContent: "center",
            }}
          >
            <span
              style={{
                border: "1px dashed #64748b",
                borderRadius: "999px",
                padding: "0 5px",
                fontSize: "6px",
                fontWeight: 500,
                color: "#334155",
              }}
            >
              Optional Stamp
            </span>
          </div>
          <p style={{ margin: 0, fontWeight: 700 }}>Official Seal</p>
        </div>
        <div>
          <div
            style={{
              margin: "0 auto 1mm",
              height: "5mm",
              width: "70%",
              borderBottom: "1px solid #000",
            }}
          />
          <p style={{ margin: 0, fontWeight: 700 }}>
            {meta.principalName || "Principal"}
          </p>
          <p style={{ margin: 0, fontWeight: 500 }}>Signature</p>
        </div>
      </footer>
    </div>
  );
};
