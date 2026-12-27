(() => {
  $('askExit').addEventListener('click',()=>{$('exitAccount').textContent=$('userMail').textContent;});
  $('exitDialog').addEventListener('click',e=>{
    if(e.target!==$('exitDialog'))return;
    const r=e.target.getBoundingClientRect();
    if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)e.target.close();
  });

  let records=[];
  const storeKey=()=> '044_signal_history_'+sessionUser.id;
  const live = p => p.status === 'live';
  const payout = p => live(p) ? (Number.isFinite(p.payout)&&p.payout>0?p.payout+'%'+(p.payoutAgeSec>=60?' · '+Math.floor(p.payoutAgeSec/60)+' мин назад':''):'—') : statusLabels[p.status];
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
  let pair='', expiry=60, expanded=false, busy=false, timer;
  function drawLog() {
    const limit=mobilePairs.matches?3:5;
    $('allHistory').hidden=records.length<=limit;
    const rows=records.slice(0,expanded?20:limit).map(r=>{
      const row=document.createElement('button');
      row.className='journal-row';
      row.disabled=busy||!expiries.has(r.expiry)||!pairs.some(p=>live(p)&&p.id===r.pair);
      const asset=document.createElement('span');
      asset.textContent=r.pair;
      const duration=document.createElement('small');
      duration.textContent=timeLabel(r.expiry);
      const side=document.createElement('b');
      side.textContent=dir(r.direction);
      side.className=r.direction;
      const timestamp=document.createElement('time');
      timestamp.textContent=time.format(r.at);
      row.append(asset,duration,side,timestamp);
      row.onclick=()=>{
        openOrder(r.pair,r.expiry);
      };
      return row;
    });
    $('historyRows').replaceChildren(...(rows.length?rows:[emptyText('Здесь появятся сигналы, которые вы запросите на этом устройстве.','journal-note')]));
    $('allHistory').textContent=expanded?'Свернуть':'Все ('+records.length+')';
  }
  let filter='all',sort='pay',ascending=false;
  function watchlist() {
    const stars=favorites();
    const key=value=>value.toUpperCase().replace(/[^A-Z0-9]/g,'');
    const query=key($('marketSearch').value);
    const filtered=pairs.filter(p=>key(p.id).includes(query)&&(filter==='all'||(filter==='regular'&&!p.otc)||(filter==='otc'&&p.otc)||(filter==='saved'&&stars.has(p.id))));
    filtered.sort((a,b)=>Number(live(b))-Number(live(a))||(sort==='pay'?Number(a.payout==null)-Number(b.payout==null):0)||(ascending?1:-1)*(sort==='pay'?a.payout-b.payout:a.id.localeCompare(b.id)));
    $('sortPay').classList.toggle('sorted',sort==='pay');
    $('sortName').classList.toggle('sorted',sort==='name');
    const rows=filtered.map(p=>{
      const row=document.createElement('div');
      row.className='watch-row';
      const star=document.createElement('button');
      star.className='watch-star';
      star.innerHTML='<svg viewBox="0 0 24 24"><path d="M12 3 14.9 9 21.5 10 16.7 14.6 17.9 21 12 17.9 6.1 21 7.3 14.6 2.5 10 9.1 9Z"/></svg>';
      star.setAttribute('aria-label','Избранное '+p.id);
      star.setAttribute('aria-pressed',String(stars.has(p.id)));
      star.onclick=()=>{
        if(stars.has(p.id))stars.delete(p.id);else stars.add(p.id);
        localStorage.setItem(starKey(),JSON.stringify([...stars]));
        renderPairLists();
        drawSaved();
        watchlist();
      };
      const link=document.createElement('button');
      link.className='watch-instrument';
      link.disabled=!live(p);
      addPairLabel(link,p);
      link.onclick=()=>{openOrder(p.id,expiry);};
      row.append(star,link);
      return row;
    });
    $('watchRows').replaceChildren(...(rows.length?rows:[emptyText(query?'Пары не найдены':'Отметьте звёздочкой пары, которые хотите видеть здесь.')]));
  }
  {
    for(const button of document.querySelectorAll('[data-filter]')) button.onclick=()=>{
      filter=button.dataset.filter;
      for(const b of document.querySelectorAll('[data-filter]')) b.setAttribute('aria-pressed',String(b===button));
      watchlist();
    };
    function changeSort(key) {
      ascending=sort===key?!ascending:key==='name';
      sort=key;
      watchlist();
    }
    $('sortName').onclick=()=>changeSort('name');
    $('sortPay').onclick=()=>changeSort('pay');
  }
  const chooser=$('chooser');
  function addPairLabel(button,p){
    const name=document.createElement('span');
    name.textContent=p.id.replace(/ OTC$/,'');
    if(p.otc){
      const suffix=document.createElement('small');
      suffix.textContent=' OTC';
      name.append(suffix);
    }
    const pay=document.createElement('span');
    pay.textContent=payout(p);
    button.append(name,pay);
  }
  function drawSaved(){
    const saved=[...favorites()].map(id=>pairs.find(p=>p.id===id)).filter(Boolean);
    const buttons=saved.map(p=>{
      const b=document.createElement('button');
      b.disabled=!live(p);
      addPairLabel(b,p);
      b.setAttribute('aria-label',p.id+' · Выплата '+payout(p));
      b.onclick=()=>openOrder(p.id,expiry);
      return b;
    });
    if(!buttons.length){
      const add=document.createElement('button');
      add.className='start-saving';
      add.textContent='Добавить пары';
      add.onclick=()=>$('manage').click();
      buttons.push(add);
    }
    $('favoritesRail').replaceChildren(...buttons);
  }
  function sheet(order,title){
    $('sheetTitle').textContent=title;
    $('sheetTitle').classList.toggle('sr-only',!order);
    $('marketSearch').hidden=order;
    if(mobilePairs.matches)$('sheetOrder').hidden=!order;
    $('sheetMarket').hidden=order;
    if(!chooser.open)chooser.showModal();
    chooser.scrollTop=0;
  }
  $('marketSearch').oninput=watchlist;
  $('orderPair').onclick=$('manage').onclick=()=>{
    $('marketSearch').value='';
    document.querySelector('[data-filter=all]').click();
    sheet(false,'Валютные пары');
  };
  $('dismissSheet').onclick=()=>chooser.close();
  chooser.onclick=e=>{
    if(e.target!==chooser)return;
    const box=chooser.getBoundingClientRect();
    if(e.clientY<box.top||e.clientY>box.bottom||e.clientX<box.left||e.clientX>box.right)chooser.close();
  };
  $('allHistory').onclick=()=>{expanded=!expanded;drawLog();};
  function openOrder(id,seconds){
    const asset=pairs.find(p=>p.id===id&&live(p));
    if(!asset||busy)return;
    resetResult();
    pair=id;
    expiry=seconds;
    $('quickMessage').textContent='';
    updateOrder(asset);
    if(mobilePairs.matches)sheet(true,id);
    else {
      if(chooser.open)chooser.close();
      $('deskOrder').scrollIntoView({block:'nearest'});
      $('requestNow').focus({preventScroll:true});
    }
  }
  function updateOrder(asset){
    $('orderName').textContent=asset?.id||'Нет открытых пар';
    $('orderPay').textContent=asset?'Выплата '+payout(asset):'';
    $('requestNow').disabled=busy||!asset;
    $('sheetOrder').querySelector('.expiries').hidden=!asset;
    if(!asset)return;
    $('chosenPay').textContent='Выплата '+payout(asset)+' · Время сделки';
    const choices=Array.from(expiries,([n,label])=>{
      const b=document.createElement('button');
      b.textContent=label;
      b.setAttribute('aria-pressed',String(n===expiry));
      b.onclick=()=>{
        if(busy)return;
        expiry=n;
        $('quickMessage').textContent='';
        for(const node of choices)node.setAttribute('aria-pressed',String(node===b));
      };
      return b;
    });
    $('sheetOrder').querySelector('.expiries').replaceChildren(...choices);
  }
  function placeOrder(){
    if(chooser.open)chooser.close();
    const small=mobilePairs.matches;
    (small?chooser:$('deskOrder')).append($('sheetOrder'));
    $('sheetOrder').hidden=small;
    drawLog();
  }
  mobilePairs.addEventListener('change',placeOrder);
  placeOrder();
  function showResult(r){
    const duration=Math.min(30,Math.max(5,Math.round(r.expiry/3)));
    const end=r.at+duration*1000;
    clearInterval(timer);
    const main=document.querySelector('.pulse-copy');
    main.hidden=true;
    $('activeReading').hidden=false;
    $('activeAsset').textContent=r.pair+' · '+timeLabel(r.expiry);
    $('activeSide').textContent=dir(r.direction).toUpperCase();
    $('activeSide').className=r.direction;
    StudioBear.mount($('marketBear'),r.direction==='long'?1:r.direction==='short'?2:0);
    const tick=()=>{
      const left=Math.ceil((end-Date.now())/1000);
      if(left>0){$('remaining').textContent=r.direction==='neutral'?'Слабый сигнал':'Актуален ещё '+left+' сек';return;}
      clearInterval(timer);
      main.hidden=false;
      $('activeReading').hidden=true;
      StudioBear.mount($('marketBear'),0);
    };
    timer=setInterval(tick,250);
    tick();
    window.scrollTo({top:0});
  }
  let version=0;
  chooser.onclose=()=>{if(mobilePairs.matches)version++;};
  window.addEventListener('hashchange',()=>{version++;if(chooser.open)chooser.close();});
  $('requestNow').onclick=async()=>{
    if(busy||!sessionUser||!pairs.some(p=>live(p)&&p.id===pair))return;
    const current=version;
    const revision=sessionRevision;
    $('quickMessage').textContent='';
    resetResult();
    busy=true;
    $('orderPair').disabled=$('manage').disabled=true;
    $('requestNow').disabled=true;
    $('requestNow').textContent='Анализируем…';
    try{
      const result=await requestSignal(pair,expiry);
      if(current!==version||revision!==sessionRevision||(mobilePairs.matches&&!chooser.open))return;
      if(!result.available){
        $('quickMessage').textContent=signalErrors[result.reason]||'Сигнал недоступен. Повторите запрос позже.';
        if(result.reason==='market_closed')refreshMarket();
        return;
      }
      if(result.pair!==pair||!pairs.some(p=>live(p)&&p.id===pair))return;
      busy=false;
      record(result);
      if(chooser.open)chooser.close();
      showResult(records[0]);
    }catch{
      if(current===version && revision===sessionRevision)$('quickMessage').textContent='Не удалось получить сигнал. Проверьте соединение.';
    }finally{
      busy=false;
      $('orderPair').disabled=$('manage').disabled=false;
      $('requestNow').disabled=!pairs.some(p=>live(p)&&p.id===pair);
      $('requestNow').textContent='Получить сигнал';
    }
  };
  function render(){
    const open=pairs.filter(live);
    const saved=favorites();
    const selected=pair ? open.find(p=>p.id===pair) : open.find(p=>saved.has(p.id))||open.find(p=>p.id==='EUR/USD')||open[0];
    if(!selected && timer)resetResult();
    if(selected)pair=selected.id;
    updateOrder(selected);
    if(pair&&!selected)$('orderName').textContent=pair+' · недоступна';
    $('openCount').textContent=feed==='ready'?open.length:'—';
    $('ofTotal').textContent=pairs.length?'из '+pairs.length:'';
    $('regularCount').textContent='Рынок  '+open.filter(p=>!p.otc).length;
    $('otcCount').textContent='OTC  '+open.filter(p=>p.otc).length;
    $('marketMeter').replaceChildren(...pairs.map(p=>{
      const bar=document.createElement('i');
      if(live(p))bar.className='live';
      return bar;
    }));
    drawSaved();
    drawLog();
    watchlist();
  }
  function resetResult(){
    clearInterval(timer);
    timer=null;
    document.querySelector('.pulse-copy').hidden=false;
    $('activeReading').hidden=true;
    StudioBear.mount($('marketBear'),0);
  }
  function loadSession(){
    version++;
    if(chooser.open)chooser.close();
    resetResult();
    records=[];
    if(sessionUser)try{
      const data=JSON.parse(localStorage.getItem(storeKey()));
      if(Array.isArray(data))records=data.filter(r=>r&&typeof r.pair==='string'&&Number.isFinite(r.at)&&(r.expiry===15||expiries.has(r.expiry))).slice(0,20);
    }catch{}
    pair='';
    expiry=60;
    expanded=false;
    $('quickMessage').textContent='';
    render();
  }
  document.addEventListener('terminal-session',loadSession);
  document.addEventListener('terminal-market',render);
  loadSession();
})();
