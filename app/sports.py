"""Multi-sport scoreboards and pre-event forecasts from ESPN results."""
import datetime as dt
import json
import math
import re
import threading
import time
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from zoneinfo import ZoneInfo

from fastapi import APIRouter, HTTPException, Query

from . import db, espn

router = APIRouter(prefix="/api/sports")
ET = ZoneInfo("America/New_York")

# Only leagues whose scoreboard payloads have been verified are offered here.
LEAGUES = {
    "wnba": ("Basketball", "WNBA", "basketball/wnba", "pair"),
    "ncaam": ("Basketball", "NCAA men", "basketball/mens-college-basketball", "pair"),
    "ncaaw": ("Basketball", "NCAA women", "basketball/womens-college-basketball", "pair"),
    "nfl": ("American football", "NFL", "football/nfl", "pair"),
    "ncaaf": ("American football", "NCAA football", "football/college-football", "pair"),
    "mlb": ("Baseball", "MLB", "baseball/mlb", "pair"),
    "college-baseball": ("Baseball", "NCAA baseball", "baseball/college-baseball", "pair"),
    "softball": ("Softball", "NCAA softball", "baseball/college-softball", "pair"),
    "nhl": ("Ice hockey", "NHL", "hockey/nhl", "pair"),
    "atp": ("Tennis", "ATP singles", "tennis/atp", "pair"),
    "wta": ("Tennis", "WTA singles", "tennis/wta", "pair"),
    "pga": ("Golf", "PGA Tour stroke play", "golf/pga", "field"),
    "lpga": ("Golf", "LPGA Tour stroke play", "golf/lpga", "field"),
    "f1": ("Motorsport", "Formula 1", "racing/f1", "field"),
    "indycar": ("Motorsport", "IndyCar", "racing/irl", "field"),
    "nascar": ("Motorsport", "NASCAR Cup", "racing/nascar-premier", "field"),
    "ufc": ("MMA", "UFC", "mma/ufc", "pair"),
    "six-nations": ("Rugby union", "Six Nations", "rugby/180659", "pair"),
    "nrl": ("Rugby league", "NRL", "rugby-league/3", "pair"),
    "afl": ("Australian football", "AFL", "australian-football/afl", "pair"),
    "pll": ("Lacrosse", "Premier Lacrosse League", "lacrosse/pll", "pair"),
    "volleyball": ("Volleyball", "NCAA women", "volleyball/womens-college-volleyball", "pair"),
    "water-polo": ("Water polo", "NCAA men", "water-polo/mens-college-water-polo", "pair"),
    "field-hockey": ("Field hockey", "NCAA women", "field-hockey/womens-college-field-hockey", "pair"),
}
_locks = [threading.Lock() for _ in range(32)]
_schema_lock = threading.Lock()
_retry_after = {}
# Share workers across league requests to bound concurrent JSON decoding.
_history_pool = ThreadPoolExecutor(max_workers=2, thread_name_prefix="sports-history")


def _init():
    # Independent of the NBA refresh worker so these pages work during NBA startup.
    with _schema_lock:
        db.conn().executescript("""
            CREATE TABLE IF NOT EXISTS sports_feeds (
              key TEXT PRIMARY KEY, checked REAL, payload TEXT
            );
            CREATE TABLE IF NOT EXISTS sports_predictions (
              league TEXT, event_id TEXT, start TEXT, created REAL, payload TEXT,
              PRIMARY KEY (league, event_id)
            );
        """)


def catalog():
    leagues = [{"id": "nba", "sport": "Basketball", "name": "NBA", "href": "#/nba/games"}]
    from .soccer import LEAGUES as SOCCER
    leagues += [{"id": k, "sport": "Football / soccer", "name": v,
                 "href": "#/football?league=" + k} for k, v in SOCCER.items()]
    leagues += [{"id": k, "sport": v[0], "name": v[1], "href": "#/sports/" + k}
                for k, v in LEAGUES.items()]
    return {"leagues": leagues, "source": "ESPN public scoreboards",
            "coverage_note": "Coverage follows the leagues listed here. Cricket, boxing, badminton, table tennis, "
                             "athletics and other unlisted sports still need a usable data source."}


@router.get("")
def sports_catalog():
    return catalog()


