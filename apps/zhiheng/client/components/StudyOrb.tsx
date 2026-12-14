import { useId } from 'react';

/** Original vector artwork: orbital rings express connections between knowledge. */
export default function StudyOrb({compact=false}:{compact?:boolean}) {
 const id=useId().replace(/:/g,'');
 return <div className={`study-orb ${compact?'compact':''}`} aria-hidden="true">
  <svg viewBox="0 0 420 360" role="presentation">
   <defs>
    <radialGradient id={id+'halo'}><stop stopColor="#679493" stopOpacity=".32"/><stop offset="1" stopColor="#243d49" stopOpacity="0"/></radialGradient>
    <radialGradient id={id+'core'} cx="35%" cy="28%"><stop stopColor="#c0d4db"/><stop offset=".2" stopColor="#71969f"/><stop offset=".55" stopColor="#334b57"/><stop offset="1" stopColor="#10171c"/></radialGradient>
    <linearGradient id={id+'ring'} x1="0" x2="1" y1="0" y2="1"><stop stopColor="#c5d8d7"/><stop offset=".25" stopColor="#7daba8"/><stop offset=".6" stopColor="#263c47"/><stop offset=".83" stopColor="#93b1b9"/><stop offset="1" stopColor="#d5e2de"/></linearGradient>
    <filter id={id+'glow'} x="-100%" y="-100%" width="300%" height="300%"><feGaussianBlur stdDeviation="7"/></filter>
   </defs>
   <ellipse cx="213" cy="302" rx="115" ry="14" fill="#080b0d" opacity=".35"/>
   <circle cx="210" cy="175" r="170" fill={`url(#${id}halo)`}/>
   <g fill="none" stroke="#8eabb0" opacity=".14"><ellipse cx="210" cy="180" rx="174" ry="61" transform="rotate(-27 210 180)"/><ellipse cx="210" cy="180" rx="192" ry="75" transform="rotate(35 210 180)"/></g>
   <g className="orb-breathe"><circle cx="210" cy="175" r="72" fill={`url(#${id}core)`}/>
    <ellipse cx="210" cy="175" rx="115" ry="52" transform="rotate(-38 210 175)" fill="none" stroke="#547e89" strokeWidth="18" filter={`url(#${id}glow)`} opacity=".35"/>
    <ellipse cx="210" cy="175" rx="115" ry="52" transform="rotate(-38 210 175)" fill="none" stroke={`url(#${id}ring)`} strokeWidth="9"/>
    <ellipse cx="210" cy="175" rx="96" ry="41" transform="rotate(51 210 175)" fill="none" stroke={`url(#${id}ring)`} strokeWidth="4"/>
    <ellipse cx="210" cy="175" rx="74" ry="71" fill="none" stroke="#a9c4c5" strokeWidth=".7" opacity=".5"/>
   </g>
   <g fill="#becfce"><circle cx="69" cy="142" r="4"/><circle cx="347" cy="229" r="3"/><circle cx="292" cy="65" r="2.5"/></g>
   <g stroke="#7a9da6" strokeWidth="1" opacity=".55"><path d="M327 107h10m-5-5v10M92 250h8m-4-4v8"/></g>
   {!compact&&<g fill="#88a3a9" fontSize="8" fontFamily="monospace" letterSpacing="2"><text x="28" y="106">CONNECT</text><text x="295" y="290">UNDERSTAND</text></g>}
  </svg>
 </div>;
}
