# nodeloc-apps

在本地开发社区 app，然后发布到论坛。

app 是一个导出若干 handler 的 JS 模块，handler 跑在论坛服务端的沙箱里。这个 CLI 负责本地那一半：登录、打包、在只有你能看见的私有安装上试跑、发布新版本、看日志。


## 安装

需要 **Node.js 22 或更高**。

```bash
npm install -g @nodeloc/apps-cli
```

更新到最新版再跑一次同一条命令。想从源码装：克隆本仓库后在目录里 `npm install -g .`。

## 登录

```bash
nodeloc-apps login --site https://www.nodeloc.com
```

终端打印一个校验码和一个链接。在浏览器里打开，**核对页面上的码和终端里的一致**（不一致就直接关掉，说明这个批准请求不是你发起的），点「批准」，终端自己就拿到了凭据。

凭据存在 `~/.config/nodeloc-apps/credentials.json`，仅本人可读。这把 key 只能发布你自己的 app，站上别的事一件都干不了。再次 `login` 会让上一把立即失效。

在 CI 或没有浏览器的机器上，改用环境变量（在论坛作者页点「生成 key」拿到），它们优先于存下来的凭据：

```bash
export NODELOC_APPS_SITE=https://www.nodeloc.com
export NODELOC_APPS_API_KEY=...
export NODELOC_APPS_API_USERNAME=你的用户名
```

## 用法

```bash
nodeloc-apps init my-game --template counter   # counter | race | bot
cd my-game

nodeloc-apps dev        # 打包 + 静态检查，不上传
nodeloc-apps playtest   # 推到只有你能看见的私有安装，改文件自动重推
nodeloc-apps upload --note "加了排行榜"
nodeloc-apps logs --limit 50
```

| 命令 | 作用 |
|---|---|
| `login --site <url>` | 通过浏览器登录 |
| `whoami` | 当前身份 |
| `logout` | 忘掉本机凭据 |
| `init <slug> [--template counter\|race\|bot]` | 在 `./<slug>` 建项目 |
| `dev` | 打包并检查，不上传 |
| `playtest` | 推到私有安装，监听改动自动重推 |
| `upload [--note "..."]` | 发布新版本：不审核，提交即生效，所有安装（包括已经放进帖子里的）都换到这一版；打印每个外部主机的审批状态 |
| `logs [--limit N]` | 看每次调用的 handler、结果、耗时、错误码 |

`dev` 会把相对 import 内联成单个模块，并提前拦掉服务端一定会拒的写法：缺 `render` 导出（service app 则要求至少有一个 `onTrigger`/`onSchedule`/`onFetch`）、`eval`、`node:` 内建、浏览器全局、`fetch`。

额度：打包后的代码最多 2 MiB（`dev` 和 `upload` 在本地就会拦，0.3.1 起；更早的版本按 512 KB 拦）。键值存储按区算，一个用户的私有区和一个安装的共享区各算各的：每个区最多 500 个键，单个值（JSON）最多 64 KiB，整个区的键和值合计最多 1 MiB。超出时这次调用的改动整批作废，错误码是 `E_INVALID_EFFECT`（单个值太大）或 `E_KV_QUOTA`（键太多，或者这个区满了）。每次调用都会把整个区读进沙箱，代码越大启动也越慢，所以够用就好。

### 给成员发节点的用户标识（0.3.2 起）

节点里每个成员名字旁边可以戴一个「用户标识」。以前标识只有两种发法：成员自选，或者版主手动分配。现在节点主可以把一个标识交给某个 app 发放：成员不能自选，app 按自己的规则给成员戴上（版主照样能手动分配、摘掉）。

节点主这边：节点页 › 管理 › 用户标识，新建或编辑标识，「谁能使用」选「由应用发放」，填上 app 的标识（应用页地址 `/apps/` 后面那一段，要已经发布）。

app 这边：`app.json` 的 `scopes` 加上 `"flair"`（普通权限，不用管理员授予），然后：

| | |
|---|---|
| `await api.flair.list()` | 所在节点里节点主交给这个 app 发的标识，按节点主排的顺序：`[{id, text, color, style, icon}]`。没有就是 `[]` |
| `await api.flair.current()` | 当前成员在这个节点里戴着的标识 `{id, text}`；没登录、不是成员、没戴都是 `null` |
| `await api.flair.member()` | 当前成员是不是这个节点的成员（`true` / `false`） |
| `{ type: "flair.set", flair_id }` | 给当前成员戴上。只能是 `api.flair.list()` 里的标识 |
| `{ type: "flair.clear" }` | 摘掉。只摘这个 app 自己发的那种；成员戴的是别的（版主分配的、自选的）时什么都不做，也不算错 |

「所在节点」由安装的位置决定：放进帖子的 app 是帖子所在的节点，装到节点上的机器人是那个节点。装在全站的机器人没有所在节点，声明了会被拒（`E_FLAIR_NO_NODE`）。对象只能是当前成员；机器人在后台（`onTrigger`）不带 `user_id` 时是触发事件的那个人，带的话只能是这次事件涉及的人。

一次调用最多一条 `flair.set` / `flair.clear`。重复发成员已经戴着的那个是成功的，不占额度；一个 app 一天最多给同一个人换 10 次。平台不发通知，要提示成员就自己加一条 `ui.toast`。

