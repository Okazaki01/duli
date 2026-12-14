import {createHash,createPublicKey,verify} from 'node:crypto';
import {programEnvelopeSchema,programReleaseSchema,compareProgramVersions,type ProgramTrust,type ProgramEnvelope} from '../../../shared/program-update';

export const programSignatureDomain = Buffer.from('DULI_PROGRAM_RELEASE_V1\0', 'utf8');
export function verifyProgramRelease(raw: unknown, trust: ProgramTrust) {
  const envelope = programEnvelopeSchema.parse(raw);
  if (Buffer.byteLength(JSON.stringify(envelope)) > 32768 || envelope.keyId !== trust.keyId) throw Error('PROGRAM_SIGNATURE_INVALID');
  const publicBytes = Buffer.from(trust.publicKeySpki, 'base64');
  if (createHash('sha256').update(publicBytes).digest('hex') !== trust.keyId) throw Error('PROGRAM_TRUST_INVALID');
  const payload = Buffer.from(envelope.payloadBase64, 'base64url');
  const signature = Buffer.from(envelope.signatureBase64, 'base64url');
  if (payload.length > 16000 || payload.toString('base64url') !== envelope.payloadBase64 || signature.length !== 64 || signature.toString('base64url') !== envelope.signatureBase64) throw Error('PROGRAM_SIGNATURE_INVALID');
  const publicKey = createPublicKey({key: publicBytes, type: 'spki', format: 'der'});
  if (publicKey.asymmetricKeyType !== 'ec' || publicKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1' ||
      !verify('sha256', Buffer.concat([programSignatureDomain, payload]), {key: publicKey, dsaEncoding: 'ieee-p1363'}, signature)) throw Error('PROGRAM_SIGNATURE_INVALID');
  const release = programReleaseSchema.parse(JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(payload)));
  if (compareProgramVersions(release.minimumSourceVersion, release.maximumSourceVersion) > 0) throw Error('PROGRAM_VERSION_INCOMPATIBLE');
  return {envelope,release,manifestHash: createHash('sha256').update(envelope.keyId).update(payload).digest('hex')};
}
export function assertProgramUpgrade(release: ReturnType<typeof verifyProgramRelease>['release'], currentVersion: string) {
  if (compareProgramVersions(release.version, currentVersion) <= 0 || compareProgramVersions(currentVersion, release.minimumSourceVersion) < 0 || compareProgramVersions(currentVersion, release.maximumSourceVersion) > 0) throw Error('PROGRAM_VERSION_INCOMPATIBLE');
}
export function manifestBytes(envelope: ProgramEnvelope) { return Buffer.from(JSON.stringify(envelope), 'utf8'); }
