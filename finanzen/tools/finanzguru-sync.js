#!/usr/bin/env node
/*
 * Neue Buchungen aus einem Finanzguru-Export in einen bestehenden Datenstand übernehmen.
 *
 *   python3 -I finanzen/tools/xlsx2rows.py Export.xlsx rows.json
 *   node finanzen/tools/finanzguru-sync.js finanzen.json rows.json neu.json [JJJJ-MM-TT] [bericht.json]
 *
 * Grundsätze (dieselben wie beim Import in der App):
 *  - Konten werden über bereits übernommene Buchungs-IDs zugeordnet (Mehrheit), sonst über die IBAN.
 *  - Neu ist eine Zeile, deren Buchungs-ID fehlt und die höchstens 10 Tage vor dem letzten Import des Kontos liegt
 *    (Finanzguru trägt manches mit früherem Datum nach); Dubletten im Überlappungszeitraum fallen weg.
 *  - Zuerst werden fällige Daueraufträge gebucht, dann ersetzt bzw. bestätigt die Bankzeile die geplante Buchung.
 *  - Sonst lernt das Skript aus der letzten Buchung desselben Empfängers auf demselben Konto
 *    (Kategorie, Umbuchung, Ausblendung, Tags) – Regeln mit Betragsgrenzen haben Vorrang.
 *  - PayPal: „Automatische Aufladung“ und über PayPal bezahlte Einkäufe, deren Geldquelle (Bank/Karte)
 *    im Export steht, werden nur einmal gezählt – an der Geldquelle.
 *  - Vorgemerkte Kartenzahlungen, die Finanzguru doppelt liefert (gleicher Betrag, gleicher Belegtag), fallen weg;
 *    Zeilen mit Datum nach dem Importtag gelten als vorgemerkt und werden beim nächsten Import durch die gebuchte ersetzt.
 * Ausgabe: neuer Datenstand + Bericht (neue Buchungen, Abgleich der Kontostände mit der Bank).
 */
'use strict';
const fs = require('fs');
const path = require('path');
const C = require(path.join(__dirname, '..', 'core.js'));

const [stateFile, rowsFile, outFile, todayArg, reportFile] = process.argv.slice(2);
if (!stateFile || !rowsFile || !outFile) {
  console.error('Aufruf: node finanzguru-sync.js finanzen.json rows.json neu.json [JJJJ-MM-TT] [bericht.json]');
  process.exit(1);
}
const TODAY = todayArg || new Date().toISOString().slice(0, 10);
const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const rows = JSON.parse(fs.readFileSync(rowsFile, 'utf8'));

const F = {
  date: 'Buchungstag', acc: 'Referenzkonto', accName: 'Name Referenzkonto', amount: 'Betrag', balance: 'Kontostand',
  payee: 'Beguenstigter/Auftraggeber', iban: 'IBAN Beguenstigter/Auftraggeber', purpose: 'Verwendungszweck',
  transfer: 'Analyse-Umbuchung', id: 'Buchungs-ID'
};
const norm = s => String(s || '').replace(/\s+/g, '').toUpperCase();
const clean = s => String(s || '').replace(/\s+/g, ' ').trim();
const cents = v => Math.round(Number(v) * 100);
const acc = id => C.findById(state.accounts, id) || {};
const effect = (t, a) => t.accountId === a ? t.amount : (t.counterAccountId === a ? -t.amount : 0);
const days = (a, b) => Math.abs(C.diffDays(a, b));
const report = { today: TODAY, created: [], skipped: [], recurringBooked: 0, balances: [], unmappedAccounts: [] };

