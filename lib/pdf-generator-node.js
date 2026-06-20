/**
 * Forma — Node.js PDF Generator (server-side)
 * Used by netlify/functions/shopify-order-webhook.js
 *
 * Mirrors the browser forma-pdf-generator.js logic but runs in Node
 * using jsPDF + canvas polyfill.
 */

'use strict';

const { jsPDF } = require('jspdf');

/* ── Constants ───────────────────────────────────────────────────── */

const PW = 148;
const PH = 210;
const M  = 6;
const SPINE_W  = 3;
const HEADER_H = 18;
const SCHED_W_PCT = 0.36;

const TIMES = [];
for (let h = 6; h <= 22; h++) {
  TIMES.push({ t: `${String(h).padStart(2,'0')}:00`, hr: true });
  if (h < 22) TIMES.push({ t: `${String(h).padStart(2,'0')}:30`, hr: false });
}

/* ── Helpers ─────────────────────────────────────────────────────── */

function hexToRgb(hex) {
  const h = hex.replace('#','');
  return [parseInt(h.substring(0,2),16), parseInt(h.substring(2,4),16), parseInt(h.substring(4,6),16)];
}

function lightenHex(hex, amt) {
  const [r,g,b] = hexToRgb(hex);
  return [Math.round(r+(255-r)*amt), Math.round(g+(255-g)*amt), Math.round(b+(255-b)*amt)];
}

function parseDateRange(dateBatch) {
  const b = dateBatch.toLowerCase();
  if (b === 'undated') return null;
  if (/^jan.+dec\s+(\d{4})$/.test(b)) {
    const year = parseInt(RegExp.$1);
    return { start: new Date(year,0,1), end: new Date(year,11,31) };
  }
  if (/^jul\s+(\d{4}).+jun\s+(\d{4})$/.test(b)) {
    return { start: new Date(parseInt(RegExp.$1),6,1), end: new Date(parseInt(RegExp.$2),5,30) };
  }
  const years = b.match(/\d{4}/g);
  if (years && years.length >= 2) return { start: new Date(parseInt(years[0]),0,1), end: new Date(parseInt(years[1]),11,31) };
  if (years && years.length === 1) { const y = parseInt(years[0]); return { start: new Date(y,0,1), end: new Date(y,11,31) }; }
  return null;
}

function dateList(range) {
  if (!range) return [];
  const dates = [];
  const cur = new Date(range.start);
  while (cur <= range.end) { dates.push(new Date(cur)); cur.setDate(cur.getDate()+1); }
  return dates;
}

function fmtDay(d)  { return d.toLocaleDateString('en-GB',{weekday:'long'}); }
function fmtDate(d) { return `${d.getDate()} ${d.toLocaleDateString('en-GB',{month:'long'})}`; }
function fmtYear(d) { return String(d.getFullYear()); }

/* ── Cover page ──────────────────────────────────────────────────── */

function renderCoverPage(doc, config) {
  const [r,g,b] = hexToRgb(config.colorHex);
  doc.setFillColor(r,g,b);
  doc.rect(0,0,PW,PH,'F');
  doc.setFont('helvetica','bold');
  doc.setFontSize(36);
  doc.setTextColor(255,255,255);
  doc.text('FORMA', PW/2, 80, { align:'center' });
  doc.setFont('helvetica','normal');
  doc.setFontSize(11);
  doc.text('Daily Planner', PW/2, 95, { align:'center' });
  doc.setFontSize(9);
  doc.text(config.colorName.toUpperCase()+' EDITION', PW/2, 106, { align:'center' });
  const lh = lightenHex(config.colorHex, 0.4);
  doc.setDrawColor(lh[0],lh[1],lh[2]);
  doc.setLineWidth(0.4);
  doc.line(PW/2-20,115,PW/2+20,115);
  doc.setFontSize(9);
  doc.setTextColor(255,255,255);
  doc.text(config.dateBatch, PW/2, 125, { align:'center' });
  const modLine = config.modules.map(id => config.labels[id] || id).join('  ·  ');
  doc.setFontSize(7.5);
  doc.text(modLine, PW/2, PH-20, { align:'center', maxWidth: PW-24 });
}

/* ── Module renderers ────────────────────────────────────────────── */

