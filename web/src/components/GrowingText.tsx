/**
 * 中身に合わせて高さが伸びる入力欄（Composer の GrowingText と同じ仕組み。長文の下書き用）。
 * 動かすのは高さの即時変更だけで、アニメーションはしない（SPEC §12.5）。
 */
import { useLayoutEffect, useRef, useState } from "react";

export default function GrowingText({
  id,
  value,
  placeholder,
  onChange,
  label,
  className = "input wizard-textarea",
  rows = 4,
  maxLength,
  autoFocus,
  growOnFocus = false,
}: {
  id: string;
  value: string;
  placeholder?: string;
  onChange: (v: string) => void;
  label?: string;
  className?: string;
  rows?: number;
  maxLength?: number;
  autoFocus?: boolean;
  /** true なら、入力中（フォーカス中）だけ中身に合わせて伸ばし、離れたら元の高さに戻す */
  growOnFocus?: boolean;
}) {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  const [focused, setFocused] = useState(Boolean(autoFocus));
  const grow = !growOnFocus || focused;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    if (grow) el.style.height = `${el.scrollHeight}px`;
    else el.style.removeProperty("height");
  }, [value, grow]);
  return (
    <textarea
      id={id}
      ref={ref}
      className={className}
      rows={rows}
      aria-label={label}
      value={value}
      placeholder={placeholder}
      maxLength={maxLength}
      autoFocus={autoFocus}
      data-growing={grow ? "" : undefined}
      onFocus={growOnFocus ? () => setFocused(true) : undefined}
      onBlur={growOnFocus ? () => setFocused(false) : undefined}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}