// ---------------------------------------------------------------- Konten zuordnen
const byExt = {};
state.transactions.forEach(t => { if (t.extId) byExt[t.extId] = t; });
const votes = {};
rows.forEach(r => {
  const t = byExt[r[F.id]];
  if (!t) return;
  const v = votes[r[F.acc]] || (votes[r[F.acc]] = {});
  v[t.accountId] = (v[t.accountId] || 0) + 1;
});
const accOf = {};
const keys = Array.from(new Set(rows.map(r => r[F.acc])));
keys.forEach(k => {
  const v = votes[k];
  if (v) { accOf[k] = Object.keys(v).sort((a, b) => v[b] - v[a])[0]; return; }
  const hit = state.accounts.find(a => a.iban && norm(a.iban) === norm(k));
  if (hit) accOf[k] = hit.id; else report.unmappedAccounts.push(k);
});
const ibanToAcc = {};
state.accounts.forEach(a => { if (a.iban) ibanToAcc[norm(a.iban)] = a.id; });
Object.keys(accOf).forEach(k => { ibanToAcc[norm(k)] = accOf[k]; });
const paypal = state.accounts.find(a => /paypal/i.test(a.name));
const paypalKey = paypal ? Object.keys(accOf).find(k => accOf[k] === paypal.id) : null;
const separate = a => !!(a.outsideHousehold || a.kids);   // Gegenbuchung bleibt Ausgabe/ausgeblendet statt Umbuchung

// letzter Import je Konto: gespeicherter Stand (meta.importCursor) oder – bei älteren Daten – jüngste importierte Buchung
state.meta = state.meta || {};
const cursor = state.meta.importCursor || (state.meta.importCursor = {});
const lastImport = {};
state.transactions.forEach(t => {
  if (!(t.imported && t.extId)) return;
  if (!lastImport[t.accountId] || t.date > lastImport[t.accountId]) lastImport[t.accountId] = t.date;
});
Object.keys(cursor).forEach(a => { lastImport[a] = cursor[a]; });

// ---------------------------------------------------------------- neue Zeilen
// Finanzguru trägt Buchungen manchmal mit früherem Datum nach → 10 Tage vor dem letzten Import mit prüfen
const LOOKBACK = 10;
const since = a => lastImport[a] ? C.addDays(lastImport[a], -LOOKBACK) : '0000';
let entries = rows.filter(r => accOf[r[F.acc]] && !byExt[r[F.id]] && r[F.date] >= since(accOf[r[F.acc]]))
  .map(r => ({
    row: r, accountId: accOf[r[F.acc]], date: r[F.date], amount: cents(r[F.amount]),
    payee: clean(r[F.payee]) || clean(r[F.purpose]).slice(0, 40), note: clean(r[F.purpose]), extId: r[F.id],
    isTransfer: r[F.transfer] === 'ja', iban: norm(r[F.iban])
  }))
  .sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);

// PayPal: „Automatische Aufladung“ steht schon an der Geldquelle (Bank/Karte) – nie doppelt zählen
if (paypal) {
  entries = entries.filter(e => {
    if (e.accountId === paypal.id && /automatische aufladung/i.test(e.note)) { report.skipped.push([e.date, 'PayPal-Aufladung', e.payee, e.amount / 100]); return false; }
    return true;
  });
}
const fundedByPaypal = e => !!(paypal && paypalKey && e.accountId !== paypal.id && e.iban === norm(paypalKey));

// vorgemerkte Kartenzahlung doppelt (z. B. „Gutschriftsbeleg 25.11“ und „Datum 25.11.2026“)
const cardDay = n => { const m = /(?:Datum|KAUFUMSATZ|Gutschriftsbeleg)\s+(\d{2})\.(\d{2})/i.exec(n || ''); return m ? m[1] + '.' + m[2] : null; };
{
  const seen = [];
  entries = entries.filter(e => {
    const cd = cardDay(e.note);
    if (!cd) return true;
    const twin = seen.find(x => x.accountId === e.accountId && x.amount === e.amount && x.cd === cd && days(x.date, e.date) <= 14) ||
      state.transactions.find(t => t.accountId === e.accountId && t.amount === e.amount && cardDay(t.note) === cd && days(t.date, e.date) <= 14);
    if (twin) { report.skipped.push([e.date, 'Kartenzahlung doppelt geliefert', e.payee, e.amount / 100]); return false; }
    seen.push({ accountId: e.accountId, amount: e.amount, cd, date: e.date });
    return true;
  });
}

