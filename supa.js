/* Capa de datos: misma API que usaba la app (db.collection/doc/onSnapshot/set/update/delete/add)
   pero sobre Supabase (tabla docs + tiempo real). */
(function(){
  const cfg=window.APP_CONFIG||{};
  const configured=cfg.url&&!/TU-PROYECTO/.test(cfg.url)&&cfg.anonKey&&!/TU-ANON/.test(cfg.anonKey);
  const SB={configured,sb:null,user:null,hh:null,db:null,onAuth:null};
  window.SB=SB;
  if(!configured||!window.supabase)return;
  const sb=SB.sb=window.supabase.createClient(cfg.url,cfg.anonKey,{auth:{persistSession:true,autoRefreshToken:true,detectSessionInUrl:true}});
  const cache={};            // coll -> Map(id -> data)
  const subs=[];             // {coll,id|null,cb,err}
  let channel=null;
  const coll=c=>cache[c]||(cache[c]=new Map());
  const snapDoc=(c,id)=>{const has=coll(c).has(id);return{exists:has,id,data:()=>has?coll(c).get(id):undefined}};
  const snapColl=c=>({docs:[...coll(c)].map(([id,d])=>({id,data:()=>d}))});
  function notify(c,id){
    subs.forEach(s=>{if(s.coll!==c)return;if(s.id==null)s.cb(snapColl(c));else if(s.id===id)s.cb(snapDoc(c,id))});
  }
  function notifyAll(){subs.forEach(s=>s.id==null?s.cb(snapColl(s.coll)):s.cb(snapDoc(s.coll,s.id)))}
  function deepMerge(a,b){
    if(a&&b&&typeof a==='object'&&typeof b==='object'&&!Array.isArray(a)&&!Array.isArray(b)){
      const o=Object.assign({},a);for(const k of Object.keys(b))o[k]=k in a?deepMerge(a[k],b[k]):b[k];return o}
    return b;
  }
  async function load(){
    const{data,error}=await sb.from('docs').select('coll,id,data').eq('household_id',SB.hh.id);
    if(error)throw error;
    Object.keys(cache).forEach(k=>cache[k].clear());
    data.forEach(r=>coll(r.coll).set(r.id,r.data));
    notifyAll();
  }
  function listen(){
    if(channel)sb.removeChannel(channel);
    channel=sb.channel('docs-'+SB.hh.id).on('postgres_changes',{event:'*',schema:'public',table:'docs'},p=>{
      if(p.eventType==='DELETE'){const o=p.old||{};if(o.household_id&&o.household_id!==SB.hh.id)return;coll(o.coll).delete(o.id);notify(o.coll,o.id)}
      else{const n=p.new;if(n.household_id!==SB.hh.id)return;coll(n.coll).set(n.id,n.data);notify(n.coll,n.id)}
    }).subscribe();
  }
  const hid=()=>SB.hh.id;
  const wrap=async q=>{const r=await q;if(r.error){const e=new Error(r.error.message);e.code=r.error.code;throw e}return r};
  function mkdb(){
    const ref=(c,id)=>({
      onSnapshot(cb,err){const s={coll:c,id,cb,err};subs.push(s);setTimeout(()=>cb(snapDoc(c,id)),0);return()=>{const i=subs.indexOf(s);if(i>=0)subs.splice(i,1)}},
      async set(data){coll(c).set(id,data);notify(c,id);await wrap(sb.from('docs').upsert({household_id:hid(),coll:c,id,data,updated_at:new Date().toISOString()}))},
      async update(patch){coll(c).set(id,deepMerge(coll(c).get(id)||{},patch));notify(c,id);await wrap(sb.rpc('merge_doc',{p_h:hid(),p_coll:c,p_id:id,p_patch:patch}))},
      async delete(){coll(c).delete(id);notify(c,id);await wrap(sb.from('docs').delete().eq('household_id',hid()).eq('coll',c).eq('id',id))}
    });
    return{
      doc(path){const[c,id]=path.split('/');return ref(c,id)},
      collection(c){return{
        onSnapshot(cb,err){const s={coll:c,id:null,cb,err};subs.push(s);setTimeout(()=>cb(snapColl(c)),0);return()=>{const i=subs.indexOf(s);if(i>=0)subs.splice(i,1)}},
        async add(data){const id=(crypto.randomUUID?crypto.randomUUID():String(Date.now())+Math.random().toString(16).slice(2)).replace(/-/g,'').slice(0,20);await ref(c,id).set(data);return ref(c,id)}
      }}
    };
  }
  SB.snapshotAll=()=>{const o={};Object.keys(cache).forEach(c=>{o[c]=Object.fromEntries(coll(c))});return o};
  SB.importAll=async obj=>{
    const rows=[];for(const c of Object.keys(obj))for(const id of Object.keys(obj[c]||{}))rows.push({household_id:hid(),coll:c,id,data:obj[c][id]});
    if(!rows.length)return 0;await wrap(sb.from('docs').upsert(rows));rows.forEach(r=>coll(r.coll).set(r.id,r.data));notifyAll();return rows.length};
  SB.signIn=(email,password)=>sb.auth.signInWithPassword({email,password});
  SB.signUp=(email,password)=>sb.auth.signUp({email,password,options:{emailRedirectTo:location.origin+location.pathname}});
  SB.magic=email=>sb.auth.signInWithOtp({email,options:{emailRedirectTo:location.origin+location.pathname}});
  SB.signOut=()=>sb.auth.signOut();
  SB.createHousehold=async name=>{const r=await wrap(sb.rpc('create_household',{p_name:name}));return r.data};
  SB.joinHousehold=async code=>{const r=await wrap(sb.rpc('join_household',{p_code:code}));return r.data};
  /* Devuelve 'login' | 'hogar' | 'ok' */
  SB.init=async()=>{
    const{data:{session}}=await sb.auth.getSession();
    SB.user=session&&session.user||null;
    if(!SB.user)return'login';
    const r=await wrap(sb.rpc('my_household'));
    SB.hh=r.data&&r.data[0]||null;
    if(!SB.hh)return'hogar';
    await SB.start();return'ok';
  };
  SB.start=async()=>{SB.db=mkdb();listen();await load()};
  sb.auth.onAuthStateChange((ev)=>{if(ev==='SIGNED_IN'&&!SB.user&&SB.onAuth)SB.onAuth();if(ev==='SIGNED_OUT')location.reload()});
  document.addEventListener('visibilitychange',()=>{if(!document.hidden&&SB.hh)load().catch(()=>{})});
})();
