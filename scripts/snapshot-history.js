#!/usr/bin/env node
// Archives the account's labelled audit timeline to
// deployments/<network>-timeline.json so it outlives the ~7-day event
// retention of public RPC nodes. Entries are merged, never dropped; every
// entry keeps its tx hash, so it stays verifiable on any archive explorer.
//
//   node scripts/snapshot-history.js [--network testnet]

import '../sdk/env.js';
import fs from 'node:fs';
import { loadContext, fetchEvents, buildTimeline, loadTimelineArchive, mergeTimelines, timelineArchivePath } from '../sdk/index.js';

const i = process.argv.indexOf('--network');
const network = i > 0 ? process.argv[i + 1] : process.env.GRYPT_NETWORK ?? 'testnet';
const k = loadContext({ network });
const events = await fetchEvents(k.client, { startLedger: k.deployment?.startLedger });
const labels = new Map(events.filter((e) => /agent_?granted/i.test(e.name)).map((e) => [e.data.agent, e.data.policy?.label]));
const live = buildTimeline(events, { agentLabel: (a) => k.keystore.agentLabel(a) ?? labels.get(a) });
const before = loadTimelineArchive(network);
const merged = mergeTimelines(before, live);
fs.writeFileSync(
  timelineArchivePath(network),
  JSON.stringify({ network, contractId: k.client.contractId, updatedAt: new Date().toISOString(), entries: merged }, null, 2) + '\n',
);
console.log(`${merged.length} timeline entries archived (${merged.length - before.length} new) → ${timelineArchivePath(network)}`);