def _number(value):
    if isinstance(value, dict):
        value = value.get("value", value.get("displayValue"))
    if value == "E":
        return 0.0
    try:
        n = float(value)
        return n if math.isfinite(n) else None
    except (TypeError, ValueError):
        return None


def _timestamp(iso):
    try:
        return dt.datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp()
    except (AttributeError, TypeError, ValueError):
        return 0


def _participant(c, sport):
    person = c.get("team") or c.get("athlete") or {}
    name = person.get("displayName") or person.get("fullName") or person.get("name")
    pid = c.get("id") or person.get("id")
    if not pid or not name or str(name).upper() in ("TBD", "TBA"):
        return None
    score = _number(c.get("score"))
    order = _number(c.get("order"))
    result = {"id": str(pid), "name": name, "side": c.get("homeAway"),
              "score": score, "display_score": str(c.get("score", "")),
              "winner": bool(c.get("winner")), "order": order if order and order > 0 else None}
    if sport == "Tennis":
        lines = c.get("linescores") or []
        result["sets"] = [_number(s.get("value")) for s in lines]
        if lines and all(isinstance(s.get("winner"), bool) for s in lines):
            result["sets_won"] = sum(s["winner"] for s in lines)
    elif sport == "Golf" and c.get("team") and not c.get("athlete"):
        result["is_team"] = True
    return result


def parse_events(payload, league):
    """Flatten tennis groups, fight cards and race sessions without losing match IDs."""
    sport, _, _, mode = LEAGUES[league]
    result = {}
    for event in payload.get("events", []):
        # ESPN lists Daytona's split-field qualifiers without a session type.
        if league == "nascar" and re.search(r"\bduels?\b", event.get("name") or "", re.IGNORECASE):
            continue
        competitions = list(event.get("competitions") or [])
        for group in event.get("groupings") or []:
            competitions += group.get("competitions") or []
        for c in competitions:
            kind = c.get("type") or {}
            if sport == "Tennis" and kind.get("slug") != ("mens-singles" if league == "atp" else "womens-singles"):
                continue
            if sport == "Motorsport" and kind.get("abbreviation", "Race").lower() != "race":
                continue
            if sport == "Golf" and len(c.get("competitors", [])) < 3:
                continue
            st = (c.get("status") or event.get("status") or {}).get("type") or {}
            people = [_participant(x, sport) for x in c.get("competitors", [])]
            # A partial field or a TBD opponent cannot receive a forecast.
            complete_field = all(people) and len(people) >= 2
            people = [p for p in people if p]
            start = c.get("date") or event.get("date")
            if not people or not _timestamp(start) or not c.get("id"):
                continue
            state = st.get("state", "pre")
            valid = not any(x in (st.get("name", "") + st.get("description", "")).upper()
                            for x in ("CANCEL", "POSTPON", "ABANDON", "NO_CONTEST", "WALKOVER"))
            done = bool(st.get("completed")) and state == "post" and valid
            # Tournament end time matters for golf. Other sports use a conservative
            # finish-time estimate when the feed has no actual end timestamp.
            end = c.get("endDate") or (event.get("endDate") if mode == "field" else None)
            end_ts = _timestamp(end) or (_timestamp(start) + (86400 if mode == "field" else 6 * 3600))
            if mode == "field":
                people.sort(key=lambda p: p["order"] if p["order"] is not None else 10000)
                winners = [p["id"] for p in people if p["winner"]]
                if done and not winners:
                    # Scoreboards may supply final finishing order without winner flags.
                    winners = [p["id"] for p in people if p["order"] == 1]
                outcome = winners
                if not any(p["order"] is not None for p in people):
                    done = False
            else:
                winners = [p["id"] for p in people if p["winner"]]
                if not winners and done and len(people) == 2 and all(p["score"] is not None for p in people):
                    best = max(p["score"] for p in people)
                    winners = [p["id"] for p in people if p["score"] == best]
                outcome = ["draw"] if len(winners) == 2 else winners
            group_id = kind.get("slug", "") if sport == "Tennis" else ""
            result[str(c["id"])] = {
                "id": str(c["id"]), "date": start, "end": end_ts, "state": state,
                "completed": done and bool(outcome), "status": st.get("shortDetail") or st.get("description", "Scheduled"),
                "name": event.get("name", "Event"), "group": group_id,
                "group_name": kind.get("text", ""), "participants": people,
                "field_complete": complete_field and (mode == "field" or len(people) == 2),
                "neutral": bool(c.get("neutralSite")), "outcome": outcome if done else [],
            }
            if sport == "Golf":
                # ESPN encodes the tournament's calendar date at Eastern midnight.
                result[str(c["id"])]["day"] = (event.get("date") or start)[:10]
                if event.get("id") and str(event["id"]) != str(c["id"]):
                    result[str(c["id"])]["tournament_id"] = str(event["id"])
    return sorted(result.values(), key=lambda e: (e["date"], e["id"]))


