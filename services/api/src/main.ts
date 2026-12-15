import "reflect-metadata";
import { createHubRouter } from "./hub/router";
import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  Req,
  Res,
  HttpCode,
  Module,
  Catch,
  ExceptionFilter,
  ArgumentsHost,
  HttpException,
} from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { NestExpressApplication } from "@nestjs/platform-express";
import express, { Request, Response, NextFunction } from "express";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { z, ZodError } from "zod";
import {
  PLATFORM,
  registerSchema,
  loginSchema,
  noteCreateSchema,
  noteUpdateSchema,
  uuidSchema,
} from "../../../packages/contracts/src";
import { Database } from "./database";
import { Identity, fail, hash } from "./identity";
import { Governance } from './governance';
import { CloudFeedback } from './feedback';
import { AccountNotifications } from './notifications';
import { Notes } from "./notes";
import { AccountLearningProfile } from './learning-profile';
import { AccountLearningPlan } from './learning-plan';
import { AccountLearningReading } from './learning-reading';
import { AccountLearningHistory } from './learning-history';
import { AccountWeb } from './account-web';
import { AccountExams } from './account-exams';
import { Objects } from "./objects";
import { startWorker } from "./worker";
import { apiControlScope, apiNetworkPolicy, createControlScopeAdmission, createBodyAdmission } from "./deployment/admission";
import { recoveryGeneration, generationAdmission } from './deployment/generation';
import { AdminWeb } from './admin-web';
import { AssetPublicationPilot, createPilotRouter } from './hub/publication-pilot';
import { PUBLICATION_PART_BYTES } from './hub/publication-upload';
import { AdminLoginCodes } from './admin-login-codes';
import { startAdminControlSocket } from './admin-control-socket';
import { platformKnowledge } from './platform-knowledge';
import { publicKnowledgeCapability } from '../../../packages/contracts/src/platform-knowledge';
import { FRIENDS_CAPABILITY } from '../../../packages/contracts/src/friends';
import { CASE_SIM_CAPABILITY } from '../../../packages/contracts/src/case-sim';
import { SocialFriends } from './friends';
import { CaseSimMultiplayer } from './case-sim';

@Catch()
class Errors implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse<Response>();
    let status = 500,
      code = "INTERNAL_ERROR",
      message = "服务暂时不可用，请稍后重试。";
    if (exception instanceof ZodError) {
      status = 400;
      code = "INVALID_INPUT";
      message = "输入格式不正确，请检查字段和长度。";
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      const body = exception.getResponse();
      if (typeof body === "object") {
        const b = body as any;
        code = b.code ?? "REQUEST_REJECTED";
        message = b.message ?? message;
      }
    } else if ((exception as any)?.type === "entity.too.large") {
      status = 413;
      code = "TOO_LARGE";
      message = "请求超过大小限制。";
    }
    if (status >= 500)
      console.error(
        JSON.stringify({
          component: "api",
          code,
          requestId: response.locals.requestId,
        }),
      );
    response
      .status(status)
      .json({ code, message, requestId: response.locals.requestId });
  }
}

