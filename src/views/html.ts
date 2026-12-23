// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

import { randomBytes } from "node:crypto";

export function nonce(): string {
  return randomBytes(16).toString("base64");
}

export function esc(s: unknown): string {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Shared look for Lamplighter's panels: only the editor's own theme colours, so it fits any theme and any fork. */
export const BASE_CSS = `
:root { color-scheme: light dark; }
* { box-sizing: border-box; }
body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); background: var(--vscode-editor-background); margin: 0; padding: 0 0 48px; }
.wrap { max-width: 880px; margin: 0 auto; padding: 20px 28px; }
header.top { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 12px 16px; padding-bottom: 14px; border-bottom: 1px solid var(--vscode-panel-border, var(--vscode-widget-border, #8884)); }
header.top .title { flex: 1 1 420px; min-width: 0; }
h1 { font-size: 1.55em; font-weight: 600; margin: 0 0 4px; display: flex; align-items: center; gap: 10px; }
h2 { font-size: 1.05em; font-weight: 600; margin: 0 0 2px; }
.sub { color: var(--vscode-descriptionForeground); }
.pill { font-size: 11px; font-weight: 600; padding: 2px 8px; border-radius: 10px; letter-spacing: .02em; text-transform: uppercase; }
.pill.on { background: var(--vscode-testing-iconPassed, #3a3); color: var(--vscode-editor-background); }
.pill.off { background: var(--vscode-disabledForeground, #888); color: var(--vscode-editor-background); }
.pill.manual { background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); }
.pill.failed { background: var(--vscode-errorForeground, #d33); color: var(--vscode-editor-background); }
.pill.held { background: var(--vscode-editorWarning-foreground, #c80); color: var(--vscode-editor-background); }
.actions { display: flex; gap: 8px; flex-wrap: wrap; justify-content: flex-end; }
button { font: inherit; border: 1px solid var(--vscode-button-border, transparent); border-radius: 4px; padding: 5px 12px; cursor: pointer; background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); white-space: nowrap; }
button:hover { background: var(--vscode-button-secondaryHoverBackground); }
button.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
button.primary:hover { background: var(--vscode-button-hoverBackground); }
button.danger { color: var(--vscode-errorForeground); }
button.link { background: none; border: none; padding: 0; color: var(--vscode-textLink-foreground); }
button:disabled { opacity: .5; cursor: default; }
section.card, details.card { margin-top: 18px; padding: 16px 18px; border: 1px solid var(--vscode-panel-border, var(--vscode-widget-border, #8884)); border-radius: 6px; background: var(--vscode-sideBar-background, transparent); }
section.card > .head { display: flex; align-items: baseline; justify-content: space-between; margin-bottom: 12px; }
details.card > summary { display: flex; align-items: baseline; gap: 10px; cursor: pointer; list-style: none; }
details.card > summary::-webkit-details-marker { display: none; }
details.card > summary::before { content: "\\25B8"; color: var(--vscode-descriptionForeground); }
details.card[open] > summary::before { content: "\\25BE"; }
details.card[open] > summary { margin-bottom: 12px; }
details.card > summary:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px; }
.grid { display: grid; grid-template-columns: 180px 1fr; gap: 10px 16px; align-items: center; }
.grid > label { color: var(--vscode-descriptionForeground); }
.grid .full { grid-column: 1 / -1; }
.help { color: var(--vscode-descriptionForeground); font-size: .92em; margin-top: 4px; }
input[type=text], input[type=number], input[type=time], input[type=date], select, textarea { font: inherit; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, var(--vscode-widget-border, #8886)); border-radius: 3px; padding: 4px 8px; width: 100%; }
input:focus, select:focus, textarea:focus { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
input[type=number] { width: 110px; }
input[type=time] { width: 120px; }
select { width: auto; min-width: 180px; }
textarea { resize: vertical; line-height: 1.45; }
textarea.prompt { min-height: 150px; font-family: var(--vscode-editor-font-family); font-size: var(--vscode-editor-font-size); }
.row { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
.days label { display: inline-flex; align-items: center; gap: 4px; margin-right: 8px; color: var(--vscode-foreground); }
.tick { display: inline-flex; align-items: center; gap: 6px; cursor: pointer; }
.switch { display: flex; align-items: center; gap: 10px; cursor: pointer; }
.switch input { appearance: none; width: 32px; height: 18px; border-radius: 9px; background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, #8886); position: relative; cursor: pointer; flex: none; margin: 0; }
.switch input::after { content: ""; position: absolute; top: 2px; left: 2px; width: 12px; height: 12px; border-radius: 50%; background: var(--vscode-descriptionForeground); transition: left .12s; }
.switch input:checked { background: var(--vscode-button-background); border-color: var(--vscode-button-background); }
.switch input:checked::after { left: 16px; background: var(--vscode-button-foreground); }
.switch input:disabled { opacity: .45; }
.seg { display: inline-flex; border: 1px solid var(--vscode-input-border, #8886); border-radius: 4px; overflow: hidden; }
.seg label { padding: 4px 12px; cursor: pointer; border-right: 1px solid var(--vscode-input-border, #8886); }
.seg label:last-child { border-right: none; }
.seg input { display: none; }
.seg label:has(input:checked) { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
.issues { margin-top: 16px; display: flex; flex-direction: column; gap: 8px; }
.checks { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 10px; }
.check { border: 1px solid var(--vscode-panel-border, var(--vscode-widget-border, #8884)); border-radius: 6px; padding: 10px 12px; display: flex; flex-direction: column; gap: 6px; }
.check .name { font-weight: 600; display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.check .what { color: var(--vscode-descriptionForeground); font-size: .92em; }
.issue { display: flex; gap: 10px; align-items: flex-start; padding: 10px 12px; border-radius: 5px; border-left: 3px solid; background: var(--vscode-inputValidation-infoBackground, #08f1); }
.issue.error { border-color: var(--vscode-errorForeground); background: var(--vscode-inputValidation-errorBackground, #f001); }
.issue.warn { border-color: var(--vscode-editorWarning-foreground); background: var(--vscode-inputValidation-warningBackground, #fa01); }
.issue.info { border-color: var(--vscode-textLink-foreground); }
.issue .msg { flex: 1; }
.issue .fix { color: var(--vscode-descriptionForeground); margin-top: 2px; }
.mono { font-family: var(--vscode-editor-font-family); }
ul.next { margin: 6px 0 0; padding-left: 18px; color: var(--vscode-descriptionForeground); }
table.files { width: 100%; border-collapse: collapse; }
table.files td { padding: 5px 6px; border-top: 1px solid var(--vscode-panel-border, #8883); }
table.files td.st { width: 28px; font-weight: 700; text-align: center; }
table.files td.act { width: 1%; white-space: nowrap; text-align: right; }
.st-A { color: var(--vscode-gitDecoration-addedResourceForeground, #3a3); }
.st-M { color: var(--vscode-gitDecoration-modifiedResourceForeground, #c80); }
.st-D { color: var(--vscode-gitDecoration-deletedResourceForeground, #d33); }
pre.out { white-space: pre-wrap; word-break: break-word; background: var(--vscode-textCodeBlock-background); padding: 10px 12px; border-radius: 4px; max-height: 320px; overflow: auto; margin: 0; }
ol.live { list-style: none; margin: 0; padding: 0; max-height: 440px; overflow: auto; }
ol.live:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px; }
ol.live li { display: grid; grid-template-columns: 16px 1fr; gap: 8px; padding: 4px 0; line-height: 1.45; word-break: break-word; }
ol.live li .mark { text-align: center; color: var(--vscode-descriptionForeground); }
ol.live li.do, ol.live li.raw { font-family: var(--vscode-editor-font-family); font-size: .95em; color: var(--vscode-descriptionForeground); }
ol.live li.blocked, ol.live li.blocked .mark { color: var(--vscode-editorWarning-foreground); }
ol.live li.done, ol.live li.done .mark { color: var(--vscode-testing-iconPassed, #3a3); font-weight: 600; }
ol.live li.error, ol.live li.error .mark { color: var(--vscode-errorForeground); font-weight: 600; }
.kv { display: grid; grid-template-columns: 160px 1fr; gap: 6px 16px; }
.kv > div:nth-child(odd) { color: var(--vscode-descriptionForeground); }
.summary { white-space: pre-wrap; line-height: 1.5; }
.footer { margin-top: 28px; text-align: center; color: var(--vscode-descriptionForeground); font-size: .9em; }
`;
