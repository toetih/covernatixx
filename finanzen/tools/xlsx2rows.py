"""Finanzguru-Export (.xlsx) in eine JSON-Liste von Zeilen umwandeln.

Aufruf:  python3 -I finanzen/tools/xlsx2rows.py Export.xlsx rows.json
Datumsfelder werden als ISO-Datum (JJJJ-MM-TT) geschrieben, alles andere bleibt wie im Export.
"""
import datetime as dt
import json
import sys

from openpyxl import load_workbook


def main(src, dst):
    ws = load_workbook(src, read_only=True, data_only=True).worksheets[0]
    rows = ws.iter_rows(values_only=True)
    header = next(rows)
    out = []
    for r in rows:
        d = dict(zip(header, r))
        for k, v in d.items():
            if isinstance(v, (dt.datetime, dt.date)):
                d[k] = v.date().isoformat() if isinstance(v, dt.datetime) else v.isoformat()
        out.append(d)
    with open(dst, 'w', encoding='utf-8') as f:
        json.dump(out, f, ensure_ascii=False)
    print(len(out), 'Zeilen')


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2])
