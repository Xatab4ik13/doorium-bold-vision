// Shared invalidation keeps mounted lists, calendars and statistics in sync after saves.
export const REQUESTS_CHANGED_EVENT = "doorium:requests-changed";

export function notifyRequestsChanged() {
  window.dispatchEvent(new Event(REQUESTS_CHANGED_EVENT));
}