import { createHash } from 'node:crypto';
const namespace = Buffer.from('10a483651f3b5bfba7d28e20822cb46a', 'hex');
/** RFC 4122 UUIDv5 identifies a submitted question within a single account exam. */
export function accountExamAttemptId(examId: string, version: string, questionId: string) {
  const bytes = createHash('sha1').update(namespace).update(examId + '/' + version + '/' + questionId).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 80; bytes[8] = (bytes[8] & 63) | 128;
  const value = bytes.toString('hex');
  return [value.slice(0, 8), value.slice(8, 12), value.slice(12, 16), value.slice(16, 20), value.slice(20)].join('-');
}
