import { z } from 'zod';

export const PLATFORM = Object.freeze({ version: '0.1.0', phase: 'P1', examSystem: 'CN_CPA' });
export const SUBJECTS = ['会计', '审计', '财务成本管理', '公司战略与风险管理', '经济法', '税法'] as const;
const email = z.string().trim().toLowerCase().email().max(254);
export const loginSchema = z.object({ email: z.union([email, z.string().trim().toLowerCase().regex(/^[a-z][a-z0-9_-]{2,39}$/)]), password: z.string().min(1).max(128), adminCode: z.string().regex(/^\d{8}$/).optional() }).strict();
export const registerSchema = z.object({ email, password: z.string().min(12).max(128), displayName: z.string().trim().min(1).max(40) }).strict();
export const noteCreateSchema = z.object({ title: z.string().trim().min(1).max(120), body: z.string().max(20000), operationId: z.string().uuid() }).strict();
export const noteUpdateSchema = noteCreateSchema.omit({ operationId: true }).extend({ revision: z.number().int().positive() });
export const uuidSchema = z.string().uuid();
export interface UserView { id: string; email: string; displayName: string }
export interface NoteView { id: string; title: string; body: string; revision: number; updatedAt: string }
export interface ApiError { code: string; message: string; requestId: string }
