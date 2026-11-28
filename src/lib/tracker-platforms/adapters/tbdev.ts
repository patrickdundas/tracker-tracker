// src/lib/tracker-platforms/adapters/tbdev.ts
//
// Functions: userIdFromCookie, parseTbdevCredentials, parseTbdevBytes, buildRowMap,
//            byteTotal, parseTbdevProfile, fetchHtml, TbdevAdapter
//
// TBDev is the classic PHP tracker codebase (tbdev.org) and has no API, so stats
// are read from the logged-in userdetails.php page. Its login form carries a
// CAPTCHA, so auth is a session cookie copied from a browser. The credential is
// JSON, and the legacy {"cookie", "userId"} shape stays valid: DocsPedia rows
// stored that way before this adapter took the {"cookies", "userAgent"} shape
// the cookie form builds.

import { type HTMLElement as ParsedElement, parse as parseHtml } from "node-html-parser"
import { computeBufferBytes, computeRatio } from "@/lib/data-transforms"
import { parseBytes } from "@/lib/parser"
import { validateCookieHeader } from "@/lib/tracker-credentials/cookie-header"
import type { DebugApiCall, FetchOptions, TrackerAdapter, TrackerStats } from "../contract"
import { parseCredentialJson } from "../helpers/cookie-credentials"
import { SessionExpiredError } from "../helpers/errors"
import { fetchTrackerHtml } from "../helpers/html-fetch"
import { normalizeWhitespace, tryParseCount } from "../helpers/html-parse"

// ---------------------------------------------------------------------------
// Credential handling
// ---------------------------------------------------------------------------

export interface TbdevCredentials {
  cookies: string
  userId: string
  /** The browser UA the session was issued to, when the form captured one. */
  userAgent?: string
}

/**
 * The cookie name is site-specific (DocsPedia sends `doccook_uid`, stock TBDev
 * `uid`), so match on the suffix rather than a fixed name.
 */
function userIdFromCookie(cookies: string): string | null {
  for (const pair of cookies.split(";")) {
    const eq = pair.indexOf("=")
    if (eq === -1) continue
    const name = pair.slice(0, eq).trim()
    const value = pair.slice(eq + 1).trim()
    if (/(^|_)uid$/i.test(name) && /^\d+$/.test(value)) return value
  }
  return null
}

/** @internal Used by tests. */
export function parseTbdevCredentials(apiToken: string): TbdevCredentials {
  // Every field is optional here because the legacy shape names the cookie `cookie`.
  // userId is read unchecked below: legacy rows may store it as a number.
  const raw = parseCredentialJson(apiToken, "TBDev", [] as const, [
    "cookies",
    "cookie",
    "userAgent",
  ] as const)

  const rawCookies = raw.cookies ?? raw.cookie
  if (!rawCookies?.trim()) throw new Error("TBDev credentials: cookies cannot be empty")
  const cookies = validateCookieHeader(rawCookies, {
    extraCookieNames: ["PHPSESSID", "uid", "pass"],
    example: "uid=123; pass=abc123; PHPSESSID=xyz",
  })

  const rawId = (raw as { userId?: unknown }).userId
  const explicitId = typeof rawId === "number" ? String(rawId) : typeof rawId === "string" ? rawId.trim() : ""
  const userId = explicitId || userIdFromCookie(cookies) || ""
  if (!userId) {
    throw new Error(
      'TBDev credentials: could not determine userId. Add it explicitly, e.g. {"cookies": "...", "userId": "12345"}'
    )
  }
  if (!/^\d+$/.test(userId)) {
    throw new Error(`TBDev credentials: userId must be numeric (got "${userId}")`)
  }

  const userAgent = raw.userAgent?.trim()
  return { cookies, userId, ...(userAgent ? { userAgent } : {}) }
}

// ---------------------------------------------------------------------------
// Byte parsing
// ---------------------------------------------------------------------------

const BINARY_UNITS: Record<string, string> = {
  b: "B",
  kb: "KiB",
  mb: "MiB",
  gb: "GiB",
  tb: "TiB",
  kib: "KiB",
  mib: "MiB",
  gib: "GiB",
  tib: "TiB",
}

/**
 * TBDev's mksize() divides by 1024 at every step but labels the result kB/MB/GB/TB,
 * so "1.00 GB" is one GiB. parseBytes would read it as decimal and under-report
 * by about 7% at GB, and it has no lowercase "kB" entry at all.
 * @internal Used by tests.
 */
export function parseTbdevBytes(text: string): bigint {
  const trimmed = normalizeWhitespace(text)
  if (!trimmed) return 0n

  const match = trimmed.match(/^([\d.,]+)\s*([A-Za-z]+)$/)
  if (!match) throw new Error(`Invalid TBDev byte format: "${text}"`)

  const mapped = BINARY_UNITS[match[2].toLowerCase()]
  if (!mapped) throw new Error(`Unknown TBDev unit: "${match[2]}"`)

  return parseBytes(`${match[1].replace(/,/g, "")} ${mapped}`)
}

// ---------------------------------------------------------------------------
// Profile page parser (userdetails.php?id=N)
// ---------------------------------------------------------------------------

