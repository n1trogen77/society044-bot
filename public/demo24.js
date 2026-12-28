'use strict';
(()=>{
 const visible=()=>activeView==='demo'&&String(sessionUser?.id)==='1'&&!document.hidden;
 const money=n=>(n>0?'+':'')+n.toLocaleString('ru-RU',{maximumFractionDigits:2});
 const color=n=>n>0?'pos':n<0?'neg':'';
 let previous=false;
 const run=()=>previous?'?run=previous':'?run=v2';
 const nam=h=>({30:'CNN',60:'Personal',select:'SELECT V2',reversal:'REVERSAL V2'})[h];
 const clock=t=>new Date(t).toLocaleTimeString('ru-RU');
 const msgs={manual:'Остановлено владельцем',finished:'Тест завершён',uncertain:'Проверить открытую сделку в Pocket Option',rejected:'Заявка отклонена',mismatch:'Ответ не соответствует заявке',expired:'Запуск просрочен',error:'Проверка не пройдена'};
 function el(tag,text,cls=''){const e=document.createElement(tag);e.className=cls;e.textContent=text;return e}
 function line(a,b,cls=''){
  const l=el('div','','dline');l.append(el('span',a),el('span',b,cls));return l
 }
 function show(s){
  const progress=previous?0:s.start?Math.max(0,Math.min(1,(s.now-(s.resumedAt||s.start))/(s.end-(s.resumedAt||s.start)))):0;
  $('dProgress').style.width=progress*100+'%';
  $('dStop').disabled=!!s.stop||!s.loaded||progress>=1;
  $('dStatus').textContent=(s.stop?msgs[s.stop]||'Остановлено':!s.verified?'Пауза · ждём подтверждения демосчёта':!s.loaded?'Загрузка моделей':!s.start?'Подготовка':progress>=1?'Завершение':'Демосчёт подтверждён · тест идёт')+
   (s.start?'  ·  '+clock(s.resumedAt||s.start)+' → '+new Date(s.end).toLocaleString('ru-RU'):'');
  if(previous)$('dStatus').textContent='Архив · входы остановлены · учтены подтверждённые закрытия'+([30,60].some(h=>s[h].pending)?' · последнюю позицию проверьте в Pocket Option':'');
  if(!previous&&s.resumedAt)$('dStatus').textContent+=' · Итоги за оба периода';
  $('dCards').replaceChildren();$('dHistory').replaceChildren();
  for(const h of previous?[30,60]:['select','reversal']){
   const m=s[h],p=m.pending,n=m.w+m.l;
   const card=el('article','');
   card.append(el('h2',nam(h)+' · '+(previous?h:60)+' сек'),el('strong',money(m.net),color(m.net)),
    line('Винрейт',n?(100*m.w/n).toFixed(2)+'%':'—'),
    line('Плюсы / минусы / возвраты',[m.w,m.l,m.r].join(' / ')),
    line('Макс. просадка',money(-m.dd)),
    line(p?previous?'Без подтверждения':p.id?'Открыта':'Проверка заявки':'Ставка',p?p.asset+' '+(p.action==='call'?'↑':'↓')+' · '+p.amount:previous?'—':String(m.next)));
   if(!previous)card.append(el('small',h==='select'?'CNN и Personal согласны с движением цены за 10 секунд.':'AUD/CHF OTC · вход вниз после роста за 10 секунд.','d-rule'));
   $('dCards').append(card)
  }
  for(const r of s.recent)$('dHistory').append(line(clock(r.closed)+' · '+nam(r.strategy??r.h)+' · '+r.asset.replace('_otc','')+(r.action==='call'?' ↑':' ↓'),r.amount+'  /  '+money(r.profit),color(r.profit)));
  if(!s.recent.length)$('dHistory').textContent='Закрытых сделок пока нет';
 }
 let rev=0;
 async function refresh(stop=false){
  if(!visible())return;
  const stamp=++rev;
  try{
   const s=await api('/api/demo24'+(stop?'/stop':'')+run(),{privateRoute:true,method:stop?'POST':'GET'});
   if(stamp!==rev||!visible())return;
   if(s.error)throw Error();
   show(s)
  }catch{if(stamp===rev)$('dStatus').textContent='Нет связи с сервером. Проверьте статус повторно.'}
 }
 const terms=$('dTerms').textContent;
 function switchRun(old){
  previous=old;rev++;
  $('dTerms').textContent=old?'Архив CNN и Personal · 100 + 250':terms;
  $('dStop').hidden=old;$('dStop').disabled=true;
  $('dOld').setAttribute('aria-pressed',String(old));$('dNew').setAttribute('aria-pressed',String(!old));
  $('dCards').replaceChildren();$('dHistory').replaceChildren();$('dStatus').textContent='Загрузка…';$('dProgress').style.width='0%';
  refresh()
 }
 $('dNew').onclick=()=>switchRun(false);
 $('dOld').onclick=()=>switchRun(true);
 $('dStop').onclick=()=>{if(!previous&&confirm('Остановить новые входы до конца теста? Открытые сделки завершатся по экспирации.'))refresh(true)};
 $('dExport').onclick=async()=>{
  try{
   const archive=previous;const rows=await api('/api/demo24/history'+run(),{privateRoute:true});
   if(!visible()||!Array.isArray(rows))throw Error();
   const csv=['model,expiry_s,sent_utc,closed_utc,asset,action,amount,payout_pct,open_price,close_price,profit',...rows.map(r=>[nam(r.strategy??r.h),r.h,new Date(r.at).toISOString(),new Date(r.closed).toISOString(),r.asset,r.action,r.amount,r.payout,r.open,r.close,r.profit].join(','))].join('\n');
   const a=el('a','');a.href=URL.createObjectURL(new Blob([csv],{type:'text/csv'}));a.download=archive?'society044-archive.csv':'society044-v2.csv';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),3000)
  }catch{$('dStatus').textContent='Не удалось скачать журнал'}
 };
 document.addEventListener('terminal-session',()=>{rev++;$('dCards').replaceChildren();$('dHistory').replaceChildren();$('dStatus').textContent='Проверяем подключение…';$('dStop').disabled=true;$('dProgress').style.width='0%'});
 window.addEventListener('hashchange',()=>refresh());
 document.addEventListener('visibilitychange',()=>refresh());
 setInterval(()=>refresh(),5000);refresh()
})();
