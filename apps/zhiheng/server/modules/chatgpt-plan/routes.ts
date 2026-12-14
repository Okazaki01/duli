import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { planIssues } from '../../../shared/chatgpt-plan';
import { planErrorCode, type PlanSession } from './session';
import type { gatewayService } from '../model-gateway';

export function registerPlanRoutes(app: FastifyInstance, plan: PlanSession, gateway: ReturnType<typeof gatewayService>) {
  const root = '/api/chatgpt-plan';
  async function action(reply: FastifyReply, work: () => unknown) {
    try { return await work(); }
    catch (e) {
      if (e instanceof z.ZodError) throw e;
      const code = planErrorCode(e);
      return reply.code(409).send({error:code,message:planIssues[code]});
    }
  }
  const id = z.strictObject({id:z.string().uuid()});
  app.get(root, () => plan.state());
  app.post(root+'/start', (req,reply) => action(reply, () => plan.start(id.partial().parse(req.body).id)));
  app.post(root+'/cancel', () => plan.cancel());
  app.post(root+'/select', (req,reply) => action(reply, () => plan.select(id.parse(req.body).id)));
  app.post(root+'/disconnect', (req,reply) => action(reply, () => plan.disconnect(id.parse(req.body).id)));
  app.post(root+'/models', (_req,reply) => action(reply, () => plan.refreshModels()));
  app.post(root+'/welcome', (_req,reply) => action(reply, () => plan.welcome()));
  app.post(root+'/test', async (req,reply) => action(reply, async () => {
    const {modelId,operationId} = z.strictObject({modelId:z.string().uuid(),operationId:z.string().uuid()}).parse(req.body);
    if (!plan.providers().some(p=>p.id===modelId)) throw Error('PLAN_MODEL');
    const result = await gateway.generate(modelId, '请只回复“连接成功”。', undefined, {
      operationId:'chatgpt-plan-test:'+operationId, instruction:'这是用户主动发起的独砺套餐连接测试。',
    });
    return {completed:true,model:result.model,reply:result.text,usage:result.usage};
  }));
}
