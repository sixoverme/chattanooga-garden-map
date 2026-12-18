#!/usr/bin/env python3
"""Build gardens-data.js from the coalition spreadsheet and the live fridge map.

Run:  python3 -I tools/build_data.py
Reads data/Community_Agriculture_Sites_in_Chattanooga.xlsx.
Writes site/gardens-data.js (public fields only) and caches geocodes in data/geocode.json.

Contacts, funding, ownership, soil readings and notes never leave the sheet.
"""

import csv
import io
import json
import math
import re
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

import openpyxl

ROOT = Path(__file__).resolve().parent.parent
SHEET = ROOT / "data" / "Community_Agriculture_Sites_in_Chattanooga.xlsx"
CACHE = ROOT / "data" / "geocode.json"
OUT = ROOT / "site" / "gardens-data.js"
FRIDGE_PAGE = Path.home() / "Desktop/pbc-fridge-map/mockups/netlify-v7/index.html"
UA = "garden-map-mockup/1.0"

PARTNERS = {
    "cffc": "Chattanooga Food Forest Coalition",
    "cafb": "Chattanooga Area Food Bank",
    "floating tree": "Floating Tree",
    "seed": "S.E.E.D. Chattanooga",
    "lmc": "Lookout Mountain Conservancy",
    "s3 utc": "S3 at UTC",
    "bethlehem center": "Bethlehem Center",
    "chatt valley food network": "Chattanooga Valley Food Network",
    "crabtree farms": "Crabtree Farms",
    "hope community fridge": "Hope Community Fridge",
    "dsa": "Chattanooga DSA",
}

# Display names where the sheet has a typo or a working note.
NAME_FIX = {
    "Chris L Ramesy Center": "Chris L. Ramsey Sr. Community Center",
    "Civic Center at Mountainside/Urban Farm Name TBD": "Civic Center at Mountainside",
    "Kirby Avenue": "Kirby Avenue Community Garden",
}

# Fridge map rows that duplicate another row (hide pending in its admin).
SKIP_FOOD = ("b2ce0ffd", "3046a2ec", "3c2e838e")

# Private land. Left off the public map until the people who run them say yes.
HOLD = {"kirby-avenue-community-garden", "death-farm-permaculture"}

# Approximate pins where the sheet has no street number.
MANUAL = {
    "jefferson-heights-community-garden": "East 19th Street, Chattanooga, TN 37408",
}


def slug(s):
    return re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")


def clean_address(a):
    a = re.sub(r"\s+", " ", str(a)).strip().replace("Hixon", "Hixson").replace("Street.", "Street")
    a = re.sub(r"(\d+ Kirby Ave) Chattanooga", r"\1, Chattanooga", a)
    a = re.sub(r"\s+,", ",", a)
    return a


def kinds_of(t):
    t = t.lower()
    out = []
    if "garden" in t:
        out.append("garden")
    if "forest" in t or "agroforestry" in t:
        out.append("forest")
    if "farm" in t:
        out.append("farm")
    return out or ["garden"]


def kind_label(kinds):
    names = {"garden": "Garden", "forest": "Food forest", "farm": "Farm"}
    words = [names[k] for k in kinds]
    if len(words) == 1:
        return words[0]
    return words[0] + " and " + " and ".join(w.lower() for w in words[1:])


def stage_of(t):
    s = t.split("/")[-1].strip().lower() if "/" in t else ""
    if s == "yes":
        return "growing"
    if s.startswith("explor"):
        return "planned"
    return "unconfirmed"


def partners_of(cell):
    if not cell:
        return []
    out = []
    for part in re.split(r"/", str(cell)):
        key = part.strip().lower()
        if key in PARTNERS and PARTNERS[key] not in out:
            out.append(PARTNERS[key])
    return out


def read_sheet():
    ws = openpyxl.load_workbook(SHEET, data_only=True).active
    sites = []
    for r in ws.iter_rows(values_only=True):
        if not r[1]:
            continue
        t = str(r[0] or "")
        name = re.sub(r"\s+", " ", str(r[1])).strip()
        name = NAME_FIX.get(name, name)
        if slug(name) in HOLD:
            continue
        kinds = kinds_of(t)
        sites.append({
            "id": slug(name),
            "name": name,
            "address": clean_address(r[2]),
            "kinds": kinds,
            "kindLabel": kind_label(kinds),
            "stage": stage_of(t),
            "partners": partners_of(r[3]),
        })
    return sites


