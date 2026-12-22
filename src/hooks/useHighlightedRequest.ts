import { useEffect, useRef } from "react";
import { useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import api from "@/lib/api";
import type { ApiRequest } from "./useRequests";

// Уведомление может относиться к заявке за пределами текущей страницы.
export function useHighlightedRequest(
  selectedId: string | undefined,
  select: (request: ApiRequest) => void,
  loading = false,
  key: "highlight" | "open" = "highlight",
) {
  const [params, setParams] = useSearchParams();
  const id = params.get(key);
  const detailRef = useRef<HTMLDivElement>(null);
  const scrollTo = useRef<string | null>(null);

  useEffect(() => {
    // Пока открыт другой отчёт, ждём его закрытия, не сбрасывая введённые данные.
    if (!id || (selectedId && selectedId !== id)) return;
    let cancelled = false;
    const consume = () => {
      const next = new URLSearchParams(params);
      next.delete(key);
      setParams(next, { replace: true });
    };
    if (selectedId === id) {
      consume();
      return;
    }
    api<ApiRequest>(`/api/requests/${encodeURIComponent(id)}`, { auth: true })
      .then((request) => {
        if (cancelled) return;
        if (request?.id !== id) throw new Error("Заявка недоступна");
        scrollTo.current = id;
        select(request);
        consume();
      })
      .catch(() => {
        if (cancelled) return;
        toast.error("Не удалось открыть заявку из уведомления");
        consume();
      });
    return () => { cancelled = true; };
  }, [id, key, params, setParams, selectedId, select]);

  useEffect(() => {
    if (!loading && selectedId && selectedId === scrollTo.current) {
      detailRef.current?.scrollIntoView?.({ block: "start" });
      scrollTo.current = null;
    }
  }, [selectedId, loading]);

  return detailRef;
}
