# ai-native-f

**AI-Native 文件管理器 × 内嵌浏览器 × DSH 助手**

把「文件」和「网站」折叠成同一种工作对象,并让 AI 在同一片界面上操作。

---

## 仓库结构

```
weave/          可运行的交互原型（React + Vite + Electron 演进中）
specs/          Weave 的设计文档与开发计划
```

| 文档 | 内容 |
|---|---|
| [specs/weave-development-plan.md](specs/weave-development-plan.md) | **开发计划与 Checklist**（里程碑、任务、DoD、风险） |
| [specs/weave-v0.3-pulse-based-design.md](specs/weave-v0.3-pulse-based-design.md) | 产品形态规划 v0.3 |
| [specs/weave-prototype-spec.md](specs/weave-prototype-spec.md) | 原型规格与交互契约 |
| [specs/ai-native-fusion-product-form.md](specs/ai-native-fusion-product-form.md) | 早期形态探索（含实测数据） |
| [weave/README.md](weave/README.md) | 原型说明与运行方式 |

---

## 快速开始

```bash
cd weave

# 安装依赖（这台机器没有 npm/pnpm，用自带安装器直连 registry）
node tools/install-deps.mjs

# 一条命令：构建 → 起服务 → 35 项端到端验收 → 退出码
node tools/check.mjs

# 或者手动起开发服务器
node tools/serve.mjs     # http://127.0.0.1:5184/
```

---

## 核心设计（三句话）

1. **网站即虚拟目录** —— 网站窗格与文件窗格平级,双击 `.url` 在同一窗格就地打开,`Ctrl+Tab` 互切,各自保留状态。
2. **动作表是唯一入口** —— 菜单、快捷键、命令面板、右键菜单、AI 助手共用一张注册表,新功能登记一次五处可用。
3. **AI 调用的是同一个浏览器** —— 助手执行 `browser.fetch` 时,网站窗格真的导航过去,用户看到的就是 Agent 在看的东西。

---

## 当前状态

| 项 | 状态 |
|---|---|
| 产品原型 | ✅ v0.1.0,35 项自动验收 |
| 技术验证 | 🟡 Playwright / Cloudflare / 依赖安装已验证；Electron / MCP 待验证 |
| 版本控制 | ✅ 已纳管 |

进度以 [开发计划](specs/weave-development-plan.md) 的 Checklist 为准。

---

## 开发环境备忘

项目位于 **`D:\work\ai-native-f`**（C 盘空间紧张，不要放回 C 盘）。

这台机器原本没有 git。仓库用便携版 MinGit 管理，**未加入 PATH**：

```
D:\work\ai-native-f\.tools\mingit\cmd\git.exe
```

建议加入 PATH：

```powershell
$env:PATH = "D:\work\ai-native-f\.tools\mingit\cmd;$env:PATH"
```

同样地，这台机器没有 npm / pnpm 可用，依赖安装走 `weave/tools/install-deps.mjs`（直连 registry 解 tarball，GitHub CDN 不可达时走 npmmirror 镜像）。

### 提交身份

```
oleenwang <oleenwang@users.noreply.github.com>
```

只写在**仓库级** `.git/config` 里：本机 `C:\Users\oleen\.gitconfig` 不可写（用户目录根权限受限），
所以 `git config --global` 会失败。克隆到别的机器时需要自行配置一次：

```powershell
git config user.name  "oleenwang"
git config user.email "oleen.wang@gmail.com"
```

### 远端

仓库：**https://github.com/oleenwang/ai-native-f**（private）

### 本地密钥（.env）

Token 不写进代码、不写进 `.git/config`、不贴进对话。放在仓库根的 `.env` 里：

```powershell
Copy-Item .env.example .env      # 只需一次
notepad .env                      # 填入 GITHUB_TOKEN=ghp_...
```

`.env` 已被 `.gitignore` 排除，`.env.example` 是入库的模板。

填好后：

```powershell
node weave/tools/push.mjs          # 推送当前分支
node weave/tools/create-repo.mjs   # 建仓库并推送（仓库已存在时会复用）
```

环境变量优先级高于 `.env`，所以临时覆盖也行：

```powershell
$env:GITHUB_TOKEN = "ghp_xxx"; node weave/tools/push.mjs
```

**Token 要求**：经典 PAT（classic），勾选 `repo` 权限，`ghp_` 开头共 40 字符。
生成地址 https://github.com/settings/tokens 。用完请撤销。

### 推送：两条通道

```powershell
node weave/tools/push.mjs        # 先试 git 协议，失败自动降级到 API
node weave/tools/push-api.mjs    # 只用 GitHub REST API
```

`push.mjs` 优先走 git；当 git-over-HTTPS 被重置或连不上 443 时，自动改用 REST API
（blobs → tree → commit → ref），两者推送的是同一批内容。

> **已知限制**：API 通道推送后，本地 `refs/remotes/origin/main` 不会前进
>（那个 commit 对象只存在于服务端），所以 `git status` 会显示 `ahead N`。
> 这不代表内容没推上去 —— `push-api.mjs` 结尾会比对**本地 HEAD 的 tree 与远端 commit 的 tree**，
> 一致就说明文件完全相同。等网络允许时跑一次 `git fetch origin` 即可让 ref 归位。

---

## 许可

待定。