// Vorgemerkte Kartenzahlungen aus dem letzten Import (Datum nach dem Importtag) werden durch die gebuchte Zeile ersetzt –
// Finanzguru liefert sie dann oft mit anderem Empfänger, anderer ID und anderem Datum.
{
  const prev = state.meta && state.meta.finanzguruImport;
  const pend = state.transactions.filter(t => t.imported && t.extId && !t.counterAccountId && (t.pending || (prev && t.date > prev)));
  pend.forEach(t => {
    const e = entries.find(x => x.accountId === t.accountId && x.amount === t.amount && x.extId !== t.extId && days(x.date, t.date) <= 10 && x.date <= t.date && !x.replacesPending);
    if (!e) return;
    e.replacesPending = t;
    state.transactions = state.transactions.filter(x => x.id !== t.id);
    report.skipped.push([t.date, acc(t.accountId).name, t.payee, t.amount / 100, 'vorgemerkt → ersetzt durch ' + e.payee + ' ' + e.date]);
  });
}

// ---------------------------------------------------------------- fällige Daueraufträge buchen
{ const pr = C.processRecurring(state, TODAY); report.recurringBooked = typeof pr === 'number' ? pr : (pr && pr.length) || 0; }

// ---------------------------------------------------------------- Lernen aus der Historie
const hkey = p => C.learnKey(p) || ('#' + C.normText(p || ''));   // kurze Namen wie „DM“ haben keinen Lernschlüssel
const hist = {};
state.transactions.forEach(t => {
  if (!(t.imported || t.extId) || t.tradeId) return;
  [t.accountId, t.counterAccountId].forEach(a => {
    if (!a) return;
    const k = a + '|' + hkey(t.payee) + '|' + Math.sign(effect(t, a));
    if (!hist[k] || t.date > hist[k].date) hist[k] = t;
  });
});
const KEEP_TAGS = tags => (tags || []).filter(x => x !== 'einmalig');
const bizGiro = state.accounts.filter(a => C.isBusinessAccount(a) && a.type === 'giro');

const used = {};
const consumed = new Set();
const newTx = e => ({ id: C.uid(), date: e.date, accountId: e.accountId, counterAccountId: null, amount: e.amount, payee: e.payee,
  categoryId: null, note: e.note, tags: [], imported: true, extId: e.extId });
const label = e => [e.date, acc(e.accountId).name, e.payee, e.amount / 100];
// Gegenseite einer Umbuchung (neu im Export) nicht noch einmal anlegen
const consumeTwin = (e, idx, otherId) => {
  const j = entries.findIndex((x, k) => k !== idx && !consumed.has(k) && x.accountId === otherId && x.amount === -e.amount && days(x.date, e.date) <= 4);
  if (j >= 0) consumed.add(j);
  return j >= 0;
};
const finish = (e, idx, tx, how) => {
  if (tx.counterAccountId) {
    const otherId = tx.accountId === e.accountId ? tx.counterAccountId : tx.accountId;
    // Gegenseite schon früher als Einzelbuchung übernommen → diese zur Umbuchung machen statt doppelt zu buchen
    const twin = state.transactions.find(t => !used[t.id] && (t.imported || t.extId) && t.accountId === otherId && !t.counterAccountId && !t.recurringId &&
      t.amount === -e.amount && days(t.date, e.date) <= 4);
    if (twin) {
      used[twin.id] = true;
      C.toTransfer(twin, e.accountId);
      report.created.push(label(e).concat('Gegenbuchung vorhanden → zur Umbuchung gemacht'));
      return;
    }
    // Gegenkonto hat für diesen Tag schon Bankdaten, aber keine passende Gegenbuchung → nicht auf fremdem Konto buchen
    if (!consumeTwin(e, idx, otherId) && lastImport[otherId] && lastImport[otherId] >= e.date) {
      Object.assign(tx, { accountId: e.accountId, counterAccountId: null, amount: e.amount, categoryId: null,
        excludeFromReports: true, excludeLabel: 'Umbuchung (Gegenbuchung fehlt)' });
      how = 'ausgeblendet: Gegenbuchung fehlt bei ' + acc(otherId).name;
    }
  }
  if (!tx.counterAccountId && !tx.nextMonth && C.nextMonthRuleFor(state, tx.payee, tx.date, tx.amount, tx.categoryId)) tx.nextMonth = true;
  if (!tx.recurringId) delete tx.recurringId;
  if (tx.date > TODAY) tx.pending = true;
  if (e.replacesPending && !tx.categoryId && !tx.counterAccountId) { tx.categoryId = e.replacesPending.categoryId || null; tx.tags = (e.replacesPending.tags || []).slice(); }
  state.transactions.push(tx);
  report.created.push(label(e).concat(how || (tx.categoryId ? 'Kategorie' : 'OHNE KATEGORIE'), tx.categoryId ? C.categoryPath(state, tx.categoryId) : ''));
};
const takeOver = (tx, old) => {
  Object.assign(tx, { categoryId: old.categoryId || null, recurringId: old.recurringId, tags: (old.tags || []).slice() });
  if (old.nextMonth) tx.nextMonth = true;
  if (old.fixed) tx.fixed = true;
  state.transactions = state.transactions.filter(t => t.id !== old.id);
};

