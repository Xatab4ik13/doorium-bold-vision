import { REGEXP_ONLY_DIGITS } from "input-otp";
import { InputOTP, InputOTPGroup } from "@/components/ui/input-otp";
import { PASSWORD_LENGTH } from "@/lib/password";

interface Props {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  registering?: boolean;
}

export default function LoginPasswordInput({ value, onChange, disabled, registering }: Props) {
  return (
    <InputOTP
      aria-label={registering ? "Придумайте пароль" : "Пароль"}
      type="password"
      autoComplete={registering ? "new-password" : "current-password"}
      inputMode="numeric"
      pattern={REGEXP_ONLY_DIGITS}
      maxLength={PASSWORD_LENGTH}
      value={value}
      onChange={onChange}
      autoFocus={!registering}
      disabled={disabled}
      render={({ slots }) => (
        <InputOTPGroup aria-hidden="true">
          {slots.map(({ char, isActive }, index) => (
            <div
              key={index}
              className={`flex items-center justify-center h-12 w-[min(10vw,2.75rem)] border-y border-r first:border-l border-doorium-chamoisee/30 first:rounded-l-xl last:rounded-r-xl text-xl font-bold text-foreground ${isActive ? "z-10 ring-2 ring-doorium-chamoisee" : ""}`}
            >
              {char ? "•" : ""}
            </div>
          ))}
        </InputOTPGroup>
      )}
    />
  );
}
