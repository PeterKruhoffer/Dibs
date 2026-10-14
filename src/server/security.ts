import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

export function randomToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashCredential(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function hmacSignature(secret: string, value: string): string {
  return createHmac("sha256", secret).update(value).digest("hex");
}

export function constantTimeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** AES-GCM authenticates the payload and binds it to its cookie purpose. */
export function seal(value: unknown, password: string, purpose: string): string {
  if (password.length < 32) throw new Error("Cookie password must contain at least 32 characters");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", createHash("sha256").update(password).digest(), iv);
  cipher.setAAD(Buffer.from(purpose));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url");
}

export function unseal<T>(value: string, password: string, purpose: string): T | null {
  try {
    if (password.length < 32 || value.length > 8192) return null;
    const bytes = Buffer.from(value, "base64url");
    const decipher = createDecipheriv(
      "aes-256-gcm",
      createHash("sha256").update(password).digest(),
      bytes.subarray(0, 12),
    );
    decipher.setAAD(Buffer.from(purpose));
    decipher.setAuthTag(bytes.subarray(12, 28));
    return JSON.parse(
      Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString(),
    ) as T;
  } catch {
    return null;
  }
}

/** Require an Origin header for cookie-authenticated mutations. */
export function sameOrigin(request: Request, appUrl = process.env.APP_URL): boolean {
  try {
    return Boolean(appUrl && request.headers.get("origin") === new URL(appUrl).origin);
  } catch {
    return false;
  }
}
