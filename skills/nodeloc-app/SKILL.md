---
name: nodeloc-app
description: Build, test and publish a sandboxed app, bot or mini-game for a NodeLoc/Discourse community with the nodeloc-apps CLI. Use whenever writing app handlers (render/onAction/onMessage/onTrigger/onSchedule/onFetch), a blocks component tree, an app.json manifest, or working in a directory that contains app.json.
---

# Writing a community app

An app is a JS module exporting handlers. Handlers run **server-side in a sandbox**: no network, no disk, no `window`, no author account, no `process`. Everything readable arrives through `api`; everything writable is *declared* as `effects` and committed by the site after per-effect validation.

**Nothing the page claims is trusted.** This is the whole design. Never write a handler that accepts a score, a result, or a permission decision from the client.

## Before writing code

Read `app.json` if it exists. If starting fresh: `nodeloc-apps init <slug> --template counter` (`--template race` for a shared-state example, `--template bot` for an app with no interface). Do not hand-roll the project layout.

```jsonc
{
  "slug": "my-game",         // lowercase letters, digits, dashes only
  "name": "My game",         // or per locale: {"en": "My game", "zh_CN": "我的游戏"}
  "entry": "src/main.js",
  "scopes": ["kv"],          // request the minimum; privileged ones need an admin
  "surface": "blocks",       // blocks | webview | service
  "kind": "applet",          // game | applet | bot — which shelf of the directory/sidebar
  "placement": "single",     // single | many
  "triggers": [],            // post_created | post_edited | topic_created
                             // | post_liked | user_created | post_flagged
  "domains": [],             // exact hostnames; staff approve each one separately
  "settings": [],            // what the install form asks for; see below
  "pin_installs": false      // true: posts already embedding the app stay on their version
}
```

`kind` is where the directory and sidebar file the app: `game` (played), `applet` (a small program in a post or node), `bot` (no interface). Omitted, a service is a bot and anything else an applet.

**There is no version review.** An upload goes live: the version is approved the
moment it is submitted (a brand-new app still needs one press of "Publish" on
the site before it appears in the directory), the app gets the ordinary scopes it asks for, and **every
install of the app moves to it** — every post that embeds it and every node or
site a bot is installed on — keeping its stored data and settings, without
running `onInstall` again. Pages that are open re-render. What is still reviewed:
privileged scopes (an admin grants them) and outbound hosts (below).

So a new version must read the data the old one wrote. When it cannot, set
`"pin_installs": true` in that version's `app.json`: posts that already embed the
app keep their old version until someone places it in that post again, while new
placements and bot installs get the new one. Drop the flag in a later version and
every post catches up.

**A topic's first post arrives as `topic_created`, never as `post_created`.** The two do not both fire for it, so an app that wants opening posts *and* replies has to subscribe to both. Subscribing to `post_created` alone silently misses every opening post on the forum, with nothing in the logs to say so.

`surface: "service"` is an app with no interface — a bot. It never renders and
nobody presses anything: it is woken by the events in `triggers`, acts under an
account of its own, and an **admin** installs it against the site or one
category rather than a member embedding it in a post. `placement` and the blocks
section below do not apply to it.

`placement` is a real decision, not boilerplate. **Each install has its own separate shared area.** An app with a site-wide leaderboard must be `single`, or the board splits in half the moment someone adds it to a second post. Use `many` only when one copy per post is the point (polls, countdowns, dice, converters).

**It governs nodes too.** A `single` app can be installed in one place — one post or one node — and refuses a second anywhere. A bot meant for node owners to install is almost always `many`: each node keeps its own greeting log, its own rules, its own pending reminders. Use `single` for a bot whose whole point is one shared thing, and reach for `kv.app` first, which shares across installs and makes `many` safe.

### Asking for what you need

An app that needs to be told something — an endpoint, a key, a category —
declares the fields, and the page that installs it renders the form:

```jsonc
"settings": [
  { "key": "endpoint", "label": "API endpoint", "type": "url", "required": true,
    "description": "Shown under the field." },
  { "key": "api_key", "label": "API key", "type": "secret", "required": true },
  { "key": "action", "type": "enum", "options": ["flag", "off"], "default": "flag" },
  { "key": "watch", "type": "boolean", "default": false }
]
```

