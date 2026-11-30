"""Small, shared scoreboard feed, independent of the model rebuild."""
import datetime as dt
import threading
import time
from collections import OrderedDict
from zoneinfo import ZoneInfo

from fastapi import APIRouter, HTTPException
from fastapi.responses import JSONResponse

from . import espn
from .soccer import LEAGUES

router = APIRouter()
_cache = OrderedDict()
_locks = [threading.Lock() for _ in range(32)]
_guard = threading.Lock()
ET = ZoneInfo("America/New_York")


def _scores(payload):
    events = {}
    for event in payload["events"]:
        comp = (event.get("competitions") or [{}])[0]
        st = (comp.get("status") or event.get("status") or {}).get("type", {})
        state = st.get("state")
        if state not in ("pre", "in", "post"):
            continue
        sides = {t.get("homeAway"): t for t in comp.get("competitors", [])}
        if not {"away", "home"} <= sides.keys():
            continue
        try:
            score = {s: int(sides[s]["score"]) for s in ("home", "away")} if state != "pre" else None
        except (KeyError, TypeError, ValueError):
            score = None
        events[str(event["id"])] = dict(state=state, completed=bool(st.get("completed")),
                                       status=st.get("shortDetail") or st.get("detail") or "", score=score)
    return events


@router.get("/api/live-scores/{league}")
def live_scores(league: str, day: dt.date | None = None):
    if league != "nba" and league not in LEAGUES:
        raise HTTPException(404, "Unknown scoreboard")
    today = dt.datetime.now(ET).date()
    day = day or today
    if abs((day - today).days) > 31:
        raise HTTPException(400, "Use the archived schedule for this date")
    key = (league, day)
    with _locks[hash(key) % len(_locks)]:
        now = time.time()
        with _guard:
            old = _cache.get(key)
        if old and old[0] > now:
            result = old[1]
        else:
            path = "basketball/nba" if league == "nba" else "soccer/" + league
            fmt = "%Y%m%d"
            dates = day.strftime(fmt)
            if league != "nba":
                dates = (day - dt.timedelta(days=1)).strftime(fmt) + "-" + (day + dt.timedelta(days=1)).strftime(fmt)
            try:
                data = espn.get(path + "/scoreboard", {"dates": dates, "limit": 150}, retries=1, timeout=5)
                events = _scores(data)
                result = dict(events=events, checked_at=int(time.time()), stale=False)
                ttl = 12 if any(g["state"] == "in" for g in events.values()) else 45
            except (espn.EspnError, ValueError, KeyError, TypeError):
                result = dict(old[1], stale=True) if old else dict(events={}, checked_at=None, stale=True)
                ttl = 10
            with _guard:
                _cache[key] = (time.time() + ttl, result)
                _cache.move_to_end(key)
                while len(_cache) > 128:
                    _cache.popitem(last=False)
    return JSONResponse(result, headers={"Cache-Control": "no-store"})
