import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import api from "@/lib/api";
import { useRequestHistory } from "./useRequestHistory";

vi.mock("@/lib/api", () => ({ default: vi.fn() }));
vi.mock("sonner", () => ({ toast: { info: vi.fn(), error: vi.fn() } }));

describe("bounded order history", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api).mockResolvedValue({ data: [], total: 61 });
  });

  it.each([
    ["measurer", "measurement_done,closed"],
    ["installer", "closed"],
    ["partner", "closed,cancelled"],
  ] as const)("keeps %s history statuses and requests thirty rows", async (role, statuses) => {
    const { result } = renderHook(() => useRequestHistory(role, ""));
    await act(async () => { await Promise.resolve(); });
    const query = new URL(String(vi.mocked(api).mock.calls[0][0]), "https://test.local").searchParams;
    expect(query.get("statuses")).toBe(statuses);
    expect(query.get("limit")).toBe("30");
    expect(result.current.total).toBe(61);
    expect(result.current.totalPages).toBe(3);
  });

  it("searches the whole history from page one instead of the current page", async () => {
    const { result, rerender } = renderHook(({ search }) => useRequestHistory("partner", search), {
      initialProps: { search: "" },
    });
    await act(async () => { await Promise.resolve(); });
    await act(async () => { result.current.setPage(3); });
    rerender({ search: "+7 900" });
    await act(async () => { await Promise.resolve(); });
    const calls = vi.mocked(api).mock.calls;
    const query = new URL(String(calls.at(-1)?.[0]), "https://test.local").searchParams;
    expect(query.get("page")).toBe("1");
    expect(query.get("search")).toBe("+7 900");
    expect(query.get("search_fields")).toBe("partner_history");
  });
});