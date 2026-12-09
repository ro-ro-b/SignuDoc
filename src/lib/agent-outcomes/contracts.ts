export const outcomeActions = {
  booking_request: "Booking request",
  purchase_request: "Purchase request",
  publishing_review: "Publishing review",
  maintenance_ticket: "Maintenance ticket",
  custom_request: "Draft request",
} as const;
export type DeskAction = keyof typeof outcomeActions;
export const deskActions = Object.keys(outcomeActions) as [
  DeskAction,
  ...DeskAction[],
];
export const receiverPage = "/workspace/receiving-desk";
export const senderPage = "/workspace/agent-outcomes";
export type DeskRoute = {
  id: string;
  desk: string;
  action: DeskAction;
  self: boolean;
  sender: string;
};
export type DraftDelivery = {
  evidenceRevision: string;
  goal: string;
  action: DeskAction;
  selectedOption: string;
  draft: string;
};
export type ReceivedApprovalDetails = {
  sender: string;
  organizationId: string;
  version: number;
  approvedAt: number;
  deliverableSha256: string;
};
export type DeskConfirmation = {
  id: string;
  number: string;
  recordUrl: string;
  action: DeskAction;
};
