import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { isValidPassword } from "@/lib/password";
import AccountDetailModal from "./AccountDetailModal";
import CreateAccountModal from "./CreateAccountModal";

const user = { id: "one", name: "Тест", role: "installer" as const, active: true, created_at: "2026-01-01" };

describe("Пароли в формах аккаунта", () => {
  it("для нового аккаунта принимает восемь цифр, включая начальный ноль", () => {
    const save = vi.fn();
    render(<CreateAccountModal onClose={vi.fn()} onSave={save} />);
    const password = screen.getByLabelText(/Пароль \(8 цифр\)/);
    const create = screen.getByRole("button", { name: "Создать" });
    fireEvent.change(screen.getByPlaceholderText(/Иванов/), { target: { value: user.name } });
    fireEvent.change(screen.getByPlaceholderText("+7 999 999 99 99"), { target: { value: "+70000000000" } });
    for (const pin of ["1234", "12345678", "00000000", "12341234"]) {
      fireEvent.change(password, { target: { value: pin } });
      expect(create).toBeDisabled();
    }
    fireEvent.change(password, { target: { value: "01582436" } });
    fireEvent.click(create);
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ pin: "01582436" }));
  });

  it("оставляет пароль без изменений при сохранении других полей", async () => {
    const save = vi.fn();
    render(<AccountDetailModal user={user} onClose={vi.fn()} onSave={save} />);
    expect(screen.getByLabelText(/Новый пароль/)).toHaveValue("");
    await act(async () => { fireEvent.click(screen.getByText("Сохранить")); });
    expect(save.mock.calls[0][1].pin).toBeUndefined();
  });

  it("позволяет выдать новый пароль одному пользователю", async () => {
    const save = vi.fn();
    render(<AccountDetailModal user={user} onClose={vi.fn()} onSave={save} />);
    const input = screen.getByLabelText(/Новый пароль/) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "1234" } });
    expect(screen.getByText("Сохранить")).toBeDisabled();
    fireEvent.click(screen.getByText("Сгенерировать"));
    expect(input.type).toBe("text");
    expect(isValidPassword(input.value)).toBe(true);
    fireEvent.click(screen.getByLabelText("Скрыть пароль"));
    expect(input.type).toBe("password");
    await act(async () => { fireEvent.click(screen.getByText("Сохранить")); });
    expect(save).toHaveBeenCalledWith(user.id, expect.objectContaining({ pin: input.value }));
  });
});
