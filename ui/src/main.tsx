import { createRoot } from "react-dom/client";
import {
  EmptyState,
  UiBridgeProvider,
  createShellUiBridge,
  isEmbeddedHash,
} from "@hikoo-core/ai-weaver-ui/react";
import { gt } from "./i18n.js";
import { GatewayApp } from "./GatewayApp.js";

function syncEmbeddedClass(): void {
  document.documentElement.classList.toggle("is-embedded", isEmbeddedHash(window.location.hash));
}

syncEmbeddedClass();
window.addEventListener("hashchange", syncEmbeddedClass);

const host = document.getElementById("app");
if (host) {
  const bridge = createShellUiBridge();
  createRoot(host).render(
    <UiBridgeProvider
      bridge={bridge}
      fallback={
        <div className="gate-empty-center" style={{ height: "100vh" }}>
          <EmptyState
            center
            title={gt("gate.host.unavailableTitle")}
            text={gt("gate.host.unavailableText")}
          />
        </div>
      }
    >
      <GatewayApp />
    </UiBridgeProvider>,
  );
}