// Durchgang 1: Dubletten und genau passende geplante Buchungen (Daueraufträge, Kreditraten, Umbuchungen)
const open = [];
entries.forEach((e, idx) => {
  if (consumed.has(idx)) return;
  if (e.date <= (lastImport[e.accountId] || '0000')) {
    const d = C.findImportedDuplicate(state, e.accountId, e.date, e.amount, e.payee, used);
    if (d) { used[d.id] = true; report.skipped.push(label(e).concat('schon vorhanden')); return; }
  }
  const tr = state.transactions.find(t => !used[t.id] && (t.imported || t.extId) && t.counterAccountId && effect(t, e.accountId) === e.amount && days(t.date, e.date) <= 4);
  if (tr) { used[tr.id] = true; report.skipped.push(label(e).concat('Umbuchung schon erfasst')); return; }
  const bm = C.findBookingMatch(state, e.accountId, e.date, e.amount, used, e.payee);
  if (bm && bm.mode === 'covered') {
    used[bm.txn.id] = true;
    Object.assign(bm.txn, { date: e.date, imported: true, extId: e.extId });
    if (!bm.txn.note) bm.txn.note = e.note;
    if (bm.txn.counterAccountId) consumeTwin(e, idx, bm.txn.accountId === e.accountId ? bm.txn.counterAccountId : bm.txn.accountId);
    report.created.push(label(e).concat('bestätigt: ' + (bm.txn.payee || '')));
    return;
  }
  if (bm) {
    used[bm.txn.id] = true;
    const tx = newTx(e);
    takeOver(tx, bm.txn);
    finish(e, idx, tx, 'ersetzt Dauerauftrag');
    return;
  }
  open.push(idx);
});

