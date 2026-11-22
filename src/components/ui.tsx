"use client";
import {
  useId,
  useState,
  cloneElement,
  isValidElement,
  type ComponentProps,
  type ReactNode,
} from "react";
import * as Dialog from "@radix-ui/react-dialog";
import * as SelectPrimitive from "@radix-ui/react-select";
import { X, ChevronDown, Check, LoaderCircle, AlertCircle, Eye, EyeOff, Info } from "lucide-react";

export function InfoTip({ label, children }: { label: string; children: ReactNode }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  return (
    <span
      className="info-tip"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <button
        type="button"
        className="info-tip-trigger"
        aria-label={label}
        aria-describedby={open ? id : undefined}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onClick={() => setOpen(true)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            setOpen(false);
          }
        }}
      >
        <Info size={16} />
      </button>
      <span role="tooltip" id={id} hidden={!open}>
        {children}
      </span>
    </span>
  );
}

export function Spinner({ label = "Loading" }: { label?: string }) {
  return <LoaderCircle size={18} className="spinner" aria-label={label} role="status" />;
}
export function Button({
  children,
  variant = "primary",
  busy,
  className = "",
  disabled,
  ...props
}: ComponentProps<"button"> & {
  variant?: "primary" | "secondary" | "ghost" | "danger";
  busy?: boolean;
}) {
  return (
    <button
      type="button"
      {...props}
      className={`button button-${variant} ${className}`}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
    >
      {busy ? <Spinner /> : null}
      <span>{children}</span>
    </button>
  );
}
export function Input({ className = "", ...props }: ComponentProps<"input">) {
  return <input {...props} className={`input ${className}`} />;
}
export function AppTextarea({ className = "", ...props }: ComponentProps<"textarea">) {
  return <textarea {...props} className={`input textarea resize-none ${className}`} />;
}
export function PasswordInput(props: ComponentProps<"input">) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="password-field">
      <Input {...props} type={visible ? "text" : "password"} />
      <button
        className="icon-button"
        type="button"
        aria-label={visible ? "Hide password" : "Show password"}
        aria-pressed={visible}
        onClick={() => setVisible(!visible)}
      >
        {visible ? <EyeOff size={18} /> : <Eye size={18} />}
      </button>
    </div>
  );
}
export function Field({
  label,
  labelAccessory,
  id,
  error,
  hint,
  children,
  className = "",
}: {
  label: string;
  labelAccessory?: ReactNode;
  id: string;
  error?: string;
  hint?: string;
  children: ReactNode;
  className?: string;
}) {
  const control =
    isValidElement<{ id?: string; "aria-invalid"?: boolean; "aria-describedby"?: string }>(
      children,
    ) && children.props.id === id
      ? cloneElement(children, {
          "aria-invalid": Boolean(error) || children.props["aria-invalid"],
          "aria-describedby": error
            ? `${id}-error`
            : (children.props["aria-describedby"] ?? (hint ? `${id}-hint` : undefined)),
        })
      : children;
  return (
    <div className={`field ${className}`}>
      <div className="field-label">
        <label htmlFor={id}>{label}</label>
        {labelAccessory}
      </div>
      {control}
      {error ? (
        <span id={`${id}-error`} className="field-error" role="alert">
          {error}
        </span>
      ) : hint ? (
        <span id={`${id}-hint`} className="field-hint">
          {hint}
        </span>
      ) : null}
    </div>
  );
}
export function ErrorNotice({
  message,
  action,
  onAction,
  variant = "error",
}: {
  message: string;
  action?: string;
  onAction?: () => void;
  variant?: "error" | "basic-plan";
}) {
  return (
    <div
      className={`error-notice${variant === "basic-plan" ? " basic-plan-notice" : ""}`}
      role={variant === "basic-plan" ? "status" : "alert"}
    >
      {variant === "basic-plan" ? <Info size={19} aria-hidden="true" /> : <AlertCircle size={19} />}
      <div>
        {variant === "basic-plan" ? <strong>Basic itinerary</strong> : null}
        <p>{message}</p>
        {action && onAction ? (
          <button className="text-button" type="button" onClick={onAction}>
            {action}
          </button>
        ) : null}
      </div>
    </div>
  );
}
export function EmptyState({
  icon,
  title,
  children,
  action,
}: {
  icon: ReactNode;
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="empty-state">
      <div className="empty-icon">{icon}</div>
      <h2>{title}</h2>
      {children ? <p>{children}</p> : null}
      {action}
    </div>
  );
}
export function AppSelect({
  value,
  onChange,
  options,
  label,
  id,
  disabled,
  ...accessibility
}: {
  value: string;
  onChange: (value: string) => void;
  options: { value: string; label: string }[];
  label: string;
  id?: string;
  disabled?: boolean;
  "aria-invalid"?: boolean;
  "aria-describedby"?: string;
}) {
  const generatedId = useId();
  return (
    <SelectPrimitive.Root value={value} onValueChange={onChange} disabled={disabled}>
      <SelectPrimitive.Trigger
        {...accessibility}
        id={id ?? generatedId}
        className="select-trigger"
        aria-label={label}
      >
        <SelectPrimitive.Value />
        <SelectPrimitive.Icon>
          <ChevronDown size={16} />
        </SelectPrimitive.Icon>
      </SelectPrimitive.Trigger>
      <SelectPrimitive.Portal>
        <SelectPrimitive.Content
          className="select-content"
          position="popper"
          sideOffset={5}
          collisionPadding={12}
        >
          <SelectPrimitive.Viewport>
            {options.map((option) => (
              <SelectPrimitive.Item key={option.value} value={option.value} className="select-item">
                <SelectPrimitive.ItemText>{option.label}</SelectPrimitive.ItemText>
                <SelectPrimitive.ItemIndicator>
                  <Check size={16} />
                </SelectPrimitive.ItemIndicator>
              </SelectPrimitive.Item>
            ))}
          </SelectPrimitive.Viewport>
        </SelectPrimitive.Content>
      </SelectPrimitive.Portal>
    </SelectPrimitive.Root>
  );
}
export function Modal({
  title,
  description,
  children,
  onClose,
  wide,
  busy,
}: {
  title: string;
  description?: string;
  children: ReactNode;
  onClose: () => void;
  wide?: boolean;
  busy?: boolean;
}) {
  const [returnFocus] = useState<HTMLElement | null>(() =>
    typeof document !== "undefined" && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  );
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content
          className={`dialog-content ${wide ? "dialog-wide" : ""}`}
          onInteractOutside={(event) => {
            if (busy) event.preventDefault();
          }}
          onEscapeKeyDown={(event) => {
            if (busy) event.preventDefault();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (returnFocus?.isConnected) returnFocus.focus();
            else document.getElementById("main")?.focus();
          }}
        >
          <header className="dialog-header">
            <div>
              <Dialog.Title>{title}</Dialog.Title>
              <Dialog.Description className={description ? "dialog-description" : "sr-only"}>
                {description ?? title}
              </Dialog.Description>
            </div>
            <Dialog.Close className="icon-button" aria-label="Close dialog" disabled={busy}>
              <X size={20} />
            </Dialog.Close>
          </header>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
export function ConfirmDialog({
  title,
  description,
  action = "Delete",
  onConfirm,
  onClose,
  busy,
  error,
}: {
  title: string;
  description: string;
  action?: string;
  onConfirm: () => void;
  onClose: () => void;
  busy?: boolean;
  error?: string;
}) {
  return (
    <Modal title={title} description={description} onClose={onClose} busy={busy}>
      {error ? <ErrorNotice message={error} /> : null}
      <div className="dialog-actions">
        <Button variant="secondary" onClick={onClose} autoFocus disabled={busy}>
          Cancel
        </Button>
        <Button variant="danger" onClick={onConfirm} busy={busy}>
          {action}
        </Button>
      </div>
    </Modal>
  );
}
