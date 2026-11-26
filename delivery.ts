import { z } from "zod";

export const deliveryCode = z.enum([
  "accepted", "not_configured", "rejected", "quota_exhausted", "unavailable", "interrupted",
]);
export type DeliveryCode = z.infer<typeof deliveryCode>;

export const deliveryResult = z.object({
  recipient: z.number().int().min(1).max(4),
  code: deliveryCode,
  requestId: z.string().optional(),
  receipt: z.string().optional(),
});
export type DeliveryResult = z.infer<typeof deliveryResult>;

export const deliveryBatch = z.object({
  at: z.iso.datetime(),
  source: z.enum(["automatic", "manual", "test"]),
  deliveries: z.array(deliveryResult).min(1).max(4),
});
export type DeliveryBatch = z.infer<typeof deliveryBatch>;

export const resultLabels: Record<DeliveryCode, string> = {
  accepted: "Accepted by Pushover",
  not_configured: "Application token or recipient key is missing",
  rejected: "Rejected by Pushover. Check the keys and device names",
  quota_exhausted: "Pushover quota exhausted",
  unavailable: "Pushover unavailable after retry",
  interrupted: "Delivery interrupted",
};

export const statusChannel = "delivery-status";
