/** The setup code the address carries as `?setup=`, or an empty string. */
export const readSetupCode = () => new URL(window.location.href).searchParams.get("setup") ?? "";

/** Removes `?setup=` from the address bar, keeping the rest of the address. */
export function stripSetupCode() {
  const url = new URL(window.location.href);
  if (!url.searchParams.has("setup")) return;
  url.searchParams.delete("setup");
  window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
}
