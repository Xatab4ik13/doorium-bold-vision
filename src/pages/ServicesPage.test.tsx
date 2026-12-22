import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import api from "@/lib/api";
import ServicesPage from "./ServicesPage";

vi.mock("@/components/Header", () => ({ default: () => null }));
vi.mock("@/components/Footer", () => ({ default: () => null }));
vi.mock("@/lib/api", () => ({ default: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/data/priceData", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/data/priceData")>(),
  priceData: {},
}));

function fillForm(address = "Тестовая ул., д. 1") {
  render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}><ServicesPage /></MemoryRouter>);
  const form = within(screen.getByRole("form", { name: "Оставить заявку" }));
  const setValue = (placeholder: string, value: string) =>
    fireEvent.change(form.getByPlaceholderText(placeholder), { target: { value } });
  setValue("Ваше имя", "Тест");
  setValue("+7 (___) ___-__-__", "+70000000000");
  setValue("Улица, дом, квартира", address);
  setValue("Дополнительная информация", "Вторая дверь");
  return form;
}

describe("Форма на странице услуг", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.stubGlobal("scrollTo", vi.fn());
    vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false }));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("запрашивает подсказки без авторизации и данных заказчика", async () => {
    vi.mocked(api).mockResolvedValueOnce({ suggestions: [] });
    fillForm("Тверская");
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(api).toHaveBeenCalledWith("/api/addresses/suggest/public", {
      method: "POST", auth: false, signal: expect.any(AbortSignal),
      body: { city: "Москва", query: "Тверская" },
    });
  });

  it("не отправляет заявку без адреса", () => {
    const form = fillForm("  ");
    fireEvent.click(form.getByText("ОТПРАВИТЬ"));
    expect(form.getByText("Введите адрес")).toBeInTheDocument();
    expect(api).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("сохраняет введённые данные при отказе сервера и повторно отправляет выбранную услугу", async () => {
    vi.mocked(api).mockRejectedValueOnce(new Error("Ошибка создания заявки")).mockResolvedValueOnce({ id: "saved" });
    const form = fillForm();
    fireEvent.click(form.getByText("Санкт-Петербург"));
    fireEvent.click(form.getByText("Установка входных дверей"));
    await act(async () => { fireEvent.click(form.getByText("ОТПРАВИТЬ")); });
    expect(toast.error).toHaveBeenCalledWith("Ошибка создания заявки");
    expect(toast.success).not.toHaveBeenCalled();
    expect(form.getByPlaceholderText("Улица, дом, квартира")).toHaveValue("Тестовая ул., д. 1");
    await act(async () => { fireEvent.click(form.getByText("ОТПРАВИТЬ")); });
    expect(api).toHaveBeenLastCalledWith("/api/requests/public", {
      method: "POST",
      body: {
        client_name: "Тест", client_phone: "+7 000 000 00 00", client_address: "Тестовая ул., д. 1",
        city: "Санкт-Петербург", type: "installation", source: "site",
        work_description: "Установка входных дверей\nВторая дверь",
      },
    });
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(form.getByPlaceholderText("Улица, дом, квартира")).toHaveValue("");
  });

  it("не очищает форму при ответе без подтверждения сохранения", async () => {
    vi.mocked(api).mockResolvedValueOnce({});
    const form = fillForm();
    await act(async () => { fireEvent.click(form.getByText("ОТПРАВИТЬ")); });
    expect(toast.error).toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(form.getByPlaceholderText("Ваше имя")).toHaveValue("Тест");
  });
});
