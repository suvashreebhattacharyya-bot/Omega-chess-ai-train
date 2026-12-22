import { chromium } from "playwright";
import { mkdir } from "node:fs/promises";

const SITE = process.env.OMEGA_SITE_URL || "https://omega-chess-ai.higgsfield.app";
const TRAINING_URL = `${SITE.replace(/\/$/, "")}/training`;
const OIDC_REQUEST_URL = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
const OIDC_REQUEST_TOKEN = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
const OIDC_AUDIENCE = "omega-training-worker";
if (!OIDC_REQUEST_URL || !OIDC_REQUEST_TOKEN) throw new Error("GitHub Actions OIDC is unavailable; workflow requires id-token: write.");
let cachedOidcToken = null;
let cachedOidcExpiry = 0;
let activeWorkerToken = null;
let activeWorkerId = null;
let leaseWatchdogBusy = false;

async function workerApiRequest(path, body) {
  const token = await getWorkerToken();
  const siteRoot = SITE.endsWith("/") ? SITE.slice(0, -1) : SITE;
  const response = await fetch(`${siteRoot}/api/omega-cloud${path}`, {
    method: body ? "POST" : "GET",
    headers: { Authorization: "Bearer " + token, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    cache: "no-store",
  });
  const raw = await response.text();
  let data;
  try { data = JSON.parse(raw); } catch { throw new Error(`OMEGA lease API returned invalid JSON (${response.status}).`); }
  if (!response.ok) throw new Error(data.error || `OMEGA lease API failed (${response.status}).`);
  return data;
}

async function maintainWorkerLease() {
  if (!activeWorkerId || leaseWatchdogBusy) return;
  leaseWatchdogBusy = true;
  try {
    const snapshot = await workerApiRequest("?scope=worker");
    const worker = snapshot.worker;
    if (!worker || worker.worker_id !== activeWorkerId) {
      activeWorkerId = null;
      return;
    }
    if (worker.status !== "running") {
      activeWorkerId = null;
      return;
    }
    const lastGame = Number.isSafeInteger(worker.last_game) ? worker.last_game : 0;
    await workerApiRequest("", { action: "worker_heartbeat", worker_id: activeWorkerId, last_game: lastGame });
  } catch (error) {
    console.warn("[OMEGA] Independent Node lease heartbeat failed:", error instanceof Error ? error.message : String(error));
  } finally {
    leaseWatchdogBusy = false;
  }
}

async function releaseWorkerLeaseForRecovery() {
  const workerId = activeWorkerId;
  if (!workerId) return;
  try {
    const snapshot = await workerApiRequest("?scope=worker");
    const worker = snapshot.worker;
    if (worker && worker.worker_id === workerId) {
      const lastGame = Number.isSafeInteger(worker.last_game) ? worker.last_game : 0;
      await workerApiRequest("", {
        action: "worker_release", worker_id: workerId, status: "paused", last_game: lastGame,
        error: "Browser watchdog recovery; resume from the last centrally committed game.",
      });
      console.warn(`[OMEGA] Released worker lease ${workerId} for safe browser recovery at game ${lastGame}.`);
    }
  } catch (error) {
    console.warn("[OMEGA] Could not release the lease before browser recovery; it will expire automatically:", error instanceof Error ? error.message : String(error));
  } finally {
    activeWorkerId = null;
  }
}

async function getWorkerToken() {
  if (cachedOidcToken && cachedOidcExpiry > Date.now() + 60_000) return cachedOidcToken;
  const separator = OIDC_REQUEST_URL.includes("?") ? "&" : "?";
  const response = await fetch(OIDC_REQUEST_URL + separator + "audience=" + encodeURIComponent(OIDC_AUDIENCE), {
    headers: { Authorization: "Bearer " + OIDC_REQUEST_TOKEN, Accept: "application/json" },
    cache: "no-store",
  });
  if (!response.ok) throw new Error("GitHub OIDC token request failed (" + response.status + ").");
  const data = await response.json();
  if (typeof data.value !== "string") throw new Error("GitHub OIDC response did not contain a token.");
  const parts = data.value.split(".");
  if (parts.length !== 3) throw new Error("GitHub OIDC response was not a JWT.");
  let claims;
  try {
    claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    throw new Error("GitHub OIDC token payload could not be decoded.");
  }
  const now = Math.floor(Date.now() / 1000);
  const expectedWorkflow = "suvashreebhattacharyya-bot/Omega-chess-ai-train/.github/workflows/omega-background-training.yml@refs/heads/main";
  const allowedEvents = new Set(["schedule", "workflow_dispatch", "push"]);
  const validIdentity =
    claims.iss === "https://token.actions.githubusercontent.com" &&
    claims.aud === OIDC_AUDIENCE &&
    claims.repository === "suvashreebhattacharyya-bot/Omega-chess-ai-train" &&
    String(claims.repository_id) === "1460783878" &&
    claims.ref === "refs/heads/main" &&
    claims.workflow_ref === expectedWorkflow &&
    allowedEvents.has(claims.event_name) &&
    Number.isFinite(claims.iat) && claims.iat <= now + 60 &&
    Number.isFinite(claims.exp) && claims.exp > now + 30 &&
    (!Number.isFinite(claims.nbf) || claims.nbf <= now + 60);
  if (!validIdentity) {
    throw new Error("GitHub OIDC identity rejected: issuer, audience, repository, branch, workflow, event, or token lifetime did not match the OMEGA training trust policy.");
  }
  cachedOidcToken = data.value;
  cachedOidcExpiry = claims.exp * 1000;
  return cachedOidcToken;
}

async function installWorkerToken() {
  activeWorkerToken = await getWorkerToken();
  console.log("[OMEGA] Refreshed short-lived GitHub OIDC worker credential in the Node controller.");
}
const MAX_SESSION_MS = 270 * 60 * 1000;
const POLL_MS = 60_000;
// One OMEGA training search can retry once at a 10-minute timeout. Allow a
// little more than both attempts before declaring the browser session stalled.
const STALL_TIMEOUT_MS = 25 * 60 * 1000;
const RECOVERY_WAIT_MS = 10_000;
const LEASE_WAIT_MS = 150_000;
const RECOVERY_DIR = "omega-training-recovery";

async function acceptDisclosure(page) {
  const consent = page.locator(".omega-entry-accept");
  const backdrop = page.locator(".omega-entry-backdrop");
  for (let attempt = 1; attempt <= 8; attempt += 1) {
    if (!(await consent.isVisible().catch(() => false))) return;
    console.log(`[OMEGA] Accepting the Play & Learn disclosure (attempt ${attempt}/8).`);
    // The page can render before React hydration finishes. A first click may
    // reach the DOM before its handler is attached, so verify the modal really
    // closed and retry instead of failing the whole scheduled training run.
    await consent.click();
    await page.waitForTimeout(1_500);
    if (!(await backdrop.isVisible().catch(() => false))) return;
  }
  throw new Error("The Play & Learn disclosure stayed open after 8 verified click attempts.");
}

async function waitForArena(page, navigate = false) {
  const response = navigate
    ? await page.goto(TRAINING_URL, { waitUntil: "domcontentloaded", timeout: 120_000 })
    : await page.reload({ waitUntil: "domcontentloaded", timeout: 120_000 });
  if (!response || response.status() >= 400) {
    throw new Error(`OMEGA website returned HTTP ${response?.status() ?? "no response"}`);
  }
  const arena = page.locator(".omega-arena");
  await arena.waitFor({ state: "visible", timeout: 120_000 });
  await acceptDisclosure(page);
  await page.getByText(/Connected to OMEGA Cloud/).first().waitFor({ timeout: 45_000 }).catch(async () => { const cloudStatus = await page.locator("body").innerText().catch(() => ""); throw new Error(`Cloud connection did not become ready. Visible text: ${cloudStatus.slice(0, 1800)}`); });
  await installWorkerToken();
  const adminForm = arena.locator(".omega-admin-login");
  if (await adminForm.isVisible().catch(() => false)) {
    console.log("[OMEGA] Waiting for the backend-verified GitHub worker identity to unlock the private console.");
    await adminForm.waitFor({ state: "hidden", timeout: 45_000 }).catch(() => {});
    if (await adminForm.isVisible().catch(() => false)) {
      const message = (await adminForm.locator('[role="status"]').innerText().catch(() => "")).trim();
      throw new Error(`Private training console did not accept the verified worker identity. ${message || "The administrator sign-in form remained visible after 45 seconds."}`);
    }
  }
  await arena.getByRole("button", { name: "Start / Resume" }).waitFor({ state: "visible", timeout: 45_000 });
  return {
    arena,
    start: arena.getByRole("button", { name: "Start / Resume" }),
    pause: arena.getByRole("button", { name: "Pause after game" }),
    progress: arena.locator(".omega-arena-progress"),
    status: arena.locator(".omega-arena-status").first(),
    stats: arena.locator(".omega-arena-stats"),
  };
}

async function captureRecoveryScreenshot(page, recoveryNumber) {
  try {
    await mkdir(RECOVERY_DIR, { recursive: true });
    const path = `${RECOVERY_DIR}/recovery-${String(recoveryNumber).padStart(2, "0")}.png`;
    await page.screenshot({ path, fullPage: true, timeout: 30_000 });
    console.log("[OMEGA] Recovery screenshot saved:", path);
  } catch (error) {
    console.warn("[OMEGA] Could not save recovery screenshot:", error instanceof Error ? error.message : String(error));
  }
}

async function waitForLeaseAndResume(ui, page, deadline) {
  const waitUntil = Math.min(deadline - 60_000, Date.now() + LEASE_WAIT_MS);
  while (Date.now() < waitUntil) {
    const status = await ui.status.innerText().catch(() => "status unavailable");
    const progress = await ui.progress.innerText().catch(() => "");
    if (progress.includes("10,000/10,000") || status.includes("Training complete")) return true;
    if (await ui.pause.isVisible().catch(() => false)) return true;
    if (await ui.start.isEnabled().catch(() => false)) {
      console.warn("[OMEGA] Shared lease is available; starting from the centrally saved match count.");
      await ui.start.click();
      try {
        await ui.pause.waitFor({ state: "visible", timeout: 120_000 });
        return true;
      } catch (error) {
        console.warn("[OMEGA] Resume is still waiting for the UI/lease:", error instanceof Error ? error.message : String(error));
      }
    }
    await page.waitForTimeout(RECOVERY_WAIT_MS);
  }
  console.warn("[OMEGA] Shared lease is still unavailable after the recovery wait; the watchdog will keep monitoring and retry.");
  return false;
}

async function main() {
  const browser = await chromium.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });

  let leaseWatchdog = null;
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.setDefaultTimeout(30_000);
    // Keep the short-lived OIDC credential in Node, not page JavaScript or DOM.
    await installWorkerToken();
    await page.route("**/api/omega-cloud**", async (route) => {
      const request = route.request();
      if (request.method() === "POST") {
        try {
          const body = JSON.parse(request.postData() || "{}");
          if (body.action === "worker_claim" && typeof body.worker_id === "string") activeWorkerId = body.worker_id;
        } catch {
          // Non-JSON API requests are passed through; the server validates them.
        }
      }
      if (!activeWorkerToken) {
        await route.continue();
        return;
      }
      await route.continue({
        headers: {
          ...request.headers(),
          authorization: `Bearer ${activeWorkerToken}`,
        },
      });
    });
    // Keep the 90-second cloud lease alive from Node, independently of the
    // browser event loop. A frozen page must not silently orphan its worker.
    leaseWatchdog = setInterval(() => void maintainWorkerLease(), 20_000);
    page.on("pageerror", (error) => console.error("[OMEGA page error]", error.stack || error.message));
    page.on("crash", () => console.error("[OMEGA page crash] Chromium page crashed."));
    page.on("console", (message) => {
      if (message.type() === "error" || message.type() === "warning") {
        console[message.type() === "error" ? "error" : "warn"]("[OMEGA browser]", message.text().slice(0, 1000));
      }
    });
    page.on("requestfailed", (request) => {
      console.warn("[OMEGA request failed]", request.method(), request.url().split("?")[0], request.failure()?.errorText || "unknown");
    });

    console.log("[OMEGA] Opening the deployed training arena:", SITE);
    let ui = await waitForArena(page, true);
    const deadline = Date.now() + MAX_SESSION_MS;
    let recoveries = 0;
    let lastSignal = "";
    let lastActivityAt = Date.now();
    let started = false;
    let lastOidcRefreshAt = Date.now();

    while (Date.now() < deadline - 60_000) {
      if (Date.now() - lastOidcRefreshAt >= 180_000) {
        await installWorkerToken();
        lastOidcRefreshAt = Date.now();
      }
      const status = await ui.status.innerText().catch(() => "status unavailable");
      const progress = await ui.progress.innerText().catch(() => "");
      const stats = await ui.stats.innerText().catch(() => "stats unavailable");
      const signal = `${progress}
${status}`;
      if (signal !== lastSignal) {
        lastSignal = signal;
        lastActivityAt = Date.now();
      }

      console.log(`[OMEGA] ${new Date().toISOString()} | ${stats.replaceAll("\n", " | ")} | ${status}`);

      if (progress.includes("10,000/10,000") || status.includes("Training complete")) {
        console.log("[OMEGA] The shared training target has been reached.");
        return;
      }

      const pauseVisible = await ui.pause.isVisible().catch(() => false);
      const startVisible = await ui.start.isVisible().catch(() => false);
      const startEnabled = startVisible && await ui.start.isEnabled().catch(() => false);

      if (pauseVisible && Date.now() - lastActivityAt >= STALL_TIMEOUT_MS) {
        recoveries += 1;
        console.error(`[OMEGA] No training progress/status change for ${Math.round(STALL_TIMEOUT_MS / 60_000)} minutes. Recycling the browser worker; central saved matches will be resumed. Recovery ${recoveries}.`);
        await captureRecoveryScreenshot(page, recoveries);
        // The Node watchdog owns the lease independently, so explicitly release
        // it before reloading; the next page can claim the same central run.
        await releaseWorkerLeaseForRecovery();
        try {
          ui = await waitForArena(page, false);
          const resumed = await waitForLeaseAndResume(ui, page, deadline);
          if (resumed) started = true;
        } catch (error) {
          console.error("[OMEGA] Page reload did not restore the arena:", error instanceof Error ? error.stack || error.message : String(error));
          await page.waitForTimeout(RECOVERY_WAIT_MS);
          continue;
        }
        lastSignal = "";
        lastActivityAt = Date.now();
        continue;
      }

      if (pauseVisible) {
        started = true;
        await page.waitForTimeout(POLL_MS);
        continue;
      }

      if (startEnabled) {
        recoveries += 1;
        console.warn(`[OMEGA] Arena is stopped. Attempting resume ${recoveries}; shared progress is preserved.`);
        await ui.start.click();
        try {
          await ui.pause.waitFor({ state: "visible", timeout: 120_000 });
          started = true;
          lastSignal = "";
          lastActivityAt = Date.now();
          console.log("[OMEGA] Training resumed; completed games remain saved centrally.");
        } catch (error) {
          const latestStatus = await ui.status.innerText().catch(() => "status unavailable");
          console.warn("[OMEGA] Resume did not become active yet:", latestStatus, error instanceof Error ? error.message : String(error));
          await page.waitForTimeout(RECOVERY_WAIT_MS);
        }
        continue;
      }

      // The lease may still be expiring or the UI may still be loading the
      // central worker record. Do not fail the whole scheduled run for this.
      if (Date.now() - lastActivityAt >= STALL_TIMEOUT_MS) {
        recoveries += 1;
        console.warn(`[OMEGA] Arena controls have not recovered for ${Math.round(STALL_TIMEOUT_MS / 60_000)} minutes. Reloading to refresh cloud/lease state. Recovery ${recoveries}.`);
        await captureRecoveryScreenshot(page, recoveries);
        await releaseWorkerLeaseForRecovery();
        try {
          ui = await waitForArena(page, false);
          const resumed = await waitForLeaseAndResume(ui, page, deadline);
          if (resumed) started = true;
          lastSignal = "";
          lastActivityAt = Date.now();
        } catch (error) {
          console.error("[OMEGA] Recovery reload failed:", error instanceof Error ? error.stack || error.message : String(error));
        }
      }
      await page.waitForTimeout(RECOVERY_WAIT_MS);
    }

    // Keep a 30-minute margin before the GitHub job timeout. Request a safe
    // pause, but never mark the run failed if the final game needs longer:
    // closing the browser stops heartbeats and the 90-second lease expires.
    if (await ui.pause.isVisible().catch(() => false)) {
      console.log("[OMEGA] Session window ending; requesting pause after the current game.");
      await ui.pause.click().catch((error) => console.warn("[OMEGA] Pause request failed:", error instanceof Error ? error.message : String(error)));
      try {
        await ui.start.waitFor({ state: "visible", timeout: 15 * 60_000 });
        console.log("[OMEGA] Training paused cleanly at the end of this hosted session.");
      } catch {
        console.warn("[OMEGA] Safe pause did not finish within the cleanup window. The browser will close; the central lease will expire and the next scheduled run will resume from the last saved game.");
      }
    }
    console.log(`[OMEGA] Session finished. Training was ${started ? "started/resumed" : "not started"}; ${recoveries} recovery action(s) were attempted. The next scheduled run resumes from the central match counter.`);
  } finally {
    if (leaseWatchdog) clearInterval(leaseWatchdog);
    await browser.close();
  }
}

main().catch((error) => {
  console.error("[OMEGA] Background training controller failed:", error.stack || error);
  process.exitCode = 1;
});
