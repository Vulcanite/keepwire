export type Target = "chrome" | "firefox";

const csp = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "font-src 'self'",
  "img-src 'self'",
  "connect-src https: http://localhost:* http://127.0.0.1:*",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

const icons = Object.fromEntries([16, 32, 48, 128].map((n) => [n, `icons/${n}.png`]));

/** testHosts is only for automated tests, where nobody can accept the permission prompt. */
export function manifest(target: Target, version: string, testHosts: string[] = []) {
  const chrome = target === "chrome";
  return {
    manifest_version: 3,
    name: "KeepWire",
    version,
    description: "Fill and manage logins from your own KeepWire vault.",
    icons,
    action: { default_popup: "popup.html", default_title: "KeepWire", default_icon: icons },
    options_ui: { page: "options.html", open_in_tab: true },
    background: chrome
      ? { service_worker: "background.js", type: "module" }
      : { scripts: ["background.js"], type: "module" },
    // Chrome clears the clipboard from an offscreen page. Firefox can do it in the background page.
    permissions: ["storage", "activeTab", "scripting", "alarms", "clipboardWrite", ...(chrome ? ["offscreen"] : [])],
    optional_permissions: ["clipboardRead"],
    // Asked for at setup, and only for the vault's own address. http is for local development.
    optional_host_permissions: ["https://*/*", "http://localhost/*", "http://127.0.0.1/*"],
    ...(testHosts.length ? { host_permissions: testHosts } : {}),
    content_security_policy: { extension_pages: csp },
    commands: { _execute_action: { suggested_key: { default: "Alt+Shift+K" } } },
    ...(chrome
      ? { minimum_chrome_version: "123" }
      : {
          browser_specific_settings: {
            gecko: {
              id: "keepwire@keepwire.invalid",
              strict_min_version: "142.0",
              data_collection_permissions: { required: ["none"] },
            },
          },
        }),
  };
}
