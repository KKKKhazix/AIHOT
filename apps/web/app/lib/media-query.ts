// Safari 13 and earlier expose only the older MediaQueryList subscription methods.
export function watchMediaQuery(query: MediaQueryList, onChange: () => void): () => void {
  if (typeof query.addEventListener === "function") {
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }
  query.addListener(onChange);
  return () => query.removeListener(onChange);
}
