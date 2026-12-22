import { useEffect, useId, useState } from "react";
import api from "@/lib/api";

interface Suggestion {
  value: string;
  address: string;
}

interface AddressInputProps {
  value: string;
  onChange: (value: string) => void;
  city?: string;
  publicForm?: boolean;
  placeholder?: string;
  className?: string;
  error?: string;
}

const AddressInput = ({ value, onChange, city, publicForm = false, placeholder, className, error }: AddressInputProps) => {
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [activeIdx, setActiveIdx] = useState(-1);
  const [typed, setTyped] = useState<string | null>(null);
  const listId = useId();

  useEffect(() => {
    setSuggestions([]);
    setActiveIdx(-1);
    const query = value.trim();
    if (typed !== value || !city || query.length < 3 || query.length > 300) return;

    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const { suggestions } = await api<{ suggestions: Suggestion[] }>(
          publicForm ? "/api/addresses/suggest/public" : "/api/addresses/suggest",
          { method: "POST", auth: !publicForm, body: { city, query }, signal: controller.signal }
        );
        if (!controller.signal.aborted && Array.isArray(suggestions)) setSuggestions(suggestions);
      } catch {
        // При отсутствии сети или подсказок можно продолжить ввод вручную.
      }
    }, 300);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [typed, value, city, publicForm]);

  const handleSelect = (suggestion: Suggestion) => {
    setTyped(null);
    onChange(suggestion.address || suggestion.value);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      setTyped(null);
      return;
    }
    if (!suggestions.length) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIdx((prev) => (prev < suggestions.length - 1 ? prev + 1 : 0));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIdx((prev) => (prev > 0 ? prev - 1 : suggestions.length - 1));
    } else if (e.key === "Enter" && activeIdx >= 0) {
      e.preventDefault();
      handleSelect(suggestions[activeIdx]);
    }
  };

  return (
    <div className="relative">
      <input
        type="text"
        role="combobox"
        aria-label="Адрес"
        aria-autocomplete="list"
        aria-controls={suggestions.length ? listId : undefined}
        aria-expanded={suggestions.length > 0}
        aria-activedescendant={activeIdx >= 0 ? `${listId}-${activeIdx}` : undefined}
        value={value}
        onChange={(e) => {
          setTyped(e.target.value);
          onChange(e.target.value);
        }}
        onBlur={() => setTyped(null)}
        onKeyDown={handleKeyDown}
        placeholder={placeholder}
        className={className}
        autoComplete="off"
      />
      {error && <p className="text-xs text-destructive mt-1">{error}</p>}

      {suggestions.length > 0 && (
        <ul id={listId} role="listbox" aria-label="Варианты адреса" className="absolute z-50 left-0 right-0 mt-1 max-h-60 overflow-y-auto rounded-xl border border-border bg-popover shadow-xl text-sm">
          {suggestions.map((s, i) => (
            <li
              key={s.address}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === activeIdx}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => handleSelect(s)}
              onMouseEnter={() => setActiveIdx(i)}
              className={`px-4 py-2.5 cursor-pointer transition-colors ${
                i === activeIdx
                  ? "bg-accent text-accent-foreground"
                  : "text-popover-foreground hover:bg-accent/50"
              }`}
            >
              {s.value}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
};

export default AddressInput;