def _feed(league, dates=None, history=False, week=None):
    version = {"nascar": 3, "atp": 4, "wta": 4, "pga": 3, "lpga": 3}.get(league, 2)
    key = f"v{version}:{league}:{dates or 'slate'}:{week or ''}"
    c = db.conn()
    with _locks[hash(key) % len(_locks)]:
        row = c.execute("SELECT * FROM sports_feeds WHERE key=?", (key,)).fetchone()
        stored = json.loads(row["payload"]) if row else {"events": [], "limited": False}
        now = time.time()
        ttl = 21600 if history else 45
        if row and now - row["checked"] < ttl:
            return stored["events"], row["checked"], False, stored["limited"]
        if _retry_after.get(key, 0) > now:
            return stored["events"], row["checked"] if row else None, True, stored["limited"]
        # College football falls back to 25 events if the limit is too large.
        limit = 100 if league == "ncaaf" else 1000
        params = {"limit": limit}
        if league in ("ncaam", "ncaaw", "ncaaf"):
            params["groups"] = 80 if league == "ncaaf" else 50
        if dates:
            params["dates"] = dates
        if week is not None:
            params.update(week=week, seasontype=2)
        try:
            raw = espn.get(LEAGUES[league][2] + "/scoreboard", params, retries=1, timeout=12)
            if not isinstance(raw.get("events"), list):
                raise ValueError("Missing events in feed")
            events = parse_events(raw, league)
            stored = {"events": events, "limited": len(raw["events"]) >= limit}
            c.execute("INSERT OR REPLACE INTO sports_feeds VALUES(?,?,?)", (key, now, json.dumps(stored)))
            # Bound storage even when visitors browse many dates.
            c.execute("DELETE FROM sports_feeds WHERE checked < ?", (now - 14 * 86400,))
            c.commit()
            return events, now, False, stored["limited"]
        except (espn.EspnError, ValueError, TypeError, KeyError):
            _retry_after[key] = now + 30
            if len(_retry_after) > 128:
                _retry_after.pop(next(iter(_retry_after)))
            if row:
                return stored["events"], row["checked"], True, stored["limited"]
            return [], None, True, False


def _history(league, selected):
    start = selected - dt.timedelta(days=365)
    if league == "ncaaf":
        # This feed is week-based, even when a whole month/year is requested.
        season = selected.year - int(selected.month < 8)
        start = dt.date(season, 8, 1)
        periods = [(str(season), week) for week in range(1, 16)]
    elif league in ("mlb", "nhl", "ncaam", "ncaaw", "college-baseball", "softball", "volleyball",
                    "atp", "wta", "pga", "lpga"):
        # Monthly feeds keep large scoreboards within the hosting memory budget.
        month_index = selected.year * 12 + selected.month - 1
        # Spring college leagues need their prior season during the long off-season.
        count = 13 if league in ("college-baseball", "softball", "atp", "wta", "pga", "lpga") else 4
        months = [divmod(month_index - n, 12) for n in range(count)]
        periods = [(f"{year}{month + 1:02d}", None) for year, month in months]
        year, month = months[-1]
        start = max(start, dt.date(year, month + 1, 1))
    else:
        periods = [(str(year), None) for year in range(start.year, selected.year + 1)]
    feeds = list(_history_pool.map(lambda period: _feed(league, period[0], history=True, week=period[1]), periods))
    events = {e["id"]: e for batch, _, _, _ in feeds for e in batch
              if _timestamp(e["date"]) >= _timestamp(start.isoformat() + "T00:00:00Z")}
    checked = [t for _, t, _, _ in feeds if t]
    return (list(events.values()), min(checked) if checked else None,
            any(stale for _, _, stale, _ in feeds), start, any(limited for _, _, _, limited in feeds))


