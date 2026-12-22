import { act, fireEvent, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import api from "@/lib/api";
import InstallerDashboard from "@/pages/installer/InstallerDashboard";
import MeasurerDashboard from "@/pages/measurer/MeasurerDashboard";
import RequestComments from "./RequestComments";

vi.mock("@/lib/api", () => ({ default: vi.fn() }));
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { id: "self" } }) }));
vi.mock("@/components/dashboard/DashboardLayout", () => ({ default: ({ children }) => children }));
vi.mock("@/hooks/useRequests", () => ({ useRequests: () => ({ requests: [], total: 0, loading: false }) }));

const request = { id: "off-page", client_name: "Клиент", status: "date_agreed", agreed_date: "2026-12-24" };
const comments = [
  { id: "1", author_id: "self", stage: "measurement", text: "Замер выполнен на объекте" },
  { id: "2", author_id: "self", stage: "installation", text: "Привезти материалы" },
  { id: "3", author_id: "self", stage: "measurement", text: "Из другой CRM", is_external: true },
  { id: "4", author_id: "self", stage: "measurement", text: "Удалено", is_deleted: true },
];
const apiMock = vi.mocked(api);

function dashboard(element: JSX.Element) {
  const router = createMemoryRouter([{ path: "/", element }], {
    initialEntries: ["/?city=msk&highlight=off-page"],
    future: { v7_relativeSplatPath: true },
  });
  render(<RouterProvider router={router} future={{ v7_startTransition: true }} />);
  return router;
}

describe("comments and request notifications", () => {
  beforeEach(() => {
    apiMock.mockReset();
    apiMock.mockImplementation(async (url, options) => {
      if (options?.method === "POST") return { id: "new", ...options.body };
      if (url.endsWith("/other")) return { ...request, id: "other", client_name: "Следующий клиент", status: "closed" };
      return url.endsWith("/comments") ? comments : request;
    });
  });

  it("opens an off-page measurement and allows only local measurement comments", async () => {
    const router = dashboard(<MeasurerDashboard />);
    expect(await screen.findByText("Из другой CRM")).toBeInTheDocument();
    expect(router.state.location.search).toBe("?city=msk");
    expect(apiMock).toHaveBeenCalledWith("/api/requests/off-page", { auth: true });
    expect(screen.queryByText("Привезти материалы")).not.toBeInTheDocument();
    expect(screen.queryByText("Удалено")).not.toBeInTheDocument();
    expect(screen.getAllByTitle("Изменить")).toHaveLength(1);
    expect(screen.getAllByTitle("Удалить")).toHaveLength(1);
    expect(screen.getByPlaceholderText("Комментарий к замеру...")).toBeInTheDocument();
    expect(screen.queryByPlaceholderText("Комментарий к монтажу...")).not.toBeInTheDocument();
  });

  it("installers can read measurement comments, reply to installation and keep report fields intact", async () => {
    const router = dashboard(<InstallerDashboard />);
    expect(await screen.findByText("Замер выполнен на объекте")).toBeInTheDocument();
    expect(screen.getAllByTitle("Изменить")).toHaveLength(1);
    expect(screen.queryByPlaceholderText("Комментарий к замеру...")).not.toBeInTheDocument();
    const report = screen.getByPlaceholderText("3 шт. межкомнатные");
    fireEvent.change(report, { target: { value: "Черновик" } });
    fireEvent.change(screen.getByPlaceholderText("Комментарий к монтажу..."), { target: { value: "Принято" } });
    fireEvent.click(screen.getByText("Добавить"));
    expect(await screen.findByText("Принято")).toBeInTheDocument();
    expect(apiMock).toHaveBeenCalledWith("/api/requests/off-page/comments", {
      method: "POST", auth: true, body: { stage: "installation", text: "Принято" },
    });
    await act(async () => { await router.navigate("/?highlight=other"); });
    expect(report).toHaveValue("Черновик");
    expect(apiMock).not.toHaveBeenCalledWith("/api/requests/other", expect.anything());
    fireEvent.click(screen.getByText("Отмена"));
    expect(await screen.findByText("Следующий клиент")).toBeInTheDocument();
    expect(screen.queryByPlaceholderText("3 шт. межкомнатные")).not.toBeInTheDocument();
  });

  it("moderators cannot edit or delete external messages", async () => {
    render(<RequestComments requestId="off-page" currentUserRole="manager" />);
    expect(await screen.findByText("Из другой CRM")).toBeInTheDocument();
    expect(screen.getAllByTitle("Изменить")).toHaveLength(2);
    expect(screen.getAllByTitle("Удалить")).toHaveLength(2);
  });
});
