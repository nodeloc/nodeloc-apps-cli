import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { bundle, inspect, BundleError, MAX_BUNDLE_BYTES } from "../src/bundle.js";
import { createClient, ApiError } from "../src/api.js";
import { readManifest, readCredentials, ConfigError } from "../src/config.js";
import { init, dev, playtest, upload } from "../src/commands.js";
import { createServer } from "node:http";

const silentIo = { log() {}, warn() {} };

async function scratch() {
  return await mkdtemp(path.join(tmpdir(), "apps-cli-"));
}

describe("bundle", () => {
  test("inlines relative imports", async () => {
    const dir = await scratch();
    await writeFile(path.join(dir, "helper.js"), "export const gap = 'small';\n");
    await writeFile(
      path.join(dir, "main.js"),
      "import { gap } from './helper.js';\nexport async function render() { return gap; }\n"
    );

    const code = await bundle(path.join(dir, "main.js"));

    assert.match(code, /export const gap/, "the imported module is inlined");
    assert.doesNotMatch(code, /from '\.\/helper/, "the import statement is gone");
  });

  test("keeps a renamed import working after the module is inlined", async () => {
    const dir = await scratch();
    await writeFile(path.join(dir, "helper.js"), "export function read() { return 'ok'; }\n");
    await writeFile(
      path.join(dir, "main.js"),
      "import { read as check } from './helper.js';\nexport function render() { return check(); }\n"
    );

    const code = await bundle(path.join(dir, "main.js"));

    // The bug this covers: inlining threw the import statement away and the
    // renaming with it, leaving a bundle that passed every check here and then
    // failed at runtime with "check is not defined".
    const module = await import(
      `data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`
    );
    assert.equal(module.render(), "ok");
  });

  test("refuses a default import rather than inlining it into nothing", async () => {
    const dir = await scratch();
    await writeFile(path.join(dir, "helper.js"), "export default function () { return 1; }\n");
    await writeFile(
      path.join(dir, "main.js"),
      "import helper from './helper.js';\nexport function render() { return helper(); }\n"
    );

    await assert.rejects(() => bundle(path.join(dir, "main.js")), /cannot be inlined/);
  });

  test("refuses a circular import instead of hanging", async () => {
    const dir = await scratch();
    await writeFile(path.join(dir, "a.js"), "import './b.js';\nexport function render() {}\n");
    await writeFile(path.join(dir, "b.js"), "import './a.js';\n");

    await assert.rejects(() => bundle(path.join(dir, "a.js")), BundleError);
  });

  test("refuses a bundle over the size limit", async () => {
    const dir = await scratch();
    await writeFile(path.join(dir, "main.js"), `export function render() {}\n// ${"x".repeat(2000)}`);

    await assert.rejects(
      () => bundle(path.join(dir, "main.js"), { maxBytes: 512 }),
      /limit is 512/
    );
  });

  test("accepts a bundle of exactly 2 MiB and refuses one byte more", async () => {
    const dir = await scratch();
    const head = "export function render() {}\n// ";
    const file = path.join(dir, "main.js");

    await writeFile(file, head + "x".repeat(MAX_BUNDLE_BYTES - head.length));
    assert.equal(MAX_BUNDLE_BYTES, 2 * 1024 * 1024);
    assert.equal(Buffer.byteLength(await bundle(file)), MAX_BUNDLE_BYTES);

    await writeFile(file, head + "x".repeat(MAX_BUNDLE_BYTES - head.length + 1));
    await assert.rejects(() => bundle(file), /limit is 2097152/);
  });
});

describe("inspect", () => {
  test("requires a render export", () => {
    const { problems } = inspect("export function onAction() {}");
    assert.equal(problems.length, 1);
    assert.match(problems[0], /render/);
  });

  test("warns about things the sandbox will refuse", () => {
    const { warnings } = inspect(
      "export async function render() { await fetch('/x'); eval('1'); }"
    );
    assert.equal(warnings.length, 2, "network and eval are both flagged");
  });

  test("warns when node flairs are used without asking for the scope", () => {
    const grants = `export function render() { return { effects: [{ type: "flair.set", flair_id: 1 }] } }`;
    assert.match(inspect(grants, { scopes: ["kv"] }).warnings[0], /"flair" scope/);
    assert.match(inspect("export async function render(ctx, api) { await api.flair.list() }").warnings[0], /"flair" scope/);
    assert.equal(inspect(grants, { scopes: ["kv", "flair"] }).warnings.length, 0);
    assert.equal(inspect("export function render() {}", { scopes: ["kv"] }).warnings.length, 0);
  });

  test("warns when a shop has nowhere for the payment to land", () => {
    const asks =
      "export function render() { return { effects: [{ type: 'points.spend' }] } }";
    assert.match(inspect(asks).warnings[0], /onSpend/);

    const delivers = `${asks}\nexport function onSpend() {}`;
    assert.equal(inspect(delivers).warnings.length, 0);
  });

  test("a kind the directory does not have is refused before upload", () => {
    assert.match(inspect("export function render() {}", { kind: "toaster" }).problems[0], /kind/);
    assert.equal(inspect("export function render() {}", { kind: "game" }).problems.length, 0);
  });

  test("a service app calling itself a game is told it will be filed as a bot", () => {
    const { warnings } = inspect("export function onTrigger() {}", {
      surface: "service",
      kind: "game",
    });
    assert.match(warnings[0], /bot/);
  });

  for (const [template, manifest] of [
    ["counter.js", { kind: "applet" }],
    ["race.js", { kind: "game" }],
    ["bot.js", { surface: "service", kind: "bot", triggers: ["topic_created"] }],
  ]) {
    test(`accepts the shipped ${template} template`, async () => {
      const code = await readFile(
        new URL(`../templates/${template}`, import.meta.url),
        "utf8"
      );
      const { problems, warnings } = inspect(code, manifest);

      assert.deepEqual(problems, [], "the template we hand people must pass");
      assert.deepEqual(warnings, [], "and must not warn");
    });
  }

  test("a service app needs a way in, and render is not it", () => {
    const { problems } = inspect("export function render() {}", { surface: "service" });

    assert.equal(problems.length, 1);
    assert.match(problems[0], /onTrigger/);
  });

  test("a service app that subscribes to an event must handle it", () => {
    const { problems } = inspect("export function onSchedule() {}", {
      surface: "service",
      triggers: ["post_created"],
    });

    assert.equal(problems.length, 1);
    assert.match(problems[0], /onTrigger/);
  });
});

describe("config", () => {
  test("explains a missing manifest instead of throwing ENOENT", async () => {
    const dir = await scratch();
    await assert.rejects(() => readManifest(dir), ConfigError);
  });

  test("refuses a manifest without a slug", async () => {
    const dir = await scratch();
    await writeFile(path.join(dir, "app.json"), JSON.stringify({ entry: "src/main.js" }));

    await assert.rejects(() => readManifest(dir), /needs a "slug"/);
  });

  test("reads credentials only from the environment", () => {
    assert.throws(() => readCredentials({}), ConfigError);

    const creds = readCredentials({
      NODELOC_APPS_SITE: "https://forum.example/",
      NODELOC_APPS_API_KEY: "k",
      NODELOC_APPS_API_USERNAME: "ada",
    });
    assert.equal(creds.site, "https://forum.example", "the trailing slash is normalised away");
  });
});

describe("api", () => {
  test("turns a 409 into an explanation an author can act on", async () => {
    const client = createClient(
      { site: "https://x", key: "k", username: "u" },
      async () => new Response("{}", { status: 409 })
    );

    await assert.rejects(() => client.listApps(), (error) => {
      assert.ok(error instanceof ApiError);
      assert.match(error.message, /waiting for review/);
      return true;
    });
  });

  test("surfaces server-side validation messages verbatim", async () => {
    const client = createClient(
      { site: "https://x", key: "k", username: "u" },
      async () => new Response(JSON.stringify({ errors: ["Slug has already been taken"] }), { status: 422 })
    );

    await assert.rejects(() => client.listApps(), /Slug has already been taken/);
  });

  test("sends the author's identity on every call", async () => {
    let seen;
    const client = createClient(
      { site: "https://x", key: "secret", username: "ada" },
      async (_url, options) => {
        seen = options.headers;
        return new Response("{}", { status: 200 });
      }
    );

    await client.listApps();

    assert.equal(seen["Api-Key"], "secret");
    assert.equal(seen["Api-Username"], "ada");
  });
});

describe("commands", () => {
  test("init scaffolds a project that dev accepts", async () => {
    const dir = await scratch();
    const cwd = process.cwd();
    process.chdir(dir);

    try {
      await init(["dice-roller"], silentIo);

      const manifest = JSON.parse(
        await readFile(path.join(dir, "dice-roller/app.json"), "utf8")
      );
      assert.equal(manifest.slug, "dice-roller");
      assert.equal(manifest.entry, "src/main.js");

      // The point of the scaffold is that it builds unmodified.
      const code = await dev([], silentIo, path.join(dir, "dice-roller"));
      assert.match(code, /export async function render/);
    } finally {
      process.chdir(cwd);
    }
  });

  test("init refuses a slug the server would reject", async () => {
    await assert.rejects(() => init(["Not A Slug"], silentIo), /lowercase/);
  });

  test("playtest pushes once per save and never queues a review", async () => {
    // The bug this covers: a push used to be sent as a submission, which put a
    // version in the review queue and then blocked every later save on the
    // one-open-submission rule.
    const dir = await scratch();
    const cwd = process.cwd();
    process.chdir(dir);

    const seen = [];
    const server = createServer((req, res) => {
      seen.push(req.url);
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        if (req.url === "/apps/authoring.json") {
          res.end(JSON.stringify([{ id: 7, slug: "dice-roller" }]));
        } else {
          res.end(JSON.stringify({ install: { id: 3 }, version: { id: 9, version_number: 1 } }));
        }
      });
    });

    try {
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      process.env.NODELOC_APPS_SITE = `http://127.0.0.1:${server.address().port}`;
      process.env.NODELOC_APPS_API_KEY = "k";
      process.env.NODELOC_APPS_API_USERNAME = "u";

      await init(["dice-roller"], silentIo);
      // A watcher that ends immediately, so the command returns after one push.
      const noWatch = async function* () {};
      await playtest([], silentIo, path.join(dir, "dice-roller"), { watchFn: noWatch });

      assert.deepEqual(
        seen.filter((url) => url !== "/apps/authoring.json"),
        ["/apps/authoring/apps/7/push.json"],
        "one request, to the push endpoint"
      );
      assert.ok(
        !seen.some((url) => url.endsWith("/versions.json")),
        "nothing is submitted for review"
      );
    } finally {
      server.close();
      process.chdir(cwd);
      delete process.env.NODELOC_APPS_SITE;
      delete process.env.NODELOC_APPS_API_KEY;
      delete process.env.NODELOC_APPS_API_USERNAME;
    }
  });

  test("upload sends readme.md and the hosts the app asked for", async () => {
    const dir = await scratch();
    const cwd = process.cwd();
    process.chdir(dir);

    let submitted = null;
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        if (req.url === "/apps/authoring.json") {
          res.end(JSON.stringify([{ id: 7, slug: "dice-roller" }]));
        } else {
          submitted = JSON.parse(body).version;
          res.end(JSON.stringify({ version: { id: 9, version_number: 1 } }));
        }
      });
    });

    try {
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      process.env.NODELOC_APPS_SITE = `http://127.0.0.1:${server.address().port}`;
      process.env.NODELOC_APPS_API_KEY = "k";
      process.env.NODELOC_APPS_API_USERNAME = "u";

      await init(["dice-roller"], silentIo);
      const project = path.join(dir, "dice-roller");
      await writeFile(path.join(project, "readme.md"), "# Dice roller\n");
      const manifest = JSON.parse(await readFile(path.join(project, "app.json"), "utf8"));
      manifest.domains = ["api.example.com"];
      await writeFile(path.join(project, "app.json"), JSON.stringify(manifest));

      await upload([], silentIo, project);

      assert.equal(submitted.readme, "# Dice roller\n", "the readme travels with the version");
      assert.deepEqual(submitted.requested_domains, ["api.example.com"]);
    } finally {
      server.close();
      process.chdir(cwd);
      delete process.env.NODELOC_APPS_SITE;
      delete process.env.NODELOC_APPS_API_KEY;
      delete process.env.NODELOC_APPS_API_USERNAME;
    }
  });

  test("upload passes pin_installs through and prints where each host stands", async () => {
    const dir = await scratch();
    const cwd = process.cwd();
    process.chdir(dir);

    let submitted = null;
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        if (req.url === "/apps/authoring.json") {
          res.end(JSON.stringify([{ id: 7, slug: "dice-roller" }]));
        } else {
          submitted = JSON.parse(body).version;
          res.end(JSON.stringify({
            version: { id: 9, version_number: 4, review_status: "approved" },
            domains: [
              { domain: "api.example.com", status: "approved" },
              { domain: "maps.example.com", status: "pending" },
              { domain: "ads.example.com", status: "rejected", note: "not needed" },
            ],
          }));
        }
      });
    });
    const logged = [];
    const io = { log: (line) => logged.push(line), warn: () => {} };

    try {
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      process.env.NODELOC_APPS_SITE = `http://127.0.0.1:${server.address().port}`;
      process.env.NODELOC_APPS_API_KEY = "k";
      process.env.NODELOC_APPS_API_USERNAME = "u";

      await init(["dice-roller"], silentIo);
      const project = path.join(dir, "dice-roller");
      const manifest = JSON.parse(await readFile(path.join(project, "app.json"), "utf8"));
      manifest.pin_installs = true;
      await writeFile(path.join(project, "app.json"), JSON.stringify(manifest));

      await upload([], io, project);

      assert.equal(submitted.manifest.pin_installs, true);
      const out = logged.join("\n");
      assert.match(out, /Published v4/);
      assert.doesNotMatch(out, /for review/);
      assert.match(out, /maps\.example\.com: waiting for staff approval/);
      assert.match(out, /ads\.example\.com: not approved \(not needed\)/);
      assert.match(out, /E_HTTP_DOMAIN_DENIED/);
    } finally {
      server.close();
      process.chdir(cwd);
      delete process.env.NODELOC_APPS_SITE;
      delete process.env.NODELOC_APPS_API_KEY;
      delete process.env.NODELOC_APPS_API_USERNAME;
    }
  });

  test("a name given per locale creates the app with its translations", async () => {
    const dir = await scratch();
    const cwd = process.cwd();
    process.chdir(dir);

    let created = null;
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        if (req.url === "/apps/authoring.json") {
          res.end(JSON.stringify([]));
        } else if (req.url === "/apps/authoring/apps.json") {
          created = JSON.parse(body).app;
          res.end(JSON.stringify({ app: { id: 7, slug: "dice-roller" } }));
        } else {
          res.end(JSON.stringify({ version: { id: 9, version_number: 1 } }));
        }
      });
    });

    try {
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      process.env.NODELOC_APPS_SITE = `http://127.0.0.1:${server.address().port}`;
      process.env.NODELOC_APPS_API_KEY = "k";
      process.env.NODELOC_APPS_API_USERNAME = "u";

      await init(["dice-roller"], silentIo);
      const project = path.join(dir, "dice-roller");
      const manifest = JSON.parse(await readFile(path.join(project, "app.json"), "utf8"));
      manifest.name = { zh_CN: "掷骰子", en: "Dice roller" };
      await writeFile(path.join(project, "app.json"), JSON.stringify(manifest));

      await upload([], silentIo, project);

      assert.equal(created.name, "Dice roller", "English is the name shown by default");
      assert.deepEqual(created.localized_names, { zh_CN: "掷骰子", en: "Dice roller" });
    } finally {
      server.close();
      process.chdir(cwd);
      delete process.env.NODELOC_APPS_SITE;
      delete process.env.NODELOC_APPS_API_KEY;
      delete process.env.NODELOC_APPS_API_USERNAME;
    }
  });

  test("dev fails when the entry file is missing", async () => {
    const dir = await scratch();
    await mkdir(path.join(dir, "src"), { recursive: true });
    await writeFile(
      path.join(dir, "app.json"),
      JSON.stringify({ slug: "x", entry: "src/missing.js" })
    );

    await assert.rejects(() => dev([], silentIo, dir), BundleError);
  });
});
