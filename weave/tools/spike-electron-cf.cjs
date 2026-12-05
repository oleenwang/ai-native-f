// 关键实验：Electron 自带的 Chromium（webview）能不能过 Turnstile？
//
// 如果不能 → 融合与 Cloudflare 不可兼得，必须两个浏览器分工
// 如果能   → 窗格内嵌 + AI 驱动同一页面 + Cloudflare，三者同时成立
//
// 全程不挂任何 CDP：主进程直接持有 webContents。

const { app, BrowserWindow } = require('electron')
const path = require('node:path')

const TARGET = process.env.WEAVE_TEST_URL || 'https://www.gsmarena.com/'
const CHALLENGE_RE =
  /just a moment|attention required|checking your browser|verify you are human|请稍候|验证|turnstile|one quick check|cf-browser-verification|challenge-platform/i

const log = (m) => process.stdout.write(`${m}\n`)

app.disableHardwareAcceleration()

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1440,
    height: 960,
    show: true,
    webPreferences: {
      webviewTag: true,
      contextIsolation: true,
      sandbox: true,
    },
  })

  // 用 about:blank + 命令式创建 webview（与正式应用一致）
  await win.loadURL('about:blank')

  const wc = win.webContents
  const webviewId = await wc.executeJavaScript(`
    new Promise((resolve) => {
      const v = document.createElement('webview');
      v.setAttribute('partition', 'persist:cf-test');
      v.style.cssText = 'position:fixed;inset:0;width:100%;height:100%';
      const done = () => {
        try { resolve(v.getWebContentsId()) } catch (e) { resolve(0) }
      };
      v.addEventListener('dom-ready', done, { once: true });
      setTimeout(() => { try { resolve(v.getWebContentsId() || 0) } catch (e) { resolve(0) } }, 20000);
      document.body.appendChild(v);
      v.setAttribute('src', ${JSON.stringify(TARGET)});
    })
  `)

  if (!webviewId) {
    log('FAIL 无法拿到 webview 的 webContentsId')
    app.quit()
    return
  }
  log(`webview webContentsId = ${webviewId}`)

  const guest = require('electron').webContents.fromId(webviewId)
  if (!guest) {
    log('FAIL guest 不存在')
    app.quit()
    return
  }

  const probe = async () => {
    try {
      const value = await guest.executeJavaScript(`(() => {
        const t = document.body ? document.body.innerText : '';
        const h = document.documentElement ? document.documentElement.outerHTML : '';
        return {
          title: document.title,
          url: location.href,
          len: t.length,
          nodes: document.querySelectorAll('*').length,
          challenge: ${CHALLENGE_RE}.test(document.title + ' ' + t.slice(0,1200) + ' ' + h.slice(0,4000)),
          ua: navigator.userAgent,
        };
      })()`)
      return value
    } catch (error) {
      return { error: error.message }
    }
  }

  log(`\n目标：${TARGET}`)
  log(`Electron Chromium：${process.versions.chrome}`)

  let cleared = false
  for (let i = 0; i < 40; i += 1) {
    await new Promise((r) => setTimeout(r, 2000))
    const info = await probe()
    if (info.error) {
      log(`  +${(i + 1) * 2}s  读取失败: ${info.error.slice(0, 80)}`)
      continue
    }
    log(
      `  +${String((i + 1) * 2).padStart(2)}s  挑战=${info.challenge ? '是' : '否'}  ` +
        `正文=${String(info.len).padStart(5)}  节点=${String(info.nodes).padStart(4)}  "${String(info.title).slice(0, 40)}"`,
    )
    if (!info.challenge && info.len > 500) {
      cleared = true
      break
    }
  }

  const final = await probe()
  log('')
  if (cleared) {
    log(`✅ Electron Chromium 通过 Turnstile（正文 ${final.len} 字符）`)
  } else {
    log(`❌ Electron Chromium 未通过（正文 ${final.len} 字符）`)
    log(`   UA: ${final.ua}`)
  }
  log(`\nRESULT ${cleared ? 'PASS' : 'FAIL'}`)

  setTimeout(() => app.quit(), 1500)
})
