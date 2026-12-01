import type { CanonicalGatewayError, GatewayErrorCode, Protocol } from "./types.ts";

export class GatewayError extends Error {
  constructor(public code: GatewayErrorCode, message: string, public status = 500, public retryable = false) { super(message); }
  canonical(): CanonicalGatewayError { return { code: this.code, message: this.message, status: this.status, retryable: this.retryable }; }
}

export function normalizeError(error: unknown): GatewayError {
  if (error instanceof GatewayError) return error;
  if (error instanceof DOMException && error.name === "AbortError") return new GatewayError("UPSTREAM_TIMEOUT", "Upstream request timed out", 504, true);
  return new GatewayError("UPSTREAM_UNAVAILABLE", error instanceof Error ? error.message : "Unknown upstream error", 502, true);
}

// Provider messages can echo request values or credentials. Emit only fixed labels, never the text.
export function errorReason(message: string): string | undefined {
  if (/too many tools|(?:tools? (?:count|limit|definitions)|\btools\s*(?:[.:]|\[)).{0,100}(?:at most|maximum|max length|too (?:many|long)|exceed|limit)/i.test(message)) return "tool_limit";
  if (/tool_reference|tool references?/i.test(message)) return "tool_reference";
  if (/tool[-_ ]?search|defer_loading/i.test(message)) return "tool_search";
  if (/anthropic-beta|beta (?:header|flag)/i.test(message)) return "beta_header";
  if (/temperature/i.test(message)) return "temperature";
  if (/metadata is not supported/i.test(message)) return "metadata_unsupported";
  if (/unsupported content block type/i.test(message)) return "content_block_unsupported";
  if (/model (?:not found|is not supported|is not available)|unknown model|unsupported model/i.test(message)) return "model_unavailable";
  return undefined;
}

export function clientError(protocol: Protocol, error: GatewayError): Record<string, unknown> {
  if (protocol === "anthropic") return { type: "error", error: { type: error.code.toLowerCase(), message: error.message } };
  return { error: { message: error.message, type: error.code.toLowerCase(), code: error.code } };
}