const MODULE_RENDERERS = {
  notes(doc, x, y, w, h) {
    const gap = h/8;
    doc.setDrawColor(210,202,196); doc.setLineWidth(0.25);
    for (let i=1; i<=7; i++) doc.line(x, y+gap*i, x+w, y+gap*i);
  },
  budget(doc, x, y, w, h, colorHex) {
    const [r,g,b] = hexToRgb(colorHex);
    const colW = (w-3)/2;
    ['IN','OUT'].forEach((lbl,ci) => {
      const cx = x+ci*(colW+3);
      doc.setFont('helvetica','bold'); doc.setFontSize(5); doc.setTextColor(r,g,b); doc.text(lbl,cx,y+3.5);
      doc.setDrawColor(210,202,196); doc.setLineWidth(0.25);
      const rowH=(h-14)/4;
      for(let ri=0;ri<4;ri++) doc.line(cx,y+7+rowH*ri+rowH,cx+colW,y+7+rowH*ri+rowH);
      doc.setDrawColor(r,g,b); doc.setLineWidth(0.5); doc.line(cx,y+h-6,cx+colW,y+h-6);
    });
  },
  habits(doc, x, y, w, h, colorHex) {
    const [r,g,b] = hexToRgb(colorHex);
    const days=['M','T','W','T','F','S','S'];
    const labelW=24, boxW=(w-24)/7, rowH=(h-6)/3;
    doc.setFont('helvetica','normal'); doc.setFontSize(5); doc.setTextColor(150,138,128);
    days.forEach((d,di)=>doc.text(d,x+labelW+boxW*di+boxW/2,y+4.5,{align:'center'}));
    for(let ri=0;ri<3;ri++){
      const ry=y+6+rowH*ri;
      days.forEach((_,di)=>{
        const cx=x+labelW+boxW*di+(boxW-5)/2;
        doc.setDrawColor(r,g,b); doc.setLineWidth(0.3); doc.roundedRect(cx,ry+(rowH-5)/2,5,5,0.8,0.8,'S');
      });
    }
  },
  todo(doc, x, y, w, h, colorHex) {
    const [r,g,b] = hexToRgb(colorHex);
    const rowH=h/5; doc.setLineWidth(0.3);
    for(let i=0;i<5;i++){
      const ry=y+rowH*i+rowH/2;
      doc.setDrawColor(r,g,b); doc.circle(x+2,ry,2,'S');
      doc.setDrawColor(210,202,196); doc.setLineWidth(0.25); doc.line(x+7,ry,x+w,ry);
    }
  },
  goals(doc, x, y, w, h, colorHex) {
    const [r,g,b] = hexToRgb(colorHex);
    const rowH=h/3;
    for(let i=0;i<3;i++){
      const ry=y+rowH*i+rowH/2;
      doc.setDrawColor(r,g,b); doc.setLineWidth(0.4);
      if(i===0){doc.setFillColor(r,g,b);doc.circle(x+2,ry,2,'FD');}
      else{doc.circle(x+2,ry,2,'S');}
      doc.setDrawColor(210,202,196); doc.setLineWidth(0.25); doc.line(x+7,ry,x+w,ry);
    }
  },
  journal(doc, x, y, w, h, colorHex) {
    const [r,g,b] = hexToRgb(colorHex);
    doc.setFont('helvetica','italic'); doc.setFontSize(5); doc.setTextColor(r,g,b);
    doc.text('Today I am grateful for…', x, y+4);
    doc.setFont('helvetica','normal'); doc.setDrawColor(210,202,196); doc.setLineWidth(0.25);
    const lineH=(h-8)/4;
    for(let i=0;i<4;i++) doc.line(x,y+8+lineH*(i+1),x+w,y+8+lineH*(i+1));
  },
  meals(doc, x, y, w, h, colorHex) {
    const [r,g,b] = hexToRgb(colorHex);
    const rowH=h/3;
    ['BREAKFAST','LUNCH','DINNER'].forEach((meal,i)=>{
      const ry=y+rowH*i;
      doc.setFont('helvetica','normal'); doc.setFontSize(5); doc.setTextColor(r,g,b); doc.text(meal,x,ry+4.5);
      doc.setDrawColor(210,202,196); doc.setLineWidth(0.25); doc.line(x,ry+rowH-2,x+w,ry+rowH-2);
    });
  },
};

/* ── Daily page renderer ─────────────────────────────────────────── */

