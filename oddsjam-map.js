// How OddsJam's names line up with the app's (SGO's) names. See ARCHITECTURE.md, "OddsJam".

// Leagues the app shows (user decision 2026-11-03: hide every league not yet checked against
// OddsJam). `markets` maps the app's market ID (SGO statID plus bet-type suffix) to OddsJam's
// market_name. A market not listed here is SGO-only. `sides` maps OddsJam's row titles to SGO
// sideIDs; the default is Over -> over, Under -> under.
const YES_NO = { Over: 'yes', Under: 'no' }; // OddsJam prices these as O/U 0.5

export const LEAGUES = {
  NBA: {
    sport: 'basketball',
    league: 'nba',
    markets: {
      points: { market: 'player_points' },
      rebounds: { market: 'player_rebounds' },
      assists: { market: 'player_assists' },
      steals: { market: 'player_steals' },
      blocks: { market: 'player_blocks' },
      turnovers: { market: 'player_turnovers' },
      threePointersMade: { market: 'player_made_threes' },
      'blocks+steals': { market: 'player_steals_+_blocks' },
      'points+assists': { market: 'player_points_+_assists' },
      'points+rebounds': { market: 'player_points_+_rebounds' },
      'points+rebounds+assists': { market: 'player_points_+_rebounds_+_assists' },
      'rebounds+assists': { market: 'player_rebounds_+_assists' },
      'doubleDouble:yes/no': { market: 'player_double_double', bet: 'yn', sides: YES_NO },
      'tripleDouble:yes/no': { market: 'player_triple_double', bet: 'yn', sides: YES_NO },
    },
  },
  NHL: { sport: 'hockey', league: 'nhl', markets: {} },
  NFL: { sport: 'football', league: 'nfl', markets: {} },
  UFC: { sport: 'mma', league: 'ufc', markets: {} },
};

export const ENABLED_LEAGUES = new Set(Object.keys(LEAGUES));

// DFS pick'em apps are not shown as books from either source (user decision 2026-11-03):
// their "prices" are payout conversions (SGO +100, OddsJam −137/−115), not odds.
export const DFS_SGO = new Set(['prizepicks', 'underdog', 'sleeper', 'hotstreak', 'parlayplay']);
const DFS_OJ = /^(PrizePicks|Underdog Fantasy|Sleeper|Dabble|Betr Picks|ParlayPlay|Chalkboard|HotStreak|Boom Fantasy|OwnersBox|Vivid Picks|EPICK|Props Builder|Rebet Props City|Fliff Superstars|Onyx Odds)\b|^DraftKings \(Pick/;

// OddsJam book names whose SGO bookmakerID isn't simply the name lowercased with spaces and
// punctuation removed ("BetMGM" -> betmgm, "Four Winds" -> fourwinds already match).
const BOOK_IDS = {
  'Hard Rock': 'hardrockbet',
  'Prophet X': 'prophetexchange',
  theScore: 'thescorebet',
  'theScore Bet': 'thescorebet',
  Betr: 'betrsportsbook',
  'SI Sportsbook': 'si',
  'Circa Sports': 'circa',
  'OddsJam Algo Odds': 'oddsjam_algo',
};

// Books left out of our consensus: a fair price, not a book's own odds.
export const NOT_IN_CONSENSUS = new Set(['oddsjam_algo']);

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

// The app's book ID for an OddsJam book name, or null for a DFS app. Regional copies keep
// their region: "Hard Rock (Florida)" -> hardrock_florida (shown as their own columns).
export function bookId(name) {
  if (DFS_OJ.test(name)) return null;
  if (BOOK_IDS[name]) return BOOK_IDS[name];
  const m = name.match(/^(.*?)\s*\((.+)\)$/);
  return m ? `${slug(m[1])}_${slug(m[2])}` : slug(name);
}