Types: `string` `text` `secret` `url` `integer` `boolean` `enum`. At most 20
fields. `url` accepts https only; `enum` needs `options`.

A `secret` is never sent back to a browser — not even the browser of the person
who typed it. The form shows it as already set, and leaving it alone keeps it.

Whatever is filled in arrives as `ctx.config`. Declare nothing and `ctx.config`
is whatever an admin put there by hand, which is the old behaviour.

### Saying it in the reader's language

`ctx.locale` is the forum's own language. `post.locale`, on a post you read, is
that member's. Which to use follows from who is reading what you write:

| What | Whose language |
|---|---|
| A post everybody in the topic reads | `ctx.locale` |
| A reply to one person — a greeting, a reminder | `post.locale`, then `ctx.locale` |
| A flag | `ctx.locale` — moderators read it |
| A prompt sent to a model | neither; keep it in one language |

Fall back exact, then the same language written for anywhere else, then
English. An app that wrote `zh_CN` should not leave a `zh_TW` reader with
English — Simplified is much closer to what they read than that.

A **label in `settings` may be written per locale**, and the install form picks
for whoever is reading it. Node owners are the audience here, and a form of
English labels on a forum that does not speak English is a form nobody can fill
in:

```jsonc
{ "key": "endpoint",
  "label": { "en": "API endpoint", "zh_CN": "API 地址" },
  "type": "url", "required": true }
```

## Handlers

All handlers are `(ctx, api)` and may be async. `render` is **required for an app with an interface** — the bundler rejects such a module without it.

| Handler | Fires when |
|---|---|
| `render` | The app is shown |
| `onAction` | A member presses a `button` (`ctx.action_id`) |
| `onMessage` | A webview page calls `window.community.call(method, params)` |
| `webview` | Building the page (webview surface only) |
| `onTrigger` | A site event declared in `triggers` |
| `onSchedule` | A task registered with `schedule.add` |
| `onFetch` | An `http.fetch` the app declared has come back |
| `onSpend` | A member confirmed a `points.spend` payment (`ctx.spend`) |
| `onInstall` | The app is put to work, once per install |

`onTrigger`, `onSchedule`, `onFetch` and `onInstall` run as the app's own bot account and **cannot read any member's private data**. Their reads and writes address the app's shared area, so `api.kv.get` in a background run reads back what a background run stored.

A service app must export at least one of `onTrigger` / `onSchedule` / `onFetch` / `onInstall`; `render` is not required and is never called.

**An app that only works on a schedule must have `onInstall`.** `onSchedule` fires for a job that already exists, and a job only exists because an effect asked for one — so the first `schedule.add` has nowhere else to come from. `onInstall` runs again on every re-install and every playtest push, so what it does must be idempotent (`schedule.add` is: it is keyed by `job_key` and rewritten in place).

### Background ctx

```jsonc
{
  "background": true, "install_id": 12, "config": {},
  "event": "post_created",                          // onTrigger
  "data": { "topic_id": 481, "post_id": 1902, "user_id": 7 },
  "job_key": "daily", "payload": {},                // onSchedule
  "request_id": "weather", "ok": true,              // onFetch
  "status": 200, "headers": {}, "body": "..."
}
```

### ctx

```jsonc
{
  "install_id": 12, "version": 3, "locale": "zh_CN", "config": {},
  "topic_id": 481, "post_id": 1902, "category_id": 5,
  "user": { "id": 7, "username": "ada", "avatar_url": "..." },  // null when anonymous
  "state": {},                          // whatever the last handler returned
  "action_id": "bump", "inputs": {},    // onAction only
  "method": "submit", "params": {}      // onMessage only
}
```

That list is the privacy boundary — nothing else about the member is available. Always handle `ctx.user === null`.

### Return shape

```js
return { blocks, state, effects };
```

- `blocks` — a component tree, or `null` to leave the screen as it is
- `state` — carried into the next call, signed by the server; safe to trust
- `effects` — declared writes, `[]` when there are none

## Blocks

The site renders the tree natively. **Unknown types and unknown attributes are rejected, not ignored** — a typo produces an error, not a silently missing button. Text is never parsed as markup, so XSS is not possible here.

