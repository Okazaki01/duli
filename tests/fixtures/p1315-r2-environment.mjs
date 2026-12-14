import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WitnessClient } from '../../packages/recovery-witness/protocol.mjs';
import { startWitnessService } from '../../services/recovery-witness/server.mjs';

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const temporaryBase = join(workspace, 'work', 'tasks', 'duli-p1315-r2', 'tmp');

// The CAs and leaf certificates are created locally, never added to OS trust.
// Both services run on loopback in this process: separate logical principals and
// database files are tested, not independent machines or production isolation.
const makeCertificates = String.raw`
from pathlib import Path
from datetime import datetime, timezone, timedelta
import ipaddress, sys
from cryptography import x509
from cryptography.x509.oid import NameOID, ExtendedKeyUsageOID
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
root = Path(sys.argv[1])
now = datetime.now(timezone.utc)
for label in ('anchor', 'witness'):
    ca_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    ca_name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, 'TEST ONLY ' + label + ' CA')])
    ca = (x509.CertificateBuilder().subject_name(ca_name).issuer_name(ca_name)
        .public_key(ca_key.public_key()).serial_number(x509.random_serial_number())
        .not_valid_before(now-timedelta(minutes=5)).not_valid_after(now+timedelta(days=1))
        .add_extension(x509.BasicConstraints(ca=True,path_length=0),critical=True)
        .add_extension(x509.KeyUsage(digital_signature=True,content_commitment=False,key_encipherment=False,
            data_encipherment=False,key_agreement=False,key_cert_sign=True,crl_sign=True,
            encipher_only=False,decipher_only=False),critical=True).sign(ca_key,hashes.SHA256()))
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, 'TEST ONLY ' + label)])
    cert = (x509.CertificateBuilder().subject_name(subject).issuer_name(ca_name)
        .public_key(key.public_key()).serial_number(x509.random_serial_number())
        .not_valid_before(now-timedelta(minutes=5)).not_valid_after(now+timedelta(days=1))
        .add_extension(x509.BasicConstraints(ca=False,path_length=None),critical=True)
        .add_extension(x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address('127.0.0.1'))]),critical=False)
        .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]),critical=False)
        .sign(ca_key,hashes.SHA256()))
    (root / (label + '-ca.pem')).write_bytes(ca.public_bytes(serialization.Encoding.PEM))
    (root / (label + '-tls-cert.pem')).write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    (root / (label + '-tls-key.pem')).write_bytes(key.private_bytes(serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,serialization.NoEncryption()))
`;

/** Start two real HTTPS/SQLite services, with fresh credentials and databases.
 * close() preserves the test tree and only stops services/closes databases.
 * dispose() explicitly removes this fixture's tree after closing its handles.
 * Evidence must be written separately under work/tasks/duli-p1315-r2/evidence.
 */
