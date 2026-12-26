import type { PhotoShareCopy } from "./photoShareI18n"
import type { VerificationReport } from "./verificationReport"

// Link previews have no check list below them. Use a standalone description,
// and never describe errors, missing reports or pending tasks as partial results.
export function verificationSummary(report: VerificationReport, copy: PhotoShareCopy) {
  switch (report.state) {
    case "passed": return `${copy.resultLabel}: ${copy.passedTitle}`
    case "mismatch": return copy.warningBody
    case "partial": return copy.partialTitle
    case "processing": return copy.checkingTitle
    case "error": return copy.serviceError
    case "unsupported": return copy.otherCamera
    case "unavailable": return report.reason === "reference_missing" ? copy.referenceMissing : copy.unreadable
    case "record": return report.capture ? copy.recordOnly : copy.recordNotFound
    case "not_found": return report.mode === "record" ? copy.recordNotFound : copy.reportNotFound
  }
}
