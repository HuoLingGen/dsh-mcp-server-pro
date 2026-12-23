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
.dshmcp nav.dshmcp_tabs{position:sticky;top:0;z-index:2;display:flex;align-items:stretch;gap:4px;flex-wrap:nowrap;overflow-x:auto;padding:0 4px;border:0;border-bottom:1px solid var(--dsw-alias-border-l1);border-radius:0;background:var(--dsw-alias-bg-base)}
.dshmcp nav.dshmcp_tabs>button.dshmcp_tab{position:relative;appearance:none;display:inline-flex;flex:0 0 auto;align-items:center;justify-content:center;gap:7px;min-height:42px;padding:0 14px;margin:0;border:0;border-bottom:2px solid transparent;border-radius:0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-weight:500;cursor:pointer;white-space:nowrap;box-shadow:none}
.dshmcp nav.dshmcp_tabs>button.dshmcp_tab:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dshmcp nav.dshmcp_tabs>button.dshmcp_tab[aria-selected="true"]{border-bottom-color:var(--dsw-alias-brand-primary);background:transparent;color:var(--dsw-alias-label-primary);font-weight:650}
.dshmcp_tabCount{display:inline-flex;align-items:center;justify-content:center;min-width:19px;height:19px;padding:0 5px;border-radius:999px;background:var(--dsw-alias-bg-l2,var(--dsw-alias-interactive-bg-hover));color:var(--dsw-alias-label-tertiary);font-size:11px;font-variant-numeric:tabular-nums}
.dshmcp_group{display:flex;flex-direction:column;gap:10px}
.dshmcp>div>.dshmcp_group,.dshmcp>.dshmcp_group{padding:16px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-base)}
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
@media (max-width:720px){
.dshmcp{gap:16px;padding:18px 14px 28px}
.dshmcp nav.dshmcp_tabs>button.dshmcp_tab{padding:0 9px}
.dshmcp>div>.dshmcp_group,.dshmcp>.dshmcp_group{padding:13px;border-radius:10px}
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
  if (document.querySelector('style[data-plugin-css="' + CLIENT_ID + '"]') !== null) return
  const style = document.createElement('style')
  style.dataset.plugin = CLIENT_ID
  style.dataset.pluginCss = CLIENT_ID
  style.textContent = CSS
  document.head.appendChild(style)
}

injectStyles()