export async function createApplication(options: {
  assetPilot?: (dependencies: { db: Database; identity: Identity; generation: string }) => AssetPublicationPilot;
} = {}) {
  if (options.assetPilot && process.env.NODE_ENV !== 'test') throw Error('ASSET_PILOT_TEST_ONLY');
  const network = apiNetworkPolicy(process.env);
  const controlScope = apiControlScope(process.env);
  let publicKnowledge = platformKnowledge({});
  if(controlScope!=='account-notes'){
    try{publicKnowledge=platformKnowledge(process.env);}
    catch{console.error(JSON.stringify({component:'public-knowledge',code:'PUBLIC_KB_CONFIG_INVALID'}));}
  }
  const generation = recoveryGeneration(process.env);
  const webAdministration = process.env.DULI_WEB_ADMIN === '1';
  const db = new Database(), adminCodes = await AdminLoginCodes.fromEnvironment(db, generation),
    identity = new Identity(db, generation, adminCodes, webAdministration),
    notes = new Notes(db),
    learningProfile = new AccountLearningProfile(db),
    learningPlan = new AccountLearningPlan(db),
    learningReading = new AccountLearningReading(db),
    learningHistory = new AccountLearningHistory(db),
    objects = new Objects(db);
  let webService:AccountWeb|undefined;
  const accountWeb=()=>{if(!generation)fail(503,'ACCOUNT_WEB_UNAVAILABLE','当前服务尚未开放账号学习空间。');return webService??=new AccountWeb(db);};
  const accountExams=new AccountExams(db,()=>new Date(),(publication,answers)=>accountWeb().normalizeExamAnswers(publication,answers),(client,owner,state)=>accountWeb().materializeExam(client,owner,state));
  const governance = new Governance(db, identity, generation);
  if (options.assetPilot && !generation) throw Error('ASSET_PILOT_GENERATION_REQUIRED');
  const assetPilot = options.assetPilot?.({ db, identity, generation: generation! });
  if (assetPilot) {
    identity.setAssetSessionFence((owner, sessionId) => assetPilot.fenceSession(owner, sessionId));
    governance.setAssetAccountFence((user, operationId, credentialRevision, requestHash) => assetPilot.fenceAccount(user, operationId, credentialRevision, requestHash));
  }
  const cloudFeedback = new CloudFeedback(db, generation);
  const notifications = new AccountNotifications(db, generation);
  const socialFriends = new SocialFriends(db);
  const caseSim = new CaseSimMultiplayer(db, socialFriends);
  async function principal(req: Request, required = false) {
    const actor = await identity.authenticate(req), expected = req.get('x-account-id');
    const parsed = z.string().uuid().safeParse(expected);
    if ((required && !expected) || (expected && (!parsed.success || parsed.data.toLowerCase() !== actor.id)))
      fail(409, 'ACCOUNT_CHANGED', '账号已变化，请重新登录并核对当前页面。');
    return actor;
  }
  const expectedOrigin = process.env.PUBLIC_ORIGIN ?? "http://127.0.0.1:4317";
  const planAdmission = createBodyAdmission(2, 'PLAN_CAPACITY_BUSY', '计划交换繁忙，请稍后重试。', { holdForResponse: true });
  const historyAdmission = createBodyAdmission(2, 'HISTORY_CAPACITY_BUSY', '学习历史交换繁忙，请稍后重试。', { holdForResponse: true });
  const webAdmission=createBodyAdmission(2,'WEB_CAPACITY_BUSY','账号学习繁忙，请稍后重试。',{holdForResponse:true});
  const securityAdmission = createBodyAdmission(2, 'SECURITY_CAPACITY_BUSY', '安全核验繁忙，请稍后重试。', { holdForResponse: true });
  const assetPartAdmission = createBodyAdmission(2, 'UPLOAD_CAPACITY_BUSY', '当前上传处理繁忙，请稍后重试。');
  if (
    process.env.NODE_ENV === "production" &&
    !expectedOrigin.startsWith("https://")
  )
    throw new Error("Production requires HTTPS origin");
  @Controller("api/v1")
  class Api {
    @Get("health") async health() {
      await db.privatePool.query("SELECT 1");
      const release = process.env.DULI_RELEASE_ID;
      return { status: "ok", ...PLATFORM, apiProtocol: 'duli-account-v1',
        releaseId: release && /^[a-zA-Z0-9_.-]{1,100}$/.test(release) ? release : 'unversioned',
        controlScope: controlScope ?? 'default-frozen', syncGeneration: generation,
        capabilities: controlScope === 'account-notes' ? ['notes-v1', 'note-exchange-v1', 'note-write-v1'] : ['notes-v1', 'note-exchange-v1', 'note-write-v1', 'learning-profile-v1', 'learning-plan-v1', 'learning-reading-v1', 'learning-history-v1', FRIENDS_CAPABILITY, CASE_SIM_CAPABILITY, ...(publicKnowledge.enabled?[publicKnowledgeCapability]:[]), ...(generation?['learning-sync-v1','account-web-v1','account-exams-v1','account-governance-v1','account-feedback-v1','feedback-projection-v1','account-notifications-v1']:[])] };
    }
    @Get('public-knowledge/catalog') async publicCatalog(@Req() req:Request) {
      await principal(req,true); return publicKnowledge.catalog();
    }
    // === #18 好友系统、隐私、屏蔽与举报 ===
    @Get('social/overview') async socialOverview(@Req() req: Request) { return socialFriends.overview(await principal(req, true)); }
    @Put('social/privacy') async socialPrivacy(@Req() req: Request, @Body() input: unknown) { return socialFriends.updatePrivacy(await principal(req, true), input); }
    @Post('social/lookup') @HttpCode(200) async socialLookup(@Req() req: Request, @Body() input: unknown) { return socialFriends.lookupByPublicId(await principal(req, true), input); }
    @Post('social/requests') @HttpCode(200) async socialSendRequest(@Req() req: Request, @Body() input: unknown) { return socialFriends.sendRequest(await principal(req, true), input); }
    @Post('social/requests/:id/action') @HttpCode(200) async socialActRequest(@Req() req: Request, @Param('id') id: string, @Body() input: unknown) { return socialFriends.actOnRequest(await principal(req, true), uuidSchema.parse(id), input); }
    @Delete('social/friends/:userId') async socialRemoveFriend(@Req() req: Request, @Param('userId') userId: string) { return socialFriends.removeFriend(await principal(req, true), uuidSchema.parse(userId)); }
    @Post('social/blocks') @HttpCode(200) async socialBlock(@Req() req: Request, @Body() input: unknown) { return socialFriends.blockUser(await principal(req, true), input); }
    @Delete('social/blocks/:userId') async socialUnblock(@Req() req: Request, @Param('userId') userId: string) { return socialFriends.unblockUser(await principal(req, true), uuidSchema.parse(userId)); }
    @Post('social/reports') @HttpCode(200) async socialReport(@Req() req: Request, @Body() input: unknown) { return socialFriends.submitReport(await principal(req, true), input); }

    // === #17 联机房间、匹配、权威对局与结算 ===
    @Get('case-sim/state') async caseSimState(@Req() req: Request) { return caseSim.myOnlineState(await principal(req, true)); }
    @Post('case-sim/rooms') @HttpCode(200) async caseSimCreateRoom(@Req() req: Request, @Body() input: unknown) { return caseSim.createRoom(await principal(req, true), input); }
    @Put('case-sim/rooms/:id/config') async caseSimUpdateRoom(@Req() req: Request, @Param('id') id: string, @Body() input: unknown) { return caseSim.updateRoomConfig(await principal(req, true), uuidSchema.parse(id), input); }
    @Post('case-sim/rooms/:id/ready') @HttpCode(200) async caseSimReady(@Req() req: Request, @Param('id') id: string, @Body() input: unknown) { return caseSim.setReady(await principal(req, true), uuidSchema.parse(id), input); }
    @Post('case-sim/rooms/:id/start') @HttpCode(200) async caseSimStart(@Req() req: Request, @Param('id') id: string, @Body() input: unknown) { return caseSim.startRoom(await principal(req, true), uuidSchema.parse(id), input); }
    @Post('case-sim/rooms/:id/stop-backfill') @HttpCode(200) async caseSimStopBackfill(@Req() req: Request, @Param('id') id: string) { return caseSim.stopBackfill(await principal(req, true), uuidSchema.parse(id)); }
    @Post('case-sim/rooms/:id/invites') @HttpCode(200) async caseSimSendInvite(@Req() req: Request, @Param('id') id: string, @Body() input: unknown) { return caseSim.sendRoomInvite(await principal(req, true), uuidSchema.parse(id), input); }
    @Post('case-sim/invites/:id/respond') @HttpCode(200) async caseSimRespondInvite(@Req() req: Request, @Param('id') id: string, @Body() input: unknown) { return caseSim.respondRoomInvite(await principal(req, true), uuidSchema.parse(id), input); }
    @Post('case-sim/rooms/:id/kick') @HttpCode(200) async caseSimKick(@Req() req: Request, @Param('id') id: string, @Body() input: unknown) { return caseSim.kickMember(await principal(req, true), uuidSchema.parse(id), input); }
    @Post('case-sim/rooms/:id/transfer-host') @HttpCode(200) async caseSimTransferHost(@Req() req: Request, @Param('id') id: string, @Body() input: unknown) { return caseSim.transferHost(await principal(req, true), uuidSchema.parse(id), input); }
    @Post('case-sim/rooms/:id/leave') @HttpCode(200) async caseSimLeaveRoom(@Req() req: Request, @Param('id') id: string) { return caseSim.leaveLobbyRoom(await principal(req, true), uuidSchema.parse(id)); }
    @Post('case-sim/rooms/:id/disconnect') @HttpCode(200) async caseSimDisconnect(@Req() req: Request, @Param('id') id: string) { return caseSim.markDisconnected(await principal(req, true), uuidSchema.parse(id)); }
    @Post('case-sim/queue/enqueue') @HttpCode(200) async caseSimEnqueue(@Req() req: Request, @Body() input: unknown) { return caseSim.enqueueMatch(await principal(req, true), input); }
    @Post('case-sim/queue/cancel') @HttpCode(200) async caseSimCancelQueue(@Req() req: Request) { return caseSim.cancelMatchQueue(await principal(req, true)); }
    @Post('case-sim/queue/confirm') @HttpCode(200) async caseSimConfirmSeat(@Req() req: Request, @Body() input: unknown) { return caseSim.confirmMatchSeat(await principal(req, true), input); }
    @Get('case-sim/matches/:id') async caseSimMatch(@Req() req: Request, @Param('id') id: string) {
      const sinceSeq = Math.max(0, Number(req.query.sinceSeq ?? 0) || 0);
      return caseSim.getMatchSnapshot(await principal(req, true), uuidSchema.parse(id), sinceSeq);
    }
    @Post('case-sim/matches/:id/messages') @HttpCode(200) async caseSimMessage(@Req() req: Request, @Param('id') id: string, @Body() input: unknown) { return caseSim.sendMatchMessage(await principal(req, true), uuidSchema.parse(id), input); }
    @Post('case-sim/matches/:id/handover') @HttpCode(200) async caseSimHandover(@Req() req: Request, @Param('id') id: string, @Body() input: unknown) { return caseSim.handoverEvidence(await principal(req, true), uuidSchema.parse(id), input); }
    @Post('case-sim/matches/:id/advance-day') @HttpCode(200) async caseSimAdvanceDay(@Req() req: Request, @Param('id') id: string) { return caseSim.advanceBusinessDay(await principal(req, true), uuidSchema.parse(id)); }
    @Post('case-sim/matches/:id/draft') @HttpCode(200) async caseSimSaveDraft(@Req() req: Request, @Param('id') id: string, @Body() input: unknown) { return caseSim.saveOrSubmitDraft(await principal(req, true), uuidSchema.parse(id), input, false); }
    @Post('case-sim/matches/:id/submit') @HttpCode(200) async caseSimSubmitDraft(@Req() req: Request, @Param('id') id: string, @Body() input: unknown) { return caseSim.saveOrSubmitDraft(await principal(req, true), uuidSchema.parse(id), input, true); }
    @Post('case-sim/matches/:id/review') @HttpCode(200) async caseSimReview(@Req() req: Request, @Param('id') id: string, @Body() input: unknown) { return caseSim.reviewAndSettle(await principal(req, true), uuidSchema.parse(id), input); }
    @Post('case-sim/matches/:id/swap-task') @HttpCode(200) async caseSimSwapTask(@Req() req: Request, @Param('id') id: string, @Body() input: unknown) { return caseSim.swapTaskForProgress(await principal(req, true), uuidSchema.parse(id), input); }
    @Post('case-sim/matches/:id/mute') @HttpCode(200) async caseSimMute(@Req() req: Request, @Param('id') id: string, @Body() input: unknown) {
      const body = z.strictObject({ targetUserId: z.string().uuid(), muted: z.boolean() }).parse(input);
      return caseSim.muteInMatch(await principal(req, true), uuidSchema.parse(id), body.targetUserId, body.muted);
    }
    @Post('case-sim/matches/:id/reconnect') @HttpCode(200) async caseSimReconnect(@Req() req: Request, @Param('id') id: string) {
      const sinceSeq = Math.max(0, Number(req.query.sinceSeq ?? 0) || 0);
      return caseSim.reconnectMatch(await principal(req, true), uuidSchema.parse(id), sinceSeq);
    }
    @Post('case-sim/matches/:id/leave') @HttpCode(200) async caseSimLeaveMatch(@Req() req: Request, @Param('id') id: string) { return caseSim.leaveActiveMatch(await principal(req, true), uuidSchema.parse(id)); }
    @Post('public-knowledge/search') @HttpCode(200) async publicSearch(@Req() req:Request,@Body() input:unknown) {
      await principal(req,true); return publicKnowledge.search(input);
    }
    @Get('feedback/tickets') async feedbackList(@Req() req:Request){return cloudFeedback.list(await principal(req,true),req.query,req.get('x-duli-control-token'));}
    @Get('notifications') async notificationList(@Req() req:Request){return notifications.list(await principal(req,true),req.query);}
    @Put('notifications/:id/read') async notificationRead(@Req() req:Request,@Param('id') id:string,@Body() input:unknown){return notifications.read(await principal(req,true),uuidSchema.parse(id),input);}
    @Get('feedback/tickets/:id/projection') async feedbackProjection(@Req() req:Request,@Param('id') id:string){return cloudFeedback.projection(await principal(req,true),uuidSchema.parse(id),req.query,req.get('x-duli-control-token'));}
    @Get('feedback/tickets/:id') async feedbackDetail(@Req() req:Request,@Param('id') id:string){return cloudFeedback.detail(await principal(req,true),uuidSchema.parse(id),req.query,req.get('x-duli-control-token'));}
    @Get('feedback/operations/:id') async feedbackReceipt(@Req() req:Request,@Param('id') id:string){return cloudFeedback.receipt(await principal(req,true),uuidSchema.parse(id));}
    @Post('feedback/commands') @HttpCode(200) async feedbackCommand(@Req() req:Request,@Body() input:unknown){return cloudFeedback.command(await principal(req,true),input,req.get('x-duli-control-token'));}
    @Get('governance/state') async governanceState(@Req() req: Request) { return governance.state(await principal(req, true), req.get('x-duli-control-token')); }
    @Post('governance/reauth') @HttpCode(200) async governanceReauth(@Req() req: Request, @Body() input: unknown, @Res({ passthrough: true }) res: Response) { return securityAdmission.run(res, async () => governance.reauthenticate(await principal(req, true), input)); }
    @Post('governance/close') @HttpCode(200) async governanceClose(@Req() req: Request) { return governance.close(await principal(req, true), req.get('x-duli-control-token')); }
    @Get('governance/accounts/:id') async governanceAccount(@Req() req: Request, @Param('id') id: string) { return governance.account(await principal(req, true), uuidSchema.parse(id), req.get('x-duli-control-token')); }
    @Post('governance/roles') @HttpCode(200) async governanceRole(@Req() req: Request, @Body() input: unknown) { return governance.role(await principal(req, true), input, req.get('x-duli-control-token')); }
    @Get('governance/operations/:id') async governanceOperation(@Req() req: Request, @Param('id') id: string) { return governance.receipt(await principal(req, true), uuidSchema.parse(id)); }
    @Get('governance/audit') async governanceAudit(@Req() req: Request) { return governance.audit(await principal(req, true), req.query, req.get('x-duli-control-token')); }
    @Post('governance/password') @HttpCode(200) async governancePassword(@Req() req: Request, @Body() input: unknown, @Res({ passthrough: true }) res: Response) {
      return securityAdmission.run(res, async () => {
        const actor = await principal(req, true), result = await governance.password(actor, input, req.get('x-duli-control-token'));
        if (result.status === 'APPLIED') await identity.credentialChanged(actor.id, res);
        return result;
      });
    }
    @Post("auth/register") register(
      @Body() input: unknown,
      @Req() req: Request,
      @Res({ passthrough: true }) res: Response,
    ) {
      return identity.register(registerSchema.parse(input), req, res);
    }
    @Post("auth/login") @HttpCode(200) login(
      @Body() input: unknown,
      @Req() req: Request,
      @Res({ passthrough: true }) res: Response,
    ) {
      return identity.login(loginSchema.parse(input), req, res);
    }
    @Get("auth/me") async me(@Req() req: Request) {
      const { id, email, displayName, csrfToken } =
        await principal(req);
      return { user: { id, email, displayName }, csrfToken };
    }
    @Post("auth/logout") @HttpCode(204) async logout(
      @Req() req: Request,
      @Res({ passthrough: true }) res: Response,
    ) {
      await identity.logout(await principal(req), res);
    }
    @Get("auth/sessions") async sessions(@Req() req: Request) {
      return identity.sessions(await principal(req));
    }
    @Delete("auth/sessions/:id") @HttpCode(204) async revoke(
      @Req() req: Request,
      @Param("id") id: string,
    ) {
      return identity.revoke(
        await principal(req),
        uuidSchema.parse(id),
      );
    }
    @Get("notes") async list(@Req() req: Request) {
      return notes.list((await identity.authenticate(req)).id);
    }
    @Get('notes-page') async notePage(@Req() req: Request) {
      return notes.page((await identity.authenticate(req)).id, req.query);
    }
    @Post('note-writes') @HttpCode(200) async noteWrite(@Req() req: Request, @Body() input: unknown) {
      return notes.write((await identity.authenticate(req)).id,input);
    }
    @Get('note-writes/:id') async noteWriteReceipt(@Req() req: Request, @Param('id') id: string) {
      return notes.writeReceipt((await identity.authenticate(req)).id,uuidSchema.parse(id));
    }
    @Get('note-operations/:id') async noteCreationProof(@Req() req: Request, @Param('id') id: string) {
      return notes.creationProof((await identity.authenticate(req)).id, uuidSchema.parse(id));
    }
    @Get("notes/:id") async get(@Req() req: Request, @Param("id") id: string) {
      return notes.get(
        (await identity.authenticate(req)).id,
        uuidSchema.parse(id),
      );
    }
    @Post("notes") async create(@Req() req: Request, @Body() input: unknown) {
      return notes.create(
        (await identity.authenticate(req)).id,
        noteCreateSchema.parse(input),
      );
    }
    @Put("notes/:id") async update(
      @Req() req: Request,
      @Param("id") id: string,
      @Body() input: unknown,
    ) {
      return notes.update(
        (await identity.authenticate(req)).id,
        uuidSchema.parse(id),
        noteUpdateSchema.parse(input),
      );
    }
    @Delete("notes/:id") @HttpCode(204) async remove(
      @Req() req: Request,
      @Param("id") id: string,
    ) {
      const revision = z.coerce
        .number()
        .int()
        .positive()
        .parse(req.get("if-match"));
      return notes.remove(
        (await identity.authenticate(req)).id,
        uuidSchema.parse(id),
        revision,
      );
    }
    @Get('learning-profile') async accountProfile(@Req() req: Request) {
      return learningProfile.current((await identity.authenticate(req)).id);
    }
    @Get('account-web/state') async webState(@Req()req:Request,@Res({passthrough:true})res:Response){return webAdmission.run(res,async()=>{
      const actor=await principal(req,true),state=await accountWeb().snapshot(actor.id),page=await notes.page(actor.id,{});
      return {...state,notes:page.items.map(item=>({id:item.id,title:item.title,content:item.body,subject:'general',revision:item.revision,updatedAt:item.updatedAt})),accountWeb:{...state.accountWeb,notesCursor:page.nextCursor}};
    });}
    @Get('account-web/notes') async webNotes(@Req()req:Request){if(!generation)fail(503,'ACCOUNT_WEB_UNAVAILABLE','当前服务尚未开放账号学习空间。');const actor=await principal(req,true),page=await notes.page(actor.id,req.query);return{...page,items:page.items.map(item=>({id:item.id,title:item.title,content:item.body,subject:'general',revision:item.revision,updatedAt:item.updatedAt}))};}
    @Post('account-web/mutations') @HttpCode(200) async webMutation(@Req()req:Request,@Body()input:unknown,@Res({passthrough:true})res:Response){return webAdmission.run(res,async()=>accountWeb().mutate((await principal(req,true)).id,input));}
    @Get('account-web/operations/:id') async webOperation(@Req()req:Request,@Param('id')id:string){return accountWeb().receipt((await principal(req,true)).id,uuidSchema.parse(id));}
    @Post('account-web/preview') @HttpCode(200) async webPreview(@Req()req:Request,@Body()input:unknown){return accountWeb().preview((await principal(req,true)).id,input);}
    @Get('account-exams') async listAccountExams(@Req()req:Request){if(!generation)fail(503,'EXAM_GENERATION_REQUIRED','账号模考暂不可用。');return accountExams.list((await principal(req,true)).id,req.query);}
    @Get('account-exams/operations/:id') async accountExamOperation(@Req()req:Request,@Param('id')id:string){return accountExams.receipt((await principal(req,true)).id,uuidSchema.parse(id));}
    @Get('account-exams/:id') async accountExam(@Req()req:Request,@Param('id')id:string){if(!generation)fail(503,'EXAM_GENERATION_REQUIRED','账号模考暂不可用。');return accountExams.current((await principal(req,true)).id,uuidSchema.parse(id));}
    @Post('account-exams/commands') @HttpCode(200) async accountExamCommand(@Req()req:Request,@Body()input:unknown){if(!generation)fail(503,'EXAM_GENERATION_REQUIRED','账号模考暂不可用。');return accountExams.command((await principal(req,true)).id,input);}
    @Get('learning-profile/head') async profileHead(@Req() req: Request) { return learningProfile.head((await identity.authenticate(req)).id); }
    @Get('learning-plan/head') async planHead(@Req() req: Request) { return learningPlan.head((await identity.authenticate(req)).id); }
    @Get('learning-reading/head') async readingHead(@Req() req: Request) { return learningReading.head((await identity.authenticate(req)).id); }
    @Get('learning-history/head') async historyHead(@Req() req: Request) { return learningHistory.head((await identity.authenticate(req)).id); }
    @Get('learning-profile/operations/:id') async profileOperation(@Req() req: Request, @Param('id') id: string) {
      return learningProfile.receipt((await identity.authenticate(req)).id, uuidSchema.parse(id));
    }
    @Put('learning-profile') async saveAccountProfile(@Req() req: Request, @Body() input: unknown) {
      const value = z.object({ operationId: z.string().uuid(), expectedRevision: z.number().int().nonnegative(), document: z.unknown() }).strict().parse(input);
      return learningProfile.write((await identity.authenticate(req)).id, { ...value, kind: 'save' });
    }
    @Delete('learning-profile') async deleteAccountProfile(@Req() req: Request, @Body() input: unknown) {
      const value = z.object({ operationId: z.string().uuid(), expectedRevision: z.number().int().nonnegative() }).strict().parse(input);
      return learningProfile.write((await identity.authenticate(req)).id, { ...value, kind: 'delete' });
    }
    @Get('learning-plan') async accountPlan(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
      return planAdmission.run(res, async () => learningPlan.current((await identity.authenticate(req)).id));
    }
    @Get('learning-reading') async accountReading(@Req() req: Request) {
      return learningReading.current((await identity.authenticate(req)).id);
    }
    @Get('learning-history') async accountHistory(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
      return historyAdmission.run(res, async () => learningHistory.current((await identity.authenticate(req)).id));
    }
    @Get('learning-history/operations/:id') async historyOperation(@Req() req: Request, @Param('id') id: string) {
      return learningHistory.receipt((await identity.authenticate(req)).id, uuidSchema.parse(id));
    }
    @Put('learning-history') async saveAccountHistory(@Req() req: Request, @Body() input: unknown, @Res({ passthrough: true }) res: Response) {
      return historyAdmission.run(res, async () => {
        const value = z.strictObject({ operationId: z.string().uuid(), expectedRevision: z.number().int().nonnegative(), document: z.unknown() }).parse(input);
        return learningHistory.write((await identity.authenticate(req)).id, { ...value, kind: 'save' });
      });
    }
    @Delete('learning-history') async deleteAccountHistory(@Req() req: Request, @Body() input: unknown) {
      const value = z.strictObject({ operationId: z.string().uuid(), expectedRevision: z.number().int().nonnegative() }).parse(input);
      return learningHistory.write((await identity.authenticate(req)).id, { ...value, kind: 'delete' });
    }
    @Get('learning-reading/operations/:id') async readingOperation(@Req() req: Request, @Param('id') id: string) {
      return learningReading.receipt((await identity.authenticate(req)).id, uuidSchema.parse(id));
    }
    @Put('learning-reading') async saveAccountReading(@Req() req: Request, @Body() input: unknown) {
      const value = z.strictObject({ operationId: z.string().uuid(), expectedRevision: z.number().int().nonnegative(), document: z.unknown() }).parse(input);
      return learningReading.write((await identity.authenticate(req)).id, { ...value, kind: 'save' });
    }
    @Delete('learning-reading') async deleteAccountReading(@Req() req: Request, @Body() input: unknown) {
      const value = z.strictObject({ operationId: z.string().uuid(), expectedRevision: z.number().int().nonnegative() }).parse(input);
      return learningReading.write((await identity.authenticate(req)).id, { ...value, kind: 'delete' });
    }
    @Get('learning-plan/operations/:id') async planOperation(@Req() req: Request, @Param('id') id: string) {
      return learningPlan.receipt((await identity.authenticate(req)).id, uuidSchema.parse(id));
    }
    @Put('learning-plan') async saveAccountPlan(@Req() req: Request, @Body() input: unknown, @Res({ passthrough: true }) res: Response) {
      return planAdmission.run(res, async () => {
        const value = z.object({ operationId: z.string().uuid(), expectedRevision: z.number().int().nonnegative(), document: z.unknown() }).strict().parse(input);
        return learningPlan.write((await identity.authenticate(req)).id, { ...value, kind: 'save' });
      });
    }
    @Delete('learning-plan') async deleteAccountPlan(@Req() req: Request, @Body() input: unknown) {
      const value = z.object({ operationId: z.string().uuid(), expectedRevision: z.number().int().nonnegative() }).strict().parse(input);
      return learningPlan.write((await identity.authenticate(req)).id, { ...value, kind: 'delete' });
    }
    @Post("objects") async upload(@Req() req: Request, @Body() input: unknown) {
      const user = await identity.authenticate(req);
      const body = z
        .object({
          filename: z
            .string()
            .min(1)
            .max(80)
            .regex(/^[^\\/\r\n]+$/),
          content: z.string().max(500000),
        })
        .strict()
        .parse(input);
      return objects.put(user.id, body.filename, body.content);
    }
    @Get("objects/:id") async download(
      @Req() req: Request,
      @Param("id") id: string,
      @Res() res: Response,
    ) {
      const result = await objects.get(
        (await identity.authenticate(req)).id,
        uuidSchema.parse(id),
      );
      res
        .type("text/plain")
        .setHeader(
          "Content-Disposition",
          `attachment; filename*=UTF-8''${encodeURIComponent(result.filename)}`,
        );
      res.send(result.bytes);
    }
  }
  @Module({ controllers: [Api] })
  class AppModule {}
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: false,
    bodyParser: false,
  });
  if (network.trustedProxyAddresses.length)
    app.set('trust proxy', network.trustedProxyAddresses);
  app.use((req: Request, res: Response, next: NextFunction) => {
    res.locals.requestId = randomUUID();
    res.setHeader("X-Request-Id", res.locals.requestId);
    if (req.path.startsWith("/api/"))
      res.setHeader("Cache-Control", "no-store");
    next();
  });
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", "data:"],
          connectSrc: ["'self'"],
          objectSrc: ["'none'"],
          frameAncestors: ["'none'"],
          upgradeInsecureRequests:
            process.env.NODE_ENV === "production" ? [] : null,
        },
      },
      strictTransportSecurity: process.env.NODE_ENV === "production",
    }),
  );
  if (controlScope) {
    const admission = createControlScopeAdmission(controlScope, publicKnowledge.enabled);
    app.use((req: Request, res: Response, next: NextFunction) => {
      const path = req.path.toLowerCase();
      if (assetPilot && (path === '/api/v1/asset-pilot' || path.startsWith('/api/v1/asset-pilot/'))) return next();
      admission(req, res, next);
    });
  }
  app.use(generationAdmission(generation));
  app.use(cookieParser());
  const rate = new Map<string, { count: number; until: number }>();
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      if (req.get("origin") !== expectedOrigin) {
        res
          .status(403)
          .json({
            code: "ORIGIN_REJECTED",
            message: "请求来源不被允许。",
            requestId: res.locals.requestId,
          });
        return;
      }
      if (
        !(
          req.method === "PUT" &&
          /^\/api\/v2\/hub\/imports\/[a-f0-9-]+\/parts\/\d+$/.test(req.path) &&
          req.is("application/octet-stream")
        ) && !(
          !!assetPilot && req.method === 'PUT' &&
          /^\/api\/v1\/asset-pilot\/imports\/[a-f0-9-]+\/parts\/\d+\/?$/i.test(req.path) &&
          req.is('application/octet-stream')
        ) &&
        !req.is("application/json") &&
        (Number(req.get("content-length") ?? 0) > 0 ||
          req.get("transfer-encoding"))
      ) {
        res
          .status(415)
          .json({
            code: "CONTENT_TYPE",
            message: "请使用JSON请求。",
            requestId: res.locals.requestId,
          });
        return;
      }
    }
    const normalizedPath = req.path.toLowerCase().replace(/\/+$/, '');
    if (['/api/v1/auth/login', '/api/v1/auth/register', '/api/v1/governance/reauth'].includes(normalizedPath)) {
      const now = Date.now(),
        key = (req.ip ?? 'unknown') + (normalizedPath === '/api/v1/governance/reauth' ? '|reauth|' + hash(String(req.cookies?.[identity.cookieName] ?? 'anonymous')) : '|login');
      for (const [k, v] of rate) if (v.until < now) rate.delete(k);
      const v = rate.get(key) ?? { count: 0, until: now + 15 * 60 * 1000 };
      v.count++;
      rate.set(key, v);
      if (v.count > 30 || rate.size > 10000) {
        res.setHeader("Retry-After", "900");
        res
          .status(429)
          .json({
            code: "RATE_LIMIT",
            message: "尝试次数较多，请稍后再试。",
            requestId: res.locals.requestId,
          });
        return;
      }
    }
    next();
  });
  const planParser = express.json({ limit: '9mb' });
  const securityParser = express.json({ limit: '8kb' });
  const largeDocuments: Record<string, { admission: typeof planAdmission; principalKey: string; leaseCode: string; methods:string[]; parser?: ReturnType<typeof express.json> }> = {
    '/api/v1/governance/reauth': { admission: securityAdmission, principalKey: 'securityPrincipal', leaseCode: 'SECURITY_CAPACITY_LEASE_INVALID', methods: ['POST'], parser: securityParser },
    '/api/v1/governance/password': { admission: securityAdmission, principalKey: 'securityPrincipal', leaseCode: 'SECURITY_CAPACITY_LEASE_INVALID', methods: ['POST'], parser: securityParser },
    '/api/v1/learning-plan': { admission: planAdmission, principalKey: 'planPrincipal', leaseCode: 'PLAN_CAPACITY_LEASE_INVALID',methods:['GET','HEAD','PUT'] },
    '/api/v1/learning-history': { admission: historyAdmission, principalKey: 'historyPrincipal', leaseCode: 'HISTORY_CAPACITY_LEASE_INVALID',methods:['GET','HEAD','PUT'] },
    '/api/v1/account-web/state':{admission:webAdmission,principalKey:'webPrincipal',leaseCode:'WEB_CAPACITY_LEASE_INVALID',methods:['GET','HEAD']},
    '/api/v1/account-web/mutations':{admission:webAdmission,principalKey:'webPrincipal',leaseCode:'WEB_CAPACITY_LEASE_INVALID',methods:['POST']},
  };
  app.use((req: Request, res: Response, next: NextFunction) => {
    const entry = largeDocuments[req.path.toLowerCase().replace(/\/$/, '')];
    if (!entry || !entry.methods.includes(req.method)) return next();
    void principal(req).then(actor => {
      res.locals[entry.principalKey] = actor;
      entry.admission.gate(req, res, error => {
        if (error) next(error);
        else if (req.method === 'PUT'||req.method==='POST') (entry.parser ?? planParser)(req, res, next);
        else next();
      });
    }).catch(error => {
      if (error instanceof HttpException) res.status(error.getStatus()).json(error.getResponse());
      else res.status(503).json({ code: 'AUTH_UNAVAILABLE', message: '身份校验暂不可用。' });
    });
  });
  const assetPartParser = express.raw({ type: 'application/octet-stream', limit: PUBLICATION_PART_BYTES });
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (!assetPilot || req.method !== 'PUT' ||
        !/^\/api\/v1\/asset-pilot\/imports\/[a-f0-9-]+\/parts\/\d+\/?$/i.test(req.path)) return next();
    void principal(req, true).then(actor => {
      res.locals.assetPartPrincipal = actor;
      assetPartAdmission.gate(req, res, error => {
        if (error) next(error);
        else assetPartParser(req, res, next);
      });
    }).catch(error => {
      if (error instanceof HttpException) res.status(error.getStatus()).json(error.getResponse());
      else res.status(503).json({ code: 'AUTH_UNAVAILABLE', message: '身份校验暂不可用。' });
      req.resume();
    });
  });
  app.use(express.json({ limit: "600kb" }));
  app.use(
    "/api/v1",
    async (req: Request, res: Response, next: NextFunction) => {
      if (req.aborted || res.destroyed || res.writableEnded) return;
      if (new Set(["/health", "/auth/login", "/auth/register"]).has(req.path.toLowerCase().replace(/\/+$/, ''))) {
        next();
        return;
      }
      if (assetPilot && req.method === 'PUT' &&
          /^\/asset-pilot\/imports\/[a-f0-9-]+\/parts\/\d+\/?$/i.test(req.path)) {
        if (!res.locals.assetPartPrincipal || !assetPartAdmission.owns(res)) {
          res.status(503).json({ code: 'UPLOAD_CAPACITY_LEASE_INVALID', message: '上传处理状态已失效，请重试。' });
          return;
        }
        db.withPrincipal(res.locals.assetPartPrincipal, () => next());
        return;
      }
      const entry = largeDocuments['/api/v1' + req.path.toLowerCase().replace(/\/$/, '')];
      if (entry && entry.methods.includes(req.method)) {
        // Fresh authentication is repeated inside planAdmission.run by the
        // controller. Keep the parsed-body handoff free of database waits.
        if (!res.locals[entry.principalKey] || !entry.admission.owns(res)) {
          res.status(503).json({ code: entry.leaseCode, message: '学习数据交换状态已失效，请重试。' });
          return;
        }
        db.withPrincipal(res.locals[entry.principalKey], () => next());
        return;
      }
      try {
        const p = await principal(req);
        db.withPrincipal(p, () => next());
      } catch (e) {
        if (e instanceof HttpException)
          res.status(e.getStatus()).json(e.getResponse());
        else
          res
            .status(503)
            .json({ code: "AUTH_UNAVAILABLE", message: "身份校验暂不可用。" });
      }
    },
  );
  if (assetPilot) app.use('/api/v1/asset-pilot', createPilotRouter(assetPilot, req => principal(req, true), assetPartAdmission));
  const hub = createHubRouter(db, identity, {
    enableAssetReconciliation: controlScope === undefined,
  });
  app.use("/api/v2/hub", hub.router);
  app.useGlobalFilters(new Errors());
  const web = resolve(
    process.env.WEB_DIRECTORY ?? "work/tasks/p1-implementation/cache/web",
  );
  app.use(express.static(web, { index: "index.html", dotfiles: "deny" }));
  app.use('/learn',express.static(resolve(web,'learn'),{index:'index.html',dotfiles:'deny'}));
  try {
    await app.init();
  } catch (error) {
    await app.close();
    await db.close();
    throw error;
  }
  const stopWorker =
    process.env.DISABLE_WORKER === "1"
      ? async () => {}
      : startWorker(db.worker);
  if(controlScope==='account-learning'&&generation)cloudFeedback.startMaintenance();
  let adminSocket: Awaited<ReturnType<typeof startAdminControlSocket>> | undefined;
  if (process.env.DULI_ADMIN_CONTROL_SOCKET) {
    const webAdmin = webAdministration ? new AdminWeb(db, identity, adminCodes.bootId) : undefined;
    try { adminSocket = await startAdminControlSocket(adminCodes, process.env.DULI_ADMIN_CONTROL_SOCKET, webAdmin); }
    catch { console.error('ADMIN_CONTROL_UNAVAILABLE'); }
  }
  return {
    app,
    db,
    bindAddress: network.bindAddress,
    close: async () => {
      if (adminSocket) await new Promise<void>(resolve => adminSocket!.close(() => resolve()));
      await cloudFeedback.close();
      await stopWorker();
      await hub.close();
      await app.close();
      await db.close();
    },
  };
}
if (require.main === module) {
  createApplication()
    .then(async (runtime) => {
      let closing = false;
      const close = async () => {
        if (closing) return;
        closing = true;
        await runtime.close();
        process.exit(0);
      };
      process.on("SIGINT", close);
      process.on("SIGTERM", close);
      process.on("message", (message) => {
        if (message === "shutdown") void close();
      });
      try {
        await runtime.app.listen(Number(process.env.PORT ?? 4317), runtime.bindAddress);
      } catch {
        closing = true;
        await runtime.close();
        throw new Error("API port is unavailable");
      }
      console.log(
        JSON.stringify({
          status: "ready",
          phase: "P1",
          url: process.env.PUBLIC_ORIGIN ?? "http://127.0.0.1:4317",
        }),
      );
    })
    .catch(() => {
      console.error(
        "API_START_FAILED: check configuration and database readiness",
      );
      process.exitCode = 1;
      if (process.connected) process.disconnect?.();
    });
}