// Durchgang 2: mehrere Daueraufträge in einer Bankbuchung, PayPal, Historie, Regeln, IBAN
open.forEach(idx => {
  if (consumed.has(idx)) return;
  const e = entries[idx];
  const tx = newTx(e);

  const grp = C.findRecurringGroup(state, e.accountId, e.date, e.amount, e.payee, used);
  const sum = grp ? grp.txns.reduce((s, t) => s + t.amount, 0) : 0;
  if (grp && (grp.exact || Math.abs(sum - e.amount) <= Math.abs(e.amount) * 0.25)) {
    if (grp.txns.length > 1) {
      grp.txns.forEach(t => { used[t.id] = true; });
      const ivl = t => { const r = C.findById(state.recurring, t.recurringId); return r ? (r.interval || 1) * (r.unit === 'year' ? 12 : 1) : 1; };
      const ordered = grp.txns.slice().sort((a, b) => ivl(a) - ivl(b));
      const last = ordered[ordered.length - 1];
      const rest = e.amount - ordered.slice(0, -1).reduce((s, t) => s + t.amount, 0);
      if (!grp.exact && rest && (rest > 0) === (e.amount > 0)) last.amount = rest;
      const sid = C.uid();
      grp.txns.forEach(t => {
        Object.assign(t, { date: e.date, imported: true, splitId: sid });
        t.note = [t.note, 'Teil der Bankbuchung ' + e.payee + ' ' + C.formatMoney(e.amount)].filter(Boolean).join(' · ');
      });
      grp.txns[0].extId = e.extId;
      report.created.push(label(e).concat('aufgeteilt auf ' + grp.txns.length + ' Daueraufträge'));
      return;
    }
    used[grp.txns[0].id] = true;
    takeOver(tx, grp.txns[0]);
    return finish(e, idx, tx, 'ersetzt Dauerauftrag (Betrag geändert)');
  }

  // über PayPal bezahlt: steht der Einkauf im PayPal-Konto, ist die Bank-/Kartenzeile die Aufladung (Umbuchung)
  if (fundedByPaypal(e)) {
    const j = entries.findIndex((x, k) => !consumed.has(k) && x.accountId === paypal.id && x.amount === e.amount && days(x.date, e.date) <= 7);
    const inState = state.transactions.find(t => !used[t.id] && t.accountId === paypal.id && !t.counterAccountId && t.amount === e.amount && days(t.date, e.date) <= 7 &&
      !state.transactions.some(u => u.counterAccountId === paypal.id && u.amount === e.amount && days(u.date, t.date) <= 3));
    if (j >= 0 || inState) {
      if (inState) used[inState.id] = true;
      C.toTransfer(tx, paypal.id);
      state.transactions.push(tx);
      report.created.push(label(e).concat('Aufladung PayPal (Einkauf steht im PayPal-Konto)'));
      return;
    }
  }

  // Rücklastschrift einer Umbuchung (z. B. Kartenabrechnung mangels Deckung zurück): ebenfalls Umbuchung, Richtung umgekehrt
  if (e.amount > 0) {
    const orig = state.transactions.find(t => t.counterAccountId && t.accountId === e.accountId && t.amount === -e.amount && t.date <= e.date && days(t.date, e.date) <= 14 &&
      !state.transactions.some(u => u !== t && u.accountId === t.counterAccountId && u.counterAccountId === e.accountId && u.amount === -e.amount && days(u.date, e.date) <= 14));
    if (orig) {
      C.toTransfer(tx, orig.counterAccountId);
      return finish(e, idx, tx, 'Rücklastschrift (Umbuchung zurück)');
    }
  }

  // Privatentnahme aus dem Geschäftskonto (dessen Daten fehlen): Umbuchung vom Geschäftskonto
  if (e.amount > 0 && /privatentn/i.test(e.note) && bizGiro.length === 1) {
    C.toTransfer(tx, bizGiro[0].id);
    return finish(e, idx, tx, 'Entnahme ' + bizGiro[0].name);
  }

  let how = '';
  const rule = C.matchRule(state.rules, e.payee, e.note, e.amount);
  const h = hist[e.accountId + '|' + hkey(e.payee) + '|' + Math.sign(e.amount)];
  const hOther = h && h.counterAccountId ? (h.accountId === e.accountId ? h.counterAccountId : h.accountId) : null;
  const hUsable = h && !(paypal && hOther === paypal.id && !fundedByPaypal(e));
  const hAmt = h ? Math.abs(effect(h, e.accountId)) : 0;
  const similar = hUsable && hAmt && Math.abs(e.amount) >= hAmt * 0.4 && Math.abs(e.amount) <= hAmt * 2.5;
  const fromHist = () => {
    if (hOther && !(paypal && hOther === paypal.id)) {
      // IBAN zeigt auf ein anderes (z. B. nicht erfasstes Unter-)Konto → nicht blind wie zuletzt umbuchen
      // (nur bei Bankkonten mit bekannter IBAN – Kartenabrechnungen laufen über die IBAN des Kartenanbieters)
      if (e.iban && acc(hOther).iban && ibanToAcc[e.iban] !== hOther) {
        if (!ibanToAcc[e.iban]) { tx.excludeFromReports = true; tx.excludeLabel = 'Umbuchung (nicht erfasstes Konto)'; how = 'ausgeblendet (Unterkonto)'; }
        return;
      }
      C.toTransfer(tx, hOther); how = 'Umbuchung (wie zuletzt)'; return;
    }
    if (hOther) return;   // PayPal-Aufladung ohne sichtbaren Einkauf: Einkauf an der Geldquelle → Regeln
    tx.categoryId = h.categoryId || null;
    if (h.excludeFromReports) { tx.excludeFromReports = true; tx.excludeLabel = h.excludeLabel; }
    if (h.fixed) tx.fixed = true;
    how = 'wie zuletzt';
  };
  if (rule && (rule.minAmount != null || rule.maxAmount != null)) { tx.categoryId = rule.categoryId; how = 'Regel'; }
  else if (similar) fromHist();
  if (!how && rule) { tx.categoryId = rule.categoryId; how = 'Regel'; }
  if (!how && hUsable) fromHist();
  if (!how && !tx.categoryId) { const sc = C.suggestCategory(state, e.payee); if (sc && (C.findById(state.categories, sc) || {}).type === (e.amount < 0 ? 'expense' : 'income')) { tx.categoryId = sc; how = 'Vorschlag'; } }
  if (h && hkey(h.payee) === hkey(e.payee)) tx.tags = KEEP_TAGS(h.tags);
  // Einnahme-Kategorie passt nie zu einer Ausgabe (Erstattungen in Ausgaben-Kategorien sind dagegen in Ordnung)
  if (tx.categoryId && e.amount < 0 && (C.findById(state.categories, tx.categoryId) || {}).type === 'income') { tx.categoryId = null; how = ''; }

  // Umbuchung zwischen eigenen Konten (IBAN), wenn noch nichts anderes greift
  const other = ibanToAcc[e.iban];
  if (!how && e.isTransfer && other && other !== e.accountId && !(paypal && other === paypal.id)) {
    if (!separate(acc(other)) && !separate(acc(e.accountId))) { C.toTransfer(tx, other); how = 'Umbuchung (IBAN)'; }
    else { tx.excludeFromReports = true; tx.excludeLabel = 'Umbuchung (nicht erfasstes Konto)'; how = 'ausgeblendet'; }
  }
  finish(e, idx, tx, how);
});

