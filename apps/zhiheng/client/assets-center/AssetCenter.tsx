import { useCallback, useEffect, useRef, useState } from "react";
import {useAssistantSurface} from '../assistant/surface';
import { useWorkspace } from "../workspace";
import { AssetDetail } from "./AssetDetail";
import { AssetIntake } from "./AssetIntake";
import { AssetList } from "./AssetList";
import { TaskDeliveries } from "./TaskDeliveries";
import LocalBookShelf from "./LocalBookShelf";
import {
  assetApiPath as path,
  digestAssetFile as digest,
  requestAssetApi as requestApi,
} from "./asset-client";
import type { Asset, Detail, Job } from "./types";
import "./assets.css";
export default function AssetCenter() {
  const w = useWorkspace(),
    [scope, S] = useState(['desktop', 'local-personal'].includes(w.state.runtime?.mode ?? '') ? 'local' : 'private'),
    [view, V] = useState("all"),
    [q, Q] = useState(""),
    [cat, C] = useState(""),
    [formats, F] = useState<string[]>([]),
    [mayPublish, MP] = useState(false),
    [filters, G] = useState<Record<string, string>>({}),
    [sort, T] = useState("updated"),
    [list, L] = useState<Asset[]>([]),
    [detail, D] = useState<Detail | null>(null),
    [version, Y] = useState(""),
    [offset, O] = useState(0),
    [next, N] = useState<number | null>(null),
    [jobs, J] = useState<Job[]>([]),
    [tick, R] = useState(0),
    [err, E] = useState(""),
    [notice, B] = useState(""),
    [loading, H] = useState(false),
    [grid, P] = useState(true),
    [kind, K] = useState("auto"),
    [extMap, EXT] = useState<Record<string, string>>({}),
    [source, U] = useState("private"),
    [rights, A] = useState("private-use"),
    [ref, I] = useState(""),
    [grantor, Z] = useState(""),
    [importTags, IT] = useState(""),
    [links, SL] = useState(""),
    [subject, SU] = useState(""),
    [year, YE] = useState(""),
    [days, GDays] = useState("7");
  const identity = useRef<Promise<string> | null>(null),
    [accountHint, AH] = useState("");
  const local = scope === "local",
    basePath = local ? "/local" : "";
  const [publicSource,setPublicSource]=useState<'device'|'online'>('device');
  const deviceShelf=scope==='public'&&publicSource==='device';
  async function api<T>(
    uri: string,
    method = "GET",
    data?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const currentScope = scopeToken.current;
    if (local) {
      const s = await fetch(path + "/local/session", {
        method: "POST",
        headers: {
          "X-Duli-Client": "AssetCenter",
          "Content-Type": "application/json",
        },
        body: "{}",
        signal,
      });
      if (!s.ok) throw Error("本机身份握手失败。");
    }
    let expected: string | undefined;
    if (!local) {
      if (!identity.current) {
        let pending: Promise<string>;
        pending = requestApi<{ accountId: string }>("/session-info")
          .then((x) => {
            if (currentScope !== scopeToken.current || !mounted.current)
              throw Error("空间已切换，请重新操作。");
            AH(x.accountId);
            return x.accountId;
          })
          .catch((e) => {
            if (identity.current === pending) identity.current = null;
            throw e;
          });
        identity.current = pending;
      }
      expected = await identity.current;
    }
    if (currentScope !== scopeToken.current || !mounted.current)
      throw Error("空间已切换，请重新操作。");
    return requestApi<T>(basePath + uri, method, data, signal, expected);
  }
  const scopeToken = useRef(0);
  const files = useRef<HTMLInputElement>(null),
    dir = useRef<HTMLInputElement>(null),
    update = useRef<HTMLInputElement>(null),
    active = useRef<AbortController | null>(null),
    mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      active.current?.abort();
    };
  }, []);
  useEffect(()=>{dir.current?.setAttribute('webkitdirectory','');},[deviceShelf]);
  useEffect(() => {
    if(deviceShelf)return;
    let live = true;
    api<{
      categories: string[];
      canPublishPublic: boolean;
      formats: { extension: string; kind: string }[];
    }>("/formats")
      .then((x) => {
        if (live) {
          F(x.categories);
          MP(x.canPublishPublic);
          EXT(
            Object.fromEntries(
              x.formats.map((f) => [
                f.extension,
                f.kind === "spreadsheet" ? "sheet" : f.kind,
              ]),
            ),
          );
        }
      })
      .catch((e) => live && E(e.message));
    return () => {
      live = false;
    };
  }, [tick, scope,deviceShelf]);
  useEffect(() => {
    if(deviceShelf){H(false);E('');return;}
    const c = new AbortController();
    H(true);
    E("");
    const params = new URLSearchParams({
      space: local ? "private" : scope,
      view,
      q,
      category: cat,
      sort,
      offset: String(offset),
      ...Object.fromEntries(Object.entries(filters).filter(([, v]) => v)),
    });
    const t = setTimeout(
      () =>
        api<{ items: Asset[]; next: number | null }>(
          "/assets?" + params,
          "GET",
          undefined,
          c.signal,
        )
          .then((x) => {
            if (!c.signal.aborted) {
              L(x.items);
              N(x.next);
            }
          })
          .catch((e) => {
            if (!c.signal.aborted) {
              L([]);
              E(e.message);
            }
          })
          .finally(() => {
            if (!c.signal.aborted) H(false);
          }),
      130,
    );
    return () => {
      clearTimeout(t);
      c.abort();
    };
  }, [scope, view, q, cat, sort, filters, offset, tick,deviceShelf]);
  const refresh = () => R((x) => x + 1);
  const run = async (fn: () => Promise<void>) => {
    try {
      E("");
      await fn();
    } catch (e) {
      E((e as Error).message);
    }
  };
  async function open(id: string) {
    const token = scopeToken.current;
    const d = await api<Detail>("/assets/" + id);
    if (token !== scopeToken.current || !mounted.current) return;
    D(d);
    Y(d.versions[0]?.id ?? "");
  }
  function queue(fs: FileList | null, target?: Asset) {
    if (!fs) return;
    if (!local && !accountHint) {
      E("请先在“账号与设备”登录，再选择文件。");
      return;
    }
    if (scope === "public" && !mayPublish) {
      E("公共资源只允许平台维护者导入。");
      return;
    }
    const a = Array.from(fs);
    if (a.length > 100 || a.reduce((v, f) => v + f.size, 0) > 2 * 1024 ** 3) {
      E("单批最多 100 个文件、2 GiB。");
      return;
    }
    J((old) => [
      ...old,
      ...a.map((file) => ({
        file,
        target,
        accountId: local ? undefined : accountHint,
        key: crypto.randomUUID(),
        name: file.name,
        progress: 0,
        status: "ready" as const,
        message: "待接收",
      })),
    ]);
  }
  const patch = (key: string, p: Partial<Job>) =>
    J((x) => x.map((j) => (j.key === key ? { ...j, ...p } : j)));
  async function send(j: Job) {
    if (active.current) return;
    if (!local && (!accountHint || j.accountId !== accountHint)) {
      patch(j.key, {
        status: "failed",
        message: "账号已变化，请重新选择文件。",
      });
      return;
    }
    const c = new AbortController();
    active.current = c;
    let retrySafe=false;
    patch(j.key, { status: "running", retrySafe:false,message: "计算文件指纹" });
    try {
      if (j.file.size < 1 || j.file.size > 512 * 1024 ** 2)
        throw Error("文件大小需大于 0 且不超过 512 MiB。");
      retrySafe=true;
      const hash = await digest(j.file, c.signal),
        s = {
          filename: j.name,
          size: j.file.size,
          sha256: hash,
          mime: j.file.type || "application/octet-stream",
          name: j.target?.name ?? j.name,
          category:
            j.target?.category ??
            (kind === "auto"
              ? (extMap[j.name.split(".").pop()?.toLowerCase() ?? ""] ??
                "document")
              : kind),
          space: j.target?.space ?? (local ? "private" : scope),
          subject: subject || undefined,
          year: year ? Number(year) : undefined,
          tags: importTags
            .split(/[,，]/)
            .map((t) => t.trim())
            .filter(Boolean),
          sourceType: j.target?.source_type ?? source,
          sourceRef: j.target?.source_ref ?? ref,
          rights: j.target?.rights ?? rights,
          knowledgeRefs: links
            .split(/[,，]/)
            .map((t) => t.trim())
            .filter(Boolean),
          assetId: j.target?.id,
          expectedRevision: j.target?.revision ?? 0,
        };
      const raw = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(JSON.stringify([scope, s])),
      );
      const fp =
        "duli-import:" +
        Array.from(new Uint8Array(raw), (x) =>
          x.toString(16).padStart(2, "0"),
        ).join("");
      let op = localStorage.getItem(fp);
      if (!op) {
        op = crypto.randomUUID();
        localStorage.setItem(fp, op);
      }
      retrySafe=false;
      const up = await api<{
        id: string;
        partSize: number;
        parts: number[];
        state: string;
        duplicateVersionId?: string;
      }>("/imports", "POST", { ...s, operationId: op }, c.signal);
      patch(j.key, { id: up.id, resumeKey: fp });
      for (
        let i = 0;
        up.state !== "ACTIVE" && i < Math.ceil(j.file.size / up.partSize);
        i++
      ) {
        if (!up.parts.includes(i + 1))
          await api(
            "/imports/" + up.id + "/parts/" + (i + 1),
            "PUT",
            j.file.slice(i * up.partSize, (i + 1) * up.partSize),
            c.signal,
          );
        patch(j.key, {
          progress: Math.round(
            (Math.min(j.file.size, (i + 1) * up.partSize) / j.file.size) * 94,
          ),
          message: "上传分片",
        });
      }
      const receipt = await api<{ duplicate?: boolean }>(
        "/imports/" + up.id + "/finish",
        "POST",
        {},
        c.signal,
      );
      localStorage.removeItem(fp);
      patch(j.key, {
        progress: 100,
        message: receipt.duplicate ? "已接收 · 复用同空间内容" : "已接收",
        status: "done",
      });
      refresh();
    } catch (e) {
      patch(j.key, { status: "failed", retrySafe,message: (e as Error).message });
    } finally {
      active.current = null;
    }
  }
  const url =
    path +
    basePath +
    "/versions/" +
    version +
    "/content" +
    (local ? "" : "?account=" + encodeURIComponent(accountHint));
  const canManage = (asset: Asset) =>
    local ||
    (Boolean(accountHint) &&
      asset.owner_id === accountHint &&
      (asset.space !== "public" || mayPublish));
  useAssistantSurface(useCallback(()=>{
    if(!local)return {};
    const selectedVersion=detail?.versions.find(v=>v.id===version);
    return {
      title:detail?.asset.name??(jobs.length?`导入队列 · ${jobs.length} 项`:undefined),
      asset:detail&&selectedVersion&&!selectedVersion.protected?{kind:'asset' as const,assetId:detail.asset.id,versionId:version}:undefined,
      failures:jobs.filter(j=>j.status==='failed').map(j=>({id:j.key,name:j.name,message:j.message})),
      retryable:jobs.filter(j=>j.status==='failed'&&j.retrySafe).map(j=>j.key),
      retry:(id:string)=>{const job=jobs.find(j=>j.key===id&&j.status==='failed'&&j.retrySafe);if(!local||active.current||!job)return false;void send(job);return true;},
      compare:jobs.length?async(signal:AbortSignal)=>{
        const groups=new Map<string,string[]>();
        for(const job of jobs){if(signal.aborted)throw Error('查重已取消');const hash=await digest(job.file,signal);
          if(!groups.has(hash))groups.set(hash,[]);groups.get(hash)!.push(job.name);}
        const repeated=[...groups.values()].filter(group=>group.length>1);
        return '已在本机用 SHA-256 核对 '+jobs.length+' 个文件。'+(repeated.length
          ?'发现 '+repeated.length+' 组内容完全相同的文件：\n'+repeated.map(group=>group.join('、')).join('\n').slice(0,11000)
          :'没有内容完全相同的文件。');
      }:undefined,
    };
  },[local,detail,version,jobs]));

  return (
    <div className="ac">
      <header>
        <small>ASSET LIBRARY　 /　 DULI</small>
        <h1>资产中心</h1>
        <p>
          {local
            ? "本机资料保存在这台电脑，导入不需要登录。"
            : scope === "private"
              ? "文件将上传至已配置的账号服务；默认仅当前账号可访问。"
              : deviceShelf ? "本机书架直接读取这台电脑上的原书。" : "在线目录按当前账号的访问权限展示。"}
        </p>
      </header>
      <div className="ac-scopes">
        {[
          ["local", "本机资料"],
          ["private", "私人资料"],
          ["public", "平台公共资源"],
        ].map(([value, title]) => (
          <button
            disabled={jobs.some((job) => job.status === "running")}
            className={scope === value ? "sel" : ""}
            key={value}
            onClick={() => {
              if (value === scope) return;
              scopeToken.current++;
              identity.current = null;
              AH("");
              MP(false);
              S(value);
              O(0);
              D(null);
              L([]);
              J([]);
              B("");
            }}
          >
            {title}
          </button>
        ))}
      </div>
      {scope==='public'&&<div className="bs-sources" aria-label="公共资源来源">
        {(['device','online'] as const).map(source=><button type="button" key={source} aria-pressed={source===publicSource} disabled={jobs.some(job=>job.status==='running')} onClick={()=>{
          if(publicSource===source)return;scopeToken.current++;identity.current=null;AH('');MP(false);D(null);J([]);L([]);E('');O(0);B('');setPublicSource(source);
        }}>{source==='device'?'本机书架':'平台在线目录'}</button>)}
        {deviceShelf&&<small>仅本机可读</small>}
      </div>}
      {deviceShelf?<LocalBookShelf/>:<>
      {err && (
        <div role="alert" className="ac-alert">
          {err} <button onClick={refresh}>重试</button>{" "}
          <button onClick={() => w.go("account")}>账号与设备</button>
        </div>
      )}
      {notice && <p role="status">{notice}</p>}
      {scope !== "public" && (scope!=="local"||w.state.runtime?.mode==="desktop") && <TaskDeliveries key={scope} api={api} onArchived={refresh}/>}
      <div className="ac-work">
        <AssetIntake
          scope={scope}
          mayPublish={mayPublish}
          accountReady={local || Boolean(accountHint)}
          formats={formats}
          jobs={jobs}
          target={detail?.asset}
          filesRef={files}
          directoryRef={dir}
          updateRef={update}
          fields={{
            kind,
            setKind: K,
            source,
            setSource: U,
            rights,
            setRights: A,
            reference: ref,
            setReference: I,
            subject,
            setSubject: SU,
            year,
            setYear: YE,
            links,
            setLinks: SL,
            tags: importTags,
            setTags: IT,
          }}
          onQueue={(selected, target) => {
            if (target && !canManage(target)) {
              E("当前账号不能修改这份资料。");
              return;
            }
            queue(selected, target);
          }}
          onSendAll={async () => {
            for (const job of jobs.filter((item) => item.status === "ready")) {
              if (!mounted.current) break;
              await send(job);
            }
          }}
          onSend={send}
          onPause={() => active.current?.abort()}
          onCancel={(job) =>
            void run(async () => {
              if (job.id) await api("/imports/" + job.id, "DELETE");
              if (job.resumeKey) localStorage.removeItem(job.resumeKey);
              J((items) => items.filter((item) => item.key !== job.key));
            })
          }
        />
        <AssetList
          query={q}
          category={cat}
          sort={sort}
          view={view}
          formats={formats}
          items={list}
          loading={loading}
          error={err}
          grid={grid}
          offset={offset}
          next={next}
          onQuery={Q}
          onCategory={C}
          onSort={T}
          onView={V}
          onFilter={(key, value) =>
            G((current) => ({ ...current, [key]: value }))
          }
          onGrid={P}
          onOffset={O}
          onOpen={(asset) =>
            void run(() =>
              asset.deleted_at
                ? api("/assets/" + asset.id + "/restore", "POST", {}).then(
                    () => {
                      refresh();
                      B("已恢复");
                    },
                  )
                : open(asset.id),
            )
          }
          onFavorite={(asset) =>
            void run(async () => {
              await api("/assets/" + asset.id + "/favorite", "POST", {
                on: !asset.favorite,
              });
              refresh();
            })
          }
        />
      </div>
      {detail && (
        <AssetDetail
          detail={detail}
          version={version}
          url={url}
          local={local}
          canManage={canManage(detail.asset)}
          grantor={grantor}
          days={days}
          onClose={() => D(null)}
          onVersion={Y}
          onCopyReference={() =>
            void run(async () => {
              const result = await api<{ items: unknown[] }>(
                "/references",
                "POST",
                {
                  items: [{ assetId: detail.asset.id, versionId: version }],
                },
              );
              await navigator.clipboard.writeText(JSON.stringify(result.items));
              B("已复制固定版本引用");
            })
          }
          onUploadVersion={() => update.current?.click()}
          onTrash={() =>
            void run(async () => {
              await api("/assets/" + detail.asset.id + "/trash", "POST", {});
              D(null);
              refresh();
              B("已移入回收站");
            })
          }
          onGrantor={Z}
          onDays={GDays}
          onGrant={(revoked) =>
            void run(async () => {
              await api("/assets/" + detail.asset.id + "/grant", "POST", {
                grantee: grantor,
                expiresAt: new Date(
                  Date.now() + Number(days) * 86400000,
                ).toISOString(),
                revoked,
              });
              B(revoked ? "已撤权" : "已授权");
            })
          }
        />
      )}
      </>}
    </div>
  );
}
