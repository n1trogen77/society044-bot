(() => {
  $('askExit').addEventListener('click',()=>{$('exitAccount').textContent=$('userMail').textContent;});
  $('exitDialog').addEventListener('click',e=>{
    if(e.target!==$('exitDialog'))return;
    const r=e.target.getBoundingClientRect();
    if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)e.target.close();
  });

  let records=[];
  const storeKey=()=> '044_signal_history_'+sessionUser.id;
  const time = new Intl.DateTimeFormat('ru-RU',{hour:'2-digit',minute:'2-digit'});
  const dir = d => d==='long'?'Вверх':d==='short'?'Вниз':'Ждите';
  function record(signal) {
    if(!sessionUser)return;
    records.unshift({pair:signal.pair,expiry:signal.expiry,direction:signal.pct<65?'neutral':signal.direction,at:signal.receivedAt});
    records.length = Math.min(20,records.length);
    try {localStorage.setItem(storeKey(),JSON.stringify(records));} catch {}
    drawLog();
  }
  document.addEventListener('terminal-signal',e=>record(e.detail));

  function drawLog(){
    const log=$('logRows');
    log.replaceChildren();
    for(const r of records){
      const row=document.createElement('div');
      row.append(chatNode('b','',r.pair),chatNode('span','',timeLabel(r.expiry)),
        chatNode('span','',dir(r.direction)),chatNode('time','',time.format(r.at)));
      log.append(row);
    }
    if(!records.length)log.textContent='Здесь появятся последние сигналы.';
  }
  function loadSession(){
    records=[];
    if(sessionUser)try{
      const data=JSON.parse(localStorage.getItem(storeKey()));
      if(Array.isArray(data))records=data.filter(r=>r&&typeof r.pair==='string'&&Number.isFinite(r.at)&&Math.abs(r.at)<8.64e15&&Number.isFinite(r.expiry)).slice(0,20);
    }catch{}
    drawLog();
  }
  $('showLog').onclick=()=>$('manualLog').showModal();
  document.addEventListener('terminal-session',loadSession);
  loadSession();
})();