function renderDailyPage(doc, date, config, pageNumber) {
  const { colorHex, dateBatch, modules, labels } = config;
  const [r,g,b] = hexToRgb(colorHex);
  const lightRgb = lightenHex(colorHex, 0.88);
  const faintRgb = lightenHex(colorHex, 0.6);

  // Background
  doc.setFillColor(254,252,248); doc.rect(0,0,PW,PH,'F');
  // Spine
  doc.setFillColor(r,g,b); doc.rect(0,0,SPINE_W,PH,'F');
  // Header background
  doc.setFillColor(lightRgb[0],lightRgb[1],lightRgb[2]); doc.rect(SPINE_W,0,PW-SPINE_W,HEADER_H,'F');
  // Header divider
  doc.setDrawColor(faintRgb[0],faintRgb[1],faintRgb[2]); doc.setLineWidth(0.3); doc.line(SPINE_W,HEADER_H,PW,HEADER_H);

  const hx = SPINE_W+M;
  if (date) {
    doc.setFont('helvetica','bold'); doc.setFontSize(5.5); doc.setTextColor(r,g,b); doc.text('FORMA',hx,5.5);
    doc.setFont('helvetica','normal'); doc.setFontSize(10); doc.setTextColor(42,35,32); doc.text(fmtDay(date),hx,11.5);
    doc.setFontSize(8); doc.text(fmtDate(date),hx,16.5);
    doc.setFontSize(6.5); doc.setTextColor(176,160,152); doc.text(fmtYear(date),PW-M,7,{align:'right'});
    doc.text(dateBatch,PW-M,14,{align:'right'});
  } else {
    doc.setFont('helvetica','bold'); doc.setFontSize(5.5); doc.setTextColor(r,g,b); doc.text('FORMA',hx,5.5);
    doc.setFont('helvetica','normal'); doc.setFontSize(10); doc.setTextColor(42,35,32); doc.text('Daily Planner',hx,13);
    doc.setFontSize(6.5); doc.setTextColor(176,160,152); doc.text('Undated',PW-M,11,{align:'right'});
  }

  const bodyY=HEADER_H+2, bodyH=PH-bodyY-M, bodyX=SPINE_W+M, bodyW=PW-bodyX-M;
  const schedW=Math.floor(bodyW*SCHED_W_PCT);
  const modsX=bodyX+schedW+4, modsW=bodyW-schedW-4;

  // Schedule label
  doc.setFont('helvetica','normal'); doc.setFontSize(5); doc.setTextColor(r,g,b); doc.text('SCHEDULE',bodyX,bodyY+4.5);
  doc.setDrawColor(r,g,b); doc.setLineWidth(0.25); doc.line(bodyX,bodyY+5.5,bodyX+schedW-2,bodyY+5.5);

  const schedBodyY=bodyY+8, schedBodyH=bodyH-8, slotH=schedBodyH/TIMES.length;
  TIMES.forEach(({t,hr},i)=>{
    const sy=schedBodyY+slotH*i;
    if(hr){
      doc.setFont('courier','normal'); doc.setFontSize(4.5); doc.setTextColor(160,144,128); doc.text(t,bodyX,sy+slotH*0.6);
      doc.setDrawColor(206,198,190); doc.setLineWidth(0.4);
    } else {
      doc.setDrawColor(228,220,216); doc.setLineWidth(0.25);
    }
    doc.line(bodyX+13,sy+slotH,bodyX+schedW-2,sy+slotH);
  });

  // Vertical divider
  doc.setDrawColor(faintRgb[0],faintRgb[1],faintRgb[2]); doc.setLineWidth(0.3);
  doc.line(bodyX+schedW,bodyY,bodyX+schedW,bodyY+bodyH);

  // Modules
  const modBodyY=bodyY+8, modBodyH=bodyH-8, modH=modBodyH/modules.length;
  modules.forEach((mid,idx)=>{
    const label=(labels[mid]||mid).toUpperCase();
    const my=modBodyY+modH*idx;
    const isLast=idx===modules.length-1;
    doc.setFont('helvetica','normal'); doc.setFontSize(5); doc.setTextColor(r,g,b); doc.text(label,modsX,my+4.5);
    doc.setDrawColor(r,g,b); doc.setLineWidth(0.2); doc.line(modsX,my+5.5,modsX+modsW,my+5.5);
    const renderer=MODULE_RENDERERS[mid];
    if(renderer) renderer(doc,modsX,my+8,modsW,modH-10,colorHex);
    if(!isLast){
      doc.setDrawColor(faintRgb[0],faintRgb[1],faintRgb[2]); doc.setLineWidth(0.25);
      doc.line(modsX,my+modH-1,modsX+modsW,my+modH-1);
    }
  });

  // Page number
  if(pageNumber>1){
    doc.setFont('helvetica','normal'); doc.setFontSize(5); doc.setTextColor(192,180,168);
    doc.text(String(pageNumber-1),PW-M,PH-2,{align:'right'});
  }
}

/* ── Main export ─────────────────────────────────────────────────── */

async function generatePlannerPDF(config) {
  const doc = new jsPDF({ orientation:'portrait', unit:'mm', format:'a5' });
  const range = parseDateRange(config.dateBatch);
  const dates = dateList(range);
  const isUndated = config.dateBatch.toLowerCase() === 'undated';

  renderCoverPage(doc, config);

  const pageDates = isUndated ? [null] : dates;
  for (let i=0; i<pageDates.length; i++) {
    doc.addPage('a5','portrait');
    renderDailyPage(doc, pageDates[i], config, i+2);
  }

  return doc;
}

module.exports = { generatePlannerPDF };
