import { useEffect, useState } from "react";
import { api } from "../api";
import { useStore } from "../store";

export type ThemeId = "neural" | "obsidian" | "emerald" | "light";

const THEMES: { id: ThemeId; name: string; desc: string; swatch: string }[] = [
  { id: "neural", name: "Neural Dark", desc: "Deep void + cyan/violet neural glow", swatch: "#22d3ee" },
  { id: "obsidian", name: "Midnight Obsidian", desc: "Pure charcoal + crisp indigo accent", swatch: "#818cf8" },
  { id: "emerald", name: "Cyber Emerald", desc: "Matrix slate + luminous emerald", swatch: "#34d399" },
  { id: "light", name: "Daylight Light", desc: "Clean high-contrast daylight workspace", swatch: "#0284c7" },
];

export function applyThemeAndFont(theme: ThemeId, fontSize: number) {
  document.documentElement.setAttribute("data-theme", theme);
  document.documentElement.style.setProperty("--editor-font-size", `${fontSize}px`);
  window.dispatchEvent(new CustomEvent("sb-theme-change", { detail: theme }));
}

export function injectCustomCss(css: string) {
  let el = document.getElementById("sb-custom-snippets") as HTMLStyleElement | null;
  if (!el) {
    el = document.createElement("style");
    el.id = "sb-custom-snippets";
    document.head.appendChild(el);
  }
  el.textContent = css;
}

export default function SettingsModal({ onClose }: { onClose: () => void }) {
  const notify = useStore((s) => s.notify);

  const [theme, setTheme] = useState<ThemeId>(
    () => (localStorage.getItem("sb_theme") as ThemeId) || "neural"
  );
  const [fontSize, setFontSize] = useState<number>(() => {
    const n = Number(localStorage.getItem("sb_font_size"));
    return !Number.isNaN(n) && n >= 12 && n <= 19 ? n : 14;
  });
  const [cssDraft, setCssDraft] = useState("");
  const [savingCss, setSavingCss] = useState(false);

  useEffect(() => {
    api
      .getSnippets()
      .then((res) => setCssDraft(res.css || ""))
      .catch(() => {});
  }, []);

  const selectTheme = (next: ThemeId) => {
    setTheme(next);
    localStorage.setItem("sb_theme", next);
    applyThemeAndFont(next, fontSize);
  };

  const changeFontSize = (next: number) => {
    setFontSize(next);
    localStorage.setItem("sb_font_size", String(next));
    applyThemeAndFont(theme, next);
  };

  const handleSaveCss = async () => {
    setSavingCss(true);
    try {
      await api.saveSnippets(cssDraft);
      injectCustomCss(cssDraft);
      notify("🎨 Saved CSS Snippets", "Applied vault/.brain/snippets.css live", "success");
    } catch (e: any) {
      notify("Could not save CSS", e?.message || "Error", "warn");
    } finally {
      setSavingCss(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="switcher-card"
        style={{ width: 600, maxWidth: "94vw", maxHeight: "84vh", display: "flex", flexDirection: "column" }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "12px 16px",
            borderBottom: "1px solid var(--border)",
          }}
        >
          <strong style={{ color: "var(--text)", fontSize: 14 }}>⚙ Workspace Settings</strong>
          <button className="btn" onClick={onClose}>
            ✕
          </button>
        </div>

        <div style={{ padding: 16, overflowY: "auto", display: "flex", flexDirection: "column", gap: 16 }}>
          {/* Themes */}
          <div>
            <div className="settings-section-title">Appearance &amp; Theme</div>
            <div className="theme-grid">
              {THEMES.map((t) => (
                <div
                  key={t.id}
                  className={`theme-card ${theme === t.id ? "active" : ""}`}
                  onClick={() => selectTheme(t.id)}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 7, marginBottom: 3 }}>
                    <span className="color-swatch" style={{ background: t.swatch }} />
                    <strong style={{ fontSize: 12.5 }}>{t.name}</strong>
                  </div>
                  <div style={{ fontSize: 11, color: "var(--text-dim)" }}>{t.desc}</div>
                </div>
              ))}
            </div>
          </div>

          {/* Font Size */}
          <div>
            <div className="settings-section-title">
              Editor Font Size ({fontSize}px)
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <span style={{ fontSize: 11, color: "var(--text-faint)" }}>12px</span>
              <input
                type="range"
                min={12}
                max={19}
                value={fontSize}
                onChange={(e) => changeFontSize(Number(e.target.value))}
                style={{ flex: 1, accentColor: "var(--cyan)" }}
              />
              <span style={{ fontSize: 11, color: "var(--text-faint)" }}>19px</span>
            </div>
          </div>

          {/* Custom CSS Snippets */}
          <div>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                marginBottom: 6,
              }}
            >
              <span className="settings-section-title" style={{ marginBottom: 0 }}>
                Custom CSS Snippets (vault/.brain/snippets.css)
              </span>
              <button
                className="btn cyan active"
                style={{ padding: "2px 10px", fontSize: 11 }}
                disabled={savingCss}
                onClick={handleSaveCss}
              >
                {savingCss ? "Saving…" : "Apply & Save CSS"}
              </button>
            </div>
            <textarea
              className="prop-inline-input"
              style={{
                width: "100%",
                minHeight: 110,
                fontFamily: "var(--font-mono)",
                fontSize: 11.5,
                padding: 8,
                resize: "vertical",
              }}
              placeholder="/* Optional CSS overrides, e.g. .markdown-body h1 { color: #22d3ee; } */"
              value={cssDraft}
              onChange={(e) => setCssDraft(e.target.value)}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
