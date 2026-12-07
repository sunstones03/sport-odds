# Player Odds

Desktop web app for comparing player prop odds across bookmakers: pick league → date → market (statID) → bookmakers, and the table updates live. Prices come from OddsJam first (fetched when a market is opened, or with the Refresh button) and from the SportsGameOdds API for everything else, or for everything when OddsJam is unavailable. Markets can be collected into a per-league, per-day CSV (rows = players) and exported from the CSV tab.

```
npm install
python3 -m venv venv && venv/bin/pip install -r requirements.txt   # OddsJam helper (scrapling)
npm run dev      # http://localhost:3000, restarts when server.js changes
```

`.env` (git-ignored):

```
SPORTS_ODDS_API_KEY_HEADER=<your key>
ODDSJAM_ACCESS_TOKEN=<access_token cookie from a logged-in oddsjam.com session>   # optional; without it, SGO only
PORT=3000          # optional
POLL_SECONDS=5     # optional, live re-check interval on Pro/All-Star
PYTHON=venv/bin/python   # optional, the Python that runs oddsjam.py
```

How it works, the design decisions behind it, and measured API behaviour: [ARCHITECTURE.md](ARCHITECTURE.md).
