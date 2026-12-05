import { useState } from "react";
import { useRequests } from "@/hooks/useRequests";

const HISTORY_STATUSES = {
  measurer: "measurement_done,closed",
  installer: "closed",
  partner: "closed,cancelled",
};

export function useRequestHistory(role: keyof typeof HISTORY_STATUSES, search: string) {
  const [position, setPosition] = useState({ search, page: 1 });
  const page = position.search === search ? position.page : 1;
  const limit = 30;
  const result = useRequests({
    page,
    limit,
    statuses: HISTORY_STATUSES[role],
    search,
    searchFields: role === "partner" ? "partner_history" : "history",
    notifyOnNew: false,
  });

  return {
    ...result,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(result.total / limit)),
    setPage: (next: number) => setPosition({ search, page: next }),
  };
}