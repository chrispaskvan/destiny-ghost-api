# Twilio Webhook Protections

## Status

Accepted.

## Context

Twilio's inbound, delivery-callback, and fallback webhooks are public endpoints with a different caller, traffic shape, and failure cost than the browser API. A burst of delivery callbacks shouldn't spend a guardian's browser quota, and a flood of forged requests shouldn't make the server parse bodies and compute HMACs before rejecting them. Carrier compliance adds a constraint the API doesn't have: STOP, HELP, and START have to be answered whatever state the database is in.

These protections used to be described in the README. They outgrew it, so they're recorded here.

## Decision

**Rate limits.** Twilio inbound, delivery-callback, and fallback traffic have independent ingress budgets of 1,000 requests/second per IP. Verified inbound senders have a separate 20 commands/minute budget; excess commands receive HTTP 200 with empty TwiML, without executing the command or sending an SMS reply. STOP/HELP/START and their aliases bypass the command quota, but not ingress protection. Disconnected Redis limiters fail open without queueing commands.

**Signatures before parsing.** Missing, empty, or non-string signature headers are rejected before body parsing; non-empty strings are verified by Twilio's SDK on inbound, callback, and fallback routes without an application-level format regex. Failed signatures and unsafe parameter shapes share a separate 10-failures/second IP budget; subsequent requests from an exhausted IP are rejected before parsing and HMAC work. These authentication rejections return HTTP 403 without rate-limit counters, including when that budget is exhausted. Already-in-flight requests can still finish verification. Webhook JSON/form parsers cap bodies at 32 KiB, instead of the API's 1 MiB.

**Status codes.** Ingress overload still returns HTTP 429. Callbacks are acknowledged only after processing, never silently discarded to avoid retries. Unmatched Twilio paths receive an ingress-limited 404 only after passing preflight (a non-empty signature header and an unexhausted failure budget); otherwise preflight returns 403. Neither path consumes the browser/API quota. Only supported webhook routes perform SDK signature verification.

**Ordering.** Request tracing and access logging run before preflight, body parsing, and session loading, so early rejections receive correlation headers and structured logs. Request-received logs at this stage do not have parsed body or session identity fields.

**No browser sessions.** Webhooks skip browser-session loading and its availability guard, including requests carrying old session cookies. Consent and onboarding do not require Bungie credentials; Xur requests validate credentials at the point of use.

**Reply first, persist durably.** STOP/START replies do not wait for user lookup or persistence; HELP does not look up a user at all. Before the reply goes out, the sender's intent is written to a short-lived Redis consent marker (one bounded write that can't throw), so any notification that checks consent afterwards sees a STOP even before the database does. The durable write is then handed to a `consent` BullMQ queue, processed one at a time so a STOP followed by a START settles on the later message. If the queue can't take the job, the change is written inline instead. Each write carries the message's arrival time, and a write older than the stored one is skipped, so the last message wins rather than the last writer.

## Consequences

The limits above are initial values. They should be tuned against observed webhook bursts and retries, and retry behavior depends on Twilio's configured webhook policy.

These are application safeguards, not a replacement for edge-level traffic controls. Twilio does not publish a fixed webhook IP range, so source IPs are not treated as authentication.

Bypassing sessions doesn't guarantee full SMS functionality during a Redis outage: user-service cache reads and writes, the consent marker, and the consent queue all depend on Redis. A consent change that can't be queued still reaches the database through the inline write, but one that fails both the queue and the inline write's retries is logged, not recovered.

## References

* [#731: give the webhooks their own rate-limit budgets](https://github.com/chrispaskvan/destiny-ghost-api/pull/731)
* [#736: queue consent changes so a restart cannot lose them](https://github.com/chrispaskvan/destiny-ghost-api/pull/736)
* [#740: honour a STOP that has been acknowledged but not yet written](https://github.com/chrispaskvan/destiny-ghost-api/pull/740)
