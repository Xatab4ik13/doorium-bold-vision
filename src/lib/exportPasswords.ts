import * as XLSX from "xlsx";
import { roleLabels, type UserRole } from "@/data/mockDashboard";
import { formatDate } from "@/lib/formatDate";
import { formatPhone } from "@/lib/formatPhone";

export interface IssuedPassword {
  name: string;
  role: UserRole;
  phone: string;
  active: boolean;
  password: string;
}

// Строковые ячейки сохраняют ведущие нули в паролях и знак «+» в телефонах.
export function exportPasswords(users: IssuedPassword[]) {
  const rows = users.map((user) => ({
    Имя: user.name,
    Роль: roleLabels[user.role] || user.role,
    Телефон: formatPhone(user.phone),
    Пароль: user.password,
    Статус: user.active ? "Активен" : "Не активен",
  }));
  const sheet = XLSX.utils.json_to_sheet(rows);
  sheet["!cols"] = [34, 16, 20, 12, 14].map((wch) => ({ wch }));
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, "Пароли");
  XLSX.writeFile(workbook, `пароли-doorium-${formatDate(new Date().toISOString())}.xlsx`);
}
