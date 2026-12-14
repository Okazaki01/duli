import { readFileSync, statSync } from 'node:fs';
import { z } from 'zod';
import type { RequestHandler } from 'express';

export function recoveryGeneration(env: NodeJS.ProcessEnv) {
  const path = env.DULI_SYNC_GENERATION_FILE;
  if (!path) return undefined;
  const file = statSync(path);
  if (!file.isFile() || file.size > 128 || (process.platform !== 'win32' && (file.mode & 0o022) !== 0)) throw Error('SYNC_GENERATION_FILE_INVALID');
  return z.string().uuid().parse(readFileSync(path, 'utf8').trim()).toLowerCase();
}
export function generationAdmission(generation: string | undefined): RequestHandler {
  return (req, res, next) => {
    if (!generation || ['GET', 'HEAD', 'OPTIONS'].includes(req.method) ||
      /^\/api\/v1\/auth\/(?:login|register|logout|sessions(?:\/[a-f0-9-]+)?)\/?$/i.test(req.path)) return next();
    if (req.get('x-duli-generation') === generation) return next();
    res.setHeader('Connection', 'close');
    res.status(409).json({ code: req.get('x-duli-generation')?'RECOVERY_GENERATION_CHANGED':'CLIENT_UPGRADE_REQUIRED', message: req.get('x-duli-generation')?'账号服务恢复代次不匹配，请重新登录并核对原请求。':'当前客户端缺少恢复代次支持，请升级独砺后连接账号写入功能。' });
    req.resume();
  };
}
