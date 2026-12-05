// Read the MCP bundle template files out of app.asar (plain Node cannot
// traverse the archive; run this with the Electron-provided Node).
const fs = require('node:fs')
const path = require('node:path')

const base = path.join(
  'D:\\deepseek\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-agent-preset\\skills\\dsh-doc\\templates\\mcp',
)

console.log('--- top level ---')
console.log(fs.readdirSync(base).join(', '))

const locale = path.join(base, 'locale')
if (fs.existsSync(locale)) {
  console.log('--- locale ---')
  for (const file of fs.readdirSync(locale)) {
    console.log(`## ${file}`)
    console.log(fs.readFileSync(path.join(locale, file), 'utf8').slice(0, 1500))
  }
}

const icon = path.join(base, 'icon.svg')
if (fs.existsSync(icon)) {
  console.log('--- icon.svg (first 400 chars) ---')
  console.log(fs.readFileSync(icon, 'utf8').slice(0, 400))
}
