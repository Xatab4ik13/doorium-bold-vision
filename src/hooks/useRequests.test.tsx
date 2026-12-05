import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import api from "@/lib/api";
import { useRequests, type ApiRequest } from "./useRequests";

vi.mock("@/lib/api", () => ({ default: vi.fn() }));
vi.mock("sonner", () => ({ toast: { info: vi.fn(), error: vi.fn() } }));

const apiMock = vi.mocked(api);
const request = (id: string): ApiRequest => ({
  id,
  number: `REQ-${id}`,
  type: "installation",
  status: "date_agreed",
  client_name: id,
  client_phone: "+7 900 000-00-00",
  client_address: "Москва",
  source: "site",
  created_at: "2026-12-01T09:00:00Z",
});
const page = (data: ApiRequest[] = []) => ({ data, total: data.length, page: 1, limit: 1000 });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

describe("useRequests optimization", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("requests only the visible calendar period with an explicit limit", async () => {
    apiMock.mockResolvedValue(page() as any);
    renderHook(() => useRequests({
      scheduled: true,
      dateField: "agreed_date",
      dateFrom: "2026-11-30",
      dateTo: "2027-01-03",
      limit: 1000,
      notifyOnNew: false,
    }));
    await act(async () => { await Promise.resolve(); });

    await vi.waitFor(() => expect(apiMock).toHaveBeenCalledTimes(1));
    const endpoint = apiMock.mock.calls[0][0] as string;
    expect(endpoint).toContain("scheduled=1");
    expect(endpoint).toContain("date_field=agreed_date");
    expect(endpoint).toContain("date_from=2026-11-30");
    expect(endpoint).toContain("date_to=2027-01-03");
    expect(endpoint).toContain("limit=1000");
    expect(endpoint).not.toContain("limit=10000");
  });

  it("does not poll a hidden tab and refreshes immediately on return", async () => {
    vi.useFakeTimers();
    apiMock.mockResolvedValue(page() as any);
    const { unmount } = renderHook(() => useRequests({ pollInterval: 10000 }));
    await act(async () => { await Promise.resolve(); });
    expect(apiMock).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    apiMock.mockClear();
    act(() => { vi.advanceTimersByTime(30000); });
    expect(apiMock).not.toHaveBeenCalled();

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
    });
    expect(apiMock).toHaveBeenCalledTimes(1);
    unmount();
  });

  it("does not let a stale response replace newer data", async () => {
    const oldResponse = deferred<any>();
    const newResponse = deferred<any>();
    apiMock.mockImplementation((endpoint: string) =>
      endpoint.includes("2026-11-01") ? oldResponse.promise : newResponse.promise
    );

    const { result, rerender } = renderHook(
      ({ dateFrom }: { dateFrom: string }) => useRequests({ dateFrom, pollInterval: null }),
      { initialProps: { dateFrom: "2026-11-01" } },
    );
    rerender({ dateFrom: "2026-12-01" });

    await act(async () => {
      newResponse.resolve(page([request("new")]));
      await newResponse.promise;
    });
    await vi.waitFor(() => expect(result.current.requests[0]?.id).toBe("new"));

    await act(async () => {
      oldResponse.resolve(page([request("old")]));
      await oldResponse.promise;
    });
    expect(result.current.requests[0]?.id).toBe("new");
  });
});
