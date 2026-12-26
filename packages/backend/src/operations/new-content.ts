// A fixed deployment boundary, read once and shared by the producer, consumer and schedules.
const configured = process.env.AIHOT_NEW_CONTENT_SINCE;
export const newContentSince = configured ? new Date(configured) : null;
if (newContentSince && (!Number.isFinite(newContentSince.getTime()) || newContentSince.toISOString() !== configured)) {
  throw new Error("AIHOT_NEW_CONTENT_SINCE must be a UTC ISO timestamp with milliseconds");
}

export function withinNewContentWindow(date: Date | null | undefined, discoveredAt?: Date): boolean {
  return !newContentSince || (!!date && date >= newContentSince && (!discoveredAt || discoveredAt >= newContentSince));
}

export class OutsideNewContentWindow extends Error {
  constructor() { super("Outside the new-content recovery window"); }
}
