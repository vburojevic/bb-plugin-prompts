// Mobile functional test for the Prompts plugin, driven against a real bb.
//
//   BB_DEMO_PROJECT=proj_… BB_DEMO_THREAD=thr_… npm run mobile-test
//
// Emulates real touch devices (Playwright sets pointer:coarse and hover:none,
// which is what the plugin's compact/coarse branches key off) and exercises the
// surfaces that behave differently there: the popover becomes a vaul drawer at
// <=767px, row actions are always visible on a coarse pointer, and the fill-in
// dialog has to survive the on-screen keyboard.
//
// Two notes for anyone reading a failure:
//   - T3 measures the pill against bb's OWN composer buttons, not a fixed 44pt.
//     bb scopes touch sizing to narrow viewports, so a flat minimum would fail
//     the host itself on a tablet.
//   - T7 queues a real prompt per device. The run deletes every
//     "regression check mobile-*" prompt it left on the demo thread before it
//     exits, pass or fail.
//
// Point it at the same throwaway bb as `npm run screenshots` (its own data
// folder and ports, for example
// `npx bb-app --data-dir /tmp/demo-bb --server-port 47286 --host-daemon-port 47287`),
// never the bb you work in.
import { chromium, devices } from "playwright";

// Same default as capture-screenshots.mjs, so one demo bb serves both.
const APP = process.env.BB_APP_URL ?? "http://127.0.0.1:47286";
const PROJECT = process.env.BB_DEMO_PROJECT;
const THREAD = process.env.BB_DEMO_THREAD;

if (!PROJECT || !THREAD) {
  console.error(
    "Set BB_DEMO_PROJECT and BB_DEMO_THREAD to a seeded demo thread, e.g.\n" +
      "  BB_DEMO_PROJECT=proj_… BB_DEMO_THREAD=thr_… npm run mobile-test",
  );
  process.exit(1);
}

const URL = `${APP}/projects/${PROJECT}/threads/${THREAD}`;
/** The prompts T7 writes (`regression check ${stamp}`), recognisable by their text. */
const REGRESSION_PREFIX = "regression check mobile-";

const TARGETS = [
  { name: "iPhone 15", device: devices["iPhone 15"], expectCompact: true },
  { name: "Pixel 7", device: devices["Pixel 7"], expectCompact: true },
  { name: "iPad Mini", device: devices["iPad Mini"], expectCompact: false },
];

