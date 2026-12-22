import { useState, useEffect, useCallback } from "react";
import { Share, X } from "lucide-react";
import { motion, AnimatePresence } from "framer-motion";
import { Link, useNavigate } from "react-router-dom";
import { toast } from "sonner";
import logo from "@/assets/doorium-logo-new.png";
import { Shield, Lock, Loader2, Phone, ArrowLeft, Download } from "lucide-react";
import { useAuth } from "@/contexts/AuthContext";
import api, { ApiError } from "@/lib/api";
import { getRoleDashboardRoute } from "@/lib/roleRoutes";
import LoginPasswordInput from "@/components/LoginPasswordInput";
import { PASSWORD_LENGTH } from "@/lib/password";
import { formatPhone } from "@/lib/formatPhone";
import { usePwaInstall } from "@/hooks/usePwaInstall";
import { isCrmDomain } from "@/hooks/useCrmDomain";

type LoginResponse = {
  token: string;
  device_token?: string;
  user: NonNullable<ReturnType<typeof useAuth>["user"]>;
};

type LoginMode = "pin" | "admin";
type PinStep = "phone" | "code";

const LoginPage = () => {
  const [mode, setMode] = useState<LoginMode>("pin");
  const [step, setStep] = useState<PinStep>("phone");
  const [phone, setPhone] = useState("");
  const [pin, setPin] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [autoLogging, setAutoLogging] = useState(false);
  const navigate = useNavigate();
  const { login, isAuthenticated, user } = useAuth();
  const { canInstall, isInstalled, install, showIosInstructions } = usePwaInstall();
  const [showIosGuide, setShowIosGuide] = useState(false);
  const isCrm = isCrmDomain();

  useEffect(() => {
    document.title = "Вход в кабинет — Doorium Service";
  }, []);

  useEffect(() => {
    if (isAuthenticated && user) {
      navigate(getRoleDashboardRoute(user.role), { replace: true });
    }
  }, [isAuthenticated, user, navigate]);

  // Try auto-login with device token on mount
  useEffect(() => {
    if (isAuthenticated) return;
    const justLoggedOut = sessionStorage.getItem("just_logged_out");
    if (justLoggedOut) {
      sessionStorage.removeItem("just_logged_out");
      return;
    }
    const deviceToken = localStorage.getItem("crm_device_token");
    const savedPhone = localStorage.getItem("crm_device_phone");
    if (deviceToken && savedPhone) {
      setAutoLogging(true);
      const controller = new AbortController();
      api<LoginResponse>("/api/auth/pin", {
        method: "POST",
        body: { phone: savedPhone, device_token: deviceToken },
        signal: controller.signal,
      })
        .then((data) => {
          if (controller.signal.aborted) return;
          if (deviceToken !== localStorage.getItem("crm_device_token")) {
            setAutoLogging(false);
            return;
          }
          if (data.device_token) localStorage.setItem("crm_device_token", data.device_token);
          login(data.token, data.user);
          toast.success(`С возвращением, ${data.user.name}!`);
          navigate(getRoleDashboardRoute(data.user.role), { replace: true });
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return;
          // Оставляем запомненный вход при сетевой ошибке или временной недоступности API.
          if (error instanceof ApiError && [400, 401, 403].includes(error.status)
              && deviceToken === localStorage.getItem("crm_device_token")) {
            localStorage.removeItem("crm_device_token");
            localStorage.removeItem("crm_device_phone");
          }
          setAutoLogging(false);
        });
      return () => controller.abort();
    }
  }, [isAuthenticated, login, navigate]);

  const handlePhoneSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!phone.trim()) return;
    setStep("code");
    setPin("");
  };

  const handlePinComplete = useCallback(async (value: string) => {
    if (loading || (value.length !== PASSWORD_LENGTH && value.length !== 4)) return;
    setLoading(true);
    try {
      const data = await api<LoginResponse>("/api/auth/pin", {
        method: "POST",
        body: { phone, pin: value },
      });
      if (data.device_token) {
        localStorage.setItem("crm_device_token", data.device_token);
        localStorage.setItem("crm_device_phone", phone);
      }
      login(data.token, data.user);
      toast.success(`Добро пожаловать, ${data.user.name}!`);
      navigate(getRoleDashboardRoute(data.user.role), { replace: true });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Ошибка авторизации");
      setPin("");
    } finally {
      setLoading(false);
    }
  }, [loading, phone, login, navigate]);

  const handleAdminLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    try {
      const data = await api<LoginResponse>("/api/auth/admin", {
        method: "POST",
        body: { email, password },
      });
      localStorage.removeItem("crm_device_token");
      localStorage.removeItem("crm_device_phone");
      login(data.token, data.user);
      toast.success(`Добро пожаловать, ${data.user.name}!`);
      navigate(getRoleDashboardRoute(data.user.role), { replace: true });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Ошибка авторизации");
    } finally {
      setLoading(false);
    }
  };

  const inputClass =
    "w-full bg-transparent border-b-2 border-doorium-chamoisee/30 py-4 text-base text-foreground placeholder:text-muted-foreground/60 focus:outline-none focus:border-doorium-chamoisee transition-colors duration-500";

  if (autoLogging) {
    return (
      <main className="min-h-screen flex items-center justify-center px-6" style={{ background: "hsl(240 2% 90%)" }}>
        <div className="text-center space-y-4">
          <Loader2 size={32} className="animate-spin mx-auto text-doorium-chamoisee" />
          <p className="text-sm" style={{ color: "hsl(50 14% 8% / 0.6)" }}>Выполняется вход...</p>
        </div>
      </main>
    );
  }

  return (
    <main className="min-h-screen flex items-center justify-center px-6" style={{ background: "hsl(240 2% 90%)" }}>
      <motion.div
        initial={{ opacity: 0, y: 20 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.8 }}
        className="w-full max-w-md"
      >
        <div className="text-center mb-10">
          <Link to={isCrm ? "/login" : "/"}>
            <img src={logo} alt="Doorium Service" className="h-40 w-auto mx-auto mb-6" style={{ filter: "none" }} />
          </Link>
          <h1 className="text-3xl md:text-4xl font-bold tracking-wide uppercase" style={{ fontFamily: "'Space Grotesk', sans-serif", color: "hsl(50 14% 8%)" }}>
            Вход в кабинет
          </h1>
        </div>

        {/* Mode tabs */}
        <div className="flex gap-3 mb-8">
          <button
            disabled={loading}
            onClick={() => { setMode("pin"); setStep("phone"); setPin(""); }}
            className={`flex-1 py-3.5 rounded-lg text-sm font-semibold transition-all flex items-center justify-center gap-2 ${
              mode === "pin"
                ? "text-white shadow-lg"
                : "text-doorium-chamoisee/60 hover:text-doorium-chamoisee"
            }`}
            style={mode === "pin" ? { background: "hsl(34 24% 48%)" } : { background: "hsl(34 24% 48% / 0.1)" }}
          >
            <Phone size={16} /> По телефону
          </button>
          <button
            disabled={loading}
            onClick={() => { setMode("admin"); setStep("phone"); }}
            className={`flex-1 py-3.5 rounded-lg text-sm font-semibold transition-all flex items-center justify-center gap-2 ${
              mode === "admin"
                ? "text-white shadow-lg"
                : "text-doorium-chamoisee/60 hover:text-doorium-chamoisee"
            }`}
            style={mode === "admin" ? { background: "hsl(34 24% 48%)" } : { background: "hsl(34 24% 48% / 0.1)" }}
          >
            <Shield size={16} /> Администратор
          </button>
        </div>

        {mode === "pin" ? (
          <AnimatePresence mode="wait">
            {step === "phone" ? (
              <motion.form
                key="phone-step"
                initial={{ opacity: 0, x: -20 }}
                animate={{ opacity: 1, x: 0 }}
                exit={{ opacity: 0, x: -20 }}
                transition={{ duration: 0.2 }}
                onSubmit={handlePhoneSubmit}
                className="space-y-0"
              >
                <div className="flex items-center gap-2 mb-4 px-1">
                  <Phone size={14} style={{ color: "hsl(34 24% 48%)" }} />
                  <p className="text-sm" style={{ color: "hsl(50 14% 8% / 0.5)" }}>
                    Введите номер телефона, указанный при регистрации
                  </p>
                </div>
                <input
                  type="tel"
                  placeholder="+7 ___ ___ __ __"
                  required
                  value={phone}
                  onFocus={(e) => { if (!e.target.value) setPhone("+7"); }}
                  onChange={(e) => setPhone(formatPhone(e.target.value))}
                  className={inputClass}
                  autoFocus
                  style={{ color: "hsl(50 14% 8%)" }}
                />
                <div className="pt-8">
                  <button
                    type="submit"
                    className="w-full py-4 rounded-lg text-sm font-semibold uppercase tracking-[0.15em] transition-all"
                    style={{ background: "hsl(34 24% 48%)", color: "white" }}
                  >
                    Продолжить
                  </button>
                </div>
                <div className="pt-4">
                  <Link
                    to="/register"
                    className="block w-full text-center py-3.5 rounded-lg text-sm font-semibold transition-colors"
                    style={{ background: "hsl(34 24% 48% / 0.12)", color: "hsl(34 24% 48%)" }}
                  >
                    Нет аккаунта? Зарегистрироваться
                  </Link>
                </div>
              </motion.form>
            ) : (
              <motion.form
                key="code-step"
                onSubmit={(e) => { e.preventDefault(); void handlePinComplete(pin); }}
                initial={{ opacity: 0, x: 20 }}
                animate={{ opacity: 1, x: 0 }}
                exit={{ opacity: 0, x: 20 }}
                transition={{ duration: 0.2 }}
                className="space-y-6"
              >
                <button
                  type="button"
                  disabled={loading}
                  onClick={() => { setStep("phone"); setPin(""); }}
                  className="flex items-center gap-1.5 text-xs transition-colors"
                  style={{ color: "hsl(50 14% 8% / 0.5)" }}
                >
                  <ArrowLeft size={14} /> Изменить номер
                </button>

                <div className="text-center space-y-2">
                  <div className="w-14 h-14 rounded-full flex items-center justify-center mx-auto" style={{ background: "hsl(34 24% 48% / 0.1)" }}>
                    <Lock size={24} style={{ color: "hsl(34 24% 48%)" }} />
                  </div>
                  <p className="text-sm" style={{ color: "hsl(50 14% 8% / 0.5)" }}>
                    Введите пароль для <span className="font-medium" style={{ color: "hsl(50 14% 8%)" }}>{phone}</span>
                  </p>
                </div>

                <div className="flex justify-center">
                  <LoginPasswordInput
                    value={pin}
                    onChange={(value) => {
                      setPin(value);
                      if (value.length === PASSWORD_LENGTH) void handlePinComplete(value);
                    }}
                    disabled={loading}
                  />
                </div>
                <button
                  type="submit"
                  disabled={loading || (pin.length !== 4 && pin.length !== PASSWORD_LENGTH)}
                  className="w-full py-4 rounded-lg text-sm font-semibold uppercase tracking-[0.15em] flex items-center justify-center gap-2 disabled:opacity-50"
                  style={{ background: "hsl(34 24% 48%)", color: "white" }}
                >
                  {loading ? <><Loader2 size={16} className="animate-spin" /> Вход...</> : "Войти"}
                </button>
                <p className="text-center text-xs text-muted-foreground">
                  Пока новый пароль не выдали, введите старый ПИН-код из 4 цифр и нажмите «Войти».
                </p>
              </motion.form>
            )}
          </AnimatePresence>
        ) : (
          <form onSubmit={handleAdminLogin} className="space-y-0">
            <div className="flex items-center gap-2 mb-4 px-1">
              <Lock size={14} style={{ color: "hsl(34 24% 48%)" }} />
              <p className="text-sm" style={{ color: "hsl(50 14% 8% / 0.5)" }}>
                Вход по email и паролю — только для администраторов
              </p>
            </div>
            <input
              type="email"
              placeholder="Email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className={inputClass}
              style={{ color: "hsl(50 14% 8%)" }}
            />
            <input
              type="password"
              placeholder="Пароль"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className={inputClass}
              style={{ color: "hsl(50 14% 8%)" }}
            />
            <div className="pt-8">
              <button
                type="submit"
                className="w-full py-4 rounded-lg text-sm font-semibold uppercase tracking-[0.15em] flex items-center justify-center gap-2 transition-all"
                disabled={loading}
                style={{ background: "hsl(34 24% 48%)", color: "white" }}
              >
                {loading ? <><Loader2 size={16} className="animate-spin" /> Вход...</> : "Войти"}
              </button>
            </div>
          </form>
        )}

        {/* PWA Install button */}
        {canInstall && !isInstalled && (
          <motion.button
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.5 }}
            onClick={() => {
              if (showIosInstructions) {
                setShowIosGuide(true);
              } else {
                install();
              }
            }}
            className="w-full mt-6 py-3.5 rounded-xl text-sm font-semibold flex items-center justify-center gap-2 active:scale-[0.98] transition-transform shadow-lg"
            style={{ background: "hsl(50 14% 8%)", color: "hsl(240 2% 90%)" }}
          >
            <Download size={16} /> Установить приложение
          </motion.button>
        )}

        {isInstalled && (
          <p className="text-center text-xs mt-6 flex items-center justify-center gap-1.5" style={{ color: "hsl(34 24% 48%)" }}>
            ✓ Приложение установлено
          </p>
        )}

        {/* iOS install guide modal */}
        <AnimatePresence>
          {showIosGuide && (
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 p-4"
              onClick={() => setShowIosGuide(false)}
            >
              <motion.div
                initial={{ y: 100 }}
                animate={{ y: 0 }}
                exit={{ y: 100 }}
                transition={{ type: "spring", damping: 25 }}
                onClick={(e) => e.stopPropagation()}
                className="w-full max-w-md rounded-2xl p-6 pb-8 space-y-5"
                style={{ background: "white", color: "hsl(50 14% 8%)" }}
              >
                <div className="flex items-center justify-between">
                  <h3 className="text-lg font-semibold">Установка на iPhone</h3>
                  <button onClick={() => setShowIosGuide(false)} className="p-1 rounded-full" style={{ background: "hsl(0 0% 95%)" }}>
                    <X size={20} />
                  </button>
                </div>

                <div className="space-y-4">
                  <div className="flex items-start gap-3">
                    <div className="w-8 h-8 rounded-full flex items-center justify-center text-sm font-bold shrink-0 text-white" style={{ background: "hsl(34 24% 48%)" }}>1</div>
                    <div>
                      <p className="text-sm font-medium">Нажмите кнопку «Поделиться»</p>
                      <p className="text-xs mt-0.5 flex items-center gap-1" style={{ color: "hsl(50 14% 8% / 0.5)" }}>
                        Иконка <Share size={14} /> внизу экрана Safari
                      </p>
                    </div>
                  </div>

                  <div className="flex items-start gap-3">
                    <div className="w-8 h-8 rounded-full flex items-center justify-center text-sm font-bold shrink-0 text-white" style={{ background: "hsl(34 24% 48%)" }}>2</div>
                    <div>
                      <p className="text-sm font-medium">Выберите «На экран Домой»</p>
                      <p className="text-xs mt-0.5" style={{ color: "hsl(50 14% 8% / 0.5)" }}>Прокрутите вниз, если не видите</p>
                    </div>
                  </div>

                  <div className="flex items-start gap-3">
                    <div className="w-8 h-8 rounded-full flex items-center justify-center text-sm font-bold shrink-0 text-white" style={{ background: "hsl(34 24% 48%)" }}>3</div>
                    <div>
                      <p className="text-sm font-medium">Нажмите «Добавить»</p>
                      <p className="text-xs mt-0.5" style={{ color: "hsl(50 14% 8% / 0.5)" }}>Приложение появится на домашнем экране</p>
                    </div>
                  </div>
                </div>

                <button
                  onClick={() => setShowIosGuide(false)}
                  className="w-full py-3 rounded-xl text-sm font-semibold text-white"
                  style={{ background: "hsl(34 24% 48%)" }}
                >
                  Понятно
                </button>
              </motion.div>
            </motion.div>
          )}
        </AnimatePresence>

        {!isCrm && (
          <p className="text-center text-xs mt-6">
            <Link to="/" className="transition-colors" style={{ color: "hsl(50 14% 8% / 0.4)" }}>
              ← На главную
            </Link>
          </p>
        )}
      </motion.div>
    </main>
  );
};

export default LoginPage;
