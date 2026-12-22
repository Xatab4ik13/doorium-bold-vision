import { useState } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AddressInput from "./AddressInput";

function Field({ city = "Москва", publicForm = false }) {
  const [address, setAddress] = useState("");
  return <AddressInput value={address} onChange={setAddress} city={city} publicForm={publicForm} />;
}

const input = () => screen.getByRole("combobox", { name: "Адрес" });
const typeAddress = (value: string) => fireEvent.change(input(), { target: { value } });
const advance = async (ms = 300) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
const response = (value: string) => ({ ok: true, json: async () => ({ suggestions: [{ value, address: value + ", д. 2" }] }) });
const request = vi.fn();

describe("Подсказки адресов", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", request.mockReset());
    localStorage.setItem("token", "test-session");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    localStorage.removeItem("token");
  });

  it("отправляет только город и адрес через CRM и подставляет полный адрес с клавиатуры", async () => {
    request.mockResolvedValueOnce(response("г Москва, ул Тверская"));
    render(<Field />);
    typeAddress(" Тв ");
    await advance();
    typeAddress("Тве");
    await advance(250);
    typeAddress(" Твер ");
    await advance(299);
    expect(request).not.toHaveBeenCalled();
    await advance(1);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(expect.stringMatching(/\/api\/addresses\/suggest$/), expect.objectContaining({
      method: "POST",
      headers: expect.objectContaining({ Authorization: "Bearer test-session" }),
      body: JSON.stringify({ city: "Москва", query: "Твер" }),
    }));
    expect(screen.getByRole("option")).toHaveTextContent("г Москва, ул Тверская");
    fireEvent.keyDown(input(), { key: "ArrowDown" });
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(input()).toHaveValue("г Москва, ул Тверская, д. 2");
    await advance();
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("на сайте использует публичный маршрут без передачи сохранённого JWT", async () => {
    request.mockResolvedValueOnce(response("Невский проспект"));
    render(<Field publicForm city="Санкт-Петербург" />);
    typeAddress("Невский");
    await advance();
    const [url, options] = request.mock.calls[0];
    expect(url).toMatch(/\/api\/addresses\/suggest\/public$/);
    expect(options.headers).not.toHaveProperty("Authorization");
    expect(JSON.parse(options.body)).toEqual({ city: "Санкт-Петербург", query: "Невский" });
    fireEvent.click(screen.getByRole("option"));
    expect(input()).toHaveValue("Невский проспект, д. 2");
  });

  it("при смене города отменяет старый запрос и игнорирует запоздавший ответ", async () => {
    let complete!: (value: ReturnType<typeof response>) => void;
    request.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
    request.mockResolvedValueOnce(response("Новый адрес"));
    const { rerender } = render(<Field city="" />);
    typeAddress("Ленина");
    await advance();
    expect(request).not.toHaveBeenCalled();
    rerender(<Field />);
    await advance();
    rerender(<Field city="Санкт-Петербург" />);
    expect(request.mock.calls[0][1].signal.aborted).toBe(true);
    await advance();
    await act(async () => { complete(response("Старый адрес")); });
    expect(screen.getByRole("option")).toHaveTextContent("Новый адрес");
    fireEvent.keyDown(input(), { key: "Escape" });
    expect(screen.queryByRole("option")).toBeNull();
  });

  it("при ошибке не мешает ручному вводу и отменяет поиск при размонтировании", async () => {
    request.mockRejectedValueOnce(new Error("offline"));
    const { unmount } = render(<Field />);
    typeAddress("Мира");
    await advance();
    expect(screen.queryByRole("listbox")).toBeNull();
    typeAddress("Мира, д. 1");
    expect(input()).toHaveValue("Мира, д. 1");
    unmount();
    await advance();
    expect(request).toHaveBeenCalledTimes(1);
  });
});
