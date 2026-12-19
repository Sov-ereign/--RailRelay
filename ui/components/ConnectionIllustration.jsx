import React from 'react';

const ink='#123535', skin='#f7af74', teal='#148479', gold='#ffb63d', cream='#fff9e4';

function Shoe({x,y,angle=0}){
 return <g transform={`translate(${x} ${y}) rotate(${angle})`}>
  <path d="M-6-10H6V1H-6Z" fill={cream}/>
  <path fill={cream} d="M-8-3H4l10 5q11 0 10 9H-9Z"/>
  <path d="M-8 7h31M9 0 6 3" strokeWidth="2"/>
  <path d="M-6 1h4" stroke="#ec6b36"/>
 </g>;
}

function Coach({missed}){
 return <g transform={missed?'translate(45 0)':undefined}>
  <path d="M211 144h100v9H211z" fill={ink}/>
  {[227,281].map(x=><g key={x}><circle cx={x} cy="152" r="10" fill={ink}/><circle cx={x} cy="152" r="4" fill="#91b7ac"/></g>)}
  <path d="M214 49h105v99H203V61q0-12 11-12Z" fill={cream}/>
  <path d="M203 62q0-17 17-17h99v17Z" fill={teal}/>
  <path d="M204 111h115v9H204z" fill={gold} stroke="none"/>
  <path d="M203 121h116v26H203z" fill={teal}/>
  <path d="M204 136h114" stroke="#0b5e59" strokeWidth="5"/>
  <rect x="225" y="71" width="37" height="75" rx="4" fill={missed?'#ef8250':ink}/>
  {missed?<><rect x="232" y="79" width="23" height="27" rx="4" fill="#406566"/><path d="M243 72v72"/></>:<>
   <path d="M231 78h25v49h-25z" fill="#406566"/>
   <path d="M229 134h29m-29 7h29" stroke="#a1c9ba" strokeWidth="2"/>
   <path d="M229 88v29m29-29v29" stroke={gold}/>
  </>}
  <rect x="272" y="73" width="39" height="29" rx="5" fill="#32646a"/>
  <path d="m277 92 12-14m-5 19 12-14" stroke="#7bb1af" strokeWidth="3"/>
  <circle cx="213" cy="130" r="5" fill={missed?'#f75043':gold}/>
  <path d="M211 75h6m-6 6h6m-6 6h6" strokeWidth="2"/>
  {missed&&<path d="M165 91h28m-17 11h13m-28 28h31" stroke="#b35039"/>}
 </g>;
}

function RestingArm({x,y,angle}){
 return <path transform={`translate(${x} ${y}) rotate(${angle})`}
  fill={skin} strokeWidth="2.3" d="M-5-38H5L4-6Q6 5 0 5T-4-6Z"/>;
}

