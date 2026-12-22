import { useEffect, useRef, useState } from "react";
import { Download, KeyRound, Loader2 } from "lucide-react";
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/contexts/AuthContext";
import api, { ApiError } from "@/lib/api";
import type { IssuedPassword } from "@/lib/exportPasswords";

type ResetResult = { users: IssuedPassword[]; token?: string };
type Download = { count: number; save: () => void };

export default function IssuePasswords({ onIssued }: { onIssued: () => void }) {
  const { user, login } = useAuth();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [file, setFile] = useState<Download | null>(null);
  const [error, setError] = useState("");
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (!pending) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [pending]);

  if (user?.role !== "admin") return null;

  const download = (current: Download) => {
    setError("");
    try {
      current.save();
    } catch {
      setError("Пароли уже изменены. Не удалось скачать файл. Повторите скачивание, пока окно открыто.");
    }
  };

  const issue = async () => {
    if (pending || file) return;
    setPending(true);
    setError("");
    // До смены паролей убеждаемся, что браузер загрузил модуль для выгрузки.
    const exporter = await import("@/lib/exportPasswords").catch(() => null);
    if (!mounted.current) return;
    if (!exporter) {
      setError("Не удалось загрузить модуль Excel. Пароли не менялись. Обновите страницу.");
      setPending(false);
      return;
    }
    try {
      const { users, token } = await api<ResetResult>("/api/users/reset-passwords", { method: "POST", auth: true });
      if (!mounted.current) return;
      // Повторная загрузка использует тот же ответ. После закрытия диалога он больше не нужен.
      const current = { count: users.length, save: () => exporter.exportPasswords(users) };
      setFile(current);
      if (current.count) download(current);
      if (token) login(token, user);
    } catch (err) {
      if (mounted.current) {
        setError(err instanceof ApiError ? err.message
          : "Не удалось подтвердить смену паролей. Проверьте загрузки и вход в CRM перед повторной выдачей.");
      }
    } finally {
      if (mounted.current) { setPending(false); onIssued(); }
    }
  };

  return (
    <AlertDialog open={open} onOpenChange={(next) => {
      if (pending) return;
      setOpen(next);
      if (!next) { setFile(null); setError(""); }
    }}>
      <AlertDialogTrigger asChild>
        <Button variant="outline" className="rounded-lg whitespace-normal">
          <KeyRound /> Выдать новые пароли всем
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent className="dashboard-theme max-w-[min(26rem,calc(100%-2rem))] max-h-[90dvh] overflow-y-auto rounded-xl text-foreground">
        <AlertDialogHeader>
          <AlertDialogTitle>
            {file ? (file.count ? "Пароли выданы" : "Нет аккаунтов для смены пароля") : "Выдать новые пароли всем?"}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {file
              ? file.count
                ? `Всего паролей — ${file.count}. Проверьте, что Excel-файл скачался, прежде чем закрыть окно. Передайте каждому только его пароль.`
                : "Нет пользователей с входом по телефону."
              : "Пароли изменятся у всех пользователей с входом по телефону, включая неактивные аккаунты и тех, кого вы скрыли фильтром. Старые пароли и сохранённые входы перестанут работать. Скачается Excel-файл для личной раздачи. После закрытия окна посмотреть эти пароли в CRM будет нельзя."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>{file || error ? "Закрыть" : "Отмена"}</AlertDialogCancel>
          {file && file.count > 0 && (
            <Button onClick={() => download(file)}><Download /> Скачать Excel ещё раз</Button>
          )}
          {!file && !error && (
            <Button variant="destructive" disabled={pending} onClick={issue}>
              {pending && <Loader2 className="animate-spin" />} Выдать пароли
            </Button>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