| Type | Attributes |
|---|---|
| `vstack` `hstack` | `gap` `align` `padding`, plus `children` |
| `zstack` | `align`, plus `children` |
| `text` | `value` `size` `weight` `align` |
| `button` | `label` `icon` `variant` `action` `disabled` |
| `image` | `url` `width` `height` `fit` `alt` |
| `icon` | `name` `size` |
| `spacer` | `size` |
| `divider` | — |
| `progress` | `value` `max` |
| `input` | `name` `placeholder` `value` |
| `select` | `name` `value` `options` |

Enumerations — using any other value is an error:

- `size` / `gap` / `padding`: `xs` `small` `medium` `large` `xl`
- `align`: `start` `center` `end` `stretch`
- `weight`: `regular` `medium` `bold`
- `variant`: `primary` `secondary` `danger` `flat`
- `fit`: `contain` `cover` `fill`

Limits: 500 nodes, 32 levels deep, 256 KB serialised. Bundle limit is 2 MiB (CLI 0.3.1 and later; older versions of the CLI stop at 512 KB).

A large bundle is slow to start: loading the code counts against the handler's time limit, and 2 MiB of it takes a couple of hundred milliseconds before `render` even begins. Ship what the app uses, not what it might.

Build the tree in one `screen(...)` function called from every handler, as the templates do. Duplicating the tree across handlers is how they drift apart.

## Reads and writes

Reads — always `await`; the data was prefetched before the sandbox started, so nothing queries a database here:

| Call | Scope |
|---|---|
| `api.kv.get(key)` / `api.kv.list()` | `kv` — this member's data in this install |
| `api.kv.listPublic()` | `kv.shared` — the shared area |
| `api.points.balance()` | `points` |
| `api.points.spends()` | `points.spend` — this member's purchases here, last 10 |
| `api.post.get(id)` / `api.topic.get(id)` | `post.read` — the post and topic this run is about |
| `api.flair.list()` / `api.flair.current()` / `api.flair.member()` | `flair` — see "Node flairs" below |

Storage limits, for a member's private area and for an install's shared area alike, each counted on its own: **500 keys, 64 KiB per value (as JSON), 1 MiB for the whole area** (keys and stored values together). A write that would break one of them is refused with `E_INVALID_EFFECT` (one value too large) or `E_KV_QUOTA` (too many keys, or the area is full), and the whole batch of effects is dropped with it. Replacing a key counts only the difference, and `kv.delete` always goes through, so a full area can be emptied. Every call loads the whole area into the sandbox before the handler starts — keep it small because it is paid for on every render, not because of the limit.

`api.post.get` answers for the post the invocation concerns and **null for any other id**. That is not a bug to work around: prefetching is what stops an app installed in one place reading across the site.

Writes — returned as effects, validated one by one, committed in a single transaction:

| Effect | Scope |
|---|---|
| `kv.set` / `kv.delete` | `kv` |
| `kv.shared.set` / `kv.shared.delete` | `kv.shared` |
| `ui.toast` / `ui.navigate` | `ui` |
| `points.award` | `points` |
| `points.spend` | `points.spend` (privileged) |
| `rt.publish` | `realtime` |
| `schedule.add` / `schedule.cancel` | `schedule` |
| `post.create` / `post.reply` | `post.write` |
| `notify.user` | `notify` |
| `http.fetch` | `http` |
| `flair.set` / `flair.clear` | `flair` |

```js
{ type: "post.reply", topic_id: 481, raw: "..." }
{ type: "post.create", category_id: 5, title: "...", raw: "..." }
{ type: "notify.user", user_id: 7, message: "...", path: "/t/481" }
{ type: "http.fetch", request_id: "weather", url: "https://api.example.com/now",
  method: "GET", headers: {}, body: "" }
```

Three things bound what a bot can say. **Where**: an app installed against a
category may only post in it and its subcategories; against the site, anywhere
its own account may post. **How often**: a daily ceiling per app, and a second
one per topic counted across every app, so two bots cannot fill a thread between
them. **Who**: `notify.user` reaches only the member whose action woke this run —
anyone else is `E_NOTIFY_DENIED`.

