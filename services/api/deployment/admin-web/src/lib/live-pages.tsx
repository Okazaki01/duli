import { useCallback, useEffect, useState } from 'react';
import { api } from './panel';

export type Snapshot = {
  resources: {
    cpuPercent?: number | null;
    memoryTotalBytes?: number;
    memoryAvailableBytes?: number;
    diskTotalBytes?: number;
    diskAvailableBytes?: number;
    dataDiskTotalBytes?: number;
    dataDiskAvailableBytes?: number;
    uptimeSeconds?: number;
    load?: number[];
    cpuCount?: number | null;
  };
  containers: { name: string; status: string; health: string; stats?: { CPUPerc?: string; MemUsage?: string } }[];
  maintenance?: {
    atUtc?: string;
    status?: string;
    issues?: string[];
    recentlyRecovered?: { code: string; recoveredAtUtc: string }[];
    certificate?: {
      domain?: string;
      checkedAtUtc?: string;
      status?: string;
      daysRemaining?: number;
      expiresAtUtc?: string;
      timerActive?: boolean;
      lastRenewedAtUtc?: string;
      issues?: string[];
      renewal?: { manager?: string; state?: string; mode?: string; updatedAtUtc?: string };
    };
  };
};
export const serviceNames: Record<string, string> = { api: '账号服务', edge: '网络入口', database: '数据库' };
export const serviceStatuses: Record<string, string> = {
  created: '待启动', running: '运行中', paused: '已暂停', restarting: '正在重启', removing: '正在移除',
  exited: '已停止', dead: '异常停止', unavailable: '暂时无法读取',
};
export const healthStatuses: Record<string, string> = {
  healthy: '正常', unhealthy: '异常', starting: '正在检查', unknown: '待检查', none: '未配置检查',
};
export function serviceName(name: string) {
  return serviceNames[name.match(/-(api|edge|database)-1$/)?.[1] ?? ''] ?? name;
}
export function bytes(value?: number | null) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '—';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let i = 0, n = value;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return n.toFixed(i ? 1 : 0) + ' ' + units[i];
}
export function date(value?: string | null) {
  if (!value) return '暂无记录';
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.toLocaleString('zh-CN', {timeZone:'Asia/Shanghai', hour12:false}) : '暂无记录';
}
export function uptime(value?: number) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return Math.floor(value / 86400) + ' 天 ' + Math.floor(value % 86400 / 3600) + ' 小时';
}
export function useSnapshot() {
  const [data, setData] = useState<Snapshot | null>(null);
  const [error, setError] = useState('');
  const [checked, setChecked] = useState<Date | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const refresh = useCallback(() => setRefreshKey(value => value + 1), []);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      try {
        const next = await api<Snapshot>('snapshot', undefined, controller.signal);
        if (!controller.signal.aborted) { setData(next); setError(''); setChecked(new Date()); }
      } catch {
        if (!controller.signal.aborted) setError('资源暂时不可读取，请重试。');
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(load, 15000);
      }
    };
    void load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [refreshKey]);
  return { data, error, checked, refresh };
}
export function RefreshButton({onClick}:{onClick:()=>void}) {
  return <button type="button" onClick={onClick} className="rounded-md border border-primary/40 px-4 py-2 text-sm text-primary transition hover:bg-primary/10">刷新</button>;
}