class Forecasts:
    """Walk-forward Elo for pairings; shrunk finishing-percentile form for fields."""
    def __init__(self, league, history):
        self.league = league
        self.sport, _, _, self.mode = LEAGUES[league]
        self.history = [e for e in history if e["completed"] and e["field_complete"] and e["end"] <= time.time()]

    def predict(self, target):
        if not target["field_complete"]:
            return None
        cutoff = _timestamp(target["date"])
        prior = sorted((e for e in self.history if e["end"] < cutoff and e["id"] != target["id"]
                        and e["group"] == target["group"]), key=lambda e: e["end"])
        if self.mode == "field":
            return self._field(target, prior)
        ratings, counts = defaultdict(lambda: 1500.0), defaultdict(int)
        draws = 0
        for e in prior:
            if len(e["participants"]) != 2:
                continue
            a, b = e["participants"]
            aid, bid = a["id"], b["id"]
            edge = self._home_edge(e, a)
            expected = 1 / (1 + 10 ** ((ratings[bid] - ratings[aid] - edge) / 400))
            actual = 0.5 if "draw" in e["outcome"] else float(aid in e["outcome"])
            change = 24 * (actual - expected)
            ratings[aid] += change
            ratings[bid] -= change
            counts[aid] += 1
            counts[bid] += 1
            draws += "draw" in e["outcome"]
        a, b = target["participants"]
        minimum = 1 if self.sport in ("MMA", "Water polo") else 3
        if min(counts[a["id"]], counts[b["id"]]) < minimum:
            return None
        p = 1 / (1 + 10 ** ((ratings[b["id"]] - ratings[a["id"]] - self._home_edge(target, a)) / 400))
        draw = (draws / (len(prior) + 20)) if self.league in ("nfl", "six-nations", "nrl", "afl", "field-hockey") else 0
        chances = [{"id": a["id"], "p": p * (1 - draw)}, {"id": b["id"], "p": (1 - p) * (1 - draw)}]
        if draw:
            chances.append({"id": "draw", "p": draw})
        names = {p["id"]: p["name"] for p in target["participants"]}
        for chance in chances:
            chance["name"] = names.get(chance["id"], "Draw")
        return {"chances": chances, "method": "Results-based Elo", "history_events": len(prior),
                "sample": {p["id"]: counts[p["id"]] for p in target["participants"]}}

    def _home_edge(self, event, participant):
        if event["neutral"] or self.sport in ("Tennis", "MMA"):
            return 0
        return {"home": 35, "away": -35}.get(participant["side"], 0)

    def _field(self, target, prior):
        finishes = defaultdict(list)
        for e in prior:
            ranked = [p for p in e["participants"] if p.get("order") is not None]
            for rank, p in enumerate(ranked):
                finishes[p["id"]].append(1 - rank / max(len(ranked) - 1, 1))
        people = target["participants"]
        if len(prior) < 3 or sum(bool(finishes[p["id"]]) for p in people) < len(people) * 0.5:
            return None
        weights, samples = {}, {}
        for p in people:
            recent = finishes[p["id"]][-12:]
            form = (sum(recent) + 3 * 0.5) / (len(recent) + 3)
            weights[p["id"]] = math.exp(4 * (form - 0.5))
            samples[p["id"]] = len(recent)
        total = sum(weights.values())
        names = {p["id"]: p["name"] for p in people}
        return {"chances": [{"id": pid, "name": names[pid], "p": w / total} for pid, w in weights.items()],
                "method": "Recent finishing-position form", "history_events": len(prior), "sample": samples}


def _accuracy(events):
    scored = [e for e in events if e["completed"] and e.get("prediction")]
    if not scored:
        return {"events": 0, "correct": 0, "pick_rate": None, "brier": None}
    correct, brier = 0, 0
    for e in scored:
        chances = e["prediction"]["chances"]
        best = max(chances, key=lambda x: x["p"])
        correct += best["id"] in e["outcome"]
        brier += sum((x["p"] - float(x["id"] in e["outcome"]) / len(e["outcome"])) ** 2 for x in chances)
    return {"events": len(scored), "correct": correct, "pick_rate": correct / len(scored),
            "brier": round(brier / len(scored), 3)}


