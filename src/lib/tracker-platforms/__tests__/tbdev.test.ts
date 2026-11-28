// src/lib/tracker-platforms/__tests__/tbdev.test.ts

import { beforeEach, describe, expect, it, vi } from "vitest"
import { sanitizeNetworkError } from "@/lib/error-utils"
import {
  parseTbdevBytes,
  parseTbdevCredentials,
  parseTbdevProfile,
  TbdevAdapter,
} from "../adapters/tbdev"
import { SessionExpiredError } from "../helpers/errors"

const HOST = "www.docspedia.world"
const BASE_URL = `https://${HOST}`

// The shape stored for DocsPedia before the cookie form existed. Must keep working.
const LEGACY_TOKEN = JSON.stringify({
  cookie: "doccook_uid=25971; doccook_pass=abc; PHPSESSID=xyz",
  userId: "25971",
})

const FORM_TOKEN = JSON.stringify({
  cookies: "doccook_uid=25971; doccook_pass=abc; PHPSESSID=xyz",
  userAgent: "Mozilla/5.0 TestUA",
})

function okPage(html: string): Response {
  return new Response(html, { status: 200 })
}

// Trimmed from a real DocsPedia.world /userdetails.php response (TBDev), 2026-08-08.
// Secrets scrubbed; the Passkey row is empty on the real page too.
const PROFILE_HTML = `<!DOCTYPE html><html><head>
<meta name='generator' content='TBDev.net' />
<title>DocsPedia.world :: Details for evergreen99</title>
</head><body>
<div class='statusbar'>
  <div>Welcome back <a href='/userdetails.php?id=25971'><span>evergreen99</span></a> [User]</div>
  <div><a href='/mybonus.php'> 200.0</a>
       <a href='/invite.php'> Invites 1</a></div>
  <div>
    <span><font color='#2471ff'>Ratio</font>&nbsp;1.25</span>
    <span> Seeding: 12</span>
    <span>Leeching: 3</span>
  </div>
</div>
<table class='main'><tr><td class='embedded'><h1 style='margin:0px'>evergreen99</h1></td></tr></table>
<table width='100%' border='1'>
  <tr><td class='rowhead' width='1%'>Join&nbsp;date</td><td align='left'>Jul 28 2026, 02:40 AM</td></tr>
  <tr><td class='rowhead'>Last&nbsp;seen</td><td align='left'>&lt; 1 minute ago</td></tr>
  <tr><td class='rowhead'>Passkey</td><td align='left'></td></tr>
  <tr><td class='rowhead'>Uploaded</td><td align='left'>12.50 GB</td></tr>
  <tr><td class='rowhead'>Downloaded</td><td align='left'>10.00 GB</td></tr>
  <tr><td class='rowhead'>Buffer</td><td align='left'>2.50 GB</td></tr>
  <tr><td class='rowhead'>Class</td><td align='left'>Power User</td></tr>
  <tr><td class='rowhead'>Karma points</td><td align='left'>200</td></tr>
</table></body></html>`

// The account as it actually stood on 2026-08-08: brand new, everything zero.
const FRESH_HTML = PROFILE_HTML.replace("12.50 GB", "0.00 kB")
  .replace("10.00 GB", "0.00 kB")
  .replace("2.50 GB", "0.00 kB")
  .replace("&nbsp;1.25", "&nbsp;0.00")
  .replace("Seeding: 12", "Seeding: 0")
  .replace("Leeching: 3", "Leeching: 0")
  .replace("Power User", "User")

describe("parseTbdevBytes", () => {
  it("treats TBDev's decimal labels as binary units", () => {
    // TBDev's mksize() divides by 1024 but writes "GB", so 1.00 GB is one GiB.
    expect(parseTbdevBytes("1.00 GB")).toBe(1073741824n)
    expect(parseTbdevBytes("1.00 MB")).toBe(1048576n)
    expect(parseTbdevBytes("1.00 TB")).toBe(1099511627776n)
  })

  it("accepts the lowercase kB that parseBytes rejects outright", () => {
    expect(parseTbdevBytes("1.00 kB")).toBe(1024n)
    expect(parseTbdevBytes("0.00 kB")).toBe(0n)
  })

  it("handles nbsp separators, thousands commas and plain bytes", () => {
    expect(parseTbdevBytes("512 B")).toBe(512n)
    expect(parseTbdevBytes("1,024.00 kB")).toBe(1048576n)
  })

  it("returns zero for empty input and throws on garbage", () => {
    expect(parseTbdevBytes("")).toBe(0n)
    expect(() => parseTbdevBytes("lots")).toThrow(/Invalid TBDev byte format/)
    expect(() => parseTbdevBytes("5 parsecs")).toThrow(/Unknown TBDev unit/)
  })
})

