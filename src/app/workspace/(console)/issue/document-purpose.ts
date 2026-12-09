import type { DocumentType } from "../../../../lib/demo-statement/policy.ts";

const purposeReview: Partial<Record<DocumentType, string>> = {
  "student-transcript":
    "Confirm you are authorised by the issuing school, college or university. Compare the student, course details, grades and issue date with the institution’s student record. Keep those details in the transcript and share it privately with the intended recipient.",
  "artwork-approval":
    "Review the approved artwork or production proof. If the recipient needs to verify the revision, approval date or production terms, issue a file that includes those details.",
  "rental-condition":
    "Check the photo or report against the rented vehicle, equipment or property. Include the asset, inspection date and condition at pickup, handover or return in the file when recipients need to verify those details.",
  "construction-inspection":
    "Check the photo or report against the site and inspection record. Include the location, date, findings and any required sign-off in the file when the recipient needs to verify them.",
  "image-licence":
    "Check the image or licence document against the agreement. To verify the rights holder, permitted uses or dates, issue a file that contains those terms.",
  "insurance-claim":
    "Confirm that the photo or document belongs to the right claim and incident date. Share the original privately with the insurer through your usual claim process.",
  "product-recall":
    "Check the notice or photo against the official recall record. Include the affected model or lot, date and recall instructions in the file when recipients need to verify those details.",
  "art-certificate":
    "Check the work, artist and certificate details against your records. Include provenance details in the issued certificate when recipients need to verify them.",
};

export function getPurposeReview(type: DocumentType) {
  return purposeReview[type];
}
