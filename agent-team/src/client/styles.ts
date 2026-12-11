export const styles = `
.dsh-agent-team-config {
  display: grid; gap: 16px; min-width: 0;
  color: var(--dsw-alias-label-primary, inherit);
}
.dsh-agent-team-config :is(h2, h3, p) { margin: 0; }
.dsh-agent-team-config h2 { font-size: 18px; }
.dsh-agent-team-config h3 { font-size: 14px; }
.dsh-agent-team-config .at-header, .dsh-agent-team-config .at-row {
  display: flex; align-items: center; flex-wrap: wrap; gap: 8px;
}
.dsh-agent-team-config .at-header { justify-content: space-between; }
.dsh-agent-team-config .at-templates { display: grid; gap: 8px; padding: 0; margin: 0; list-style: none; }
.dsh-agent-team-config.at-session-team { gap: 4px; padding: 0; font-size: 13px; }
/* 与宿主菜单行（cell）同一套度量：标签固定不折行，值右对齐后省略，窄菜单里也不会换行。 */
.dsh-agent-team-config.at-session-team .at-picker-trigger {
  box-sizing: border-box; display: flex; align-items: center; gap: 6px;
  width: auto; min-width: 100%; height: 34px; padding: 0 8px;
  border: none; border-radius: var(--dsw-radius-md); background: transparent;
  color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 20px; text-align: start;
}
@media (hover: hover) {
  .dsh-agent-team-config.at-session-team .at-picker-trigger:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
}
.dsh-agent-team-config.at-session-team .at-picker-trigger:focus-visible { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-agent-team-config .at-picker-label { flex: 0 0 auto; white-space: nowrap; }
.dsh-agent-team-config .at-picker-value {
  flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  text-align: end; color: var(--dsw-alias-label-tertiary);
}
.dsh-agent-team-config .at-picker-chevron { flex: 0 0 auto; color: var(--dsw-alias-menu-icon); }
.dsh-agent-team-config .at-picker-options { display: grid; gap: 2px; max-height: 160px; overflow: auto; }
.dsh-agent-team-config.at-session-team .at-picker-options button {
  min-height: 30px; padding: 0 8px; border: none; border-radius: var(--dsw-radius-md);
  background: transparent; text-align: start; overflow-wrap: anywhere;
}
@media (hover: hover) {
  .dsh-agent-team-config.at-session-team .at-picker-options button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
}
.dsh-agent-team-config.at-session-team .at-message { padding: 0 8px; }
.dsh-agent-team-config.at-session-team [data-primary] { justify-self: end; }
.dsh-agent-team-config .at-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 12px; }
.dsh-agent-team-config .at-edit, .dsh-agent-team-config .at-card {
  margin: 0; min-width: 0; display: grid; gap: 12px;
}
.dsh-agent-team-config .at-edit { border: 0; padding: 0; }
.dsh-agent-team-config .at-card {
  padding: 14px; border: 1px solid var(--dsw-alias-settings-card-stroke, #8885);
  border-radius: 12px; background: var(--dsw-alias-settings-card-fill, transparent);
}
.dsh-agent-team-config label { display: grid; gap: 6px; min-width: 0; font-size: 13px; }
.dsh-agent-team-config :is(input:not([type=checkbox]), select, textarea, button) {
  box-sizing: border-box; max-width: 100%; min-height: 32px; padding: 6px 9px;
  border: 1px solid var(--dsw-alias-border-l2, #8886); border-radius: 7px;
  background: var(--dsw-alias-bg-layer-1, transparent); color: inherit; font: inherit;
}
.dsh-agent-team-config select { padding-inline-end: 24px; }
.dsh-agent-team-config textarea { resize: vertical; line-height: 1.5; }
.dsh-agent-team-config button { cursor: pointer; }
.dsh-agent-team-config button.at-template-name { border: 0; background: transparent; padding-inline: 0; font-weight: 600; text-align: left; overflow-wrap: anywhere; }
.dsh-agent-team-config button:disabled { opacity: .52; cursor: default; }
.dsh-agent-team-config :is(button[aria-pressed=true], button[aria-checked=true], button[data-primary=true]) {
  border-color: var(--dsw-alias-state-business-primary, #527ef5);
  color: var(--dsw-alias-state-business-primary, #527ef5);
}
.dsh-agent-team-config :is(input, select, textarea, button, summary):focus-visible {
  outline: 2px solid var(--dsw-focus-ring-color, #527ef5); outline-offset: 2px;
}
.dsh-agent-team-config .at-skills { border: 0; margin: 0; padding: 0; min-width: 0; }
.dsh-agent-team-config .at-skills legend { padding: 0 0 6px; font-size: 13px; }
.dsh-agent-team-config .at-skills summary { cursor: pointer; width: fit-content; font-size: 13px; margin-block: 6px; }
.dsh-agent-team-config .at-skills input[type=search] { width: 100%; }
.dsh-agent-team-config .at-results { max-height: 220px; overflow: auto; margin: 6px 0 0; padding: 0; list-style: none; }
.dsh-agent-team-config .at-results label { grid-template-columns: auto 1fr; align-items: start; padding: 6px; cursor: pointer; }
.dsh-agent-team-config .at-results small { display: block; overflow-wrap: anywhere; color: var(--dsw-alias-label-secondary, inherit); }
.dsh-agent-team-config .at-actions { padding-top: 4px; }
.dsh-agent-team-config .at-message { font-size: 13px; white-space: pre-wrap; color: var(--dsw-alias-label-secondary, inherit); }
.dsh-agent-team-config [role=alert] { color: var(--dsw-alias-state-error-primary, #b62c2c); }
.dsh-agent-team-config .at-model-list { display: grid; gap: 6px; margin: 0 0 8px; padding: 0; list-style: none; }
.dsh-agent-team-config .at-model-row {
  display: flex; align-items: center; flex-wrap: wrap; gap: 6px; min-width: 0;
  padding: 6px; border: 1px solid var(--dsw-alias-border-l2, #8884); border-radius: var(--dsw-radius-md);
}
.dsh-agent-team-config .at-model-rank {
  flex: 0 0 auto; min-width: 18px; text-align: center; font-size: 12px; font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary, inherit);
}
.dsh-agent-team-config .at-model-row select { flex: 1 1 140px; min-width: 120px; }
.dsh-agent-team-config .at-model-row .at-row { flex: 0 0 auto; }
`
