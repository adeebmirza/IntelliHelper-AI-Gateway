import { API_ERROR_MESSAGES, SSRF_ERROR_MESSAGES, TEXT } from "../../constants";

export class ApiError extends Error {
  readonly status: number;
  readonly detail: string;

  constructor(status: number, detail: string) {
    super(detail);
    this.name = "ApiError";
    this.status = status;
    this.detail = detail;
  }
}

const MESSAGES: Record<string, string> = API_ERROR_MESSAGES;

const SSRF_MESSAGES: Record<string, string> = SSRF_ERROR_MESSAGES;

interface ValidationIssue {
  loc?: (string | number)[];
  msg?: string;
}

export function mapHttpError(status: number, payload: unknown): string {
  const detail = (payload as { detail?: unknown } | null)?.detail;
  if (typeof detail === "string") {
    return MESSAGES[detail] ?? TEXT.errors.requestFailed(status);
  }
  if (detail && typeof detail === "object" && "code" in detail) {
    const code = String((detail as { code: unknown }).code);
    return SSRF_MESSAGES[code] ?? MESSAGES[code] ?? TEXT.errors.requestFailed(status);
  }
  if (Array.isArray(detail)) {
    const issues = detail as ValidationIssue[];
    const text = issues
      .map((issue) => {
        const field = issue.loc?.filter((part) => part !== "body").join(".");
        return field
          ? `${field}: ${issue.msg ?? TEXT.common.invalid}`
          : (issue.msg ?? TEXT.common.invalid);
      })
      .join("; ");
    return text || TEXT.errors.requestFailed(status);
  }
  return TEXT.errors.requestFailed(status);
}

export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    return err.message;
  }
  if (err instanceof Error) {
    return err.message;
  }
  return TEXT.errors.unknown;
}
