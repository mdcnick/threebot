/** Build a filesystem-safe download filename from a human-readable title. */
export function safeDownloadFilename(title: string, ext: string, fallback = "visual"): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  const cleanExt = ext.replace(/^\.+/, "");
  return `${slug || fallback}.${cleanExt}`;
}

/** Trigger a browser download and release its temporary object URL. */
export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.hidden = true;
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
