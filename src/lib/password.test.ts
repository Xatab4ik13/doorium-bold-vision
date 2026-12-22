import { describe, it, expect } from "vitest";
import { isValidPassword, generatePassword } from "./password";

describe("пароль сотрудника", () => {
  it("принимает только 8 цифр", () => {
    expect(isValidPassword("48205917")).toBe(true);
    expect(isValidPassword("1234")).toBe(false);
    expect(isValidPassword("4820591a")).toBe(false);
  });
  it("не принимает простые пароли", () => {
    for (const p of ["00000000", "12345678", "87654321", "12341234"]) expect(isValidPassword(p)).toBe(false);
  });
  it("выданный пароль проходит проверку", () => {
    for (let i = 0; i < 500; i++) expect(isValidPassword(generatePassword())).toBe(true);
  });
});
