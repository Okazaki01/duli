import { useId } from 'react';

/** Decorative contour drawing. Learning measurements are displayed outside this illustration. */
export default function KnowledgeTerrain() {
  const id = useId().replaceAll(':', '');
  return (
    <svg className="knowledge-terrain" viewBox="0 0 480 330" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id={`${id}-face`} x1="270" y1="60" x2="230" y2="270" gradientUnits="userSpaceOnUse">
          <stop stopColor="#8bbab4" stopOpacity=".28" />
          <stop offset="1" stopColor="#27464e" stopOpacity=".05" />
        </linearGradient>
        <linearGradient id={`${id}-edge`} x1="140" y1="250" x2="330" y2="80" gradientUnits="userSpaceOnUse">
          <stop stopColor="#547b82" stopOpacity=".1" />
          <stop offset=".6" stopColor="#8bbab4" stopOpacity=".7" />
          <stop offset="1" stopColor="#dfb18a" />
        </linearGradient>
      </defs>
      <g stroke="#54717f" strokeOpacity=".17" strokeWidth=".7">
        {Array.from({ length: 9 }, (_, index) => (
          <path key={index} d={`M ${36 + index * 24} ${224 + index * 7} L ${230 + index * 24} ${127 + index * 7} M ${36 + index * 24} ${224 + index * 7} L ${228 + index * 24} ${321 - index * 5}`} />
        ))}
      </g>
      <path d="m72 233 91-57 56 17 58-125 64 115 59 60-172 69Z" fill={`url(#${id}-face)`} stroke={`url(#${id}-edge)`} />
      <g stroke="#78a3a5" strokeOpacity=".38" strokeWidth=".8">
        <path d="m72 233 147-40 58-125-9 140 132 35M163 176l105 32-40 104M219 193l9 119m49-244 64 115-73 25" />
        <path d="m96 248 79-42 50 10 49-117 57 107 50 47M124 263l61-30 42 6 46-106 44 92 44 37M152 278l46-26 31 11 42-95 35 75 36 28M181 292l29-20 20 13 40-85 24 63 27 18" />
        <path d="m130 196 30 41m24-58 14 70m36-89 63 76m-48-108 64 96m-51-123 70 109" strokeOpacity=".2" />
      </g>
      <path className="terrain-route" d="m98 239 73-28 54 12 29-67 23-88" stroke="#d5a478" strokeWidth="1.7" strokeDasharray="4 5" />
      <g fill="#d5a478">
        <circle cx="98" cy="239" r="3" /><circle cx="171" cy="211" r="3" /><circle cx="225" cy="223" r="3" /><circle cx="254" cy="156" r="3" />
        <circle cx="277" cy="68" r="4" />
      </g>
      <circle className="terrain-beacon" cx="277" cy="68" r="13" stroke="#d5a478" strokeOpacity=".5" />
      <path d="M277 37V25m-6 6h12M418 238v-8m-4 4h8" stroke="#90a9ad" strokeOpacity=".6" />
      <g fill="#8ba6af" fontFamily="Consolas, monospace" fontSize="8" letterSpacing="1.3">
        <text x="288" y="57">UNDERSTAND</text><text x="46" y="267">EXPLORE</text><text x="320" y="291">DULI / CN.CPA</text>
      </g>
      <path d="M38 68h44M38 68v44m400 171v32h-32" stroke="#6f8a96" strokeOpacity=".4" />
      <text x="39" y="58" fill="#6f8a96" fontFamily="Consolas, monospace" fontSize="8">06 / KNOWLEDGE TERRAIN</text>
    </svg>
  );
}
