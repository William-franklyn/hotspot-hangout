// Minimal stand-in for the `debug` package, which mediasoup-client imports.
// Serving this tiny file keeps the viewer page dependency-free in the browser.
export default function debug() {
  const fn = () => {};
  fn.enabled = false;
  fn.extend = () => fn;
  return fn;
}
