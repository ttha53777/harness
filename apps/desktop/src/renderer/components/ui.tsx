import type { DisplayStatus } from "@harness/daemon";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import * as Menu from "@radix-ui/react-dropdown-menu";
import * as Tooltip from "@radix-ui/react-tooltip";
import { Check, ChevronDown } from "lucide-react";
import { forwardRef, useEffect, useState, type ButtonHTMLAttributes, type ReactNode } from "react";

export function cx(...names: Array<string | false | null | undefined>): string {
  return names.filter(Boolean).join(" ");
}

// ---------------------------------------------------------------------------
// Buttons

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  readonly variant?: "primary" | "secondary" | "ghost" | "danger";
  readonly size?: "sm" | "md";
};

/** A primary button is simply inverted ink; no colour. */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = "secondary", size = "md", className, ...props },
  ref,
) {
  return (
    <button
      ref={ref}
      {...props}
      className={cx(
        "inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-ctl font-medium transition-colors duration-[120ms] disabled:opacity-45 disabled:pointer-events-none",
        size === "sm" ? "h-6 px-2 text-[12px]" : "h-7 px-2.5 text-[13px]",
        variant === "primary" && "bg-ink text-bg hover:bg-ink/85",
        variant === "secondary" && "border border-line-strong bg-raised text-ink hover:bg-hover",
        variant === "ghost" && "text-ink2 hover:bg-hover hover:text-ink",
        variant === "danger" && "border border-line-strong bg-raised text-bad hover:bg-del",
        className,
      )}
    />
  );
});

export const IconButton = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & { readonly label: string }>(
  function IconButton({ label, className, children, ...props }, ref) {
    return (
      <Hint label={label}>
        <button
          ref={ref}
          aria-label={label}
          {...props}
          className={cx(
            "inline-flex size-7 items-center justify-center rounded-ctl text-ink3 transition-colors duration-[120ms] hover:bg-hover hover:text-ink disabled:opacity-40",
            className,
          )}
        >
          {children}
        </button>
      </Hint>
    );
  },
);

export function Kbd({ children, className }: { readonly children: ReactNode; readonly className?: string }) {
  return <kbd className={cx("font-sans text-[11px] font-medium text-ink3", className)}>{children}</kbd>;
}

// ---------------------------------------------------------------------------
// Status: the only colour in the interface.

export const STATUS_LABEL: Record<DisplayStatus, string> = {
  working: "Working",
  "needs-you": "Needs you",
  ready: "Ready to review",
  failed: "Failed",
  idle: "Idle",
  landed: "Landed",
};

export function StatusDot({ status, className }: { readonly status: DisplayStatus; readonly className?: string }) {
  return (
    <span
      aria-label={STATUS_LABEL[status]}
      title={STATUS_LABEL[status]}
      className={cx(
        "inline-block size-2 shrink-0 rounded-full",
        status === "working" && "bg-run pulse",
        status === "needs-you" && "bg-ask",
        status === "ready" && "bg-ok",
        status === "failed" && "bg-bad",
        status === "idle" && "border-[1.5px] border-ink3",
        status === "landed" && "bg-ink3/50",
        className,
      )}
    />
  );
}

// ---------------------------------------------------------------------------
// Tooltip

export function Hint({ label, children, side = "bottom" }: { readonly label: ReactNode; readonly children: ReactNode; readonly side?: "top" | "bottom" | "left" | "right" }) {
  return (
    <Tooltip.Root delayDuration={500}>
      <Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content
          side={side}
          sideOffset={6}
          className="z-50 rounded-ctl bg-ink px-2 py-1 text-[12px] font-medium text-bg shadow-pop"
        >
          {label}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

export const HintProvider = Tooltip.Provider;

// ---------------------------------------------------------------------------
// Menus

export interface MenuOption<T extends string> {
  readonly value: T;
  readonly label: string;
  readonly detail?: string;
  readonly disabled?: boolean;
}

/** A small select: a quiet trigger and a popover of options. */
export function Picker<T extends string>({
  value,
  options,
  onChange,
  label,
  disabled,
}: {
  readonly value: T;
  readonly options: ReadonlyArray<MenuOption<T>>;
  readonly onChange: (value: T) => void;
  readonly label?: string;
  readonly disabled?: boolean;
}) {
  const current = options.find((option) => option.value === value);
  return (
    <Menu.Root>
      <Menu.Trigger
        disabled={disabled}
        aria-label={label}
        className="inline-flex h-6 items-center gap-1 rounded-ctl px-1.5 text-[12px] font-medium text-ink2 outline-none transition-colors hover:bg-hover hover:text-ink data-[state=open]:bg-hover disabled:opacity-50"
      >
        {current?.label ?? value}
        <ChevronDown size={12} strokeWidth={2} className="text-ink3" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content align="start" sideOffset={6} className={POPOVER}>
          {options.map((option) => (
            <Menu.Item
              key={option.value}
              disabled={option.disabled}
              onSelect={() => onChange(option.value)}
              className={MENU_ITEM}
            >
              <span className="flex w-4 justify-center">{option.value === value && <Check size={13} />}</span>
              <span className="flex flex-col">
                <span>{option.label}</span>
                {option.detail && <span className="text-[12px] text-ink3">{option.detail}</span>}
              </span>
            </Menu.Item>
          ))}
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}

export const POPOVER =
  "z-50 min-w-[200px] rounded-pop border border-line bg-raised p-1 shadow-pop outline-none data-[state=open]:rise";
export const MENU_ITEM =
  "flex cursor-default items-start gap-2 rounded-[6px] px-2 py-1.5 text-[13px] text-ink outline-none data-[highlighted]:bg-hover data-[disabled]:opacity-45";
export { Menu };

// ---------------------------------------------------------------------------
// Dialog

export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  width = 480,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly title: string;
  readonly description?: ReactNode;
  readonly children: ReactNode;
  readonly width?: number;
}) {
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-40 bg-black/25 backdrop-blur-[1px]" />
        <DialogPrimitive.Content
          style={{ width }}
          className="rise fixed left-1/2 top-[max(48px,min(18%,calc(50vh-280px)))] z-50 max-h-[calc(100vh-96px)] max-w-[calc(100vw-48px)] -translate-x-1/2 overflow-y-auto rounded-pop border border-line bg-raised p-5 shadow-pop outline-none"
        >
          <DialogPrimitive.Title className="text-[15px] font-semibold">{title}</DialogPrimitive.Title>
          {description ? (
            <DialogPrimitive.Description className="mt-1 text-[13px] text-ink2">{description}</DialogPrimitive.Description>
          ) : (
            <DialogPrimitive.Description className="sr-only">{title}</DialogPrimitive.Description>
          )}
          <div className="mt-4">{children}</div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

// ---------------------------------------------------------------------------
// Time

export function useNow(intervalMs = 1000, active = true): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs, active]);
  return now;
}

export function duration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

export function ago(timestamp: number, now = Date.now()): string {
  const minutes = Math.floor((now - timestamp) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  return new Date(timestamp).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export function DiffCount({ added, removed, className }: { readonly added: number; readonly removed: number; readonly className?: string }) {
  return (
    <span className={cx("tabular font-mono text-[11.5px]", className)}>
      {added > 0 && <span className="text-ok">+{added}</span>}
      {added > 0 && removed > 0 && " "}
      {removed > 0 && <span className="text-bad">−{removed}</span>}
    </span>
  );
}
