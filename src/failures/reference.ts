/**
 * Appends the correlation id after the copy that is actually useful, with
 * the one instruction that makes it worth reading. Pure so every boundary
 * can phrase a reference the same way (upstream failures/reference.ts).
 */
export function withReference(message: string, reference: string): string {
  const separator = /[.!?]$/u.test(message) ? " " : ". ";
  return `${message}${separator}If it happens again, quote reference ${reference} when reporting it.`;
}

/**
 * Build a compact random reference using injected randomness. Sixteen hex
 * characters are enough for correlation without being a credential or a
 * secret-bearing value.
 */
export function failureReference(randomBytes: (n: number) => Uint8Array): string {
  const bytes = randomBytes(8);
  if (bytes.length < 8) throw new Error("failure reference requires 8 random bytes");
  let out = "";
  for (const byte of bytes.subarray(0, 8)) {
    out += byte.toString(16).padStart(2, "0");
  }
  return out;
}
