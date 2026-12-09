#!/usr/bin/env node
// Command line (same actions as the management screen).
//   node src/cli.js preview                               dry run: build and save a preview
//   node src/cli.js apply <previewId> --approved-by "Name"  write an approved preview (dry run must be off)
//   node src/cli.js status                                last sync, last error

import { ConnectorService } from './service.js';
import { summarizePlan } from './sync/plan.js';

const log = (o) => console.error(JSON.stringify({ at: new Date().toISOString(), ...o }));

async function main([cmd, ...args]) {
  const service = new ConnectorService({ log });
  if (cmd === 'status') { console.log(JSON.stringify(await service.state(), null, 2)); return 0; }
  if (cmd === 'preview') {
    const plan = await service.preview({ trigger: 'command line' });
    console.log(`Preview ${plan.runId}:`, summarizePlan(plan));
    for (const c of plan.changes) console.log(`  CHANGE ${c.sku}  ${c.from} -> ${c.to}  ${c.variant.title}`);
    for (const h of plan.held) console.log(`  HOLD   ${h.sku}  ${h.reasons.join(', ')}`);
    for (const p of plan.problems) console.log(`  CHECK  ${p.type} ${p.sku ?? ''}`);
    console.log('Nothing was written.');
    return 0;
  }
  if (cmd === 'apply') {
    const ai = args.indexOf('--approved-by');
    const r = await service.apply(args[0], { approvedBy: ai >= 0 ? args[ai + 1] : null });
    console.log(`Written ${r.applied.length}, failed ${r.failed.length}`);
    for (const f of r.failed) console.log(`  FAILED ${f.sku}: ${f.error}`);
    return r.failed.length ? 2 : 0;
  }
  console.log('Usage: preview | apply <previewId> --approved-by "Name" | status');
  return 1;
}

main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { log({ level: 'error', msg: e.message, details: e.details }); process.exit(1); });
