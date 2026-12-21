export function pathId(value: string): string {
  return encodeURIComponent(value);
}

// Key ids are standard base64. A path segment cannot carry `/`: the server
// decodes `%2F` before routing. Send the URL-safe, unpadded form. The control
// plane accepts either alphabet in a path, with or without padding.
export function pathKeyId(value: string): string {
  return encodeURIComponent(value.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""));
}