def census_batch(rows):
    buf = io.StringIO()
    w = csv.writer(buf)
    for i, addr in rows:
        m = re.match(r"(.*?),\s*([^,]+?),\s*(TN|GA)\s*(\d{5})?$", addr)
        if m:
            w.writerow([i, m.group(1), m.group(2), m.group(3), m.group(4) or ""])
    boundary = "----gardenmap"
    body = (
        f"--{boundary}\r\nContent-Disposition: form-data; name=\"benchmark\"\r\n\r\nPublic_AR_Current\r\n"
        f"--{boundary}\r\nContent-Disposition: form-data; name=\"addressFile\"; filename=\"a.csv\"\r\n"
        f"Content-Type: text/csv\r\n\r\n{buf.getvalue()}\r\n--{boundary}--\r\n"
    ).encode()
    req = urllib.request.Request(
        "https://geocoding.geo.census.gov/geocoder/locations/addressbatch",
        data=body,
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}", "User-Agent": UA},
    )
    text = urllib.request.urlopen(req, timeout=120).read().decode()
    out = {}
    for row in csv.reader(io.StringIO(text)):
        if len(row) > 5 and row[2] == "Match":
            lng, lat = (float(x) for x in row[5].split(","))
            out[row[0]] = [round(lat, 6), round(lng, 6)]
    return out


def nominatim(q):
    url = "https://nominatim.openstreetmap.org/search?" + urllib.parse.urlencode(
        {"q": q, "format": "json", "limit": 1, "countrycodes": "us"})
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    res = json.loads(urllib.request.urlopen(req, timeout=30).read())
    time.sleep(1.1)
    return [round(float(res[0]["lat"]), 6), round(float(res[0]["lon"]), 6)] if res else None


def geocode(sites):
    cache = json.loads(CACHE.read_text()) if CACHE.exists() else {}
    todo = [(s["id"], s["address"]) for s in sites if s["address"] not in cache and s["id"] not in MANUAL]
    if todo:
        found = census_batch(todo)
        for sid, addr in todo:
            hit = found.get(sid) or nominatim(addr)
            if hit:
                cache[addr] = hit
    for sid, q in MANUAL.items():
        if q not in cache:
            hit = nominatim(q)
            if hit:
                cache[q] = hit
    CACHE.write_text(json.dumps(cache, indent=1))
    missing = []
    for s in sites:
        key = MANUAL.get(s["id"], s["address"])
        if key in cache:
            s["lat"], s["lng"] = cache[key]
            if s["id"] in MANUAL:
                s["approx"] = True
        else:
            missing.append(s["name"])
    return missing


def fridges():
    page = FRIDGE_PAGE.read_text()
    url = re.search(r"https://[a-z]+\.supabase\.co", page).group(0)
    key = re.search(r"eyJ[\w-]+\.[\w-]+\.[\w-]+", page).group(0)
    req = urllib.request.Request(
        f"{url}/rest/v1/fridges?select=id,name,address,lat,lng,offers,hours&operational_status=eq.active",
        headers={"apikey": key, "Authorization": f"Bearer {key}", "User-Agent": UA},
    )
    rows = json.loads(urllib.request.urlopen(req, timeout=30).read())
    out = []
    for f in rows:
        if f["lat"] is None or f["lng"] is None or f["id"].startswith(SKIP_FOOD):
            continue
        if re.fullmatch(r"coming soon", (f.get("hours") or "").strip(), re.I) or re.search(r"not yet installed", f.get("offers") or "", re.I):
            continue
        kind = "fridge" if re.search(r"fridge|cold", f"{f.get('offers')} {f.get('hours')} {f['name']}", re.I) else "pantry"
        out.append({"id": f["id"], "name": f["name"].strip(), "kind": kind,
                    "lat": round(f["lat"], 6), "lng": round(f["lng"], 6)})
    # Duplicate rows for one place: keep the first with the longest name.
    out.sort(key=lambda f: -len(f["name"]))
    kept = []
    for f in out:
        near = any(math.hypot(f["lat"] - k["lat"], (f["lng"] - k["lng"]) * 0.82) < 0.0006 for k in kept)
        if not near:
            kept.append(f)
    return sorted(kept, key=lambda f: f["name"])


def main():
    sites = read_sheet()
    missing = geocode(sites)
    food = fridges()
    OUT.write_text(
        "// Built by tools/build_data.py. Public fields only.\n"
        f"const GARDENS = {json.dumps(sites, indent=1)};\n\n"
        f"const FREE_FOOD = {json.dumps(food, indent=1)};\n"
    )
    print(f"{len(sites)} sites, {len(sites) - len(missing)} placed, {len(food)} fridge map sites")
    for m in missing:
        print("NOT PLACED:", m)
    return 1 if missing else 0


if __name__ == "__main__":
    sys.exit(main())
