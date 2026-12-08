export async function downloadAttachment(
  openAttachment: (id: string) => Promise<Blob | null | undefined>,
  id: string,
  name: string
) {
  try {
    const blob = await openAttachment(id);
    if (!blob) return "This attachment is available when connected.";
    const href = URL.createObjectURL(blob.slice(0, blob.size, "application/octet-stream"));
    const link = document.createElement("a");
    link.href = href;
    link.download = name;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(href), 30_000);
    return "";
  } catch {
    return "Couldn’t open the attachment. Check your connection and try again.";
  }
}
