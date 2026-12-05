import React from "react";
import ReactDOM from "react-dom/client";
import "@fontsource/inter/400.css";
import "@fontsource/inter/500.css";
import "@fontsource/inter/600.css";
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/500.css";
import "./styles.css";
import { connect } from "./ws";
import App from "./App";

class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { error: Error | null }
> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    if (this.state.error) {
      return (
        <div
          style={{
            minHeight: "100vh",
            background: "#07080d",
            color: "#e2e8f0",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            padding: 24,
            fontFamily: "Inter, sans-serif",
            gap: 12,
          }}
        >
          <h2 style={{ margin: 0, color: "#f87171" }}>Second Brain encountered a UI error</h2>
          <pre
            style={{
              maxWidth: 680,
              overflow: "auto",
              padding: 12,
              borderRadius: 8,
              background: "#0c0e17",
              border: "1px solid rgba(248,113,113,0.35)",
              fontSize: 12,
            }}
          >
            {this.state.error.message}
          </pre>
          <button
            className="btn cyan active"
            onClick={() => window.location.reload()}
          >
            Reload Workspace
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

connect();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>
);