// ---------------------------------------------------------------- Abgleich mit den Kontoständen der Bank
keys.forEach(k => {
  const a = accOf[k];
  if (!a) return;
  const r = rows.find(x => x[F.acc] === k && x[F.date] <= TODAY && x[F.balance] != null);   // Export ist absteigend sortiert
  if (!r) return;
  const bank = cents(r[F.balance]);
  const app = C.accountBalance(state, a, r[F.date]);
  report.balances.push({ konto: acc(a).name, stichtag: r[F.date], bank: bank / 100, app: app / 100, differenz: (app - bank) / 100 });
});

// Importstand je Konto merken (jüngste Bankzeile bis heute)
keys.forEach(k => {
  const a = accOf[k];
  if (!a) return;
  const d = rows.filter(x => x[F.acc] === k && x[F.date] <= TODAY).reduce((m, x) => x[F.date] > m ? x[F.date] : m, '');
  if (d && (!cursor[a] || d > cursor[a])) cursor[a] = d;
});
state.meta.savedAt = new Date().toISOString();
state.meta.finanzguruImport = TODAY;
fs.writeFileSync(outFile, JSON.stringify(state));
if (reportFile) fs.writeFileSync(reportFile, JSON.stringify(report, null, 1));
console.log('neu:', report.created.length, '· übersprungen:', report.skipped.length, '· Daueraufträge gebucht:', report.recurringBooked,
  report.unmappedAccounts.length ? '· ohne Zuordnung: ' + report.unmappedAccounts.join(', ') : '');
