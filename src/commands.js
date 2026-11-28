import { mkdir, writeFile, watch } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { bundle, inspect, BundleError } from "./bundle.js";
import { createClient } from "./api.js";
import { readManifest, readCredentials, CONFIG_FILE } from "./config.js";
import * as store from "./credentials.js";

const TEMPLATES = fileURLToPath(new URL("../templates/", import.meta.url));

const TEMPLATE_NAMES = { counter: "counter.js", race: "race.js", bot: "bot.js" };
const TEMPLATE_PLACEMENT = { counter: "many", race: "single", bot: "single" };
const TEMPLATE_SURFACE = { counter: "blocks", race: "blocks", bot: "service" };
// What the directory files the app under: a game is played, an applet is a
// small program in a post or node, a bot works in the background.
const TEMPLATE_KIND = { counter: "applet", race: "game", bot: "bot" };
const TEMPLATE_TRIGGERS = { counter: [], race: [], bot: ["topic_created"] };
const TEMPLATE_SCOPES = {
  counter: ["kv"],
  race: ["kv", "kv.shared", "points", "realtime", "schedule"],
  bot: ["kv", "post.read", "post.write"],
};

export async function init(args, io) {
  const slug = args[0];
  if (!slug) {
    throw new Error("Usage: nodeloc-apps init <slug> [--template counter|race]");
  }
  if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
    throw new Error("A slug may only contain lowercase letters, numbers and dashes.");
  }

  const template = templateFrom(args);
  if (!TEMPLATE_NAMES[template]) {
    throw new Error(`Unknown template "${template}". Available: ${Object.keys(TEMPLATE_NAMES).join(", ")}.`);
  }

  const dir = path.resolve(process.cwd(), slug);
  await mkdir(path.join(dir, "src"), { recursive: true });

  const manifest = {
    slug,
    name: slug.replace(/-/g, " ").replace(/^./, (c) => c.toUpperCase()),
    entry: "src/main.js",
    scopes: TEMPLATE_SCOPES[template],
    // "blocks" draws through the site's components; "webview" ships your own
    // HTML and needs an admin to grant it; "service" has no interface at all
    // and is woken by site events instead.
    surface: TEMPLATE_SURFACE[template],
    // "game" | "applet" | "bot": which shelf of the directory and sidebar the
    // app sits on. A service is always a bot; anything else is an applet
    // unless you say game.
    kind: TEMPLATE_KIND[template],
    // "single" means the app lives in one post; "many" lets anyone add it to
    // theirs. Apps with a shared leaderboard want "single".
    placement: TEMPLATE_PLACEMENT[template],
    // Site events that wake onTrigger. Only meaningful for a service app.
    triggers: TEMPLATE_TRIGGERS[template],
    // Exact hostnames the app may reach. The code is not reviewed, but staff
    // approve each of these one at a time; until then requests to it fail. Needs the "http" scope, and requests are made by the site rather
    // than from inside the sandbox.
    domains: [],
  };

  await writeFile(
    path.join(dir, CONFIG_FILE),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8"
  );
  await writeFile(
    path.join(dir, "src/main.js"),
    await readFile(path.join(TEMPLATES, TEMPLATE_NAMES[template]), "utf8"),
    "utf8"
  );

  io.log(`Created ${slug}/`);
  io.log("");
  io.log("Next:");
  io.log(`  cd ${slug}`);
  io.log("  nodeloc-apps dev        # check it builds");
  io.log("  nodeloc-apps playtest   # run it on the site, only you can see it");
}

export async function dev(_args, io, cwd = process.cwd()) {
  const manifest = await readManifest(cwd);
  const code = await bundle(path.join(cwd, manifest.entry));
  const { problems, warnings } = inspect(code, manifest);

  for (const warning of warnings) {
    io.warn(`warning: ${warning}`);
  }
  if (problems.length) {
    throw new BundleError(problems.join("\n"));
  }

  io.log(`Built ${manifest.slug}: ${Buffer.byteLength(code, "utf8")} bytes, no problems found.`);
  return code;
}

