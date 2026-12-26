import "server-only";

/**
 * Evidence log for inbound booking email. Logging only: nothing here decides
 * whether an email is accepted. It collects what real bookings look like so a
 * sender check can be designed that doesn't reject them.
 *
 * Trust: `auth` (Resend's `authentication`) is computed by the receiving
 * server. EVERYTHING under `claimed` comes from message headers, which the
 * sender can write. Never build an accept decision on `claimed` alone.
 *
 * Privacy: domains, verdicts and yes/no flags only. No addresses, subjects,
 * bodies, booking numbers or tokens.
 */

const VERDICTS = ["spf", "dkim", "dmarc"] as const;

// Header names whose presence and repeat count we record. A fixed list, so
// sender-chosen header names never reach the log.
const ROUTING_HEADERS = [
  "return-path",
  "dkim-signature",
  "arc-seal",
  "arc-authentication-results",
  "authentication-results",
  "delivered-to",
  "x-forwarded-for",
  "x-forwarded-to",
  "received",
] as const;

const MAX_HEADER_CHARS = 4000;
const MAX_LIST = 5;

export type SenderEvidence = {
  /** What gets logged. */
  log: Record<string, unknown>;
  /** Compared against the matched member; never logged. */
  envelopeForwarder: string | null;
};

/** Filled in by the webhook route as it goes. */
export type InboundTrace = {
  emailId?: string;
  fromAddr?: string;
  evidence?: SenderEvidence;
  /** How the member was found; null = looked for, not found. */
  memberVia?: "from" | "forwarding-header" | "setup-request" | null;
  memberEmail?: string | null;
};

const token = (v: unknown, max: number) => {
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  return new RegExp(`^[a-z0-9_-]{1,${max}}$`).test(s) ? s : null;
};

/** Domain of an address or bare domain; null if absent, "invalid" if odd. */
function domainOf(v: unknown): string | null {
  if (typeof v !== "string" || !v.trim()) return null;
  const tail = v.slice(-MAX_HEADER_CHARS).trim().replace(/>\s*$/, "");
  const d = tail.slice(tail.lastIndexOf("@") + 1).toLowerCase().replace(/\.$/, "");
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d) && d.length <= 100 ? d : "invalid";
}

/** All values of a header, whatever shape repeats arrive in (undocumented). */
function headerValues(headers: unknown, name: string): string[] {
  const out: string[] = [];
  const add = (v: unknown) => {
    for (const x of Array.isArray(v) ? v : [v]) {
      if (typeof x === "string") out.push(x.slice(0, MAX_HEADER_CHARS));
    }
  };
  if (Array.isArray(headers)) {
    for (const h of headers) {
      if (typeof h?.name === "string" && h.name.toLowerCase() === name) add(h.value);
    }
  } else if (headers && typeof headers === "object") {
    for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === name) add(v);
  }
  return out;
}

function authResult(authentication: unknown) {
  if (authentication == null) return "missing";
  if (typeof authentication !== "object" || Array.isArray(authentication)) return "malformed";
  const a = authentication as Record<string, unknown>;
  return Object.fromEntries(
    VERDICTS.map((k) => [k, a[k] == null ? "missing" : (token(a[k], 20) ?? "malformed")])
  );
}

/** `data` is Resend's raw received-email object. Never throws. */
export function collectSenderEvidence(data: unknown): SenderEvidence {
  try {
    const d = (data ?? {}) as Record<string, unknown>;
    const h = (name: string) => headerValues(d.headers, name);

    // Gmail auto-forwards with an envelope sender like
    // member+caf_=tee=tee3golf.com@gmail.com.
    const returnPath = (h("return-path")[0] ?? "").trim().replace(/^<|>$/g, "").toLowerCase();
    const caf = returnPath.match(/^([^+@\s]+)\+caf_=[^@\s]*@([^@\s]+)$/);
    const auto = !!caf || h("x-forwarded-for").length > 0 || h("x-forwarded-to").length > 0;
    const byHand = typeof d.subject === "string" && /^\s*(fwd?|fw)\s*:/i.test(d.subject);

    return {
      log: {
        auth: authResult(d.authentication),
        claimed: {
          envelopeDomain: domainOf(returnPath),
          dkimDomains: [
            ...new Set(
              h("dkim-signature").map((v) => domainOf(v.match(/(?:^|;)\s*d\s*=\s*([^;\s]+)/i)?.[1]))
            ),
          ].slice(0, MAX_LIST),
          gmailForwardEnvelope: !!caf,
          headers: Object.fromEntries(
            ROUTING_HEADERS.map((n) => [n, h(n).length] as const).filter(([, n]) => n > 0)
          ),
        },
        forward: auto ? "auto" : byHand ? "by-hand" : "unclear",
      },
      envelopeForwarder: caf ? `${caf[1]}@${caf[2]}` : null,
    };
  } catch {
    return { log: { auth: "unreadable" }, envelopeForwarder: null };
  }
}

const FAILED = new Set(["extraction failed", "bad datetime", "cancellation: unparseable datetime"]);

/** One JSON line per inbound email. Never throws. */
export async function logInboundEvidence(trace: InboundTrace, res: Response | null) {
  try {
    if (!trace.emailId) return; // not a verified email.received event
    const body = res ? await res.clone().json().catch(() => ({})) : {};
    // Short fixed strings set by the route itself, not by the email.
    const reason = String(body.handled ?? body.ignored ?? body.error ?? "").slice(0, 60);
    const outcome = body.created
      ? "created"
      : !res || res.status >= 400 || FAILED.has(reason)
        ? "failed"
        : "skipped";
    const forwarder = trace.evidence?.envelopeForwarder;

    // JSON.stringify escapes newlines, so this is always a single line.
    console.log(
      `[inbound-auth] ${JSON.stringify({
        id: token(trace.emailId, 64) ?? "invalid",
        fromDomain: domainOf(trace.fromAddr),
        member: trace.memberVia === undefined ? "not-checked" : trace.memberVia ? "yes" : "no",
        memberVia: trace.memberVia ?? undefined,
        ...(trace.evidence?.log ?? { auth: "not-fetched" }),
        forwarderIsMember:
          forwarder && trace.memberEmail
            ? forwarder === trace.memberEmail.toLowerCase()
            : undefined,
        outcome,
        reason: reason || undefined,
      })}`
    );
  } catch {
    console.error("[inbound-auth] could not log evidence for an inbound email");
  }
}
