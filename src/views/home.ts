// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

import * as vscode from "vscode";
import { BASE_CSS, nonce } from "./html";
import { homeBody, HOME_CSS, type HomeData } from "./homePage";

export interface HomeHost {
  data(): Promise<HomeData>;
  /** A button on the page: its action, and the loop file or run id it is about. */
  act(name: string, arg: string | undefined): Promise<unknown>;
}

/** The Home page. One panel; it keeps its place and scroll position while its content is refreshed. */
export class Home implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private shown = "";
  private busy = false;
  private again = false;

  constructor(private readonly host: HomeHost) {}

  async show(): Promise<void> {
    if (this.panel) return this.panel.reveal();
    const p = vscode.window.createWebviewPanel("lamplighter.home", "Lamplighter", vscode.ViewColumn.Active, { enableScripts: true });
    this.panel = p;
    this.shown = "";
    p.onDidDispose(() => (this.panel = undefined));
    // A hidden page is thrown away and starts empty when it is shown again, so it asks for its content itself.
    p.webview.onDidReceiveMessage(async (m: { type: string; name?: string; arg?: string }) => {
      if (m.type === "ready") {
        this.shown = "";
        return this.refresh();
      }
      if (m.type === "act" && m.name) await this.host.act(m.name, m.arg);
    });
    const n = nonce();
    p.webview.html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${p.webview.cspSource} 'unsafe-inline'; script-src 'nonce-${n}';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>${BASE_CSS}${HOME_CSS}</style></head><body><main class="wrap" id="home"></main>
<script nonce="${n}">
const vscode = acquireVsCodeApi();
const home = document.getElementById("home");
home.addEventListener("click", (e) => {
  const b = e.target.closest("[data-act]");
  if (b) vscode.postMessage({ type: "act", name: b.dataset.act, arg: b.dataset.arg });
});
window.addEventListener("message", (e) => {
  if (e.data.type !== "home") return;
  // Keep keyboard focus on the same button across a redraw.
  const f = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset : {};
  home.innerHTML = e.data.html;
  if (f.act) for (const b of home.querySelectorAll("[data-act]")) if (b.dataset.act === f.act && b.dataset.arg === f.arg) { b.focus({ preventScroll: true }); break; }
});
vscode.postMessage({ type: "ready" });
</script></body></html>`;
  }

  /** The page is open and on screen. */
  get visible(): boolean {
    return !!this.panel?.visible;
  }

  /** Redraw if the page is open, on screen and something changed. */
  async refresh(): Promise<void> {
    if (!this.panel?.visible) return;
    if (this.busy) {
      this.again = true;
      return;
    }
    this.busy = true;
    try {
      const html = homeBody(await this.host.data());
      if (html !== this.shown && this.panel) {
        this.shown = html;
        void this.panel.webview.postMessage({ type: "home", html });
      }
    } finally {
      this.busy = false;
    }
    if (this.again) {
      this.again = false;
      await this.refresh();
    }
  }

  dispose(): void {
    this.panel?.dispose();
  }
}