@router.get("/{league}")
def scoreboard(league: str, day: dt.date | None = Query(default=None)):
    if league not in LEAGUES:
        raise HTTPException(404, "League not in the coverage directory")
    today = dt.datetime.now(ET).date()
    if day and abs((day - today).days) > 366:
        raise HTTPException(400, "Choose a date within one year of today")
    _init()
    selected = day or today
    day_start = dt.datetime.combine(selected, dt.time.min, tzinfo=ET)
    through = (day_start + dt.timedelta(days=1)).timestamp()
    history, history_checked, history_stale, start, limited = _history(league, selected)
    slate, checked, stale, schedule_limited = _feed(league, day.strftime("%Y%m%d") if day else None)
    if day:
        from_time = day_start.timestamp()
        golf = LEAGUES[league][0] == "Golf"
        slate = [e for e in slate if _timestamp(e["date"]) < through
                 and (_timestamp(e["date"]) >= from_time or (golf and e["end"] >= from_time))]
    all_events = {e["id"]: e for e in history}
    all_events.update({e["id"]: e for e in slate})
    model = Forecasts(league, list(all_events.values()))
    recent = sorted((e for e in all_events.values() if e["completed"] and (not day or e["end"] < through)),
                    key=lambda e: e["date"], reverse=True)[:30]
    output = {e["id"]: dict(e) for e in slate + recent}
    c = db.conn()
    snapshots = {r["event_id"]: r for r in c.execute("SELECT * FROM sports_predictions WHERE league=?", (league,))}
    now = time.time()
    for e in output.values():
        saved = snapshots.get(e["id"])
        if saved and saved["start"] == e["date"]:
            e["prediction"] = json.loads(saved["payload"])
            e["source"] = "saved"
            e["saved_at"] = saved["created"]
        else:
            e["prediction"] = model.predict(e)
            e["source"] = "historical" if e["state"] != "pre" or _timestamp(e["date"]) <= now else "pregame"
            if e["source"] == "pregame" and e["prediction"] and not stale and not history_stale:
                c.execute("INSERT INTO sports_predictions VALUES(?,?,?,?,?) "
                          "ON CONFLICT(league,event_id) DO UPDATE SET start=excluded.start, "
                          "created=excluded.created, payload=excluded.payload "
                          "WHERE sports_predictions.start != excluded.start",
                          (league, e["id"], e["date"], now, json.dumps(e["prediction"])))
                # Re-read the winner of any concurrent first observation.
                row = c.execute("SELECT * FROM sports_predictions WHERE league=? AND event_id=?", (league, e["id"])).fetchone()
                if row["start"] == e["date"]:
                    e.update(prediction=json.loads(row["payload"]), source="saved", saved_at=row["created"])
        e["prediction_note"] = "" if e["prediction"] else "Waiting for a complete field and sufficient earlier results."
    c.commit()
    # Backtests are evaluated separately from forecasts actually stored before play.
    evaluated = [output[e["id"]] for e in recent]
    return {"league": league, "sport": LEAGUES[league][0], "name": LEAGUES[league][1],
            "mode": LEAGUES[league][3], "day": day.isoformat() if day else None,
            "events": [output[e["id"]] for e in slate], "recent": evaluated,
            "checked_at": checked, "history_checked_at": history_checked,
            "stale": stale, "history_stale": history_stale,
            "schedule_limited": schedule_limited,
            "history_from": start.isoformat(), "history_events": len(model.history),
            "history_limited": limited,
            "accuracy": {"saved": _accuracy([e for e in evaluated if e["source"] == "saved"]),
                         "historical": _accuracy([e for e in evaluated if e["source"] == "historical"])},
            "refresh_seconds": 60, "source": "ESPN public scoreboards",
            "method_note": "Pairings use Elo ratings from earlier completed results, with a small home advantage for team sports. "
                           "Field events use up to 12 earlier finishing positions, shrunk toward average. "
                           "These baseline models have no sport-specific injury, lineup, surface, weather or qualifying adjustments. "
                           "Historical checks use an estimated finish time when ESPN supplies none. "
                           "Accuracy covers the most recent 30 available completed events. "
                           "Saved forecasts are fixed on the first observed pre-game visit and require persistent hosting storage to survive redeploys."}
