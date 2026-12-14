import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { createR2Environment } from './p1315-r2-environment.mjs';
import { assetExtension } from '../../services/recovery-witness/asset-publication.mjs';
import { WitnessClient } from '../../packages/recovery-witness/protocol.mjs';

export async function createAssetEnvironment(owner = randomUUID(), options = {}) {
  const realm = randomUUID();
  const task = process.env.DULI_PUBLICATION_TEST_TASK ?? 'work/tasks/duli-server-s42-20261110';
  const env = await createR2Environment({ realmId: realm, extension: assetExtension(realm, { clock: options.witnessClock }),
    anchorExtension: assetExtension(realm, { rootClock: options.rootClock }), preventRootReinitialize: true,
    temporaryBase: resolve(task, 'tmp') });
  await env.stopWitness();
  const roles = { control: 'asset-decision', coordinator: 'asset-coordinator', coordinatorRecovered: 'asset-business', target: 'asset-gateway' };
  for (const peer of env.configs.witness.identities) {
    peer.owner = owner;
    peer.roles = peer.id === 'control' ? ['control', 'asset-decision'] : [roles[peer.id]];
  }
  await env.startWitness();
  const clients = {
    decision: new WitnessClient(env.configs.adminClient), coordinator: new WitnessClient(env.configs.coordinatorClient),
    business: new WitnessClient(env.configs.recoveredClient), gateway: new WitnessClient(env.configs.targetClient),
  };
  return { ...env, realm, owner, assetClients: clients, scope: { realm, owner } };
}
