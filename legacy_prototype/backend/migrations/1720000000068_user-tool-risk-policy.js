/* eslint-disable camelcase */

// users.tool_risk_policy — a user's own tightening of the tool risk tiers
// (Sprint AD, Phase 4). {"write_own": "ask"} means: show me an approval card
// before an agent changes my watchlist, boards, missions or portfolio records.
//
// Only "ask" is ever read (services/cognitive/toolPolicy.js), so nothing stored
// here can make a tier LESS strict than its default: money and host calls ask
// whatever this holds. An empty object is the default behaviour.

exports.up = (pgm) => {
  pgm.addColumns('users', {
    tool_risk_policy: { type: 'jsonb', notNull: true, default: pgm.func("'{}'::jsonb") }
  });
};

exports.down = (pgm) => {
  pgm.dropColumns('users', ['tool_risk_policy']);
};