/** Rows are `<td class="rowhead">Label</td>` plus a value cell; labels carry &nbsp;. */
function buildRowMap(doc: ParsedElement): Map<string, string> {
  const rows = new Map<string, string>()
  for (const tr of doc.querySelectorAll("tr")) {
    const cells = tr.querySelectorAll("td")
    if (cells.length < 2) continue
    const label = normalizeWhitespace(cells[0].textContent ?? "").toLowerCase()
    if (label && !rows.has(label)) rows.set(label, normalizeWhitespace(cells[1].textContent ?? ""))
  }
  return rows
}

function byteTotal(rows: Map<string, string>, label: string, hostname: string): bigint {
  try {
    return parseTbdevBytes(rows.get(label) ?? "")
  } catch {
    throw new Error(`Unexpected response from ${hostname}: unreadable ${label} byte total`)
  }
}

/** @internal Used by tests. */
export function parseTbdevProfile(html: string, hostname: string): TrackerStats {
  // An unauthenticated request lands on login.php, whose form never renders the details table.
  if (/<title>[^<]*login/i.test(html) || /name=['"]password['"]/i.test(html)) {
    throw new SessionExpiredError("Session expired. TBDev cookies need to be refreshed")
  }

  const doc = parseHtml(html)
  const rows = buildRowMap(doc)

  if (!rows.has("uploaded") && !rows.has("downloaded")) {
    throw new Error(
      `Unexpected response from ${hostname}: Could not find profile stats on the TBDev page. The page may not be authenticated`
    )
  }
  // One side missing is a page-shape change, and a 0n would store a measured zero.
  if (!rows.has("uploaded") || !rows.has("downloaded")) {
    throw new Error(`Unexpected response from ${hostname}: missing uploaded or downloaded row`)
  }
  const uploadedBytes = byteTotal(rows, "uploaded", hostname)
  const downloadedBytes = byteTotal(rows, "downloaded", hostname)

  // The <h1> above the table, else the title ("<site> :: Details for <username>").
  let username = normalizeWhitespace(doc.querySelector("h1")?.textContent ?? "")
  if (!username) {
    const title = normalizeWhitespace(doc.querySelector("title")?.textContent ?? "")
    username = title.match(/details for\s+(.+)$/i)?.[1]?.trim() ?? ""
  }

  // Seeding and leeching only appear in the header status bar.
  const bodyText = normalizeWhitespace(doc.textContent ?? "")
  const seedingCount = tryParseCount(bodyText.match(/Seeding:\s*(\d[\d,]*)/i)?.[1])
  const leechingCount = tryParseCount(bodyText.match(/Leeching:\s*(\d[\d,]*)/i)?.[1])

  // Karma points are TBDev's bonus currency (mybonus.php).
  const seedbonus = tryParseCount(rows.get("karma points"))

  return {
    username,
    group: rows.get("class") || null,
    uploadedBytes,
    downloadedBytes,
    ratio: computeRatio(uploadedBytes, downloadedBytes),
    bufferBytes: computeBufferBytes(uploadedBytes, downloadedBytes),
    seedingCount: seedingCount ?? null,
    leechingCount: leechingCount ?? null,
    seedbonus: seedbonus ?? null,
    // Stock TBDev has no hit-and-run counter, and 0 would claim a clean record.
    hitAndRuns: null,
    requiredRatio: null,
    warned: null,
    freeleechTokens: null,
  }
}

// ---------------------------------------------------------------------------
// Adapter class
// ---------------------------------------------------------------------------

const PROFILE_PATH = "/userdetails.php"

function fetchHtml(
  url: string,
  creds: TbdevCredentials,
  proxyAgent?: FetchOptions["proxyAgent"]
): Promise<string> {
  return fetchTrackerHtml({
    url,
    cookies: creds.cookies,
    userAgent: creds.userAgent,
    proxyAgent,
    label: "TBDev",
    sessionExpiredMessage: "Session expired. TBDev cookies need to be refreshed",
    followRedirects: { loginPattern: /login\.php|takelogin\.php/i },
  })
}

export class TbdevAdapter implements TrackerAdapter {
  // _apiPath is ignored: userdetails.php is intrinsic to the platform.
  async fetchStats(
    baseUrl: string,
    apiToken: string,
    _apiPath: string,
    options?: FetchOptions
  ): Promise<TrackerStats> {
    const creds = parseTbdevCredentials(apiToken)
    const html = await fetchHtml(
      `${baseUrl}${PROFILE_PATH}?id=${encodeURIComponent(creds.userId)}`,
      creds,
      options?.proxyAgent
    )
    return parseTbdevProfile(html, new URL(baseUrl).hostname)
  }

  async fetchRaw(
    baseUrl: string,
    apiToken: string,
    _apiPath: string,
    options?: FetchOptions
  ): Promise<DebugApiCall[]> {
    // Outside any try: bad credentials are a caller error, not a call entry.
    const creds = parseTbdevCredentials(apiToken)
    const endpoint = `${PROFILE_PATH}?id=${encodeURIComponent(creds.userId)}`
    try {
      const html = await fetchHtml(`${baseUrl}${endpoint}`, creds, options?.proxyAgent)
      const stats = parseTbdevProfile(html, new URL(baseUrl).hostname)
      return [{ label: "User Details Page", endpoint, data: stats, error: null }]
    } catch (err) {
      return [
        {
          label: "User Details Page",
          endpoint,
          data: null,
          error: err instanceof Error ? err.message : "Request failed",
        },
      ]
    }
  }
}