const results = [];
const rec = (dev, id, ok, detail) => {
  results.push({ dev, id, ok, detail });
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${id}${detail ? " — " + detail : ""}`);
};

const QUEUE_PILL = 'button[aria-label^="Prompts —"]';
const SNIP_PILL = 'button[aria-label^="Snippets"]';

async function expandComposer(page) {
  const editor = page.locator('[role="textbox"][contenteditable="true"]').last();
  await editor.waitFor({ timeout: 30000 });
  await editor.tap();
  await page.waitForTimeout(1200);
  return editor;
}

/** vaul drawer vs radix popover — the whole point of the compact branch. */
async function overlayKind(page) {
  return page.evaluate(() => {
    const drawer = document.querySelector("[data-vaul-drawer], [vaul-drawer]");
    const popper = document.querySelector("[data-radix-popper-content-wrapper]");
    if (drawer) return "drawer";
    if (popper) return "popover";
    const dlg = document.querySelector('[role="dialog"]');
    return dlg ? "dialog?" : "none";
  });
}

async function run(target) {
  console.log(`\n=== ${target.name} ===`);
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ ...target.device });
  const page = await ctx.newPage();
  const errors = [];
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text().slice(0, 140)); });
  page.on("pageerror", (e) => errors.push("pageerror: " + String(e).slice(0, 140)));

  try {
    await page.goto(URL, { waitUntil: "networkidle", timeout: 90000 });
    await page.waitForTimeout(5000);

    // T1 — emulation really is mobile
    const env = await page.evaluate(() => ({
      vw: innerWidth, vh: innerHeight,
      coarse: matchMedia("(pointer: coarse)").matches,
      compact: matchMedia("(max-width: 767px)").matches,
      hover: matchMedia("(hover: hover)").matches,
    }));
    rec(target.name, "T1 media-queries", env.coarse === true && env.compact === target.expectCompact,
      `${env.vw}x${env.vh} coarse=${env.coarse} compact=${env.compact} hover=${env.hover}`);

    // T2 — plugin pills reachable
    await expandComposer(page);
    const pillCount = await page.locator(QUEUE_PILL).count();
    const snipCount = await page.locator(SNIP_PILL).count();
    rec(target.name, "T2 composer-pills", pillCount > 0 && snipCount > 0,
      `queue=${pillCount} snippets=${snipCount}`);
    if (pillCount === 0) throw new Error("no queue pill; cannot continue");

    // T3 — touch target, measured against the host rather than a fixed number.
    // bb scopes its own touch sizing to narrow viewports: on a tablet its own
    // composer buttons stay 32px, so an absolute 44pt rule would fail bb itself.
    // The standard that actually means something is that this plugin's pill is
    // never the smallest control in the row it lives in.
    const targets = await page.evaluate(() => {
      const pill = document.querySelector('button[aria-label^="Prompts —"]');
      const ed = document.querySelector('[role="textbox"][contenteditable="true"]');
      let root = pill;
      for (let i = 0; i < 8 && root; i++) { root = root.parentElement; if (root && ed && root.contains(ed)) break; }
      const all = root ? [...root.querySelectorAll("button")] : [];
      const h = (b) => Math.round(b.getBoundingClientRect().height);
      const native = all.filter((b) => !/Prompts —|Snippets|Enhance prompt/.test(b.getAttribute("aria-label") || ""));
      return {
        pill: h(pill),
        snip: h(document.querySelector('button[aria-label^="Snippets"]')),
        hostMax: Math.max(...native.map(h)),
      };
    });
    const okSize = targets.pill >= targets.hostMax && targets.snip >= targets.hostMax;
    rec(target.name, "T3 touch-target>=host", okSize,
      `pill=${targets.pill} snippets=${targets.snip} host-max=${targets.hostMax}`);

    // T4 — drawer on compact, popover otherwise
    await page.locator(QUEUE_PILL).first().tap();
    await page.waitForTimeout(1800);
    const kind = await overlayKind(page);
    const wantKind = target.expectCompact ? "drawer" : "popover";
    rec(target.name, "T4 overlay-kind", kind === wantKind, `got ${kind}, want ${wantKind}`);

    // T5 — queue content renders all four scope tabs. Empty tabs omit "0",
    // so numeric counts are optional and T7's new row never drifts the check.
    const text = await page.evaluate(() => {
      const el = document.querySelector("[data-vaul-drawer], [vaul-drawer], [data-radix-popper-content-wrapper]");
      return el ? el.innerText.replace(/\s+/g, " ").slice(0, 300) : "";
    });
    const hasTabs = /\bThread(?:\s+\d+)?\b/.test(text) && /\bProject(?:\s+\d+)?\b/.test(text)
      && /\bGlobal(?:\s+\d+)?\b/.test(text) && /\bUsed\b/.test(text);
    rec(target.name, "T5 queue-contents", hasTabs, text.slice(0, 110));

    // T6 — overlay fits the viewport (no clipping past the fold)
    const fits = await page.evaluate(() => {
      const el = document.querySelector("[data-vaul-drawer], [vaul-drawer], [data-radix-popper-content-wrapper]");
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { top: Math.round(r.top), bottom: Math.round(r.bottom), vh: innerHeight,
               overflowsBottom: r.bottom > innerHeight + 1, negativeTop: r.top < -1 };
    });
    rec(target.name, "T6 overlay-fits-viewport", fits && !fits.overflowsBottom && !fits.negativeTop,
      fits ? `top=${fits.top} bottom=${fits.bottom} vh=${fits.vh}` : "no overlay");

    // T7 — queue a prompt from the mobile UI, end to end
    const stamp = `mobile-${target.name.replace(/\W+/g, "")}-${Math.round(fits?.vh ?? 0)}`;
    const writeBox = page.getByPlaceholder(/Write a prompt for later/i).first();
    let queued = false;
    if (await writeBox.count()) {
      await writeBox.tap();
      await writeBox.fill(`regression check ${stamp}`);
      await page.waitForTimeout(400);
      const btn = page.getByRole("button", { name: /Queue for this thread/i }).first();
      if (await btn.count()) {
        await btn.tap();
        await page.waitForTimeout(2000);
        queued = true;
      }
    }
    rec(target.name, "T7 queue-from-mobile", queued, queued ? `wrote "${stamp}"` : "write box or button missing");

    await page.screenshot({ path: `/tmp/mob-${target.name.replace(/\W+/g, "")}-queue.png` });
    await page.keyboard.press("Escape");
    await page.waitForTimeout(1200);

    // T8 — snippets overlay + search
    await expandComposer(page);
    await page.locator(SNIP_PILL).first().tap();
    await page.waitForTimeout(1800);
    const snipKind = await overlayKind(page);
    const search = page.getByPlaceholder(/Search snippets/i).first();
    let filtered = false;
    if (await search.count()) {
      await search.fill("flaky");
      await page.waitForTimeout(900);
      const body = await page.evaluate(() => {
        const el = document.querySelector("[data-vaul-drawer],[vaul-drawer],[data-radix-popper-content-wrapper]");
        return el ? el.innerText : "";
      });
      filtered = /Debug flaky test/.test(body) && !/Conventional commit/.test(body);
    }
    rec(target.name, "T8 snippets-search", snipKind === wantKind && filtered,
      `overlay=${snipKind} filtered=${filtered}`);

    // T9 — fill-in dialog on mobile
    let fillOk = false, inserted = "";
    const row = page.getByText("Debug flaky test {{test}}").first();
    if (await row.count()) {
      await row.tap();
      await page.waitForTimeout(1400);
      const field = page.locator('[role="dialog"] input, [data-vaul-drawer] input').last();
      if (await field.count()) {
        await field.fill("payments/checkout.test.ts");
        await page.waitForTimeout(300);
        const insert = page.getByRole("button", { name: /^Insert$/i }).first();
        if (await insert.count()) {
          await insert.tap();
          await page.waitForTimeout(1800);
          inserted = await page.evaluate(() => {
            const e = document.querySelector('[role="textbox"][contenteditable="true"]');
            return e ? e.innerText.slice(0, 120) : "";
          });
          fillOk = inserted.includes("payments/checkout.test.ts");
        }
      }
    }
    rec(target.name, "T9 fill-in-insert", fillOk, fillOk ? "resolved into composer" : `composer="${inserted.slice(0,60)}"`);
    await page.screenshot({ path: `/tmp/mob-${target.name.replace(/\W+/g, "")}-fill.png` });

    // T10 — no horizontal overflow anywhere
    const hoverflow = await page.evaluate(() =>
      document.documentElement.scrollWidth - document.documentElement.clientWidth);
    rec(target.name, "T10 no-h-overflow", hoverflow <= 1, `${hoverflow}px`);

    // T11 — nav panel renders at this width
    await page.goto(URL, { waitUntil: "networkidle", timeout: 90000 });
    await page.waitForTimeout(3500);
    let navOk = false, navTxt = "";
    // Only reveal the sidebar when it is actually hidden. On a tablet it is
    // already open, and toggling would close it and hide the nav entry.
    // Route straight to the panel. Reaching it via the sidebar exercises bb's
    // off-canvas drawer animation, not this plugin, and tapping mid-transition
    // is flaky; what matters here is that the plugin's own surface renders and
    // is usable at this width.
    await page.goto(`${APP}/plugins/prompts/manager`, { waitUntil: "networkidle", timeout: 90000 });
    await page.waitForTimeout(3000);
    navTxt = await page.evaluate(() => document.body.innerText.replace(/\s+/g, " "));
    const sections = /Queue\s*\d+/.test(navTxt) && /Snippets\s*\d+/.test(navTxt);
    const writeBoxOnPanel = await page.getByPlaceholder(/Write a prompt for later/i).first().isVisible().catch(() => false);
    navOk = sections && writeBoxOnPanel;
    rec(target.name, "T11 nav-panel", navOk, `sections=${sections} writeBox=${writeBoxOnPanel}`);

    // T13 — the panel header must not clip its own status text at this width
    const clip = await page.evaluate(() => {
      const el = [...document.querySelectorAll("*")]
        .find((n) => /armed\s*·\s*\d+\s*scheduled/.test(n.textContent || "") && n.children.length === 0);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { text: el.textContent.trim().slice(0, 40), right: Math.round(r.right), vw: innerWidth,
               clipped: r.right > innerWidth + 1 || el.scrollWidth > el.clientWidth + 1 };
    });
    rec(target.name, "T13 header-not-clipped", clip ? !clip.clipped : true,
      clip ? `"${clip.text}" right=${clip.right} vw=${clip.vw}` : "status text absent");
    await page.screenshot({ path: `/tmp/mob-${target.name.replace(/\W+/g, "")}-nav.png` });

    // T14 — manager Snippets header keeps "New snippet" inside the viewport
    await page.getByRole("radio", { name: "Show the snippet library" }).click();
    await page.waitForTimeout(800);
    const newSnippetClip = await page.evaluate(() => {
      const btn = [...document.querySelectorAll("button")]
        .find((n) => /New snippet/i.test(n.textContent || ""));
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return {
        left: Math.round(r.left),
        right: Math.round(r.right),
        vw: innerWidth,
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        clipped: r.right > innerWidth - 1 || r.left < 0,
      };
    });
    rec(
      target.name,
      "T14 manager-new-snippet-fits",
      Boolean(newSnippetClip && !newSnippetClip.clipped && newSnippetClip.overflow <= 1),
      newSnippetClip
        ? `left=${newSnippetClip.left} right=${newSnippetClip.right} vw=${newSnippetClip.vw} overflow=${newSnippetClip.overflow}px`
        : "New snippet button missing",
    );
    await page.screenshot({ path: `/tmp/mob-${target.name.replace(/\W+/g, "")}-snippets.png` });

    // T12 — clean console
    rec(target.name, "T12 no-console-errors", errors.length === 0, errors.slice(0, 2).join(" | ") || "none");
  } catch (e) {
    rec(target.name, "FATAL", false, String(e).slice(0, 160));
  } finally {
    await browser.close();
  }
}

/** One plugin RPC over bb's HTTP API: `{ ok: true, result }` on success. */
async function rpc(method, input) {
  const response = await fetch(`${APP}/api/v1/plugins/prompts/rpc/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.ok !== true)
    throw new Error(`${method}: HTTP ${response.status} ${JSON.stringify(body?.error ?? body)}`);
  return body.result;
}