function Passenger({safe,run,missed}){
 return <g transform={missed?'translate(-13 0)':undefined}>
  {run?<g>
   <path d="M22 85h29M10 98h29M50 118h12" stroke="#a56218"/>
   <Shoe x="43" y="127" angle="112"/>
   <path fill="#36595b" d="M92 103l21 7-33 37q-5 6-13 3l-24-14 7-15 20 7Z"/>
   <Shoe x="138" y="145" angle="14"/>
   <path fill={ink} d="M95 93l52 9q12 3 9 14l-10 25-16-4 4-19-35-1q-16-2-4-24Z"/>
  </g>:<>
   <Shoe x={safe?66:83} y={safe?145:153} angle={safe?20:0}/>
   <path fill="#36595b" d={safe?'M92 99h25L96 134l-19 16-13-12 16-18Z':'M85 100h24l-16 47H74Z'}/>
   <Shoe x={safe?139:116} y="153" angle={safe?-10:0}/>
   <path fill={ink} d={safe?'M92 101h25l30 42-16 7-24-24q-14-7-15-25Z':'M98 103h21l6 44h-19Z'}/>
  </>}
  <g transform={run?'rotate(21 101 104)':missed?'rotate(11 101 104)':undefined}>
   {run?<path fill={skin} strokeWidth="2.3" d="M122 70L138 71 145 56C145 51 148 48 152 50Q158 53 153 59L145 77Q144 81 139 80L122 79Z"/>:
    safe?<path fill={skin} strokeWidth="2.3" d="M124 75L133 82 146 72Q151 66 155 72Q158 76 151 79L136 91Q133 94 130 91L118 82Z"/>:
    <RestingArm x={130} y={113} angle={-20}/>}
   <path fill={teal} d={run?'M112 67L131 68 130 81 112 81Z':safe?'M115 66L130 76 122 87 109 77Z':undefined}/>
   {safe&&<g transform="rotate(18 155 66)"><rect x="144" y="48" width="24" height="27" rx="3" fill={cream}/><path d="M149 55h14m-14 6h8" strokeWidth="2"/><path d="M148 69h15" stroke={teal}/></g>}
   <rect x="58" y="60" width="37" height="47" rx="10" fill={gold}/>
   <path d="M65 65v35" stroke="#ffda7d"/>
   <rect x="51" y="78" width="22" height="26" rx="6" fill="#e87936"/>
   <path d="M53 86h18m-6 0v5" strokeWidth="2"/>
   <path fill={teal} d="M79 105q2-48 22-48 25 0 21 49Z"/>
   <path d="M85 100q26-22 9-37" stroke={gold} strokeWidth="6"/>
   <g transform={run?'rotate(-17 108 54)':missed?'rotate(17 108 54)':undefined}>
    <path fill={skin} d="M95 64V49Q75 16 116 22q14 3 13 18l5 7-6 2q-1 12-17 10l-1 7Z"/>
    <path fill={ink} d="M93 54Q77 42 82 29q-6-10 6-11 7-12 21-6 9-6 17 0 17-1 11 11-3 8-24 6l-7 14-6-3Z"/>
    <path d="M90 26q1-5 8-5m5-2 7 1" stroke="#41605a"/>
    <circle cx="99" cy="43" r="6" fill={skin} stroke="none"/>
    <path d="M120 39v2" strokeWidth="4"/>
    <path d={safe?'M116 34q4-3 7 0m-7 15q3 5 8 1':run?'M116 32l7 2m-5 17h4':'M116 32l7 3m-8 18q3-5 7-2'} strokeWidth="2"/>
    <path d="M110 46h3" stroke="#e77a51" strokeWidth="4"/>
   </g>
   <path d={run?'M91 63Q69 51 49 58L24 47l4 15q18 10 32 6l30 5Z':'M91 63Q67 49 52 61L40 54l-2 12q13 9 27 1l23 5Z'} fill="#f47742"/>
   <path d="M90 56q13 7 24 4l1 9q-14 6-29-2Z" fill="#fa804a"/>
   {run?<path fill={skin} strokeWidth="2.3" d="M84 80L67 89Q63 92 67 97L81 112C84 118 90 117 91 112Q92 108 86 106L76 95 89 89Z"/>:
    safe?<path fill={skin} strokeWidth="2.3" d="M86 85L77 98 66 107C59 110 61 117 66 117Q69 117 71 113L84 104 94 91Z"/>:
    <RestingArm x={97} y={119} angle={-6}/>}
   <path fill={teal} d={run?'M90 73L77 81 84 94 101 85Q106 71 90 73Z':safe?'M91 75L82 88 94 96 104 83Q106 70 91 75Z':'M87 75l-3 23h21V77q-6-12-18-2Z'}/>
  </g>
 </g>;
}

export default function Traveller({tone}){
 const safe=tone==='safe', run=tone==='tight', missed=tone==='missed';
 const clip=React.useId();
 return <svg className="traveller" aria-hidden="true" viewBox="0 0 310 182" fill="none" stroke={ink} strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round">
  <circle cx="124" cy="92" r="87" fill="var(--halo)" stroke="none"/>
  <path d="M27 164h272m-250 7h28m11 0h77m80 0h34" strokeWidth="2.6"/>
  <clipPath id={clip}><rect x="0" y="45" width="300" height="119" rx="14"/></clipPath>
  <g clipPath={`url(#${clip})`}><Coach missed={missed}/></g>
  <Passenger safe={safe} run={run} missed={missed}/>
  {safe?<g><circle cx="182" cy="31" r="21" fill="#08785d" stroke="none"/><path d="m172 31 7 7 13-15" stroke="white" strokeWidth="5"/></g>:run?<g><circle cx="201" cy="25" r="19" fill={gold}/><circle cx="201" cy="25" r="14" fill={cream} strokeWidth="2"/><path d="M201 16v10l8 4"/></g>:<g transform="translate(181 47) rotate(-35)" stroke="#b53931" strokeWidth="6"><path d="M-11-9h-8a9 9 0 0 0 0 18h8M11-9h8a9 9 0 0 1 0 18h-8"/><path strokeWidth="3" d="M0-11v-8M0 11v8M-6-12l-3-5m15 29 3 5"/></g>}
 </svg>;
}