`http.fetch` is not a fetch. The sandbox has no network and does not get one: the
effect asks the **site** to make the request, and the answer arrives later as a
separate `onFetch` invocation carrying the same `request_id`. Only https, only
hostnames staff approved for this app, and the response body is capped.

**Every host in `domains` is reviewed on its own**, even though the code is not.
A host this app has not had approved goes into the staff review queue the first
time a version — or a playtest push — asks for it, and `http.fetch` to it fails
with `E_HTTP_DOMAIN_DENIED` until it is approved, in playtests too. `upload`
and `playtest` print each host's state (approved, pending, rejected, revoked) and
the author is notified when staff decide. A rejected or revoked host does **not**
go back into the queue when you ask again — write to staff instead. No wildcards.

Credentials belong in the install's `config` (an admin sets it), never in the
bundle anyone can read.

## Node flairs

A node shows one **flair** — a small coloured tag — next to each member's name.
A flair is handed out one of three ways, chosen per flair by the node's owner:
members pick it themselves, moderators assign it by hand, or **one named app
grants it**. The third is how a streak counter, a quiz or a contribution tracker
puts "7 days" on somebody.

It takes two halves. The app requests the ordinary `flair` scope. The node's
owner creates the flairs (node page › Manage › User flair), chooses "Granted by an
app" and enters this app's slug. Until the owner has done that, `api.flair.list()`
is empty and there is nothing the app can grant — the scope alone grants nothing.

| Call | Answers |
|---|---|
| `api.flair.list()` | Flairs in this node that the owner handed to **this app**, in the owner's order: `[{ id, text, color, style, icon }]` |
| `api.flair.current()` | What the acting member wears in this node: `{ id, text }`, or `null` (anonymous, not a member, or wearing nothing) |
| `api.flair.member()` | Whether the acting member has joined this node |

```js
{ type: "flair.set", flair_id: 31 }   // put it on the acting member
{ type: "flair.clear" }               // take off what this app put on
```

**Which node** is decided by where the install is, never by the app: the node
of the post it is embedded in, or the node a bot is installed on. A site-wide
bot has no node (`E_FLAIR_NO_NODE`). **Who** is the member whose action woke
this run. In `onTrigger` that is `ctx.data.user_id`; an explicit `user_id` is
accepted only for somebody the event is about (the actor, the post's author,
the person reported) — anyone else is `E_FLAIR_DENIED`.

- `flair.set` accepts only an id from `api.flair.list()`. Anything else — another
  node's flair, one the owner kept for moderators — is `E_FLAIR_DENIED`.
- Setting the flair the member already wears succeeds and writes nothing, so it
  is safe to declare on every render. It replaces whatever they wore before,
  including one a moderator assigned.
- `flair.clear` removes the member's flair **only if this app granted that
  kind**. If they wear something else, or nothing, it is a no-op, not an error.
- One `flair.set` / `flair.clear` per invocation, and at most 10 real changes a
  day per member per app (`E_FLAIR_QUOTA`). No notification is sent; add a
  `ui.toast` if the member should hear about it.
- **Check `api.flair.member()` first.** A flair for somebody who has not joined
  the node is refused with `E_FLAIR_NOT_MEMBER`, and a refused effect drops the
  whole batch — the check-in you stored alongside it included. Tell them to join
  instead; the platform will not join them.
- Moderators can still assign or remove an app-granted flair by hand, and the
  owner can take it back from the app at any time. Treat `api.flair.list()` as
  the truth on every call; never cache ids.

The streak case — count days in `kv`, grant the level they have reached:

```js
const DAYS = [3, 7, 14, 30, 100, 200, 365];   // the owner creates seven flairs in this order
export async function onAction(ctx, api) {
  const days = await checkIn(ctx, api);        // your own logic; the count lives in kv
  const effects = [{ type: "kv.set", key: "days", value: days }];
  const flairs = await api.flair.list();
  const earned = flairs[Math.min(DAYS.filter((d) => days >= d).length, flairs.length) - 1];
  const worn = await api.flair.current();
  const member = await api.flair.member();
  if (earned && earned.id !== worn?.id && member) effects.push({ type: "flair.set", flair_id: earned.id });
  return { blocks: screen(days, earned, member), state: null, effects };
}
```

