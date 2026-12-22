import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as XLSX from "xlsx";
import { useAuth } from "@/contexts/AuthContext";
import api, { ApiError } from "@/lib/api";
import IssuePasswords from "./IssuePasswords";

vi.mock("@/contexts/AuthContext", () => ({ useAuth: vi.fn() }));
vi.mock("@/lib/api", async (importActual) => ({
  ...await importActual<typeof import("@/lib/api")>(), default: vi.fn(),
}));
vi.mock("xlsx", async (importActual) => ({
  ...await importActual<typeof import("xlsx")>(), writeFile: vi.fn(),
}));

const admin = { id: "a", name: "Тест", role: "admin" as const };
const context = { user: admin, login: vi.fn(), logout: vi.fn(), token: "admin-session", isAuthenticated: true };
const issued = [
  { role: "installer", name: "Первый", active: true, phone: "+70000000001", password: "01582436" },
  { role: "partner", name: "Второй", active: false, phone: "+70000000002", password: "52966038" },
];
const trigger = "Выдать новые пароли всем";
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

describe("Выдача новых паролей администратором", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useAuth).mockReturnValue(context);
  });

  it("не предлагает выдачу пользователю с другой ролью", () => {
    vi.mocked(useAuth).mockReturnValue({ ...context, user: { ...admin, role: "manager" } });
    render(<IssuePasswords onIssued={vi.fn()} />);
    expect(screen.queryByRole("button", { name: trigger })).toBeNull();
  });

  it("при отмене ничего не меняет", () => {
    render(<IssuePasswords onIssued={vi.fn()} />);
    click(trigger);
    expect(screen.getByRole("alertdialog")).toHaveClass("dashboard-theme");
    expect(screen.getByRole("alertdialog")).toHaveTextContent("включая неактивные аккаунты");
    click("Отмена");
    expect(api).not.toHaveBeenCalled();
    expect(XLSX.writeFile).not.toHaveBeenCalled();
  });

  it("обновляет сессию, сохраняет 8 цифр с ведущим нулём в файле и не повторяет POST при скачивании", async () => {
    const onIssued = vi.fn();
    vi.mocked(api).mockResolvedValueOnce({ users: issued, token: "renewed" });
    render(<IssuePasswords onIssued={onIssued} />);
    click(trigger);
    click("Выдать пароли");
    await screen.findByText("Пароли выданы");
    expect(api).toHaveBeenCalledWith("/api/users/reset-passwords", { auth: true, method: "POST" });
    expect(context.login).toHaveBeenCalledWith("renewed", admin);
    expect(onIssued).toHaveBeenCalledOnce();
    expect(XLSX.writeFile).toHaveBeenCalledOnce();
    const [book, filename] = vi.mocked(XLSX.writeFile).mock.calls[0];
    expect(filename).toMatch(/\.xlsx$/);
    const sheet = book.Sheets["Пароли"];
    const saved = XLSX.read(XLSX.write(book, { type: "array", bookType: "xlsx" }), { type: "array" });
    expect(saved.Sheets["Пароли"].D2).toMatchObject({ t: "s", v: issued[0].password });
    expect(sheet.D2).toMatchObject({ t: "s", v: issued[0].password });
    expect(sheet.B2.v).toBe("Монтажник");
    expect(sheet.E3.v).toBe("Не активен");
    expect(document.body.textContent).not.toContain(issued[0].password);
    expect(JSON.stringify(window.localStorage)).not.toContain(issued[0].password);
    click("Скачать Excel ещё раз");
    expect(XLSX.writeFile).toHaveBeenCalledTimes(2);
    click("Закрыть");
    click(trigger);
    expect(screen.queryByText("Скачать Excel ещё раз")).toBeNull();
    expect(api).toHaveBeenCalledOnce();
  });

  it("после ошибки записи файла предлагает снова скачать те же пароли", async () => {
    vi.mocked(api).mockResolvedValueOnce({ users: issued });
    vi.mocked(XLSX.writeFile).mockImplementationOnce(() => { throw Error("disk"); });
    render(<IssuePasswords onIssued={vi.fn()} />);
    click(trigger);
    click("Выдать пароли");
    expect(await screen.findByRole("alert")).toHaveTextContent("Пароли уже изменены");
    click("Скачать Excel ещё раз");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(XLSX.writeFile).toHaveBeenCalledTimes(2);
    expect(api).toHaveBeenCalledOnce();
    expect(context.login).not.toHaveBeenCalled();
  });

  it("объясняет, почему повторная выдача временно заблокирована", async () => {
    vi.mocked(api).mockRejectedValueOnce(new ApiError("Проверьте загрузки.", 429));
    render(<IssuePasswords onIssued={vi.fn()} />);
    click(trigger);
    click("Выдать пароли");
    expect(await screen.findByRole("alert")).toHaveTextContent("Проверьте загрузки.");
    expect(XLSX.writeFile).not.toHaveBeenCalled();
    expect(api).toHaveBeenCalledOnce();
  });

  it("после сетевого сбоя не запускает сброс автоматически и не скачивает файл", async () => {
    vi.mocked(api).mockRejectedValueOnce(new Error("offline"));
    render(<IssuePasswords onIssued={vi.fn()} />);
    click(trigger);
    click("Выдать пароли");
    expect(await screen.findByRole("alert")).toHaveTextContent("Не удалось подтвердить");
    expect(screen.queryByText("Выдать пароли")).toBeNull();
    expect(api).toHaveBeenCalledOnce();
    expect(XLSX.writeFile).not.toHaveBeenCalled();
  });

  it("не запускает два сброса по двойному нажатию и не формирует пустой файл", async () => {
    let complete: (data: { users: [] }) => void;
    vi.mocked(api).mockReturnValueOnce(new Promise((resolve) => { complete = resolve; }));
    render(<IssuePasswords onIssued={vi.fn()} />);
    click(trigger);
    click("Выдать пароли");
    expect(screen.getByRole("button", { name: "Выдать пароли" })).toBeDisabled();
    click("Выдать пароли");
    await waitFor(() => expect(api).toHaveBeenCalledOnce());
    await act(async () => complete({ users: [] }));
    expect(screen.getByText("Нет аккаунтов для смены пароля")).toBeVisible();
    expect(XLSX.writeFile).not.toHaveBeenCalled();
  });
});
