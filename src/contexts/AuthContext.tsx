import { createContext, useContext, useState, useEffect, useCallback, type ReactNode } from "react";
import { unsubscribeWebPush } from "@/lib/webPush";

interface User {
  id: string;
  name: string;
  role: "admin" | "manager" | "measurer" | "installer" | "partner";
}

interface AuthContextType {
  user: User | null;
  token: string | null;
  login: (token: string, user: User) => void;
  logout: () => void;
  isAuthenticated: boolean;
}

const AuthContext = createContext<AuthContextType | null>(null);

export const useAuth = () => {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
};

export const AuthProvider = ({ children }: { children: ReactNode }) => {
  const [user, setUser] = useState<User | null>(() => {
    const saved = localStorage.getItem("user");
    return saved ? JSON.parse(saved) : null;
  });
  const [token, setToken] = useState<string | null>(() => localStorage.getItem("token"));

  const login = useCallback((newToken: string, newUser: User) => {
    localStorage.setItem("token", newToken);
    localStorage.setItem("user", JSON.stringify(newUser));
    setToken(newToken);
    setUser(newUser);
  }, []);

  const logout = useCallback(() => {
    void unsubscribeWebPush().catch(() => {});
    localStorage.removeItem("token");
    localStorage.removeItem("user");
    localStorage.removeItem("device_token");
    localStorage.removeItem("device_phone");
    localStorage.removeItem("crm_device_token");
    localStorage.removeItem("crm_device_phone");
    sessionStorage.setItem("just_logged_out", "1");
    setToken(null);
    setUser(null);
  }, []);

  useEffect(() => {
    // Сервер отклонил текущую сессию, например после массовой замены паролей.
    const onStorage = (event: StorageEvent) => {
      if (event.key === "token" && !localStorage.getItem("token")) {
        setToken(null);
        setUser(null);
      }
    };
    window.addEventListener("doorium:session-expired", logout);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener("doorium:session-expired", logout);
      window.removeEventListener("storage", onStorage);
    };
  }, [logout]);

  return (
    <AuthContext.Provider value={{ user, token, login, logout, isAuthenticated: !!token }}>
      {children}
    </AuthContext.Provider>
  );
};
