#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { main } from '../src/cli.js';
main(process.argv.slice(2)).catch(e => { console.error(`nag: ${e.message}`); if (process.env.NAG_DEBUG) console.error(e.stack); process.exit(1); });
