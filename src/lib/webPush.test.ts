import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import api from "@/lib/api";
import { syncWebPush, unsubscribeWebPush } from "./webPush";

vi.mock("@/lib/api", () => ({ default: vi.fn() }));
const mockApi = vi.mocked(api);
const key = [4, 254, 255];
const publicKey = btoa(String.fromCharCode(...key)).replace(/\+/g, "-").replace(/\//g, "_");

function subscription(bytes = key) {
  return {
    endpoint: "https://push.example.test/subscription",
    toJSON: () => ({ endpoint: "https://push.example.test/subscription" }),
    options: { applicationServerKey: new Uint8Array(bytes).buffer },
    unsubscribe: vi.fn().mockResolvedValue(true),
  };
}

function registration(existing: ReturnType<typeof subscription> | null) {
  const manager = {
    getSubscription: vi.fn().mockResolvedValue(existing),
    subscribe: vi.fn().mockResolvedValue(subscription()),
  };
  return { pushManager: manager } as unknown as ServiceWorkerRegistration;
}

describe("Веб-подписки", () => {
  beforeEach(() => {
    localStorage.setItem("token", "session");
    vi.stubGlobal("Notification", { permission: "granted" });
    mockApi.mockReset().mockResolvedValue({ publicKey });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.removeItem("token");
  });

  it("без существующей подписки ждёт явного включения и загружает VAPID с сервера", async () => {
    const reg = registration(null);
    expect(await syncWebPush(reg, false)).toBe(false);
    expect(api).not.toHaveBeenCalled();
    expect(await syncWebPush(reg, true)).toBe(true);
    expect(api).toHaveBeenCalledWith("/api/push/vapid-public-key", { auth: true });
    expect(reg.pushManager.subscribe).toHaveBeenCalledWith({
      applicationServerKey: new Uint8Array(key), userVisibleOnly: true,
    });
    expect(api).toHaveBeenLastCalledWith("/api/push/subscribe", {
      auth: true, method: "POST", body: { subscription: subscription().toJSON() },
    });
  });

  it("перепривязывает действующую подписку к новой сессии и отключает её при выходе без сети", async () => {
    const existing = subscription();
    const reg = registration(existing);
    expect(await syncWebPush(reg, false)).toBe(true);
    expect(reg.pushManager.subscribe).not.toHaveBeenCalled();
    expect(api).toHaveBeenLastCalledWith("/api/push/subscribe", expect.objectContaining({ auth: true }));
    mockApi.mockRejectedValueOnce(new Error("offline"));
    await unsubscribeWebPush();
    expect(existing.unsubscribe).toHaveBeenCalledOnce();
    expect(api).toHaveBeenLastCalledWith("/api/push/unsubscribe", {
      auth: true, method: "POST", body: { endpoint: existing.endpoint },
    });
  });

  it("обновляет устаревший ключ только после получения нового", async () => {
    const existing = subscription([1, 2, 3]);
    const reg = registration(existing);
    mockApi.mockResolvedValueOnce({ publicKey: null });
    expect(await syncWebPush(reg, false)).toBe(false);
    expect(existing.unsubscribe).not.toHaveBeenCalled();
    expect(await syncWebPush(reg, false)).toBe(true);
    expect(existing.unsubscribe).toHaveBeenCalledOnce();
    expect(reg.pushManager.subscribe).toHaveBeenCalledOnce();
  });

  it("не регистрирует устройство, если владелец сменился во время запроса", async () => {
    const reg = registration(null);
    mockApi.mockImplementationOnce(async () => {
      localStorage.setItem("token", "another-session");
      return { publicKey };
    });
    expect(await syncWebPush(reg, true)).toBe(false);
    expect(reg.pushManager.subscribe).not.toHaveBeenCalled();
    expect(api).toHaveBeenCalledTimes(1);
  });
});
