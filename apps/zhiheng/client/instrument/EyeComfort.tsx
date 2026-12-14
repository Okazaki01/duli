import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Eye } from 'lucide-react';
import { defaultEyeComfort, type EyeComfort } from '../../shared/eye-comfort';
import { isAccountWeb } from '../account-web/api';
import { api } from '../workspace';
import './eye-comfort.css';

const preferenceKey = 'duli.eye-comfort.v1';
const endpoint = '/display/eye-comfort';
const Controls = createContext<{
  value: EyeComfort;
  set: (value: EyeComfort, persist: boolean) => void;
  error: string;
} | null>(null);

function browserPreference(): EyeComfort {
  try {
    const item = JSON.parse(localStorage.getItem(preferenceKey) ?? 'null');
    if (typeof item?.enabled === 'boolean' && Number.isInteger(item.strength) && item.strength >= 0 && item.strength <= 100) return item;
  } catch { /* A fresh profile or disabled browser storage uses the default. */ }
  return defaultEyeComfort;
}

export function EyeComfortProvider({ children }: {children: ReactNode}) {
  const web = isAccountWeb();
  const [value, setValue] = useState<EyeComfort>(web ? browserPreference : () => defaultEyeComfort);
  const [error, setError] = useState('');
  const edited = useRef(false);
  const writes = useRef(Promise.resolve());
  useEffect(() => {
    if (web) return;
    const controller = new AbortController();
    void api<EyeComfort>(endpoint, 'GET', undefined, controller.signal).then(stored => {
      if (!edited.current && !controller.signal.aborted) setValue(stored);
    }).catch(()=>{if(!controller.signal.aborted&&!edited.current)setError('暂时无法读取上次设置');});
    return () => controller.abort();
  }, [web]);

  function set(next: EyeComfort, persist: boolean) {
    edited.current = true;
    setValue(next);
    if (!persist) return;
    writes.current = writes.current.then(async () => {
      if (web) localStorage.setItem(preferenceKey, JSON.stringify(next));
      else await api(endpoint, 'PUT', next);
      setError('');
    }).catch(()=>setError('本次设置已生效，保存失败'));
  }
  // Scale RGB channels like a warmer display white point. Black stays black.
  const t = value.enabled ? value.strength / 100 : 0;
  useLayoutEffect(() => {
    document.documentElement.toggleAttribute('data-eye-comfort', t > 0);
    return () => document.documentElement.removeAttribute('data-eye-comfort');
  }, [t > 0]);
  return <Controls.Provider value={{value,set,error}}>
    <svg className="eye-filter-defs" aria-hidden="true" width="0" height="0">
      <defs><filter id="duli-warm-white" colorInterpolationFilters="sRGB">
        <feColorMatrix type="matrix" values={`1 0 0 0 0  0 ${1 - 0.23*t} 0 0 0  0 0 ${1 - 0.62*t} 0 0  0 0 0 1 0`}/>
      </filter></defs>
    </svg>
    {children}
  </Controls.Provider>;
}

export function EyeComfortControl() {
  const {value,set,error} = useContext(Controls)!;
  const [open, show] = useState(false);
  const dragging = useRef(false);
  const button = useRef<HTMLButtonElement>(null);
  return <div className="eye-comfort" onPointerEnter={()=>show(true)}
    onPointerLeave={event=>{if(!dragging.current && !event.currentTarget.contains(document.activeElement?.matches(':focus-visible')?document.activeElement:null))show(false);}}
    onFocus={event=>{if(event.target.matches(':focus-visible'))show(true);}}
    onBlur={event=>{if(!event.currentTarget.contains(event.relatedTarget))show(false);}}
    onKeyDown={event=>{if(event.key==='Escape'){button.current?.focus();show(false);event.stopPropagation();}}}>
    <button ref={button} type="button" className="eye-toggle" aria-label="护眼模式" aria-pressed={value.enabled}
      aria-expanded={open} aria-controls="eye-strength-panel" onClick={()=>{set({...value,enabled:!value.enabled},true);show(true);}}>
      <Eye size={14}/><span>护眼模式</span>
    </button>
    {open&&<div className="eye-flyout" id="eye-strength-panel"><div className="eye-panel">
      <label htmlFor="eye-strength">护眼强度</label>
      <input id="eye-strength" type="range" min="0" max="100" value={value.strength}
        onChange={event=>set({...value,strength:event.target.valueAsNumber},false)}
        onPointerDown={()=>{dragging.current=true;}}
        onPointerUp={event=>{dragging.current=false;set({...value,strength:event.currentTarget.valueAsNumber},true);}}
        onPointerCancel={()=>{dragging.current=false;set(value,true);}}
        onKeyUp={()=>set(value,true)} onBlur={()=>set(value,true)}/>
      <output htmlFor="eye-strength">{value.strength}</output>
      {error&&<small role="status">{error}</small>}
    </div></div>}
  </div>;
}