describe("parseTbdevCredentials", () => {
  it("reads the legacy {cookie, userId} blob unchanged", () => {
    const creds = parseTbdevCredentials(LEGACY_TOKEN)
    expect(creds.userId).toBe("25971")
    expect(creds.cookies).toBe("doccook_uid=25971; doccook_pass=abc; PHPSESSID=xyz")
    expect(creds.userAgent).toBeUndefined()
  })

  it("reads the {cookies, userAgent} blob the cookie form builds", () => {
    const creds = parseTbdevCredentials(FORM_TOKEN)
    expect(creds.userId).toBe("25971")
    expect(creds.userAgent).toBe("Mozilla/5.0 TestUA")
  })

  it("accepts a numeric userId from a legacy blob", () => {
    const creds = parseTbdevCredentials(
      JSON.stringify({ cookie: "doccook_pass=abc; PHPSESSID=xyz", userId: 12345 })
    )
    expect(creds.userId).toBe("12345")
    expect(
      parseTbdevCredentials(JSON.stringify({ cookie: "pass=abc", userId: "777" })).userId
    ).toBe("777")
  })

  it("derives the user id from a site-prefixed uid cookie", () => {
    const creds = parseTbdevCredentials(
      JSON.stringify({ cookie: "doccook_uid=25971; doccook_pass=abc; PHPSESSID=xyz" })
    )
    expect(creds.userId).toBe("25971")
    expect(creds.cookies).toContain("PHPSESSID=xyz")
  })

  it("also handles a bare uid cookie from stock TBDev", () => {
    expect(parseTbdevCredentials(JSON.stringify({ cookie: "uid=42; pass=abc" })).userId).toBe("42")
  })

  it("prefers an explicit userId over the cookie", () => {
    const creds = parseTbdevCredentials(
      JSON.stringify({ cookie: "doccook_uid=25971; pass=abc", userId: "999" })
    )
    expect(creds.userId).toBe("999")
  })

  it("does not mistake other cookies for the uid", () => {
    // `doccook_hash` ends in neither `uid` nor `_uid`; a loose match would grab it.
    expect(() =>
      parseTbdevCredentials(JSON.stringify({ cookie: "doccook_hash=deadbeef; PHPSESSID=xyz" }))
    ).toThrow(/could not determine userId/)
  })

  it("rejects empty, malformed and non-numeric input", () => {
    expect(() => parseTbdevCredentials("not json")).toThrow(/must be a JSON object/)
    expect(() => parseTbdevCredentials(JSON.stringify({ cookie: "  " }))).toThrow(
      /cookies cannot be empty/
    )
    expect(() => parseTbdevCredentials(JSON.stringify({}))).toThrow(/cookies cannot be empty/)
    expect(() =>
      parseTbdevCredentials(JSON.stringify({ cookie: "uid=1", userId: "abc" }))
    ).toThrow(/must be numeric/)
  })

  it("refuses a cookie header carrying a control character", () => {
    expect(() =>
      parseTbdevCredentials(JSON.stringify({ cookie: "uid=1; pass=a\nb", userId: "1" }))
    ).toThrow(/control character/)
  })
})

describe("parseTbdevProfile", () => {
  it("reads the full profile", () => {
    const stats = parseTbdevProfile(PROFILE_HTML, HOST)
    expect(stats.username).toBe("evergreen99")
    expect(stats.group).toBe("Power User")
    expect(stats.uploadedBytes).toBe(13421772800n) // 12.50 GiB
    expect(stats.downloadedBytes).toBe(10737418240n) // 10.00 GiB
    expect(stats.bufferBytes).toBe(2684354560n)
    expect(stats.ratio).toBeCloseTo(1.25)
    expect(stats.seedingCount).toBe(12)
    expect(stats.leechingCount).toBe(3)
    expect(stats.seedbonus).toBe(200)
  })

  it("reports hitAndRuns as unknown, not zero", () => {
    // Stock TBDev has no HnR accounting; 0 would falsely assert a clean record.
    expect(parseTbdevProfile(PROFILE_HTML, HOST).hitAndRuns).toBeNull()
  })

  it("parses the real day-one account without throwing on 0.00 kB", () => {
    const stats = parseTbdevProfile(FRESH_HTML, HOST)
    expect(stats.uploadedBytes).toBe(0n)
    expect(stats.downloadedBytes).toBe(0n)
    expect(stats.ratio).toBe(0)
    expect(stats.seedingCount).toBe(0)
    expect(stats.group).toBe("User")
    expect(stats.seedbonus).toBe(200)
  })

  it("falls back to the page title when the h1 is missing", () => {
    const noH1 = PROFILE_HTML.replace(
      "<h1 style='margin:0px'>evergreen99</h1>",
      "<span>evergreen99</span>"
    )
    expect(parseTbdevProfile(noH1, HOST).username).toBe("evergreen99")
  })

  it("reports seeding and leeching as unknown when the status bar is absent", () => {
    const noHeader = PROFILE_HTML.replace(/<div class='statusbar'>[\s\S]*?<\/div>\n<table/, "<table")
    const stats = parseTbdevProfile(noHeader, HOST)
    expect(stats.seedingCount).toBeNull()
    expect(stats.leechingCount).toBeNull()
  })

  it("computes ratio from bytes when the header status bar is absent", () => {
    const noHeader = PROFILE_HTML.replace(/<div class='statusbar'>[\s\S]*?<\/div>\n<table/, "<table")
    const stats = parseTbdevProfile(noHeader, HOST)
    expect(stats.ratio).toBeCloseTo(1.25)
  })

  it("reports an infinite ratio for uploads with zero downloads", () => {
    const html = PROFILE_HTML.replace("10.00 GB", "0.00 kB")
    expect(parseTbdevProfile(html, HOST).ratio).toBe(Number.POSITIVE_INFINITY)
  })

  it("throws rather than storing zero when one byte total is missing", () => {
    const html = PROFILE_HTML.replace(/<tr><td class='rowhead'>Downloaded<\/td>.*<\/tr>\n/, "")
    expect(() => parseTbdevProfile(html, HOST)).toThrow(/missing uploaded or downloaded/)
  })

  it("rejects an unauthenticated page instead of reporting zeroes", () => {
    const login = `<html><head><title>DocsPedia.world :: Login</title></head>
      <body><form><input name='password' type='password'/></form></body></html>`
    expect(() => parseTbdevProfile(login, HOST)).toThrow(SessionExpiredError)
  })

  it("throws when the details table is missing entirely", () => {
    expect(() => parseTbdevProfile("<html><body><p>nothing here</p></body></html>", HOST)).toThrow(
      /Could not find profile stats/
    )
  })
})