export async function upload(args, io, cwd = process.cwd()) {
  const manifest = await readManifest(cwd);
  const client = createClient(readCredentials(process.env, await store.load()));
  const code = await dev([], io, cwd);
  const note = noteFrom(args);

  const app = await resolveApp(client, manifest, io);
  const version = await client.submitVersion(app.id, {
    version: {
      bundle: code,
      readme: await readmeFrom(cwd),
      requested_scopes: manifest.scopes ?? [],
      requested_domains: domainsFrom(manifest),
      change_note: note,
      manifest: declaredFrom(manifest),
    },
  });

  // Versions are not reviewed: a submitted one is live at once, and every
  // install of the app moves to it (posts too, unless pin_installs is set).
  // Older sites still answered "pending" here, so say what the site said.
  const status = version.version.review_status;
  if (status === "pending") {
    io.log(`Submitted v${version.version.version_number}; this site still reviews versions.`);
  } else {
    io.log(
      manifest.pin_installs === true
        ? `Published v${version.version.version_number}. Bots move to it; posts already embedding the app keep their version (pin_installs).`
        : `Published v${version.version.version_number}. Every install of the app moves to it.`
    );
  }
  if (manifest.scopes?.length) {
    io.log(`Requested permissions: ${manifest.scopes.join(", ")}`);
  }
  reportDomains(version.domains, io);
  return version;
}

const DOMAIN_STATES = {
  approved: "approved",
  pending: "waiting for staff approval",
  rejected: "not approved",
  revoked: "approval revoked",
};

/**
 * Outbound hosts are still reviewed one by one, so say where each stands:
 * until a host is approved, http.fetch to it fails with E_HTTP_DOMAIN_DENIED,
 * in a playtest as much as in a live install. Returns the printed summary so
 * a watch session can stay quiet while nothing changes.
 */
function reportDomains(domains, io, previous = "") {
  if (!Array.isArray(domains) || domains.length === 0) {
    return "";
  }
  const lines = domains.map((d) => {
    const state = DOMAIN_STATES[d.status] ?? d.status;
    return `  ${d.domain}: ${state}${d.note ? ` (${d.note})` : ""}`;
  });
  const summary = lines.join("\n");
  if (summary === previous) {
    return summary;
  }
  io.log(`External hosts:\n${summary}`);
  if (domains.some((d) => d.status !== "approved")) {
    io.log("Requests to hosts that are not approved fail with E_HTTP_DOMAIN_DENIED.");
  }
  return summary;
}

export async function playtest(_args, io, cwd = process.cwd(), { watchFn = watch } = {}) {
  const manifest = await readManifest(cwd);
  const client = createClient(readCredentials(process.env, await store.load()));
  const app = await resolveApp(client, manifest, io);

  // A push is not a submission: a submission goes live and moves every
  // install to it, a push only changes your own playtest.
  let domainSummary = "";
  const push = async () => {
    const code = await bundle(path.join(cwd, manifest.entry));
    const { problems } = inspect(code, manifest);
    if (problems.length) {
      io.warn(problems.join("\n"));
      return null;
    }

    const pushed = await client.pushPlaytest(app.id, {
      version: {
        bundle: code,
        readme: await readmeFrom(cwd),
        requested_scopes: manifest.scopes ?? [],
        requested_domains: domainsFrom(manifest),
        change_note: "playtest",
        manifest: declaredFrom(manifest),
      },
    });
    domainSummary = reportDomains(pushed.domains, io, domainSummary);
    return pushed.install;
  };

  const install = await push();
  if (install) {
    io.log(`Playtest ready: only you can see it. Install #${install.id}`);
    io.log("Watching for changes. Press Ctrl+C to stop.");
  }

  const watcher = watchFn(path.join(cwd, path.dirname(manifest.entry)), { recursive: true });
  for await (const event of watcher) {
    if (!event.filename?.endsWith(".js")) {
      continue;
    }
    try {
      await push();
      io.log(`Pushed ${event.filename} at ${new Date().toLocaleTimeString()}`);
    } catch (error) {
      io.warn(error.message);
    }
  }
}

