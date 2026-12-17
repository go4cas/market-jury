import { openDb, migrate } from '../db/index.js'
import { config } from './config.js'
import { startServer } from './app.js'
import { createAlpaca } from '../market/alpaca.js'
import { startScheduler } from '../jobs/schedule.js'
import { ensureControls } from '../jobs/experiment.js'

const db = openDb(config.dbPath)
const applied = migrate(db)
if (applied.length) console.log(`Applied migrations: ${applied.join(', ')}`)
// The Coin Flip control Traders join a running experiment the first time this version starts.
if (ensureControls(db, new Date())) console.log('The Coin Flip control Traders joined.')

const steps = { db, now: () => new Date(), alpaca: createAlpaca(config.alpaca) }
const server = startServer({ db, port: config.port, clientDir: config.clientDir, steps })
startScheduler(steps)
console.log(`Market Jury is listening on ${server.url}`)
