import { useState, useEffect, useCallback, useRef } from "react";
import api from "@/lib/api";
import { toast } from "sonner";
import { notifyRequestsChanged, REQUESTS_CHANGED_EVENT } from "@/lib/requestEvents";

export interface ApiRequest {
  id: string;
  number: string;
  type: "measurement" | "installation" | "reclamation";
  status: string;
  client_name: string;
  client_phone: string;
  client_address: string;
  city?: string;
  extra_name?: string;
  extra_phone?: string;
  status_comment?: string;
  work_description?: string;
  notes?: string;
  partner_notes?: string;
  photos?: { url: string; type: string; stage: string; uploaded_at: string }[];
  interior_doors?: number;
  entrance_doors?: number;
  partitions?: number;
  entrance_panels?: number;
  baseboard_meters?: number;
  portals?: number;
  pencil_cases?: number;
  parent_request_id?: string;
  source: "site" | "partner" | "bridge";
  partner_id?: string;
  partner_name?: string;
  partner_phone?: string;
  measurer_id?: string;
  installer_id?: string;
  installer_2_id?: string;
  installer_3_id?: string;
  installer_4_id?: string;
  manager_id?: string;
  agreed_date?: string;
  accepted_at?: string;
  amount?: number;
  closed_at?: string;
  created_at: string;
  updated_at?: string;
  external_id?: string;
  external_system?: string;
  external_synced_at?: string;
}

export interface ApiUser {
  id: string;
  name: string;
  role: string;
  telegram_id?: string;
  phone?: string;
  active: boolean;
}

export interface DashboardTopEntry {
  id: string;
  name: string;
  role: string;
  completed: number;
}

export interface DashboardStatsResponse {
  stats: {
    total: number;
    newCount: number;
    pendingCount: number;
    inProgress: number;
    completed: number;
    reclamations: number;
  };
  weekly: { date: string; created: number; done: number }[];
  funnel: { status: string; value: number }[];
  topInstallers: DashboardTopEntry[];
  topMeasurers: DashboardTopEntry[];
  topPartners: DashboardTopEntry[];
}

const POLL_INTERVAL = 10000;
const FULL_FETCH_LIMIT = 10000;

interface UseRequestsOptions {
  page?: number;
  statuses?: string;
  search?: string;
  searchFields?: "history" | "partner_history" | "files";
  includeFileStats?: boolean;
  type?: string;
  sort?: "role_dashboard";
  scheduled?: boolean;
  dateFrom?: string;
  dateTo?: string;
  dateField?: "created_at" | "closed_at" | "agreed_date";
  limit?: number;
  quick?: string;
  pollInterval?: number | null;
  autoFetch?: boolean;
  notifyOnNew?: boolean;
}

