// Diagnose GitHub token auth without ever printing the secret.
//
// Tries the header forms GitHub accepts and reports only status codes plus
// non-sensitive token metadata (length, prefix).

const token = process.env.GITHUB_TOKEN
if (!token) {
  console.error('GITHUB_TOKEN is not set')
  process.exit(1)
}

console.log(`token length: ${token.length}`)
console.log(`token prefix: ${token.slice(0, 4)}…`)
console.log(`has whitespace: ${/\s/.test(token)}`)
console.log(`prefix matches known PAT formats: ${/^(ghp_|github_pat_|gho_|ghs_)/.test(token)}`)

const forms = [
  ['Bearer', `Bearer ${token}`],
  ['token ', `token ${token}`],
]

for (const [label, authorization] of forms) {
  for (const endpoint of ['/user', '/rate_limit']) {
    try {
      const response = await fetch(`https://api.github.com${endpoint}`, {
        headers: {
          authorization,
          accept: 'application/vnd.github+json',
          'user-agent': 'weave-token-diagnose',
        },
      })
      const text = await response.text()
      const snippet = text.replace(/"token":"[^"]*"/g, '"token":"<redacted>"').slice(0, 160)
      console.log(`[${label}] ${endpoint} -> ${response.status} ${snippet}`)
      if (response.ok && endpoint === '/user') {
        const body = JSON.parse(text)
        console.log(`  authenticated as: ${body.login}`)
      }
    } catch (error) {
      console.log(`[${label}] ${endpoint} -> network error: ${error.message}`)
    }
  }
}
