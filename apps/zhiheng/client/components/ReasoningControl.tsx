import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, RotateCcw, Zap } from 'lucide-react';
import { reasoningCapabilities, type ReasoningProvider } from '../../shared/reasoning';
import './reasoning.css';

type Props = {
  provider: ReasoningProvider;
  value?: string;
  onChange: (value?: string) => void;
  disabled?: boolean;
  compact?: boolean;
};

/** A missing override follows the model configuration; it does not send a new value. */
export function reasoningDescription(provider: ReasoningProvider, value?: string): string {
  const { profile } = reasoningCapabilities(provider);
  if (!profile) return '尚未设置思考档位' + (provider.thinking && provider.thinking !== 'auto' ? ` · 沿用旧思考模式（${provider.thinking === 'enabled' ? '启用' : '关闭'}）` : '');
  const effective = value ?? provider.reasoningEffort ?? (provider.thinking === 'disabled' ? 'off' : profile.defaultEffort);
  const label = effective === 'off' ? '关闭' : profile.levels.find(level => level.value === effective)?.label ?? effective;
  const reference = value === undefined && provider.reasoningEffort === undefined && (!provider.thinking || provider.thinking === 'auto');
  return `${value === undefined ? '跟随模型配置' : '本轮选择'} · ${label}${reference ? '（参考档，请求未指定）' : ''}`;
}

export default function ReasoningControl({ provider, value, onChange, disabled = false, compact = false }: Props) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const [position, setPosition] = useState({ left: 12, top: 12 });
  const trigger = useRef<HTMLButtonElement>(null), popup = useRef<HTMLDivElement>(null);
  const { profile, source, notice } = reasoningCapabilities(provider);
  const effective = value ?? provider.reasoningEffort ?? (provider.thinking === 'disabled' ? 'off' : profile?.defaultEffort);
  const isOff = effective === 'off';
  const levels = profile?.levels ?? [];
  const index = Math.max(0, levels.findIndex(level => level.value === (isOff ? profile?.defaultEffort : effective)));
  const percent = levels.length <= 1 ? 50 : index * 100 / (levels.length - 1);
  const currentLabel = !profile ? '未设置' : isOff ? '已关闭' : levels[index]?.label ?? '未设置';
  // Hue moves continuously from blue through cyan to amber/orange, without a purple field.
  const hue = 210 - percent * 1.75;
  const style = { '--reasoning-percent': `${percent}%`, '--reasoning-hue': hue, '--reasoning-thumb-offset': `${14 - percent * .28}px` } as CSSProperties;

  useLayoutEffect(() => {
    if (!compact || !open) return;
    const place = () => {
      if (!trigger.current || !popup.current) return;
      const anchor = trigger.current.getBoundingClientRect(), box = popup.current.getBoundingClientRect();
      const left = Math.max(10, Math.min(anchor.left, window.innerWidth - box.width - 10));
      const top = anchor.top >= box.height + 10 ? anchor.top - box.height - 8 : Math.min(anchor.bottom + 8, window.innerHeight - box.height - 10);
      setPosition(previous => previous.left === left && previous.top === Math.max(10, top) ? previous : { left, top: Math.max(10, top) });
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => { window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true); };
  }, [compact, open, notice, levels.length, currentLabel]);

  useEffect(() => {
    if (!compact || !open || !popup.current) return;
    const target = popup.current.querySelector<HTMLElement>('input[type="range"]:not(:disabled)') ?? popup.current.querySelector<HTMLElement>('button:not(:disabled)');
    (target ?? popup.current).focus();
  }, [compact, open]);

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (!trigger.current?.contains(event.target as Node) && !popup.current?.contains(event.target as Node)) setOpen(false);
    };
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') { setOpen(false); trigger.current?.focus(); } };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', key);
    return () => { document.removeEventListener('pointerdown', dismiss); document.removeEventListener('keydown', key); };
  }, [open]);
  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);

  const panel = <div id={panelId} ref={compact ? popup : undefined} role="group" tabIndex={compact ? -1 : undefined} className={'reasoning-panel' + (compact ? ' reasoning-popup' : '')} style={compact ? { ...style, ...position } : style} aria-label="思考强度设置">
    <div className="reasoning-head">
      <button type="button" className={'reasoning-icon' + (isOff ? ' reasoning-off' : '')} aria-label={isOff ? '启用思考' : '关闭思考'} title={profile?.canDisable ? (isOff ? '启用思考' : '关闭思考') : '此模型未登记关闭思考能力'} disabled={disabled || !profile?.canDisable} onClick={() => onChange(isOff ? profile?.defaultEffort : 'off')}><Zap size={15} /></button>
      <div className="reasoning-title"><strong>{currentLabel}</strong><span title={provider.model}>{provider.model || '模型'}</span></div>
      <button type="button" className="reasoning-icon" aria-label="恢复模型默认设置" title="恢复模型默认设置" disabled={disabled || value === undefined} onClick={() => onChange(undefined)}><RotateCcw size={15} /></button>
    </div>
    {profile && <div className={'reasoning-track' + (isOff ? ' reasoning-track-off' : '')} onClick={() => { if (levels.length === 1 && !disabled && !isOff && value !== levels[0].value) onChange(levels[0].value); }}>
      <div className="reasoning-fill"><div className="reasoning-particles" /></div>
      {levels.map((level, i) => {
        const point = levels.length <= 1 ? 50 : i * 100 / (levels.length - 1);
        return <span key={level.value} className="reasoning-point" style={{ left: `calc(${point}% + ${14 - point * .28}px)` }} />;
      })}
      <input className="reasoning-range" type="range" min={0} max={Math.max(0, levels.length - 1)} step={1} value={index} style={levels.length === 1 ? { left: 'calc(50% - 14px)', right: 'auto', width: 28 } : undefined} disabled={disabled || isOff} aria-label="思考强度" aria-valuetext={currentLabel} onChange={event => onChange(levels[Number(event.target.value)]?.value)} onKeyDown={event => { if (levels.length === 1 && ['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End','Enter',' '].includes(event.key)) { event.preventDefault(); onChange(levels[0].value); } }} />
    </div>}
    <div className="reasoning-caption" title={notice}><span>{value === undefined ? (provider.reasoningEffort === undefined && (!provider.thinking || provider.thinking === 'auto') ? '跟随配置 · 默认参考' : '跟随配置') : '已单独选择'}</span><span>{source === 'official' ? '官方能力' : source === 'custom' ? '自定义档位' : '未设置'}</span></div>
    {(!compact || !profile) && <p className="reasoning-notice">{!profile ? '暂未识别思考档位。可展开高级设置，按服务商说明选择。' : source === 'custom' ? '档位按你的设置显示，可在高级设置中修改。' : '拖动滑块选择思考强度。'}</p>}
  </div>;

  if (!compact) return panel;
  return <span className="reasoning-control"><button ref={trigger} type="button" className="reasoning-trigger" disabled={disabled} aria-expanded={open} aria-controls={open ? panelId : undefined} aria-label={`选择思考强度，当前${currentLabel}`} onClick={() => setOpen(!open)}><Zap size={13} />{profile ? currentLabel : '登记思考强度'}<ChevronDown size={12} /></button>{open && createPortal(panel, document.body)}</span>;
}