A playtest install is not inside any node: the list is empty, and a declared
`flair.set` / `flair.clear` is checked for shape and then dropped, with a
`{ type: "ui.toast", dry_run: true }` note in the reply saying so. To see it for
real, publish and embed the app in a post inside a node.

## Points: awards and sales

`points.award` is a transfer, not a mint: the points come out of the balance of
**whoever installed the app** and go to the member. A batch the installer cannot
cover is refused whole (`E_POINTS_FUNDS`); a site with no points system refuses
the same way (`E_POINTS_UNAVAILABLE`). Only an install an admin marked
platform-funded mints outright. Per-award, per-app-daily and per-member-daily
ceilings apply either way.

Selling goes the other way. `points.spend` (privileged) charges nobody — it asks:

```js
{ type: "points.spend", request_id: "skin-gold", amount: 30, label: "Golden skin" }
```

The **site** — never your UI — opens a confirmation naming the amount, the label
and who gets paid. Only the member pressing Pay there moves any points; then
your `onSpend(ctx, api)` runs with `ctx.spend = { request_id, amount, status:
"paid" }`, and that is where you deliver (a `kv.set`, say). Declining, or five
minutes of silence, means nothing happened. You cannot draw or click that
dialog; one ask per invocation, a new ask replaces an unanswered one, and
per-purchase and per-member-daily spending caps apply.

A crashed `onSpend` does not undo the payment. Reconcile with
`api.points.spends()` and deliver anything paid but never granted — and key
delivery on `request_id` so a retry cannot deliver twice. A webview page hears
the outcome through `community.onSpend = fn`.

Two rules that decide whether a leaderboard is worth anything:

- **Only a handler can write the shared area.** A member's `kv.set` always lands in their own namespace. This is why `kv.shared` can be trusted.
- **A broadcast is a signal, never state.** Clients receiving `rt.publish` re-render through the permission-checked path; the broadcast payload is never used as data.

`context` is implicit. `post.write`, `webview` and `points.spend` are **privileged**: only an admin grants them, and `post.write` and `webview` each have a site setting that has to be on as well. In a playtest, `post.write` and `points.spend` effects are checked in full and then thrown away — a playtest can say what it would post or charge, but never does either.

## Helping to moderate

An app installed against a node joins that node's moderation group, and that
one fact is the whole permission model: from then on core's own category-scoped
checks decide what it may do, so it can act there exactly as far as that node's
moderators can and nowhere else at all. A node's owner installs it themselves;
only an admin installs anything against the whole site.

| Effect | Scope | |
|---|---|---|
| `flag.create` | `flag.create` | Raises a flag. A person settles it. |
| `post.delete` / `post.recover` | `moderate.post` | Privileged |
| `topic.close` / `topic.tag` | `moderate.topic` | Privileged |
| `user.mute` / `user.ban` | `moderate.user` | Privileged; 1, 3, 7 or 28 days, this node only |
| `user.unmute` / `user.unban` | `moderate.user` | Privileged; only what this app applied |

```js
{ type: "flag.create", post_id: 1902, reason: "..." }
{ type: "post.delete", post_id: 1902 }
{ type: "topic.close", topic_id: 481, reason: "..." }
{ type: "topic.tag", topic_id: 481, tags: ["resolved"] }
{ type: "user.mute", user_id: 4021, days: 7, reason: "..." }
{ type: "user.unmute", user_id: 4021 }
```

A restriction from an app always expires — there is no permanent option, so a
bug heals itself. Staff, the node's owner and its moderators (a group the app's
own account is in) can never be held back.

**Flag first.** `flag.create` costs an ordinary scope because it ends with a
person deciding; deleting costs a privileged one because it ends with somebody's
post gone. An app that flags is most of the value of one that deletes, and it
fails safe. A post is flagged once per app, however often it is looked at.

`post.delete` will not take the opening post of a topic — that is closing
somebody's whole thread through a door marked "post".

### Knowing things across installs

| Call | Scope |
|---|---|
| `api.kv.app.get(key)` | `kv.app` — what the whole app knows, everywhere it runs |
| `api.post.recentByUser(id)` | `post.read` — that person's recent posts, within the app's reach |

