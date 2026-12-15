import { ApiError } from "../api/client";

// Small pure helpers shared by the auth pages. Nothing here sends or stores
// anything: the password hint is computed locally from the typed password
// only (panel-spa-plan §2), and error text always comes from the server
// envelope (generic credential messages, 429 retry hint from Retry-After).

/** Group a base32 secret into blocks of 4 for manual entry into an authenticator. */
export function formatBase32Secret(secret: string): string {
  const cleaned = secret.replace(/\s+/g, "").toUpperCase();
  const groups: string[] = [];
  for (let i = 0; i < cleaned.length; i += 4) groups.push(cleaned.slice(i, i + 4));
  return groups.join(" ");
}

/**
 * Live password-policy hint (12–256 chars, not the username). Computed
 * entirely client-side; the server remains authoritative (it additionally
 * rejects a built-in common-password list).
 */
export function passwordHint(password: string, username = "jinzhongjia"): string {
  if (password === "") return "";
  if (password.length < 12) return `密码太短：至少需要 12 个字符（当前 ${password.length} 个）`;
  if (password.length > 256) return "密码太长：最多 256 个字符";
  if (password.toLowerCase() === username.toLowerCase()) return "密码不能与用户名相同";
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((re) =>
    re.test(password),
  ).length;
  if (password.length >= 20 && classes >= 3) return "密码强度较好";
  if (classes >= 3) return "密码长度达标；混合大小写、数字与符号会更强";
  return "密码长度达标；建议加入大小写、数字或符号";
}

/** Client-side policy check used to enable/disable submit (server validates too). */
export function passwordPolicyProblem(password: string, username = "jinzhongjia"): string | null {
  if (password.length < 12) return "密码至少需要 12 个字符";
  if (password.length > 256) return "密码最多 256 个字符";
  if (password.toLowerCase() === username.toLowerCase()) return "密码不能与用户名相同";
  return null;
}

/** Strip everything but digits and cap at 6 (TOTP codes are exactly 6 digits). */
export function normalizeTotpCode(value: string): string {
  return value.replace(/\D/g, "").slice(0, 6);
}

/** "约 2 分钟" / "约 45 秒" label for a Retry-After delay. */
export function retryDelayText(seconds: number): string {
  if (seconds < 60) return `约 ${seconds} 秒`;
  const minutes = Math.ceil(seconds / 60);
  return `约 ${minutes} 分钟`;
}

/**
 * Human message for an auth-flow error: the server's (generic) message,
 * plus the retry delay for 429 rate-limit/lockout responses when the
 * server provided one via the Retry-After header.
 */
export function authErrorMessage(error: unknown, fallback = "操作失败，请稍后重试"): string {
  if (error instanceof ApiError) {
    if (error.status === 429) {
      const base = error.message !== "" ? error.message : "请求过于频繁，请稍后再试";
      return error.retryAfterSeconds !== undefined
        ? `${base}（请在 ${retryDelayText(error.retryAfterSeconds)} 后重试）`
        : base;
    }
    return error.message !== "" ? error.message : fallback;
  }
  if (error instanceof Error && error.message !== "") return error.message;
  return fallback;
}

/**
 * Download a text file via Blob + object URL, revoking the URL immediately
 * after the click. Used for the one-time recovery codes (.txt). Injectable
 * for tests; the defaults use the browser globals.
 */
export function downloadTextFile(
  filename: string,
  text: string,
  deps: {
    createObjectURL?: (blob: Blob) => string;
    revokeObjectURL?: (url: string) => void;
    clickAnchor?: (url: string, filename: string) => void;
  } = {},
): void {
  const createObjectURL = deps.createObjectURL ?? ((blob: Blob) => URL.createObjectURL(blob));
  const revokeObjectURL = deps.revokeObjectURL ?? ((url: string) => URL.revokeObjectURL(url));
  const clickAnchor =
    deps.clickAnchor ??
    ((url: string, name: string) => {
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = name;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
    });
  const url = createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
  try {
    clickAnchor(url, filename);
  } finally {
    revokeObjectURL(url);
  }
}

/** Shorten a user-agent string for table display (full value stays in `title`). */
export function shortenUserAgent(userAgent: string | null, max = 48): string {
  if (userAgent === null || userAgent === "") return "—";
  if (userAgent.length <= max) return userAgent;
  return `${userAgent.slice(0, max - 1)}…`;
}