/** Delete every T7 prompt left on the demo thread; returns how many. */
async function cleanUp() {
  const { threadPrompts } = await rpc("listPrompts", { threadId: THREAD, projectId: PROJECT });
  const leftovers = threadPrompts.filter((prompt) => prompt.text.startsWith(REGRESSION_PREFIX));
  for (const prompt of leftovers) await rpc("deletePrompt", { id: prompt.id });
  return leftovers.length;
}

try {
  for (const t of TARGETS) await run(t);
} finally {
  try {
    console.log(`\nCleaned up ${await cleanUp()} "${REGRESSION_PREFIX}*" prompt(s).`);
  } catch (error) {
    console.error(
      `\nCould not clean up the "${REGRESSION_PREFIX}*" prompts: ${error}\n` +
        "Remove them from the demo thread's queue by hand.",
    );
  }
}

console.log("\n================ SUMMARY ================");
const failed = results.filter((r) => !r.ok);
for (const dev of [...new Set(results.map((r) => r.dev))]) {
  const rs = results.filter((r) => r.dev === dev);
  console.log(`${dev}: ${rs.filter((r) => r.ok).length}/${rs.length} passed`);
}
if (failed.length) {
  console.log("\nFAILURES:");
  for (const f of failed) console.log(`  ${f.dev} :: ${f.id} — ${f.detail}`);
}
process.exit(failed.length ? 1 : 0);
