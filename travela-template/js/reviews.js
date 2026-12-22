(function(){
  if(!document.getElementById('reviews')) return;

  // التقييمات جاية من السيرفر: اللي صاحب الشركة وافق عليها بس
  var isLocal=location.hostname==='localhost'||location.hostname==='127.0.0.1';
  var API=window.MH_API_BASE||(isLocal?'http://localhost:4001':'');

  // islands/diving/desert: رحلات قديمة، سايبينهم عشان التقييمات اللي اتكتبت عليهم تفضل ظاهرة باسم الرحلة
  var TRIPS={orangebay:'Orange Bay',hulahula:'Hula Hula Beach Island',speedboat:'Speedboat trip',transfer:'Hotel transfer',islands:'Boat & islands',diving:'Snorkeling & diving',desert:'Desert safari'};
  var reviews=[], loaded=false;

  var PAGE=window.matchMedia('(max-width:600px)').matches?3:6, shown=PAGE, filter='all';
  var $=function(id){return document.getElementById(id)};
  function stars(n,size){var s='';for(var i=1;i<=5;i++)s+='<svg width="'+size+'" height="'+size+'" style="opacity:'+(i<=n?1:.25)+'"><use href="#aq-star"/></svg>';return s}
  function esc(t){var d=document.createElement('div');d.textContent=t==null?'':String(t);return d.innerHTML}
  function dateOf(r){
    if(r.dateLabel) return r.dateLabel;
    var d=new Date(r.createdAt);
    return isNaN(d)?'':d.toLocaleString('en',{month:'short'})+' '+d.getFullYear();
  }

  // لينكات المصادر اللي لسه ملهاش عنوان حقيقي متظهرش
  document.querySelectorAll('#reviews .aq-source').forEach(function(a){
    if(a.getAttribute('href')==='#') a.hidden=true;
  });

  function renderSummary(){
    var n=reviews.length,sum=0,c=[0,0,0,0,0,0];
    reviews.forEach(function(r){sum+=r.rating;c[r.rating]++});
    var avg=n?sum/n:0;
    $('aq-avg').textContent=n?avg.toFixed(1):'–';
    $('aq-avg-stars').innerHTML=stars(Math.round(avg),18);
    $('aq-count').textContent=n?'Based on '+n+' review'+(n===1?'':'s'):(loaded?'No reviews yet':'Loading reviews…');
    var h='';
    for(var s=5;s>=1;s--){var p=n?Math.round(c[s]/n*100):0;
      h+='<li><span>'+s+'★</span><span class="aq-bar-track"><span class="aq-bar-fill" style="width:'+p+'%"></span></span><span>'+p+'%</span></li>';}
    $('aq-bars').innerHTML=h;
  }

  function renderFilters(){
    var counts={all:reviews.length};
    reviews.forEach(function(r){counts[r.trip]=(counts[r.trip]||0)+1});
    if(reviews.length<2){$('aq-filters').innerHTML='';return}
    var h='<button class="aq-chip-btn" data-f="all" aria-pressed="'+(filter==='all')+'">All<small>'+counts.all+'</small></button>';
    Object.keys(TRIPS).forEach(function(k){
      if(!counts[k]) return;
      h+='<button class="aq-chip-btn" data-f="'+k+'" aria-pressed="'+(filter===k)+'">'+TRIPS[k]+'<small>'+counts[k]+'</small></button>';
    });
    $('aq-filters').innerHTML=h;
  }

  function sourceBadge(r){
    if(!r.source||r.source==='Website') return '';
    var label='via '+esc(r.source);
    return r.sourceUrl?'<a class="aq-src-badge" href="'+esc(r.sourceUrl)+'" target="_blank" rel="noopener">'+label+'</a>':'<span class="aq-src-badge">'+label+'</span>';
  }

  function renderFeed(){
    var list=reviews.filter(function(r){return filter==='all'||r.trip===filter});
    if(!list.length){
      $('aq-feed').innerHTML='<div class="aq-empty">'+(loaded?'No reviews yet. Been on a trip with us? Be the first to share it.':'Loading reviews…')+'</div>';
      $('aq-more').hidden=true;return;
    }
    $('aq-feed').innerHTML=list.slice(0,shown).map(function(r,i){
      var lead=i===0&&filter==='all'&&list.length>1;
      return '<article class="aq-review'+(lead?' aq-review--lead':'')+'">'+
        '<div class="aq-review-head"><span class="aq-avatar" aria-hidden="true">'+esc(r.name.charAt(0))+'</span>'+
        '<div class="aq-who"><b>'+esc(r.name)+'</b><span>'+esc(r.country||'')+(r.country?', ':'')+esc(dateOf(r))+'</span></div>'+
        sourceBadge(r)+'</div>'+
        '<div class="aq-review-row"><span class="aq-trip-tag">'+esc(TRIPS[r.trip]||r.trip)+'</span><span class="aq-stars" role="img" aria-label="'+r.rating+' out of 5 stars">'+stars(r.rating,16)+'</span></div>'+
        '<p>'+esc(r.text)+'</p>'+
        (r.reply?'<div class="aq-reply"><b>Reply from Aqua Trip</b>'+esc(r.reply)+'</div>':'')+
      '</article>';
    }).join('');
    $('aq-more').hidden=list.length<=shown;
  }

  function renderAll(){renderSummary();renderFilters();renderFeed()}
  renderAll();

  fetch(API+'/api/reviews').then(function(r){return r.ok?r.json():{reviews:[]}}).catch(function(){return {reviews:[]}})
    .then(function(d){reviews=d.reviews||[];loaded=true;renderAll()});

  $('aq-filters').addEventListener('click',function(e){
    var b=e.target.closest('[data-f]');if(!b)return;
    filter=b.dataset.f;shown=PAGE;renderFilters();renderFeed();
  });
  $('aq-more').addEventListener('click',function(){shown+=PAGE;renderFeed()});

  /* ===== modal ===== */
  var modal=$('aq-modal'),form=$('aq-form'),done=$('aq-done');
  var labels=['','Poor','Fair','Good','Very good','Excellent'];
  var submitBtn=form.querySelector('[type=submit]');
  var sendErr=document.createElement('div');
  sendErr.className='aq-err';sendErr.setAttribute('role','alert');sendErr.style.marginBottom='10px';
  form.querySelector('.aq-form-actions').before(sendErr);

  $('aq-write').addEventListener('click',function(){
    form.reset();form.hidden=false;done.hidden=true;$('aq-rate-text').textContent='';$('aq-chars').textContent='0';
    sendErr.style.display='none';
    form.querySelectorAll('.is-bad').forEach(function(f){f.classList.remove('is-bad')});
    modal.showModal();
  });
  modal.addEventListener('click',function(e){
    if(e.target.closest('[data-close]')||e.target===modal) modal.close();
  });
  form.addEventListener('change',function(e){
    if(e.target.name==='rating'){$('aq-rate-text').textContent=labels[e.target.value];$('f-rate').classList.remove('is-bad')}
  });
  $('aq-text').addEventListener('input',function(){$('aq-chars').textContent=this.value.length});

  form.addEventListener('submit',function(e){
    e.preventDefault();
    var rating=form.querySelector('[name=rating]:checked');
    var name=$('aq-name').value.trim(),text=$('aq-text').value.trim();
    var ok=true;
    $('f-rate').classList.toggle('is-bad',!rating);if(!rating)ok=false;
    $('f-name').classList.toggle('is-bad',!name);if(!name)ok=false;
    $('f-text').classList.toggle('is-bad',text.length<20);if(text.length<20)ok=false;
    if(!ok){var bad=form.querySelector('.is-bad input,.is-bad textarea');if(bad)bad.focus();return}

    var body={name:name,country:$('aq-country').value.trim(),rating:+rating.value,trip:$('aq-trip').value,text:text,
      website:(form.querySelector('[name=website]')||{}).value||''};
    sendErr.style.display='none';
    submitBtn.disabled=true;
    fetch(API+'/api/reviews',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
      .then(function(r){
        submitBtn.disabled=false;
        if(!r.ok) throw new Error(r.status===429?'Too many reviews from here. Please try again later.':'Could not send your review. Please try again.');
        form.hidden=true;done.hidden=false;done.querySelector('button').focus();
      })
      .catch(function(err){
        submitBtn.disabled=false;
        sendErr.textContent=err.message&&err.message.indexOf('review')!==-1?err.message:'Could not reach the server. Please try again.';
        sendErr.style.display='block';
      });
  });
})();
