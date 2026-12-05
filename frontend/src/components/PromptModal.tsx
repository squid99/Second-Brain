import { useEffect, useState } from "react";
import { useStore } from "../store";

export default function PromptModal() {
  const dialog = useStore((s) => s.dialog);
  const closeDialog = useStore((s) => s.closeDialog);
  const [val, setVal] = useState("");

  useEffect(() => {
    if (!dialog) return;
    setVal(dialog.defaultValue ?? "");
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeDialog();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [dialog, closeDialog]);

  if (!dialog) return null;

  const submit = () => {
    const fn = dialog.onConfirm;
    const v = val;
    closeDialog();
    fn(v);
  };

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) closeDialog();
      }}
    >
      <div className="switcher-card" style={{ width: 420 }}>
        <div
          style={{
            padding: "11px 16px",
            borderBottom: "1px solid var(--border)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <strong style={{ color: "#f8fafc", fontSize: 13.5 }}>{dialog.title}</strong>
          <span className="kbd">Esc</span>
        </div>

        {dialog.message && (
          <div style={{ padding: "12px 16px 6px", color: "var(--text-dim)", fontSize: 12.5 }}>
            {dialog.message}
          </div>
        )}

        {dialog.mode === "prompt" && (
          <input
            className="switcher-input"
            placeholder={dialog.placeholder || ""}
            value={val}
            onChange={(e) => setVal(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                submit();
              } else if (e.key === "Escape") {
                closeDialog();
              }
            }}
            autoFocus
          />
        )}

        <div
          style={{
            padding: "10px 14px",
            display: "flex",
            justifyContent: "flex-end",
            gap: 8,
          }}
        >
          <button className="btn" onClick={closeDialog}>
            Cancel
          </button>
          <button
            className={`btn ${dialog.danger ? "" : "active"}`}
            style={
              dialog.danger
                ? {
                    background: "rgba(248, 113, 113, 0.16)",
                    borderColor: "rgba(248, 113, 113, 0.5)",
                    color: "#fca5a5",
                  }
                : undefined
            }
            onClick={submit}
            autoFocus={dialog.mode === "confirm"}
          >
            {dialog.confirmLabel || (dialog.mode === "confirm" ? "Confirm" : "Save")}
          </button>
        </div>
      </div>
    </div>
  );
}
