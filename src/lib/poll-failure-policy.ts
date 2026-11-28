// src/lib/poll-failure-policy.ts
//
// Functions: isCredentialPollFailure, isRateLimitFailure, pollRetryDelayMs, isWithinRetryBackoff
//
// Decides which failed polls may pause a tracker and how soon the rest are retried.
// Only a failure a human must fix (a bad or expired credential) pauses. Anything else
// keeps counting for the UI but retries under exponential backoff, so a short outage
// can never leave a tracker paused until someone clicks Resume.

import { TRACKER_CREDENTIALS_UNREADABLE_ERROR } from "@/lib/error-utils"
import {
  NON_CREDENTIAL_PAUSE_THRESHOLD,
  POLL_BATCH_TOLERANCE_MS,
  POLL_FAILURE_THRESHOLD,
  POLL_RETRY_BASE_MS,
  POLL_RETRY_MAX_MS,
} from "@/lib/limits"

// Matched against sanitizeNetworkError output, so these are its fixed phrases.
const CREDENTIAL_FAILURES: readonly RegExp[] = [
  /^Authentication failed$/,
  /^Session expired$/,
  /^Invalid credentials/,
  /^TorrentLeech requires 2FA/,
  /^Account is disabled on the tracker/,
  /^Tracker refused the password as breached/,
  /^Two-factor login is on/,
  /^Stored cookie /,
  // A revoked key often 302s to the login page. Resending it risks a ban.
  /^Tracker redirected the request$/,
]

export function isCredentialPollFailure(message: string | null | undefined): boolean {
  if (!message) return false
  return message === TRACKER_CREDENTIALS_UNREADABLE_ERROR || CREDENTIAL_FAILURES.some((r) => r.test(message))
}

/** Failures in a row that pause a tracker. Only credential failures use the short threshold. */
export function pauseThresholdFor(message: string | null | undefined): number {
  return isCredentialPollFailure(message) ? POLL_FAILURE_THRESHOLD : NON_CREDENTIAL_PAUSE_THRESHOLD
}

// Retrying at the normal cadence is what provokes a ban, so these skip the ramp.
export function isRateLimitFailure(message: string | null | undefined): boolean {
  if (!message) return false
  return /IP temporarily banned|rate.?limit|API returned 429/i.test(message)
}

/** 1 failure -> 5m, 2 -> 10m, 3 -> 20m, 4 -> 40m, 5 or more -> 60m. */
export function pollRetryDelayMs(consecutiveFailures: number, lastError?: string | null): number {
  if (consecutiveFailures <= 0) return 0
  if (isRateLimitFailure(lastError)) return POLL_RETRY_MAX_MS
  const steps = Math.min(consecutiveFailures - 1, 20)
  return Math.min(POLL_RETRY_BASE_MS * 2 ** steps, POLL_RETRY_MAX_MS)
}

export function isWithinRetryBackoff(
  tracker: {
    consecutiveFailures: number
    lastError?: string | null
    lastErrorAt?: Date | string | null
  },
  now: number
): boolean {
  if (tracker.consecutiveFailures <= 0 || !tracker.lastErrorAt) return false
  const lastErrorAt = new Date(tracker.lastErrorAt).getTime()
  if (!Number.isFinite(lastErrorAt)) return false
  // Same tolerance as the interval check, or every step lands one tick late.
  const delay = pollRetryDelayMs(tracker.consecutiveFailures, tracker.lastError)
  return now - lastErrorAt < delay - POLL_BATCH_TOLERANCE_MS
}