async function resolveApp(client, manifest, io) {
  const apps = await client.listApps();
  const existing = apps?.find?.((candidate) => candidate.slug === manifest.slug);
  if (existing) {
    return existing;
  }

  io.log(`No app named "${manifest.slug}" yet — creating it.`);
  const created = await client.createApp({
    app: { slug: manifest.slug, ...namesFrom(manifest) },
  });
  return created.app;
}

/**
 * `name` is one string, or one per locale. Given per locale, the English one
 * (else the first) is the name shown where no translation fits.
 */
function namesFrom(manifest) {
  const declared = manifest.name;
  if (declared && typeof declared === "object") {
    return {
      name: declared.en ?? Object.values(declared)[0] ?? manifest.slug,
      localized_names: declared,
    };
  }

  return { name: declared ?? manifest.slug };
}

function noteFrom(args) {
  const index = args.indexOf("--note");
  return index === -1 ? "" : (args[index + 1] ?? "");
}

/**
 * The parts of app.json the platform reads. Sent explicitly rather than posting
 * the whole file, so a manifest can carry an author's own notes without them
 * ending up stored on the server.
 */
function declaredFrom(manifest) {
  return {
    surface: manifest.surface ?? "blocks",
    // Left out when the manifest says nothing, so the platform's own default
    // (bot for a service, applet otherwise) applies rather than ours.
    ...(manifest.kind ? { kind: manifest.kind } : {}),
    placement: manifest.placement ?? "single",
    triggers: manifest.triggers ?? [],
    // What the install form will ask for. Without this the only honest thing
    // the platform can offer somebody installing your app is a box to type
    // JSON into, which asks them to already know what it wants.
    settings: manifest.settings ?? [],
    // Set when this version cannot read what the previous one stored: posts
    // that already embed the app keep their version instead of moving to it.
    ...(manifest.pin_installs === true ? { pin_installs: true } : {}),
  };
}

/**
 * The introduction shown on the app's own page. Optional: an app without one
 * simply has no such section. It travels with the version rather than the
 * app, so the code that runs and the description shown cannot drift apart.
 */
async function readmeFrom(cwd) {
  try {
    return await readFile(path.join(cwd, "readme.md"), "utf8");
  } catch {
    return "";
  }
}

/**
 * Hosts the app wants to reach. Written flat like `scopes`, but the nested form
 * is accepted too, because that is the shape people arrive with from Devvit.
 */
function domainsFrom(manifest) {
  return manifest.domains ?? manifest.permissions?.http?.domains ?? [];
}

function templateFrom(args) {
  const index = args.indexOf("--template");
  return index === -1 ? "counter" : (args[index + 1] ?? "counter");
}

export async function logs(args, io, cwd = process.cwd()) {
  const manifest = await readManifest(cwd);
  const client = createClient(readCredentials(process.env, await store.load()));
  const app = await resolveApp(client, manifest, io);

  const { logs: runs } = await client.logs(app.id, limitFrom(args));

  if (!runs.length) {
    io.log("No runs recorded yet.");
    return runs;
  }

  for (const run of runs.slice().reverse()) {
    const when = new Date(run.created_at).toLocaleTimeString();
    const detail = run.error_code ? `  ${run.error_code}` : "";
    io.log(
      `${when}  ${run.handler.padEnd(9)} ${run.outcome.padEnd(11)} ${String(run.duration_ms).padStart(5)}ms${detail}`
    );
  }

  return runs;
}

function limitFrom(args) {
  const index = args.indexOf("--limit");
  return index === -1 ? 50 : Number(args[index + 1]) || 50;
}
