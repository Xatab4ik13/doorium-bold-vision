import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import api from "@/lib/api";
import AccountDetailModal from "./AccountDetailModal";

vi.mock("@/lib/api", () => ({ default: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const user = { id: "tester", name: "Тест", role: "partner" as const, active: true, created_at: "2026-01-01" };
const testPush = () => screen.getByRole("button", { name: "Отправить тестовое уведомление" });

describe("Уведомления в карточке аккаунта", () => {
  beforeEach(() => vi.clearAllMocks());

  it("отправляет тестовый push только по кнопке, не передаёт данные профиля", async () => {
    const onSave = vi.fn();
    vi.mocked(api).mockResolvedValueOnce({ sent: 1, results: [{ status: "sent" }] });
    render(<AccountDetailModal user={user} onClose={vi.fn()} onSave={onSave} />);
    expect(api).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(testPush()); });
    expect(api).toHaveBeenCalledWith("/api/admin/push-test", {
      auth: true, method: "POST", body: { user_id: user.id },
    });
    expect(toast.success).toHaveBeenCalledOnce();
    expect(onSave).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByText("Сохранить")); });
    expect(onSave).toHaveBeenCalledWith(user.id, {
      name: user.name, active: true, role: user.role, notes: undefined,
      phone: undefined, pin: undefined, email: undefined,
    });
    expect(api).toHaveBeenCalledTimes(1);
  });

  it("не предлагает отправку на отключённый аккаунт и предупреждает об отсутствии устройств", async () => {
    const props = { onClose: vi.fn(), onSave: vi.fn() };
    const { rerender } = render(<AccountDetailModal key="off" user={{...user, active: false}} {...props} />);
    expect(testPush()).toBeDisabled();
    rerender(<AccountDetailModal key="on" user={user} {...props} />);
    vi.mocked(api).mockResolvedValueOnce({ sent: 0, results: [{ status: "no_devices" }] });
    await act(async () => { fireEvent.click(testPush()); });
    expect(toast.error).toHaveBeenCalledWith("У пользователя нет устройств с включёнными уведомлениями");
    expect(toast.success).not.toHaveBeenCalled();
  });
});
