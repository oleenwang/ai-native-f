// Interactive static server for the built prototype.
//
//   node tools/serve.mjs           # http://127.0.0.1:5184/
//   WEAVE_PORT=5200 node tools/serve.mjs

import { startServer } from './static-server.mjs'

const port = Number(process.env.WEAVE_PORT ?? 5184)
const { url } = await startServer({ port })
console.log(`weave prototype served at ${url}`)
