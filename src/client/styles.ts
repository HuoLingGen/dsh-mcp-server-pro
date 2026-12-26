/**
 * The section's stylesheet, injected once at factory execution.
 *
 * Injected at module scope rather than inside `apply()`: the loader's
 * `claimStyles` runs immediately after the factory returns, so a style tag added
 * later is never attributed to this plugin and its unload bookkeeping breaks.
 *
 * Colours are DSH tokens so the panel follows whatever theme the user runs.
 *
 * @module dsh-mcp-server-pro/client/styles
 */

/** The plugin's id, used to attribute the injected style tag. */
export const CLIENT_ID = 'dsh-mcp-server-pro'

/** Panel stylesheet. */
export const CSS = `
.dshmcp{box-sizing:border-box;width:100%;height:100%;min-height:0;min-width:0;display:flex;flex-direction:column;align-items:stretch;gap:20px;padding:24px clamp(18px,2.8vw,36px) 40px;overflow-x:hidden;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin;scrollbar-color:var(--dsw-alias-border-l2) transparent;scrollbar-gutter:stable;color:var(--dsw-alias-label-primary);font-size:13px;line-height:18px}
.dshmcp>*{box-sizing:border-box;width:100%;max-width:none;min-width:0}
.dshmcp::-webkit-scrollbar{width:8px;height:8px}
.dshmcp::-webkit-scrollbar-thumb{background:var(--dsw-alias-border-l2);border-radius:999px}
.dshmcp::-webkit-scrollbar-track{background:transparent}
.dshmcp::-webkit-scrollbar-thumb:hover{background:var(--dsw-alias-label-tertiary)}
.dshmcp_heading{margin:0;font-size:15px;line-height:22px;font-weight:600}
.dshmcp_intro{margin:0;color:var(--dsw-alias-label-secondary)}
.dshmcp_pageTop{display:flex;flex-direction:column;align-items:flex-start;gap:12px}
.dshmcp_back{appearance:none;display:inline-flex;align-items:center;gap:6px;min-height:28px;padding:0 2px;border:0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;font-weight:500;cursor:pointer}
.dshmcp_back:hover{color:var(--dsw-alias-label-primary);background:transparent}
.dshmcp_back svg{flex:none}
.dshmcp nav.dshmcp_tabs{position:relative!important;inset:auto!important;z-index:2!important;display:flex!important;flex:0 0 auto!important;flex-direction:row!important;align-items:stretch!important;align-self:stretch!important;gap:4px!important;flex-wrap:nowrap!important;overflow-x:auto!important;overflow-y:hidden!important;visibility:visible!important;opacity:1!important;transform:none!important;padding:0 4px!important;margin:0!important;border:0!important;border-bottom:1px solid var(--dsw-alias-border-l1)!important;border-radius:0!important;background:var(--dsw-alias-bg-base)!important}
.dshmcp nav.dshmcp_tabs>button.dshmcp_tab{box-sizing:border-box!important;position:relative!important;appearance:none!important;-webkit-appearance:none!important;display:inline-flex!important;flex:0 0 auto!important;flex-direction:row!important;align-items:center!important;justify-content:center!important;gap:7px!important;min-width:max-content!important;min-height:44px!important;height:auto!important;padding:0 16px!important;margin:0!important;border:0!important;border-bottom:3px solid transparent!important;border-radius:0!important;background:transparent!important;color:var(--dsw-alias-label-secondary)!important;-webkit-text-fill-color:var(--dsw-alias-label-secondary)!important;font-family:inherit!important;font-size:13px!important;font-weight:550!important;line-height:1!important;letter-spacing:normal!important;text-align:center!important;text-indent:0!important;text-transform:none!important;white-space:nowrap!important;visibility:visible!important;opacity:1!important;cursor:pointer!important;box-shadow:none!important}
.dshmcp nav.dshmcp_tabs>button.dshmcp_tab:hover{background:var(--dsw-alias-interactive-bg-hover)!important;color:var(--dsw-alias-label-primary)!important;-webkit-text-fill-color:var(--dsw-alias-label-primary)!important}
.dshmcp nav.dshmcp_tabs>button.dshmcp_tab[aria-selected="true"],.dshmcp nav.dshmcp_tabs>button.dshmcp_tab.dshmcp_tabActive{border-bottom-color:var(--dsw-alias-brand-primary)!important;background:var(--dsw-alias-interactive-bg-hover)!important;color:var(--dsw-alias-label-primary)!important;-webkit-text-fill-color:var(--dsw-alias-label-primary)!important;font-weight:700!important;box-shadow:inset 0 -1px 0 var(--dsw-alias-brand-primary)!important}
.dshmcp nav.dshmcp_tabs>button.dshmcp_tab:focus-visible{outline:2px solid var(--dsw-alias-brand-primary)!important;outline-offset:-3px!important}
.dshmcp [role="tabpanel"].dshmcp_tabPanel{position:relative!important;inset:auto!important;z-index:0!important;display:flex!important;flex:0 0 auto!important;flex-direction:column!important;gap:20px!important;min-width:0!important;width:100%!important;height:auto!important;min-height:0!important;max-height:none!important;transform:none!important;visibility:visible!important;opacity:1!important;pointer-events:auto!important}
.dshmcp_tabCount{display:inline-flex;align-items:center;justify-content:center;min-width:19px;height:19px;padding:0 5px;border-radius:999px;background:var(--dsw-alias-bg-l2,var(--dsw-alias-interactive-bg-hover));color:var(--dsw-alias-label-tertiary);font-size:11px;font-variant-numeric:tabular-nums}
.dshmcp_group{display:flex;flex-direction:column;gap:10px}
.dshmcp .dshmcp_tabPanel .dshmcp_group,.dshmcp>.dshmcp_group{padding:16px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-base)}
.dshmcp_groupTitle{margin:0;font-size:13px;font-weight:600}
.dshmcp_groupDesc{margin:0;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:17px}
.dshmcp_rows{display:flex;flex-direction:column;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;overflow:hidden}
.dshmcp_row{display:flex;align-items:center;gap:12px;padding:10px 12px;background:var(--dsw-alias-bg-base)}
.dshmcp_row+.dshmcp_row{border-top:1px solid var(--dsw-alias-border-l1)}
.dshmcp_rowMain{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}
.dshmcp_label{font-weight:500}
.dshmcp_hint{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:16px}
.dshmcp_control{flex:none;display:flex;align-items:center;gap:8px}
.dshmcp_rowStack{flex-direction:column;align-items:stretch}
.dshmcp_rowStack .dshmcp_control{width:100%}
input[type=text].dshmcp_input,input[type=number].dshmcp_input{box-sizing:border-box;width:100%;max-width:280px;height:30px;padding:0 8px;font-family:inherit;font-size:13px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l2);border-radius:7px}
input.dshmcp_input:focus{outline:none;border-color:var(--dsw-alias-brand-primary)}
#dshmcp-events-test-session{max-width:none;width:100%}
textarea.dshmcp_textarea{box-sizing:border-box;width:100%;min-height:88px;padding:8px;font-family:inherit;font-size:13px;line-height:1.5;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l2);border-radius:7px;resize:vertical}
textarea.dshmcp_textarea:focus{outline:none;border-color:var(--dsw-alias-brand-primary)}
input[type=number].dshmcp_input{max-width:140px;font-variant-numeric:tabular-nums}
select.dshmcp_input{height:30px;padding:0 6px;font-family:inherit;font-size:13px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l2);border-radius:7px}
input[type=checkbox].dshmcp_check{width:16px;height:16px;margin:0;accent-color:var(--dsw-alias-brand-primary)}
button.dshmcp_btn{height:28px;padding:0 10px;font-family:inherit;font-size:12px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover);border:1px solid var(--dsw-alias-border-l2);border-radius:7px;cursor:pointer}
button.dshmcp_btn:hover{background:var(--dsw-alias-interactive-bg-hover-solid)}
button.dshmcp_btn[disabled]{opacity:.5;cursor:default}
.dshmcp_badge{display:inline-flex;align-items:center;height:20px;padding:0 7px;font-size:11px;border-radius:999px;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}
.dshmcp_badgeOk{background:var(--dsw-alias-bg-success,var(--dsw-alias-interactive-bg-hover));color:var(--dsw-alias-label-success,var(--dsw-alias-label-secondary))}
.dshmcp_code{box-sizing:border-box;width:100%;margin:0;padding:10px 12px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;line-height:17px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-l2,var(--dsw-alias-interactive-bg-hover));border:1px solid var(--dsw-alias-border-l1);border-radius:8px;white-space:pre;overflow-x:auto;resize:vertical}
.dshmcp_error{margin:0;padding:8px 10px;font-size:12px;color:var(--dsw-alias-label-error,var(--dsw-alias-label-primary));background:var(--dsw-alias-bg-error,var(--dsw-alias-interactive-bg-hover));border-radius:8px}
.dshmcp_note{margin:0;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:17px}
.dshmcp_diagnostics{display:flex;flex-direction:column;gap:8px;margin-top:8px}
.dshmcp_diagnosticsList{display:flex;flex-direction:column;gap:8px;margin:0;padding:0;list-style:none}
.dshmcp_diagnosticsList li{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:3px 12px;padding:9px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;font-size:12px}
.dshmcp_diagnosticsList li strong{font-weight:600}
.dshmcp_diagnosticsList li span{grid-column:1/-1;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere;line-height:17px}
.dshmcp_diagnosticsList li small{grid-column:2;grid-row:1;color:var(--dsw-alias-label-tertiary);white-space:nowrap}
.dshmcp_readme{display:flex;flex-direction:column;gap:12px;min-width:0;width:100%;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.7;overflow-wrap:anywhere}
.dshmcp_readme>*{max-width:100%;margin-top:0;margin-bottom:0}
.dshmcp_readme h1,.dshmcp_readme h2,.dshmcp_readme h3,.dshmcp_readme h4{margin-top:16px;font-weight:650;line-height:1.35}
.dshmcp_readme h1{font-size:22px}.dshmcp_readme h2{font-size:18px}.dshmcp_readme h3{font-size:15px}.dshmcp_readme h4{font-size:14px}
.dshmcp_readme p,.dshmcp_readme li{color:var(--dsw-alias-label-secondary)}
.dshmcp_readme a{color:var(--dsw-alias-brand-primary);text-decoration:none}.dshmcp_readme a:hover{text-decoration:underline}
.dshmcp_readme img{max-width:100%;height:auto;vertical-align:middle}
.dshmcp_readme pre{max-width:100%;overflow:auto;padding:12px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-l2,var(--dsw-alias-interactive-bg-hover));font-size:12px;line-height:1.55}
.dshmcp_readme code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.92em}
.dshmcp_readme :not(pre)>code{padding:2px 4px;border-radius:4px;background:var(--dsw-alias-bg-l2,var(--dsw-alias-interactive-bg-hover))}
.dshmcp_readme blockquote{margin:0;padding:8px 12px;border-left:3px solid var(--dsw-alias-brand-primary);background:var(--dsw-alias-bg-l2,var(--dsw-alias-interactive-bg-hover))}
.dshmcp_readmeTable{max-width:100%;overflow-x:auto}.dshmcp_readme table{border-collapse:collapse;min-width:100%;font-size:12px}.dshmcp_readme th,.dshmcp_readme td{padding:7px 9px;border:1px solid var(--dsw-alias-border-l1);text-align:left}
.dshmcp_readme hr{width:100%;border:0;border-top:1px solid var(--dsw-alias-border-l1)}
@media (max-width:720px){
.dshmcp{gap:16px;padding:18px 14px 28px}
 .dshmcp nav.dshmcp_tabs>button.dshmcp_tab{padding:0 10px!important}
.dshmcp .dshmcp_tabPanel .dshmcp_group,.dshmcp>.dshmcp_group{padding:13px;border-radius:10px}
.dshmcp_row{gap:10px;padding:10px}
.dshmcp_rowStack .dshmcp_control{flex-wrap:wrap}
.dshmcp_rowStack .dshmcp_control>.dshmcp_input{max-width:none}
}
`

/**
 * Inject the stylesheet once.
 *
 * The `querySelector` guard makes a second materialization (an HMR reload, or
 * two rows) a no-op instead of a duplicate tag.
 */
export function injectStyles(): void {
  if (typeof document === 'undefined') return
  // A client bundle can be rebuilt and reloaded while the old style element
  // remains in document.head. Reuse that element but always refresh its CSS;
  // otherwise the guard silently keeps stale rules and UI fixes never appear.
  const existing = document.querySelector('style[data-plugin-css="' + CLIENT_ID + '"]')
  if (existing !== null) {
    existing.textContent = CSS
    return
  }
  const style = document.createElement('style')
  style.dataset.plugin = CLIENT_ID
  style.dataset.pluginCss = CLIENT_ID
  style.textContent = CSS
  document.head.appendChild(style)
}

injectStyles()
