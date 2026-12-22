import { useId, useState } from "react";
import { Eye, EyeOff, Lock } from "lucide-react";
import { generatePassword, isValidPassword, PASSWORD_LENGTH, PASSWORD_RULE } from "@/lib/password";

interface AccountPasswordFieldProps {
  value: string;
  onChange: (value: string) => void;
  required?: boolean;
}

export default function AccountPasswordField({ value, onChange, required = false }: AccountPasswordFieldProps) {
  const id = useId();
  const [visible, setVisible] = useState(false);
  const invalid = Boolean(value) && !isValidPassword(value);

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
        <label htmlFor={id} className="text-xs font-medium text-muted-foreground flex items-center gap-1.5">
          <Lock size={13} /> {required ? "Пароль" : "Новый пароль"} ({PASSWORD_LENGTH} цифр)
          {required && <span aria-hidden="true" className="text-destructive">*</span>}
        </label>
        <button
          type="button"
          onClick={() => { onChange(generatePassword()); setVisible(true); }}
          className="text-xs font-medium text-primary hover:underline"
        >
          Сгенерировать
        </button>
      </div>
      <div className="relative">
        <input
          id={id}
          type={visible ? "text" : "password"}
          required={required}
          value={value}
          inputMode="numeric"
          autoComplete="new-password"
          maxLength={PASSWORD_LENGTH}
          onChange={(e) => onChange(e.target.value.replace(/\D/g, "").slice(0, PASSWORD_LENGTH))}
          placeholder="••••••••"
          aria-invalid={invalid}
          aria-describedby={id + "-hint"}
          className="w-full pl-4 pr-12 py-2.5 rounded-lg border border-border bg-background font-mono text-base tracking-[0.2em] focus:outline-none focus:ring-2 focus:ring-ring"
        />
        <button
          type="button"
          aria-label={visible ? "Скрыть пароль" : "Показать пароль"}
          onClick={() => setVisible(!visible)}
          className="absolute right-1 top-1/2 -translate-y-1/2 p-2 text-muted-foreground hover:text-foreground transition-colors"
        >
          {visible ? <EyeOff size={16} /> : <Eye size={16} />}
        </button>
      </div>
      <p id={id + "-hint"} className={`mt-1.5 text-xs ${invalid ? "text-destructive" : "text-muted-foreground"}`}>
        {invalid ? PASSWORD_RULE : !required && !value
          ? "Оставьте пустым, чтобы сохранить текущий пароль."
          : "Сохраните пароль для личной передачи. После сохранения аккаунта посмотреть его будет нельзя."}
      </p>
    </div>
  );
}
