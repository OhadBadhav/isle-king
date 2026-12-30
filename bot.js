/* ============================================================
   ISLE KING — computer players for Classic and Cities & Knights.
   Loaded after the main script in index.html and uses its globals
   (G, BOARD, applyAction, ...).  Bots play through the same
   applyAction() as people, so they can never make an illegal move,
   and they only look at public information: an opponent's card COUNT,
   never which cards (except when a card like the Spy reveals them).

   How it thinks: every possible project (settlement, city, city
   improvement, knight, wall, development card, longest road) becomes a "goal" with a
   cost and a value in victory-point equivalents.  worth(hand) is the
   discounted value of the best goals that hand can reach, so buying,
   trading, discarding and card play are all the same question:
   "which choice leaves me best off?"
   ============================================================ */
const Bot=((Math,Object)=>{
  // ---------- tunable weights ----------
  const DEFAULTS={
    card:0.11,        // VP value of one average card
    gamma:0.965,      // discount per dice roll of waiting
    rollsPerVP:5.5,   // how many more rolls each missing VP is assumed to take
    prog:0.32,        // value of drawing a progress card
    metro:2.6,        // value of a metropolis (2 VP + a city safe from barbarians)
    metroChance:0.65, // how much of that counts while still climbing the track
    loseCity:1.9,     // cost of a pillaged city
    defender:1.0,     // value of the Defender of the Isle card
    knight:0.14,      // value of a knight beyond barbarian defence
    road:1.5,         // value of taking Longest Road
    tempo:0.03,       // small push to spend now rather than later
    spare:0.06,       // value of simply holding a card
    burn:0.06,        // cost of each card handed to the bank in a 4:1 / 3:1 / 2:1 swap
    offerMin:0.25,    // how much better a trade must make things before a bot proposes it
    counterMin:0.12,  // the same for answering a person's offer with a deal of its own
    behind:0.35,      // robber and Inventor: how much less an opponent matters for each point they are behind the first one
    shunWin:2,        // no trades with a player this close to winning ...
    shunLead:4,       // ... or with a leader this many points ahead of the bot
    // How strong an opponent is: their points plus what is within reach, in points. Measured over 1,240 simulated games (what
    // helps to win as much as a point does); income is set lower, as the robber counts what a hex brings in anyway.
    signs:{road1:1.4,road2:0.9,income:1.5,cards:0.2,spots:0.4,metro1:1.8,metro2:0.6,prog:0.3,army:0.1},
  };
  const CLASSIC={...DEFAULTS,             // Classic: 10 points, no commodities, development cards
    dev:1,            // scales the value of buying a development card
    devProg:0.6,      // value of a Road Building / Year of Plenty / Monopoly card
    rob:0.3,          // value of moving the robber and stealing a card with a Knight
    army:1.7,         // value of taking Largest Army
    shunLead:3,
    signs:{road1:1.4,road2:0.9,income:1.5,cards:0.2,spots:0.4,army1:1,army1no:0.9,army2:0.5,dev:0.8},
    spare:0.02, tempo:0.12,   // cards are worth less in the hand here: spend sooner
  };
  const seatW={};                       // per-seat overrides (used by the tests to compare versions)
  const W=s=>seatW[s]||(G.ck?DEFAULTS:CLASSIC);
  const CARD_W={wood:.95,brick:.95,sheep:.9,wheat:1.15,ore:1.2,paper:1.3,cloth:1.3,coin:1.3};
  const KEYS=RES.concat(COMM);
  const sum=a=>a.reduce((x,y)=>x+y,0);
  const best=(list,f)=>{ let b=null,bv=-Infinity; for(const x of list){ const v=f(x); if(v>bv){bv=v;b=x;} } return b; };
  const handSize=h=>KEYS.reduce((s,k)=>s+(h[k]||0),0);
  const addTo=(h,d,m=1)=>{ const o={...h}; for(const k in d) o[k]=(o[k]||0)+m*d[k]; return o; };
  const others=s=>G.players.filter(p=>p.idx!==s);
  const vtx=v=>BOARD.geo.vertices[v];
  const hexOf=h=>BOARD.geo.hexes[h];
  const isBotSeat=s=>!!(G&&G.players[s]&&G.players[s].bot);

  // ---------- production ----------
  // expected cards per roll that a building on `vid` yields
  function yieldOf(vid,city,into={}){
    for(const hid of vtx(vid).hexes){ const h=hexOf(hid); if(h.res==="desert"||h.num==null) continue;
      const p=pipsOf(h.num)/36*(hid===G.robberHex?0.6:1);
      if(!city) into[h.res]=(into[h.res]||0)+p;
      else if(G.ck&&COMM_OF[h.res]){ into[h.res]=(into[h.res]||0)+p; into[COMM_OF[h.res]]=(into[COMM_OF[h.res]]||0)+p; }
      else into[h.res]=(into[h.res]||0)+2*p; }
    return into; }
  function income(s){ const P=G.players[s], inc={}; for(const k of KEYS) inc[k]=0;
    for(const v of P.settlements) yieldOf(v,false,inc);
    for(const v of P.cities) yieldOf(v,true,inc);
    return inc; }
  // more of what you already have plenty of is worth less
  const flow=(k,x)=>CARD_W[k]*0.3*Math.log(1+x/0.3);
  function flowGain(inc,extra){ let v=0; for(const k in extra) v+=flow(k,(inc[k]||0)+extra[k])-flow(k,inc[k]||0); return v; }

  // ---------- one bot's view of the table ----------
  function view(s){
    const P=G.players[s], w=W(s), n=G.players.length, inc=income(s), ratio={};
    for(const k of KEYS) ratio[k]=getTradeRatio(s,k);
    const lead=Math.max(...G.players.map(visibleVP));
    const H=Math.max(4,Math.min(55,(winVP()-lead)*w.rollsPerVP));      // rolls left in the game, roughly
    const disc=[1]; for(let i=1;i<=280;i++) disc[i]=disc[i-1]*w.gamma;
    return {s,P,w,n,inc,ratio,H,incV:vec(inc),ratV:vec(ratio),disc,mine:totalVP(P),limit:handLimit(P),
      // rolls until I can spend cards again: with 5 or 6 players everybody may build after every turn
      wait:G.special||isBig(n)&&s!==G.current?1:s===G.current?n:Math.max(1,(s-G.current+n)%n)}; }

  function portValue(V,vid){ let v=0;
    for(const p of BOARD.ports) if(p.v1===vid||p.v2===vid)
      v=Math.max(v, p.type==="3:1"?(Math.min(...RES.map(r=>V.ratio[r]))>3?0.22:0.05)
                                  :(V.ratio[p.resource]>2?0.1+1.1*(V.inc[p.resource]||0):0));
    return v*V.H/40; }
  function settleValue(V,vid){ return 1+V.H*V.w.card*flowGain(V.inc,yieldOf(vid,false))+portValue(V,vid); }
  function cityValue(V,vid){ const a=yieldOf(vid,false), b=yieldOf(vid,true), d={}; for(const k in b) d[k]=b[k]-(a[k]||0);
    let v=1+V.H*V.w.card*flowGain(V.inc,d);
    if(!G.ck) return v;
    if(!V.P.cities.size) v+=1.2;                            // improvements need a city
    return v-0.25*Math.max(0,-raidOutcome(V,0,1)); }

  // ---------- barbarians ----------
  // chance of at least k ships in the next `rolls` event dice
  function shipOdds(k,rolls){ if(k<=0) return 1; let p=0,c=1; for(let i=0;i<=rolls;i++){ if(i>=k) p+=c; c=c*(rolls-i)/(i+1); } return p/Math.pow(2,rolls); }
  // what the next raid is worth to me with `extra` more active strength (and `cities` more cities)
  function raidOutcome(V,extra,cities=0){
    const me=knightStrength(V.P)+extra, str=barbStrength()+cities; let tot=0;
    const losable=q=>ckLosableCities(q.idx).length>0;
    for(const share of [0,0.5,1]){          // opponents wake none / half / all of their sleeping knights
      const opp=others(V.s).map(q=>({q,k:Math.floor(knightStrength(q)+share*(knightStrength(q,false)-knightStrength(q)))}));
      const def=me+sum(opp.map(o=>o.k)), top=Math.max(0,...opp.map(o=>o.k));
      if(def>=str){ if(me>top) tot+=V.w.defender; else if(me===top&&me>0) tot+=V.w.prog; }
      else if(losable(V.P)||cities){ const low=Math.min(99,...opp.filter(o=>losable(o.q)).map(o=>o.k));
        if(me<=low) tot-=V.w.loseCity; else tot+=0.3; } }
    return tot/3; }
  // value per point of strength: best average step, since one point alone may change nothing
  function strengthValue(V){ const base=raidOutcome(V,0); let b=0;
    for(let k=1;k<=5;k++) b=Math.max(b,(raidOutcome(V,k)-base)/k); return b; }

  // ---------- roads ----------
  // fewest new roads needed to reach every vertex, with the first edge to build
  function reach(s){
    const P=G.players[s], dist={}, first={}, q=[];
    const start=new Set([...P.settlements,...P.cities]);
    for(const e of P.roads){ start.add(BOARD.geo.edges[e].v1); start.add(BOARD.geo.edges[e].v2); }
    for(const v of start){ dist[v]=0; q.push(v); }
    while(q.length){ const v=q.shift(); if(dist[v]>=4||vertexBlockedFor(v,s)) continue;
      for(const e of vtx(v).edges){ if(!edgeFree(e)) continue;
        const ed=BOARD.geo.edges[e], o=ed.v1===v?ed.v2:ed.v1; if(dist[o]!=null) continue;
        dist[o]=dist[v]+1; first[o]=dist[v]===0?e:first[v]; q.push(o); } }
    return {dist,first}; }
  function longestRoadPlan(V){
    const P=V.P; if(G.longestRoad===V.s) return null;
    const mine=longestRoadLength(V.s), need=Math.max(5,(G.longestRoadLen||0)+1)-mine;
    if(need<1||need>3||P.roads.size+need>PIECE_LIMIT.road) return null;
    let pick=null, len=mine;
    for(const e of BOARD.geo.edges){ if(!canBuildRoad(V.s,e.id)) continue;
      P.roads.add(e.id); const l=longestRoadLength(V.s); P.roads.delete(e.id); if(l>len){ len=l; pick=e.id; } }
    return pick==null?null:{need,eid:pick}; }
  const times=(c,n)=>{ const o={}; for(const k in c) o[k]=c[k]*n; return o; };

  // ---------- goals ----------
  function goals(V){
    const {s,P,w}=V, list=[], R=reach(s), near={};
    for(const q of others(s)){ const r=reach(q.idx).dist; for(const v in r) near[v]=Math.min(near[v]??99,r[v]); }
    // settlements (with the roads to get there)
    if(hasPiece(P,"settlement")) for(const v of BOARD.geo.vertices){
      const d=R.dist[v.id]; if(d==null||!distanceOK(v.id)||P.roads.size+d>PIECE_LIMIT.road) continue;
      const kn=knightAt(v.id); if(kn&&kn.owner!==s) continue;
      if(d===0&&!kn&&!canBuildSettlement(s,v.id)) continue;
      let val=settleValue(V,v.id); const o=near[v.id]??99;
      if(d>0&&o<=d) val*=o<d?0.45:0.7;                                  // someone may get there first
      list.push({key:"s"+v.id, vid:v.id, vp:1, value:val, cost:addTo(times(COST.road,d),COST.settlement),
        act:d?{kind:"build-road",eid:R.first[v.id]}:{kind:"build-settlement",vid:v.id}, stepCost:d?COST.road:null,
        knightBlocks:!!kn}); }
    // cities
    if(hasPiece(P,"city")) for(const v of P.settlements){ const val=cityValue(V,v);
      list.push({key:"c"+v, vp:1, value:val, cost:COST.city, act:{kind:"build-city",vid:v}});
      if(G.ck&&P.prog.includes("medicine")) list.push({key:"c"+v, vp:1, value:val-0.05, cost:{ore:2,wheat:1}, act:{kind:"play-prog",k:"medicine",vid:v}}); }
    if(G.ck) ckGoals(V,list); else if(deckCount()>0) list.push({key:"dev", value:devValue(V), cost:COST.dev, act:{kind:"buy-dev"}});
    // longest road
    const lr=longestRoadPlan(V);
    if(lr) list.push({key:"lr", vp:lr.need===1||!G.ck?2:0, value:(G.longestRoad!=null?1.3:1)*w.road*Math.pow(.8,lr.need-1), cost:times(COST.road,lr.need),
      act:{kind:"build-road",eid:lr.eid}, stepCost:lr.need>1?COST.road:null});
    for(const g of list) if(g.vp&&V.mine+g.vp>=winVP()) g.value+=50;
    return list; }
  function ckGoals(V,list){
    const {s,P,w}=V;
    // improvements
    if(P.cities.size) for(const t of TRACKS){ const g=improveGoal(V,t); if(g) list.push(g); }
    // knights
    const sv=strengthValue(V), left=BARB_TRACK-G.barb, soon=shipOdds(left,V.n), later=shipOdds(left,3*V.n);
    const spot=knightCount(P,1)<CK_KNIGHT_LIMIT?knightSpot(V):null, have=Object.keys(P.knights).length;
    const plus=w.knight*(have===0?2.2:have===1?1.3:0.5);
    if(spot!=null) list.push({key:"k+", value:plus+0.75*sv*(0.35+0.65*later), cost:CK_COST.knight, act:{kind:"build-knight",vid:spot}});
    const ks=Object.entries(P.knights);
    const up=best(ks.filter(([v])=>!knightPromoteBlock(s,+v)),([,k])=>k.lvl+(k.active?.5:0));
    if(up) list.push({key:"kp"+up[0], value:0.6*w.knight+(up[1].active?1:0.75)*sv*(0.35+0.65*later), cost:CK_COST.promote, act:{kind:"promote-knight",vid:+up[0]}});
    for(const [v,k] of ks) if(!k.active){
      const robbed=G.attacks>0&&hexOf(G.robberHex).corners.includes(+v)&&robberHurt(V)>0;
      list.push({key:"ka"+v, value:sv*k.lvl*(0.12+0.88*Math.max(soon,0.6*later))+(robbed?0.35:0.02), cost:CK_COST.activate, act:{kind:"activate-knight",vid:+v}}); }
    // walls
    if(P.walls.size<CK_WALL_LIMIT){ const v=best([...P.cities].filter(x=>canBuildWall(s,x)),x=>(metroTrackAt(x)?5:0)+vertexPips(x));
      if(v!=null) list.push({key:"w", value:0.12+0.02*V.H*sum(KEYS.map(k=>V.inc[k]))/2.5*0.35, cost:CK_COST.wall, act:{kind:"build-wall",vid:v}}); } }

  function improveGoal(V,t,discount=0){
    const {s,P,w}=V, L=P.imp[t], c=TRACK_COMM[t]; if(L>=5) return null;
    const gain=ckWouldGainMetro(s,t,L+1); if(gain&&ckMetroHost(s)==null) return null;
    const odds=l=>l>=1?Math.min(6,l+1)/36:0, m=G.metro[t];
    let val=(odds(L+1)-odds(L))*V.H*w.prog, vp=0;
    if(L+1===3) val+=({trade:.45,politics:.3,science:.5})[t]*V.H/40;
    if(gain){ val+=w.metro+(m?1:0); vp=2; }
    else if(m&&m.owner===s) val+=Math.max(...others(s).map(q=>q.imp[t]))>=4?1.4:0.25;    // lock it in at level 5
    else { const rival=Math.max(...others(s).map(q=>q.imp[t]));
      const chance=m?(G.players[m.owner].imp[t]>=5?0:0.35):rival>L+1?0.3:rival>L?0.65:1;
      val+=w.metro*w.metroChance*chance*(L+1)/(m?15:10); }
    return {key:"i"+t, track:t, vp, value:val, cost:{[c]:Math.max(0,L+1-discount)}, act:{kind:"improve",track:t}}; }

  // ---------- how long until a cost is affordable (bank trades included) ----------
  // This is the hot path, so hands and costs are arrays in KEYS order here.
  const NK=KEYS.length, vec=o=>{ const a=new Array(NK); for(let i=0;i<NK;i++) a[i]=o[KEYS[i]]||0; return a; };
  const costVec=g=>g.cv||(g.cv=vec(g.cost));
  function lacksV(V,c,h,t){ let need=0, units=0; const inc=V.incV, rat=V.ratV;
    for(let i=0;i<NK;i++){ const x=h[i]+inc[i]*t-c[i];
      if(x<-1e-9) need-=x; else units+=t?x/rat[i]*0.85:Math.floor((x+1e-9)/rat[i]); }
    return need-units; }
  const lacks=(V,cost,hand,t)=>lacksV(V,vec(cost),vec(hand),t);
  function eta(V,c,h,min){
    if(lacksV(V,c,h,0)<=0) return min;
    let lo=0, hi=60; if(lacksV(V,c,h,hi)>0) return 90;
    while(hi-lo>1){ const m=(lo+hi)>>1; if(lacksV(V,c,h,m)<=0) hi=m; else lo=m; }
    return Math.max(V.wait,hi); }
  const burnt=(V,p)=>p.trade?V.w.burn*handSize(p.trade.gives):0;
  // hand left after paying `cost`, swapping surplus with the bank where short. null = can't
  function tradePlan(V,cost,hand){
    const gives={}, gets={}, h={...hand}; let need=0;
    for(const k in cost){ const d=cost[k]-(h[k]||0); if(d>0){ gets[k]=d; need+=d; if(G.bank[k]<d) return null; } }
    if(!need) return {hand:addTo(h,cost,-1),trade:null};
    while(need>0){
      const k=best(KEYS.filter(x=>(h[x]||0)-(cost[x]||0)>=V.ratio[x]),x=>-V.ratio[x]*CARD_W[x]+0.15*((h[x]||0)-(cost[x]||0)));
      if(!k) return null; h[k]-=V.ratio[k]; gives[k]=(gives[k]||0)+V.ratio[k]; need--; }
    return {hand:addTo(addTo(h,gets),cost,-1),trade:{kind:"bank-trade",gives,gets}}; }

  // discounted value of what this hand can still achieve. min = rolls before it can be spent (0 = right now)
  const DEPTH=[1,0.7,0.45];
  function worth(V,hand,gs,min=0,skip=null){
    const start=vec(hand), used=skip?[skip]:[]; let h=start, t=0, tot=0;
    for(let depth=0;depth<3;depth++){ let bg=null,bv=0,be=0; const soonest=V.disc[t+(t?0:min)];
      for(const g of gs){ if(g.value*soonest<=bv||used.includes(g.key)) continue;      // can't beat the best so far
        const e=eta(V,costVec(g),h,t?0:min), v=g.value*V.disc[t+e];
        if(v>bv){ bv=v; bg=g; be=e; } }
      if(!bg) break;
      tot+=bv*DEPTH[depth]; used.push(bg.key); t+=be;
      const nh=new Array(NK), c=bg.cv; let debt=0;
      for(let i=0;i<NK;i++){ const x=h[i]+V.incV[i]*be-c[i]; nh[i]=x>0?x:0; if(x<0) debt-=x; }
      for(let i=0;i<NK&&debt>0;i++){ const u=Math.min(debt,nh[i]/V.ratV[i]); nh[i]-=u*V.ratV[i]; debt-=u; tot-=V.w.burn*u*V.ratV[i]*V.disc[t]; }
      h=nh; }
    let size=0, left=0; for(let i=0;i<NK;i++){ size+=start[i]; left+=start[i]*CARD_W[KEYS[i]]; }
    const over=size>V.limit?Math.floor(size/2):0;
    return tot+V.w.spare*left-over*0.055*(1-Math.pow(5/6,V.wait)); }
  const gainWorth=(V,gs,cards)=>worth(V,addTo(V.P.res,cards),gs)-worth(V,V.P.res,gs);

  // ---------- knights on the board ----------
  function robberHurt(V){ let v=0; const h=hexOf(G.robberHex); if(h.num==null) return 0;
    for(const c of h.corners){ if(V.P.settlements.has(c)) v+=1; else if(V.P.cities.has(c)) v+=2; } return v*pipsOf(h.num)/5; }
  function knightSpotScore(V,v){            // stay off future settlement spots; touch hexes worth defending
    let x=distanceOK(v)?-3:0;
    for(const hid of vtx(v).hexes){ const h=hexOf(hid); if(h.num==null) continue; x+=0.1*pipsOf(h.num);
      for(const c of h.corners) if(V.P.settlements.has(c)||V.P.cities.has(c)) x+=0.12*pipsOf(h.num);
      if(hid===G.robberHex) x+=1; }
    return x; }
  function knightSpot(V){ return best(BOARD.geo.vertices.filter(v=>canPlaceKnight(V.s,v.id)).map(v=>v.id),v=>knightSpotScore(V,v)); }
  function knightMoves(V,gs){
    const out=[], left=BARB_TRACK-G.barb, danger=shipOdds(left,V.n)*strengthValueOfLosing(V);
    for(const [vs,k] of Object.entries(V.P.knights)){ const v=+vs; if(!knightCanAct(k)) continue;
      const price=0.12+danger*k.lvl;                               // using it puts it to sleep
      if(G.attacks>0&&hexOf(G.robberHex).corners.includes(v)){ const g=0.3*robberHurt(V)+0.12; if(robberHurt(V)>0&&g>price) out.push([g-price,{kind:"chase-robber",vid:v}]); }
      const t=knightTargets(V.s,v,k.lvl);
      const plan=gs.filter(g=>g.vid===v).sort((a,b)=>b.value-a.value)[0];     // standing where I want to build
      if(plan&&t.moves.length){ const to=best(t.moves,m=>knightSpotScore(V,m)); if(!distanceOK(to)) out.push([0.5-price*.5,{kind:"move-knight",vid:v,to}]); }
      for(const to of t.displace){ const kn=knightAt(to), q=G.players[kn.owner];
        let g=0.12*kn.k.lvl+(distanceOK(to)&&hasPiece(V.P,"settlement")?0.35:0)+(strength(V,q)===Math.max(...strengths(V))?0.1:0); if(distanceOK(to)&&!hasPiece(V.P,"settlement")) g-=0.05;
        if(g>price) out.push([g-price,{kind:"move-knight",vid:v,to}]); } }
    return out; }
  function strengthValueOfLosing(V){ return Math.max(0,raidOutcome(V,0)-raidOutcome(V,-1)); }

  // ---------- how strong a player really is ----------
  // Two players with the same points are not equally close to winning. signs(q) lists what everyone can see about a player:
  // big points within reach, cards coming in, cards in hand (their number only) and places to settle.
  function roadsToLongest(q){               // 1 or 2 = that many roads away from taking Longest Road, 0 = further, or already theirs
    if(G.longestRoad===q.idx) return 0; const target=Math.max(5,(G.longestRoadLen||0)+1), room=PIECE_LIMIT.road-q.roads.size;
    if(room<1||q.roads.size+2<target) return 0; let far=target-longestRoadLength(q.idx)===2;
    if(q.roads.size+1>=target) for(const e of BOARD.geo.edges){ if(!canBuildRoad(q.idx,e.id)) continue;      // tried out, since a road can also join two pieces or lead nowhere
      q.roads.add(e.id); const l=longestRoadLength(q.idx); q.roads.delete(e.id); if(l>=target) return 1; }
    return far&&room>1&&hasAnyRoadSpot(q.idx)?2:0; }
  function signs(q){
    const inc=income(q.idx), road=roadsToLongest(q), f={road1:+(road===1),road2:+(road===2),income:sum(KEYS.map(k=>inc[k]*CARD_W[k])),cards:Math.min(8,totalRes(q)),
      spots:hasPiece(q,"settlement")?Math.min(2,BOARD.geo.vertices.filter(v=>canBuildSettlement(q.idx,v.id)).length):0};
    if(G.ck){ const host=ckMetroHost(q.idx)!=null, near=d=>host?TRACKS.filter(t=>{ const m=G.metro[t], L=q.imp[t]; return !m?L===4-d:m.owner!==q.idx&&G.players[m.owner].imp[t]<5&&L===5-d; }).length:0;
      f.metro1=near(1); f.metro2=near(2); f.prog=q.prog.length; f.army=knightStrength(q); }
    else { const held=sum(Object.values(q.dev)), need=G.largestArmy===q.idx?0:Math.max(3,G.largestArmy!=null?G.players[G.largestArmy].playedKnights+1:0)-q.playedKnights;
      f.army1=+(need===1&&held>0); f.army1no=+(need===1&&!held); f.army2=+(need===2&&held>1); f.dev=held; }
    return f; }
  // points plus potential for every player, on the scale of points: an average potential for this table counts as nothing extra
  function strengths(V){ if(V.str) return V.str; const pot=G.players.map(q=>{ const f=signs(q); return sum(Object.keys(f).map(k=>f[k]*(V.w.signs[k]||0))); }), mid=sum(pot)/pot.length;
    return V.str=G.players.map((q,i)=>Math.round((visibleVP(q)+pot[i]-mid)*1e6)/1e6); }
  const strength=(V,q)=>strengths(V)[q.idx], ahead=(V,q)=>strength(V,q)-strength(V,V.P);
  // one step away from two more points that everyone can see coming
  const bigNext=q=>{ const f=signs(q); return +!!(f.road1||f.army1||f.metro1); };

  // ---------- robber ----------
  const threat=(V,q)=>Math.max(0.3,1+0.12*ahead(V,q))+(strength(V,q)>=winVP()-3?0.8:0)+(strength(V,q)===Math.max(...strengths(V))?0.25:0);
  // what taking production from q is worth: a lot for the first of the opponents, quickly less for those behind,
  // and slightly bad for a player who is well behind, so an empty hex is preferred to theirs
  function rivalry(V,q){ const top=Math.max(...others(V.s).map(o=>strength(V,o))); return threat(V,q)*Math.pow(V.w.behind,top-strength(V,q))-0.15; }
  function robberScore(V,hid,bishop){ const h=hexOf(hid); if(hid===G.robberHex) return -99; let v=0; const vict=new Set();
    for(const c of h.corners){ const o=buildingOwner(c); if(!o) continue; const x=(o.cities.has(c)?2:1)*pipsOf(h.num)/5;
      if(o.idx===V.s) v-=1.6*x; else { v+=x*rivalry(V,o); if(totalRes(o)>0) vict.add(o); } }
    const st=[...vict].map(o=>0.3+0.2*rivalry(V,o)+0.04*totalRes(o));      // a card for me, and one less for them
    return v+(bishop?sum(st)*1.6:Math.max(0,...st)); }

  // ---------- development cards (Classic) ----------
  const heldDev=q=>sum(Object.values(q.dev));                              // how many, never which: that much is public
  const takesArmy=(P,n)=>G.largestArmy!==P.idx&&n>=3&&n>(G.largestArmy!=null?G.players[G.largestArmy].playedKnights:2);
  // what one more knight does for the race to Largest Army
  function armyValue(V){
    const {P,w}=V, n=P.playedKnights+P.dev.knight, rival=Math.max(0,...others(V.s).map(q=>q.playedKnights+0.4*heldDev(q)));
    if(G.largestArmy===V.s) return n-rival<1.5?0.3*w.army:0.03;
    const need=Math.max(3,G.largestArmy!=null?G.players[G.largestArmy].playedKnights+1:0)-n;
    return need<=0?0.05:([0,.85,.5,.3,.12][need]||0)*w.army*(rival>n+1.5?0.6:1)*Math.min(1,V.H/(6*need)); }
  function devValue(V){                     // average over the cards I have not seen
    const {P,w}=V, d=P.dev, D=BOARD.kind.dev, kn=Math.max(0,D.knight-sum(G.players.map(p=>p.playedKnights))-d.knight), vp=D.vp-d.vp, pr=D.road+D.plenty+D.mono-d.road-d.plenty-d.mono, all=kn+vp+pr;
    if(!all) return 0;
    const late=Math.min(1,V.H/10), queue=1/(1+0.25*(d.knight+d.road+d.plenty+d.mono));        // only one can be played per turn
    return w.dev*(kn*(w.rob*late*queue+armyValue(V))+vp+pr*w.devProg*late*queue)/all+(V.mine+1>=winVP()?50*vp/all:0); }
  function knightPlay(V){                   // value of playing a Knight now
    const {P,w}=V, n=P.playedKnights+1, h=best(BOARD.geo.hexes.map(x=>x.id),x=>robberScore(V,x));
    if(takesArmy(P,n)) return w.army+(V.mine+2>=winVP()?50:0);
    return 0.05+0.35*robberHurt(V)+0.07*Math.max(0,robberScore(V,h)); }
  const canPlayDev=(P,k)=>!G.devPlayed&&P.dev[k]-P.newDev[k]>0;
  function devPlays(V,gs){                  // [[value, action], ...]
    const {s,P,w}=V, out=[], keep=0.3*Math.min(1,V.H/15), add=(v,a)=>{ if(v>0) out.push([v,{kind:"play-dev",...a}]); };
    if(canPlayDev(P,"knight")) add(knightPlay(V),{dev:"knight"});
    if(canPlayDev(P,"road")&&hasAnyRoadSpot(s)){ const n=Math.min(2,PIECE_LIMIT.road-P.roads.size), lr=longestRoadPlan(V);
      if(gs.some(g=>g.act.kind==="build-road")) add(gainWorth(V,gs,{wood:n,brick:n})-keep+(lr&&lr.need<=n?0.6+(V.mine+2>=winVP()?50:0):0),{dev:"road"}); }
    if(canPlayDev(P,"plenty")){ let b=0,pick=null;
      for(let i=0;i<5;i++) for(let j=i;j<5;j++){ const x=RES[i],y=RES[j], c=x===y?{[x]:2}:{[x]:1,[y]:1}; if(RES.some(r=>(c[r]||0)>G.bank[r])) continue;
        const v=gainWorth(V,gs,c); if(v>b){ b=v; pick=c; } }
      if(pick) add(b-keep,{dev:"plenty",picks:pick}); }
    if(canPlayDev(P,"mono")){ let b=0,r=null;
      for(const x of RES){ const got=Math.floor(sum(others(s).map(q=>guess(q,x)))+0.3); if(got<2) continue; const v=gainWorth(V,gs,{[x]:got}); if(v>b){ b=v; r=x; } }
      if(r) add(b-keep,{dev:"mono",res:r}); }
    return out; }
  // before the dice: free my own hex, or take Largest Army while it is there
  function devBeforeRoll(V){ const P=V.P;
    return canPlayDev(P,"knight")&&(robberHurt(V)>0||takesArmy(P,P.playedKnights+1))?{kind:"play-dev",dev:"knight"}:null; }

  // ---------- progress cards ----------
  // rough worth of holding a card, for discards and the Spy
  const HOLD={alchemist:3,inventor:3,crane:4,engineer:2,irrigation:4,medicine:6,mining:5,roadbuilding:5,smith:4,harbor:3,mastermerchant:5,
    merchant:8,fleet:3,resmono:5,trademono:5,bishop:5,deserter:4,diplomat:2,intrigue:2,saboteur:4,spy:4,warlord:5,wedding:5};
  // what an opponent probably holds, judging only by hand size and what they produce
  function guess(q,k){ const inc=income(q.idx), t=sum(KEYS.map(x=>inc[x]))||1; return totalRes(q)*inc[k]/t; }
  function progPlays(V,gs){                 // [[value, action], ...]
    const {s,P}=V, out=[], opp=others(s), full=P.prog.length>=4?0.25:0, add=(v,k,a={})=>{ if(v>0) out.push([v+full,{kind:"play-prog",k,...a}]); };
    const left=BARB_TRACK-G.barb;
    for(const k of new Set(P.prog)) switch(k){
      case "inventor":{ const ok=BOARD.geo.hexes.filter(h=>![null,2,12,6,8].includes(h.num)), wt=h=>{ let v=0;
          for(const c of h.corners){ const o=buildingOwner(c); if(o) v+=(o.cities.has(c)?2:1)*(o.idx===s?1:-0.4*rivalry(V,o)); } return v; };
        let b=0,pr=null; for(const x of ok) for(const y of ok) if(x.id<y.id){ const g=(wt(x)-wt(y))*(pipsOf(y.num)-pipsOf(x.num)); if(g>b){ b=g; pr=[x.id,y.id]; } }
        if(pr) add(b/36*V.H*V.w.card-0.12,k,{h1:pr[0],h2:pr[1]}); break; }
      case "crane":{ for(const t of TRACKS){ if(!P.cities.size||ckImproveBlock(s,t,1)) continue; const g=improveGoal(V,t,1); if(!g) continue;
          const after=addTo(P.res,g.cost,-1); add(g.value*(P.imp[t]?1:0.6)+(V.mine+g.vp>=winVP()?50:0)+worth(V,after,gs,0,g.key)-worth(V,P.res,gs,V.wait),k,{track:t}); } break; }
      case "engineer":{ const v=best([...P.cities].filter(x=>canBuildWall(s,x)),vertexPips); if(v!=null) add(0.3,k,{vid:v}); break; }
      case "irrigation": case "mining":{ const res=k==="mining"?"ore":"wheat", n=[...adjacentHexesOf(s)].filter(h=>hexOf(h).res===res).length;
        const a=Math.min(2*n,G.bank[res]); if(a) add(gainWorth(V,gs,{[res]:a})-0.05,k); break; }
      case "roadbuilding":{ if(!hasAnyRoadSpot(s)) break; const g=best(gs.filter(x=>x.act.kind==="build-road"),x=>x.value); if(g) add(0.35,k); else if(P.prog.length>=4) add(0.01,k); break; }
      case "smith":{ const c={1:knightCount(P,1),2:knightCount(P,2),3:knightCount(P,3)}, vids=[];
        for(const [v,kn] of Object.entries(P.knights).sort((a,b)=>(b[1].lvl-a[1].lvl)||(b[1].active-a[1].active))){
          if(vids.length===2||kn.lvl>=3||kn.promT===G.turnNo||(kn.lvl===2&&P.imp.politics<3)||c[kn.lvl+1]>=CK_KNIGHT_LIMIT) continue;
          c[kn.lvl]--; c[kn.lvl+1]++; vids.push(+v); }
        if(vids.length) add(0.2*vids.length+(vids.length===2||left<=3?0.1:-0.15),k,{vids}); break; }
      case "harbor":{ const gives={}, h={...P.res}; let n=0;
        for(const q of opp){ if(!COMM.some(c=>q.res[c]>0)) continue;       // the game only lets you pick players who have one
          const r=best(RES.filter(x=>h[x]>0),x=>h[x]-3*CARD_W[x]); if(!r) break; h[r]--; gives[q.idx]=r; n++; }
        if(n) add(0.17*n-0.12,k,{gives}); break; }
      case "mastermerchant":{ const q=best(opp.filter(x=>totalVP(x)>totalVP(P)&&totalRes(x)>0),x=>Math.min(2,totalRes(x))*threat(V,x)); if(!q) break;
        const picks={}, h={...q.res}; let hand={...P.res};      // the card shows us this hand
        for(let i=0;i<Math.min(2,totalRes(q));i++){ const r=best(KEYS.filter(x=>h[x]>0),x=>worth(V,addTo(hand,{[x]:1}),gs)); h[r]--; hand=addTo(hand,{[r]:1}); picks[r]=(picks[r]||0)+1; }
        add(0.3,k,{target:q.idx,picks}); break; }
      case "merchant":{ const has=G.merchant&&G.merchant.owner===s; if(has&&P.prog.length<4) break;
        const hid=best([...adjacentHexesOf(s)].filter(h=>hexOf(h).res!=="desert"),h=>V.inc[hexOf(h).res]*(V.ratio[hexOf(h).res]-1.5));
        if(hid!=null) add(has?0.01:1+(V.mine+1>=winVP()?50:0),k,{hid}); break; }
      case "fleet":{ const c=best(KEYS.filter(x=>V.ratio[x]>2&&P.res[x]>=2),x=>P.res[x]); if(!c) break;
        const V2={...V,ratio:{...V.ratio,[c]:2}}; V2.ratV=vec(V2.ratio); add(worth(V2,P.res,gs)-worth(V,P.res,gs)-0.12,k,{card:c}); break; }
      case "resmono": case "trademono":{ const n=k==="resmono"?2:1; let b=0,r=null;
        for(const x of (n===2?RES:COMM)){ const got=Math.round(sum(opp.map(q=>Math.min(n,guess(q,x)*1.1)))); if(!got) continue; const v=gainWorth(V,gs,{[x]:got}); if(v>b){ b=v; r=x; } }
        if(r) add(b-0.12,k,{res:r}); break; }
      case "bishop":{ if(!G.attacks) break; const h=best(BOARD.geo.hexes.map(x=>x.id),x=>robberScore(V,x,true)); add(0.12*robberScore(V,h,true)+0.05*robberHurt(V)-0.1,k); break; }
      case "deserter":{ const q=best(opp.filter(x=>Object.keys(x.knights).length),x=>Math.min(...Object.values(x.knights).map(y=>y.lvl))+0.2*threat(V,x));
        if(q) add(anyKnightSpot(s)&&knightCount(P,1)<CK_KNIGHT_LIMIT?0.4:0.05,k,{target:q.idx}); break; }
      case "diplomat":{ let b=0,eid=null; const hold=G.longestRoad;
        for(const e of BOARD.geo.edges){ const o=roadOwner(e.id); if(!o||o.idx===s||!roadIsOpen(e.id)) continue; let v=0.06*threat(V,o);
          if(o.idx===hold){ const was=o.roads; o.roads=new Set(was); o.roads.delete(e.id); const l=longestRoadLength(o.idx); if(l<5||others(o.idx).some(x=>longestRoadLength(x.idx)>l)) v+=1; o.roads=was; }
          if(v>b){ b=v; eid=e.id; } }
        if(eid!=null) add(b-(P.prog.length>=3?0:0.1),k,{eid}); break; }
      case "intrigue":{ const ks=[]; for(const q of opp) for(const v in q.knights) if(touchesOwnRoad(s,+v)) ks.push([+v,q,q.knights[v].lvl]);
        const t=best(ks,([v,q,l])=>l*threat(V,q)+(distanceOK(v)?2:0)); if(t) add(0.1*t[2]+(distanceOK(t[0])?0.3:0),k,{vid:t[0]}); break; }
      case "saboteur":{ const hit=opp.filter(q=>visibleVP(q)>=V.mine&&totalRes(q)>=2), n=sum(hit.map(q=>Math.floor(totalRes(q)/2))); add(0.07*n-0.22,k); break; }
      case "spy":{ const q=best(opp.filter(x=>x.prog.length),x=>x.prog.length+0.2*threat(V,x)); if(q&&P.prog.length<=4) add(0.25,k,{target:q.idx,card:best(q.prog,c=>HOLD[c]||0)}); break; }
      case "warlord":{ const sl=sum(Object.values(P.knights).filter(x=>!x.active).map(x=>x.lvl));
        if(sl) add(sl*strengthValue(V)*shipOdds(left,V.n)+(left<=2?0.1:0)+0.05*sl-(left>3?0.25:0.05),k); break; }
      case "wedding":{ const n=sum(opp.filter(q=>visibleVP(q)>V.mine).map(q=>Math.min(2,totalRes(q)))); add(0.09*n-0.1,k); break; }
    }
    return out; }
  function alchemist(V){                    // choose both dice before rolling
    if(!V.P.prog.includes("alchemist")) return null; let b=-9,a=null;
    for(let y=1;y<=6;y++) for(let r=1;r<=6;r++){ const n=y+r; if(n===7) continue; let v=0;
      for(const h of BOARD.geo.hexes) if(h.num===n&&h.id!==G.robberHex) for(const c of h.corners){ const o=buildingOwner(c); if(o) v+=(o.cities.has(c)?2:1)*(o.idx===V.s?1:-0.35); }
      for(const t of TRACKS) for(const p of G.players) if(p.imp[t]>=1&&r<=p.imp[t]+1) v+=(p.idx===V.s?1:-0.5)/6*2.5;
      if(v>b){ b=v; a={y,r}; } }
    return a&&(b>=3||(b>=1.5&&V.P.prog.length>=3))?{kind:"play-prog",k:"alchemist",...a}:null; }

  // ---------- trading with people ----------
  const mem={};                             // per seat: what was already tried this turn
  function memo(s){ const m=mem[s]; return m&&m.turn===G.stats.turns&&m.game===G.setupOrder?m:(mem[s]={turn:G.stats.turns,game:G.setupOrder,offers:0,acts:0,want:null,tried:new Set()}); }
  // points to reckon with: what everyone can see, plus a guess at victory cards hidden among the development cards (only their number is public)
  const likelyVP=q=>visibleVP(q)+(G.ck?0:Math.ceil(sum(Object.values(q.dev))/2));
  // a player no bot should help: about to win, or leading and far ahead of this bot
  // Someone one step from Longest Road, Largest Army or a metropolis counts as a point further.
  function shuns(V,q){ const p=likelyVP(q); if(p>=winVP()-V.w.shunWin) return true; if(p+1<Math.min(winVP()-V.w.shunWin,winVP()/2)) return false; const x=p+bigNext(q);
    return x>=winVP()-V.w.shunWin||(x>=winVP()/2&&x-V.mine-bigNext(V.P)>=V.w.shunLead&&others(q.idx).every(o=>visibleVP(o)<=x)); }
  // on its own turn a bot may trade with anyone if those cards win it the game right now
  const winsNow=(V,h)=>V.s===G.current&&goals(V).some(g=>g.vp&&!g.knightBlocks&&V.mine+g.vp>=winVP()&&KEYS.every(k=>(h[k]||0)>=(g.cost[k]||0)));
  function tradesWith(s,q){ const o=G.tradeOffer, V=view(s); return !shuns(V,q)||winsNow(V,addTo(addTo(V.P.res,o.give,-1),o.get)); }      // for the bot's own offer
  const canAsk=(V,win)=>others(V.s).some(q=>totalRes(q)>0&&(win||!shuns(V,q)));
  // The first offer of a turn is the best one for the bot, mostly one card for one. When nobody takes it, the bot raises it
  // once to two cards (the same or different ones), as long as the card is still worth that much.
  function offer(V,gs){
    const m=memo(V.s), h=V.P.res, hand=JSON.stringify(h); if(G.tradeOffer) return null;
    const up=m.offers===1&&!m.bank&&m.asked&&m.asked.n===1&&m.asked.hand===hand?m.asked.card:null; if(m.offers&&!up) return null;
    const now=worth(V,h,gs), seen=new Set(); let b=V.w.offerMin,pick=null;
    for(const g of gs){ const miss=KEYS.filter(k=>(g.cost[k]||0)>(h[k]||0)); if(miss.length!==1||(g.cost[miss[0]]-(h[miss[0]]||0))!==1||(up&&up!==miss[0])) continue;
      if(!canAsk(V,V.mine+(g.vp||0)>=winVP()&&g.vp&&!g.knightBlocks)) continue;
      const free=k=>k===miss[0]?0:(h[k]||0)-(g.cost[k]||0), gives=[];
      KEYS.forEach((k,i)=>{ if(free(k)<1) return; if(!up) gives.push({[k]:1}); if(free(k)>1&&V.ratio[k]>2) gives.push({[k]:2});
        if(up) for(const x of KEYS.slice(i+1)) if(free(x)>0) gives.push({[k]:1,[x]:1}); });
      for(const give of gives){ const n=handSize(give), key=JSON.stringify(give)+miss[0]; if(seen.has(key)||m.tried.has(key)) continue; seen.add(key);
        const v=worth(V,addTo(addTo(h,give,-1),{[miss[0]]:1}),gs)-now+(n===2?0.02:-0.04); if(v>b){ b=v; pick={key,n,card:miss[0],give}; } } }
    if(!pick) return null; m.offers++; return ask(m,pick,hand); }
  function ask(m,p,hand){ m.tried.add(p.key); m.asked={card:p.card,n:p.n,hand}; return {kind:"trade-offer",give:p.give,get:{[p.card]:1}}; }
  // about to pay the bank three or four cards for one: first see if a player does it for two (then no raise later, so never more than two offers a turn)
  function askBeforeBank(V,a){
    const m=memo(V.s); if(m.bank||m.offers||G.tradeOffer||!canAsk(V,false)) return null;
    const k=KEYS.find(x=>a.gives[x]>=3&&V.ratio[x]>=3), card=k&&KEYS.find(x=>a.gets[x]>0); if(!card) return null; m.bank=true;
    return ask(m,{key:JSON.stringify({[k]:2})+card,n:2,card,give:{[k]:2}},JSON.stringify(V.P.res)); }
  function acceptsOffer(s){
    const o=G.tradeOffer, V=view(s), h=V.P.res, from=G.players[o.from];
    if(KEYS.some(k=>(h[k]||0)<(o.get[k]||0))) return false;
    if(shuns(V,from)) return false;
    const gs=goals(V), after=addTo(addTo(h,o.get,-1),o.give);
    return worth(V,after,gs,V.wait)-worth(V,h,gs,V.wait)>0.05+0.03*Math.max(0,ahead(V,from)); }

  // someone answered this bot's offer with a deal of their own: what is it worth? null = no
  function counterValue(s,q){
    const c=G.tradeOffer.counters[q], V=view(s), h=V.P.res, Q=G.players[q]; if(KEYS.some(k=>(h[k]||0)<(c.get[k]||0))) return null;
    const after=addTo(addTo(h,c.get,-1),c.give); if(winsNow(V,after)) return Infinity; if(shuns(V,Q)) return null;
    const gs=goals(V), v=worth(V,after,gs)-worth(V,h,gs); return v>0.05+0.03*Math.max(0,ahead(V,Q))?v:null; }

  // chance that player q holds the cards in `get`, from what everyone can see: the cards they just offered, how many
  // they have in all, and what their settlements and cities bring in
  function likelyHas(q,shown,get){
    const inc=income(q.idx), all=sum(Object.values(inc))+0.01*KEYS.length, rest=totalRes(q)-handSize(shown); let p=1, extra=0;
    for(const k in get){ const n=get[k]-(shown[k]||0); if(n<=0) continue; extra+=n; const x=(inc[k]+0.01)/all;
      let none=0, c=1; for(let i=0;i<n&&i<=rest;i++){ none+=c*Math.pow(x,i)*Math.pow(1-x,rest-i); c=c*(rest-i)/(i+1); } p*=1-none; }
    return extra>rest?0:p; }
  // A person's offer this bot turns down: is there a deal close to it that suits the bot? It gives (some of) the cards they
  // asked for, and wants more of what they offered or a card they probably have. At most one card more than it gives.
  function counterOffer(s){
    const o=G.tradeOffer, from=G.players[o.from], V=view(s), h=V.P.res, m=memo(s);
    if(isBotSeat(o.from)||!canCounter(s)||(m.counters||0)>=2||shuns(V,from)) return null;
    const cards=CARD_KEYS(), asked=cards.filter(k=>o.get[k]>0), full={}; for(const k of asked) if(h[k]>0) full[k]=Math.min(o.get[k],h[k]);
    if(!handSize(full)) return null;
    const clean=d=>{ const c={}; for(const k in d) if(d[k]>0) c[k]=d[k]; return c; }, shown=clean(o.give), free=cards.filter(k=>!asked.includes(k));
    const gives=[full,...(handSize(full)>1?Object.keys(full).map(k=>clean(addTo(full,{[k]:-1}))):[])];
    const gets=[shown,...free.map(k=>addTo(shown,{[k]:1})),...free.flatMap(k=>[{[k]:1},{[k]:2}])];
    const gs=goals(V), now=worth(V,h,gs,V.wait), min=V.w.counterMin+0.03*Math.max(0,ahead(V,from)); let b=0,pick=null;
    for(const give of gives) for(const get of gets){ const more=handSize(get)-handSize(give); if(more>1||m.tried.has(JSON.stringify([give,get]))) continue;
      const p=likelyHas(from,shown,get); if(p<0.6) continue;
      const v=worth(V,addTo(addTo(h,give,-1),get),gs,V.wait)-now; if(v<min) continue;
      const x=p*Math.min(v,0.5)-0.15*Math.max(0,more); if(x>b){ b=x; pick={give,get}; } }       // rather a fair deal they can say yes to than the best one for the bot
    return pick; }

  // ---------- setup ----------
  function setupVertex(V){ const second=isSetupRound2(), city=!!G.ck&&second;
    return BOARD.geo.vertices.filter(v=>canPlaceSetupSettlement(v.id)).map(v=>{
      const y=yieldOf(v.id,city); let x=45*0.12*flowGain(V.inc,y)+portValue(V,v.id);
      const all=addTo(V.inc,y); if(second) for(const k of G.ck?["wheat","ore"]:RES) if(!all[k]) x-=G.ck?0.5:0.35;
      if(city&&!COMM.some(k=>all[k])) x-=1;
      const next=[]; for(const a of vtx(v.id).adj) for(const c of vtx(a).adj) if(c!==v.id&&distanceOK(c)) next.push(vertexPips(c));
      return [x+0.015*Math.max(0,...next),{kind:"setup-settlement",vid:v.id}]; }).sort((a,b)=>b[0]-a[0]).map(x=>x[1]); }
  function setupRoad(V){ const from=G.lastSetVert;
    return vtx(from).edges.filter(canPlaceSetupRoad).map(e=>{ const ed=BOARD.geo.edges[e], a=ed.v1===from?ed.v2:ed.v1; let x=0;
      for(const c of vtx(a).adj) if(c!==from&&distanceOK(c)) x=Math.max(x,settleValue(V,c)); return [x,{kind:"setup-road",eid:e}]; })
      .sort((a,b)=>b[0]-a[0]).map(x=>x[1]); }
  function roadChoices(V){                  // for free roads: best plan first, then anything legal
    const gs=goals(V).filter(g=>g.act.kind==="build-road").sort((a,b)=>b.value/(handSize(b.cost)+4)-a.value/(handSize(a.cost)+4)).map(g=>g.act.eid);
    return [...gs,...BOARD.geo.edges.map(e=>e.id).filter(e=>canBuildRoad(V.s,e))]; }

  // ---------- decisions the game is waiting for ----------
  function pending(V){
    const pd=G.pending, s=V.s, rank=(l,f)=>l.slice().sort((a,b)=>f(b)-f(a));
    switch(pd.type){
      case "discard":{ const gs=goals(V), picks={}; let h={...V.P.res};
        for(let i=discardNeed(V.P);i>0;i--){ const k=best(discardKeys().filter(x=>h[x]>0),x=>worth(V,addTo(h,{[x]:-1}),gs,V.wait)); h[k]--; picks[k]=(picks[k]||0)+1; }
        return [{kind:"discard",picks}]; }
      case "robber": return rank(BOARD.geo.hexes.map(h=>h.id),h=>robberScore(V,h,pd.bishop)).map(hid=>({kind:"robber",hid}));
      case "steal": return rank(pd.victims,q=>rivalry(V,G.players[q])+0.08*totalRes(G.players[q])).map(q=>({kind:"steal",targetSeat:q}));
      case "freeroad": return roadChoices(V).map(eid=>({kind:"free-road",eid}));
      case "cityLoss": return rank(timedPickOpts(pd),v=>-vertexPips(v)-(V.P.walls.has(v)?3:0)).map(vid=>({kind:"timed-pick",vid}));
      case "metroPick": return rank(timedPickOpts(pd),vertexPips).map(vid=>({kind:"timed-pick",vid}));
      case "desertPick": return rank(timedPickOpts(pd),v=>-2*V.P.knights[v].lvl-(V.P.knights[v].active?1:0)).map(vid=>({kind:"timed-pick",vid}));
      case "displace": return rank(pd.opts,v=>knightSpotScore(V,v)).map(vid=>({kind:"displace-place",vid}));
      case "placeKnight": return [...rank(BOARD.geo.vertices.map(v=>v.id).filter(v=>canPlaceKnight(s,v)),v=>knightSpotScore(V,v)),null].map(vid=>({kind:"place-knight",vid}));
      case "aqueduct":{ const gs=goals(V); return [...rank(RES.filter(r=>G.bank[r]>0),r=>worth(V,addTo(V.P.res,{[r]:1}),gs,V.wait)),null].map(res=>({kind:"aqueduct",res})); }
      case "defenderPick": return [...rank(TRACKS,t=>({trade:1,science:.8,politics:.6})[t]),null].map(track=>({kind:"defender-pick",track}));
      case "progDiscard": return rank(V.P.prog,k=>-(HOLD[k]||0)).map(k=>({kind:"prog-discard",k}));
    }
    return []; }

  // ---------- the turn itself ----------
  function turn(V){
    const m=memo(V.s), P=V.P, hand=P.res, end={kind:"end-turn"}, between=!!G.special;      // between: the special build phase, so only building, with the cards in the hand
    const drop=()=>P.prog.slice().sort((a,b)=>(HOLD[a]||0)-(HOLD[b]||0)).map(k=>({kind:"prog-discard",k}));
    const finish=()=>G.ck&&P.prog.length>4?[...drop(),end]:[end];
    if(++m.acts>45) return finish();
    const gs=goals(V), stay=worth(V,hand,gs,V.wait), opts=[];
    if(m.want){ const g=gs.find(x=>x.key===m.want); m.want=null; if(g&&!g.stepCost&&!g.knightBlocks&&canAfford(P,g.cost)) return [g.act,end]; }
    for(const g of gs){ if(g.knightBlocks&&!g.stepCost||between&&!SPECIAL_MOVES.has(g.act.kind)) continue;
      // the whole goal, now
      if(!g.stepCost){ const p=tradePlan(V,g.cost,hand); if(p&&!(between&&p.trade)) opts.push([g.value+worth(V,p.hand,gs,0,g.key)-stay-burnt(V,p)+V.w.tempo,p.trade||g.act,p.trade?g.key:null]); }
      // or just the next road towards it
      else if(canAfford(P,g.stepCost)){ const rest={...g,cost:addTo(g.cost,g.stepCost,-1),cv:null};
        opts.push([worth(V,addTo(hand,g.stepCost,-1),gs.map(x=>x===g?rest:x),0)-stay+V.w.tempo-0.02,g.act,null]); }
      else if(!between&&lacks(V,g.cost,hand,0)<=0){ const p=tradePlan(V,g.stepCost,hand); if(p&&p.trade) opts.push([g.value*.9+worth(V,p.hand,gs,0,g.key)-stay-burnt(V,p)-0.1,p.trade,null]); } }
    if(!between) for(const [v,a] of G.ck?[...progPlays(V,gs),...knightMoves(V,gs)]:devPlays(V,gs)) opts.push([v,a,null]);
    opts.sort((a,b)=>b[0]-a[0]);
    const good=opts.filter(o=>o[0]>0);
    if(good.length&&good[0][1].kind==="bank-trade"&&good[0][0]<25){ const q=askBeforeBank(V,good[0][1]); if(q) return [q,...good.map(o=>o[1]),...finish()]; }      // (not when it wins the game)
    if(good.length){ m.want=good[0][2]; return [...good.map(o=>o[1]),...finish()]; }
    const o=between?null:offer(V,gs); if(o) return [o,...finish()];
    return finish(); }

  // ranked list of actions for a seat that has to act now
  function decide(s){
    const V=view(s);
    if(G.phase==="setup") return G.setupStep==="settlement"?setupVertex(V):setupRoad(V);
    if(G.pending) return pending(V);
    if(!G.hasRolled){ const a=G.ck?alchemist(V):devBeforeRoll(V); return a?[a,{kind:"roll"}]:[{kind:"roll"}]; }
    return turn(V); }

  // which seats is the game waiting for?
  function waitingFor(){
    const pd=G.pending;
    if(G.winner!=null) return [];
    if(pd){ if(pd.type==="discard") return pd.discards; if(TIMED_PICKS.has(pd.type)) return [timedPickSeat(pd)];
      if(pd.seats) return pd.seats; if(pd.type==="displace") return [pd.seat]; }
    return [G.current]; }
  function play(seat,list,apply){ for(const a of list) if(apply(seat,a)) return a; return null; }
  // make one bot move if any bot can act. Returns {seat, action} or null when it is a person's turn.
  function step(apply){
    if(!G||G.winner!=null) return null;
    const o=G.tradeOffer;
    if(o&&!G.pending){
      for(const p of others(o.from)) if(p.bot&&!(o.declined||[]).includes(p.idx)&&!(o.accepted||[]).includes(p.idx)&&!(o.counters||{})[p.idx]){
        const yes=acceptsOffer(p.idx), c=yes?null:counterOffer(p.idx);
        const a=play(p.idx,[...(yes?[{kind:"trade-accept"}]:c?[{kind:"trade-counter",...c}]:[]),{kind:"trade-decline"}],apply);
        if(a&&a.kind==="trade-counter"){ const m=memo(p.idx); m.counters=(m.counters||0)+1; m.tried.add(JSON.stringify([a.give,a.get])); }
        return a&&{seat:p.idx,action:a}; }
      if(isBotSeat(o.from)){                                             // a bot's own offer: it settles with whoever said yes (the weakest first), but not with a player it shouldn't help
        const V=view(o.from), yes=(o.accepted||[]).slice().sort((x,y)=>strength(V,G.players[x])-strength(V,G.players[y])), asks=Object.keys(o.counters||{}).map(Number); if(!yes.length&&!asks.length) return null;      // people are thinking
        const fine=yes.filter(i=>tradesWith(o.from,G.players[i]));
        const good=asks.map(i=>[counterValue(o.from,i),i]).filter(x=>x[0]!=null).sort((x,y)=>y[0]-x[0]).map(x=>x[1]);      // then the best counter-offer
        const a=play(o.from,[...fine.map(i=>({kind:"trade-confirm",with:i})),...good.map(i=>({kind:"trade-take",with:i})),...(fine.length?[]:[{kind:"trade-reject",with:[...yes,...asks][0]}]),{kind:"trade-cancel"}],apply); return a&&{seat:o.from,action:a}; } }
    const s=waitingFor().find(isBotSeat); if(s==null) return null;
    const a=play(s,decide(s),apply); return a&&{seat:s,action:a}; }

  // ---------- pacing in a real game (host or local screen only) ----------
  // How long a move stays on the table before the next one (ms at normal speed; the header button scales it)
  const PACE={normal:2200, roll:3000, card:3200, attack:5000, small:1100, setup:1300, end:1300, react:1200, offer:9000, dead:2200, maybe:5000, think:45000};
  let nextAt=0, offerSeen=null, offerTry=0, offerEnd=0, thinkEnd=0, lastLog=null, lastTurn=null;
  const pause=ms=>Math.min(7500,ms*(typeof botPace==="function"?botPace():1));      // a timed city pick runs out after 10 s
  const paceOf=(a,attacked)=>attacked?PACE.attack:a.kind==="roll"||a.k==="alchemist"?PACE.roll:a.kind==="play-prog"||a.kind==="play-dev"?PACE.card:a.kind==="end-turn"?PACE.end
    :["trade-decline","trade-reject","discard","prog-discard","activate-knight"].includes(a.kind)?PACE.small:G.phase==="setup"?PACE.setup:PACE.normal;
  function tick(){
    if(!G||G.winner!=null||(Net.online&&(!Net.isHost||Net.down))||!G.players.some(p=>p.bot)) return;
    const now=Date.now(), o=G.tradeOffer, tail=G.log&&G.log[G.log.length-1];
    if(tail!==lastLog||G.current!==lastTurn){ lastLog=tail; lastTurn=G.current; nextAt=Math.max(nextAt,now+pause(PACE.react)); }     // a person just did something: let it be seen first
    if(o&&isBotSeat(o.from)&&!(o.accepted||[]).length&&!Object.keys(o.counters||{}).length){       // give people a moment to answer a bot's offer
      const tries=(o.refused||[]).length, busy=(o.thinking||[]).length>0;
      if(offerSeen!==o||offerTry!==tries){ offerSeen=o; offerTry=tries; offerEnd=now+PACE.offer; thinkEnd=0; }
      if(busy){ if(!thinkEnd) thinkEnd=now+PACE.think*(Net.online?1:10); offerEnd=Math.min(thinkEnd,now+PACE.offer); }      // someone is making a counter-offer: wait for it
      // less time when nobody has the cards and they could only make a counter-offer; hardly any when there is nobody to trade with
      const people=G.players.filter(p=>!p.bot&&p.idx!==o.from&&!(o.declined||[]).includes(p.idx)&&tradesWith(o.from,p));
      const time=busy||people.some(p=>KEYS.every(k=>(p.res[k]||0)>=(o.get[k]||0)))?PACE.offer:people.some(p=>canCounter(p.idx))?PACE.maybe:PACE.dead;
      if(now>=offerEnd-PACE.offer+time){ localApply(o.from,{kind:"trade-cancel"}); lastLog=G.log[G.log.length-1]; nextAt=now+pause(PACE.small); return; } }
    if(now<nextAt) return;
    if(typeof fxBusy==="function"&&fxBusy()) return;                     // cards, knights or number tokens are still moving
    nextAt=now+500;
    const hits=G.attacks, r=step(localApply);
    if(r){ lastLog=G.log[G.log.length-1]; lastTurn=G.current; nextAt=Date.now()+pause(paceOf(r.action,G.attacks>hits)); } }
  setInterval(tick,150);

  const NAMES=["Ada","Bruno","Clara","Dante","Elsa","Felix"];
  return {signs,strength:(s,q)=>strength(view(s),G.players[q]),decide,step,tick,waitingFor,acceptsOffer,counterValue,counterOffer,likelyHas,shuns:(s,q)=>shuns(view(s),G.players[q]),PACE,DEFAULTS,CLASSIC,seatW,mem,NAMES};
})(Math,Object);
