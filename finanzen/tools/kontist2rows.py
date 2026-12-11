"""Kontist-CSV in das Zeilenformat von finanzguru-sync.js umwandeln.

Aufruf:  python3 -I finanzen/tools/kontist2rows.py transactions.csv <IBAN des Kontist-Kontos> rows.json
Danach:  node finanzen/tools/finanzguru-sync.js finanzen.json rows.json neu.json [JJJJ-MM-TT]

Kontist liefert keine Buchungs-IDs und keinen Kontostand: Die ID wird aus Datum, Betrag, Empfänger,
Verwendungszweck und laufender Nummer gebildet (stabil bei erneutem Export desselben Zeitraums).
Vorgemerkte Buchungen werden übersprungen.
"""
import csv
import hashlib
import json
import sys


def main(src, iban, dst):
    rows = list(csv.DictReader(open(src, encoding='utf-8-sig'), delimiter=';'))
    out, seen = [], {}
    for r in rows:
        if (r.get('Buchungsstatus') or '').strip() != 'Gebucht':
            continue
        amount = float(r['Betrag'].replace('.', '').replace(',', '.'))
        base = '|'.join([r['Buchungsdatum'], r['Betrag'], r['Empfänger'], r['Verwendungszweck'] or '', r.get('end_to_end_id') or ''])
        n = seen.get(base, 0)
        seen[base] = n + 1
        out.append({
            'Buchungstag': r['Buchungsdatum'],
            'Referenzkonto': iban,
            'Name Referenzkonto': 'Kontist',
            'Betrag': amount,
            'Kontostand': None,
            'Beguenstigter/Auftraggeber': r['Empfänger'],
            'IBAN Beguenstigter/Auftraggeber': r['IBAN'] or None,
            'Verwendungszweck': r['Verwendungszweck'] or r['Transaktionstyp'],
            'Analyse-Umbuchung': 'ja' if r['IBAN'] else 'nein',
            'Buchungs-ID': 'kontist-' + hashlib.sha1(f'{base}|{n}'.encode()).hexdigest()[:24],
        })
    out.sort(key=lambda x: x['Buchungstag'], reverse=True)
    with open(dst, 'w', encoding='utf-8') as f:
        json.dump(out, f, ensure_ascii=False)
    print(len(out), 'gebuchte Zeilen')


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2].replace(' ', ''), sys.argv[3])
