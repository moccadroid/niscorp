export const pictureAddress = (
  value: string | null | undefined,
  attribute: string,
  resolve: (address: string) => string | null,
): string | null => {
  const written = String(value ?? '').trim();
  const address = attribute.endsWith('srcset') ? (written.split(/\s+/)[0] ?? '') : written;
  if (!address) return null;
  const resolved = resolve(address);
  return resolved && /^https?:/i.test(resolved) ? resolved : null;
};