export function useRequests(options: UseRequestsOptions = {}) {
  const {
    page = 1,
    statuses,
    search,
    searchFields,
    includeFileStats = false,
    type,
    sort,
    scheduled = false,
    dateFrom,
    dateTo,
    dateField,
    limit = FULL_FETCH_LIMIT,
    quick,
    pollInterval = POLL_INTERVAL,
    autoFetch = true,
    notifyOnNew = true,
  } = options;
  const [requests, setRequests] = useState<ApiRequest[]>([]);
  const [total, setTotal] = useState(0);
  const [fileStats, setFileStats] = useState({ requestsWithFiles: 0, totalFiles: 0 });
  const [loading, setLoading] = useState(autoFetch);
  const prevCountRef = useRef<number | null>(null);
  const requestSeqRef = useRef(0);

  const fetchRequests = useCallback(async (silent = false) => {
    const requestSeq = ++requestSeqRef.current;
    try {
      if (!silent) setLoading(true);
      const params = new URLSearchParams({ page: String(page), limit: String(limit), include_counts: "0" });
      if (statuses) params.set("statuses", statuses);
      if (search) params.set("search", search);
      if (searchFields) params.set("search_fields", searchFields);
      if (includeFileStats) params.set("include_file_stats", "1");
      if (type && type !== "all") params.set("type", type);
      if (sort) params.set("sort", sort);
      if (scheduled) params.set("scheduled", "1");
      if (dateFrom) params.set("date_from", dateFrom);
      if (dateTo) params.set("date_to", dateTo);
      if (dateField) params.set("date_field", dateField);
      if (quick) params.set("quick", quick);
      const response = await api<ApiRequest[] | { data: ApiRequest[]; total: number; fileStats?: typeof fileStats }>(`/api/requests?${params.toString()}`, { auth: true });
      if (requestSeq !== requestSeqRef.current) return;
      const data = Array.isArray(response) ? response : response.data;

      if (notifyOnNew && prevCountRef.current !== null && data.length > prevCountRef.current) {
        const newCount = data.length - prevCountRef.current;
        toast.info(`🔔 ${newCount === 1 ? 'Новая заявка!' : `Новых заявок: ${newCount}`}`, {
          duration: 5000,
          position: "top-right",
        });
      }
      prevCountRef.current = data.length;
      setRequests(data);
      setTotal(Array.isArray(response) ? data.length : response.total);
      if (!Array.isArray(response) && response.fileStats) setFileStats(response.fileStats);
    } catch (err: any) {
      if (requestSeq === requestSeqRef.current && !silent) toast.error(err.message || "Ошибка загрузки заявок");
    } finally {
      if (requestSeq === requestSeqRef.current) setLoading(false);
    }
  }, [page, statuses, search, searchFields, includeFileStats, type, sort, scheduled, dateFrom, dateTo, dateField, limit, quick, notifyOnNew]);

  useEffect(() => {
    if (!autoFetch) {
      setLoading(false);
      return;
    }

    fetchRequests();
    const timer = pollInterval && pollInterval > 0
      ? setInterval(() => {
          if (document.visibilityState === "visible") fetchRequests(true);
        }, pollInterval)
      : null;
    const handleVisibility = () => {
      if (document.visibilityState === "visible") fetchRequests(true);
    };
    document.addEventListener("visibilitychange", handleVisibility);
    const handleChanged = () => fetchRequests(true);
    window.addEventListener(REQUESTS_CHANGED_EVENT, handleChanged);

    return () => {
      requestSeqRef.current += 1;
      if (timer) clearInterval(timer);
      document.removeEventListener("visibilitychange", handleVisibility);
      window.removeEventListener(REQUESTS_CHANGED_EVENT, handleChanged);
    };
  }, [fetchRequests, pollInterval, autoFetch]);

  const updateRequest = useCallback(async (id: string, updates: Partial<ApiRequest>) => {
    try {
      const updated = await api<ApiRequest>(`/api/requests/${id}`, {
        method: "PUT",
        body: updates,
        auth: true,
      });

      requestSeqRef.current += 1;
      setRequests(prev => prev.map((r) => {
        if (r.id !== id) return r;
        return { ...r, ...updated };
      }));
      notifyRequestsChanged();
      return updated;
    } catch (err: any) {
      toast.error(err.message || "Ошибка обновления");
      throw err;
    }
  }, []);

  const createRequest = useCallback(async (data: Partial<ApiRequest>) => {
    try {
      const created = await api<ApiRequest>("/api/requests", {
        method: "POST",
        body: data,
        auth: true,
      });
      requestSeqRef.current += 1;
      setRequests(prev => [created, ...prev]);
      prevCountRef.current = (prevCountRef.current || 0) + 1;
      notifyRequestsChanged();
      return created;
    } catch (err: any) {
      toast.error(err.message || "Ошибка создания");
      throw err;
    }
  }, []);

  const deleteRequest = useCallback(async (id: string) => {
    try {
      await api(`/api/requests/${id}`, { method: "DELETE", auth: true });
      requestSeqRef.current += 1;
      setRequests(prev => prev.filter((r) => r.id !== id));
      prevCountRef.current = (prevCountRef.current || 0) - 1;
      notifyRequestsChanged();
    } catch (err: any) {
      toast.error(err.message || "Ошибка удаления");
      throw err;
    }
  }, []);

  return { requests, total, fileStats, loading, fetchRequests, updateRequest, createRequest, deleteRequest, setRequests };
}

export function useDashboardStats(pollInterval = 60000) {
  const [data, setData] = useState<DashboardStatsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const requestSeqRef = useRef(0);

  const fetchStats = useCallback(async (silent = false) => {
    const requestSeq = ++requestSeqRef.current;
    try {
      if (!silent) setLoading(true);
      const response = await api<DashboardStatsResponse>("/api/requests/dashboard-stats", { auth: true });
      if (requestSeq === requestSeqRef.current) setData(response);
    } catch (err: any) {
      if (requestSeq === requestSeqRef.current && !silent) toast.error(err.message || "Ошибка загрузки статистики");
    } finally {
      if (requestSeq === requestSeqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchStats();
    const timer = pollInterval > 0
      ? setInterval(() => {
          if (document.visibilityState === "visible") fetchStats(true);
        }, pollInterval)
      : null;
    const handleVisibility = () => {
      if (document.visibilityState === "visible") fetchStats(true);
    };
    document.addEventListener("visibilitychange", handleVisibility);
    const handleChanged = () => fetchStats(true);
    window.addEventListener(REQUESTS_CHANGED_EVENT, handleChanged);
    return () => {
      requestSeqRef.current += 1;
      if (timer) clearInterval(timer);
      document.removeEventListener("visibilitychange", handleVisibility);
      window.removeEventListener(REQUESTS_CHANGED_EVENT, handleChanged);
    };
  }, [fetchStats, pollInterval]);

  return { data, loading, refetch: fetchStats };
}

export function useUsers(skip = false) {
  const [users, setUsers] = useState<ApiUser[]>([]);
  const [loading, setLoading] = useState(!skip);

  useEffect(() => {
    if (skip) return;
    api<ApiUser[]>("/api/users", { auth: true })
      .then(setUsers)
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [skip]);

  const getUserName = useCallback((id?: string) => {
    if (!id) return undefined;
    return users.find((u) => u.id === id)?.name;
  }, [users]);

  const getUser = useCallback((id?: string) => {
    if (!id) return undefined;
    return users.find((u) => u.id === id);
  }, [users]);

  const getByRole = useCallback((role: string) => {
    return users.filter((u) => u.role === role && u.active);
  }, [users]);

  return { users, loading, getUserName, getUser, getByRole };
}
