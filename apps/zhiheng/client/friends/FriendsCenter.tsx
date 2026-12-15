import React, { useCallback, useContext, useEffect, useState } from "react";
import {
  Ban,
  Check,
  Copy,
  Eye,
  EyeOff,
  RefreshCw,
  Search,
  Send,
  ShieldAlert,
  UserMinus,
  UserPlus,
  Users,
  X,
} from "lucide-react";
import { api, WorkspaceContext } from "../workspace";
import type { SocialOverview } from "../../../../packages/contracts/src/friends";
import "./friends.css";

type LookupResult =
  | { found: false; message: string }
  | {
      found: true;
      account: {
        userId: string;
        publicId: string;
        displayName: string;
        avatarSeed: string;
        alreadyFriend: boolean;
      };
    };

const PRESENCE_LABEL: Record<string, string> = {
  online: "在线",
  in_match: "对局中",
  matching: "匹配中",
  offline: "离线",
  hidden: "状态不可见",
};

export default function FriendsCenter() {
  const workspace = useContext(WorkspaceContext);
  const [tab, setTab] = useState<"friends" | "requests" | "invites" | "safety">("friends");
  const [overview, setOverview] = useState<SocialOverview | null>(null);
  const [onlineRoom, setOnlineRoom] = useState<{ id: string; configVersion: number; stage: string; isHost: boolean; emptyCount: number } | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [needLogin, setNeedLogin] = useState(false);

  const [searchId, setSearchId] = useState("");
  const [lookupResult, setLookupResult] = useState<LookupResult | null>(null);
  const [requestNote, setRequestNote] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setErr(null);
    setNeedLogin(false);
    try {
      const data = await api<SocialOverview>("/friends/overview");
      setOverview(data);
      try {
        const online = await api<{ room: { id: string; configVersion: number; stage: string; isHost: boolean; emptyCount: number } | null }>("/case-sim/online/state");
        setOnlineRoom(online.room);
      } catch {
        setOnlineRoom(null);
      }
    } catch (e: any) {
      if (e?.status === 401 || e?.code === "ACCOUNT_LOGIN_REQUIRED") {
        setNeedLogin(true);
      } else {
        setErr(e?.message ?? "好友服务暂时不可用。");
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const onAcc = () => void load();
    window.addEventListener("duli-account-changed", onAcc);
    return () => window.removeEventListener("duli-account-changed", onAcc);
  }, [load]);

  async function copyPublicId() {
    if (!overview) return;
    try {
      await navigator.clipboard.writeText(overview.me.publicId);
      workspace?.setToast(`已复制你的公开独砺 ID：${overview.me.publicId}`);
    } catch {
      workspace?.setToast(`请手动复制：${overview.me.publicId}`);
    }
  }

  async function updatePrivacy(patch: Partial<SocialOverview["me"]["privacy"]>) {
    setBusy(true);
    try {
      await api("/friends/privacy", "PUT", patch);
      workspace?.setToast("隐私与在线偏好已保存");
      await load();
    } catch (e: any) {
      workspace?.setToast(e?.message ?? "更新隐私设置失败");
    } finally {
      setBusy(false);
    }
  }

  async function handleLookup(e: React.FormEvent) {
    e.preventDefault();
    if (!searchId.trim()) return;
    setBusy(true);
    setLookupResult(null);
    try {
      const res = await api<LookupResult>("/friends/lookup", "POST", {
        publicId: searchId.trim().toUpperCase(),
      });
      setLookupResult(res);
    } catch (errObj: any) {
      setLookupResult({ found: false, message: errObj?.message ?? "请输入完整独砺 ID（例如 DULI-XXXXXXXX）。" });
    } finally {
      setBusy(false);
    }
  }

  async function sendRequest(publicId: string) {
    setBusy(true);
    try {
      const res = await api<{ status: string; message?: string }>("/friends/requests", "POST", {
        targetPublicId: publicId,
        note: requestNote.trim(),
        operationId: crypto.randomUUID(),
      });
      workspace?.setToast(res.message ?? "好友申请已发送，等待对方确认");
      setRequestNote("");
      setLookupResult(null);
      await load();
    } catch (e: any) {
      workspace?.setToast(e?.message ?? "发送好友申请失败");
    } finally {
      setBusy(false);
    }
  }

  async function actRequest(id: string, action: "accept" | "reject" | "withdraw") {
    setBusy(true);
    try {
      await api(`/friends/requests/${id}/action`, "POST", {
        action,
        operationId: crypto.randomUUID(),
      });
      workspace?.setToast(
        action === "accept" ? "已添加为好友" : action === "reject" ? "已拒绝该申请" : "已撤回好友申请",
      );
      await load();
    } catch (e: any) {
      workspace?.setToast(e?.message ?? "处理申请失败");
    } finally {
      setBusy(false);
    }
  }

  async function removeFriend(userId: string, name: string) {
    if (!window.confirm(`确认删除好友「${name}」？删除后双方关系与待处理房间邀请将同步撤销。`)) return;
    setBusy(true);
    try {
      await api(`/friends/${userId}`, "DELETE");
      workspace?.setToast(`已删除好友 ${name}`);
      await load();
    } catch (e: any) {
      workspace?.setToast(e?.message ?? "删除好友失败");
    } finally {
      setBusy(false);
    }
  }

  async function blockUser(userId: string, name: string) {
    if (!window.confirm(`确认拉黑「${name}」？拉黑将解除好友、撤销邀请，并阻止后续同房与匹配。`)) return;
    setBusy(true);
    try {
      await api("/friends/blocks", "POST", { targetUserId: userId, confirmLeaveRoom: false });
      workspace?.setToast(`已拉黑 ${name}`);
      await load();
    } catch (e: any) {
      if (e?.code === "BLOCK_CONFIRM_LEAVE_ROOM") {
        if (window.confirm(e.message)) {
          await api("/friends/blocks", "POST", { targetUserId: userId, confirmLeaveRoom: true });
          workspace?.setToast(`已拉黑 ${name} 并无损离开原大厅`);
          await load();
        }
      } else {
        workspace?.setToast(e?.message ?? "拉黑操作失败");
      }
    } finally {
      setBusy(false);
    }
  }

  async function unblockUser(userId: string) {
    setBusy(true);
    try {
      await api(`/friends/blocks/${userId}`, "DELETE");
      workspace?.setToast("已移出屏蔽名单");
      await load();
    } catch (e: any) {
      workspace?.setToast(e?.message ?? "解除屏蔽失败");
    } finally {
      setBusy(false);
    }
  }

  async function inviteToMyRoom(targetUserId: string, name: string) {
    if (!onlineRoom || !onlineRoom.isHost || onlineRoom.stage !== "lobby") {
      workspace?.setToast("请先在「AI 导师 → 案例模拟 → 联机协作」创建一个待开局房间。");
      return;
    }
    setBusy(true);
    try {
      await api(`/case-sim/online/rooms/${onlineRoom.id}/invites`, "POST", {
        targetUserId,
        expectedConfigVersion: onlineRoom.configVersion,
        operationId: crypto.randomUUID(),
      });
      workspace?.setToast(`已向 ${name} 发送房间邀请（5 分钟有效，不占席位）`);
      await load();
    } catch (e: any) {
      workspace?.setToast(e?.message ?? "发送房间邀请失败");
    } finally {
      setBusy(false);
    }
  }

  async function respondInvite(inviteId: string, action: "accept" | "reject") {
    setBusy(true);
    try {
      await api(`/case-sim/online/invites/${inviteId}/respond`, "POST", {
        action,
        operationId: crypto.randomUUID(),
      });
      if (action === "accept") {
        workspace?.setToast("已进入好友房间大厅，请选择岗位并点击准备");
        workspace?.go("case-sim");
      } else {
        workspace?.setToast("已拒绝该房间邀请");
        await load();
      }
    } catch (e: any) {
      if (e?.code === "INVITE_CONFIRM_LEAVE_QUEUE" && window.confirm(e.message)) {
        await api(`/case-sim/online/invites/${inviteId}/respond`, "POST", {
          action: "accept",
          confirmLeaveQueue: true,
          operationId: crypto.randomUUID(),
        });
        workspace?.setToast("已退出原排队并加入好友房间大厅");
        workspace?.go("case-sim");
      } else {
        workspace?.setToast(e?.message ?? "处理邀请失败");
        await load();
      }
    } finally {
      setBusy(false);
    }
  }

  if (loading) {
    return (
      <section className="friends-page">
        <p role="status">正在连接独砺好友服务…</p>
      </section>
    );
  }

  if (needLogin) {
    return (
      <section className="friends-page">
        <div className="friends-hero">
          <div>
            <h1>
              <Users size={22} style={{ verticalAlign: "-4px", marginRight: 8 }} />
              独砺好友与房间邀请
            </h1>
            <p className="muted">
              好友关系跨设备保存，用于联机企业案例协作邀请。本机单人学习与单人情景模拟无需登录。
            </p>
          </div>
          <button type="button" className="primary" onClick={() => workspace?.go("account")}>
            前往「账号与设备」登录
          </button>
        </div>
        <div className="friends-notice">
          提示：登录后即可查看你的公开独砺 ID、按完整 ID 添加真人好友、设置隐身/防打扰，并直接邀请好友进入联机案例房间。案例中的出纳、厂长和亲属属于剧情 NPC，只保留在对应卷宗中，不会进入好友列表。
        </div>
      </section>
    );
  }

  if (err || !overview) {
    return (
      <section className="friends-page">
        <div className="friends-hero">
          <div>
            <h1>好友</h1>
            <p className="muted">{err ?? "暂时无法读取好友信息。"}</p>
          </div>
          <button type="button" className="secondary" onClick={() => void load()}>
            <RefreshCw size={15} /> 重新加载
          </button>
        </div>
      </section>
    );
  }

  const pendingIncoming = overview.incomingRequests.length;
  const pendingInvites = overview.invitations.filter((i) => i.direction === "incoming" && i.status === "pending").length;

  return (
    <section className="friends-page">
      <header className="friends-hero">
        <div>
          <h1>
            <Users size={22} style={{ verticalAlign: "-4px", marginRight: 8 }} />
            独砺好友
          </h1>
          <p className="muted">
            跨局保留的真人协作名单 · 私人学习章节、错题、草稿与经营资金始终仅本人可见
          </p>
        </div>
        <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
          <span className="friends-id-pill">
            我的独砺 ID：{overview.me.publicId}
            <button
              type="button"
              className="icon-button"
              aria-label="复制独砺 ID"
              title="复制公开独砺 ID"
              onClick={copyPublicId}
            >
              <Copy size={14} />
            </button>
          </span>
          <button type="button" className="secondary" onClick={() => void load()} disabled={busy}>
            <RefreshCw size={14} /> 刷新
          </button>
          <button type="button" className="primary" onClick={() => workspace?.go("case-sim")}>
            前往案例模拟
          </button>
        </div>
      </header>

      <div className="friends-privacy-bar" aria-label="社交隐私偏好">
        <label>
          <input
            type="checkbox"
            checked={overview.me.privacy.visibility === "invisible"}
            disabled={busy}
            onChange={(e) => void updatePrivacy({ visibility: e.target.checked ? "invisible" : "online" })}
          />
          {overview.me.privacy.visibility === "invisible" ? <EyeOff size={14} /> : <Eye size={14} />}
          隐身模式（对好友隐藏在线状态，同房内仍显示实际入座）
        </label>
        <label>
          <input
            type="checkbox"
            checked={overview.me.privacy.discoverableById}
            disabled={busy}
            onChange={(e) => void updatePrivacy({ discoverableById: e.target.checked })}
          />
          允许通过完整独砺 ID 搜索到我
        </label>
        <label>
          <input
            type="checkbox"
            checked={overview.me.privacy.allowRoomInvites}
            disabled={busy}
            onChange={(e) => void updatePrivacy({ allowRoomInvites: e.target.checked })}
          />
          允许好友向我发送房间邀请
        </label>
      </div>

      <form className="friends-search-box" onSubmit={handleLookup}>
        <label htmlFor="friend-id-search" style={{ fontSize: 13, fontWeight: 600 }}>
          <Search size={14} style={{ verticalAlign: "-2px", marginRight: 6 }} />
          按完整公开独砺 ID 添加真人好友（不支持按邮箱、手机号或模糊遍历）
        </label>
        <div className="friends-search-row">
          <input
            id="friend-id-search"
            value={searchId}
            onChange={(e) => setSearchId(e.target.value)}
            placeholder="输入完整 ID，例如 DULI-8A4K9P2M"
            maxLength={20}
          />
          <button type="submit" className="primary" disabled={busy || !searchId.trim()}>
            <Search size={14} /> 查找账号
          </button>
        </div>
        {lookupResult && !lookupResult.found && <p className="muted">{lookupResult.message}</p>}
        {lookupResult && lookupResult.found && (
          <div className="friend-card">
            <div className="friend-card-head">
              <div className="friend-avatar">{lookupResult.account.displayName.slice(0, 1)}</div>
              <div>
                <strong>{lookupResult.account.displayName}</strong>
                <div className="muted" style={{ fontSize: 12 }}>
                  {lookupResult.account.publicId} · 仅展示最少公开资料
                </div>
              </div>
            </div>
            {lookupResult.account.alreadyFriend ? (
              <span className="muted">对方已在你的好友列表中。</span>
            ) : (
              <div className="friends-search-row">
                <input
                  value={requestNote}
                  onChange={(e) => setRequestNote(e.target.value)}
                  placeholder="附言（可选，如：一起练会计 480 元短局）"
                  maxLength={120}
                />
                <button
                  type="button"
                  className="primary"
                  disabled={busy}
                  onClick={() => void sendRequest(lookupResult.account.publicId)}
                >
                  <UserPlus size={14} /> 发送好友申请
                </button>
              </div>
            )}
          </div>
        )}
      </form>

      <div className="friends-tabs" role="tablist" aria-label="好友功能分类">
        <button type="button" role="tab" aria-selected={tab === "friends"} onClick={() => setTab("friends")}>
          好友列表（{overview.friends.length}）
        </button>
        <button type="button" role="tab" aria-selected={tab === "requests"} onClick={() => setTab("requests")}>
          好友申请（收到 {pendingIncoming} / 发出 {overview.outgoingRequests.length}）
        </button>
        <button type="button" role="tab" aria-selected={tab === "invites"} onClick={() => setTab("invites")}>
          房间邀请（待处理 {pendingInvites}）
        </button>
        <button type="button" role="tab" aria-selected={tab === "safety"} onClick={() => setTab("safety")}>
          屏蔽与举报（{overview.blocked.length} / {overview.reports.length}）
        </button>
      </div>

      {tab === "friends" && (
        overview.friends.length === 0 ? (
          <div className="friends-notice">
            还没有真人好友。复制你的独砺 ID（<code>{overview.me.publicId}</code>）发给考友，或在联机对局复盘后直接加好友。
          </div>
        ) : (
          <div className="friends-grid">
            {overview.friends.map((f) => (
              <article key={f.userId} className="friend-card">
                <div className="friend-card-head">
                  <div className="friend-avatar">{f.displayName.slice(0, 1)}</div>
                  <div style={{ flex: 1 }}>
                    <strong>{f.displayName}</strong>
                    <div className="muted" style={{ fontSize: 12 }}>
                      {f.publicId}
                    </div>
                  </div>
                  <span className="friend-presence" data-state={f.presence}>
                    {PRESENCE_LABEL[f.presence] ?? f.presence}
                  </span>
                </div>
                <div className="friend-actions">
                  {onlineRoom && onlineRoom.isHost && onlineRoom.stage === "lobby" && onlineRoom.emptyCount > 0 && (
                    <button
                      type="button"
                      className="primary"
                      disabled={busy}
                      onClick={() => void inviteToMyRoom(f.userId, f.displayName)}
                    >
                      <Send size={13} /> 邀请到我的房间
                    </button>
                  )}
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy}
                    onClick={() => void removeFriend(f.userId, f.displayName)}
                  >
                    <UserMinus size={13} /> 删除
                  </button>
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy}
                    onClick={() => void blockUser(f.userId, f.displayName)}
                  >
                    <Ban size={13} /> 拉黑
                  </button>
                </div>
              </article>
            ))}
          </div>
        )
      )}

      {tab === "requests" && (
        <div style={{ display: "grid", gap: 16 }}>
          <div>
            <h3>收到的申请（{overview.incomingRequests.length}）</h3>
            {overview.incomingRequests.length === 0 ? (
              <p className="muted">暂无待处理申请。</p>
            ) : (
              <div className="friends-grid">
                {overview.incomingRequests.map((r) => (
                  <article key={r.id} className="friend-card">
                    <div className="friend-card-head">
                      <div className="friend-avatar">{r.peer.displayName.slice(0, 1)}</div>
                      <div>
                        <strong>{r.peer.displayName}</strong>
                        <div className="muted" style={{ fontSize: 12 }}>{r.peer.publicId}</div>
                      </div>
                    </div>
                    {r.note && <p style={{ fontSize: 13 }}>附言：{r.note}</p>}
                    <div className="friend-actions">
                      <button type="button" className="primary" disabled={busy} onClick={() => void actRequest(r.id, "accept")}>
                        <Check size={13} /> 同意
                      </button>
                      <button type="button" className="secondary" disabled={busy} onClick={() => void actRequest(r.id, "reject")}>
                        <X size={13} /> 拒绝
                      </button>
                    </div>
                  </article>
                ))}
              </div>
            )}
          </div>
          <div>
            <h3>发出的申请（{overview.outgoingRequests.length}）</h3>
            {overview.outgoingRequests.length === 0 ? (
              <p className="muted">暂无发出的待处理申请。</p>
            ) : (
              <div className="friends-grid">
                {overview.outgoingRequests.map((r) => (
                  <article key={r.id} className="friend-card">
                    <div className="friend-card-head">
                      <div className="friend-avatar">{r.peer.displayName.slice(0, 1)}</div>
                      <div>
                        <strong>{r.peer.displayName}</strong>
                        <div className="muted" style={{ fontSize: 12 }}>{r.peer.publicId} · 等待确认</div>
                      </div>
                    </div>
                    <div className="friend-actions">
                      <button type="button" className="secondary" disabled={busy} onClick={() => void actRequest(r.id, "withdraw")}>
                        撤回申请
                      </button>
                    </div>
                  </article>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {tab === "invites" && (
        overview.invitations.length === 0 ? (
          <div className="friends-notice">近 24 小时暂无房间邀请记录。</div>
        ) : (
          <div className="friends-grid">
            {overview.invitations.map((inv) => (
              <article key={inv.id} className="friend-card">
                <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                  <strong>{inv.templateTitle}</strong>
                  <span className="friend-presence">{inv.status}</span>
                </div>
                <div className="muted" style={{ fontSize: 12 }}>
                  {inv.direction === "incoming" ? `来自：${inv.inviter.displayName}` : `发给：${inv.invitee.displayName}`} ·{" "}
                  {inv.capacity} 人房 · 风险 {inv.riskLevel} · 配置 v{inv.configVersion}
                </div>
                <div className="muted" style={{ fontSize: 12 }}>
                  有效期至：{new Date(inv.expiresAt).toLocaleTimeString("zh-CN")}
                </div>
                {inv.direction === "incoming" && inv.status === "pending" && (
                  <div className="friend-actions">
                    <button type="button" className="primary" disabled={busy} onClick={() => void respondInvite(inv.id, "accept")}>
                      接受并进入大厅
                    </button>
                    <button type="button" className="secondary" disabled={busy} onClick={() => void respondInvite(inv.id, "reject")}>
                      拒绝
                    </button>
                  </div>
                )}
              </article>
            ))}
          </div>
        )
      )}

      {tab === "safety" && (
        <div style={{ display: "grid", gap: 16 }}>
          <div className="friends-notice">
            <ShieldAlert size={14} style={{ verticalAlign: "-2px", marginRight: 6 }} />
            留存与隐私政策：联机普通自由聊天默认保留 {overview.policies.normalChatRetentionDays} 天后清理；举报必要证据独立限权并在结案后保留 {overview.policies.closedReportRetentionDays} 天清理（依法须保留的除外）；拒绝好友申请后 {overview.policies.rejectCooldownHours} 小时内阻止同类重复打扰。
          </div>
          <div>
            <h3>屏蔽名单（{overview.blocked.length}）</h3>
            {overview.blocked.length === 0 ? (
              <p className="muted">当前屏蔽名单为空。</p>
            ) : (
              <div className="friends-grid">
                {overview.blocked.map((b) => (
                  <article key={b.userId} className="friend-card">
                    <div className="friend-card-head">
                      <div className="friend-avatar">{b.displayName.slice(0, 1)}</div>
                      <div>
                        <strong>{b.displayName}</strong>
                        <div className="muted" style={{ fontSize: 12 }}>{b.publicId}</div>
                      </div>
                    </div>
                    <div className="friend-actions">
                      <button type="button" className="secondary" disabled={busy} onClick={() => void unblockUser(b.userId)}>
                        移出屏蔽名单
                      </button>
                    </div>
                  </article>
                ))}
              </div>
            )}
          </div>
          <div>
            <h3>已提交的举报回执（{overview.reports.length}）</h3>
            {overview.reports.length === 0 ? (
              <p className="muted">暂无举报记录。</p>
            ) : (
              <div className="friends-grid">
                {overview.reports.map((rep) => (
                  <article key={rep.id} className="friend-card">
                    <strong>回执号：{rep.id.slice(0, 8)}</strong>
                    <div className="muted" style={{ fontSize: 12 }}>
                      类别：{rep.category} · 状态：{rep.status} · 结案后保留 {rep.retentionDaysAfterClose} 天
                    </div>
                  </article>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
