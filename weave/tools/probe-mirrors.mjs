import https from 'node:https'
const urls = [
  'https://registry.npmmirror.com/-/binary/git-for-windows/v2.56.1.windows.2/MinGit-2.56.1.2-64-bit.zip',
  'https://registry.npmjs.org/isomorphic-git',
  'https://npmmirror.com/mirrors/git-for-windows/'
]
function head(url) {
  return new Promise((resolve) => {
    const req = https.get(url, { timeout: 20000, headers: { 'user-agent': 'weave' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.destroy()
        return resolve(head(new URL(res.headers.location, url).toString()))
      }
      const len = res.headers['content-length']
      res.destroy()
      resolve(`${res.statusCode} len=${len ?? '?'}`)
    })
    req.on('error', (e) => resolve('ERR ' + e.code))
    req.on('timeout', () => { req.destroy(); resolve('TIMEOUT') })
  })
}
for (const u of urls) console.log(`${await head(u)}  <- ${u}`)
