import type {AnchorHTMLAttributes} from 'react';
import {usePanel, type Page} from '../../lib/panel';
import {adminNavFor} from './adminNav';

export function InternalLink({to,onClick,...rest}:AnchorHTMLAttributes<HTMLAnchorElement>&{to:string}){
  const {go}=usePanel();
  return <a {...rest} href={to==='/admin'?'/admin/':to} onClick={event=>{
    onClick?.(event);
    if(event.defaultPrevented||event.button!==0||event.ctrlKey||event.metaKey||event.altKey||event.shiftKey)return;
    const target=adminNavFor(to);
    if(target){event.preventDefault();go(target.id as Page);}
  }}/>;
}
