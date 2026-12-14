import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { startWitnessService } from '../recovery-witness/server.mjs';
import { assetExtension } from '../recovery-witness/asset-publication.mjs';

export function startPublicationWitness(config, initialize = false) {
  return startWitnessService(config, initialize, assetExtension(config.realmId));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = JSON.parse(readFileSync(process.argv[2], 'utf8'));
  const service = await startPublicationWitness(config, process.argv.includes('--initialize-new'));
  console.log(JSON.stringify({ ready: true, kind: 'asset-publication-witness', port: service.address.port, productionReady: false }));
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void service.close().then(() => process.exit(0)); });
}
