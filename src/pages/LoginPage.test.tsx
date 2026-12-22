import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthProvider, useAuth } from "@/contexts/AuthContext";
import api, { uploadFile } from "@/lib/api";
import RegisterPage from "./RegisterPage";
import LoginPage from "./LoginPage";

// Для input-otp в jsdom нет определения положения всплывающего меню паролей.
document.elementFromPoint ??= () => null;

const fetchMock = vi.fn();
const mockSession = {
  token: "new-session",
  user: { id: "a", name: "Тест", role: "installer" },
  device_token: "new-device",
};
const response = (body: unknown = mockSession, status = 200) => ({
  ok: status === 200, status, json: async () => body,
});
const type = (input: HTMLElement, value: string) => fireEvent.change(input, { target: { value } });

function renderEntry(start = "/login") {
  render(
    <AuthProvider>
      <MemoryRouter initialEntries={[start]} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/register" element={<RegisterPage />} />
          <Route path="/installer" element={<p>Кабинет монтажника</p>} />
        </Routes>
      </MemoryRouter>
    </AuthProvider>,
  );
}

async function enterPhone() {
  renderEntry();
  type(screen.getByPlaceholderText("+7 ___ ___ __ __"), "+70000000000");
  fireEvent.click(screen.getByRole("button", { name: "Продолжить" }));
  return screen.findByLabelText("Пароль");
}

function Session() {
  const { token } = useAuth();
  return <div>{token || "Вход"}</div>;
}

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} });
  vi.stubGlobal("fetch", fetchMock.mockReset().mockResolvedValue(response()));
});
afterEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

describe("Вход по телефону", () => {
  it("ждёт восьмую цифру, сохраняет начальный ноль и запоминает устройство", async () => {
    const password = await enterPhone();
    type(password, "0419");
    expect(fetchMock).not.toHaveBeenCalled();
    type(password, "04192");
    expect(screen.getByText("Войти")).toBeDisabled();
    type(password, "04192563");
    await screen.findByText("Кабинет монтажника");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).pin).toBe("04192563");
    expect(localStorage.getItem("crm_device_token")).toBe("new-device");
  });

  it("отправляет прежний ПИН из 4 цифр только по явному нажатию", async () => {
    type(await enterPhone(), "2751");
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Войти"));
    await screen.findByText("Кабинет монтажника");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).pin).toBe("2751");
  });

  it("после отзыва запомненного устройства предлагает войти заново", async () => {
    localStorage.setItem("crm_device_phone", "+70000000000");
    localStorage.setItem("crm_device_token", "old-device");
    fetchMock.mockResolvedValueOnce(response({ error: "Нужен пароль" }, 403));
    renderEntry();
    await screen.findByText("Продолжить");
    expect(localStorage.getItem("crm_device_token")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("не удаляет запомненный вход из-за сбоя сети", async () => {
    localStorage.setItem("crm_device_phone", "+70000000000");
    localStorage.setItem("crm_device_token", "device");
    fetchMock.mockRejectedValueOnce(new TypeError("offline"));
    renderEntry();
    await screen.findByText("Продолжить");
    expect(localStorage.getItem("crm_device_token")).toBe("device");
  });

  it("при регистрации отклоняет старый ПИН и простой пароль, отправляет подходящий", async () => {
    renderEntry("/register");
    type(screen.getByPlaceholderText("ФИО или название компании"), "Тест");
    type(screen.getByPlaceholderText("+7 ___ ___ __ __"), "+70000000000");
    const numbers = screen.getByText(/Проверка:/).textContent!.match(/\d+/g)!.map(Number);
    type(screen.getByPlaceholderText("Ответ"), String(numbers[0] + numbers[1]));
    for (const pin of ["2751", "12345678", "04192563"]) {
      type(screen.getByLabelText("Придумайте пароль"), pin);
      fireEvent.click(screen.getByText("Зарегистрироваться"));
      if (pin !== "04192563") expect(fetchMock).not.toHaveBeenCalled();
    }
    await screen.findByText("Продолжить");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).pin).toBe("04192563");
  });
});

describe("Отзыв сессии", () => {
  it.each(["api", "upload"])("очищает отозванный вход %s без удаления черновиков", async endpoint => {
    localStorage.setItem("token", "session");
    localStorage.setItem("crm_device_token", "old-device");
    localStorage.setItem("draft", "данные");
    render(<AuthProvider><Session /></AuthProvider>);
    fetchMock.mockResolvedValueOnce(response({ error: "Пароль изменён" }, 401));
    await act(async () => {
      const promise = endpoint === "api" ? api("/api/requests", { auth: true }) : uploadFile(new File([], "1.txt"));
      await expect(promise).rejects.toThrow("Пароль изменён");
    });
    await waitFor(() => expect(screen.getByText("Вход")).toBeInTheDocument());
    expect(localStorage.getItem("crm_device_token")).toBeNull();
    expect(localStorage.getItem("draft")).toBe("данные");
  });

  it("не завершает новый вход по запоздавшему ответу прежнего аккаунта", async () => {
    localStorage.setItem("token", "old");
    render(<AuthProvider><Session /></AuthProvider>);
    fetchMock.mockResolvedValueOnce(response({ error: "Нужен вход" }, 401));
    const request = api("/api/requests", { auth: true });
    localStorage.setItem("token", "another");
    await expect(request).rejects.toThrow("Нужен вход");
    expect(localStorage.getItem("token")).toBe("another");
  });
});