describe("TbdevAdapter", () => {
  const adapter = new TbdevAdapter()

  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it("requests userdetails.php for the stored user id with the stored cookie", async () => {
    const fetchSpy = vi.spyOn(global, "fetch").mockResolvedValueOnce(okPage(PROFILE_HTML))

    const stats = await adapter.fetchStats(BASE_URL, LEGACY_TOKEN, "/userdetails.php")

    expect(fetchSpy.mock.calls[0][0]).toBe(`${BASE_URL}/userdetails.php?id=25971`)
    const headers = fetchSpy.mock.calls[0][1]?.headers as Record<string, string>
    expect(headers.Cookie).toBe("doccook_uid=25971; doccook_pass=abc; PHPSESSID=xyz")
    expect(stats.username).toBe("evergreen99")
  })

  it("sends the captured User-Agent when the blob has one", async () => {
    const fetchSpy = vi.spyOn(global, "fetch").mockResolvedValueOnce(okPage(PROFILE_HTML))
    await adapter.fetchStats(BASE_URL, FORM_TOKEN, "")
    const headers = fetchSpy.mock.calls[0][1]?.headers as Record<string, string>
    expect(headers["User-Agent"]).toBe("Mozilla/5.0 TestUA")
  })

  it("reads a redirect to login.php as an expired session", async () => {
    vi.spyOn(global, "fetch").mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: "login.php?returnto=%2F" } })
    )
    const error = await adapter.fetchStats(BASE_URL, LEGACY_TOKEN, "").catch((e: Error) => e)
    expect(error).toBeInstanceOf(SessionExpiredError)
    expect(sanitizeNetworkError((error as Error).message, "Poll failed")).toBe("Session expired")
  })

  it("never reaches the credential in a thrown message", async () => {
    vi.spyOn(global, "fetch").mockRejectedValueOnce(new Error("boom doccook_pass=abc"))
    const error = await adapter.fetchStats(BASE_URL, LEGACY_TOKEN, "").catch((e: Error) => e)
    expect((error as Error).message).not.toContain("doccook_pass")
  })
})

describe("TbdevAdapter.fetchRaw", () => {
  const adapter = new TbdevAdapter()

  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it("returns the parsed profile as one call", async () => {
    vi.spyOn(global, "fetch").mockResolvedValueOnce(okPage(PROFILE_HTML))
    const calls = await adapter.fetchRaw(BASE_URL, LEGACY_TOKEN, "")
    expect(calls).toHaveLength(1)
    expect(calls[0].endpoint).toBe("/userdetails.php?id=25971")
    expect(calls[0].error).toBeNull()
  })

  it("records a fetch failure as an error entry", async () => {
    vi.spyOn(global, "fetch").mockRejectedValueOnce(new Error("down"))
    const calls = await adapter.fetchRaw(BASE_URL, LEGACY_TOKEN, "")
    expect(calls[0].data).toBeNull()
    expect(calls[0].error).toBeTruthy()
  })

  it("throws on a malformed credential blob rather than recording a call", async () => {
    await expect(adapter.fetchRaw(BASE_URL, "not-json", "")).rejects.toThrow(/must be a JSON object/)
  })
})
