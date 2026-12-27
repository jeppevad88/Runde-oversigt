// Hent kampprogrammet via Supabase Edge Function.
// Browseren kan ikke nødvendigvis hente Dansk Håndbolds iCal-filer direkte (CORS).
const ICAL_FEEDS = [
  {teamId:"hold1"},
  {teamId:"hold2"},
  {teamId:"hold3"},
  {teamId:"hold4"},
  {teamId:"hold5"},
  {teamId:"hold6"},
  {teamId:"hold7"}
];

function unescapeIcal(value=""){
  return String(value).replace(/\\n/gi," ").replace(/\\,/g,",").replace(/\\;/g,";").replace(/\\\\/g,"\\").trim();
}
function unfoldIcal(text){
  return text.replace(/\r?\n[ \t]/g, "").split(/\r?\n/);
}
function parseIcalDate(value, params=""){
  if(!value) return null;
  const raw=value.trim();
  const match=raw.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?)?(Z)?$/);
  if(!match) return null;
  const [,ys,mos,ds,hs="00",mis="00",ss="00",z] = match;
  const y=Number(ys), mo=Number(mos)-1, d=Number(ds), h=Number(hs), mi=Number(mis), s=Number(ss);
  if(z){
    // iCal UTC-tider konverteres til dansk lokal tid med Intl, så datoen ikke forskydes.
    const utc=new Date(Date.UTC(y,mo,d,h,mi,s));
    const parts=new Intl.DateTimeFormat("en-GB",{timeZone:"Europe/Copenhagen",day:"2-digit",month:"2-digit",year:"numeric",hour:"2-digit",minute:"2-digit",hourCycle:"h23"}).formatToParts(utc);
    const part=Object.fromEntries(parts.map(p=>[p.type,p.value]));
    const localDate=`${part.day}-${part.month}-${part.year}`;
    const localTime=`${part.hour}:${part.minute}`;
    return {date:localDate,time:localTime,sort:utc.getTime()};
  }
  const dt=new Date(y,mo,d,h,mi,s);
  return {date:`${String(d).padStart(2,"0")}-${String(mo+1).padStart(2,"0")}-${y}`,time:`${String(h).padStart(2,"0")}:${String(mi).padStart(2,"0")}`,sort:dt.getTime()};
}
function parseIcalEvents(text, teamId){
  const lines=unfoldIcal(text);
  const events=[]; let event=null;
  for(const line of lines){
    if(line.trim()==="BEGIN:VEVENT"){event={};continue;}
    if(line.trim()==="END:VEVENT"){
      if(event?.start && event?.summary){
        const summary=unescapeIcal(event.summary);
        const parts=summary.split(/\s+(?:-|–|—|mod)\s+/i).map(x=>x.trim()).filter(Boolean);
        let home=parts[0]||summary, away=parts.slice(1).join(" - ")||"Modstander";
        if(parts.length>1 && !home.toLowerCase().includes("hjallerup") && away.toLowerCase().includes("hjallerup")){const tmp=home;home=away;away=tmp;}
        const start=event.start;
        events.push({teamId,time:start.time,date:start.date,_sort:start.sort,
          home,away,venue:unescapeIcal(event.location||""),
          day:new Intl.DateTimeFormat("da-DK",{weekday:"short",timeZone:"Europe/Copenhagen"}).format(new Date(start.sort)).replace(".","").slice(0,3),
          matchNo:(`${event.description||""} ${event.url||""}`).match(/(?:kamp(?:nr|nummer)?\s*[:#]?\s*)(\d{5,})/i)?.[1] || event.uid || `${teamId}-${start.sort}`});
      }
      event=null; continue;
    }
    if(!event) continue;
    const colon=line.indexOf(":"); if(colon<0) continue;
    const keyPart=line.slice(0,colon), value=line.slice(colon+1);
    const key=keyPart.split(";")[0].toUpperCase();
    if(key==="DTSTART") event.start=parseIcalDate(value,keyPart);
    else if(key==="SUMMARY") event.summary=value;
    else if(key==="LOCATION") event.location=value;
    else if(key==="DESCRIPTION") event.description=value;
    else if(key==="UID") event.uid=value;
    else if(key==="URL") event.url=value;
  }
  return events;
}
async function loadIcalSchedule(){
  try{
    if(!sb) throw new Error("Supabase er ikke initialiseret");
    // Timeout sikrer, at resten af hjemmesiden stadig åbner, hvis importen fejler.
    const result=await withTimeout(sb.functions.invoke("u11-ical-sync"),15000);
    if(result.error) throw result.error;
    const calendars=result.data?.calendars;
    if(!Array.isArray(calendars) || calendars.length!==8) throw new Error("iCal-funktionen returnerede ikke alle otte kalendere");
    const results=calendars.map(calendar=>{
      if(typeof calendar.ical!=="string" || !calendar.ical.includes("BEGIN:VCALENDAR")) throw new Error(`Ugyldig kalender for ${calendar.teamId}`);
      const events=parseIcalEvents(calendar.ical,calendar.teamId);
      if(!events.length) throw new Error(`Ingen kampe fundet i kalenderen for ${calendar.teamId}`);
      return events;
    });
    // Saml alle kampe fra de syv kalendere og gruppér dem efter kalenderuge.
    // Mandag er ugens start, så alle kampe i samme uge vises i samme runde.
    const allMatches = results.flat().sort((a, b) => a._sort - b._sort);
    const weeks = new Map();

    for (const match of allMatches) {
      const [day, month, year] = match.date.split("-").map(Number);
      const localDate = new Date(year, month - 1, day);
      const weekdayFromMonday = (localDate.getDay() + 6) % 7;
      localDate.setDate(localDate.getDate() - weekdayFromMonday);

      const weekKey = [
        localDate.getFullYear(),
        String(localDate.getMonth() + 1).padStart(2, "0"),
        String(localDate.getDate()).padStart(2, "0")
      ].join("-");

      if (!weeks.has(weekKey)) weeks.set(weekKey, []);
      weeks.get(weekKey).push(match);
    }

    const rounds = [...weeks.entries()]
      .sort(([weekA], [weekB]) => weekA.localeCompare(weekB))
      .map(([weekKey, matches], index) => ({
        round: index + 1,
        weekStart: weekKey,
        matches: matches
          .sort((a, b) => a._sort - b._sort)
          .map(({ _sort, ...match }) => match)
      }));

    // Vis alle kalenderuger med kampe – antallet af runder tilpasses automatisk.

    if (!rounds.length) throw new Error("iCal-kalenderne indeholdt ingen kampe");
    DATA.rounds = rounds;
    // Brug de aktuelle iCal-kampe både i rundevisningen og i Kampprogram.
    DATA.schedule = rounds.flatMap(round => round.matches.map(m => {
      const hjallerupHome = String(m.home||"").toLowerCase().includes("hjallerup");
      return {...m, round: round.round, teamName: teamMap[m.teamId]?.name || m.teamId,
        opponent: hjallerupHome ? m.away : m.home, homeAway: hjallerupHome ? "Hjemme" : "Ude"};
    }));
    SPRING_ROUNDS = JSON.parse(JSON.stringify(DATA.rounds));
    SPRING_SCHEDULE = JSON.parse(JSON.stringify(DATA.schedule));
    window.__ICAL_SCHEDULE_LOADED__=true;
    console.info(`iCal-kampprogram indlæst: ${results.flat().length} kampe`);
  }catch(error){
    console.warn("Kunne ikke hente iCal-kampprogram; bruger indbyggede kampe i stedet.",error);
    window.__ICAL_SCHEDULE_ERROR__=error?.message || "Ukendt fejl ved iCal-import";
    DATA.rounds=[]; DATA.schedule=[]; SPRING_ROUNDS=[]; SPRING_SCHEDULE=[];
  }
}

let sb = null;
let supabaseInitError = null;
try {
  if (!window.supabase?.createClient) throw new Error("Supabase-biblioteket blev ikke indlæst");
  if (!window.SUPABASE_CONFIG?.url || !window.SUPABASE_CONFIG?.anonKey) throw new Error("Supabase-konfiguration mangler");
  sb = window.supabase.createClient(window.SUPABASE_CONFIG.url, window.SUPABASE_CONFIG.anonKey);
} catch (err) {
  console.error(err);
  supabaseInitError = err;
}

const DATA = window.APP_DATA;
const AUTUMN_TEAMS = DATA.legacyTeams || JSON.parse(JSON.stringify(DATA.teams));
const SPRING_TEAMS = JSON.parse(JSON.stringify(DATA.teams));
const AUTUMN_ROUNDS = JSON.parse(JSON.stringify(DATA.rounds));
const AUTUMN_SCHEDULE = JSON.parse(JSON.stringify(DATA.schedule || []));
let SPRING_ROUNDS = [];
let SPRING_SCHEDULE = [];
let activeSeason = "spring2027";
let rootStateCache = {};
let teamMap = {};
let playerMap = {};
function setSeasonTeams(){
  DATA.teams = activeSeason === "autumn2026" ? AUTUMN_TEAMS : SPRING_TEAMS;
  teamMap = Object.fromEntries(DATA.teams.map(t => [t.id, t]));
  playerMap = Object.fromEntries(DATA.teams.flatMap(t => t.players.map(p => [p.id, {...p, originalTeamId:t.id}])));
}
setSeasonTeams();
let rosterState = {}; // key: round-team -> {slots: [], absences: []}
let matchResults = {}; // key: team/date/time -> {homeGoals, awayGoals}
function getCurrentDateLocal(){
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

function parseMatchDate(dateText){
  const [day, month, year] = String(dateText).split("-").map(Number);
  return new Date(year, month - 1, day);
}

function getInitialRound(){
  const today = getCurrentDateLocal();
  const rounds = [...DATA.rounds].sort((a,b)=>a.round-b.round);

  // Keep the user on a round as long as at least one match in that round
  // is today or in the future. Once every match date has passed, move on.
  const nextRound = rounds.find(r =>
    r.matches.some(m => parseMatchDate(m.date).getTime() >= today.getTime())
  );

  return nextRound ? nextRound.round : (rounds.length ? rounds[rounds.length - 1].round : 1);
}

let currentRound = getInitialRound();
let statsMode = 'teams';
let scheduleMode = 'all';
let usingLocalFallback = false;

const $ = (sel) => document.querySelector(sel);

function rosterKey(round, teamId){ return `${round}-${teamId}`; }

function baseRoster(teamId, roundNo=1){
  const team = teamMap[teamId];
  let players = [...team.players];
  if(activeSeason === "autumn2026"){
    players = players.filter(p =>
      !(teamId === "hold3" && p.id === "p48" && roundNo < 3) &&
      !(teamId === "hold6" && p.id === "p49" && roundNo < 10)
    );
  }
  // Fra runde 5 byttes Bertil (p25) og Lucas B. (p34) permanent rundt.
  if(activeSeason === "autumn2026" && roundNo >= 5 && teamId === "hold4"){
    players = players.filter(p => p.id !== "p25");
    players.push(playerMap["p34"]);
  }else if(activeSeason === "autumn2026" && roundNo >= 5 && teamId === "hold5"){
    players = players.filter(p => p.id !== "p34");
    players.push(playerMap["p25"]);
  }
  return [...players.map(p => ({playerId:p.id,name:p.name,originalTeamId:teamId,kind:"fast"})),
          ...Array.from({length:Math.max(0,8-players.length)},()=>null)];
}

function cloneRoster(arr){ return arr.map(x => x ? {...x} : null); }

function normalizeStored(value, teamId, roundNo=1){
  // Backwards compatible with the old database format, where `players` was just an array.
  let slots = Array.isArray(value) ? value : (value && Array.isArray(value.slots) ? value.slots : []);
  let absences = Array.isArray(value && value.absences) ? value.absences : [];

  if(activeSeason === "autumn2026"){
    // Viggo Møller (p49) er først fast på Hold 6 fra runde 10.
    if (teamId === "hold6" && roundNo < 10) {
      slots = slots.filter(x => !(x && x.playerId === "p49" && x.kind !== "loan"));
    } else if (teamId === "hold6" && roundNo >= 10 && !slots.some(x => x && x.playerId === "p49")) {
      const emptySlot = slots.findIndex(x => !x);
      if (emptySlot >= 0) {
        slots[emptySlot] = {playerId:"p49",name:playerMap["p49"].name,originalTeamId:"hold6",kind:"fast"};
      } else {
        const loanSlot = slots.map((x,i) => x && x.kind === "loan" ? i : -1).filter(i => i >= 0).pop();
        if (loanSlot !== undefined) slots[loanSlot] = {playerId:"p49",name:playerMap["p49"].name,originalTeamId:"hold6",kind:"fast"};
      }
    }
  
    // Villads Kaptain (p33) is originally on Hjallerup 6 only.
    // Remove an old fixed entry from Hjallerup 5, but allow him to be added as a loan.
    slots = slots.filter(x => !(teamId === "hold5" && x && x.playerId === "p33" && x.kind !== "loan"));
    slots = slots.slice(0,8).map(x => x && x.playerId ? x : null);
    while(slots.length < 8) slots.push(null);
  
    // Lauge De Fries (p48) er først fast på Hold 3 fra runde 3.
    // I runde 1 og 2 fjernes han uden at overskrive tidligere lånespillere.
    if (teamId === "hold3" && roundNo < 3) {
      slots = slots.filter(x => !(x && x.playerId === "p48"));
      while (slots.length < 8) slots.push(null);
      slots = slots.slice(0,8);
    } else if (teamId === "hold3" && playerMap["p48"] && !slots.some(x => x && x.playerId === "p48")) {
      const emptySlot = slots.findIndex(x => !x);
      if (emptySlot >= 0) {
        slots[emptySlot] = {
          playerId: "p48",
          name: playerMap["p48"].name,
          originalTeamId: "hold3",
          kind: "fast"
        };
      } else {
        // Fra runde 3 prioriteres den faste spiller frem for en låneplads.
        const loanSlot = slots.map((x, i) => x && x.kind === "loan" ? i : -1).filter(i => i >= 0).pop();
        if (loanSlot !== undefined) {
          slots[loanSlot] = {
            playerId: "p48",
            name: playerMap["p48"].name,
            originalTeamId: "hold3",
            kind: "fast"
          };
        }
      }
    }
  
    // Fra runde 5 byttes Bertil (p25) og Lucas B. (p34).
    // Runde 1-4 og allerede spillede kampe bevares.
    if(roundNo >= 5 && teamId === "hold4"){
      slots = slots.map(x => x && x.playerId === "p25" && x.kind !== "loan"
        ? {playerId:"p34",name:playerMap["p34"].name,originalTeamId:"hold4",kind:"fast"} : x);
    }else if(roundNo >= 5 && teamId === "hold5"){
      slots = slots.map(x => x && x.playerId === "p34" && x.kind !== "loan"
        ? {playerId:"p25",name:playerMap["p25"].name,originalTeamId:"hold5",kind:"fast"} : x);
    }
  
  
  }

  // Clean old/duplicate absence entries and never show an absence for someone currently on the team.
  const currentIds = new Set(slots.filter(Boolean).map(x => x.playerId));
  const seen = new Set();
  absences = absences.filter(x => x && x.playerId && !currentIds.has(x.playerId) && !seen.has(x.playerId) && playerMap[x.playerId]);
  absences.forEach(x => seen.add(x.playerId));

  return {slots, absences};
}

function getState(round, teamId){
  const key=rosterKey(round,teamId);
  if(!rosterState[key]) rosterState[key]={slots:baseRoster(teamId,round),absences:[]};
  return rosterState[key];
}

function getRoster(round, teamId){ return getState(round,teamId).slots; }
function getAbsences(round, teamId){ return getState(round,teamId).absences; }

function setAbsence(round, teamId, player){
  const absences=getAbsences(round,teamId);
  if(!absences.some(x=>x.playerId===player.playerId)) absences.push({...player, reason:""});
}
function setAbsenceReason(round, teamId, playerId, reason){
  const absence=getAbsences(round,teamId).find(x=>x.playerId===playerId);
  if(absence) absence.reason=reason;
}
function removeAbsence(round, teamId, playerId){
  const state=getState(round,teamId);
  state.absences=state.absences.filter(x=>x.playerId!==playerId);
}

function setStatus(text, offline=false){
  $("#saveStatus").innerHTML = `<span class="status-dot ${offline?'offline':''}"></span>${text}`;
}

function withTimeout(promise, ms=9000){
  return Promise.race([
    promise,
    new Promise((_, reject)=>setTimeout(()=>reject(new Error("Forbindelsen til Supabase tog for lang tid")), ms))
  ]);
}

function matchResultKey(m){
  return [m.teamId, m.date, m.time].map(x=>String(x||"").trim().toLowerCase()).join("|");
}
function getMatchResult(m){ return matchResults[matchResultKey(m)] || null; }
function resultIsEntered(r){ return !!r && r.homeGoals !== "" && r.awayGoals !== "" && Number.isFinite(Number(r.homeGoals)) && Number.isFinite(Number(r.awayGoals)); }
function isHjallerupHome(m){ return String(m.home||"").toLowerCase().includes("hjallerup"); }
function initializeBaseRosters(){
  for(const r of DATA.rounds){
    for(const m of r.matches){
      const key=rosterKey(r.round,m.teamId);
      if(!rosterState[key]) rosterState[key]={slots:baseRoster(m.teamId,r.round),absences:[]};
    }
  }
}

function serializeState(){
  const rounds = {};
  for(const [key,value] of Object.entries(rosterState)){
    rounds[key] = {
      slots: value.slots,
      absences: value.absences || []
    };
  }
  return {rounds, matchResults, updatedAt:new Date().toISOString()};
}

function applyStoredState(state){
  rosterState={};
  matchResults = state && state.matchResults && typeof state.matchResults === "object" ? state.matchResults : {};
  const rounds = state && typeof state === "object" && state.rounds && typeof state.rounds === "object" ? state.rounds : {};
  for(const [key,value] of Object.entries(rounds)){
    const parts=key.split("-");
    const teamId=parts.slice(1).join("-");
    rosterState[key]=normalizeStored(value,teamId,Number(parts[0]));
  }
  initializeBaseRosters();
}
function serializeState(){
  const rounds={};
  for(const [key,value] of Object.entries(rosterState)) rounds[key]={slots:value.slots,absences:value.absences||[]};
  return {rounds,matchResults,updatedAt:new Date().toISOString()};
}
function getSeasonState(root,season){
  if(root?.seasons?.[season]) return root.seasons[season];
  if(season==="autumn2026") return root?.beforeChristmas || {rounds:root?.rounds||{},matchResults:root?.matchResults||{}};
  return {rounds:{},matchResults:{}};
}
async function persistActiveSeason(){
  const seasonPayload=serializeState();
  if(usingLocalFallback){
    const local=JSON.parse(localStorage.getItem("u11-rosters")||"{}");
    local.seasons=local.seasons||{}; local.seasons[activeSeason]=seasonPayload; local.activeSeason=activeSeason;
    localStorage.setItem("u11-rosters",JSON.stringify(local)); setStatus("Gemt lokalt",true); return;
  }
  const {data,error:readError}=await withTimeout(sb.from("u11_state").select("id,state").eq("id","main").maybeSingle());
  if(readError) throw readError;
  const root=data?.state||rootStateCache||{};
  root.seasons=root.seasons||{}; root.seasons[activeSeason]=seasonPayload; root.activeSeason=activeSeason;
  const {error}=await withTimeout(sb.from("u11_state").update({state:root,updated_at:new Date().toISOString()}).eq("id","main"));
  if(error) throw error; rootStateCache=root;
}
async function activateSeason(season){
  if(!["autumn2026","spring2027"].includes(season)||season===activeSeason)return;
  activeSeason=season; setSeasonTeams();
  DATA.rounds=season==="autumn2026"?AUTUMN_ROUNDS:SPRING_ROUNDS;
  DATA.schedule=season==="autumn2026"?AUTUMN_SCHEDULE:SPRING_SCHEDULE;
  applyStoredState(getSeasonState(rootStateCache,activeSeason));
  currentRound=getInitialRound();
  $("#seasonSubtitle").textContent=season==="autumn2026"?"Efterår 2026 · arkiv":"Forår 2027 · fælles holdværktøj";
  $("#seasonSelect").value=season;
  try{if(!usingLocalFallback)await persistActiveSeason();}catch(error){console.error("Kunne ikke gemme sæsonvalg",error);}
  renderAll();
}
async function loadAll(){
  setStatus("Henter fælles data…");
  try{
    if(supabaseInitError||!sb)throw supabaseInitError||new Error("Supabase er ikke initialiseret");
    const {data,error}=await withTimeout(sb.from("u11_state").select("id,state,updated_at").eq("id","main").maybeSingle());
    if(error)throw error;if(!data)throw new Error("Fandt ikke rækken main i u11_state");
    rootStateCache=data.state||{}; activeSeason="spring2027"; setSeasonTeams();
    DATA.rounds=SPRING_ROUNDS; DATA.schedule=SPRING_SCHEDULE;
    applyStoredState(getSeasonState(rootStateCache,activeSeason));
    currentRound=getInitialRound();
    $("#seasonSelect").value=activeSeason; $("#seasonSubtitle").textContent="Forår 2027 · fælles holdværktøj";
    usingLocalFallback=false; setStatus("Fælles data gemmes automatisk");
  }catch(err){
    console.error("Supabase-fejl:",err); usingLocalFallback=true;
    const saved=JSON.parse(localStorage.getItem("u11-rosters")||"{}"); rootStateCache=saved;
    activeSeason="spring2027"; setSeasonTeams(); DATA.rounds=SPRING_ROUNDS; DATA.schedule=SPRING_SCHEDULE;
    applyStoredState(getSeasonState(saved,activeSeason)); currentRound=getInitialRound();
    $("#seasonSelect").value=activeSeason; $("#seasonSubtitle").textContent="Forår 2027 · fælles holdværktøj";
    const detail=err?.message?" · "+err.message:""; setStatus("⚠️ Supabase-forbindelse fejlede"+detail,true);
    toast("Kunne ikke hente fælles data fra Supabase");
  }
  renderAll();
}
async function saveRoster(round,teamId){
  getState(round,teamId); setStatus("Gemmer…");
  try{await persistActiveSeason();setStatus("Gemt · alle kan se ændringen");}
  catch(error){
    console.error(error);usingLocalFallback=true;
    localStorage.setItem("u11-rosters",JSON.stringify({...rootStateCache,seasons:{...(rootStateCache.seasons||{}),[activeSeason]:serializeState()}}));
    setStatus("Gemmet lokalt – forbindelse fejlede",true);toast("Ændringen er gemt lokalt. Tjek Supabase.");
  }
}

function roundDateText(r){
  const dates = r.matches.map(m=>m.date);
  return [...new Set(dates)].join(" · ");
}

function renderTabs(){
  const el=$("#roundTabs");
  el.innerHTML =
    `<button class="tab ${currentRound==='schedule'?'active':''}" data-schedule="1">Kampprogram</button>` +
    DATA.rounds.map(r=>`<button class="tab ${currentRound===r.round?'active':''}" data-round="${r.round}">Runde ${r.round}</button>`).join("") +
    `<button class="tab stats ${currentRound==='stats'?'active':''}" data-stats="1">Spillerstatistik</button>` +
    `<button class="tab stats ${currentRound==='matchstats'?'active':''}" data-matchstats="1">Kampstatistik</button>`;
  el.querySelector("[data-schedule]").onclick=()=>{currentRound='schedule';scheduleMode='all';renderAll()};
  el.querySelectorAll("[data-round]").forEach(b=>b.onclick=()=>{currentRound=Number(b.dataset.round);renderAll()});
  el.querySelector("[data-stats]").onclick=()=>{currentRound='stats';statsMode='teams';renderAll()};
  el.querySelector("[data-matchstats]").onclick=()=>{currentRound='matchstats';renderAll()};
}

function renderRound(){
  $("#statsView").classList.add("hidden");
  $("#scheduleView").classList.add("hidden");
  $("#roundView").classList.remove("hidden");
  const r=DATA.rounds.find(x=>x.round===currentRound);
  if(!r) return;
  $("#roundView").innerHTML=`
    <div class="round-head">
      <div>
        <h2>Runde ${r.round}</h2>
        <p>${roundDateText(r)} · ${r.matches.length} Hjallerup-hold i kamp</p>
      </div>
    </div>
    <div class="round-grid">${r.matches.map(renderTeamCard).join("")}</div>`;
  attachTeamActions();
}

function renderTeamCard(m){
  const roster=getRoster(currentRound,m.teamId);
  const absences=getAbsences(currentRound,m.teamId);
  const filled=roster.filter(Boolean).length;
  const team=teamMap[m.teamId];
  const playersHtml=roster.map((p,i)=>{
    if(!p) return `<div class="player-row">
      <div class="player-number">${i+1}</div>
      <div class="player-name empty">Ledig plads</div>
      <div class="player-actions"><button class="add-btn" data-add="${m.teamId}" data-slot="${i}">+ Tilføj</button></div>
    </div>`;
    const isLoan=p.originalTeamId!==m.teamId;
    return `<div class="player-row">
      <div class="player-number">${i+1}</div>
      <div class="player-name ${isLoan?"loaned-player":""}">${escapeHtml(p.name)}</div>
      ${isLoan?`<span class="loan-tag">LÅN</span>`:""}
      <div class="player-actions"><button class="icon-btn remove" title="Fjern spiller" data-remove="${m.teamId}" data-slot="${i}">×</button></div>
    </div>`;
  }).join("");

  const absencesHtml=absences.length
    ? absences.map(p=>`<div class="absence-row">
        <div class="absence-main">
          <span class="absence-dot">!</span>
          <strong>${escapeHtml(p.name)}</strong>
          ${p.originalTeamId!==m.teamId?`<span class="absence-note">lånt spiller</span>`:""}
          <button class="absence-remove" type="button" title="Fjern fra afbudslisten" data-absence-remove="${m.teamId}" data-player-id="${p.playerId}">×</button>
        </div>
        <input class="absence-reason" type="text" maxlength="120" value="${escapeHtml(p.reason||"")}" placeholder="Årsag til afbud…" data-absence-reason="${m.teamId}" data-player-id="${p.playerId}">
      </div>`).join("")
    : `<div class="no-absence">Ingen registrerede afbud</div>`;

  const result=getMatchResult(m);
  const resultHtml=resultIsEntered(result)?`<div class="match-result"><span>Resultat</span><strong>${escapeHtml(result.homeGoals)} – ${escapeHtml(result.awayGoals)}</strong></div>`:"";
  return `<article class="team-card">
    <div class="team-head">
      <div class="team-title"><h3>${team.name}</h3><span class="badge">${filled}/8 spillere</span></div>
      <div class="match"><strong>${m.day} ${m.date} kl. ${m.time}</strong><br>${escapeHtml(m.home)} – ${escapeHtml(m.away)}<br><span class="venue">${escapeHtml(m.venue)}</span>${resultHtml}</div>
    </div>
    <div class="roster">${playersHtml}</div>
    <div class="team-footer"><span>${filled<8?`${8-filled} ledige pladser`:"Holdet er fyldt"}</span>${filled<8?`<button class="add-btn" data-add="${m.teamId}" data-slot="${roster.findIndex(x=>!x)}">+ Lån spiller</button>`:`<span class="full">✓ Klar</span>`}</div>
    <div class="absence-box">
      <div class="absence-head"><span>Afbud</span><span class="absence-count">${absences.length}</span></div>
      <div class="absence-list">${absencesHtml}</div>
    </div>
  </article>`;
}

function attachTeamActions(){
  document.querySelectorAll("[data-remove]").forEach(btn=>btn.onclick=async()=>{
    const teamId=btn.dataset.remove, slot=Number(btn.dataset.slot);
    const roster=getRoster(currentRound,teamId);
    const player=roster[slot];
    if(!player) return;
    roster[slot]=null;
    setAbsence(currentRound,teamId,player);
    renderRound(); renderTabs();
    await saveRoster(currentRound,teamId);
    toast(`${player.name} er registreret som afbud`);
  });
  document.querySelectorAll("[data-add]").forEach(btn=>btn.onclick=()=>{
    openPlayerModal(btn.dataset.add,Number(btn.dataset.slot));
  });
  document.querySelectorAll("[data-absence-reason]").forEach(input=>{
    input.onchange=async()=>{
      const teamId=input.dataset.absenceReason;
      const playerId=input.dataset.playerId;
      setAbsenceReason(currentRound,teamId,playerId,input.value.trim());
      await saveRoster(currentRound,teamId);
    };
  });
  document.querySelectorAll("[data-absence-remove]").forEach(btn=>btn.onclick=async()=>{
    const teamId=btn.dataset.absenceRemove;
    const playerId=btn.dataset.playerId;
    const absence=getAbsences(currentRound,teamId).find(x=>x.playerId===playerId);
    if(!absence) return;
    removeAbsence(currentRound,teamId,playerId);
    renderRound(); renderTabs();
    await saveRoster(currentRound,teamId);
    toast(`${absence.name} er fjernet fra afbudslisten`);
  });
}

function availablePlayers(teamId){
  const usedElsewhere=new Map();
  const round=DATA.rounds.find(r=>r.round===currentRound);
  for(const m of round.matches){
    if(m.teamId===teamId) continue;
    const roster=getRoster(currentRound,m.teamId);
    for(const p of roster.filter(Boolean)){
      if(!usedElsewhere.has(p.playerId)) usedElsewhere.set(p.playerId,[]);
      usedElsewhere.get(p.playerId).push(m.teamId);
    }
  }
  const currentIds=new Set(getRoster(currentRound,teamId).filter(Boolean).map(p=>p.playerId));
  return Object.values(playerMap)
    .filter(p=>!(activeSeason === "autumn2026" && p.id === "p49" && currentRound < 10))
    .filter(p=>!currentIds.has(p.id))
    .sort((a,b)=>a.name.localeCompare(b.name,'da'))
    .map(p=>({
      ...p,
      originalTeamId: activeSeason === "autumn2026" && currentRound >= 5
        ? (p.id === "p25" ? "hold5" : p.id === "p34" ? "hold4" : p.originalTeamId)
        : p.originalTeamId,
      usedOn:usedElsewhere.get(p.id)||[]
    }));
}

function openPlayerModal(teamId,slot){
  const options=availablePlayers(teamId);
  const modal=document.createElement("div");
  modal.className="modal-backdrop";
  modal.innerHTML=`<div class="modal">
    <h3>Tilføj spiller til ${teamMap[teamId].name}</h3>
    <p>Vælg den spiller, der skal med på dette hold. En spiller må gerne spille på flere hold i samme runde.</p>
    <select id="loanSelect">
      <option value="">Vælg spiller…</option>
      ${options.map(p=>`<option value="${p.id}">${escapeHtml(p.name)} · ${escapeHtml(teamMap[p.originalTeamId].name)}${p.usedOn.length?` · også på ${p.usedOn.map(id=>escapeHtml(teamMap[id].name)).join(", ")}`:""}</option>`).join("")}
    </select>
    <div class="modal-actions"><button class="btn cancel">Annuller</button><button class="btn save">Tilføj</button></div>
  </div>`;
  document.body.appendChild(modal);
  modal.querySelector(".cancel").onclick=()=>modal.remove();
  modal.addEventListener("click",e=>{if(e.target===modal)modal.remove()});
  modal.querySelector(".save").onclick=async()=>{
    const id=modal.querySelector("#loanSelect").value;
    if(!id) return;
    const p=playerMap[id];
    const effectiveOriginalTeamId = activeSeason === "autumn2026" && currentRound >= 5
      ? (p.id === "p25" ? "hold5" : p.id === "p34" ? "hold4" : p.originalTeamId)
      : p.originalTeamId;
    const roster=getRoster(currentRound,teamId);
    const target=slot>=0 && !roster[slot] ? slot : roster.findIndex(x=>!x);
    if(target<0){toast("Holdet har allerede 8 spillere");return}
    roster[target]={playerId:p.id,name:p.name,originalTeamId:effectiveOriginalTeamId,kind:effectiveOriginalTeamId===teamId?"fast":"loan"};
    removeAbsence(currentRound,teamId,p.id);
    modal.remove();
    renderRound(); renderTabs();
    await saveRoster(currentRound,teamId);
    toast(`${p.name} er tilføjet til ${teamMap[teamId].name}`);
  };
}

function formatScheduleDate(dateText){
  const [day, month, year] = String(dateText).split("-").map(Number);
  const d = new Date(year, month - 1, day);
  return d.toLocaleDateString("da-DK", {weekday:"long", day:"numeric", month:"long"});
}

function scheduleSortedMatches(matches){
  return [...matches].sort((a,b)=>{
    const da=parseMatchDate(a.date).getTime();
    const db=parseMatchDate(b.date).getTime();
    if(da!==db) return da-db;
    return String(a.time).localeCompare(String(b.time));
  });
}

function scheduleGroups(matches){
  const groups=[];
  for(const match of scheduleSortedMatches(matches)){
    let group=groups.find(g=>g.date===match.date);
    if(!group){
      group={date:match.date,day:match.day,matches:[]};
      groups.push(group);
    }
    group.matches.push(match);
  }
  return groups;
}

function renderScheduleTable(matches){
  const groups=scheduleGroups(matches);
  return `<div class="schedule-groups">
      ${groups.map(group=>`
        <section class="schedule-day">
          <div class="schedule-day-head">
            <div>
              <h3>${escapeHtml(formatScheduleDate(group.date))}</h3>
              <span>${group.matches.length} ${group.matches.length===1?"kamp":"kampe"}</span>
            </div>
            <strong>${escapeHtml(group.date)}</strong>
          </div>
          <div class="schedule-table-wrap">
            <table class="schedule-table">
              <thead>
                <tr>
                  <th>Kl.</th>
                  <th>Hold</th>
                  <th>H/U</th>
                  <th>Modstander</th>
                  <th>Spillested</th>
                  <th>Runde</th>
                  <th>Resultat</th>
                </tr>
              </thead>
              <tbody>
                ${group.matches.map(m=>`
                  <tr>
                    <td class="schedule-time">${escapeHtml(m.time)}</td>
                    <td><strong>${escapeHtml(m.teamName)}</strong></td>
                    <td><span class="home-away ${m.homeAway==="Hjemme"?"home":"away"}">${m.homeAway==="Hjemme"?"H":"U"}</span></td>
                    <td>${escapeHtml(m.opponent)}</td>
                    <td class="schedule-venue">${escapeHtml(m.venue)}</td>
                    <td><span class="round-pill">R${m.round}</span></td>
                    <td class="result-cell">
                      <div class="score-editor">
                        <input type="number" min="0" max="99" inputmode="numeric" aria-label="Hjemmemål" placeholder="H" value="${getMatchResult(m)?.homeGoals ?? ''}" data-score-home="${escapeHtml(matchResultKey(m))}">
                        <span>–</span>
                        <input type="number" min="0" max="99" inputmode="numeric" aria-label="Udemål" placeholder="U" value="${getMatchResult(m)?.awayGoals ?? ''}" data-score-away="${escapeHtml(matchResultKey(m))}">
                        <button type="button" class="score-save" data-score-save="${escapeHtml(matchResultKey(m))}">Gem</button>
                      </div>
                    </td>
                  </tr>`).join("")}
              </tbody>
            </table>
          </div>
        </section>`).join("")}
    </div>`;
}

function renderSchedule(){
  $("#roundView").classList.add("hidden");
  $("#statsView").classList.add("hidden");
  $("#scheduleView").classList.remove("hidden");

  const selectedTeam = !['all','played'].includes(scheduleMode) ? teamMap[scheduleMode] : null;
  const today = getCurrentDateLocal();
  const allUpcoming = DATA.schedule.filter(m=>parseMatchDate(m.date).getTime() >= today.getTime());
  const allPlayed = DATA.schedule.filter(m=>parseMatchDate(m.date).getTime() < today.getTime());
  const matches = scheduleMode === 'all'
    ? allUpcoming
    : scheduleMode === 'played'
      ? allPlayed
      : DATA.schedule.filter(m=>m.teamId===scheduleMode);

  const subTabs=`<div class="schedule-switch" role="tablist" aria-label="Kampprogramvisning">
    <button class="schedule-switch-btn ${scheduleMode==='all'?'active':''}" data-schedule-mode="all">Samlet kampprogram</button>
    <button class="schedule-switch-btn ${scheduleMode==='played'?'active':''}" data-schedule-mode="played">Spillede kampe</button>
    ${DATA.teams.map(team=>`<button class="schedule-switch-btn ${scheduleMode===team.id?'active':''}" data-schedule-mode="${team.id}">${escapeHtml(team.name)}</button>`).join('')}
  </div>`;

  const pageTitle = scheduleMode === 'played' ? 'Spillede kampe' : selectedTeam ? selectedTeam.name : 'Samlet kampprogram';
  const pageText = scheduleMode === 'played'
    ? 'Kampe med kampdato før dags dato · kronologisk oversigt'
    : selectedTeam
      ? `Kun kampe for ${escapeHtml(selectedTeam.name)} · kronologisk oversigt`
      : 'Kommende kampe for alle Hjallerup U11-hold · kronologisk oversigt';

  const countLabel = matches.length===1?'kamp':'kampe';
  const summaryLabel = scheduleMode === 'all' ? 'kommende' : scheduleMode === 'played' ? 'afviklede' : '';

  $("#scheduleView").innerHTML=`
    <div class="round-head">
      <div>
        <h2>${escapeHtml(pageTitle)}</h2>
        <p>${pageText}</p>
      </div>
    </div>
    ${subTabs}
    <div class="schedule-summary">
      <span><strong>${matches.length}</strong> ${countLabel}</span>
      <span>${summaryLabel ? escapeHtml(summaryLabel) : selectedTeam ? escapeHtml(selectedTeam.name) : `${DATA.teams.length} hold`}</span>
      ${scheduleMode==='all' ? `<span>${allPlayed.length} ${allPlayed.length===1?'kamp':'kampe'} ligger under "Spillede kampe"</span>` : ''}
      <span>Efterår 2026</span>
    </div>
    ${matches.length ? renderScheduleTable(matches) : `<div class="notice">${scheduleMode==='played' ? 'Der er endnu ingen afviklede kampe.' : scheduleMode==='all' ? 'Der er ingen kommende kampe.' : 'Der er ingen kampe registreret for dette hold.'}</div>`}`;

  document.querySelectorAll('[data-schedule-mode]').forEach(btn=>btn.onclick=()=>{
    scheduleMode=btn.dataset.scheduleMode;
    renderSchedule();
  });
  document.querySelectorAll('[data-score-save]').forEach(btn=>btn.onclick=async()=>{
    const key=btn.dataset.scoreSave;
    const homeInput=document.querySelector(`[data-score-home="${CSS.escape(key)}"]`);
    const awayInput=document.querySelector(`[data-score-away="${CSS.escape(key)}"]`);
    const home=homeInput?.value.trim() ?? "", away=awayInput?.value.trim() ?? "";
    if(home==="" || away===""){toast("Skriv begge måltal ind, før du gemmer");return;}
    const h=Number(home), a=Number(away);
    if(!Number.isInteger(h)||!Number.isInteger(a)||h<0||a<0||h>99||a>99){toast("Mål skal være hele tal fra 0 til 99");return;}
    matchResults[key]={homeGoals:h,awayGoals:a};
    await saveMatchResults();
    renderSchedule();
    toast("Resultatet er gemt");
  });
}

async function saveMatchResults(){
  setStatus("Gemmer resultat…");
  try{await persistActiveSeason();setStatus("Resultat gemt · alle kan se det");}
  catch(error){
    console.error("Kunne ikke gemme kampresultat:",error);usingLocalFallback=true;
    localStorage.setItem("u11-rosters",JSON.stringify({...rootStateCache,seasons:{...(rootStateCache.seasons||{}),[activeSeason]:serializeState()}}));
    setStatus("Resultat gemt lokalt – tjek Supabase",true);toast("Resultatet kunne ikke gemmes fælles i Supabase");
  }
}

function buildMatchStats(){
  const played=DATA.schedule.filter(m=>resultIsEntered(getMatchResult(m)));
  let wins=0,draws=0,losses=0,goalsFor=0,goalsAgainst=0;
  for(const m of played){const r=getMatchResult(m);const ours=isHjallerupHome(m)?Number(r.homeGoals):Number(r.awayGoals);const theirs=isHjallerupHome(m)?Number(r.awayGoals):Number(r.homeGoals);goalsFor+=ours;goalsAgainst+=theirs;if(ours>theirs)wins++;else if(ours===theirs)draws++;else losses++;}
  const total=played.length;
  return {total,wins,draws,losses,goalsFor,goalsAgainst,winPct:total?Math.round(wins/total*100):0,drawPct:total?Math.round(draws/total*100):0,lossPct:total?Math.round(losses/total*100):0};
}
function renderCampaignStats(){
  const s=buildMatchStats();
  const stats=[["Spillede kampe",s.total],["Sejre",s.wins],["Uafgjorte",s.draws],["Nederlag",s.losses],["Mål scoret",s.goalsFor],["Mål imod",s.goalsAgainst],["Sejrsprocent",`${s.winPct}%`],["Uafgjort procent",`${s.drawPct}%`],["Nederlagsprocent",`${s.lossPct}%`]];
  return `<div class="match-stats-grid">${stats.map(([label,value])=>`<div class="match-stat"><span>${label}</span><strong>${value}</strong></div>`).join("")}</div><p class="stats-footnote">Statistikken tæller kampe, hvor begge måltal er udfyldt. Resultatet vurderes ud fra Hjallerups mål, uanset om Hjallerup står som hjemme- eller udehold.</p>`;
}
function buildStats(){
  const autumnState=getSeasonState(rootStateCache,"autumn2026");
  const autumnRosters=autumnState?.rounds||{};
  const autumnCounts=new Map();
  const springCounts=new Map();

  function addSeasonCounts(rounds,storedRosters,target,isAutumn){
    for(const r of rounds){
      for(const m of r.matches){
        const key=rosterKey(r.round,m.teamId);
        let roster;
        if(isAutumn){
          const saved=storedRosters[key];
          if(Array.isArray(saved)) roster=saved;
          else if(Array.isArray(saved?.slots)) roster=saved.slots;
          else {
            // Fallback til efterårets oprindelige trup, hvis en kamp ikke har en gemt holdliste.
            const team=AUTUMN_TEAMS.find(t=>t.id===m.teamId);
            roster=(team?.players||[]).map(p=>({playerId:p.id,kind:"fast"}));
          }
        }else{
          roster=getRoster(r.round,m.teamId);
        }
        for(const entry of roster.filter(x=>x&&x.playerId)){
          const id=entry.playerId;
          if(!target.has(id)) target.set(id,{own:0,extra:0,extraTeams:new Map()});
          const count=target.get(id);
          if(m.teamId===entry.originalTeamId || (entry.kind!=="loan" && m.teamId===m.teamId && !entry.originalTeamId)){
            // Spillerens faste hold tæller som eget hold; lånespillere tæller som ekstra.
            if(entry.kind==="loan") count.extra++;
            else count.own++;
          }else if(entry.kind==="loan"){
            count.extra++;
            count.extraTeams.set(m.teamId,(count.extraTeams.get(m.teamId)||0)+1);
          }else{
            count.own++;
          }
        }
      }
    }
  }

  addSeasonCounts(AUTUMN_ROUNDS,autumnRosters,autumnCounts,true);
  addSeasonCounts(DATA.rounds,{},springCounts,false);

  return DATA.teams.map(team=>{
    const players=team.players.map(p=>{
      const a=autumnCounts.get(p.id)||{own:0,extra:0,extraTeams:new Map()};
      const s=springCounts.get(p.id)||{own:0,extra:0,extraTeams:new Map()};
      const autumnExtraTeams=[...a.extraTeams.entries()];
      const springExtraTeams=[...s.extraTeams.entries()];
      const autumnExtra=a.extra;
      const springExtra=s.extra;
      const own=a.own+s.own;
      const extra=autumnExtra+springExtra;
      return {...p,own,total:own+extra,extra,autumnExtra,springExtra,
        autumnExtraTeams,springExtraTeams};
    });
    return {...team,players};
  });
}

function renderStats(){
  $("#roundView").classList.add("hidden");
  $("#scheduleView").classList.add("hidden");
  $("#statsView").classList.remove("hidden");

  const grouped=buildStats();
  const allPlayers=grouped.flatMap(team=>team.players.map(p=>({...p,originalTeamName:team.name})));
  allPlayers.sort((a,b)=>b.total-a.total || b.extra-a.extra || a.name.localeCompare(b.name,'da'));

  const modeTabs=`<div class="stats-switch" role="tablist" aria-label="Spillerstatistikvisning">
    <button class="stats-switch-btn ${statsMode==='teams'?'active':''}" data-stats-mode="teams">Efter oprindeligt hold</button>
    <button class="stats-switch-btn ${statsMode==='all'?'active':''}" data-stats-mode="all">Samlet liste · flest kampe</button>
  </div>`;

  const teamView=`<div class="stats-groups">
      ${grouped.map(team=>`
        <section class="stats-team">
          <div class="stats-team-head"><h3>${escapeHtml(team.name)}</h3><span>${team.players.length} spillere</span></div>
          <div class="stats-table-wrap"><table><thead><tr><th>Spiller</th><th>Eget hold</th><th>Ekstra kampe</th><th>Ekstra for efteråret</th><th>Ekstra for foråret</th><th>Samlet</th></tr></thead>
          <tbody>${team.players.map(p=>`<tr>
            <td><strong>${escapeHtml(p.name)}</strong></td>
            <td class="count">${p.own}</td>
            <td class="count highlight">${p.extra}</td>
            <td class="small">${p.autumnExtraTeams.length?p.autumnExtraTeams.map(([id,n])=>`${escapeHtml(teamMap[id]?.name||id)} (${n})`).join(", "):"—"}</td>
            <td class="small">${p.springExtraTeams.length?p.springExtraTeams.map(([id,n])=>`${escapeHtml(teamMap[id]?.name||id)} (${n})`).join(", "):"—"}</td>
            <td class="count total-count">${p.total}</td>
          </tr>`).join("")}</tbody></table></div>
        </section>`).join("")}
    </div>`;

  const allView=`<section class="stats-team stats-all">
      <div class="stats-team-head"><h3>Alle spillere</h3><span>Sorteret efter samlet antal kampe</span></div>
      <div class="stats-table-wrap"><table><thead><tr><th>#</th><th>Spiller</th><th>Oprindeligt hold</th><th>Eget hold</th><th>Ekstra</th><th>Ekstra for efteråret</th><th>Ekstra for foråret</th><th>Samlet</th></tr></thead>
      <tbody>${allPlayers.map((p,i)=>`<tr>
        <td class="rank">${i+1}</td>
        <td><strong>${escapeHtml(p.name)}</strong></td>
        <td>${escapeHtml(p.originalTeamName)}</td>
        <td class="count">${p.own}</td>
        <td class="count highlight">${p.extra}</td>
        <td class="small">${p.autumnExtraTeams.length?p.autumnExtraTeams.map(([id,n])=>`${escapeHtml(teamMap[id]?.name||id)} (${n})`).join(", "):"—"}</td>
            <td class="small">${p.springExtraTeams.length?p.springExtraTeams.map(([id,n])=>`${escapeHtml(teamMap[id]?.name||id)} (${n})`).join(", "):"—"}</td>
        <td class="count total-count">${p.total}</td>
      </tr>`).join("")}</tbody></table></div>
    </section>`;

  $("#statsView").innerHTML=`
    <div class="round-head"><div><h2>Spillerstatistik</h2><p>${statsMode==='teams'?'Spillerne er grupperet efter deres oprindelige hold.':'Samlet oversigt – flest samlede kampe øverst.'}</p></div></div>
    ${modeTabs}
    <div class="notice">Her kan du se, hvor mange kampe hver spiller har spillet for sit eget hold, og hvor mange ekstra kampe spilleren har spillet for andre hold. En spiller kan tælle på flere hold i samme runde.</div>
    ${statsMode==='teams'?teamView:allView}`;

  document.querySelectorAll('[data-stats-mode]').forEach(btn=>btn.onclick=()=>{statsMode=btn.dataset.statsMode;renderStats();});
}

function renderMatchStats(){
  $("#roundView").classList.add("hidden");
  $("#scheduleView").classList.add("hidden");
  $("#statsView").classList.remove("hidden");
  $("#statsView").innerHTML=`<div class="round-head"><div><h2>Kampstatistik</h2><p>Samlet statistik for alle Hjallerup U11-hold.</p></div></div>${renderCampaignStats()}<div class="notice">Resultater kan indtastes direkte i kolonnen <strong>Resultat</strong> under Kampprogram. Statistikken opdateres automatisk, når resultater gemmes.</div>`;
}
function renderAll(){
  renderTabs();
  if(currentRound==='stats') renderStats();
  else if(currentRound==='matchstats') renderMatchStats();
  else if(currentRound==='schedule') renderSchedule();
  else renderRound();
}

function toast(msg){
  const t=$("#toast"); t.textContent=msg; t.classList.add("show");
  clearTimeout(window.__toast); window.__toast=setTimeout(()=>t.classList.remove("show"),2200);
}
function escapeHtml(s){return String(s).replace(/[&<>"']/g,m=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#039;"}[m]));}

$("#seasonSelect").addEventListener("change",e=>activateSeason(e.target.value));
(async()=>{
  await loadIcalSchedule();
  await loadAll();
  if(window.__ICAL_SCHEDULE_LOADED__) setStatus("Kampprogram opdateret fra iCal · fælles data gemmes automatisk");
})();
setInterval(async()=>{
  if(usingLocalFallback) return;
  try{
    const {data,error}=await withTimeout(sb.from("u11_state").select("id,state,updated_at").eq("id","main").maybeSingle());
    if(error) throw error;
    if(data?.state){
      rootStateCache=data.state;
      applyStoredState(getSeasonState(rootStateCache,activeSeason));
      renderAll();
      setStatus("Fælles data gemmes automatisk");
    }
  }catch(e){console.warn("Refresh failed",e)}
},15000);
