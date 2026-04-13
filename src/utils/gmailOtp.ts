/**
 * Shared Gmail OAuth + payload helpers for OTP polling (Booking, Expedia, etc.).
 */

export interface GmailOtpConfig {
  email: string;
  gmailClientId: string;
  gmailClientSecret: string;
  gmailRefreshToken: string;
  gmailUser?: string;
  senderFilter?: string;
  otpTimeoutMs: number;
  otpPollMs: number;
}

export interface GmailMessagePart {
  mimeType?: string;
  body?: { data?: string };
  parts?: GmailMessagePart[];
  headers?: Array<{ name?: string; value?: string }>;
}

export function decodeBase64Url(value: string): string {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  return Buffer.from(padded, "base64").toString("utf8");
}

export function flattenGmailPayload(part?: GmailMessagePart): string {
  if (!part) return "";
  const own = part.body?.data ? decodeBase64Url(part.body.data) : "";
  const nested = (part.parts ?? []).map(flattenGmailPayload).join("\n");
  return `${own}\n${nested}`.trim();
}

export async function getGmailAccessToken(cfg: GmailOtpConfig): Promise<string> {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: cfg.gmailClientId,
      client_secret: cfg.gmailClientSecret,
      refresh_token: cfg.gmailRefreshToken,
      grant_type: "refresh_token",
    }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Gmail token exchange failed (${res.status}): ${body}`);
  }
  const json = (await res.json()) as { access_token?: string };
  if (!json.access_token) {
    throw new Error("Gmail token response missing access_token");
  }
  return json.access_token;
}