`kv.shared` belongs to **one install**: right for a leaderboard, useless for a
list of judged accounts, which has to be the same in all fifty nodes an app runs
in. `kv.app` is that list.

It cannot be enumerated, and this is deliberate: on a real site the area is a
lookup table with tens of thousands of rows, and handing it over whole on every
post would put it in memory every time anybody writes anything. Both calls above
answer **only for the people this invocation is about** — whoever acted, whoever
wrote the post, whoever was reported. Key entries as `user:<id>` and they will be
there; ask after a stranger and you get `null`, not an error.

## Webview

Only when a component tree genuinely cannot express it — an animation loop, a canvas game. It requires an admin to grant `webview` to this specific app.

```js
export async function webview(ctx, api) {
  return { html: "...", css: "...", js: "..." };
}
```

The page is **untrusted**. To make a score count, the server has to be able to recompute it: issue a seed from the handler, have the page return the input sequence, and replay it in `onMessage` with the same `simulate()` the page used. A cheater then has to actually play well.

The client JS is injected **as a source string, not a closure**. Any module-level constant it references must be emitted into the injected preamble too, or it fails at runtime with `X is not defined`. Keep those constants in one object and generate the preamble from it — do not maintain two copies.

## Workflow

```bash
nodeloc-apps dev        # bundle + static checks, no upload
nodeloc-apps playtest   # private install only you can see; re-pushes on save
nodeloc-apps upload --note "what changed"
nodeloc-apps logs       # handler, outcome, duration, error code per call
```

Run `dev` after every change — it catches what the server would reject anyway (missing `render`, `eval`, `node:` builtins, browser globals, `fetch`) before it reaches anyone. Prefer `playtest` over `upload` while iterating: an upload goes live at once and moves every existing install to it.

## Error codes

| Code | Meaning |
|---|---|
| `E_SCOPE_DENIED` | An effect needed a scope this app was not granted |
| `E_INVALID_BLOCKS` | Unknown type/attribute, or over the node/depth/size limits |
| `E_KV_QUOTA` | A `kv.set` / `kv.shared.set` would pass 500 keys or 1 MiB in that area; the detail says which |
| `E_APP_TIMEOUT` / `E_APP_OUT_OF_MEMORY` | The sandbox killed the call |
| `E_APP_FAILED` | The handler threw |
| `E_SCOPE_UNAVAILABLE` | The site has that capability switched off entirely |
| `E_POST_OUT_OF_SCOPE` | Posting somewhere the app was not installed |
| `E_POST_DENIED` | The app's own account may not post there |
| `E_POST_QUOTA` / `E_POST_TOPIC_QUOTA` | The day's posts are spent |
| `E_NOTIFY_DENIED` | Notifying somebody this run is not acting for |
| `E_FLAIR_DENIED` | That flair is not in this node, was not handed to this app, or the `user_id` is not somebody this run is about |
| `E_FLAIR_NOT_MEMBER` | The member has not joined the node; check `api.flair.member()` before declaring |
| `E_FLAIR_NO_NODE` | The install is not inside a node (a site-wide bot) |
| `E_FLAIR_QUOTA` | Too many flair changes for that member today |
| `E_HTTP_DOMAIN_DENIED` | That host is not approved for this app (pending, rejected or revoked) |

## Checklist before upload

- [ ] `render` exported (or, for a service app, `onTrigger`/`onSchedule`/`onFetch`); every handler returns `{ blocks, state, effects }`
- [ ] `ctx.user === null` handled
- [ ] No `fetch`, no `node:` imports, no `window`/`document`/`localStorage`
- [ ] Every attribute value is inside the allowed enumeration
- [ ] `scopes` lists exactly what the effects need — nothing more
- [ ] Anything competitive is decided by the handler, never sent by the client
- [ ] `placement` matches whether the app has shared state
- [ ] `domains` lists exact hostnames only — no wildcards, no scheme, no path
- [ ] The new version reads what the old one stored, or `pin_installs` is set
- [ ] Nothing a bot posts is written in a loop it could feed itself
- [ ] `nodeloc-apps dev` is clean
