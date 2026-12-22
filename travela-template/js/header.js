(function(){
  "use strict";
  var h=document.getElementById('aq-header');
  if(!h) return;
  var nav=document.getElementById('aq-nav'),
      burger=document.getElementById('aq-burger'),
      closeBtn=document.getElementById('aq-close'),
      backdrop=document.getElementById('aq-backdrop'),
      drops=document.querySelectorAll('.aq-drop');

  // الهيدر بيبقى أبيض أول ما الصفحة تنزل شوية
  function onScroll(){h.classList.toggle('is-solid',window.scrollY>40)}
  onScroll();window.addEventListener('scroll',onScroll,{passive:true});

  function closeDrops(){drops.forEach(function(b){b.setAttribute('aria-expanded','false')})}
  drops.forEach(function(btn){
    btn.addEventListener('click',function(e){
      e.stopPropagation();
      var open=btn.getAttribute('aria-expanded')==='true';
      closeDrops();btn.setAttribute('aria-expanded',String(!open));
    });
  });
  document.addEventListener('click',function(e){if(!e.target.closest('.aq-submenu'))closeDrops()});

  function setMenu(open){
    nav.classList.toggle('is-open',open);
    backdrop.classList.toggle('is-open',open);
    burger.setAttribute('aria-expanded',String(open));
    document.body.style.overflow=open?'hidden':'';
    (open?closeBtn:burger).focus();
  }
  burger.addEventListener('click',function(){setMenu(true)});
  closeBtn.addEventListener('click',function(){setMenu(false)});
  backdrop.addEventListener('click',function(){setMenu(false)});
  nav.querySelectorAll('a').forEach(function(a){
    a.addEventListener('click',function(){if(nav.classList.contains('is-open'))setMenu(false)});
  });

  /* desktop / mobile preview */
  var view=document.querySelector('.aq-view'),
      phone=document.getElementById('aq-phone'),
      frame=document.getElementById('aq-phone-frame'),
      phoneClose=document.getElementById('aq-phone-close');
  if(window.self!==window.top && view){ /* جوه المعاينة نفسها: نخفي الزرار */
    view.style.display='none';
    var sv=document.querySelector('.aq-sep-view'); if(sv) sv.style.display='none';
  }
  function setView(mode){
    var mobile=mode==='mobile';
    view.classList.toggle('is-mobile',mobile);
    view.querySelectorAll('.aq-view-btn').forEach(function(b){
      b.setAttribute('aria-pressed',String(b.dataset.view===mode));
    });
    document.body.classList.toggle('device-preview-open',mobile);
    if(mobile){
      frame.src=window.location.href.split('#')[0];
      phone.hidden=false;document.body.style.overflow='hidden';phoneClose.focus();
    }else{
      phone.hidden=true;document.body.style.overflow='';frame.src='about:blank';
    }
  }
  if(view && phone){
    view.querySelectorAll('.aq-view-btn').forEach(function(b){
      b.addEventListener('click',function(){setView(b.dataset.view)});
    });
    phoneClose.addEventListener('click',function(){setView('desktop');view.querySelector('[data-view="mobile"]').focus()});
    phone.addEventListener('click',function(e){if(e.target===phone)setView('desktop')});
  }

  document.addEventListener('keydown',function(e){
    if(e.key!=='Escape')return;
    if(phone && !phone.hidden){setView('desktop');return}
    if(nav.classList.contains('is-open'))setMenu(false);
    closeDrops();
  });
})();

// الريفريش بيرجع لنفس المكان اللي كنت واقف عليه (المتصفح لوحده بيرجع لأول الصفحة بسبب شاشة التحميل والصور اللي لسه بتتحمل)
(function(){
  "use strict";
  if(!('scrollRestoration' in history)) return;
  var KEY='aq:scroll:'+location.pathname+location.search;
  history.scrollRestoration='manual';
  function save(){try{sessionStorage.setItem(KEY,String(Math.round(window.scrollY)))}catch(e){}}
  window.addEventListener('pagehide',save);
  window.addEventListener('beforeunload',save);

  var nav=performance.getEntriesByType&&performance.getEntriesByType('navigation')[0];
  var type=nav?nav.type:(performance.navigation&&performance.navigation.type===1?'reload':'');
  if(type!=='reload'&&type!=='back_forward') return;
  if(location.hash) return;
  var y=0;try{y=+sessionStorage.getItem(KEY)||0}catch(e){}
  if(!y) return;

  // بنرجع للمكان كذا مرة لحد ما الصفحة تكمل (الصور والمحتوى بيطوّلوا الصفحة)، ونبطل أول ما الزائر يحرك بنفسه
  var stopped=false,obs=null;
  function stop(){
    if(stopped) return;
    stopped=true;if(obs)obs.disconnect();
    ['wheel','touchstart','keydown','mousedown'].forEach(function(ev){window.removeEventListener(ev,stop,true)});
  }
  ['wheel','touchstart','keydown','mousedown'].forEach(function(ev){window.addEventListener(ev,stop,{capture:true,passive:true})});
  function go(){if(!stopped&&Math.abs(window.scrollY-y)>2)window.scrollTo({top:y,left:0,behavior:'instant'})}
  go();
  if(window.ResizeObserver){obs=new ResizeObserver(go);obs.observe(document.body)}
  window.addEventListener('load',function(){go();setTimeout(stop,2500)});
  document.addEventListener('aq:loader-done',function(){go();setTimeout(go,100)});
  setTimeout(stop,9000);
})();
