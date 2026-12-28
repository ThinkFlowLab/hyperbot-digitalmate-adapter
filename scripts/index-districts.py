"""Generate the Chinese district lookup from a local GeoNames CN.zip (CC BY 4.0)."""
from collections import defaultdict
import json
from pathlib import Path
import sys
from zipfile import ZipFile


def unique_label(aliases, suffix):
    names = {s for s in aliases.split(",") if s.endswith(suffix)
             and all("一" <= c <= "鿿" for c in s)}
    return names.pop() if len(names) == 1 else None


def build(path):
    cities = defaultdict(set)
    districts = []
    with ZipFile(path) as archive, archive.open("CN.txt") as stream:
        for line in stream:
            row = line.decode("utf-8").split("\t")
            if row[6] != "A" or row[8] != "CN" or not row[11]:
                continue
            key = tuple(row[10:12])
            if row[7] == "ADM2":
                cities[key].add(unique_label(row[3], "市"))
            if row[7] == "ADM3" and (name := unique_label(row[3], "区")):
                districts.append((name, key, int(row[0])))
    pairs = defaultdict(set)
    for name, key, ident in districts:
        if len(cities[key]) == 1 and (parent := next(iter(cities[key]))):
            pairs[name, parent].add(ident)
    index = defaultdict(dict)
    for (name, parent), ids in sorted(pairs.items()):
        if len(ids) == 1:
            index[name][parent] = ids.pop()
    return index


if __name__ == "__main__":
    data = build(sys.argv[1])
    if not data:
        raise ValueError("No districts found")
    lines = [json.dumps({key: value}, ensure_ascii=False)[1:-1] for key, value in data.items()]
    print("{\n  " + ",\n  ".join(lines) + "\n}")