```js
const DAYS = [3, 7, 14, 30, 100, 200, 365];            // 节点主按这个顺序建 7 个标识
export async function onAction(ctx, api) {
  const days = await checkIn(ctx, api);                // 你自己的签到逻辑，天数存在 kv 里
  const effects = [{ type: "kv.set", key: "days", value: days }];
  const flairs = await api.flair.list();
  const earned = flairs[Math.min(DAYS.filter((d) => days >= d).length, flairs.length) - 1];
  const worn = await api.flair.current();
  const member = await api.flair.member();
  if (earned && earned.id !== worn?.id && member) effects.push({ type: "flair.set", flair_id: earned.id });
  return { blocks: screen(days, earned, member), state: null, effects };
}
```

先看 `api.flair.member()` 再声明 `flair.set`：发给还没加入节点的人会被拒（`E_FLAIR_NOT_MEMBER`），而一条被拒整批作废，同一批里的签到也就没存上。不是成员时在界面上提示他先加入节点。

错误码：`E_FLAIR_DENIED`（这个标识不在所在节点里、节点主没有交给这个 app，或者 `user_id` 不是这次调用涉及的人）、`E_FLAIR_NOT_MEMBER`（对方不是节点成员，平台不会替他加入）、`E_FLAIR_NO_NODE`（这个安装不在任何节点里）、`E_FLAIR_QUOTA`（今天给这个人换的次数到上限了）。

`playtest` 的私有安装不在任何节点里：`api.flair.list()` 是 `[]`，声明的 `flair.set` / `flair.clear` 只校验参数、不执行，应答里多一条带 `dry_run: true` 的提示。要看真实效果，发布后放进节点里的帖子。

沙箱没有网络，这一点不会变。要访问外部服务，handler 返回 `http.fetch` effect，由站点代为请求，结果之后作为一次单独的 `onFetch` 调用送回来——只允许 https，只允许管理人员批准过的精确主机名。代码不审核，但 `domains` 里的每个主机都要管理人员逐个批准，批准之前（试玩里也一样）请求会得到 `E_HTTP_DOMAIN_DENIED`；`upload` 和 `playtest` 会打印每个主机的状态（已批准、等批准、没有获批、已撤回）。被拒、撤回的主机再次申请也不会重新排队，请联系管理人员。

## 项目结构

```
my-game/
  app.json        # 平台读的那几个字段
  src/main.js     # 入口
```

```jsonc
{
  "slug": "my-game",
  "name": "My game",       // 或按语言给：{"en": "My game", "zh_CN": "我的游戏"}
  "entry": "src/main.js",
  "scopes": ["kv"],
  "surface": "blocks",     // blocks | webview | service
  "kind": "applet",        // game | applet | bot：目录和侧栏把它放在哪一栏
  "placement": "single",   // single | many
  "triggers": [],          // 唤醒 onTrigger 的站点事件
  "domains": [],           // 允许访问的精确主机名，每个都要管理人员批准
  "pin_installs": false    // true：已经放进帖子里的不换成这一版
}
```

新版本一发布，这个 app 所有的安装（帖子里的、节点上和全站的机器人）都换到新版本，存的数据和设置原样保留，不重跑 `onInstall`。所以新版本要能读旧版本存下的数据；读不了时在这一版的 `app.json` 里写 `"pin_installs": true`：已经放进帖子里的保持原来的版本（重新放一次才换），新放的和机器人安装用新版本。之后的版本去掉这个字段，帖子里的会一起换过来。

`surface: "service"` 是没有界面的 app——机器人。它不渲染，也没有可点的东西：由 `triggers` 里的站点事件唤醒，以自己的账号说话，并且由**管理员**把它装到全站或某个分类上，而不是由成员嵌进帖子里。这类 app 用 `--template bot` 起步。

`kind` 决定 app 在目录和侧栏里的归类：`game` 是打开就玩的游戏，`applet` 是嵌在帖子或节点里的小工具，`bot` 是没有界面的机器人。不写的话，service 记为 bot，其余记为 applet；提交后作者也可以在"你的应用"里改。

`name` 按语言给时，读者在侧栏和目录里看到自己语言的名称，没有对应翻译的看到 `en` 那个（没有 `en` 就用第一个）。它只在第一次 `push` 创建 app 时读取；已有的 app 在"你的应用"里改。

`placement` 值得想清楚：`single` 表示全站只应存在一处（有共享排行榜的都属于此类，因为每个安装的共享区是独立的，放两处等于把榜劈成两半）；`many` 适合投票、倒计时、骰子这类每处一份才合理的东西。

## 让 AI 帮你写 app

`skills/nodeloc-app/` 是一个 [Claude Code skill](https://docs.claude.com/en/docs/claude-code/skills)：把平台的规则（handler 签名、组件表和取值范围、权限对照、什么可信什么不可信）交给 agent，省掉它靠猜和反复试错。

装到个人目录，对所有项目生效：

```bash
mkdir -p ~/.claude/skills && cp -r skills/nodeloc-app ~/.claude/skills/
```

或者只装进某个 app 项目：

```bash
mkdir -p my-game/.claude/skills && cp -r skills/nodeloc-app my-game/.claude/skills/
```

之后在 app 目录里直接说「加个排行榜」就行，agent 会知道分数必须由 handler 决定、共享区只有 handler 写得进去。

## 开发本 CLI

```bash
npm test
```

## License

MIT