export async function createR2Environment(options = {}) {
  const base = options.temporaryBase ? resolve(options.temporaryBase) : temporaryBase;
  const taskBase = resolve(workspace, 'work/tasks');
  if (!base.startsWith(taskBase + sep)) throw Error('TEST_DIRECTORY_OUTSIDE_TASKS');
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, 'transport-'));
  let anchorService, witnessService;
  const stopWitness = async () => {
    if (witnessService) { const service = witnessService; witnessService = undefined; await service.close(); }
  };
  const stopAnchor = async () => {
    if (anchorService) { const service = anchorService; anchorService = undefined; await service.close(); }
  };
  const close = async () => {
    try { await stopWitness(); } finally { await stopAnchor(); }
  };
  const dispose = async () => {
    await close();
    await rm(root, { recursive: true, force: true });
  };
  try {
    execFileSync('python', ['-c', makeCertificates, root], { stdio: ['ignore', 'pipe', 'pipe'] });
    const keys = {};
    for (const name of ['anchor', 'witness', 'anchorWriter', 'control', 'coordinator', 'coordinatorRecovered', 'target', 'unknown']) {
      const pair = generateKeyPairSync('ed25519');
      const privateKeyPath = join(root, `${name}-signing-key.pem`);
      const privatePem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' });
      const publicPem = pair.publicKey.export({ type: 'spki', format: 'pem' });
      await writeFile(privateKeyPath, privatePem, { mode: 0o600 });
      keys[name] = { privateKeyPath, publicKey: publicPem };
    }
    const realmId = options.realmId ?? `TEST-ONLY-${randomUUID()}`;
    const audience = { anchor: `anchor-${randomUUID()}`, witness: `witness-${randomUUID()}` };
    const rootTrust = { rootId: audience.anchor, publicKey: keys.anchor.publicKey };
    const paths = {
      anchorDb: join(root, 'anchor.sqlite'), witnessDb: join(root, 'witness.sqlite'),
      anchorCa: join(root, 'anchor-ca.pem'), witnessCa: join(root, 'witness-ca.pem'),
      anchorTlsKey: join(root, 'anchor-tls-key.pem'), anchorTlsCert: join(root, 'anchor-tls-cert.pem'),
      witnessTlsKey: join(root, 'witness-tls-key.pem'), witnessTlsCert: join(root, 'witness-tls-cert.pem'),
    };
    const configs = {
      anchor: {
        kind: 'anchor', realmId, audience: audience.anchor, database: paths.anchorDb, rootTrust,
        privateKeyPath: keys.anchor.privateKeyPath, tlsKeyPath: paths.anchorTlsKey, tlsCertPath: paths.anchorTlsCert,
        identities: [{ id: 'witness-writer', publicKey: keys.anchorWriter.publicKey, roles: ['anchor-writer'] }],
        newRealmInitialization: true, port: 0, bind: '127.0.0.1',
        ...(options.preventRootReinitialize ? { initializationMarkerPath: join(root, 'anchor-created.json') } : {}),
      },
      witness: {
        kind: 'witness', realmId, audience: audience.witness, database: paths.witnessDb, rootTrust,
        privateKeyPath: keys.witness.privateKeyPath, tlsKeyPath: paths.witnessTlsKey, tlsCertPath: paths.witnessTlsCert,
        identities: [
          { id: 'control', publicKey: keys.control.publicKey, roles: ['control'] },
          { id: 'coordinator', publicKey: keys.coordinator.publicKey, roles: ['coordinator'], authority: 'authority-test', owner: 'owner-test', device:'device-test' },
          { id: 'coordinatorRecovered', publicKey: keys.coordinatorRecovered.publicKey, roles: ['coordinator'], authority:'authority-test',owner:'owner-test',device:'recovered-device' },
          { id: 'target', publicKey: keys.target.publicKey, roles: ['target'] },
        ],
        newRealmInitialization: true, port: 0, bind: '127.0.0.1',
      },
    };
    const startAnchor = async (initialize = false) => {
      if (anchorService) return anchorService;
      anchorService = await startWitnessService(configs.anchor, initialize, options.anchorExtension);
      configs.anchor.port = anchorService.address.port;
      return anchorService;
    };
    await startAnchor(true);
    configs.anchorClient = {
      endpoint: `https://127.0.0.1:${configs.anchor.port}/`, audience: audience.anchor,
      principal: 'witness-writer', privateKeyPath: keys.anchorWriter.privateKeyPath,
      serverPublicKey: keys.anchor.publicKey, caPath: paths.anchorCa, timeoutMs: 2000,
    };
    configs.witness.anchor = configs.anchorClient;
    const startWitness = async (initialize = false) => {
      if (witnessService) return witnessService;
      witnessService = await startWitnessService(configs.witness, initialize, options.extension);
      configs.witness.port = witnessService.address.port;
      return witnessService;
    };
    await startWitness(true);
    const witnessClientConfig = name => ({
      endpoint: `https://127.0.0.1:${configs.witness.port}/`, audience: audience.witness,
      principal: name, privateKeyPath: keys[name].privateKeyPath,
      serverPublicKey: keys.witness.publicKey, caPath: paths.witnessCa, timeoutMs: 2000,
    });
    configs.adminClient = witnessClientConfig('control');
    configs.coordinatorClient = witnessClientConfig('coordinator');
    configs.recoveredClient = witnessClientConfig('coordinatorRecovered');
    configs.targetClient = witnessClientConfig('target');
    const clients = {
      anchor: new WitnessClient(configs.anchorClient),
      admin: new WitnessClient(configs.adminClient),
      coordinator: new WitnessClient(configs.coordinatorClient),
      recovered: new WitnessClient(configs.recoveredClient),
      target: new WitnessClient(configs.targetClient),
    };
    return {
      root, realmId, audience, paths, keys, configs, clients,
      admin: clients.admin, client: clients.coordinator,
      isolation: 'TEST_ONLY_SAME_HOST_LOGICAL_SERVICES_NOT_PHYSICAL_INDEPENDENCE',
      get anchor() { return anchorService; }, get witness() { return witnessService; },
      startAnchor, startWitness, stopAnchor, stopWitness, close, dispose,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
